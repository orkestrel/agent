import type {
	AdapterHandler,
	AgentBuiltin,
	AgentCheckHandler,
	AgentChunk,
	AgentDelegate,
	AgentEventMap,
	AgentInterface,
	AgentOptions,
	AgentResult,
	AgentRunOptions,
	AgentStatus,
	AgentStreamInterface,
	AgentTurn,
	AuthorityContext,
	AuthorityDecision,
	AuthorityInterface,
	AgentRunResult,
	ThinkHandler,
} from './types.js'
import type { ProviderInterface, ProviderRequest, ProviderResult } from '../providers/index.js'
import type {
	AgentContextInterface,
	Recollection,
	ScopeInterface,
	Selection,
} from '../contexts/index.js'
import type { ConversationInterface } from '../conversations/index.js'
import type { Message, ThinkingReplay } from '../types.js'
import type { AbortInterface } from '@orkestrel/abort'
import type { BudgetInterface, MeterInterface, TokenUsage } from '@orkestrel/budget'
import type { AuditFault, ContractInterface, Result } from '@orkestrel/contract'
import type { EmitterInterface } from '@orkestrel/emitter'
import type { ToolCall, ToolDefinition, ToolInterface, ToolResult } from '@orkestrel/tool'
import type { FlowPacerInterface } from '@orkestrel/workflow'
import type { TimeoutInterface } from '@orkestrel/timeout'
import { createAbort } from '@orkestrel/abort'
import { createTokenBudget, createTokenMeter } from '@orkestrel/budget'
import {
	describeFaults,
	attempt,
	canonicalStringify,
	createContract,
	refuseOptionKeys,
	ContractError,
	errorToMessage,
	failure,
	isArray,
	isBoolean,
	isJSONValue,
	isObject,
	isRecord,
	parseJSON,
	pickDefined,
	preview,
	schemaToShape,
	success,
} from '@orkestrel/contract'
import { createTimeout } from '@orkestrel/timeout'
import { Emitter } from '@orkestrel/emitter'
import { createFlowRunner } from '@orkestrel/workflow'
import { AgentContext, createScope, intersectFilters } from '../contexts/index.js'
import {
	AGENT_OPTION_KEYS,
	AGENT_RUN_KEYS,
	ARGUMENT_BLANK_PATTERN,
	AUTHORITY_NOTES,
	BUILTIN_NOTES,
	DEFAULT_AGENT_LIMIT,
	SCOPE_NOTE,
} from './constants.js'
import { agentPromptContract } from './contracts.js'
import { AgentError } from './errors.js'
import { AgentRun } from './AgentRun.js'
import { Channel } from './Channel.js'
import {
	admitAnswer,
	assembleResult,
	chargeUsage,
	denyCall,
	inferStop,
	requireAnswer,
	requireBudget,
	requireBuiltins,
	requireCheck,
	requireContract,
	requireConversation,
	requireDelegates,
	requireLimit,
	requireScope,
	requireAdapter,
	requireThink,
	requireWorkspace,
	resolveDecision,
	settleToolResult,
} from './helpers.js'
import { isAuthorityDecision, isAuthorityOutcome } from './validators.js'
import {
	estimateTokens,
	filterAllowList,
	raceSignal,
	requireAdapterLabels,
	sanitizeUsage,
	stripThinking,
	sumUsage,
} from '../helpers.js'
import {
	isProviderAbortError,
	ProviderError,
	readProviderDelta,
	requireProviderModel,
	requireProviderResult,
} from '../providers/index.js'
import { isAdapterLabels } from '../validators.js'

/**
 * Composes a {@link ProviderInterface}, an {@link AgentContext}, and a
 * {@link ToolManagerInterface} into a bounded context → provider → tools → repeat turn, exposed
 * as both a one-shot `generate` and a live `stream` that share one private run — bounded by the
 * run `signal`, the `timeout`, and the `budget` folded through `AbortSignal.any`, paced by
 * `pacer`, with tool iteration capped at `limit`.
 *
 * @remarks
 * - **One loop, two faces.** A single private async generator (`#execute`) drives the
 *   whole run. `stream` drives it eagerly into a private {@link Channel} and settles `result`
 *   from the outcome the generator returns, through one `.then` — so `result` settles
 *   whether or not the live `events` are drained; `generate` awaits that same
 *   settled `result` — so the two can never diverge.
 * - **The turn.** `#execute` builds the provider input once, then runs up to `limit` turns,
 *   each appending one readonly {@link AgentTurn} record: drive `provider.stream(...)`,
 *   yielding each content delta as a `token` chunk and charging its estimate to the
 *   `allowance` when one is set; reconcile the turn's usage against the `budget`, before a
 *   genuine provider error rejects the run too, and yield a `usage` chunk; if the model
 *   requested tools, yield an `ask` chunk per asked call after its approver is entered,
 *   append the assistant turn, pass them to the tool manager's `execute`
 *   method, yield a `tool` chunk per call, append each tool result message, and continue;
 *   otherwise append the final assistant message and stop. The run's content,
 *   thinking, usage, and stop derive from the turn records. Each assistant message stores its
 *   call's non-empty thinking.
 *   Provider calls and prompt estimates apply the provider's `replay` policy to the working
 *   array; an absent policy means `'none'`.
 * - **Bounded.** Each run arms one cancel through `createAbort({ signal: AbortSignal.any([
 *   …]) })` folding the external `signal`, the `timeout` deadline, and the `budget` and
 *   `allowance` signals; `abort()` fires it. Any trip stops the loop and commits a partial result
 *   (the `result` promise resolves, never rejects, on a cancel) — only a genuine
 *   provider / tool error rejects.
 * - **Paced + capped.** The loop calls the `pacer` object's `yield` method between turns when given; tool
 *   iteration is capped at `limit`.
 * - **Two observation surfaces.** The pull {@link AgentChunk} stream carries `turn` entries and
 *   per-token deltas (+ `usage` / `ask` / `call` / `tool` chunks); the push {@link emitter} ({@link AgentEventMap}) carries
 *   lifecycle + usage/tool/allow/ask/deny moments for fire-and-forget observers. Every event is
 *   emitted directly, after the relevant state transition / settle; the emitter isolates a
 *   listener throw and routes it to its `error` handler (the `error` option), so a buggy
 *   observer can never escape into / reorder / corrupt the settle-once loop — observation is
 *   purely a side-channel.
 *
 * @example
 * ```ts
 * const agent = new Agent(provider, { system: 'You are concise.' })
 * agent.context.messages.add({ role: 'user', content: 'Say hi.' })
 * const result = await agent.generate()
 * ```
 */
export class Agent implements AgentInterface {
	static readonly #schemaContracts = new Map<string, ContractInterface<unknown>>()
	readonly #id: string
	readonly #provider: ProviderInterface
	readonly #replay: ThinkingReplay
	readonly #context: AgentContextInterface
	readonly #limit: number
	readonly #timeoutMs: number | undefined
	readonly #budget: BudgetInterface<TokenUsage> | undefined
	// The meter layer's allowance: the budget each content delta's estimate is charged against while
	// a call streams. `undefined` ⇒ no meter layer; the estimate is still measured for `usage`.
	readonly #allowance: BudgetInterface<TokenUsage> | undefined
	readonly #pacer: FlowPacerInterface | undefined
	readonly #signal: AbortSignal | undefined
	// The gate consulted for each admitted call; `undefined` only on an agent built with no `tools`,
	// where a tool a host adds later through `context.tools` is denied rather than run.
	readonly #authority: AuthorityInterface | undefined
	// True by default: a selection fault rethrows after the `fault` event instead of building from the
	// conversation, and an answer that fails the run's `schema` is refused with a SCHEMA error.
	readonly #strict: boolean
	// The push observation surface — owned, never inherited. The emitter isolates a
	// listener throw (routing it to the `error` handler), so it can never escape into the loop. No
	// `destroy()`: the Agent holds no other teardownable resources, and an `Emitter` owns
	// only listener sets (no timers / handles), so it is reclaimed with the agent — there
	// is no leak to clear, and adding lifecycle the entity does not otherwise need is avoided.
	readonly #emitter: Emitter<AgentEventMap>
	// The built-ins each run serves itself, checked and owned at construction; empty when none is enabled.
	readonly #builtins: readonly AgentBuiltin[]
	// The delegates each run serves itself as tools, checked and owned at construction; empty when none is declared.
	readonly #delegates: readonly AgentDelegate[]
	// The workspace every run renders in place of the active one, checked at construction; a run's
	// own option replaces it.
	readonly #workspace: string | undefined
	// The default per-turn reasoning preference, checked at construction; a run's own option replaces it.
	readonly #think: boolean | ThinkHandler | undefined
	// The default per-turn opaque adapter selector, checked at construction; a run's own option replaces it.
	readonly #adapter: string | readonly string[] | AdapterHandler | undefined
	// The label the last run settled on. `status` derives the live answer from `#runs`, so an
	// overlapping run can never report `done` while another is still in flight.
	#settled: AgentStatus = 'idle'
	// Every in-flight run's abort handle, mapped to the distinct budget and allowance instances that
	// run holds and the conversation it is bound to — a run adds its entry on `stream()` and its
	// settle removes it, so `abort()` fires every live run, not only the most recent, and the
	// concurrency guards read which instances and conversations are held. Per-run, never a single
	// shared slot a later `stream()` could clobber: `generate`/`stream` are reusable and may overlap,
	// and each run must cancel independently (its own `stream.abort()` fires its own handle;
	// `agent.abort()` fires them all).
	readonly #runs = new Map<
		AbortInterface,
		{
			readonly budgets: ReadonlyArray<BudgetInterface<TokenUsage>>
			readonly conversation: ConversationInterface
		}
	>()

