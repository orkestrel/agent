import type { JudgeAnswer, JudgeEntry, JudgeInterface, JudgeQuestion, Message } from '../types.js'
import type { ProviderInterface, ProviderRequest, ProviderResult } from '../providers/types.js'
import type {
	FUNNEL_AFTER_ACTIONS,
	FUNNEL_BAND_VERDICTS,
	FUNNEL_BEFORE_ACTIONS,
	FUNNEL_CAUSES,
	FUNNEL_ERROR_CODES,
	FUNNEL_FAULT_SOURCES,
	FUNNEL_OUTCOMES,
	FUNNEL_VERDICT_OUTCOMES,
} from './constants.js'
import type { BudgetInterface, TokenUsage } from '@orkestrel/budget'
import type { EmitterErrorHandler, EmitterHooks } from '@orkestrel/emitter'
import type { LogicalDefinition } from '@orkestrel/reason'

/** Names the outcome a stage execution and gate or band evaluation yield. */
export type FunnelOutcome = (typeof FUNNEL_OUTCOMES)[number]

/** Names the judgment outcome a `FunnelGateInterface` check returns. */
export type FunnelVerdictOutcome = (typeof FUNNEL_VERDICT_OUTCOMES)[number]

/** Names the judgment outcome a `FunnelBandHandler` function returns. */
export type FunnelBandVerdict = (typeof FUNNEL_BAND_VERDICTS)[number]

/** Names why a funnel stage skipped, deferred, refined, or abstained. */
export type FunnelCause = (typeof FUNNEL_CAUSES)[number]

/** Names the action a funnel rule concludes during the `before` phase. */
export type FunnelBeforeAction = (typeof FUNNEL_BEFORE_ACTIONS)[number]

/** Names the action a funnel rule concludes during the `after` phase. */
export type FunnelAfterAction = (typeof FUNNEL_AFTER_ACTIONS)[number]

/** Names the action any phase of a funnel rule concludes. */
export type FunnelAction = FunnelBeforeAction | FunnelAfterAction

/** Names the machine-readable error condition reported on a `FunnelError`. */
export type FunnelErrorCode = (typeof FUNNEL_ERROR_CODES)[number]

/** Names which funnel subsystem emitted a recoverable fault event. */
export type FunnelFaultSource = (typeof FUNNEL_FAULT_SOURCES)[number]

/** Carries the stage-local facts evaluated before invoking a funnel stage. */
export interface FunnelBeforeSubject {
	/** Indicates whether this stage sits at the final funnel position. */
	readonly last: boolean
	/** Indicates whether the request fits inside the stage's prompt window. */
	readonly fits: boolean
	/** Indicates whether the stage's configured token budget keeps spare room. */
	readonly spare: boolean
	/** Selects the pre-execution rule phase. */
	readonly phase: 'before'
}

/** Carries the stage-local facts evaluated after invoking a funnel stage. */
export interface FunnelAfterSubject {
	/** Indicates whether this stage sits at the final funnel position. */
	readonly last: boolean
	/** Indicates whether the next stage declares a `handoff` reader. */
	readonly follows: boolean
	/** Names the execution, gate, or band outcome recorded for this stage. */
	readonly outcome: FunnelOutcome
	/** Selects the post-execution rule phase. */
	readonly phase: 'after'
}

/** Discriminates pre-execution and post-execution stage facts for `FunnelTableInterface.evaluate`. */
export type FunnelSubject = FunnelBeforeSubject | FunnelAfterSubject

/** Carries the compiled transition decision returned for one funnel subject. */
export interface FunnelDecision {
	/** Names the funnel action the matching rule concludes. */
	readonly action: FunnelAction
	/** Names why the stage skipped, deferred, refined, or abstained. */
	readonly cause?: FunnelCause
}

