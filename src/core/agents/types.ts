import type {
	AgentContextInterface,
	AgentDisclosure,
	InstructionManagerInterface,
	MemoManagerInterface,
	Recollection,
	RecollectionHandler,
	ScopeFilter,
	ScopeInterface,
	Selection,
	SelectionHandler,
	SkillManagerInterface,
} from '../contexts/index.js'
import type {
	ConversationInterface,
	ConversationManagerInterface,
	ConversationStoreInterface,
} from '../conversations/index.js'
import type { Message, MessageInput, MessageRole } from '../types.js'
import type { ProviderInterface, ProviderRequest } from '../providers/index.js'
import type { BudgetInterface, TokenUsage } from '@orkestrel/budget'
import type { ContractInterface, Result } from '@orkestrel/contract'
import type { EmitterErrorHandler, EmitterHooks, EmitterInterface } from '@orkestrel/emitter'
import type { QueueStoreInterface } from '@orkestrel/queue'
import type { LogicalDefinition } from '@orkestrel/reason'
import type {
	ToolCall,
	ToolContext,
	ToolDefinition,
	ToolInterface,
	ToolManagerInterface,
	ToolResult,
} from '@orkestrel/tool'
import type { FlowControllerInterface, FlowPacerInterface } from '@orkestrel/workflow'
import type { WorkspaceInterface, WorkspaceManagerInterface } from '@orkestrel/workspace'

/**
 * Names the lifecycle state of an {@link AgentInterface} turn — `idle` before a run,
 * `running` while the loop is in flight, then the settled `done` (a normal finish or
 * a cancel) or `error` (a genuine provider / tool failure).
 */
export type AgentStatus = 'idle' | 'running' | 'done' | 'error'

/**
 * Names a tool the agent serves itself: `load` and `unload` show and hide a skill, `memo` reads a
 * memo, `remember` writes one, and `switch` selects a workspace.
 *
 * @remarks
 * Each is enabled through {@link AgentOptions.builtins}, and each passes the turn's ceiling and the
 * agent's authority as any tool does.
 */
export type AgentBuiltin = 'load' | 'unload' | 'memo' | 'remember' | 'switch'

/**
 * Declares one delegate a run can hand a task to — the loop serves it as a tool named `name`
 * carrying `description`, runs a depth-1 child agent bounded by `scope`, and returns the child's
 * final answer as that call's tool message.
 *
 * @remarks
 * Every member is checked and copied at agent construction, so mutating the host's object later
 * changes no child. `name` must be nonblank and trimmed, distinct across `delegates`, not an
 * {@link AgentBuiltin} name, and not already held by the tool manager. `scope` narrows the calling
 * run's ceiling (`{}` narrows nothing); a child reads no `select`. `calls` caps how many times one
 * run invokes this delegate (Default: `1`; calls past the cap return `BUILTIN_NOTES.spent` without
 * building a child). `provider` receives the child's whole prompt, including instructions, skills,
 * memos, and workspace files its ceiling admits (Default: the parent's provider). `system` is host
 * text for the child's system message (Default: none). `limit`, `timeout`, and `budget` bound each
 * child call independently (`budget` builds a fresh completion-scoped token budget per call; with
 * no `budget` and no provider cap, a child can return an answer of any size). `think` sets the
 * child's reasoning preference independently and never inherits the parent's `think` (Default:
 * provider default).
 */
export interface AgentDelegate {
	/** Names the tool the model calls. */
	readonly name: string
	/** Holds the host text the tool advertises. */
	readonly description: string
	/** Narrows the calling run's ceiling into the child's; `{}` narrows nothing. */
	readonly scope: ScopeFilter
	/** Caps the calls one run makes to this delegate as a positive safe integer. Default: `1`. */
	readonly calls?: number
	/** Holds the provider the child runs against, which receives the child's whole prompt. Default: the parent's. */
	readonly provider?: ProviderInterface
	/** Holds the child's system prompt, host text. Default: none. */
	readonly system?: string
	/** Caps the child's turns as a positive safe integer. Default: `DEFAULT_AGENT_LIMIT`. */
	readonly limit?: number
	/** Sets the child's deadline in milliseconds as a positive safe integer. Default: none. */
	readonly timeout?: number
	/** Sets the child's completion token ceiling as a positive safe integer, rebuilt per call. Default: none. */
	readonly budget?: number
	/** Sets the child's reasoning preference independently of the parent's. Default: provider default. */
	readonly think?: boolean | ThinkHandler
}

/**
 * Carries what an agent run hands each tool call as `ToolContext.caller`: the workspace the run acts
 * on and the paths it reaches there.
 *
 * @remarks
 * The agent builds one for each call as the call starts, from the view of the request the model
 * answered and the ceiling at that moment, the context scope intersected with the run scope. Both
 * keys are always present, so a run that shows no workspace or states no `files` list says so with
 * `undefined` rather than an omitted member. `ToolContext.caller` is unverified by contract and can
 * reach a handler from a wire, so read it through {@link isAgentCaller} and accept its `workspace`
 * only as the very instance your own registry holds under that id.
 */
export interface AgentCaller {
	/** Holds the workspace the run acts on: the one the turn's request rendered, while the ceiling admits it at the call. */
	readonly workspace: WorkspaceInterface | undefined
	/** Lists the paths the run reaches in that workspace: the live ceiling's `files` list at the call (`undefined` ⇒ every path, `[]` ⇒ none). */
	readonly files: readonly string[] | undefined
}

/**
 * Carries the turn inputs passed to a {@link ThinkHandler} before each provider call in a run.
 *
 * @remarks
 * `index` is the zero-based turn number, `tools` counts the definitions the turn advertises,
 * `schema` reports whether a response schema constrains the run, and `failed` reports whether any
 * tool call in turn `index - 1` settled with `success: false` (`false` on turn `0`).
 */
export interface ThinkContext {
	readonly index: number
	readonly tools: number
	readonly schema: boolean
	readonly failed: boolean
}

/**
 * Resolves the reasoning preference for one turn of an agent run: `true` requests thinking,
 * `false` suppresses it, and `undefined` omits the override so the provider's own default applies.
 */
export type ThinkHandler = (context: ThinkContext) => boolean | undefined

/**
 * Carries the turn inputs passed to an {@link AdapterHandler} before each provider call in a run.
 *
 * @remarks
 * `index` is the zero-based turn number, `tools` counts the definitions the turn advertises,
 * `schema` reports whether a response schema constrains the run, `failed` reports whether any
 * tool call in turn `index - 1` settled with `success: false` (`false` on turn `0`), and
 * `adapters` lists the distinct non-empty `adapter` labels declared by the loaded skills in
 * load order (flattening multi-adapter skill lists; `[]` contributes nothing).
 */
export interface AdapterContext {
	readonly index: number
	readonly tools: number
	readonly schema: boolean
	readonly failed: boolean
	readonly adapters: readonly string[]
}

/**
 * Resolves the opaque adapter label or label array for one turn of an agent run: a non-empty
 * string or array of labels selects adapters through {@link ProviderStreamOptions.adapter} (`[]`
 * selects the explicit unadapted base; arrays are deduplicated, sorted lexicographically by UTF-16
 * code unit, and frozen), and `undefined` omits the override so the provider's base or default
 * applies.
 */
export type AdapterHandler = (context: AdapterContext) => string | readonly string[] | undefined

/**
 * Checks a contract-admitted final answer for domain invariants: `true`, `undefined`, or an empty
 * list admits the value, while `false` or a non-empty list of messages refuses it.
 *
 * @typeParam T - The admitted value type produced by the run's {@link ContractInterface}
 */
export type AgentCheckHandler<T = unknown> = (value: T) => boolean | readonly string[] | undefined

/**
 * Represents a streamed step of an agent turn — the union the loop yields as it runs, discriminated
 * by the `category` of step it carries, and the pull surface beside the push {@link AgentEventMap}.
 *
 * @remarks
 * - `turn` — one provider call starting at its zero-based turn `index`.
 * - `token` — a content delta the provider streamed (the `'content'`
 *   {@link ProviderDelta} values the `stream` method of a {@link ProviderInterface} yields), re-surfaced for
 *   live rendering of the assistant answer.
 * - `think` — a reasoning delta the provider streamed (the `'thinking'`
 *   values of {@link ProviderDelta}, the daemon's native `message.thinking` channel), surfaced so a
 *   consumer can stream the model's reasoning live into a collapsible; never answer content
 *   (it is never fed into the accumulated `content`).
 * - `call` — an authorized {@link ToolCall} starting execution (emitted when each cleared call enters dispatch; denied and changed calls emit none).
 * - `tool` — a {@link ToolCall} the loop dispatched or denied, paired with its {@link ToolResult} and
 *   whether `denied` blocked it before execution, emitted after the tool runs or denies.
 * - `usage` — one provider call's {@link TokenUsage}, emitted after each turn's
 *   provider response that reported it (folded into the running total + any budget).
 *   `estimate` is the token estimate of the answer the call streamed, the meter layer's reading
 *   beside the reported usage.
 * - `ask` — an asked call handed to the approver, carrying the same `call` and `decision` objects
 *   as the `ask` {@link AgentEventMap} event, yielded after the approver is entered and before its
 *   answer is awaited.
 */
export type AgentChunk =
	| { readonly category: 'turn'; readonly index: number }
	| { readonly category: 'token'; readonly content: string }
	| { readonly category: 'think'; readonly content: string }
	| { readonly category: 'call'; readonly call: ToolCall }
	| {
			readonly category: 'tool'
			readonly call: ToolCall
			readonly result: ToolResult
			readonly denied: boolean
	  }
	| { readonly category: 'usage'; readonly usage: TokenUsage; readonly estimate: number }
	| { readonly category: 'ask'; readonly call: ToolCall; readonly decision: AuthorityDecision }

/**
 * Holds the settled outcome of an agent turn — the assembled assistant `content`, the
 * `usage` summed across the turn's provider calls, and whether it was committed
 * `partial`.
 *
 * @remarks
 * `partial` is `true` when the turn was committed early from a cancel — an external
 * `signal` abort, the turn's own `abort()`, a `timeout` deadline, or an exhausted
 * `budget` — in which case `content` is whatever had accumulated when the cancel
 * landed. `partial` is also `true` when the loop exhausted its `limit` while still
 * holding unresolved tool intent (the model requested tools on the very last allowed
 * turn) — a distinct, non-cancel cause covered by {@link AgentRunResult.exhausted} (see
 * the `exhaust` {@link AgentEventMap} event). It is `false` for a turn that ran to a
 * natural finish. `usage` is
 * present only when at least one provider call or selection reported usage — an aborted run's `usage`
 * includes the cancelled turn's tokens when the provider reports partial usage on the
 * abort (folded in exactly like a completed turn's); a provider that cannot observe
 * usage mid-stream (for example a daemon whose final counts never arrive before the cancel)
 * reports none for that turn, and none is fabricated. `thinking` is present
 * only when a call surfaced reasoning ({@link ProviderResult.thinking}, joined across calls);
 * it stays out of `content`. Each call's non-empty thinking is recorded on the assistant
 * message that call appends. The joined result also includes thinking from calls that appended
 * no message, such as an aborted call. Only recorded thinking can return to a provider,
 * as its `replay` policy allows. A run stopped by the `meter` or `budget` layer settles
 * `partial: true`. A `model` stop settles `partial: false`, because its answer is complete as the
 * model ended it, unless that call's reconciled usage then exhausted a budget or a cancel landed
 * before the run settled, which settles `partial: true` with that reason on the `abort` event.
 *
 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
 */
