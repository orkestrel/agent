import type {
	AgentAnswer,
	AgentFrame,
	ApprovalGate,
	ApprovalGateResult,
	ApproverInterface,
	ApproverOptions,
	AuthorityContext,
	AuthorityDecision,
	AuthorityHandler,
	AuthorityOutcome,
} from './types.js'
import type { ToolCall } from '@orkestrel/tool'
import {
	ContractError,
	attempt,
	isFunction,
	isRecord,
	isString,
	preview,
	refuseOptionKeys,
} from '@orkestrel/contract'
import { MAX_TIMEOUT_MS, createTimeout, isTimeoutDuration } from '@orkestrel/timeout'
import { raceSignal } from '../helpers.js'
import { APPROVER_OPTION_KEYS, ARGUMENT_BLANK_PATTERN, AUTHORITY_NOTES } from './constants.js'
import { AgentError } from './errors.js'
import { renderArguments } from './helpers.js'

/**
 * Holds a server's waiting asks between the run that asked them and the page that answers them — an
 * {@link ApproverInterface} whose `ask` is the authority's handler, keyed by the asked call object.
 *
 * @remarks
 * - **One bound handler.** The constructor binds `ask` once, so `ask: approver.ask` and a
 *   destructured `ask` both register on this approver, and every read returns the same function.
 * - **Asynchronous pre-gate.** `gate(handler)` returns an {@link AuthorityHandler} that reserves
 *   the call's frame slot synchronously before its first `await`, runs `handler` with an
 *   {@link ApprovalTicket}, releases the `ask` frame in place only on `{ verdict: 'ask' }`,
 *   approves in-process on `{ verdict: 'allow' }`, and denies with optional `note` and `reason` on
 *   `{ verdict: 'deny' }`.
 * - **Per-ask deadline.** `ApproverOptions.timeout` arms a per-ask deadline when an ask opens to
 *   `'waiting'` (never counting pre-gate time) and settles an unanswered ask to
 *   `{ approved: false, note: AUTHORITY_NOTES.expired, reason: 'approval timed out' }` without
 *   aborting the run.
 * - **Keyed by the call.** Each waiting ask is found through the call object the run handed the
 *   handler, never through `call.id`, which a provider can repeat. The ask mints its own `id`, and
 *   its frame carries that `id`, the tool `name`, the decision's `zone`, and the call's `arguments`
 *   rendered by {@link renderArguments}.
 * - **Fail closed.** A call framed while no ask waits for it, a second ask for a waiting call,
 *   arguments that cannot be rendered, and an invalid gate result each reject with `AgentError`
 *   code `'APPROVER'`, which the loop reads as unanswered. A run abort deletes the ask and resolves
 *   it `false`.
 * - **Strict approval.** An answer settles only a `'waiting'` ask whose `id` it names, ignoring
 *   gating entries, and only `approved: true` approves.
 *
 * @example
 * ```ts
 * const approver = new Approver({ timeout: 30_000 })
 * const authority = createAuthority({
 * 	rules,
 * 	fallback: { zone: 'default', verdict: 'deny' },
 * 	ask: approver.ask,
 * })
 * approver.answer({ id, approved: true }) // true while that ask waits
 * ```
 */
export class Approver implements ApproverInterface {
	// The gating and waiting asks, keyed by the call object the run handed the handler; each entry
	// is deleted on every path that settles it.
	readonly #asks = new Map<
		ToolCall,
		| {
				readonly state: 'gating'
				readonly id: string
				readonly frame: Promise<AgentFrame | undefined>
		  }
		| {
				readonly state: 'waiting'
				readonly id: string
				readonly frame: AgentFrame
				readonly resolve: (outcome: AuthorityOutcome) => void
				readonly settled: AbortController
		  }
	>()
	// The calls framed while no entry existed for them; a later ask for one is refused.
	readonly #missed = new WeakSet<ToolCall>()
	// The handler bound once to this approver, so every read of `ask` returns the same function.
	readonly #ask: AuthorityHandler
	readonly #timeout: number | undefined

