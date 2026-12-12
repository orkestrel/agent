import type { AgentErrorCode, AgentResult } from './types.js'
import type { CodedErrorOptions } from '../types.js'
import {
	INTRINSICS,
	holds,
	isObject,
	isFunction,
	isNumber,
	isString,
	isBoolean,
} from '@orkestrel/contract'

// A real error type, not a sentinel. An agent job treats a partial result
// (a job committed early from an abort / budget / timeout) as a failure by default — the
// queue / runner handler throws this so the Queue's retries + a `FlowRunner` instance's fail-fast
// engage. It carries the partial AgentResult so a caller (or a `retries: 0` enqueue that
// rejects with it) can still inspect what accumulated.

/**
 * Reports an {@link AgentInterface} run that ended {@link AgentResult.partial} under a
 * `partial` policy of `false` (the default) — thrown by an agent-job handler (a
 * `createAgentQueue` / `createAgentRunner` job), carrying the partial {@link AgentResult} so
 * the failure stays inspectable, and the machine-readable `code` `'PARTIAL'`.
 *
 * @remarks
 * A partial result means the agent was cancelled (an external `signal` abort, a queue /
 * runner abort threaded in, a `timeout` deadline, or an exhausted token `budget`) rather
 * than finishing naturally. For a durable job that is a failure by default: throwing this
 * lets the Queue's retries re-run the job and a `FlowRunner` instance's fail-fast abort its siblings.
 * Set `partial: true` (see `AgentQueueOptions` / `AgentRunnerOptions`) to treat a
 * partial as success instead, in which case this is never thrown. Narrow a caught value
 * with {@link isAgentJobError} to read `partial`. `code` is the machine-readable condition
 * (`'PARTIAL'` — the only one this error reports), so a `catch` branches on it rather than on
 * the message string.
 */
export class AgentJobError extends Error {
	/** Names the machine-readable condition — `'PARTIAL'`: a job that ended partial under a disallowing policy. */
	readonly code = 'PARTIAL' as const
	/** Holds the partial {@link AgentResult} the cancelled job produced. */
	readonly partial: AgentResult

	constructor(message: string, partial: AgentResult) {
		super(message)
		this.name = 'AgentJobError'
		INTRINSICS.define(this, Symbol.for('@orkestrel/agent.AgentJobError'), { value: this })
		this.partial = partial
	}
}

/**
 * Narrows an unknown caught value to an {@link AgentJobError} through its identity brand and declared members, so a
 * `catch` can recover its `partial` result.
 *
 * @param value - The value to test (typically a `catch` binding or a rejected enqueue)
 * @returns True if `value` is an {@link AgentJobError}; false otherwise
 *
 * @example
 * ```ts
 * try {
 * 	await queue.enqueue(job) // retries: 0 → a partial rejects with the error
 * } catch (error) {
 * 	if (isAgentJobError(error)) keep(error.partial.content) // recover the partial content
 * }
 * ```
 */