export interface AgentResult<T = unknown> {
	readonly content: string
	/**
	 * Carries the calls' joined reasoning, including calls that appended no message, such as an
	 * aborted call. Each appended assistant message records only its own call's non-empty thinking;
	 * only recorded thinking can return to a provider under its `replay` policy.
	 */
	readonly thinking?: string
	/** Holds the summed {@link TokenUsage} across the run's provider calls and selections (present when any reported it). */
	readonly usage?: TokenUsage
	/**
	 * Reports cancellation or a turn limit reached with unresolved tool intent.
	 * A call in a reply to a turn advertising no tools is denied like any scoped-out call and the
	 * loop runs another turn, so a run whose last allowed turn still carried a call is partial (`true`).
	 */
	readonly partial: boolean
	/**
	 * Names the layer that stopped the run — the meter's estimate allowance, the cost budget, or the
	 * model's own token limit — with the readings it crossed. Absent when the run finished by
	 * itself, reached its `limit`, or was cancelled by a signal, a deadline, or `abort()` before the
	 * model ended its final answer.
	 */
	readonly stop?: AgentStop
	/**
	 * Holds the typed value admitted by the run's `contract` and `check`; absent when the run
	 * carried no `contract`, ended `partial` or `truncated`, or missed the `contract` or `check`
	 * under `strict: false`.
	 */
	readonly value?: T
}

/**
 * Holds the immutable outcome of one agent loop, assembled into the {@link AgentResult} resolved by the stream handle.
 *
 * @remarks
 * Computed inside one run (so concurrent runs never share state) and returned once, when the
 * loop settles: `content` is the streamed assistant text, `thinking` the reasoning the
 * provider calls separated from it ({@link ProviderResult.thinking}, joined across calls —
 * `undefined` when none surfaced), `usage` the summed {@link TokenUsage} (present only when
 * a provider call or a selection reported it), `partial` is `true` when a cancel committed the run early or
 * when the loop exhausted its `limit` with unresolved tool intent, and `exhausted` is `true`
 * in that second case specifically (a distinct, non-cancel cause the {@link AgentEventMap}
 * `exhaust` event observes), and `stop` the {@link AgentStop} of the layer that stopped the run
 * (`undefined` when none did). It is the settled outcome one run returns, before the agent folds
 * it into the {@link AgentResult} resolved by the stream handle's `result` promise.
 *
 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
 */
export interface AgentRunResult<T = unknown> {
	readonly content: string
	readonly thinking: string | undefined
	readonly usage: TokenUsage | undefined
	readonly partial: boolean
	readonly exhausted: boolean
	readonly stop: AgentStop | undefined
	readonly value?: T
}

/**
 * Holds what one agent loop turn contributed to its run and how the turn ended — the readonly
 * record the loop appends for each turn, from which the run derives its {@link AgentRunResult}.
 *
 * @remarks
 * `content` is the final answer on an `answer` turn and the content the provider streamed on any
 * other turn. `thinking` and `usage` are this turn's own non-empty reasoning and sanitized usage.
 * `messages` is the working conversation the next turn starts from. `partial` is the run's partial
 * flag if the run ends after this turn. `estimate` is the token estimate of the content this turn's
 * call streamed, `undefined` on a turn a cancel stopped before its call. `interrupted` reports that
 * the run's signal had aborted when this turn's call returned, before its usage was reconciled.
 * `truncated` reports that the model ended this turn at its own token limit.
 *
 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
 */
export interface AgentTurn<T = unknown> {
	readonly content: string
	readonly thinking: string | undefined
	readonly usage: TokenUsage | undefined
	readonly messages: readonly Message[]
	readonly outcome: 'answer' | 'tools' | 'cancel'
	readonly partial: boolean
	readonly estimate: number | undefined
	readonly interrupted: boolean
	readonly truncated: boolean
	/**
	 * Holds the opaque adapter label or canonical sorted-unique label array recorded for this turn
	 * when reported or selected (`[]` denotes the explicit unadapted base).
	 */
	readonly adapter?: string | readonly string[]
	readonly value?: T
}

/**
 * Represents why one of a run's three allowed failure layers stopped it — the meter's estimate
 * allowance, the cost budget, or the model's own token limit — with the readings that layer crossed.
 *
 * @remarks
 * `layer` names the failure point. A `meter` or `budget` stop copies the tripped budget's `id`, its
 * `max`, and its `consumed` tally at the crossing from the `BudgetError` that aborted the run; a
 * `meter` stop is a crossing of the run's `allowance`, a `budget` stop any other budget's, including
 * a budget folded into an external signal or linked as the allowance's own parent signal. A `model`
 * stop carries the provider instance's trace `id`, not the model's name: the provider reported that
 * the model ended its answer at its own token limit, and the reason the wire gave is not carried
 * beyond that. `estimate` is the token estimate of the answer the stopped provider call streamed,
 * and `usage` the sanitized usage that call reported; each is present only when the stop landed on
 * a provider call that produced it.
 *
 * @example
 * ```ts
 * const stop: AgentStop = { layer: 'meter', id: 'meter', max: 2_000, consumed: 2_001, estimate: 2_001 }
 * ```
 */
export type AgentStop =
	| {
			readonly layer: 'meter' | 'budget'
			readonly id: string
			readonly max: number
			readonly consumed: number
			readonly estimate?: number
			readonly usage?: TokenUsage
	  }
	| {
			readonly layer: 'model'
			readonly id: string
			readonly estimate?: number
			readonly usage?: TokenUsage
	  }

/**
 * Maps the push observation surface of an {@link AgentInterface} — the lifecycle, usage, and tool
 * moments a fire-and-forget observer (logging, metrics, tracing) subscribes to, beside the pull
 * {@link AgentChunk} stream.
 *
 * @remarks
 * Push vs. pull: the Emitter carries the loop's lifecycle moments (a run begins /
 * each turn / a settle / a cancel) plus usage and dispatched-tool events — the things
 * the chunk stream can't express (a `deny` never reaches the stream) or that a
 * fire-and-forget observer wants without draining the stream. Per-token deltas stay
 * exclusively the {@link AgentChunk} stream's job (the pull surface) — there is
 * deliberately no `token` event here. Subscribe through `agent.emitter.on(...)`.
 *
 * Observation is side-effect-free on the loop: listener isolation is the emitter's
 * — every event is emitted directly and a listener throw is routed to the emitter's own
 * `error` handler (the `error` option), never onto this domain map and never into the
 * settle-once / wake-park engine — so a buggy observer can never reorder, throw into, or
 * corrupt the run.
 *
 * A cancelled run emits `abort` (the cancel signal) and then `finish` (the settled
 * partial result) — so an observer sees both that the run was cancelled and the partial
 * outcome it committed; a genuine error emits `error` instead of `finish`.
 *
 * Declared as a `type` alias (not `interface extends EventMap` — `EventMap` is a
 * `type` kind): a type-literal satisfies the `EventMap` constraint
 * (`Record<string, readonly unknown[]>`) structurally, whereas an interface lacks the
 * required index signature.
 */
export type AgentEventMap = {
	/** Reports a run beginning — emitted at the top of `stream()` after `status` is `running`. */
	readonly start: readonly [id: string]
	/** Reports each `#execute` loop iteration beginning — the zero-based turn index. */
	readonly turn: readonly [index: number]
	/** Reports a dispatched {@link ToolCall} paired with its {@link ToolResult} (executed or a denial). */
	readonly tool: readonly [call: ToolCall, result: ToolResult]
	/**
	 * Reports a turn's {@link TokenUsage} — emitted after a usage-bearing provider call. Carries the
	 * call's streamed-answer `estimate` beside its reported usage, so the meter's allowance can be
	 * calibrated without a failure.
	 */
	readonly usage: readonly [usage: TokenUsage, estimate: number]
	/**
	 * Reports a call cleared for dispatch: a policy allow, or an asked call the approver approved.
	 *
	 * @remarks
	 * An allow clears a call for the tool instance the registry held when the turn advertised it; if
	 * that instance is replaced or removed before dispatch, a `deny` follows with the reason
	 * `<name> changed after its decision` and no decision, so `deny` can follow that call's `allow`,
	 * and neither instance runs. A tool handler that replaces a later tool in the same batch before
	 * its first await is host code and is not re-checked.
	 */
	readonly allow: readonly [call: ToolCall, decision: AuthorityDecision]
	/** Reports a call handed to the approver; `allow`, `deny`, or `abort` follows. */
	readonly ask: readonly [call: ToolCall, decision: AuthorityDecision]
	/**
	 * Reports a call denied by scope or authority, before dispatch; `decision` is absent for a scope
	 * miss, a call whose name no definition advertises this turn, an evaluate throw, an invalid
	 * decision, a call on an agent that holds no authority, or a cleared call whose tool instance
	 * changed before dispatch. A call excluded by the tool allow-list, or whose name no definition
	 * advertises this turn, a turn advertising no tools included, carries `<tool name> is not in the
	 * active scope` and produces a denial tool result and message. Authority evaluates only admitted calls that name an advertised definition. `reason` is
	 * the rule's `deny` reason, the thrown error's text, `invalid decision`, `<tool name> changed after
	 * its decision` for a cleared call whose tool instance changed before dispatch (the model reads the
	 * `denied` note), or `undefined`. A cancel that ends the turn before dispatch emits no such `deny`.
	 */
	readonly deny: readonly [
		call: ToolCall,
		reason: string | undefined,
		decision: AuthorityDecision | undefined,
	]
	/** Reports the run settled successfully (a natural finish or a cancel's partial) — the {@link AgentResult}. */
	readonly finish: readonly [result: AgentResult]
	/** Reports the run settled with a genuine (non-cancel) error — the thrown value (always `unknown`). */
	readonly error: readonly [error: unknown]
	/** Reports the run cancelled (external signal / timeout / budget / `abort()`) — the cancel reason. */
	readonly abort: readonly [reason: unknown]
	/**
	 * Reports the loop exhausting its `limit` while still holding unresolved tool intent (the model
	 * requested tools on the very last allowed turn) — the turn count reached. Distinct from
	 * `abort`: exhaustion is not a cancel (no external signal / timeout / budget tripped), so
	 * this fires instead of `abort`, still followed by `finish` carrying the partial result.
	 */
	readonly exhaust: readonly [turns: number]
	/**
	 * Reports a failure the run recovered from or is about to settle on: a thrown selection or
	 * recollection handler, a returned selection or recollection `fault`, each error a selection or
	 * recollection lists in `recoveries`, which never rejects the run, a conversation changed under
	 * the selection handler, or, under `strict: false`, a final answer that misses the run's
	 * `schema`, `contract`, or `check`. The run still settles through
	 * the other events — `finish` when it continues, and `error` when {@link AgentOptions.strict}
	 * rethrows the same value — so `fault` reports the failure and never the run's own outcome. A
	 * domain event (the emitter isolates a listener throw separately, routing it to its `error`
	 * handler).
	 */
	readonly fault: readonly [error: unknown]
	/**
	 * Reports the {@link Selection} a handler returned, after the loop built the prompt from it at
	 * run entry. A returned `fault` the lenient run builds from still fires it, so the receipt
	 * carries the cost; a thrown handler and a run aborted during selection fire none.
	 */
	readonly select: readonly [selection: Selection]
	/**
	 * Reports the {@link Recollection} a handler returned at run entry. A returned `fault` the
	 * lenient run builds past still fires it, so the receipt carries the cost; a thrown handler
	 * and a run aborted during recollection fire none.
	 */
	readonly recollect: readonly [recollection: Recollection]
	/**
	 * Reports the exact request a turn dispatches, with the turn's `index` and the conversation its
	 * run is bound to, once a turn after the loop composes the request and before the provider
	 * receives it. The request object and its
	 * `messages` and `tools` arrays are frozen; each message, `options`, and each definition is a
	 * shared object, so a listener is host code that reads the request and never writes to it. A
	 * request whose turn advertises no tool carries no `tools` member, and a turn cancelled before
	 * its request is composed emits none. A run aborted while a turn's `request` listeners run sends
	 * nothing for that turn: the provider receives no call for it, and the turn ends as a cancel.
	 */
	readonly request: readonly [
		index: number,
		request: ProviderRequest,
		conversation: ConversationInterface,
	]
	/**
	 * Reports a delegated child run ending — the parent's delegate {@link ToolCall}, the child's
	 * settled {@link AgentResult} or thrown error as a {@link Result}, and the parent run's
	 * conversation.
	 */
	readonly delegate: readonly [
		call: ToolCall,
		outcome: Result<AgentResult, unknown>,
		conversation: ConversationInterface,
	]
}