	constructor(options?: ApproverOptions) {
		refuseOptionKeys(options, APPROVER_OPTION_KEYS, 'Approver', 'ApproverOptions')
		const timeout = options?.timeout
		if (timeout !== undefined && !isTimeoutDuration(timeout)) {
			throw new ContractError(
				`Approver: timeout must be an integer from 0 through ${MAX_TIMEOUT_MS}`,
				{
					code: 'range',
					context: {
						path: ['options', 'timeout'],
						limit: `0..${MAX_TIMEOUT_MS}`,
						received: preview(timeout),
					},
				},
			)
		}
		this.#timeout = timeout
		this.#ask = this.#register.bind(this)
	}

	get ask(): AuthorityHandler {
		return this.#ask
	}

	gate(handler: ApprovalGate): AuthorityHandler {
		if (!isFunction(handler)) {
			throw new ContractError('Approver: gate handler must be a function', {
				code: 'placement',
				context: {
					path: ['handler'],
					limit: 'ApprovalGate',
					received: preview(handler),
				},
			})
		}
		return (context, decision, signal) => this.#gated(handler, context, decision, signal)
	}

	frame(call: ToolCall): AgentFrame | Promise<AgentFrame | undefined> | undefined {
		const entry = this.#asks.get(call)
		if (entry === undefined) {
			this.#missed.add(call)
			return undefined
		}
		return entry.frame
	}

	answer(answer: AgentAnswer): boolean {
		const found = [...this.#asks].find(
			([, entry]) => entry.state === 'waiting' && entry.id === answer.id,
		)
		if (found === undefined) return false
		const [call, entry] = found
		if (entry.state !== 'waiting') return false
		this.#asks.delete(call)
		entry.settled.abort()
		entry.resolve(answer.approved === true)
		return true
	}