export function isAgentJobError(value: unknown): value is AgentJobError {
	return holds(() => {
		if (!(
			value instanceof Error &&
			INTRINSICS.prototype(value) !== Error.prototype &&
			INTRINSICS.describe(value, Symbol.for('@orkestrel/agent.AgentJobError'))?.value === value
		))
			return false
		const code = INTRINSICS.reflect.read(value, 'code')
		if (!(code === 'PARTIAL')) return false
		const partial = INTRINSICS.reflect.read(value, 'partial')
		if (!(isObject(partial) || isFunction(partial))) return false
		const usage = INTRINSICS.reflect.read(partial, 'usage')
		const stop = INTRINSICS.reflect.read(partial, 'stop')
		// Read `value` inside `holds` so a throwing getter or revoked proxy fails closed while every
		// readable `unknown` value `AgentResult.value` admits passes.
		void INTRINSICS.reflect.read(partial, 'value')
		if (stop !== undefined) {
			if (!(isObject(stop) || isFunction(stop))) return false
			const layer = INTRINSICS.reflect.read(stop, 'layer')
			const spent = INTRINSICS.reflect.read(stop, 'usage')
			if (
				!isString(INTRINSICS.reflect.read(stop, 'id')) ||
				!(
					INTRINSICS.reflect.read(stop, 'estimate') === undefined ||
					isNumber(INTRINSICS.reflect.read(stop, 'estimate'))
				) ||
				!(
					spent === undefined ||
					((isObject(spent) || isFunction(spent)) &&
						['prompt', 'completion', 'total'].every((key) =>
							isNumber(INTRINSICS.reflect.read(spent, key)),
						))
				)
			)
				return false
			if (
				layer !== 'model' &&
				!(
					(layer === 'meter' || layer === 'budget') &&
					isNumber(INTRINSICS.reflect.read(stop, 'max')) &&
					isNumber(INTRINSICS.reflect.read(stop, 'consumed'))
				)
			)
				return false
		}
		return (
			isString(INTRINSICS.reflect.read(partial, 'content')) &&
			(INTRINSICS.reflect.read(partial, 'thinking') === undefined ||
				isString(INTRINSICS.reflect.read(partial, 'thinking'))) &&
			isBoolean(INTRINSICS.reflect.read(partial, 'partial')) &&
			(usage === undefined ||
				((isObject(usage) || isFunction(usage)) &&
					['prompt', 'completion', 'total'].every((key) =>
						isNumber(INTRINSICS.reflect.read(usage, key)),
					)))
		)
	})
}

// A real error type, not a sentinel. A run that would share an accounting instance or a
// conversation with a live run would corrupt that accounting or interleave that thread, so
// `stream()` throws this synchronously, before any state mutation or emit, rather than letting the
// runs race. Carries a machine-readable `code` so a
// `catch` branches on `error.code`, mirroring `ConversationError` in `conversations/errors.ts`.

/**
 * Reports an `ask` on an authority that has no approver or that its approver refuses, an authority missing its fallback or a rule's verdict, tools set with no authority, a `builtins` or `delegates` list an agent or run cannot serve, a run sharing accounting or a conversation with a live run, a `limit` that is not a positive safe integer, a name absent from a registry pool, or a strict run's answer that fails its schema. Agent construction, the `stream` and `generate` methods, and registry accessors throw synchronously, before returning a handle or promise; a `'SCHEMA'` refusal rejects the run's `result` instead, and an `'APPROVER'` refusal rejects the promise the `ask` method of an `Authority` or the `ask` handler of an `Approver` returns. Await the call inside `try`/`catch` to catch it.
 *
 * @remarks
 * `'APPROVER'` reports an `ask` on an `Authority` built with no `ask` handler, or an ask an
 * `Approver` refuses: a call framed while no ask waited for it, a second ask for a waiting call, or
 * arguments it cannot render. The agent loop reads it as an unanswered ask and denies the call. Its
 * `context` names the asked `tool`.
 * `'AUTHORITY'` reports an `Authority` built with no valid `fallback`, a rule with no valid `verdict`
 * (its `context` names the `rule` index), and an agent built with `tools` and no `authority`. Each
 * throws at construction, with the options a host passes to correct it in the message.
 * `'BUILTIN'` reports a `builtins` or `delegates` list an `Agent`, a `Ledger`, or an `AgentRun`
 * cannot serve, each thrown at construction: a `builtins` entry that is not a built-in or repeats
 * one, `unload` enabled without `load`, a repeated delegate name, and, on an `Agent` or a `Ledger`,
 * a tool manager holding a tool under an enabled built-in's or a delegate's name. On an `Agent` or
 * a `Ledger`, a malformed `delegates` declaration refuses with `'BUILTIN'`, with these exceptions: an
 * undeclared delegate or scope key uses `'structure'`, an invalid `provider` or `think` uses
 * `'placement'`, and an invalid `limit` uses `'LIMIT'`. On an `AgentRun`, a malformed `delegates`
 * list or entry refuses with a `'bound'` `ContractError`, so only a repeated delegate name reaches
 * `'BUILTIN'`. A run built directly through `AgentRun` shadows a held tool rather than refusing it.
 * `'CONCURRENCY'` reports a run started while another run on the same agent is live, when the
 * run's effective `budget` or `allowance` is an instance a live run holds — the second run's
 * `start()` would replace that instance's signal and race its charges against the first run's — or
 * when a live run is bound to the run's conversation, whose turns the two runs would interleave; its
 * `context` names the `agent` id, and the `conversation` id for a shared conversation. For
 * concurrent runs, use separate agents, or one agent with distinct budget and allowance instances
 * per run and a distinct conversation per run.
 * `'LIMIT'` reports a construction or per-run `limit` that is not a positive safe integer.
 * `'REGISTRY'` reports a rehydration name absent from its registry pool, on `provider` / `tool` /
 * `authority` / `scheduler` / `build`, whose `context` names the `category` and the `name`, and a
 * job `build` refuses as a record, whose `context` holds the contract's `faults` or the
 * `refusals` lines `collectJobRefusals` returns. `'SCHEMA'` reports a `strict` run whose final
 * answer fails the run's `schema`, `contract`, or `check`; it rejects the run's `result`.
 * Narrow a caught value with {@link isAgentError} and branch on `error.code`.
 */