/**
 * Buffers values in an unbounded async channel — a producer writes them in (`push`) and ends it
 * (`close` / `fail`) regardless of consumption, while a consumer reads them back live through
 * `drain`.
 *
 * @remarks
 * Decoupling the write from the read is what lets a producer make progress with nobody
 * pulling: an agent's eager pump writes each {@link AgentChunk} into one, so the run's
 * `result` settles whether or not `events` is ever drained. A waiting `drain` parks on a
 * resolver the next `push` / `close` / `fail` fires, so a value pushed at a parked reader is
 * delivered rather than dropped. Buffered values are always yielded before the end is
 * reported, so a `close` arriving alongside the last values still delivers them. The first
 * failure wins — a later `close` / `fail` cannot override a recorded error. Event-free.
 *
 * @typeParam T - The value type the channel carries
 */
export interface ChannelInterface<T> {
	/**
	 * Writes one value — buffered, then handed to a parked consumer; a value pushed at an
	 * already-parked reader is delivered, never dropped.
	 *
	 * @param value - The value to enqueue
	 */
	push(value: T): void
	/** Ends the channel normally — a draining consumer returns after the buffer empties. */
	close(): void
	/**
	 * Ends the channel with a failure — a draining consumer throws it after the buffer empties;
	 * the first failure wins.
	 *
	 * @param error - The failure to surface (the first one recorded wins)
	 */
	fail(error: unknown): void
	/**
	 * Reads the values back live, in write order — returning on `close` and throwing on `fail`.
	 *
	 * @remarks
	 * Concurrent readers share one buffer: each value goes to exactly one reader, and `close` or
	 * `fail` ends every reader, parked or not, after the buffer empties. A `push` after `close` or
	 * `fail` is buffered rather than refused, so a reader still draining or a later `drain` yields
	 * it before reporting the end.
	 * A `return()` issued while a read is parked waits for the next `push`, `close`, or `fail`.
	 * The parked read takes a pushed value before that `return()` settles.
	 *
	 * @returns A generator yielding each pushed value, returning on `close` and throwing on `fail`
	 */
	drain(): AsyncGenerator<T, void>
}

/**
 * Pairs a live event stream with the eventual settled result and a cancel — the
 * generic pull/streaming handle a long-running operation hands back.
 *
 * @remarks
 * Iterate `events` to consume the live `T` chunks as they arrive; `await result` for
 * the eventual `R` outcome (it resolves after `events` completes). `abort(reason)`
 * cancels the in-flight operation — for an agent turn the `result` then resolves
 * (with a partial outcome), because a cancel is not an error.
 *
 * @typeParam T - The live event type the stream yields
 * @typeParam R - The settled result the operation resolves to
 */
export interface StreamInterface<T, R> {
	readonly events: AsyncIterable<T>
	readonly result: Promise<R>
	/**
	 * Cancels the in-flight operation — fires its bound signal.
	 *
	 * @param reason - An optional cancellation reason propagated to the signal
	 */
	abort(reason?: unknown): void
}

/**
 * Names the agent turn's live handle carrying {@link AgentChunk} values and resolving an {@link AgentResult}.
 *
 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
 */
export type AgentStreamInterface<T = unknown> = StreamInterface<AgentChunk, AgentResult<T>>

/**
 * Represents one step of a server-run agent turn as a page receives it — one frame per projected
 * {@link AgentChunk}, then exactly one terminal `finish` or `error`.
 *
 * @remarks
 * - `turn` — a provider call starting at its zero-based turn `index`.
 * - `token` and `think` — a content or reasoning delta.
 * - `call` — an authorized tool call starting execution with its `id` and `name`.
 * - `tool` — a call's outcome: an executed call carries `id`, `name`, and `success` (`true` or
 *   `false`); a denied or refused call carries only `success: false`, with nothing of the tool's
 *   `id`, `name`, value, or denial text.
 * - `usage` — one provider call's usage and its streamed-answer `estimate`.
 * - `ask` — a call waiting for the page's {@link AgentAnswer}: the approver's minted `id`, the tool
 *   `name`, the decision's `zone`, and the call's `arguments` as escaped canonical JSON text.
 * - `finish` — the settled result's `content`, `partial`, `usage` when present, and the stop's
 *   `layer` when a layer stopped the run.
 * - `error` — the run failed; the frame carries no message.
 */
export type AgentFrame =
	| { readonly category: 'turn'; readonly index: number }
	| { readonly category: 'token'; readonly content: string }
	| { readonly category: 'think'; readonly content: string }
	| { readonly category: 'call'; readonly id: string; readonly name: string }
	| {
			readonly category: 'tool'
			readonly id: string
			readonly name: string
			readonly success: boolean
	  }
	| { readonly category: 'tool'; readonly success: false }
	| { readonly category: 'usage'; readonly usage: TokenUsage; readonly estimate: number }
	| {
			readonly category: 'ask'
			readonly id: string
			readonly name: string
			readonly zone: string
			readonly arguments: string
	  }
	| {
			readonly category: 'finish'
			readonly content: string
			readonly partial: boolean
			readonly usage?: TokenUsage
			readonly layer?: AgentStop['layer']
	  }
	| { readonly category: 'error' }

/**
 * Holds the one user turn a run appends to its conversation — passed as
 * {@link AgentRunOptions.prompt} by a host or sent by a page; the run writes `role: 'user'` itself.
 */
export interface AgentPrompt {
	readonly content: string
	readonly images?: readonly string[]
}

/** Carries a page's answer to one `ask` frame; only `approved: true` approves. */
export interface AgentAnswer {
	readonly id: string
	readonly approved: boolean
}

/** Configures `createApprover` and `new Approver` — the optional per-ask deadline distinct from a run timeout. */
export interface ApproverOptions {
	/** Sets the per-ask deadline in milliseconds (`0` through `MAX_TIMEOUT_MS`), armed when the ask opens to the page. Default: none. */
	readonly timeout?: number
}

/** Identifies a reserved ask inside an {@link ApprovalGate} before its `ask` frame crosses the stream. */
export interface ApprovalTicket {
	/** Holds the UUID `Approver` minted for this ask (`ask` frame `id` when the gate returns `{ verdict: 'ask' }`). */
	readonly id: string
	/** Aborts when the run `signal` aborts while the gate runs. */
	readonly signal: AbortSignal
}

/** Represents the decision an {@link ApprovalGate} returns: `'ask'` opens the waiting ask and releases its frame in place, `'allow'` approves without prompting, and `'deny'` denies without prompting with optional model `note` and observer `reason`. */
export type ApprovalGateResult =
	| { readonly verdict: 'ask' }
	| { readonly verdict: 'allow' }
	| {
			readonly verdict: 'deny'
			readonly note?: string
			readonly reason?: string
	  }

/** Runs an asynchronous pre-gate for one ask after `Approver` reserves its frame slot synchronously and before any `ask` frame crosses the stream. */
export type ApprovalGate = (
	context: AuthorityContext,
	decision: AuthorityDecision,
	ticket: ApprovalTicket,
) => ApprovalGateResult | Promise<ApprovalGateResult>

/**
 * Holds a server's waiting asks between the run that asked them and the page that answers them —
 * the authority's `ask` handler, the async pre-gate wrapper, the frame each waiting ask crosses as,
 * and the answer that settles it.
 */
export interface ApproverInterface {
	/**
	 * Holds the {@link AuthorityHandler} that registers each ask, bound to its approver and the same
	 * function on every read, so `createAuthority({ rules, ask: approver.ask })` wires it.
	 *
	 * @remarks
	 * A host handler that wraps it must pass the received `context` unchanged and synchronously: the
	 * approver keys each waiting ask by the call object, so a copy of the call gets no frame and waits
	 * until the run `timeout`, the per-ask `timeout`, or an abort.
	 *
	 * @example
	 * ```ts
	 * const approver = createApprover()
	 * const authority = createAuthority({ rules, ask: approver.ask })
	 * ```
	 */
	readonly ask: AuthorityHandler
	/**
	 * Wraps `ask` with an asynchronous pre-gate that reserves the frame slot synchronously and
	 * releases the `ask` frame in place only when `handler` returns `{ verdict: 'ask' }`.
	 *
	 * @param handler - The asynchronous pre-gate deciding `'ask'`, `'allow'`, or `'deny'`
	 * @returns An {@link AuthorityHandler} bound to this approver
	 */
	gate(handler: ApprovalGate): AuthorityHandler
	/**
	 * Returns the frame of the call's waiting ask, a pending promise while a `gate` runs for it, or
	 * `undefined` when none waits; a call framed with no entry is refused when it is asked later.
	 *
	 * @param call - The `call` of an `ask` chunk
	 * @returns The waiting ask's `ask` frame, a pending frame promise, or `undefined`
	 */
	frame(call: ToolCall): AgentFrame | Promise<AgentFrame | undefined> | undefined
	/**
	 * Settles the waiting ask whose `id` the answer names; only `approved: true` approves, and a
	 * gating ask is ignored until it opens to `'waiting'`.
	 *
	 * @param answer - The page's answer
	 * @returns True if it settled a waiting ask; false for an unknown, gating, settled, late, or other principal's id, with no effect
	 */
	answer(answer: AgentAnswer): boolean
}

