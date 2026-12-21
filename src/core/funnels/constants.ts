import type {
	FunnelAction,
	FunnelJudgeOptions,
	FunnelJudgeStage,
	FunnelOptions,
	FunnelOutcome,
	FunnelRowSet,
	FunnelStage,
	FunnelTableOptions,
} from './types.js'

/** Identifies `Funnel` and `FunnelJudge` composites on `ProviderInterface.name` and `JudgeInterface.name`. */
export const FUNNEL_NAME = 'funnel'

/** Lists every outcome a funnel transition rule can inspect, in domain order. */
export const FUNNEL_OUTCOMES = Object.freeze([
	'accept',
	'conflict',
	'refuse',
	'unconfirmed',
	'fault',
	'error',
] as const)

/** Lists the outcome universe proven by default on `FunnelJudge` tables (no document `conflict`). */
export const FUNNEL_JUDGE_OUTCOMES: readonly FunnelOutcome[] = Object.freeze([
	'accept',
	'refuse',
	'unconfirmed',
	'fault',
	'error',
])

/** Lists the valid verdict outcomes a `FunnelGateInterface` check returns. */
export const FUNNEL_VERDICT_OUTCOMES = Object.freeze([
	'accept',
	'conflict',
	'refuse',
	'unconfirmed',
	'fault',
] as const)

/** Lists the valid verdict outcomes a `FunnelBandHandler` function returns. */
export const FUNNEL_BAND_VERDICTS = Object.freeze(['accept', 'unconfirmed', 'refuse'] as const)

/** Lists every escalation or abstention cause concluded by a funnel decision rule. */
export const FUNNEL_CAUSES = Object.freeze([
	'conflict',
	'unsupported',
	'unconfirmed',
	'long',
	'unavailable',
	'fault',
	'error',
] as const)

/** Lists every conclusion action permitted in the funnel `before` phase. */
export const FUNNEL_BEFORE_ACTIONS = Object.freeze(['execute', 'skip', 'abstain'] as const)

/** Lists every conclusion action permitted in the funnel `after` phase. */
export const FUNNEL_AFTER_ACTIONS = Object.freeze([
	'answer',
	'refine',
	'defer',
	'abstain',
	'fail',
] as const)

/** Lists every conclusion action across both funnel phases. */
export const FUNNEL_ACTIONS = Object.freeze([
	...FUNNEL_BEFORE_ACTIONS,
	...FUNNEL_AFTER_ACTIONS,
] as const)

/** Lists every machine-readable error code emitted on `FunnelError` instances. */
export const FUNNEL_ERROR_CODES = Object.freeze([
	'STAGES',
	'TABLE',
	'EXHAUSTED',
	'TOOLS',
	'FAULT',
] as const)

/** Lists the fault source labels emitted on `FunnelFaultEvent`. */
export const FUNNEL_FAULT_SOURCES = Object.freeze([
	'stage',
	'gate',
	'handoff',
	'band',
	'budget',
	'measure',
] as const)

/** Lists the default `after` outcomes constrained to immediate terminal stop (`T2`). */
export const FUNNEL_TERMINAL_OUTCOMES: readonly FunnelOutcome[] = Object.freeze([
	'conflict',
	'fault',
])

/** Lists the default `after` outcomes constrained to immediate terminal stop on `FunnelJudge`. */
export const FUNNEL_JUDGE_TERMINAL_OUTCOMES: readonly FunnelOutcome[] = Object.freeze(['fault'])

/** Lists the subject fields admitted inside compiled `before`-phase premises. */
export const FUNNEL_BEFORE_FIELDS = Object.freeze(['last', 'fits', 'spare'] as const)

/** Lists the subject fields admitted inside compiled `after`-phase premises. */
export const FUNNEL_AFTER_FIELDS = Object.freeze(['last', 'follows', 'outcome'] as const)

/** Lists the conclusion actions that require `cause` (`T3`). */
export const FUNNEL_CAUSE_ACTIONS: readonly FunnelAction[] = Object.freeze([
	'skip',
	'defer',
	'refine',
	'abstain',
])

/** Lists the members `FunnelTableOptions` declares, frozen. */
export const FUNNEL_TABLE_KEYS = Object.freeze([
	'before',
	'after',
	'outcomes',
	'terminal',
] as const) satisfies ReadonlyArray<keyof FunnelTableOptions>

/** Lists the members `FunnelStage` declares, frozen. */
export const FUNNEL_STAGE_KEYS = Object.freeze([
	'provider',
	'adapter',
	'window',
	'measure',
	'handoff',
	'budget',
	'table',
] as const) satisfies ReadonlyArray<keyof FunnelStage>