/** Pairs a `FunnelDecision` with boolean loop-control predicates derived from `decision.action`. */
export interface FunnelStep {
	/** Holds the evaluated rule decision. */
	readonly decision: FunnelDecision
	/** Indicates whether execution advances to stage `i + 1` (`skip`, `defer`, or `refine`). */
	readonly advances: boolean
	/** Indicates whether execution terminates at this stage (`answer`, `abstain`, or `fail`). */
	readonly terminal: boolean
}

/** Describes one ordered first-match-wins rule row for the funnel `before` phase. */
export interface FunnelBeforeRow {
	/** Holds the unique rule identifier inside the `before` table. */
	readonly id: string
	/** Matches `subject.last` when defined. */
	readonly last?: boolean
	/** Matches `subject.fits` when defined. */
	readonly fits?: boolean
	/** Matches `subject.spare` when defined. */
	readonly spare?: boolean
	/** Names the action concluded when all specified premises hold. */
	readonly action: FunnelBeforeAction
	/** Names the cause concluded alongside `skip` or `abstain`. */
	readonly cause?: FunnelCause
}

/** Describes one ordered first-match-wins rule row for the funnel `after` phase. */
export interface FunnelAfterRow {
	/** Holds the unique rule identifier inside the `after` table. */
	readonly id: string
	/** Matches `subject.last` when defined. */
	readonly last?: boolean
	/** Matches `subject.follows` when defined. */
	readonly follows?: boolean
	/** Matches `subject.outcome` (single outcome or set of outcomes) when defined. */
	readonly outcome?: FunnelOutcome | readonly FunnelOutcome[]
	/** Names the action concluded when all specified premises hold. */
	readonly action: FunnelAfterAction
	/** Names the cause concluded alongside `defer`, `refine`, or `abstain`. */
	readonly cause?: FunnelCause
}

/** Bundles ordered rule row lists compiled into a pair of `LogicalDefinition` tables. */
export interface FunnelRowSet {
	/** Holds ordered first-match-wins rules for pre-execution stage checks. */
	readonly before: readonly FunnelBeforeRow[]
	/** Holds ordered first-match-wins rules for post-execution stage checks. */
	readonly after: readonly FunnelAfterRow[]
}

/** Carries compiled exclusive `@orkestrel/reason` definitions for both funnel phases. */
export interface FunnelDefinitionSet {
	/** Holds the compiled exclusive `before`-phase definition. */
	readonly before: LogicalDefinition
	/** Holds the compiled exclusive `after`-phase definition. */
	readonly after: LogicalDefinition
}

/** Configures a `FunnelTable` instance from compiled `before` and `after` rule definitions. */
export interface FunnelTableOptions {
	/** Holds the compiled exclusive `before`-phase definition. */
	readonly before: LogicalDefinition
	/** Holds the compiled exclusive `after`-phase definition. */
	readonly after: LogicalDefinition
	/** Restricts the admitted `after` outcome universe. Default: all six `FUNNEL_OUTCOMES`. */
	readonly outcomes?: readonly FunnelOutcome[]
	/** Names outcomes constrained to terminal decisions only. Default: `['conflict', 'fault']`. */
	readonly terminal?: readonly FunnelOutcome[]
}

/**
 * Defines a compiled stage transition table evaluated once at construction and queried by O(1)
 * lookup during funnel execution.
 */
export interface FunnelTableInterface {
	/** Holds the deterministic 16-digit hexadecimal digest of both definitions and domains. */
	readonly digest: string
	/** Lists the declared `after`-phase outcomes proven at construction. */
	readonly outcomes: readonly FunnelOutcome[]
	/** Lists the outcomes restricted to terminal conclusions (`answer`, `abstain`, or `fail`). */
	readonly terminal: readonly FunnelOutcome[]
	/**
	 * Evaluates one stage subject by O(1) lookup against the precomputed table.
	 *
	 * @param subject - The pre-execution or post-execution stage facts
	 * @returns Frozen decision naming the resolved action and any cause
	 */
	evaluate(subject: FunnelSubject): FunnelDecision
}