export class AgentError extends Error {
	/** Names the machine-readable condition — `'APPROVER'`: an `ask` on an authority that has no approver, or one its approver refuses; `'AUTHORITY'`: an authority missing its fallback or a rule's verdict, or tools set with no authority; `'BUILTIN'`: a `builtins` or `delegates` list the agent or run cannot serve; `'CONCURRENCY'`: a run sharing accounting or a conversation with a live run; `'LIMIT'`: a `limit` that is not a positive safe integer; `'REGISTRY'`: a rehydration name absent from its registry pool; `'SCHEMA'`: a strict run's final answer that fails the run's schema. */
	readonly code: AgentErrorCode
	/** Holds the values that locate the failure, such as the `agent` id of a refused run, or `undefined` when none were supplied. */
	readonly context: Readonly<Record<string, unknown>> | undefined

	/**
	 * Creates the error with its code, message, and optional cause and context.
	 *
	 * @param code - The machine-readable {@link AgentErrorCode}
	 * @param message - The human-readable description
	 * @param options - The optional {@link CodedErrorOptions}; `cause` reaches `Error.cause` only when present
	 */
	constructor(code: AgentErrorCode, message: string, options?: CodedErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause })
		this.name = 'AgentError'
		INTRINSICS.define(this, Symbol.for('@orkestrel/agent.AgentError'), { value: this })
		this.code = code
		this.context = options?.context
	}
}

/**
 * Narrows an unknown caught value to an {@link AgentError} through its identity brand and declared members, so a `catch`
 * can branch on its `code`.
 *
 * @param value - The value to test (typically a `catch` binding)
 * @returns True if `value` is an {@link AgentError}; false otherwise
 *
 * @example
 * ```ts
 * try {
 * 	agent.stream()
 * } catch (error) {
 * 	if (isAgentError(error) && error.code === 'CONCURRENCY') useSeparateAgents()
 * }
 * ```
 */
export function isAgentError(value: unknown): value is AgentError {
	return holds(() => {
		if (!(
			value instanceof Error &&
			INTRINSICS.prototype(value) !== Error.prototype &&
			INTRINSICS.describe(value, Symbol.for('@orkestrel/agent.AgentError'))?.value === value
		))
			return false
		const code = INTRINSICS.reflect.read(value, 'code')
		if (!(
			code === 'APPROVER' ||
			code === 'AUTHORITY' ||
			code === 'BUILTIN' ||
			code === 'CONCURRENCY' ||
			code === 'LIMIT' ||
			code === 'REGISTRY' ||
			code === 'SCHEMA'
		))
			return false
		const context = INTRINSICS.reflect.read(value, 'context')
		return context === undefined || isObject(context) || isFunction(context)
	})
}