	constructor(provider: ProviderInterface, options?: AgentOptions) {
		refuseOptionKeys(options, AGENT_OPTION_KEYS, 'Agent', 'AgentOptions')
		requireProviderModel(provider, 'Agent')
		if (options?.tools !== undefined && options.authority === undefined) {
			throw new AgentError(
				'AUTHORITY',
				"tools are set and no authority is; pass authority: createAuthority({ fallback: { zone: 'default', verdict: 'allow' } }) to allow every call, or rules with a deny fallback",
			)
		}
		this.#limit = requireLimit(options?.limit ?? DEFAULT_AGENT_LIMIT)
		this.#id = crypto.randomUUID()
		this.#provider = provider
		this.#replay = provider.replay ?? 'none'
		this.#context = new AgentContext({
			...(options?.system === undefined ? {} : { system: options.system }),
			...(options?.tools === undefined ? {} : { tools: options.tools }),
			...(options?.instructions === undefined ? {} : { instructions: options.instructions }),
			...(options?.skills === undefined ? {} : { skills: options.skills }),
			...(options?.memos === undefined ? {} : { memos: options.memos }),
			...(options?.workspaces === undefined ? {} : { workspaces: options.workspaces }),
			...(options?.scope === undefined ? {} : { scope: options.scope }),
			...(options?.conversations === undefined ? {} : { conversations: options.conversations }),
			...(options?.select === undefined ? {} : { select: options.select }),
			...(options?.recollect === undefined ? {} : { recollect: options.recollect }),
		})
		// A built-in runs only behind an authority, as a tool does, and the run serves its name itself,
		// so the host's manager may hold no tool under it.
		this.#builtins = requireBuiltins(options?.builtins, this.#context.tools)
		if (this.#builtins.length > 0 && options?.authority === undefined) {
			throw new AgentError(
				'AUTHORITY',
				"builtins are set and no authority is; pass authority: createAuthority({ fallback: { zone: 'default', verdict: 'allow' } }) to allow every call, or rules with a deny fallback",
			)
		}
		this.#delegates = requireDelegates(options?.delegates, this.#context.tools)
		if (this.#delegates.length > 0 && options?.authority === undefined) {
			throw new AgentError(
				'AUTHORITY',
				"delegates are set and no authority is; pass authority: createAuthority({ fallback: { zone: 'default', verdict: 'allow' } }) to allow every call, or rules with a deny fallback",
			)
		}
		this.#workspace = requireWorkspace(options?.workspace)
		this.#think = requireThink(options?.think)
		this.#adapter = requireAdapter(options?.adapter)
		this.#timeoutMs = options?.timeout
		this.#budget = options?.budget
		this.#allowance = options?.allowance
		this.#pacer = options?.pacer
		this.#signal = options?.signal
		this.#authority = options?.authority
		this.#strict = options?.strict ?? true
		this.#emitter = new Emitter<AgentEventMap>(options)
	}

	get id(): string {
		return this.#id
	}

	get emitter(): EmitterInterface<AgentEventMap> {
		return this.#emitter
	}

	get status(): AgentStatus {
		// Derived, never stored: a live run outranks any settled label, so overlapping runs can
		// never report `done` while one is still in flight, and a settled `error` is not erased
		// by a later run's `done` until that later run itself settles.
		return this.#runs.size > 0 ? 'running' : this.#settled
	}

	get context(): AgentContextInterface {
		return this.#context
	}

	generate<T = unknown>(options?: AgentRunOptions<T>): Promise<AgentResult<T>> {
		// Zero loop logic of its own — start the stream (whose eager drive settles `result`
		// independently of any consumer) and await that same settled result, so `generate`
		// and `stream` can never diverge. No manual drain needed: the drive runs regardless.
		return this.stream(options).result
	}

	stream<T = unknown>(options?: AgentRunOptions<T>): AgentStreamInterface<T> {
		refuseOptionKeys(options, AGENT_RUN_KEYS, 'Agent', 'AgentRunOptions')
		// The prompt is checked exactly before every other guard, so a refused prompt starts nothing.
		const prompt = options?.prompt
		if (prompt !== undefined && !agentPromptContract.is(prompt)) {
			// A contract error's context declares no faults, so they travel in the text it carries.
			const faults = attempt(() =>
				describeFaults(agentPromptContract.audit(prompt), agentPromptContract.schema),
			)
			throw new ContractError(
				`Agent: prompt must be an exact AgentPrompt${faults.success ? `\n${faults.value}` : ''}`,
				{
					code: 'placement',
					context: {
						path: ['options', 'prompt'],
						limit: 'AgentPrompt',
						received: preview(prompt),
					},
				},
			)
		}
		// Contract and check guards run synchronously before prompt append or `start()`, returning a
		// frozen single-read snapshot so foreign contract getters are never read a second time.
		const contract = requireContract(options?.contract, options?.schema)
		const check = requireCheck(options?.check, contract)
		// A run's `workspace` and `think` replace the agent's defaults, and refused ones start nothing.
		const workspace = requireWorkspace(options?.workspace) ?? this.#workspace
		const think = options?.think === undefined ? this.#think : requireThink(options.think)
		const adapter = options?.adapter === undefined ? this.#adapter : requireAdapter(options.adapter)
		// Resolve effective per-run bounds — a per-run override wins, else the construction
		// default. `limit`, `budget`, and `allowance` also thread into `#execute` (the loop bound,
		// the reconcile, and the mid-stream meter); each budget is the same instance folded into
		// `#combineSignals`, so its trip both aborts the run and is the budget the run charges.
		const limit = options?.limit === undefined ? this.#limit : requireLimit(options.limit)
		// Both bounds are checked before the concurrency guard and before either `start()`, so a
		// refused bound leaves the other untouched and nothing emitted.
		const budget = requireBudget(options?.budget ?? this.#budget, 'budget')
		const allowance = requireBudget(options?.allowance ?? this.#allowance, 'allowance')
		// The distinct accounting instances this run holds, cost budget first: an allowance that is
		// the budget itself is held, started, and folded once.
		const held = [budget, allowance].filter(
			(one, index, all): one is BudgetInterface<TokenUsage> =>
				one !== undefined && all.indexOf(one) === index,
		)
		// Concurrency guard: a budget instance carries one signal that `start()` replaces — a second
		// live run on it would race the first run's accounting or orphan its bound. Thrown
		// synchronously, before any state mutation or emit, so a sequential/awaited caller is never
		// affected and runs holding distinct budget instances still overlap.
		if ([...this.#runs.values()].some((live) => live.budgets.some((one) => held.includes(one)))) {
			throw new AgentError(
				'CONCURRENCY',
				'a live run on this agent holds this budget or allowance instance; use separate agents or distinct instances per run',
				{ context: { agent: this.#id } },
			)
		}
		// A run scope that is not a scope is refused before any state changes.
		const scope = requireScope(options?.scope)
		// The run binds its conversation here, at the call: a later `switch`, `open`, `remove`,
		// `clear`, or same-id `add` moves the pointer, never this run. One live run per conversation —
		// two would interleave their turns in one thread — refused synchronously, before any `start()`
		// or emit, like the guard above.
		const conversation = requireConversation(options?.conversation) ?? this.#context.messages
		if ([...this.#runs.values()].some((live) => live.conversation === conversation)) {
			throw new AgentError(
				'CONCURRENCY',
				'a live run on this agent holds this conversation; await it or bind the run to another conversation',
				{ context: { agent: this.#id, conversation: conversation.id } },
			)
		}
		// The deadline is created unarmed: its signal keeps its identity when `start()` arms it, so
		// it can be composed first and armed only after nothing left can throw.
		const timeoutMs = options?.timeout ?? this.#timeoutMs
		const timeout = timeoutMs === undefined ? undefined : createTimeout({ ms: timeoutMs })
		// The run's own entity: its built-in tools, and the view its turns and builds share. It is
		// built before the first state change, so nothing throws once the run mutates the agent.
		const run = new AgentRun({
			context: this.#context,
			conversation,
			...pickDefined({ scope, workspace }),
			builtins: this.#builtins,
			delegates: this.#delegates,
			handler: (spec, call, task, runSignal) =>
				this.#delegate(conversation, scope, budget, allowance, spec, call, task, runSignal),
		})
		// The prompt joins the conversation from its named members after every guard, before `start()`.
		if (prompt !== undefined) {
			conversation.add({
				role: 'user',
				content: prompt.content,
				...(prompt.images === undefined ? {} : { images: prompt.images }),
			})
		}
		// `start()` replaces each held budget's signal, so it precedes the composition that reads it.
		for (const one of held) one.start()
		// Fold every present bound (external signal + a per-run signal + deadline + budget +
		// allowance) into one cancel the run races against; this run's own `abort()` fires this handle.
		const signal = this.#combineSignals(timeout, budget, allowance, options?.signal)
		const abort = createAbort(signal === undefined ? {} : { signal })
		timeout?.start()
		this.#runs.set(abort, { budgets: held, conversation })
		// Observe the run begin — after the run joins `#runs` (which is what `status` derives
		// `running` from), so a swallowed listener throw can't perturb the state the drive is
		// about to change.
		this.#emitter.emit('start', this.id)
		const channel = new Channel<AgentChunk>()
		const settled = Promise.withResolvers<AgentResult<T>>()
		// Kick off the eager drive synchronously (not lazily on first `events` pull): it drives
		// `#execute` into the channel, and the run settles from its outcome regardless of whether
		// anyone drains `events`. The per-run `think` / `schema` / `contract` preferences ride through to
		// `provider.stream`; `limit` / `budget` / `allowance` ride through as the effective run bounds.
		void this.#drive(
			abort,
			run,
			channel,
			think,
			adapter,
			options?.schema,
			contract,
			check,
			limit,
			budget,
			allowance,
		).then(
			(outcome) => this.#finish(abort, timeout, channel, settled, limit, outcome),
			(error: unknown) => this.#fail(abort, timeout, channel, settled, error),
		)
		// An abandoned handle (neither `events` drained nor `result` awaited) must not surface an
		// unhandledRejection on a genuine error — guard the public result, where the rejection lives
		// (`#fail` rejects `settled` without re-throwing, so the drive's settle itself resolves).
		// A caller who awaits `result` still gets the rejection: `.catch` returns a derived promise, it
		// does not consume the original's rejection.
		settled.promise.catch(() => {})
		return {
			events: this.#drainEvents(channel, abort),
			result: settled.promise,
			// Fire this run's own handle (the closed-over `abort`), never a shared field a
			// later `stream()` could have replaced — so a handle's `abort()` always cancels
			// the run it belongs to, even when runs overlap.
			abort: abort.abort.bind(abort),
		}
	}

	abort(reason?: unknown): void {
		// Cancel every in-flight run — iterate a snapshot so a settle-driven `#runs.delete`
		// (a cancelled run unwinding) can't disturb the walk. Aborting is idempotent, so an
		// already-finished or already-cancelled handle is a harmless no-op.
		for (const abort of [...this.#runs.keys()]) abort.abort(reason)
	}

	// Settles a finished or cancelled run: the deadline clears, the run leaves `#runs` (releasing its
	// budget instances), the channel closes, and the assembled result resolves before it is observed.
	// A cancel still resolves a partial, so a cancelled run emits `abort` (the cancel reason) then
	// `finish`; limit exhaustion is not a cancel and emits `exhaust` (the turn count) instead. Every
	// emit follows the resolve, so an isolated listener throw can't reorder the settle.
	#finish<T>(
		abort: AbortInterface,
		timeout: TimeoutInterface | undefined,
		channel: Channel<AgentChunk>,
		settled: PromiseWithResolvers<AgentResult<T>>,
		limit: number,
		outcome: AgentRunResult<T>,
	): void {
		timeout?.clear()
		this.#runs.delete(abort)
		this.#settled = 'done'
		channel.close()
		const result = assembleResult(outcome)
		settled.resolve(result)
		if (outcome.exhausted) this.#emitter.emit('exhaust', limit)
		else if (outcome.partial) this.#emitter.emit('abort', abort.signal.reason)
		this.#emitter.emit('finish', result)
	}

	// Settles a run a genuine (non-cancel) provider / tool error stopped: the channel fails, the
	// result rejects, and the failure is observed after the reject.
	#fail<T>(
		abort: AbortInterface,
		timeout: TimeoutInterface | undefined,
		channel: Channel<AgentChunk>,
		settled: PromiseWithResolvers<AgentResult<T>>,
		error: unknown,
	): void {
		abort.abort(error)
		timeout?.clear()
		this.#runs.delete(abort)
		this.#settled = 'error'
		channel.fail(error)
		settled.reject(error)
		this.#emitter.emit('error', error)
	}

	// Drives `#execute` by hand, pushing each chunk into the channel, and returns the generator's
	// return value; a genuine provider / tool error rejects. `for await` would discard the return.
	async #drive<T>(
		abort: AbortInterface,
		run: AgentRun,
		channel: Channel<AgentChunk>,
		think: boolean | ThinkHandler | undefined,
		adapter: string | readonly string[] | AdapterHandler | undefined,
		schema: Readonly<Record<string, unknown>> | undefined,
		contract: ContractInterface<T> | undefined,
		check: AgentCheckHandler<T> | undefined,
		limit: number,
		budget: BudgetInterface<TokenUsage> | undefined,
		allowance: BudgetInterface<TokenUsage> | undefined,
	): Promise<AgentRunResult<T>> {
		const steps = this.#execute(
			abort,
			run,
			channel,
			think,
			adapter,
			schema,
			contract,
			check,
			limit,
			budget,
			allowance,
		)
		for (;;) {
			const next = await steps.next()
			if (next.done === true) return next.value
			channel.push(next.value)
		}
	}

	// The live event stream: drain the channel the drive writes into, yielding each `AgentChunk` as it
	// is pushed (and throwing if the drive called `fail` on the channel). Its `return()` — fired when
	// a consumer exits with `break` early — fires the turn abort, so the run stops promptly: the drive
	// then completes the loop with `partial: true`, calls `clear` on the deadline, and settles
	// `result` to a non-misleading `{ partial: true }`, leaving `status` no longer `running`.
	async *#drainEvents(
		channel: Channel<AgentChunk>,
		abort: AbortInterface,
	): AsyncGenerator<AgentChunk, void> {
		try {
			yield* channel.drain()
		} finally {
			// Early break (consumer stopped pulling): cancel the run so the drive unwinds and
			// settles partial. A natural end reaches here too with the signal already done, so
			// this abort is a harmless no-op then.
			abort.abort()
		}
	}

	// The core loop, shared by generate + stream. Builds the provider input once, then runs turns up
	// to `limit`, appending each turn's readonly record, and continues only while the latest turn
	// requested tools. A cancel (the bound abort) ends a turn with a `cancel` record — it never
	// throws; only a genuine provider / tool error propagates. Every record is local to one call, so
	// concurrent runs share nothing, and the settled `AgentRunResult` derives from the records.
	// Each turn runs in this generator, which delegates only the provider stream to `#provide` and the
	// ask pass to `#approve`: a delta crosses these two layers before `#drive` pushes it, and no
	// per-turn generator settles between a turn's chunks. Every further layer would let a consumer's
	// early `return()` cancel the provider a step sooner.
	async *#execute<T>(
		abort: AbortInterface,
		run: AgentRun,
		channel: Channel<AgentChunk>,
		think: boolean | ThinkHandler | undefined,
		adapter: string | readonly string[] | AdapterHandler | undefined,
		schema: Readonly<Record<string, unknown>> | undefined,
		contract: ContractInterface<T> | undefined,
		check: AgentCheckHandler<T> | undefined,
		limit: number,
		budget: BudgetInterface<TokenUsage> | undefined,
		allowance: BudgetInterface<TokenUsage> | undefined,
	): AsyncGenerator<AgentChunk, AgentRunResult<T>> {
		const conversation = run.conversation
		// `contract` is the frozen single-read snapshot from `requireContract`, so reading its own
		// `schema` field here touches no foreign getter.
		const contractSchema =
			contract !== undefined && isRecord(contract.schema) ? contract.schema : undefined
		const effectiveSchema = schema ?? contractSchema
		// The request is the user message that ends the conversation at run entry.
		const last = conversation.messages().at(-1)
		const request = last?.role === 'user' ? last : undefined
		// The entry build renders what the run shows from its first request, so the view is resolved first.
		run.observe()
		// `#recollect` and `#select` return `undefined` synchronously when no handler runs, so the
		// default path awaits nothing before the first provider request.
		const recollecting = this.#recollect(run, request, abort, budget)
		const recollected =
			recollecting === undefined
				? { recollection: undefined, usage: undefined }
				: await recollecting
		const selecting = abort.signal.aborted
			? undefined
			: this.#select(run, request, abort, budget, recollected.recollection)
		const selected =
			selecting === undefined
				? {
						messages: this.#build(
							run,
							undefined,
							abort.signal.aborted ? undefined : recollected.recollection,
						),
						usage: undefined,
					}
				: await selecting
		const entryUsage =
			recollected.usage === undefined
				? selected.usage
				: selected.usage === undefined
					? recollected.usage
					: sumUsage(recollected.usage, selected.usage)
		const entry = { messages: selected.messages, usage: entryUsage }
		// One readonly record per turn and whether that turn ended with any failed or denied tool call;
		// the turn index is the list length.
		const turns: Array<AgentTurn<T>> = []
		const failures: boolean[] = []
		// One turn per step: observe it, pace the boundary, compose the request, stream the provider,
		// reconcile the usage, then dispatch the requested tools or record the final answer. A cancel
		// appends a `cancel` record, which ends the loop; a genuine error throws. The section before
		// the provider call adds no `await` on the default path, so the provider's `stream()` is
		// entered in `agent.stream()`'s own call.
		while (turns.length < limit && (turns.at(-1)?.outcome ?? 'tools') === 'tools') {
			const index = turns.length
			const failed = failures.at(-1) ?? false
			const prior = turns.at(-1)?.messages ?? entry.messages
			// The record of a turn a cancel stopped before its provider call.
			const stopped: AgentTurn<T> = {
				content: '',
				thinking: undefined,
				usage: undefined,
				messages: prior,
				outcome: 'cancel',
				partial: true,
				estimate: undefined,
				interrupted: false,
				truncated: false,
			}
			// Observe each turn begin (the turn index). The emitter isolates a listener throw, so it
			// can't perturb the turn that immediately follows.
			this.#emitter.emit('turn', index)
			// Pace between expensive turns — never before the first. The yield is raced against the run
			// signal, so a pacer that ignores it still ends on a cancel; a cancel landing at the turn
			// boundary surfaces here as a throw and stops the turn like any cancel, while a genuine
			// pacer fault propagates.
			const pacer = this.#pacer
			if (index > 0 && pacer !== undefined) {
				try {
					await raceSignal(pacer.yield({ signal: abort.signal }), abort.signal)
				} catch (error) {
					if (!abort.signal.aborted) throw error
				}
			}
			if (abort.signal.aborted) {
				turns.push(stopped)
				failures.push(false)
				continue
			}
			// Snapshot the ceiling before listeners can change the active scope this turn: the context
			// scope intersected with the run scope, each list read one time into an owned copy; then
			// what the turn shows within it, and what it advertises. A head built with another view is
			// rebuilt over the selection it rendered, with every message added since kept after it.
			const stale = run.observe()
			const base = stale ? this.#refresh(run, prior) : prior
			const names = run.ceiling.tools
			const advertised = run.advertised
			// The instance each advertised name holds at this point: every decision of this turn applies
			// to it, and a built-in's name reads the run's own instance.
			const held = new Map(
				advertised.map((definition) => [definition.name, run.tool(definition.name)]),
			)
			const definitions = advertised.length > 0 ? advertised : undefined
			const resolvedThink =
				typeof think === 'function'
					? think({
							index,
							tools: definitions?.length ?? 0,
							schema: effectiveSchema !== undefined,
							failed,
						})
					: think
			if (resolvedThink !== undefined && !isBoolean(resolvedThink)) {
				throw new ContractError('Agent: think handler must return a boolean or undefined', {
					code: 'placement',
					context: {
						path: ['options', 'think'],
						limit: 'boolean | undefined',
						received: preview(resolvedThink),
					},
				})
			}
			const adapters = [
				...new Set(
					(run.disclosure?.skills ?? []).flatMap((name) => {
						const skillAdapter = this.#context.skills.skill(name)?.adapter
						return skillAdapter === undefined
							? []
							: isArray(skillAdapter)
								? skillAdapter
								: [skillAdapter]
					}),
				),
			]
			const rawAdapter =
				typeof adapter === 'function'
					? adapter({
							index,
							tools: definitions?.length ?? 0,
							schema: effectiveSchema !== undefined,
							failed,
							adapters,
						})
					: adapter
			const resolvedAdapter =
				rawAdapter === undefined
					? undefined
					: requireAdapterLabels(rawAdapter, 'Agent', ['options', 'adapter'])
			const options: ProviderRequest['options'] =
				resolvedThink === undefined &&
				effectiveSchema === undefined &&
				resolvedAdapter === undefined
					? undefined
					: {
							...(resolvedThink === undefined ? {} : { think: resolvedThink }),
							...(effectiveSchema === undefined ? {} : { schema: effectiveSchema }),
							...(resolvedAdapter === undefined ? {} : { adapter: resolvedAdapter }),
						}
			// The request the provider receives: composed once from the replay-filtered messages and
			// this turn's tool and option snapshot, then frozen one level deep so a `request` listener
			// reads it and cannot change what is dispatched.
			const dispatch = this.#compose(base, definitions, options)
			Object.freeze(dispatch.messages)
			if (dispatch.tools !== undefined) Object.freeze(dispatch.tools)
			this.#emitter.emit('request', index, Object.freeze(dispatch), conversation)
			// A run aborted while the turn's `request` listeners ran sends nothing for the turn: it ends
			// as a cancel stopped before its provider call.
			if (abort.signal.aborted) {
				turns.push({ ...stopped, messages: base })
				failures.push(false)
				continue
			}
			// Mark provider entry before entering `#provide` without suspending `#execute` to a microtask.
			channel.push({ category: 'turn', index })
			// The turn's streamed content, one entry per content delta; the meter charges only when an
			// allowance exists.
			const streamed: string[] = []
			const meter =
				allowance === undefined
					? undefined
					: createTokenMeter({ budget: allowance, estimator: estimateTokens })
			const provided = yield* this.#provide(dispatch, abort.signal, streamed, meter)
			const settled = this.#reconcile(
				provided,
				abort,
				streamed,
				base,
				meter,
				budget,
				allowance,
				resolvedAdapter,
			)
			if (!provided.success) {
				turns.push({ ...settled, outcome: 'cancel', partial: true })
				failures.push(false)
				continue
			}
			const result = provided.value
			const recorded = settled.thinking === undefined ? {} : { thinking: settled.thinking }
			if (settled.usage !== undefined) {
				// Observe this turn's usage — the result already exists; emit beside the yield.
				this.#emitter.emit('usage', settled.usage, settled.estimate)
				yield { category: 'usage', usage: settled.usage, estimate: settled.estimate }
			}
			if (result.tools !== undefined && result.tools.length > 0) {
				const admittedCalls = filterAllowList(names, result.tools, (call) => call.name)
				const authorization = this.#authorize(run, result.tools, admittedCalls, advertised, held)
				// The ask pass runs only for an asked call, so a turn with no `ask` verdict adds no `await`.
				if (authorization.asked.length > 0 && !abort.signal.aborted) {
					yield* this.#approve(run, authorization, abort.signal)
				}
				if (!abort.signal.aborted) this.#confirm(run, authorization, advertised)
				if (abort.signal.aborted) {
					turns.push({ ...settled, outcome: 'cancel', partial: true, truncated: false })
					failures.push(false)
					continue
				}
				const assistant = conversation.add({
					role: 'assistant',
					content: result.content,
					calls: result.tools,
					...recorded,
				})
				// A tool manager that rejects stops the run; its assistant turn leaves with it, so the
				// conversation never holds a call group with no results.
				const dispatched = await this.#dispatch(
					run,
					result.tools,
					abort.signal,
					authorization,
					advertised,
					channel,
				).catch((error: unknown) => {
					conversation.remove(assistant.id)
					throw error
				})
				// One tool message per call, appended per step of a loop that yields, so the stored call
				// group is always whole: a position with no result reads as a denial.
				const replies: Message[] = []
				const outcomes: ToolResult[] = []
				for (const [position, call] of result.tools.entries()) {
					const raw = dispatched.results[position]
					const denied = dispatched.denied.has(position) || raw === undefined
					const { outcome, content } = settleToolResult(raw ?? denyCall(call, undefined))
					outcomes.push(outcome)
					// Observe the dispatched tool + its result — beside the `tool` yield (the result
					// already exists). Carries the same pair the chunk carries.
					this.#emitter.emit('tool', call, outcome)
					yield { category: 'tool', call, result: outcome, denied }
					// `call` comes from the paired call rather than the result's `id`, so tool message
					// `position` names `calls[position]` even when a supplied tool manager returns another id.
					replies.push(conversation.add({ role: 'tool', content, call: call.id }))
				}
				// Retain `settled.truncated` so exhausting `limit` on a truncated tool turn keeps its
				// `model` stop, unless a cancel or budget abort landed during dispatch.
				turns.push({
					...settled,
					messages: [...base, assistant, ...replies],
					outcome: 'tools',
					partial: true,
					truncated: settled.truncated && !abort.signal.aborted,
				})
				failures.push(outcomes.some((one) => !one.success))
				continue
			}
			// No tools: this turn's content is the final answer. A truncated answer is the model's stop,
			// and a cancel already settles the run, so neither meets the schema or contract.
			const admitted =
				contract !== undefined && result.truncated !== true && !abort.signal.aborted
					? attempt(() => admitAnswer(result.content, contract, check))
					: undefined
			if (admitted !== undefined && !admitted.success && !abort.signal.aborted) {
				if (this.#strict) throw admitted.error
				this.#emitter.emit('fault', admitted.error)
			}
			if (schema !== undefined && result.truncated !== true && !abort.signal.aborted) {
				const answered = attempt(() => this.#requireSchemaAnswer(result.content, schema))
				if (!answered.success) {
					if (this.#strict) throw answered.error
					this.#emitter.emit('fault', answered.error)
				}
			}
			conversation.add({ role: 'assistant', content: result.content, ...recorded })
			turns.push({
				...settled,
				content: result.content,
				outcome: 'answer',
				partial: abort.signal.aborted,
				...(admitted?.success && !abort.signal.aborted ? { value: admitted.value } : {}),
			})
			failures.push(false)
		}
		const final = turns.at(-1)
		const thinkings = turns.flatMap((turn) => (turn.thinking === undefined ? [] : [turn.thinking]))
		const partial = final?.partial ?? abort.signal.aborted
		return {
			content:
				final?.outcome === 'answer' ? final.content : turns.map((turn) => turn.content).join(''),
			thinking: thinkings.length === 0 ? undefined : thinkings.join('\n\n'),
			// Every turn's usage, then the entry selection's.
			usage: [...turns.map((turn) => turn.usage), entry.usage].reduce<TokenUsage | undefined>(
				(total, one) => (one === undefined ? total : sumUsage(total, one)),
				undefined,
			),
			partial,
			// Every allowed turn requested tools; a cancel during the last one is an `abort`, never an
			// `exhaust`, so the signal is read here.
			exhausted: final?.outcome === 'tools' && !abort.signal.aborted,
			stop: inferStop(abort.signal.reason, allowance, budget, this.#provider.id, final),
			...(!partial && final?.outcome === 'answer' && final.value !== undefined
				? { value: final.value }
				: {}),
		}
	}

	// Settles one provider call into its turn's record fields, charges the cost budget at the one
	// charge site, then rethrows a genuine failure. A cancelled call's fields still describe what it
	// streamed; the caller adds the ending.
	#reconcile(
		provided: Result<ProviderResult>,
		abort: AbortInterface,
		streamed: readonly string[],
		messages: readonly Message[],
		meter: MeterInterface | undefined,
		budget: BudgetInterface<TokenUsage> | undefined,
		allowance: BudgetInterface<TokenUsage> | undefined,
		resolvedAdapter: string | readonly string[] | undefined,
	) {
		// Read before any reconcile: an abort seen here landed while the call ran, and a charge that
		// trips a bound later in this method cannot turn a genuine failure into a partial.
		const interrupted = abort.signal.aborted
		// The abort partial of an interrupted call is the only carrier of its reasoning and usage; the
		// streamed deltas already hold its content. A genuine failure contributes no usage.
		const partial =
			!provided.success && interrupted && isProviderAbortError(provided.error)
				? provided.error.partial
				: undefined
		const surfaced = provided.success ? provided.value.thinking : partial?.thinking
		const thinking = surfaced !== undefined && surfaced.length > 0 ? surfaced : undefined
		const content = streamed.join('')
		const estimate = estimateTokens(content)
		// A settled result's usage crossed the provider-result door; only an abort partial is sanitized.
		const usage = provided.success
			? provided.value.usage
			: partial?.usage === undefined
				? undefined
				: sanitizeUsage(partial.usage)
		// The one charge site for every path, a genuine failure included. The estimate is already on
		// the cost budget only when the meter charged that same instance; a call that reported no usage
		// keeps its estimate on the cost budget, unless the meter put it there.
		const charged = allowance === budget ? (meter?.charged ?? 0) : 0
		const billed =
			usage ??
			(allowance === budget ? undefined : { prompt: 0, completion: estimate, total: estimate })
		if (billed !== undefined) chargeUsage(budget, billed, charged)
		if (!provided.success && !interrupted) throw provided.error
		const partialAdapter = isAdapterLabels(partial?.adapter)
			? requireAdapterLabels(partial.adapter, 'Agent', ['partial', 'adapter'])
			: undefined
		const adapter = provided.success
			? (provided.value.adapter ?? resolvedAdapter)
			: (partialAdapter ?? resolvedAdapter)
		return {
			content,
			thinking,
			usage,
			messages,
			estimate,
			interrupted,
			truncated: provided.success && provided.value.truncated === true,
			...(adapter === undefined ? {} : { adapter }),
		}
	}

	// Composes the exact request one provider dispatch sends: the working messages after the
	// provider's replay policy, the advertised tool definitions, and the per-call `think` / `schema`
	// options. Keys are omitted when undefined, so the provider receives no tools and no options
	// object when there are none. The request owns its messages array, a shallow copy after the
	// replay filter, because that filter returns the working array itself for a policy that keeps
	// every message. The `request` event reads this object and `#provide` sends it, so the observed
	// and the dispatched request can never diverge.
	#compose(
		messages: readonly Message[],
		tools: ProviderRequest['tools'],
		options: ProviderRequest['options'],
	): ProviderRequest {
		return {
			messages: [...stripThinking(messages, this.#replay)],
			...(tools === undefined ? {} : { tools: [...tools] }),
			...(options === undefined ? {} : { options }),
		}
	}

	// The recollect site: the handler's pending recollection settled into the recollection and
	// spent usage, or `undefined` synchronously when no handler runs.
	#recollect(
		run: AgentRun,
		request: Message | undefined,
		abort: AbortInterface,
		budget: BudgetInterface<TokenUsage> | undefined,
	) {
		const pending =
			request === undefined
				? undefined
				: this.#context.recollect(run.conversation, request, abort.signal, run.scope)
		return pending === undefined
			? undefined
			: pending.then(
					(recollection) => this.#adoptRecollection(recollection, abort, budget),
					(error: unknown) => this.#rejectRecollection(error, abort),
				)
	}

	// A resolved recollection: charge its usage before the abort check, report each recovered error,
	// emit `recollect`, and fail or continue per `strict`. A cancelled site emits no `recollect`.
	#adoptRecollection(
		recollection: Recollection,
		abort: AbortInterface,
		budget: BudgetInterface<TokenUsage> | undefined,
	) {
		const usage = recollection.usage === undefined ? undefined : sanitizeUsage(recollection.usage)
		if (usage !== undefined) chargeUsage(budget, usage, 0)
		if (abort.signal.aborted) return { recollection: undefined, usage }
		for (const recovery of recollection.recoveries ?? []) this.#emitter.emit('fault', recovery)
		if (abort.signal.aborted) return { recollection: undefined, usage }
		if (recollection.fault !== undefined) {
			this.#emitter.emit('fault', recollection.fault)
			if (abort.signal.aborted) return { recollection: undefined, usage }
			if (this.#strict) throw recollection.fault
		}
		this.#emitter.emit('recollect', recollection)
		if (abort.signal.aborted) return { recollection: undefined, usage }
		return {
			recollection: recollection.fault === undefined ? recollection : undefined,
			usage,
		}
	}

	// A rejected recollection: a fault unless cancelled, rethrown under `strict`, else no recollection.
	#rejectRecollection(error: unknown, abort: AbortInterface) {
		if (!abort.signal.aborted) {
			this.#emitter.emit('fault', error)
			if (this.#strict && !abort.signal.aborted) throw error
		}
		return { recollection: undefined, usage: undefined }
	}

	// The select site: the handler's pending selection settled into the working messages and the
	// usage it spent, or `undefined` when there is no request or no handler, so the caller builds from
	// the conversation's `messages()` without an await.
	#select(
		run: AgentRun,
		request: Message | undefined,
		abort: AbortInterface,
		budget: BudgetInterface<TokenUsage> | undefined,
		recollection: Recollection | undefined,
	) {
		const pending =
			request === undefined
				? undefined
				: this.#context.select(run.conversation, request, abort.signal, run.scope)
		return pending === undefined
			? undefined
			: pending.then(
					(selection) => this.#adopt(run, selection, abort, budget, recollection),
					(error: unknown) => this.#reject(run, error, abort, recollection),
				)
	}

	// A resolved selection: charge its usage before the abort check, because judge calls were spent
	// either way and the charge can itself trip the run's bound; report each recovered error, then
	// build from it unless a cancel or a strict fault intervenes. A cancelled site builds from the
	// conversation's `messages()` and emits no `select`.
	#adopt(
		run: AgentRun,
		selection: Selection,
		abort: AbortInterface,
		budget: BudgetInterface<TokenUsage> | undefined,
		recollection: Recollection | undefined,
	) {
		const usage = selection.usage === undefined ? undefined : sanitizeUsage(selection.usage)
		if (usage !== undefined) chargeUsage(budget, usage, 0)
		if (abort.signal.aborted) return { messages: this.#build(run), usage }
		for (const recovery of selection.recoveries ?? []) this.#emitter.emit('fault', recovery)
		if (abort.signal.aborted) return { messages: this.#build(run), usage }
		if (selection.fault !== undefined) {
			this.#emitter.emit('fault', selection.fault)
			if (abort.signal.aborted) return { messages: this.#build(run), usage }
			if (this.#strict) throw selection.fault
		}
		const messages = this.#build(run, selection, recollection)
		this.#emitter.emit('select', selection)
		return { messages, usage }
	}

	// A rejected selection: a fault unless cancelled, rethrown under `strict`, then the default build.
	#reject(
		run: AgentRun,
		error: unknown,
		abort: AbortInterface,
		recollection: Recollection | undefined,
	) {
		if (!abort.signal.aborted) {
			this.#emitter.emit('fault', error)
			// A `fault` listener can cancel the run synchronously; the cancel then wins over `strict`.
			if (this.#strict && !abort.signal.aborted) throw error
		}
		return {
			messages: this.#build(run, undefined, abort.signal.aborted ? undefined : recollection),
			usage: undefined,
		}
	}

	// Every build of a run renders its bound conversation: a selection's messages when one is given,
	// else that conversation's `messages()`, never the pointer a later `switch` may have moved, under
	// the context scope intersected with the run scope, with what the run's last view shows. The run
	// records the selection, the recollection, the built length, and that view, which the next turn compares.
	#build(run: AgentRun, selection?: Selection, recollection?: Recollection): readonly Message[] {
		const rendered = selection ?? { messages: run.conversation.messages(), judgments: [] }
		const scope = run.snapshot
		const disclosure = run.disclosure
		const messages = this.#context.build({
			selection: rendered,
			...(recollection === undefined ? {} : { recollection }),
			...(scope === undefined ? {} : { scope }),
			...(disclosure === undefined ? {} : { disclosure }),
			...(run.switchable ? { switchable: true } : {}),
		})
		run.record(rendered, messages.length, recollection)
		return messages
	}

	// Rebuilds a working head over the selection and recollection it rendered and keeps every message
	// added after it, so no stored message enters twice and the additions keep their ids.
	#refresh(run: AgentRun, messages: readonly Message[]): readonly Message[] {
		const added = messages.slice(run.length)
		return [...this.#build(run, run.selection, run.recollection), ...added]
	}

	// Evaluate policy and emit each verdict before the run's final pre-dispatch abort guard, in call
	// order with no `await`: policy callbacks and decision listeners can cancel the run synchronously.
	// Only an `allow` verdict enters the allowed map, seated with the instance the turn held when it
	// advertised the call; an asked call is queued with that same instance, so a decision applies to
	// that instance alone and a tool replaced later is refused.
	#authorize(
		run: AgentRun,
		calls: readonly ToolCall[],
		admitted: readonly ToolCall[],
		advertised: readonly ToolDefinition[],
		held: ReadonlyMap<string, ToolInterface | undefined>,
	) {
		const allowed = new Map<
			number,
			{ readonly call: ToolCall; readonly tool: ToolInterface | undefined }
		>()
		const denials = new Map<number, ToolResult>()
		const asked: Array<{
			readonly index: number
			readonly call: ToolCall
			readonly context: AuthorityContext
			readonly decision: AuthorityDecision
			readonly tool: ToolInterface | undefined
		}> = []
		// `entries()` visits a hole as `undefined`, as a `for…of` over the calls does.
		for (const [index, call] of calls.entries()) {
			const decided = this.#decide(run, call, admitted, advertised)
			if (!decided.success) {
				denials.set(index, decided.error)
				continue
			}
			const { decision, context } = decided.value
			if (decision.verdict === 'allow') {
				allowed.set(index, { call, tool: held.get(call.name) })
				this.#emitter.emit('allow', call, decision)
			} else if (decision.verdict === 'ask') {
				asked.push({ index, call, context, decision, tool: held.get(call.name) })
			} else {
				denials.set(index, denyCall(call, decision.reason))
				this.#emitter.emit('deny', call, decision.reason, decision)
			}
		}
		return { allowed, denials, asked }
	}

	// Decides one call — scope, then authority, then the `consequential` floor. A scope miss (a call
	// the allow-list excludes, or whose name no definition advertises this turn), an evaluate throw,
	// and an invalid decision emit `deny` with no decision and fail with the denial; otherwise the
	// owned copy of the decision, raised by the advertised definition, succeeds with the frozen
	// authority context forwarded unchanged to `ask`. The scope miss is decided before the authority
	// is read, so it never sees a name no definition advertises.
	#decide(
		run: AgentRun,
		call: ToolCall,
		admitted: readonly ToolCall[],
		advertised: readonly ToolDefinition[],
	): Result<
		{ readonly decision: AuthorityDecision; readonly context: AuthorityContext },
		ToolResult
	> {
		const definition = admitted.includes(call)
			? advertised.find((advertisement) => advertisement.name === call.name)
			: undefined
		if (definition === undefined) {
			const denial = denyCall(call, SCOPE_NOTE)
			this.#emitter.emit('deny', call, `${call.name} is not in the active scope`, undefined)
			return failure(denial)
		}
		const authority = this.#authority
		if (authority === undefined) {
			const denial = denyCall(call, undefined)
			this.#emitter.emit('deny', call, 'no authority is set', undefined)
			return failure(denial)
		}
		const context: AuthorityContext = Object.freeze({
			call,
			tool: definition,
			run: run.id,
			conversation: run.conversation.id,
		})
		// A security gate must fail closed: if a policy `evaluate` throws, or a member read of its
		// decision throws, the call is not cleared, so it must not run. Synthesize a denial instead of
		// letting the throw reject the whole run — the tool stays unexecuted and the model still
		// receives a denial it can react to, exactly like an explicit `deny`.
		const evaluated = attempt(() => {
			const decision = authority.evaluate(context)
			if (!isObject(decision)) return undefined
			// The decision is foreign: read each member once into an owned copy, then validate the copy.
			const { zone, verdict, reason } = decision
			const copy = { zone, verdict, ...(reason === undefined ? {} : { reason }) }
			if (!isAuthorityDecision(copy)) return undefined
			// The floor reads this turn's advertised definition, so a structural authority cannot skip it.
			return resolveDecision(copy, definition)
		})
		if (!evaluated.success) {
			// The declared `@orkestrel/contract` normalizer, so the `deny` event carries a non-empty
			// explanation: an `Error` with an empty `message` normalizes to real text, and a throw whose
			// stringification itself fails is caught rather than escaping the gate and rejecting the
			// run. The model reads the `denied` note, never the error text.
			const denial = denyCall(call, undefined)
			this.#emitter.emit('deny', call, errorToMessage(evaluated.error), undefined)
			return failure(denial)
		}
		if (evaluated.value === undefined) {
			const denial = denyCall(call, undefined)
			this.#emitter.emit('deny', call, 'invalid decision', undefined)
			return failure(denial)
		}
		return success({ decision: evaluated.value, context })
	}

	// Hands each asked call to the approver in call order, entering handler k+1 only after handler k
	// settles, and races each answer against the run signal. Each call's `ask` chunk is yielded after
	// its handler is entered and before its answer is awaited, so a reader that sees the chunk finds
	// the ask registered. An abort returns at once, so the pending call emits nothing further and no
	// later handler is entered; `raceSignal` absorbs a late settle. An approval of a tool that is no
	// longer the turn's held instance is denied as unanswered; any other approval seats that instance.
	async *#approve(
		run: AgentRun,
		authorization: {
			readonly allowed: Map<
				number,
				{ readonly call: ToolCall; readonly tool: ToolInterface | undefined }
			>
			readonly denials: Map<number, ToolResult>
			readonly asked: ReadonlyArray<{
				readonly index: number
				readonly call: ToolCall
				readonly context: AuthorityContext
				readonly decision: AuthorityDecision
				readonly tool: ToolInterface | undefined
			}>
		},
		signal: AbortSignal,
	): AsyncGenerator<AgentChunk, void> {
		const authority = this.#authority
		for (const { index, call, context, decision, tool } of authorization.asked) {
			if (signal.aborted) return
			this.#emitter.emit('ask', call, decision)
			// An `ask` listener can cancel the run before the handler is entered.
			if (signal.aborted) return
			// The approver is foreign: the executor reads it and enters it, so a throwing `ask` getter
			// and a synchronous handler throw both become a rejection, which the failure arm reads as
			// unanswered. An absent approver leaves the ask unanswered with no reason.
			const answer = new Promise<{
				readonly approved: boolean
				readonly reason: string | undefined
				readonly note: string
			}>((resolve) => {
				const ask = authority?.ask
				resolve(
					ask === undefined
						? { approved: false, reason: undefined, note: AUTHORITY_NOTES.unanswered }
						: Promise.resolve(ask.call(authority, context, decision, signal)).then((value) =>
								this.#parseOutcome(value),
							),
				)
			}).catch((error: unknown) => ({
				approved: false,
				reason: errorToMessage(error),
				note: AUTHORITY_NOTES.unanswered,
			}))
			yield { category: 'ask', call, decision }
			const outcome = await raceSignal(answer, signal).catch(() => undefined)
			if (outcome === undefined || signal.aborted) return
			if (outcome.approved && run.tool(call.name) === tool) {
				authorization.allowed.set(index, { call, tool })
				this.#emitter.emit('allow', call, decision)
			} else {
				authorization.denials.set(
					index,
					denyCall(call, outcome.approved ? AUTHORITY_NOTES.unanswered : outcome.note),
				)
				this.#emitter.emit('deny', call, outcome.approved ? undefined : outcome.reason, decision)
			}
		}
	}

	// Reads each outcome member once inside `attempt` and validates through `isAuthorityOutcome`,
	// failing closed on invalid or unreadable outcomes.
	#parseOutcome(value: unknown): {
		readonly approved: boolean
		readonly reason: string | undefined
		readonly note: string
	} {
		const read = attempt(() => {
			if (isBoolean(value)) return value
			if (!isRecord(value)) return undefined
			const keys = Object.keys(value)
			const approved = value.approved
			if (approved === true) return keys.length === 1 ? { approved: true as const } : undefined
			if (approved !== false) return undefined
			if (!keys.every((key) => key === 'approved' || key === 'note' || key === 'reason'))
				return undefined
			const note = value.note
			const reason = value.reason
			return {
				approved: false as const,
				...(note === undefined ? {} : { note }),
				...(reason === undefined ? {} : { reason }),
			}
		})
		if (!read.success || !isAuthorityOutcome(read.value)) {
			return { approved: false, reason: 'invalid outcome', note: AUTHORITY_NOTES.unanswered }
		}
		const outcome = read.value
		if (isBoolean(outcome)) {
			return {
				approved: outcome,
				reason: undefined,
				note: outcome ? AUTHORITY_NOTES.unanswered : AUTHORITY_NOTES.refused,
			}
		}
		if (outcome.approved) {
			return { approved: true, reason: undefined, note: AUTHORITY_NOTES.unanswered }
		}
		return {
			approved: false,
			reason: outcome.reason,
			note: outcome.note ?? AUTHORITY_NOTES.refused,
		}
	}

	// Whether a call's tool is no longer what its decision cleared: the instance the turn held, with the
	// `consequential` annotation the turn advertised, which is what the floor read. The compare is by
	// identity, so a host that re-adds the same instance still runs. The tool is foreign, so a read that
	// throws counts as a change.
	#changed(
		run: AgentRun,
		call: ToolCall,
		tool: ToolInterface | undefined,
		advertised: readonly ToolDefinition[],
	): boolean {
		const same = attempt(() => {
			const current = run.tool(call.name)
			const definition = advertised.find((entry) => entry.name === call.name)
			return (
				current === tool &&
				(current?.annotations?.consequential === true) ===
					(definition?.annotations?.consequential === true)
			)
		})
		return !same.success || !same.value
	}

	// Denies each allowed call whose tool changed since its decision, with no `await` and before the
	// pre-dispatch abort guard, so a `deny` listener that cancels here stores nothing.
	#confirm(
		run: AgentRun,
		authorization: {
			readonly allowed: Map<
				number,
				{ readonly call: ToolCall; readonly tool: ToolInterface | undefined }
			>
			readonly denials: Map<number, ToolResult>
		},
		advertised: readonly ToolDefinition[],
	): void {
		for (const [index, { call, tool }] of authorization.allowed) {
			if (!this.#changed(run, call, tool, advertised)) continue
			authorization.allowed.delete(index)
			authorization.denials.set(index, denyCall(call, AUTHORITY_NOTES.denied))
			this.#emitter.emit('deny', call, `${call.name} changed after its decision`, undefined)
			// A deny listener can change a tool this walk already read, so walk them all again.
			this.#confirm(run, authorization, advertised)
			return
		}
	}

	// Carry cancellation into entered handlers, then merge executed results and denials in call
	// order. An all-denied turn costs no tool run. The allowed entries are rebuilt in call order,
	// because approved calls join the map after the synchronous pass. The manager resolves a tool by
	// name when it starts a call, and a handler's synchronous prefix runs before the next start, so
	// each call is checked again right before it starts: the check and the manager's lookup read one
	// instance, and the manager keeps its own policy for the call. Each call reads the run's caller as
	// it starts, so it carries the workspace the turn's request rendered under the ceiling of that moment.
	async #dispatch(
		run: AgentRun,
		calls: readonly ToolCall[],
		signal: AbortSignal,
		authorization: {
			readonly allowed: ReadonlyMap<
				number,
				{ readonly call: ToolCall; readonly tool: ToolInterface | undefined }
			>
			readonly denials: ReadonlyMap<number, ToolResult>
		},
		advertised: readonly ToolDefinition[],
		channel: Channel<AgentChunk>,
	): Promise<{ readonly results: readonly ToolResult[]; readonly denied: ReadonlySet<number> }> {
		const { allowed, denials } = authorization
		const denied = new Set<number>(denials.keys())
		const entries = [...allowed].sort(([left], [right]) => left - right)
		const otherEntries = entries.filter(([, { call }]) => !run.delegates.has(call.name))
		const delegateEntries = entries.filter(([, { call }]) => run.delegates.has(call.name))
		const otherStarted = otherEntries.map(([index, { call, tool }]) => {
			if (!this.#changed(run, call, tool, advertised)) {
				if (!signal.aborted) channel.push({ category: 'call', call })
				return run.execute(call, { signal, caller: run.caller })
			}
			denied.add(index)
			this.#emitter.emit('deny', call, `${call.name} changed after its decision`, undefined)
			return denyCall(call, AUTHORITY_NOTES.denied)
		})
		const [otherExecuted, delegateExecuted] = await Promise.all([
			otherStarted.length > 0 ? Promise.all(otherStarted) : Promise.resolve([]),
			delegateEntries.length > 0
				? this.#dispatchDelegates(run, delegateEntries, signal, advertised, channel, denied)
				: Promise.resolve([]),
		])
		// Denials and executed results never share an index.
		const results = new Map<number, ToolResult>([
			...denials,
			...otherEntries.flatMap(([index], offset) => {
				const result = otherExecuted[offset]
				return result === undefined ? [] : [[index, result] as const]
			}),
			...delegateEntries.flatMap(([index], offset) => {
				const result = delegateExecuted[offset]
				return result === undefined ? [] : [[index, result] as const]
			}),
		])
		const mapped = calls.map((call, index) => {
			const found = results.get(index)
			if (found !== undefined) return found
			denied.add(index)
			return denyCall(call, undefined)
		})
		return { results: mapped, denied }
	}

	// Runs one batch's delegate calls sequentially through a single-concurrency runner, emitting
	// each call chunk and reading the live caller only as that unit starts, and destroys the runner
	// when the batch settles.
	async #dispatchDelegates(
		run: AgentRun,
		entries: ReadonlyArray<
			readonly [number, { readonly call: ToolCall; readonly tool: ToolInterface | undefined }]
		>,
		signal: AbortSignal,
		advertised: readonly ToolDefinition[],
		channel: Channel<AgentChunk>,
		denied: Set<number>,
	): Promise<readonly ToolResult[]> {
		const runner = createFlowRunner<
			readonly [number, { readonly call: ToolCall; readonly tool: ToolInterface | undefined }],
			ToolResult
		>({
			concurrency: 1,
			handler: (controller) => {
				const [index, { call, tool }] = controller.input
				if (this.#changed(run, call, tool, advertised)) {
					denied.add(index)
					this.#emitter.emit('deny', call, `${call.name} changed after its decision`, undefined)
					return denyCall(call, AUTHORITY_NOTES.denied)
				}
				if (!signal.aborted) channel.push({ category: 'call', call })
				return run.execute(call, { signal, caller: run.caller })
			},
		})
		try {
			return await runner.execute(entries)
		} finally {
			await runner.destroy()
		}
	}

	// Runs one depth-1 child agent for a delegate call under the live intersected ceiling and
	// evaluate-only parent authority, charging child usage to the parent run bounds and reporting
	// the outcome on `delegate`.
	async #delegate(
		conversation: ConversationInterface,
		runScope: ScopeInterface | undefined,
		budget: BudgetInterface<TokenUsage> | undefined,
		allowance: BudgetInterface<TokenUsage> | undefined,
		spec: AgentDelegate,
		call: ToolCall,
		task: string,
		signal: AbortSignal,
	): Promise<string> {
		const parentAuthority = this.#authority
		if (parentAuthority === undefined) throw new Error(BUILTIN_NOTES.stopped)
		const ceilingAbort = new AbortController()
		const childSignal = AbortSignal.any([signal, ceilingAbort.signal])
		const built = attempt(() => {
			const childBudget =
				spec.budget === undefined ? undefined : createTokenBudget({ max: spec.budget })
			return new Agent(spec.provider ?? this.#provider, {
				...(spec.system === undefined ? {} : { system: spec.system }),
				tools: this.#context.tools,
				instructions: this.#context.instructions,
				skills: this.#context.skills,
				memos: this.#context.memos,
				workspaces: this.#context.workspaces,
				authority: {
					evaluate: (context) => parentAuthority.evaluate(context),
				},
				...(this.#builtins.length === 0 ? {} : { builtins: this.#builtins }),
				...(spec.limit === undefined ? {} : { limit: spec.limit }),
				...(spec.timeout === undefined ? {} : { timeout: spec.timeout }),
				...(childBudget === undefined ? {} : { budget: childBudget }),
				...(this.#pacer === undefined ? {} : { pacer: this.#pacer }),
				strict: this.#strict,
				...(spec.think === undefined ? {} : { think: spec.think }),
			})
		})
		if (!built.success) {
			this.#emitter.emit('delegate', call, failure(built.error), conversation)
			throw new Error(BUILTIN_NOTES.stopped)
		}
		const child = built.value
		child.emitter.on('turn', () => {
			const applied = attempt(() => {
				const ceiling = intersectFilters(
					intersectFilters(this.#context.scope, runScope),
					spec.scope,
				)
				child.context.apply(createScope({ name: spec.name, ...ceiling }))
			})
			if (!applied.success) ceilingAbort.abort(applied.error)
		})
		child.emitter.on('usage', (usage) => {
			chargeUsage(budget, usage, 0)
			if (allowance !== budget) chargeUsage(allowance, usage, 0)
		})
		const settled = await child.generate({ prompt: { content: task }, signal: childSignal }).then(
			(result) => success(result),
			(error: unknown) => failure(error),
		)
		if (settled.success && settled.value.usage === undefined && settled.value.content.length > 0) {
			const estimate = estimateTokens(settled.value.content)
			const billed: TokenUsage = { prompt: 0, completion: estimate, total: estimate }
			chargeUsage(budget, billed, 0)
			if (allowance !== budget) chargeUsage(allowance, billed, 0)
		}
		if (ceilingAbort.signal.aborted) {
			this.#emitter.emit('delegate', call, failure(ceilingAbort.signal.reason), conversation)
			throw new Error(BUILTIN_NOTES.stopped)
		}
		this.#emitter.emit('delegate', call, settled, conversation)
		if (!settled.success) throw new Error(BUILTIN_NOTES.stopped)
		if (settled.value.partial || ARGUMENT_BLANK_PATTERN.test(settled.value.content)) {
			throw new Error(BUILTIN_NOTES.stopped)
		}
		return settled.value.content
	}

	// Drive one provider stream turn: read the `channel` of each {@link ProviderDelta} — a `'content'`
	// delta is the answer (appended to the turn's `streamed` log, charged through the meter, surfaced
	// as a `token` chunk, in that order); a `'thinking'` delta is live reasoning (surfaced as a `think`
	// chunk, never metered — reasoning is not answer content) — returning the provider's assembled
	// result or its failure as a Result built through the installed `attempt`, so the turn reads a
	// provider or meter failure from a value. It sends the composed {@link ProviderRequest}
	// unchanged — the messages already carry only the thinking the provider's replay policy permits
	// (default `'none'`), and the tools and options are the turn's snapshot, absent when there are
	// none. It pulls the provider itself, so no generator layer sits between a delta and the turn.
	async *#provide(
		request: ProviderRequest,
		signal: AbortSignal,
		streamed: string[],
		meter: MeterInterface | undefined,
	): AsyncGenerator<AgentChunk, Result<ProviderResult>> {
		try {
			const generator = this.#provider.stream(
				request.messages,
				signal,
				request.tools,
				request.options,
			)
			for (;;) {
				const next = await generator.next()
				if (next.done === true) {
					const result = next.value
					return attempt(() => requireProviderResult(result))
				}
				const delta = readProviderDelta(next.value)
				if (delta === undefined) {
					// The run ends here, so the foreign stream is released rather than held to its deadline.
					void generator.return({ content: '' }).catch(() => {})
					throw new ProviderError(
						'PROTOCOL',
						`provider error: a delta must carry a channel of 'content' or 'thinking' and string text; received ${preview(next.value)}`,
					)
				}
				if (delta.channel === 'content') {
					streamed.push(delta.text)
					meter?.charge(delta.text)
					yield { category: 'token', content: delta.text }
				} else {
					yield { category: 'think', content: delta.text }
				}
			}
		} catch (error) {
			return attempt((): ProviderResult => {
				throw error
			})
		}
	}

	// The parent signal for a run's abort: the external signal, an optional per-run signal
	// (composed with, never replacing, the construction `signal`), the deadline, the effective
	// budget, and an allowance that is not the budget itself, folded through `AbortSignal.any` —
	// or a lone present one, or `undefined` when none. The budget precedes the allowance, so when
	// both are exhausted before the run the budget's reason is the run's.
	#combineSignals(
		timeout: TimeoutInterface | undefined,
		budget: BudgetInterface<TokenUsage> | undefined,
		allowance: BudgetInterface<TokenUsage> | undefined,
		signal: AbortSignal | undefined,
	): AbortSignal | undefined {
		const signals = [
			this.#signal,
			signal,
			timeout?.signal,
			budget?.signal,
			allowance === budget ? undefined : allowance?.signal,
		].filter((one): one is AbortSignal => one !== undefined)
		if (signals.length === 0) return undefined
		if (signals.length === 1) return signals[0]
		return AbortSignal.any(signals)
	}

	#resolveSchemaContract(
		schema: Readonly<Record<string, unknown>>,
	): ContractInterface<unknown> | undefined {
		if (!isJSONValue(schema)) return undefined
		const key = attempt(() => canonicalStringify(schema))
		if (!key.success || key.value === undefined) return undefined
		const cached = Agent.#schemaContracts.get(key.value)
		if (cached !== undefined) {
			Agent.#schemaContracts.delete(key.value)
			Agent.#schemaContracts.set(key.value, cached)
			return cached
		}
		const snapshot = parseJSON(key.value)
		if (!isRecord(snapshot)) return undefined
		const compiled = attempt(() => createContract(schemaToShape(snapshot)))
		if (!compiled.success) {
			throw new AgentError(
				'SCHEMA',
				'the run schema does not compile; pass a JSON Schema built from plain values',
				{ cause: compiled.error },
			)
		}
		if (Agent.#schemaContracts.size >= 64) {
			for (const oldest of Agent.#schemaContracts.keys()) {
				Agent.#schemaContracts.delete(oldest)
				break
			}
		}
		Agent.#schemaContracts.set(key.value, compiled.value)
		return compiled.value
	}

	#requireSchemaAnswer(content: string, schema: Readonly<Record<string, unknown>>): void {
		const contract = this.#resolveSchemaContract(schema)
		if (contract === undefined) {
			requireAnswer(content, schema)
			return
		}
		const parsed = parseJSON(content)
		const faults: readonly AuditFault[] =
			parsed === undefined
				? [
						{
							reason: 'type',
							path: [],
							expected: 'json',
							received: preview(content),
						},
					]
				: contract.is(parsed)
					? []
					: contract.audit(parsed)
		if (faults.length > 0) {
			throw new AgentError(
				'SCHEMA',
				`the final answer does not satisfy the run schema; pass strict: false to createAgent to take the raw content from a provider that ignores schemas\n${describeFaults(faults, contract.schema)}`,
				{ context: { faults } },
			)
		}
	}
}