/** Carries the host gate's verification decision over a candidate stage output. */
export interface FunnelVerdict {
	/** Names the gate's verdict over the stage response. */
	readonly verdict: FunnelVerdictOutcome
	/** Carries canonical text replacing or overriding the response; required on `conflict`, optional on `accept` and `abstain`. */
	readonly content?: string
	/** Carries machine-derived findings explaining `refuse` for opt-in `refine` handoffs. */
	readonly findings?: readonly string[]
}

/** Passes the stage index, clean request, and candidate result to `FunnelGateInterface.check`. */
export interface FunnelGateInput {
	/** Holds the zero-based funnel stage index. */
	readonly stage: number
	/** Holds the request sent to the evaluated stage. */
	readonly request: ProviderRequest
	/** Holds the validated provider result produced by that stage. */
	readonly result: ProviderResult
}

/** Verifies candidate stage outputs inside `Funnel` before accepting or escalating. */
export interface FunnelGateInterface {
	/**
	 * Evaluates one stage response and returns a `FunnelVerdict`.
	 *
	 * @param input - The stage index, sent request, and candidate response
	 * @param signal - The combined abort signal bound to the funnel call
	 * @returns Gate verdict deciding whether the response stands, conflicts, refuses, or lacks confirmation
	 */
	check(input: FunnelGateInput, signal: AbortSignal): Promise<FunnelVerdict>
}

/** Carries a sanitized, untrusted upstream candidate draft forwarded into an opt-in `refine` handoff. */
export interface FunnelDraft {
	/** Holds the zero-based index of the refusing upstream stage. */
	readonly stage: number
	/** Holds the model identifier of the refusing upstream stage. */
	readonly model: string
	/** Holds the upstream draft text without reasoning chains or tool calls. */
	readonly content: string
	/** Names why the upstream draft entered refinement. */
	readonly cause: FunnelCause
	/** Lists machine-derived gate findings behind the refusal. */
	readonly findings: readonly string[]
}

/** Appends one verified untrusted user-role verification message from a `FunnelDraft`. */
export type FunnelHandoffHandler = (
	messages: readonly Message[],
	draft: FunnelDraft,
) => readonly Message[]

/** Counts prompt tokens for a stage request in that stage's own tokenization scale. */
export type FunnelMeasureHandler = (messages: readonly Message[]) => number

/** Counts prompt tokens for a single judge question state in that stage's own tokenization scale. */
export type FunnelJudgeMeasureHandler = (state: JudgeEntry, question: JudgeQuestion) => number

/** Evaluates whether one stage judge answer stands, needs escalation, or is refused. */
export type FunnelBandHandler = (question: JudgeQuestion, answer: JudgeAnswer) => FunnelBandVerdict

/** Configures one ordered provider stage inside `FunnelOptions`. */
export interface FunnelStage {
	/** Supplies the stage provider, whose `model` must contain neither `>` nor `#`. */
	readonly provider: ProviderInterface
	/** Caps request tokens in this stage's scale; requires `measure` when set. */
	readonly window?: number
	/** Measures prompt tokens before running this stage; required when `window` is set. */
	readonly measure?: FunnelMeasureHandler
	/** Opts this stage in to receiving an append-only user-role draft when an earlier stage concludes `refine`. */
	readonly handoff?: FunnelHandoffHandler
	/** Bounds cumulative token usage spent on this stage through the `@orkestrel/budget` package. */
	readonly budget?: BudgetInterface<TokenUsage>
	/** Overrides the shared funnel transition table for this stage alone. */
	readonly table?: FunnelTableInterface
}

/** Configures one ordered judge stage inside `FunnelJudgeOptions`. */
export interface FunnelJudgeStage {
	/** Supplies the stage judge, whose `model` must contain neither `>` nor `#`. */
	readonly judge: JudgeInterface
	/** Caps single-question state and criteria tokens; requires `measure` when set. */
	readonly window?: number
	/** Measures one question's input tokens before calling this stage; required when `window` is set. */
	readonly measure?: FunnelJudgeMeasureHandler
	/** Classifies each answered question as accepted, unconfirmed, or refused. */
	readonly band?: FunnelBandHandler
	/** Bounds cumulative token usage spent on this stage through the `@orkestrel/budget` package. */
	readonly budget?: BudgetInterface<TokenUsage>
	/** Overrides the shared judge transition table for this stage alone. */
	readonly table?: FunnelTableInterface
}