/**
 * Configures `createAgent` — the loop's bounds and pacing, the reserved `on` hooks, the
 * construction-time context wiring (`instructions` / `skills` / `memos` / `workspaces` / `scope`), the `conversations`
 * registry holding every run's default, the `select` and `recollect` handlers, the `builtins` each run serves and the `workspace` it
 * renders, and the `strict` switch that settles the run `error` on a selection/recollection fault or a schema
 * miss, or continues past them when `false`.
 *
 * @remarks
 * An own enumerable member this type does not declare refuses at construction with a
 * `ContractError` coded `'structure'`, and a declared member holding `undefined` reads as omitted.
 * - `system` — an optional system prompt prepended to the turn (seeds the context).
 * - `tools` — an optional pre-built {@link ToolManagerInterface} the loop dispatches
 *   the model's calls through; an empty one is created when omitted.
 * - `limit` — the maximum number of tool-iteration turns before the loop stops, a nonnegative
 *   safe integer; construction throws an `AgentError` with code `'LIMIT'` when it is not.
 *   Default: `DEFAULT_AGENT_LIMIT`.
 * - `timeout` — an optional wall-clock deadline (ms) for the whole turn; its signal
 *   folds into the turn's bound, committing a partial result on expiry.
 * - `budget` — an optional token {@link BudgetInterface} cost bound; the loop charges
 *   each provider call's usage and its signal folds into the turn's bound, committing
 *   a partial result after the budget is exhausted.
 * - `allowance` — an optional token {@link BudgetInterface} the meter layer charges each content
 *   delta's mid-stream estimate against; its signal folds into the turn's bound beside the
 *   `budget`'s. Pass the `budget` itself to share one ceiling. Omitted ⇒ no meter layer.
 * - `pacer` — an optional {@link FlowPacerInterface} that paces the loop —
 *   the loop calls its `yield` method between turns, so the host regains control between expensive provider calls.
 *   The loop races that yield against the run signal, so a pacer that ignores its signal still ends on a cancel.
 * - `signal` — an optional external `AbortSignal` whose abort cancels the turn (a
 *   partial result).
 * - `authority` — an {@link AuthorityInterface} that decides each scope-admitted call; required
 *   when `tools` is set or `builtins` lists a name, and construction throws an `AgentError` with
 *   code `'AUTHORITY'` without it. Omitted with no `tools` ⇒ the agent holds no authority, and the
 *   loop denies a call to a tool added later through `context.tools`.
 * - `conversations` — an optional {@link ConversationManagerInterface} forwarded to the agent's
 *   context (so `context.messages` is its active conversation); a run binds that active
 *   conversation when it names no `conversation` of its own. Omitted ⇒ a fresh registry holding one
 *   default conversation. The loop sends every message the run's conversation holds; serve a
 *   conversation that can outgrow the model's context through `createLedger`, which bounds every
 *   request it sends.
 * - `strict` — when `true`, the selection faults (a thrown handler, a returned `fault`, a
 *   conversation changed under the handler, a selected message whose role is not a
 *   `ConversationRole`) settle the run `error` after the `fault` event, and a final answer that misses
 *   the run's `schema`, `contract`, or `check` settles `error` with an `AgentError` coded `'SCHEMA'`. When `false`, the run
 *   continues on the conversation's `messages()` after a selection fault, and with the raw content
 *   after a schema, contract, or check miss (leaving `value` absent). Default: `true`.
 * - `select` — an optional default {@link SelectionHandler} forwarded to the agent's context; the
 *   active scope's `select` overrides it, and a run scope's `select` overrides both for its run.
 *   The loop runs it at run entry, emits the {@link Selection} it builds from on `select`, and
 *   charges the selection's usage to `budget` and the result's `usage`.
 * - `instructions` — an optional pre-built {@link InstructionManagerInterface} forwarded to the
 *   agent's context; an empty one is created when omitted (mirrors {@link AgentContextOptions.instructions}).
 * - `skills` — an optional pre-built {@link SkillManagerInterface} forwarded to the agent's context,
 *   whose index renders in the `system` message; an empty one is created when omitted (mirrors {@link AgentContextOptions.skills}).
 * - `memos` — an optional pre-built {@link MemoManagerInterface} forwarded to the agent's context,
 *   whose index renders in the `user` context message; an empty one is created when omitted (mirrors {@link AgentContextOptions.memos}).
 * - `workspaces` — an optional pre-built {@link WorkspaceManagerInterface} forwarded to the
 *   agent's context; a fresh empty one is created when omitted (mirrors {@link AgentContextOptions.workspaces}).
 * - `scope` — an optional initial active {@link ScopeInterface} forwarded to the agent's context
 *   (the context and tool-dispatch filter); `undefined` ⇒ every registered tool is admitted.
 * - `builtins` — the {@link AgentBuiltin} tools each run serves itself, each advertised only where
 *   the turn's ceiling admits its name and each call passing the authority. `remember` and `switch`
 *   are advertised only while the ceiling's `memos` or `workspaces` list names a key, and `load` and
 *   `unload` are not advertised under an empty `skills` list; construction throws an
 *   `AgentError` with code `'BUILTIN'` for a name that is no built-in, a repeated name, `unload`
 *   without `load`, or a name the tool manager already holds. Omitted ⇒ none.
 * - `workspace` — the id of the workspace every run renders in place of the active one, from its
 *   first request, until the thread's own `switch`, and only where the registry holds it and the
 *   ceiling admits it; a run's own `workspace` replaces it. It selects for the run and never moves
 *   the `workspaces` manager's active pointer, which every conversation of the agent reads.
 *   Construction throws a `ContractError` with code `'placement'` for a value that is not a string.
 *   Omitted ⇒ the active workspace.
 * - `think` — the default reasoning preference forwarded per turn as
 *   {@link ProviderStreamOptions.think}: a boolean fixes it for every turn, a {@link ThinkHandler}
 *   evaluates per turn from {@link ThinkContext}, and omission leaves the provider's own default in effect.
 * - `on` — the reserved {@link EmitterHooks} key: initial listeners for the agent's
 *   {@link AgentEventMap}, wired at construction (for example `{ finish: (r) => log(r) }`).
 */
export interface AgentOptions {
	readonly on?: EmitterHooks<AgentEventMap>
	/** Holds the emitter's listener-error handler — a listener throw routes here, not to a domain event. */
	readonly error?: EmitterErrorHandler
	readonly system?: string
	/** Reuses a pre-built tool registry the loop dispatches calls through; an empty one is created when omitted. */
	readonly tools?: ToolManagerInterface
	/** Reuses a pre-built instruction registry forwarded to the agent's context; an empty one is created when omitted. */
	readonly instructions?: InstructionManagerInterface
	/** Reuses a pre-built skill registry forwarded to the agent's context; an empty one is created when omitted. */
	readonly skills?: SkillManagerInterface
	/** Reuses a pre-built memo set forwarded to the agent's context; an empty one is created when omitted. */
	readonly memos?: MemoManagerInterface
	/** Reuses a pre-built workspace registry forwarded to the agent's context; a fresh empty one is created when omitted. */
	readonly workspaces?: WorkspaceManagerInterface
	/**
	 * Sets the initial active scope; `undefined` admits every registered tool.
	 * Each turn snapshots the scope's tool allow-list before advertising and checks calls
	 * against that list before applying authority. A call whose name no definition advertises is
	 * denied the same way, whatever the authority would decide.
	 * Every scoped-out call, one in a turn advertising no tools included, produces a denial tool
	 * result and message and a `deny` event, and the loop continues.
	 * A scope change through the context's `apply` method applies at the next turn's snapshot, which
	 * a `turn` listener reaches for the same turn: the snapshot decides the advertised tools, and a
	 * changed `instructions`, `skills`, `memos`, `files`, or `workspaces` list rebuilds the head for
	 * that turn over the same messages. A `select` change, and an instruction text edit with no list
	 * change, wait for the next run's entry build.
	 */
	readonly scope?: ScopeInterface
	/**
	 * Caps the tool-iteration turns before the loop stops, as a positive safe integer.
	 * Thrown as an `AgentError` with code `'LIMIT'` when it is not. Default: `DEFAULT_AGENT_LIMIT`.
	 */
	readonly limit?: number
	/** Sets a wall-clock deadline (ms) for the whole turn; its abort commits a partial result. */
	readonly timeout?: number
	/**
	 * Bounds the token cost; each provider call's usage is charged and its abort commits a partial.
	 * A call that reports no usage charges the `budget` its streamed-answer estimate, unless the
	 * `allowance` is the `budget` and already charged it.
	 */
	readonly budget?: BudgetInterface<TokenUsage>
	/**
	 * Holds the meter layer's allowance: the token budget each content delta's mid-stream estimate is
	 * charged against, beside the reported usage the cost `budget` is reconciled to.
	 * The meter charges completion growth as `{ prompt: 0, completion: n, total: n }`, so a
	 * `completion`- or `total`-scoped allowance tracks the answer, while a `prompt`-scoped allowance
	 * is charged `0` and never trips through the meter. Its signal folds into the run's bound with
	 * the `budget`'s, so the estimate can stop a stream before the provider
	 * reports usage. Pass the `budget` itself to make the estimate and the reported usage share one
	 * ceiling; pass a separate budget with a smaller `max` to let the estimate stop the run first, or
	 * a larger one to let the reported usage or the model's own limit stop it instead. Cumulative
	 * across turns and runs, like the `budget`. Default: no meter layer; the estimate is still
	 * measured for the `usage` event and charges nothing mid-stream.
	 */
	readonly allowance?: BudgetInterface<TokenUsage>
	/**
	 * Paces the loop — the loop yields to it between turns so the host regains control.
	 *
	 * @remarks
	 * The loop races that yield against the run signal, so a pacer that ignores its signal still
	 * ends on a cancel.
	 */
	readonly pacer?: FlowPacerInterface
	/** Carries an external cancel; its abort commits a partial result. */
	readonly signal?: AbortSignal
	/**
	 * Holds the policy gate consulted after scope admits a tool call — a denied call is
	 * fed back to the model as a denial {@link ToolResult} (a `tool` chunk + a tool
	 * message) rather than executed (no tool execution), so the model receives the
	 * denial and can react; an allowed call dispatches normally, and an asked call dispatches only
	 * when the authority's `ask` approves it. The loop raises an `allow` for a tool whose advertised
	 * definition is annotated `consequential` to an `ask`. Required when `tools` is set: construction
	 * throws an `AgentError` coded `'AUTHORITY'` otherwise. Omitted with no `tools` ⇒ no gate, and a
	 * tool added later through `context.tools` is denied rather than run.
	 */
	readonly authority?: AuthorityInterface
	/**
	 * Holds an optional {@link ConversationManagerInterface} forwarded to the
	 * {@link AgentContextInterface} the agent builds, so `agent.context.messages` is its active
	 * conversation and `build()` folds that conversation's `messages()`. A run with no
	 * {@link AgentRunOptions.conversation} binds the conversation active at its call. Omitted ⇒ a
	 * fresh registry holding one default conversation.
	 */
	readonly conversations?: ConversationManagerInterface
	/**
	 * If `true`, a thrown selection or recollection handler, a returned selection or recollection
	 * `fault`, a conversation changed during selection, and a selected message whose role is not a
	 * `ConversationRole` emit `fault` and settle the run `error`, and a final answer that misses
	 * the run's `schema`, `contract`, or `check` settles `error` with an `AgentError` coded
	 * `'SCHEMA'`. If `false`, the run continues — on the run's conversation's `messages()` after a
	 * selection fault, without recollections after a recollection fault, and with the raw content
	 * (with `value` absent) after a schema, contract, or check miss, which emits `fault`. A cancel
	 * at the selection or recollection site, a `fault` listener's included, settles partial instead
	 * of `error`. Default: `true`.
	 */
	readonly strict?: boolean
	/**
	 * Holds the default selection handler forwarded to the agent's context; the active scope's
	 * `select` overrides it while that scope is active, and a run scope's `select` overrides both for
	 * its run. The loop runs it at run entry, for the user message that ends the run's conversation,
	 * and charges its usage to the cost `budget`. Omitted ⇒ with no scope handler either, the loop
	 * builds from the run's conversation's `messages()` and awaits nothing.
	 */
	readonly select?: SelectionHandler
	/**
	 * Holds the default recollection handler forwarded to the agent's context; the active scope's
	 * `recollect` overrides it while that scope is active, and a run scope's `recollect` overrides
	 * both for its run. The loop runs it sequentially before `select` at run entry, for the user
	 * message that ends the run's conversation, and charges its usage to the cost `budget`. Omitted
	 * ⇒ with no scope handler either, the loop awaits no recollection.
	 */
	readonly recollect?: RecollectionHandler
	/** Lists the built-in tools each run serves itself, each subject to the ceiling and the authority. Default: none. */
	readonly builtins?: readonly AgentBuiltin[]
	/** Lists the delegates each run serves itself as tools, each subject to the ceiling and the authority. Default: none. */
	readonly delegates?: readonly AgentDelegate[]
	/** Names the workspace every run renders in place of the active one, until the thread's own `switch`. Default: the active workspace. */
	readonly workspace?: string
	/** Sets the default reasoning preference: a fixed boolean or a per-turn {@link ThinkHandler}. Omitted ⇒ provider default. */
	readonly think?: boolean | ThinkHandler
	/**
	 * Sets the default opaque adapter selector: a fixed label, a label array (`[]` selects the
	 * explicit unadapted base; arrays are deduplicated, sorted lexicographically by UTF-16 code unit,
	 * and frozen), or a per-turn {@link AdapterHandler}. Omitted ⇒ no adapter override.
	 */
	readonly adapter?: string | readonly string[] | AdapterHandler
}