	// Validates a call synchronously before its first suspension so missed frames, duplicate asks,
	// and unrenderable arguments fail immediately.
	#prepare(
		call: ToolCall,
		signal: AbortSignal,
	): { readonly id: string; readonly rendered: string } | undefined {
		if (signal.aborted) return undefined
		if (this.#missed.has(call)) {
			throw new AgentError(
				'APPROVER',
				`the ask for ${preview(call.name)} arrived after its chunk was framed; enter the approver synchronously from the authority's ask handler`,
				{ context: { tool: preview(call.name) } },
			)
		}
		if (this.#asks.has(call)) {
			throw new AgentError(
				'APPROVER',
				`an ask for ${preview(call.name)} already waits; ask each call once`,
				{ context: { tool: preview(call.name) } },
			)
		}
		const rendered = renderArguments(call.arguments)
		if (rendered === undefined) {
			throw new AgentError(
				'APPROVER',
				`the arguments of ${preview(call.name)} cannot be rendered as JSON; pass JSON arguments`,
				{ context: { tool: preview(call.name) } },
			)
		}
		return { id: crypto.randomUUID(), rendered }
	}

	// Opens a waiting ask, wiring run-signal cancellation and the optional per-ask timeout so every
	// settlement path deletes the entry and clears every listener and timer. A signal already aborted
	// on entry settles immediately without registering.
	#openWaiting(
		call: ToolCall,
		id: string,
		askFrame: AgentFrame,
		signal: AbortSignal,
	): Promise<AuthorityOutcome> {
		if (signal.aborted) return Promise.resolve(false)
		const settled = new AbortController()
		const pending = Promise.withResolvers<AuthorityOutcome>()
		this.#asks.set(call, {
			state: 'waiting',
			id,
			frame: askFrame,
			resolve: pending.resolve,
			settled,
		})
		signal.addEventListener(
			'abort',
			() => {
				this.#asks.delete(call)
				settled.abort()
				pending.resolve(false)
			},
			{ once: true, signal: settled.signal },
		)
		if (this.#timeout !== undefined) {
			const timeout = createTimeout({ ms: this.#timeout, signal: settled.signal })
			timeout.signal.addEventListener(
				'abort',
				() => {
					this.#asks.delete(call)
					settled.abort()
					pending.resolve({
						approved: false,
						note: AUTHORITY_NOTES.expired,
						reason: 'approval timed out',
					})
				},
				{ once: true, signal: settled.signal },
			)
			timeout.start()
		}
		return pending.promise
	}

	// Registers one ask before its first suspension, so a reader that pulls the run's `ask` chunk
	// finds it waiting; a run abort deletes it and resolves it `false`.
	async #register(
		context: AuthorityContext,
		decision: AuthorityDecision,
		signal: AbortSignal,
	): Promise<AuthorityOutcome> {
		const call = context.call
		const prepared = this.#prepare(call, signal)
		if (prepared === undefined) return false
		const { id, rendered } = prepared
		const askFrame: AgentFrame = {
			category: 'ask',
			id,
			name: call.name,
			zone: decision.zone,
			arguments: rendered,
		}
		return this.#openWaiting(call, id, askFrame, signal)
	}

	// Reserves a gating slot synchronously before any `await`, races the pre-gate against the run
	// signal, and releases the frame promise on every exit so `agentStreamToFrames` never hangs.
	async #gated(
		handler: ApprovalGate,
		context: AuthorityContext,
		decision: AuthorityDecision,
		signal: AbortSignal,
	): Promise<AuthorityOutcome> {
		const call = context.call
		const prepared = this.#prepare(call, signal)
		if (prepared === undefined || signal.aborted) return false
		const { id, rendered } = prepared
		const askFrame: AgentFrame = {
			category: 'ask',
			id,
			name: call.name,
			zone: decision.zone,
			arguments: rendered,
		}
		const deferredFrame = Promise.withResolvers<AgentFrame | undefined>()
		this.#asks.set(call, { state: 'gating', id, frame: deferredFrame.promise })
		try {
			const gated = await raceSignal(
				Promise.resolve().then(() => handler(context, decision, { id, signal })),
				signal,
			)
			if (signal.aborted) return false
			const parsed = this.#parseGateResult(gated)
			if (signal.aborted) return false
			if (parsed === undefined) {
				throw new AgentError(
					'APPROVER',
					`the approval gate for ${preview(call.name)} returned an invalid result`,
					{ context: { tool: preview(call.name) } },
				)
			}
			if (parsed.verdict === 'allow') return { approved: true }
			if (parsed.verdict === 'deny') {
				return {
					approved: false,
					...(parsed.note === undefined ? {} : { note: parsed.note }),
					...(parsed.reason === undefined ? {} : { reason: parsed.reason }),
				}
			}
			// Transition to `'waiting'` and arm the per-ask timeout before releasing the frame.
			const waiting = this.#openWaiting(call, id, askFrame, signal)
			deferredFrame.resolve(askFrame)
			return waiting
		} catch (error) {
			if (signal.aborted) return false
			throw error
		} finally {
			if (this.#asks.get(call)?.state === 'gating') this.#asks.delete(call)
			deferredFrame.resolve(undefined)
		}
	}

	// Reads each gate result member once inside `attempt` and enforces exact keys and types.
	#parseGateResult(value: unknown): ApprovalGateResult | undefined {
		const read = attempt<ApprovalGateResult | undefined>(() => {
			if (!isRecord(value)) return undefined
			const keys = Object.keys(value)
			const verdict = value.verdict
			if (verdict === 'ask' || verdict === 'allow') {
				return keys.length === 1 ? { verdict } : undefined
			}
			if (verdict !== 'deny') return undefined
			if (!keys.every((key) => key === 'verdict' || key === 'note' || key === 'reason')) {
				return undefined
			}
			const note = value.note
			const reason = value.reason
			if (note !== undefined && (!isString(note) || ARGUMENT_BLANK_PATTERN.test(note))) {
				return undefined
			}
			if (reason !== undefined && !isString(reason)) return undefined
			return {
				verdict: 'deny',
				...(note === undefined ? {} : { note }),
				...(reason === undefined ? {} : { reason }),
			}
		})
		return read.success ? read.value : undefined
	}
}
