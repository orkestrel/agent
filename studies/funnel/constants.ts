import type { FunnelRowSet, LedgerThreshold } from '@orkestrel/agent'
import type { StudyAllowance, StudyDefinition, StudyRubric, StudyScenario } from '@orkestrel/study'
import { FUNNEL_ROWS } from '@orkestrel/agent'

/** Names the CPU funnel proof study in manifests and reports. */
export const FUNNEL_STUDY_NAME = 'funnel-cpu'

/** Lists environment variables accepted as fallbacks for CLI options. */
export const FUNNEL_STUDY_ENV = Object.freeze({
	infer: 'AGENT_INFER_DIR',
	tiny: 'AGENT_FUNNEL_TINY',
	small: 'AGENT_FUNNEL_SMALL',
	medium: 'AGENT_FUNNEL_MEDIUM',
	agent: 'AGENT_FUNNEL_AGENT',
	out: 'AGENT_FUNNEL_OUT',
} as const)

/** Bounds the default CPU study timeout in milliseconds. */
export const FUNNEL_STUDY_TIMEOUT_MS = 360000

/** Supplies prospective filing cutoffs used with readout judges and `createLedgerBand`. */
export const FUNNEL_STUDY_THRESHOLDS: LedgerThreshold = Object.freeze({
	category: 0.7,
	topic: 0.7,
	amends: 0.8,
	supersedes: 0.85,
	correction: 0.6,
})

/** Extends `FUNNEL_ROWS` so inner-stage `refuse` enters `refine` when the next stage defines `handoff`. */
export const FUNNEL_STUDY_REFINE_ROWS: FunnelRowSet = Object.freeze({
	before: FUNNEL_ROWS.before,
	after: Object.freeze([
		...FUNNEL_ROWS.after.slice(0, 5),
		Object.freeze({
			id: 'refine-refuse',
			outcome: 'refuse',
			last: false,
			follows: true,
			action: 'refine',
			cause: 'unsupported',
		}),
		...FUNNEL_ROWS.after.slice(5),
	]),
})

/** Defines the fixed closed schema pre-compiled and reused across requests in `funnel-schema-mask-reuse`. */
export const FUNNEL_STUDY_ORDER_SCHEMA = Object.freeze({
	type: 'object',
	properties: Object.freeze({
		orderId: Object.freeze({ type: 'string', minLength: 1, maxLength: 16 }),
		verified: Object.freeze({ type: 'boolean' }),
	}),
	required: Object.freeze(['orderId', 'verified']),
	additionalProperties: false,
})

/** Lists the thirteen ordered scenario identifiers executed by the N-stage CPU funnel study. */
export const FUNNEL_STUDY_SCENARIO_IDS: readonly string[] = Object.freeze([
	'funnel-accept-fast',
	'funnel-accept-rewrite',
	'funnel-refine-escalation',
	'funnel-window-stream',
	'funnel-budget-routing',
	'funnel-abstain-terminal',
	'funnel-conflict-terminal',
	'funnel-fault-terminal',
	'ledger-refuses-funnel-provider',
	'ledger-funnel-judge-filing',
	'ledger-hydrate-cache-reuse',
	'funnel-judge-window-and-fault',
	'funnel-schema-mask-reuse',
])

/** Declares the thirteen public CPU proof scenarios consumed by `@orkestrel/study` custody. */
export const FUNNEL_STUDY_SCENARIOS: readonly StudyScenario[] = Object.freeze(
	FUNNEL_STUDY_SCENARIO_IDS.map((id) =>
		Object.freeze({
			id,
			goals: Object.freeze([
				Object.freeze({
					id: 'proof',
					input: Object.freeze({ scenario: id }),
				}),
			]),
		}),
	),
)

/** Declares the `@orkestrel/study` mechanism definition for single-arm CPU verification. */
export const FUNNEL_STUDY_DEFINITION: StudyDefinition = Object.freeze({
	name: FUNNEL_STUDY_NAME,
	version: '1',
	question:
		'Do three-stage Funnel and FunnelJudge pipelines compose real CPU infer models across rewritten accept gates, escalation, refinement, window and budget skips, terminal abstention and conflict stops, Ledger provider separation, hydrated filing reuse, and pre-compiled SchemaMask reuse?',
	purpose: 'mechanism',
	driver: 'funnel',
	arms: Object.freeze(['cpu']),
	scenarios: FUNNEL_STUDY_SCENARIO_IDS,
	order: Object.freeze([Object.freeze(['cpu'])]),
	retries: 0,
	rubric: 'rubric.json',
})

/** Declares state criteria requiring each CPU scenario proof to pass inside sealed custody. */
export const FUNNEL_STUDY_RUBRIC: StudyRubric = Object.freeze({
	version: '1',
	criteria: Object.freeze(
		FUNNEL_STUDY_SCENARIO_IDS.map((scenario) =>
			Object.freeze({
				id: `${scenario}-state`,
				scenario,
				goal: 'proof',
				method: 'state' as const,
				critical: true,
				assertion: Object.freeze({ scenario, passed: true }),
			}),
		),
	),
})

/** Supplies conservative study allowances covering all thirteen CPU scenarios in one custody store. */
export const FUNNEL_STUDY_ALLOWANCE: StudyAllowance = Object.freeze({
	request: Object.freeze({ duration: 360000, calls: 1, tokens: 65536, bytes: 1048576 }),
	goal: Object.freeze({ duration: 360000, calls: 64, tokens: 131072, bytes: 2097152 }),
	trial: Object.freeze({ duration: 360000, calls: 128, tokens: 262144, bytes: 4194304 }),
	series: Object.freeze({ duration: 360000, calls: 1024, tokens: 2097152, bytes: 16777216 }),
})