/**
 * Carries overrides for one call to the `generate` or `stream` method of an {@link AgentInterface}. Each member overrides the matching {@link AgentOptions} value, while `signal` composes with the construction signal, `conversation` binds the run to one conversation, `prompt` adds the run's user turn to it, and `scope` narrows the context scope for the run.
 *
 * @remarks
 * An own enumerable member this type does not declare refuses the call synchronously with a
 * `ContractError` coded `'structure'`, before the run changes anything, and a declared member
 * holding `undefined` reads as omitted.
 * Every member is optional and resolved independently, so an omitted member leaves the
 * agent's constructed value in force and a caller that passes no options runs exactly the
 * agent it configured. `think` / `schema` / `adapter` ride through to the provider as
 * {@link ProviderStreamOptions}; `limit` / `timeout` / `budget` / `allowance` replace their construction
 * defaults for this run only; `signal` composes with the constructed `signal` (both fold into
 * the run's bound abort) rather than replacing it. `conversation`, `prompt`, and `scope` have no
 * construction default: `conversation` names the conversation the run binds in place of the one
 * active at the call, `prompt` is the user turn the run appends to that conversation before it
 * starts, and the run `scope` narrows the construction `scope`, the context scope, at each turn of
 * the run and never replaces it.
 * Nothing here mutates the agent — the next run reads the construction defaults again.
 *
 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
 */
export interface AgentRunOptions<T = unknown> {
	/**
	 * Overrides {@link AgentOptions.think} for this run — a boolean fixed for every turn or a
	 * {@link ThinkHandler} called per turn with {@link ThinkContext}, forwarded to `provider.stream`
	 * as {@link ProviderStreamOptions.think}: `true` asks the backend to separate reasoning
	 * (surfaced as `think` values of {@link AgentChunk} + the settled `thinking`), `false` suppresses
	 * it, and `undefined` omits the override so the provider's own default applies. Omitted ⇒ the
	 * agent's constructed `think` applies.
	 */
	readonly think?: boolean | ThinkHandler
	/**
	 * Overrides {@link AgentOptions.adapter} for this run — a non-empty label or label array fixed
	 * for every turn (`[]` selects the explicit unadapted base; arrays are deduplicated, sorted
	 * lexicographically by UTF-16 code unit, and frozen) or an {@link AdapterHandler} called per
	 * turn with {@link AdapterContext}, forwarded to `provider.stream` as
	 * {@link ProviderStreamOptions.adapter}. Omitted ⇒ the agent's constructed `adapter` applies.
	 */
	readonly adapter?: string | readonly string[] | AdapterHandler
	/**
	 * Constrains the response to this JSON-Schema shape, forwarded to the provider's `stream`
	 * as {@link ProviderStreamOptions.schema} — a per-run structured-output request, and enforced: the
	 * final answer must parse as JSON and satisfy the schema, through the lenient `schemaToShape`. A
	 * miss under {@link AgentOptions.strict} settles the run `error` with an `AgentError` coded
	 * `'SCHEMA'` whose `context` holds the `faults` and stores no answer; under `strict: false` it emits
	 * `fault` with that error and settles with the raw content, the opt-out for a provider that ignores
	 * schemas. A `truncated` answer skips the check and keeps its `model` stop. Mutually exclusive
	 * with `contract`. Omitted ⇒ no constraint (the loop sends no schema).
	 */
	readonly schema?: Readonly<Record<string, unknown>>
	/**
	 * Constrains and admits the final answer through a compiled {@link ContractInterface}: forwards
	 * `contract.schema` to the provider's `stream` as {@link ProviderStreamOptions.schema}, parses
	 * the final answer as JSON, admits it directly through `admitValue`, and attaches the admitted
	 * value to {@link AgentResult.value}. Mutually exclusive with `schema`. Throws a `ContractError`
	 * coded `'placement'` synchronously when the value does not implement {@link ContractInterface}
	 * or when `schema` is also set, before appending `prompt` or starting the run. A miss under
	 * {@link AgentOptions.strict} settles the run `error` with an `AgentError` coded `'SCHEMA'`
	 * carrying `context.faults` and stores no answer; under `strict: false` it emits `fault` with
	 * that error and settles with `value` absent. A `partial` or `truncated` answer skips admission
	 * and leaves `value` absent. Omitted ⇒ no contract constraint.
	 */
	readonly contract?: ContractInterface<T>
	/**
	 * Verifies domain invariants on the value admitted by `contract` after `admitValue` succeeds.
	 * Requires `contract`: throws a `ContractError` coded `'placement'` synchronously when `check`
	 * is not a function or when `contract` is absent, before appending `prompt` or starting the
	 * run. Returning `true`, `undefined`, or an empty list admits the value; returning `false` or a
	 * non-empty list of messages refuses it with an `AgentError` coded `'SCHEMA'` carrying
	 * `context.faults` (or emits `fault` and leaves `value` absent under `strict: false`).
	 */
	readonly check?: AgentCheckHandler<T>
	/**
	 * Overrides {@link AgentOptions.limit} for this run only — the max tool-iteration turns
	 * before the loop stops, as a positive safe integer; the call throws an `AgentError` with
	 * code `'LIMIT'` when it is not. Omitted ⇒ the agent's constructed `limit` applies.
	 */
	readonly limit?: number
	/**
	 * Overrides {@link AgentOptions.timeout} for this run only — a wall-clock deadline (ms)
	 * whose abort commits a partial result. Omitted ⇒ the agent's constructed `timeout` applies.
	 */
	readonly timeout?: number
	/**
	 * Overrides {@link AgentOptions.budget} for this run only — a token cost bound whose abort
	 * commits a partial result; started for this run with `start()`, as the constructed budget is.
	 * Omitted ⇒ the agent's constructed `budget` applies.
	 */
	readonly budget?: BudgetInterface<TokenUsage>
	/**
	 * Overrides {@link AgentOptions.allowance} for this run only; started for this run with
	 * `start()`, as the constructed allowance is. Default: the agent's constructed `allowance`.
	 */
	readonly allowance?: BudgetInterface<TokenUsage>
	/**
	 * Carries an additional per-run external cancel, composed with {@link AgentOptions.signal} (both
	 * fold into the run's bound abort through `AbortSignal.any` — neither is dropped). Omitted ⇒
	 * only the agent's constructed `signal` (if any) applies.
	 */
	readonly signal?: AbortSignal
	/**
	 * Binds the run to this conversation: the run reads its request from its last message, selects
	 * and builds over its `messages()`, and appends every assistant and tool message to it. A later
	 * `switch`, `open`, `remove`, `clear`, or same-id `add` on the registry never moves the run, and
	 * the conversation needs no registration. Omitted ⇒ the conversation active when `stream()` or
	 * `generate()` is called.
	 *
	 * @remarks
	 * The guard compares conversation instances: two `Conversation` values opened from one stored
	 * snapshot are distinct to it and run at once on an agent with distinct budgets, so a host opens
	 * each thread once and keys its thread registry by principal and thread.
	 */
	readonly conversation?: ConversationInterface
	/**
	 * Adds the run's request: the run checks it exactly against `agentPromptContract`, appends it to
	 * the run's conversation as one `user` turn built from `content` and, when present, `images`,
	 * after the run's guards and before it starts, and reads that turn as its request. Omitted ⇒ the
	 * run reads its request from the conversation's tail.
	 */
	readonly prompt?: AgentPrompt
	/**
	 * Narrows this run's ceiling: each turn reads the context scope intersected with it, list by
	 * list, one time, and each build site of the run filters instructions, skills, memos, files, and
	 * workspaces by the same intersection. Its `select` runs in place of the context scope's. A later
	 * `context.apply` still reaches the run at its next turn, and never past this scope, so a run
	 * that needs a wider scope than the context scope needs another agent. The `stream` or
	 * `generate` call throws a `ContractError` coded `'placement'` synchronously when the value does
	 * not implement {@link ScopeInterface}, before the run appends its prompt or starts. Omitted ⇒ the
	 * context scope alone.
	 */
	readonly scope?: ScopeInterface
	/**
	 * Replaces {@link AgentOptions.workspace} for this run: the id of the workspace the run renders in
	 * place of the active one, from its first request, until the thread's own `switch`, within the
	 * ceiling. The `stream` or `generate` call throws a `ContractError` coded `'placement'`
	 * synchronously when the value is not a string, before the run appends its prompt or starts.
	 * Omitted ⇒ the agent's value.
	 */
	readonly workspace?: string
}