/** Records one executed or skipped stage step emitted on `FunnelEventMap.stage`. */
export interface FunnelStageEvent {
	/** Holds the per-request UUID isolating concurrent funnel calls. */
	readonly call: string
	/** Holds the zero-based stage index. */
	readonly index: number
	/** Holds the stage provider or judge model identifier. */
	readonly model: string
	/** Names the recorded outcome when the stage executed. */
	readonly outcome?: FunnelOutcome
	/** Names the transition action concluded for this step. */
	readonly action: FunnelAction
	/** Names the transition cause when the action carries one. */
	readonly cause?: FunnelCause
	/** Holds the sanitized token usage reported by this stage call. */
	readonly usage?: TokenUsage
	/** Holds the elapsed stage step duration in milliseconds. */
	readonly duration: number
}

/** Records one contained failure emitted on `FunnelEventMap.fault`. */
export interface FunnelFaultEvent {
	/** Holds the per-request UUID isolating concurrent funnel calls. */
	readonly call: string
	/** Holds the zero-based index of the stage whose step faulted. */
	readonly index: number
	/** Holds the stage provider or judge model identifier. */
	readonly model: string
	/** Identifies which component raised the contained failure. */
	readonly source: FunnelFaultSource
	/** Carries the raw thrown value or violation error. */
	readonly error: unknown
}

/** Declares the typed trace events emitted by `Funnel` and `FunnelJudge`. */
export type FunnelEventMap = {
	/** Reports a stage step that concluded (`skip`, `answer`, `abstain`, `defer`, `refine`, or `fail`). */
	readonly stage: readonly [event: FunnelStageEvent]
	/** Reports a contained non-fatal stage, gate, band, handoff, budget, or measurement error. */
	readonly fault: readonly [event: FunnelFaultEvent]
}

/** Configures a `Funnel` provider composite over ordered stages. */
export interface FunnelOptions {
	/** Holds the ordered escalation stages from cheapest to strongest (`length >= 1`). */
	readonly stages: readonly FunnelStage[]
	/** Verifies candidate responses; when omitted, a successful generation resolves as `'accept'`. */
	readonly gate?: FunnelGateInterface
	/** Supplies the compiled transition table shared across stages lacking a local override. */
	readonly table?: FunnelTableInterface
	/** Supplies the returned content when a stage concludes `abstain` without canonical gate content. */
	readonly fallback: string
	/** Sums usage across all executed stages instead of returning the answering stage alone. Default: `false`. */
	readonly cumulative?: boolean
	/** Bounds whole-funnel execution duration in milliseconds across all visited stages. */
	readonly timeout?: number
	/** Registers initial stage and fault event listeners on the owned emitter. */
	readonly on?: EmitterHooks<FunnelEventMap>
	/** Receives uncaught errors thrown by event listeners registered on the owned emitter. */
	readonly error?: EmitterErrorHandler
}

/** Configures a `FunnelJudge` composite routing questions across ordered judge stages. */
export interface FunnelJudgeOptions {
	/** Holds the ordered judge escalation stages from fastest to strongest (`length >= 1`). */
	readonly stages: readonly FunnelJudgeStage[]
	/** Supplies the compiled transition table shared across stages lacking a local override. */
	readonly table?: FunnelTableInterface
	/** Bounds whole-funnel judgment duration in milliseconds across all visited stages. */
	readonly timeout?: number
	/** Registers initial stage and fault event listeners on the owned emitter. */
	readonly on?: EmitterHooks<FunnelEventMap>
	/** Receives uncaught errors thrown by event listeners registered on the owned emitter. */
	readonly error?: EmitterErrorHandler
}