/** Lists the members `FunnelOptions` declares, frozen. */
export const FUNNEL_OPTION_KEYS = Object.freeze([
	'stages',
	'gate',
	'table',
	'fallback',
	'cumulative',
	'timeout',
	'on',
	'error',
] as const) satisfies ReadonlyArray<keyof FunnelOptions>

/** Lists the members `FunnelJudgeStage` declares, frozen. */
export const FUNNEL_JUDGE_STAGE_KEYS = Object.freeze([
	'judge',
	'window',
	'measure',
	'band',
	'budget',
	'table',
] as const) satisfies ReadonlyArray<keyof FunnelJudgeStage>

/** Lists the members `FunnelJudgeOptions` declares, frozen. */
export const FUNNEL_JUDGE_OPTION_KEYS = Object.freeze([
	'stages',
	'table',
	'timeout',
	'on',
	'error',
] as const) satisfies ReadonlyArray<keyof FunnelJudgeOptions>

/**
 * Provides the default ordered transition rows compiled for `Funnel` provider composites.
 *
 * @remarks
 * Default rules intentionally route recoverable inner-stage failures (`refuse`, `unconfirmed`, and
 * `error`) through `defer`, forwarding the original caller messages verbatim to stage `i + 1`
 * without upstream draft or refusal priming. Single-hop `refine` handoffs stay opt-in through a
 * custom `FunnelTable` and stage `handoff` handler.
 */
export const FUNNEL_ROWS: FunnelRowSet = Object.freeze({
	before: Object.freeze([
		Object.freeze({ id: 'skip-long', fits: false, last: false, action: 'skip', cause: 'long' }),
		Object.freeze({
			id: 'abstain-long',
			fits: false,
			last: true,
			action: 'abstain',
			cause: 'long',
		}),
		Object.freeze({
			id: 'skip-unavailable',
			fits: true,
			spare: false,
			last: false,
			action: 'skip',
			cause: 'unavailable',
		}),
		Object.freeze({
			id: 'abstain-unavailable',
			fits: true,
			spare: false,
			last: true,
			action: 'abstain',
			cause: 'unavailable',
		}),
		Object.freeze({ id: 'execute', fits: true, spare: true, action: 'execute' }),
	]),
	after: Object.freeze([
		Object.freeze({ id: 'accept', outcome: 'accept', action: 'answer' }),
		Object.freeze({ id: 'conflict', outcome: 'conflict', action: 'abstain', cause: 'conflict' }),
		Object.freeze({ id: 'fault', outcome: 'fault', action: 'abstain', cause: 'fault' }),
		Object.freeze({ id: 'fail-last', outcome: 'error', last: true, action: 'fail' }),
		Object.freeze({
			id: 'defer-error',
			outcome: 'error',
			last: false,
			action: 'defer',
			cause: 'error',
		}),
		Object.freeze({
			id: 'defer-refuse',
			outcome: 'refuse',
			last: false,
			action: 'defer',
			cause: 'unsupported',
		}),
		Object.freeze({
			id: 'abstain-refuse',
			outcome: 'refuse',
			last: true,
			action: 'abstain',
			cause: 'unsupported',
		}),
		Object.freeze({
			id: 'defer-unconfirmed',
			outcome: 'unconfirmed',
			last: false,
			action: 'defer',
			cause: 'unconfirmed',
		}),
		Object.freeze({
			id: 'abstain-unconfirmed',
			outcome: 'unconfirmed',
			last: true,
			action: 'abstain',
			cause: 'unconfirmed',
		}),
	]),
})

/** Provides the default ordered transition rows compiled for `FunnelJudge` composites. */
export const FUNNEL_JUDGE_ROWS: FunnelRowSet = Object.freeze({
	before: FUNNEL_ROWS.before,
	after: Object.freeze([
		Object.freeze({ id: 'accept', outcome: 'accept', action: 'answer' }),
		Object.freeze({ id: 'fault', outcome: 'fault', action: 'fail' }),
		Object.freeze({ id: 'fail-last', outcome: 'error', last: true, action: 'fail' }),
		Object.freeze({
			id: 'defer-error',
			outcome: 'error',
			last: false,
			action: 'defer',
			cause: 'error',
		}),
		Object.freeze({
			id: 'defer-refuse',
			outcome: 'refuse',
			last: false,
			action: 'defer',
			cause: 'unsupported',
		}),
		Object.freeze({ id: 'fail-refuse', outcome: 'refuse', last: true, action: 'fail' }),
		Object.freeze({
			id: 'defer-unconfirmed',
			outcome: 'unconfirmed',
			last: false,
			action: 'defer',
			cause: 'unconfirmed',
		}),
		Object.freeze({
			id: 'answer-unconfirmed',
			outcome: 'unconfirmed',
			last: true,
			action: 'answer',
		}),
	]),
})