/**
 * Composes a {@link ProviderInterface}, an {@link AgentContextInterface}, and a
 * {@link ToolManagerInterface} into a bounded context → provider → tools → repeat turn.
 *
 * @remarks
 * - **One loop, two faces.** `generate` and `stream` share one private run, so they
 *   can never diverge: `generate` awaits the settled {@link AgentResult} of the run `stream`
 *   exposes and leaves its live chunks undrained.
 * - **Bounded.** Each turn arms a single cancel folded from the external `signal`, the
 *   `timeout` deadline, and the `budget` and `allowance` signals (through `AbortSignal.any`); any
 *   of them — or `abort()` — stops the loop and settles the result `partial: true`.
 *   Tool handlers receive that run's signal through their `ToolContext`. An agent abort,
 *   stream abort, external signal, or deadline can reach a running handler. The allowance is
 *   charged during provider streaming and the budget after each provider call and between turns,
 *   before tool dispatch; exhaustion ends the run without dispatching, never inside a handler. An abort before dispatch
 *   appends neither the assistant call turn nor tool messages and emits no tool chunk;
 *   streamed content remains in the partial result. Cancellation after entry is cooperative:
 *   the loop awaits a running handler even when it ignores the signal and records one tool message
 *   for every call of the turn, so the conversation never holds half a call group. The loop races a
 *   pacer's yield and the approver's answer against the run signal, so one that ignores its
 *   signal still ends on a cancel; a provider stream, a
 *   judge, a tool handler, and a selection handler are awaited until they settle, because each can
 *   carry usage or finished work, so one that ignores its signal holds the run past a cancel or a
 *   timeout, and on a ledger its held scan, until it returns.
 *   Each call's `ToolContext.caller` is an {@link AgentCaller}.
 * - **Paced + capped.** The `pacer` (when given) yields between turns; tool
 *   iteration is capped at `limit` so the loop always terminates.
 * - **Two observation surfaces.** Pull: the {@link AgentChunk} stream (`stream().events`)
 *   carries per-token answer deltas, per-think reasoning deltas, and usage/ask/tool chunks for a live consumer. Push: the
 *   {@link emitter} ({@link AgentEventMap}) carries lifecycle + usage/tool/deny moments
 *   for fire-and-forget observers — the emitter isolates a listener throw and routes it to
 *   its `error` handler (the `error` option), so a buggy observer can never corrupt the
 *   loop. Per-token / per-thinking deltas are the stream's job exclusively; there is no
 *   `token` or `think` event.
 * - **Per-run overrides.** Both faces accept an optional {@link AgentRunOptions} bag whose
 *   members override the construction {@link AgentOptions} for that one run, beside the members
 *   that bind the run's conversation and add its prompt.
 */
export interface AgentInterface {
	readonly emitter: EmitterInterface<AgentEventMap>
	readonly id: string
	readonly status: AgentStatus
	readonly context: AgentContextInterface
	/**
	 * Runs the turn to completion — awaits the settled {@link AgentResult} (`partial: true` when
	 * cancelled) and leaves the live chunks undrained.
	 *
	 * @remarks
	 * A run started while another is live throws an {@link import('./errors.js').AgentError} with
	 * `code: 'CONCURRENCY'` when the run's effective `budget` or `allowance` is an instance a live run
	 * holds, or when a live run is bound to the run's conversation; a run whose `limit` is not a positive safe
	 * integer throws one with `code: 'LIMIT'`. A `prompt` that `agentPromptContract` refuses, a
	 * `budget` or `allowance` that does not implement `BudgetInterface`, a `conversation` that does
	 * not implement `ConversationInterface`, a `scope` that does not implement `ScopeInterface`, a
	 * `workspace` that is not a string, or a `think` that is neither a boolean nor a
	 * {@link ThinkHandler} throws a `ContractError` with code
	 * `'placement'` before either bound starts. Each throws synchronously, before any `Promise` is returned, and
	 * leaves the run's conversation unchanged. A fire-and-forget `agent.generate().catch(...)`
	 * therefore will not catch them (the throw happens on the call itself, ahead of the `.catch` ever
	 * attaching) — await the call (inside a `try`/`catch`) or wrap the call expression itself in
	 * `try`/`catch`.
	 *
	 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
	 * @param options - Optional per-run {@link AgentRunOptions} (for example `think`, `contract`, `check`); omitted ⇒ defaults
	 * @returns The settled {@link AgentResult} (`partial: true` when cancelled)
	 * @throws {AgentError} Thrown when a live run shares a budget or allowance instance or the run's conversation (`code: 'CONCURRENCY'`) or the `limit` is not a positive safe integer (`code: 'LIMIT'`), synchronously before a handle returns.
	 * @throws {ContractError} Thrown when the `prompt` is not an exact `AgentPrompt`, `contract` does not implement `ContractInterface` or is set beside `schema`, `check` is not a function or is set without `contract`, the `budget` or `allowance` does not implement `BudgetInterface`, the `conversation` does not implement `ConversationInterface`, the `scope` does not implement `ScopeInterface`, the `workspace` is not a string, or `think` is neither a boolean nor a `ThinkHandler` (`code: 'placement'`), synchronously before a handle returns.
	 */
	generate<T = unknown>(options?: AgentRunOptions<T>): Promise<AgentResult<T>>
	/**
	 * Runs the turn as a live stream — iterate `events` for values of {@link AgentChunk} and
	 * `await result` for the settled outcome; `result` resolves partial on a cancel and rejects
	 * on a genuine error.
	 *
	 * @remarks
	 * Like `generate()`, a run that would share a live run's budget or allowance instance or a live
	 * run's conversation throws an {@link import('./errors.js').AgentError} with
	 * `code: 'CONCURRENCY'`, a `limit` that is not a positive safe integer throws one with `code: 'LIMIT'`, and a `prompt` that
	 * `agentPromptContract` refuses, a `budget` or `allowance` that does not implement
	 * `BudgetInterface`, a `conversation` that does not implement `ConversationInterface`, a `scope`
	 * that does not implement `ScopeInterface`, a `workspace` that is not a string, or a `think` that
	 * is neither a boolean nor a {@link ThinkHandler} throws a
	 * `ContractError` with code `'placement'`, synchronously — before the
	 * {@link AgentStreamInterface} handle is even returned, so it cannot be caught by chaining
	 * off the (never-produced) handle; wrap the call itself in `try`/`catch`. Each of those leaves
	 * the run's conversation unchanged. The guard compares conversation instances: two `Conversation`
	 * values opened from one stored snapshot are distinct to it and run at once on an agent with
	 * distinct budgets, so a host opens each thread once and keys its thread registry by principal
	 * and thread. A `signal` that `AbortSignal.any` refuses throws its
	 * `TypeError` the same way, before any deadline is armed, but after the `prompt` is appended, so
	 * the prompt stays in the conversation.
	 *
	 * @typeParam T - The typed value admitted by the run's contract; defaults to `unknown`
	 * @param options - Optional per-run {@link AgentRunOptions} (for example `think`, `contract`, `check`); omitted ⇒ defaults
	 * @returns A live {@link AgentStreamInterface} handle (events + result + abort)
	 * @throws {AgentError} Thrown when a live run shares a budget or allowance instance or the run's conversation (`code: 'CONCURRENCY'`) or the `limit` is not a positive safe integer (`code: 'LIMIT'`), synchronously before a handle returns.
	 * @throws {ContractError} Thrown when the `prompt` is not an exact `AgentPrompt`, `contract` does not implement `ContractInterface` or is set beside `schema`, `check` is not a function or is set without `contract`, the `budget` or `allowance` does not implement `BudgetInterface`, the `conversation` does not implement `ConversationInterface`, the `scope` does not implement `ScopeInterface`, the `workspace` is not a string, or `think` is neither a boolean nor a `ThinkHandler` (`code: 'placement'`), synchronously before a handle returns.
	 */
	stream<T = unknown>(options?: AgentRunOptions<T>): AgentStreamInterface<T>
	/**
	 * Cancels the in-flight turn — fires the turn's signal; the `result` settles
	 * `partial: true` with whatever content accumulated.
	 *
	 * @param reason - An optional cancellation reason propagated to the signal
	 */
	abort(reason?: unknown): void
}

/**
 * Carries what an {@link AuthorityInterface} evaluates for one tool call — the call under
 * consideration, with the advertised tool definition, run id, and conversation id when an agent
 * loop supplies them.
 *
 * @remarks
 * `call` is always present (the {@link ToolCall} with its `name` and parsed `arguments`). The loop
 * also populates `tool` (the advertised {@link ToolDefinition}, including any `annotations`), `run`
 * (the run's unique id), and `conversation` (the bound conversation's id), and forwards the same
 * context object to `ask`. Direct callers such as `authority.evaluate({ call })` can omit the
 * optional members.
 */
export interface AuthorityContext {
	readonly call: ToolCall
	readonly tool?: ToolDefinition
	readonly run?: string
	readonly conversation?: string
}

/** Names an authority's verdict on one tool call. */
export type AuthorityVerdict = 'allow' | 'ask' | 'deny'

/**
 * Holds the authority verdict on one tool call.
 *
 * @remarks
 * `zone` is a project-defined classification (for example `'default'` / `'sensitive'` /
 * `'restricted'`) carried for routing + observability; `verdict` is the gate decision: `allow`
 * dispatches the call, `ask` hands it to the approver, and `deny` feeds a denial back to the
 * model without running it. `reason` is an optional explanation: a `deny` reason reaches the
 * model in the denial {@link ToolResult}; an `ask` reason reaches the approver and the events.
 */
export interface AuthorityDecision {
	readonly zone: string
	readonly verdict: AuthorityVerdict
	readonly reason?: string
}

/**
 * Represents one ordered policy rule an {@link AuthorityInterface} evaluates.
 *
 * @remarks
 * The first rule whose `match` returns true decides; if none match, the authority's
 * `fallback` decides. `zone` classifies the matched call; `verdict` is required, and an
 * `Authority` refuses a rule with none at construction; `reason` is the optional explanation
 * carried into the {@link AuthorityDecision}.
 */
export interface AuthorityRule {
	readonly match: (context: AuthorityContext) => boolean
	readonly zone: string
	readonly verdict: AuthorityVerdict
	readonly reason?: string
}

/** Holds the structured settlement of one `ask` verdict when boolean shorthand is insufficient. */
export type AuthorityResolution =
	| { readonly approved: true }
	| {
			readonly approved: false
			/** Holds model-facing denial text written into the `ToolResult`; defaults to `AUTHORITY_NOTES.refused`. */
			readonly note?: string
			/** Holds observer-facing reason emitted on `AgentEventMap.deny`; defaults to `undefined`. */
			readonly reason?: string
	  }

/** Represents what an {@link AuthorityHandler} resolves to: `true` or `{ approved: true }` approves, and `false` or `{ approved: false, note?, reason? }` denies. */
export type AuthorityOutcome = boolean | AuthorityResolution

/** Answers one `ask`; only a resolved `true` or `{ approved: true }` approves. */
export type AuthorityHandler = (
	context: AuthorityContext,
	decision: AuthorityDecision,
	signal: AbortSignal,
) => AuthorityOutcome | Promise<AuthorityOutcome>

/**
 * Configures `createAuthority` — the ordered rules, the no-match fallback, and the approver.
 *
 * @remarks
 * `rules` are evaluated in order, first match wins (see {@link AuthorityRule}).
 * `fallback` is the {@link AuthorityDecision} returned when no rule matches, and it is required:
 * a `verdict: 'deny'` fallback makes an allowlist (only matched rules that allow get through), and a
 * `verdict: 'allow'` fallback makes a denylist. `ask` is the {@link AuthorityHandler} that answers
 * each `ask` verdict; absent, every ask is refused as unanswered.
 */
export interface AuthorityOptions {
	readonly rules?: readonly AuthorityRule[]
	readonly fallback: AuthorityDecision
	readonly ask?: AuthorityHandler
}

/**
 * Holds the flat tool-call facts evaluated by an authority table rule.
 *
 * @remarks
 * Projected from an {@link AuthorityContext} through {@link contextToAuthoritySubject}: `name`
 * holds `context.call.name`, and `pure`, `untrusted`, and `consequential` read `context.tool`'s
 * annotations (defaulting to `false` when an annotation is absent on a present `tool`).
 */
export type AuthoritySubject = {
	readonly name: string
	readonly pure: boolean
	readonly untrusted: boolean
	readonly consequential: boolean
}

/**
 * Represents one ordered authority row compiled by {@link compileAuthority}.
 *
 * @remarks
 * Matches calls whose tool `name` equals or belongs to `name` and whose `pure`, `untrusted`, and
 * `consequential` annotations equal any specified flags; an omitted condition admits every value.
 * Rows apply in order, first match wins, producing `{ zone, verdict, reason? }`.
 */
export interface AuthorityRow {
	readonly id: string
	readonly name?: string | readonly string[]
	readonly pure?: boolean
	readonly untrusted?: boolean
	readonly consequential?: boolean
	readonly zone: string
	readonly verdict: AuthorityVerdict
	readonly reason?: string
}

/**
 * Configures {@link createAuthorityTable} and {@link AuthorityTable} with an exclusive logical
 * definition and an optional approver handler.
 */
export interface AuthorityTableOptions {
	readonly definition: LogicalDefinition
	readonly ask?: AuthorityHandler
}

/**
 * Decides each tool call before it runs; the seam every authority adapter implements.
 *
 * @remarks
 * `evaluate` is synchronous and returns `{ zone, verdict, reason? }`; the loop reads those three
 * members one time each, denies the call on a throw or a malformed decision, and applies scope
 * before and the `consequential` floor after. Only `ask` is async; an authority with no `ask`
 * member reads every asked call as unanswered. Event-free — no Emitter, no events.
 */
export interface AuthorityInterface {
	/**
	 * Decides one tool call synchronously and returns its {@link AuthorityDecision}.
	 *
	 * @param context - The call under consideration (see {@link AuthorityContext})
	 * @returns The adapter's decision (`{ zone, verdict, reason? }`)
	 */
	evaluate(context: AuthorityContext): AuthorityDecision
	/**
	 * Resolves `true` or `{ approved: true }` to approve one asked call; absent, every ask reads as unanswered.
	 *
	 * @param context - The asked call (see {@link AuthorityContext})
	 * @param decision - The `ask` decision the loop holds for the call
	 * @param signal - The run's signal; its abort cancels the ask
	 * @returns An {@link AuthorityOutcome} approving or denying the call
	 */
	ask?(
		context: AuthorityContext,
		decision: AuthorityDecision,
		signal: AbortSignal,
	): AuthorityOutcome | Promise<AuthorityOutcome>
}

/** Holds the model-facing texts the loop writes into a denial result. */
export interface AuthorityNote {
	readonly denied: string
	readonly refused: string
	readonly unanswered: string
	readonly expired: string
}

/** Holds the model-facing texts the built-ins and delegates return. */
export interface BuiltinNote {
	readonly loaded: string
	readonly unloaded: string
	readonly remembered: string
	readonly switched: string
	readonly stopped: string
	readonly spent: string
}

/**
 * Represents a JSON-serializable agent job — the descriptor a durable queue or runner runs. Its
 * non-serializable pieces (the provider, tools, authority, pacer) are referenced by name and
 * resolved to live objects through an {@link AgentRegistryInterface} at handler time, while its
 * data fields (the seed `messages`, `system`, `limit`, `timeout`, and a token `budget` ceiling)
 * carry directly.
 *
 * @remarks
 * Because every field is JSON-serializable, a job survives a crash through the Queue's
 * `store` + `restore()` (it satisfies the serializable
 * `StoredEntry.input` requirement) — the registry rehydrates a live, seeded agent from
 * the names + data on the way back in. `provider` is the only required field (the model
 * to run); `messages` defaults to an empty seed. `tools` lists registry keys whose
 * resolved tools are loaded into the agent's manager; `authority` / `pacer` are
 * single registry keys (their live objects carry functions, so they can't serialize).
 * `budget` is a token ceiling rebuilt into a `createTokenBudget({ max })`. A job holds what it
 * names: `scope` lists the skills, memos, and workspaces it holds of the registry's managers, so a
 * job with no `scope` holds none, as a job with no `tools` holds no tool; `workspace` renders within
 * that scope; and `builtins` names the built-in tools it serves itself, which pass the authority
 * `authority` names as its tools do.
 */
export interface AgentJobInput {
	/** Names the registry key of the {@link ProviderInterface} the job runs against. */
	readonly provider: string
	/** Holds the seed conversation added to the rehydrated agent's context (serializable). Default: an empty seed. */
	readonly messages?: readonly MessageInput[]
	/** Holds an optional system prompt seeding the agent's context. */
	readonly system?: string
	/** Names the registry keys of the values of {@link ToolInterface} loaded into the agent's tool manager; a non-empty list requires `authority`. */
	readonly tools?: readonly string[]
	/** Names the registry key of the {@link AuthorityInterface} policy gate; required when `tools` or `builtins` names any. */
	readonly authority?: string
	/** Names the registry key of an optional {@link FlowPacerInterface} pacing the loop. */
	readonly pacer?: string
	/** Caps the tool-iteration turns before the loop stops (see {@link AgentOptions.limit}). */
	readonly limit?: number
	/** Sets a wall-clock deadline (ms) for the whole turn (see {@link AgentOptions.timeout}). */
	readonly timeout?: number
	/** Sets a token ceiling rebuilt into a `createTokenBudget({ max })` cost bound. */
	readonly budget?: number
	/**
	 * Holds the job's ceiling over the `skills`, `memos`, and `workspaces` managers of the registry,
	 * each list required, `[]` for none. Omitted ⇒ the job holds no skill, memo, or workspace.
	 */
	readonly scope?: Required<Pick<ScopeFilter, 'skills' | 'memos' | 'workspaces'>>
	/** Names the workspace the job renders in place of the active one, within its `scope` (see {@link AgentOptions.workspace}). */
	readonly workspace?: string
	/** Lists the built-in tools the job serves itself (see {@link AgentOptions.builtins}); a non-empty list requires `authority`. */
	readonly builtins?: readonly AgentBuiltin[]
	/**
	 * Lists the sub-agent jobs this job fans out — each a nested {@link AgentJobInput} (so the whole
	 * tree stays serializable). On a `createAgentRunner`, the handler calls `controller.spawn` for
	 * each child through the same bounded queue before running this (parent) job, so the
	 * children run as sibling sub-agents and their results join the run after the declared
	 * jobs (in spawn order). Ignored by `createAgentQueue` (a queue has no fan-out).
	 */
	readonly children?: readonly AgentJobInput[]
}

/**
 * Resolves the names in an {@link AgentJobInput} to live dependencies and rehydrates a seeded, signal-wired {@link AgentInterface}.
 *
 * @remarks
 * - **Accessors throw on a miss.** `provider` / `tool` / `authority` / `pacer` look one
 *   up by name and throw an {@link AgentError} carrying `code: 'REGISTRY'` and the message
 *   `unknown <category>: <name>` when the name is unregistered — an unknown name in a
 *   rehydrated job must fail loudly, never silently resolve to `undefined`, so a
 *   misconfigured job surfaces at once rather than running with a missing dependency.
 * - **`build` rehydrates.** It resolves the job's `provider`, assembles a
 *   {@link ToolManagerInterface} from the `tools` names, rebuilds the token `budget`
 *   from its ceiling, resolves the `authority` / `pacer` names, seeds the agent's
 *   context with the `messages` (and `system`), threads the supplied `signal` into the
 *   agent so a queue / runner cancel propagates, and returns the ready agent.
 * - **Event-free.** A pure resolver — no Emitter, no events.
 */
export interface AgentRegistryInterface {
	/**
	 * Resolves a registered {@link ProviderInterface} by name — throws `unknown provider: <name>` when
	 * absent.
	 *
	 * @param name - The provider's registry key
	 * @returns The live provider
	 * @throws {AgentError} Thrown when no provider is registered under `name` (`code: 'REGISTRY'`)
	 */
	provider(name: string): ProviderInterface
	/**
	 * Resolves a registered {@link ToolInterface} by name — throws `unknown tool: <name>` when
	 * absent.
	 *
	 * @param name - The tool's registry key
	 * @returns The live tool
	 * @throws {AgentError} Thrown when no tool is registered under `name` (`code: 'REGISTRY'`)
	 */
	tool(name: string): ToolInterface
	/**
	 * Resolves a registered {@link AuthorityInterface} by name — throws `unknown authority: <name>` when
	 * absent.
	 *
	 * @param name - The authority's registry key
	 * @returns The live authority
	 * @throws {AgentError} Thrown when no authority is registered under `name` (`code: 'REGISTRY'`)
	 */
	authority(name: string): AuthorityInterface
	/**
	 * Resolves a registered {@link FlowPacerInterface} by name — throws `unknown pacer: <name>` when
	 * absent.
	 *
	 * @param name - The pacer's registry key
	 * @returns The live pacer
	 * @throws {AgentError} Thrown when no pacer is registered under `name` (`code: 'REGISTRY'`)
	 */
	pacer(name: string): FlowPacerInterface
	/**
	 * Rehydrates a live, seeded {@link AgentInterface} from a serializable {@link AgentJobInput}
	 * — resolving its names, rebuilding its token budget, seeding its conversation, and wiring
	 * `signal`; a name absent from its pool throws.
	 *
	 * @param input - The serializable {@link AgentJobInput} to rehydrate
	 * @param signal - An optional cancel threaded into the agent (a queue / runner abort)
	 * @returns The ready agent, its context seeded with the job's messages
	 * @throws {AgentError} Thrown when the job holds a member `AgentJobInput` does not declare or a member of the wrong shape, a bound out of range or a seed role that is not a `ConversationRole` included, when the job names `tools` or `builtins` and no `authority`, when its `builtins` repeats a name, lists `unload` without `load`, or names a tool its `tools` hold, or when a referenced provider, tool, authority, or pacer name is unregistered (`code: 'REGISTRY'`)
	 */
	build(input: AgentJobInput, signal?: AbortSignal): AgentInterface
}

/**
 * Configures the named pools of live dependencies used by `createAgentRegistry` and the optional durable store shared by built agents.
 *
 * @remarks
 * `providers` is required (a job always names a provider); `tools` / `authorities` /
 * `pacers` are optional pools, each an entity-keyed record mapping a registry
 * name to its live object. A name absent from its pool throws when resolved (see
 * {@link AgentRegistryInterface}). `store` is the durable {@link ConversationStoreInterface}
 * every agent this registry builds carries: each built agent gets its own store-backed
 * {@link ConversationManagerInterface} over this shared store — a fresh conversation id per
 * build (minted by the seeded `add`), so concurrent builds never collide, and the store
 * accumulates one snapshot per built agent that later calls `save`. Persistence
 * stays caller-triggered (`open` / `save`) — `build` never hydrates, so `build` stays
 * synchronous. Omitted ⇒ every built agent gets a registry-only manager. `skills`, `memos`, and
 * `workspaces` are pre-built managers every job with a `scope` shares, each read through that
 * job's lists; a job with no `scope` is passed none of them. Omitted ⇒ a scoped job's agent
 * creates an empty one.
 */
export interface AgentRegistryOptions {
	readonly providers: Readonly<Record<string, ProviderInterface>>
	readonly tools?: Readonly<Record<string, ToolInterface>>
	readonly authorities?: Readonly<Record<string, AuthorityInterface>>
	readonly pacers?: Readonly<Record<string, FlowPacerInterface>>
	readonly store?: ConversationStoreInterface
	/** Holds the skill registry every job with a `scope` shares, read through its `skills` list. */
	readonly skills?: SkillManagerInterface
	/** Holds the memo set every job with a `scope` shares, read and written through its `memos` list. */
	readonly memos?: MemoManagerInterface
	/** Holds the workspace registry every job with a `scope` shares, read through its `workspaces` list. */
	readonly workspaces?: WorkspaceManagerInterface
}

/**
 * Configures `createAgentQueue` — the registry that rehydrates jobs, the partial-result
 * policy, and the substrate knobs threaded into the backing `createQueue`.
 *
 * @remarks
 * - `registry` — the {@link AgentRegistryInterface} the handler rehydrates each job
 *   through (required).
 * - `partial` — the partial policy. A partial {@link AgentResult} (a job committed
 *   early from an abort / budget / timeout) is by default a failure: the handler throws
 *   an {@link import('./errors.js').AgentJobError}, so the Queue's retries (and a
 *   `FlowRunner` instance's fail-fast) engage. Set `true` to treat a partial as success instead — the
 *   handler resolves the partial result rather than throwing.
 * - `concurrency` / `retries` / `timeout` / `store` — passed straight to the backing
 *   `QueueInterface` (see `QueueOptions`): bounded concurrency, the retry budget, the
 *   per-attempt deadline, and the durable backing for persistence + replay.
 */
export interface AgentQueueOptions {
	readonly registry: AgentRegistryInterface
	/** If `true`, a partial `AgentResult` resolves as success; if `false`, it throws and retries engage. Default: `false`. */
	readonly partial?: boolean
	readonly concurrency?: number
	readonly retries?: number
	readonly timeout?: number
	readonly store?: QueueStoreInterface<AgentJobInput>
}

/**
 * Configures `createAgentRunner` — the registry that rehydrates jobs, the partial-result
 * policy, and the substrate knobs threaded into the backing `createFlowRunner`.
 *
 * @remarks
 * Identical partial policy to {@link AgentQueueOptions} (`partial` — a partial
 * `AgentResult` throws by default so the run's fail-fast engages, `true` resolves it as
 * success). `concurrency` / `retries` / `timeout` pass straight to the backing
 * `FlowRunnerInterface` (see `FlowRunnerOptions`). The runner enables sub-agent fan-out: a
 * parent job's handler can call `controller.spawn` with a child job to launch it
 * through the same bounded queue.
 */
export interface AgentRunnerOptions {
	readonly registry: AgentRegistryInterface
	/** If `true`, a partial `AgentResult` resolves as success; if `false`, it throws and fail-fast engages. Default: `false`. */
	readonly partial?: boolean
	readonly concurrency?: number
	readonly retries?: number
	readonly timeout?: number
}

/** Names the machine-readable agent approver, authority, built-in, concurrency, limit, registry, and schema failures. */
export type AgentErrorCode =
	| 'APPROVER'
	| 'AUTHORITY'
	| 'BUILTIN'
	| 'CONCURRENCY'
	| 'LIMIT'
	| 'REGISTRY'
	| 'SCHEMA'

/**
 * Holds the disjoint estimate components of one message, in heuristic estimate units.
 *
 * @remarks
 * The structural estimate is not a tokenizer allocation. `id` and `role` are joins back to the
 * message, not token components. A message's estimate is the sum of `content`, `uniform`, `calls`,
 * `thinking`, and `images`; no total is stored. A provider's template effects and the estimation
 * error are not individually attributed.
 */
export interface MessageMeasure {
	readonly id: string
	readonly role: MessageRole
	/** Holds the `ceil(length / 4)` estimate of the message `content`. */
	readonly content: number
	/** Holds the fixed per-message uniform overhead. */
	readonly uniform: number
	/** Holds the estimate of the JSON-rendered `calls`, or the uniform overhead when they cannot be rendered; `0` when the message carries none. */
	readonly calls: number
	/** Holds the estimate of the message `thinking`; `0` when absent. */
	readonly thinking: number
	/** Holds the per-image estimate times the attached image count; `0` when none. */
	readonly images: number
}

/**
 * Holds the disjoint estimate components of one provider request, in heuristic estimate units.
 *
 * @remarks
 * `messages` keeps the request's message order, duplicate ids included. `tools` and `schema` are the
 * estimates of the rendered advertised tools and `options.schema`, each `0` when absent or empty and
 * the framing overhead when unrenderable. A request's estimate is the sum of every message component
 * plus `tools` and `schema`; no total is stored.
 */
export interface RequestMeasure {
	readonly messages: readonly MessageMeasure[]
	readonly tools: number
	readonly schema: number
}

/**
 * Defines one cell of a {@link ChannelInterface} buffer: a value and the cell pushed after it.
 *
 * @remarks
 * The `link` method is a latch: the first cell it receives stays, and a later call changes nothing.
 *
 * @typeParam T - The value type the cell holds
 */
export interface ChannelCellInterface<T> {
	/** Holds the value the cell holds. */
	readonly value: T
	/** Holds the cell pushed after this one, or undefined before one is linked. */
	readonly next: ChannelCellInterface<T> | undefined
	/**
	 * Links the cell pushed after this one, once.
	 *
	 * @param cell - The cell pushed after this one
	 */
	link(cell: ChannelCellInterface<T>): void
}

/**
 * Defines the handler that runs one delegate call on the owning agent: it receives the declared
 * delegate, the delegate {@link ToolCall}, the task the call carries, and the abort signal of the call.
 *
 * @param spec - The declared delegate the call names
 * @param call - The delegate tool call
 * @param task - The task the call hands the delegate
 * @param signal - The abort signal of the call
 * @returns The delegate's answer text
 */
export type AgentDelegateHandler = (
	spec: AgentDelegate,
	call: ToolCall,
	task: string,
	signal: AbortSignal,
) => Promise<string>

/**
 * Carries what `AgentRun` is created over: the agent's context and the conversation the run is
 * bound to, the run's workspace, built-ins, and delegates, and the handler that runs a delegate call.
 *
 * @remarks
 * `AgentRunOptions` already names the options of one `generate` or `stream` call, so the creation
 * input of the run entity takes the `Input` suffix. `scope` is the run scope. `workspace` names the
 * workspace the run renders in place of the active one. `builtins` lists the enabled built-ins and
 * `delegates` lists the declared delegates. `handler` runs one delegate call on the owning agent.
 */
export interface AgentRunInput {
	readonly context: AgentContextInterface
	readonly conversation: ConversationInterface
	readonly scope?: ScopeInterface
	readonly workspace?: string
	readonly builtins: readonly AgentBuiltin[]
	/** Default: no delegates. */
	readonly delegates?: readonly AgentDelegate[]
	/** Default: none, so a delegate call refuses as stopped. */
	readonly handler?: AgentDelegateHandler
}

/**
 * Defines one agent run's own tools and the view its turns and builds share: the ceiling a turn
 * read, what it shows, what it advertises, and what the working head was built with.
 *
 * @remarks
 * The run's built-in tools live in a tool manager the run owns, so `tool` and `execute` answer a
 * built-in or delegate name from the run's manager and every other name from the host's.
 */
export interface AgentRunInterface {
	/** Holds the run's unique id. */
	readonly id: string
	/** Holds the conversation the run is bound to. */
	readonly conversation: ConversationInterface
	/** Holds the run scope, or undefined when the run has none. */
	readonly scope: ScopeInterface | undefined
	/** Holds an owned scope of the run scope's lists as the last `observe` read them, or undefined when the run has none. */
	readonly snapshot: ScopeInterface | undefined
	/** Holds the ceiling the last `observe` read: the context scope intersected with the run scope. */
	readonly ceiling: ScopeFilter
	/** Holds the definitions the last `observe` advertised. */
	readonly advertised: readonly ToolDefinition[]
	/** Holds what a build renders from the last `observe`, or undefined when it shows no skill and no workspace. */
	readonly disclosure: AgentDisclosure | undefined
	/** Reports whether the last `observe` advertised `switch`. */
	readonly switchable: boolean
	/** Holds a fresh {@link AgentCaller} for a tool call, read from the ceiling at that moment. */
	readonly caller: AgentCaller
	/** Holds the selection the working head rendered, or undefined before the first build. */
	readonly selection: Selection | undefined
	/** Holds the recollection the working head rendered, or undefined when none ran. */
	readonly recollection: Recollection | undefined
	/** Holds the declared delegate tool names the run serves. */
	readonly delegates: ReadonlySet<string>
	/** Holds the length of the array the working head was built as, `0` before the first build. */
	readonly length: number
	/**
	 * Reads the ceiling, resolves what the run shows within it, and computes what it advertises.
	 *
	 * @returns True if the working head was built with another view and must be rebuilt; false otherwise
	 */
	observe(): boolean
	/**
	 * Records what the working head was built with.
	 *
	 * @param selection - The selection the build rendered
	 * @param length - The length of the built array
	 * @param recollection - The recollection the build rendered, or undefined when none ran
	 */
	record(selection: Selection, length: number, recollection?: Recollection): void
	/**
	 * Finds the tool a call names: the run's own for a built-in or delegate name, the host's for any other.
	 *
	 * @param name - The tool name
	 * @returns The tool, or undefined when none is registered under the name
	 */
	tool(name: string): ToolInterface | undefined
	/**
	 * Executes one call through the run's manager for a built-in or delegate name, and the host's for any other.
	 *
	 * @param call - The call to execute
	 * @param context - The execution context
	 * @returns The correlated result
	 */
	execute(call: ToolCall, context: ToolContext): Promise<ToolResult>
}

/**
 * Configures the fan-out of one runner.
 *
 * @remarks
 * `partial` sets the partial policy as {@link AgentRunnerOptions} declares it: if `true`, a partial
 * result resolves; if `false`, it throws an `AgentJobError`. Default: `false`.
 */
export type AgentFanoutOptions = Pick<AgentRunnerOptions, 'partial'>

/**
 * Defines the handler one agent-job runner calls for each unit attempt: it spawns the unit's
 * declared children on the first attempt only, then runs the rehydrated unit under the partial policy.
 */
export interface AgentFanoutInterface {
	/**
	 * Executes one unit: refuses its tree when a job in it is malformed or exceeds its parent, spawns
	 * its declared children unless an earlier attempt of the unit already did, then runs the
	 * rehydrated agent and settles it under the partial policy.
	 *
	 * @param controller - The runner controller for this unit's attempt
	 * @returns The settled agent result of the unit
	 * @throws {AgentError} Thrown with code `'REGISTRY'` when a job in the unit's tree is malformed or exceeds its parent, or when the registry cannot rehydrate the unit
	 * @throws {AgentJobError} Thrown when the run ended partial and the partial policy is `false`
	 */
	execute(controller: FlowControllerInterface<AgentJobInput, AgentResult>): Promise<AgentResult>
}
