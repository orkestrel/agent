import type {
	FunnelFaultEvent,
	FunnelStageEvent,
	JudgeEntry,
	JudgeInterface,
	JudgeQuestion,
	JudgeRequest,
	JudgeResult,
	LedgerInterface,
	LedgerLookup,
	LedgerSnapshot,
	Message,
	ProviderDelta,
	ProviderInterface,
	ProviderResult,
} from '@orkestrel/agent'
import type {
	StudyControlInterface,
	StudyJudgment,
	StudyManifest,
	StudyObservation,
	StudyScopeInterface,
} from '@orkestrel/study'
import type { StudyGradeTarget, StudyGradeVerdict, StudyReference } from '@orkestrel/study/server'
import type {
	FunnelStudyBackbone,
	FunnelStudyInferRuntime,
	FunnelStudyOptions,
	FunnelStudyReport,
	FunnelStudyScenarioOutcome,
	FunnelStudyStageTrace,
} from './types.ts'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTokenBudget } from '@orkestrel/budget'
import { canonicalStringify, isRecord, parseJSONAs } from '@orkestrel/contract'
import {
	compileFunnel,
	createFunnel,
	createFunnelJudge,
	createFunnelTable,
	createLedger,
	createLedgerBand,
	isFunnelError,
	isJudgeAnswer,
	LEDGER_QUESTIONS,
} from '@orkestrel/agent'
import { StudyControl, StudyMeter, StudyScope, buildStudySchedule } from '@orkestrel/study'
import {
	StudyResultStore,
	collectStudyEvidence,
	gradeStudyEvidence,
	hashStudyBytes,
	readStudyResult,
} from '@orkestrel/study/server'
import { createTool, toolToDefinition } from '@orkestrel/tool'
import {
	FUNNEL_STUDY_ALLOWANCE,
	FUNNEL_STUDY_DEFINITION,
	FUNNEL_STUDY_ENV,
	FUNNEL_STUDY_NAME,
	FUNNEL_STUDY_ORDER_SCHEMA,
	FUNNEL_STUDY_REFINE_ROWS,
	FUNNEL_STUDY_RUBRIC,
	FUNNEL_STUDY_SCENARIOS,
	FUNNEL_STUDY_THRESHOLDS,
	FUNNEL_STUDY_TIMEOUT_MS,
} from './constants.ts'
import {
	isFunnelStudyBackbone,
	isFunnelStudyInferCore,
	isFunnelStudyInferServer,
	isFunnelStudyOptions,
	isFunnelStudyOrderRecord,
	isFunnelStudyScenarioAssertion,
} from './validators.ts'

/** Parses CLI flags and environment variables into validated study options without hardcoded host paths. */
export function resolveFunnelStudyOptions(
	argv: readonly string[],
	env: Readonly<Record<string, string | undefined>>,
): FunnelStudyOptions {
	const flags: Readonly<Record<string, string>> = Object.fromEntries(
		argv.flatMap((token, index) => {
			const next = argv[index + 1]
			return token.startsWith('--') && next !== undefined && !next.startsWith('--')
				? [[token.slice(2), next] as const]
				: []
		}),
	)
	const inferRaw = flags.infer ?? env[FUNNEL_STUDY_ENV.infer]
	const tinyRaw = flags.tiny ?? env[FUNNEL_STUDY_ENV.tiny]
	const smallRaw = flags.small ?? env[FUNNEL_STUDY_ENV.small]
	const mediumRaw = flags.medium ?? env[FUNNEL_STUDY_ENV.medium]
	const agentRaw = flags.agent ?? env[FUNNEL_STUDY_ENV.agent]
	const outRaw = flags.out ?? env[FUNNEL_STUDY_ENV.out]
	const timeoutRaw = flags.timeout
	const timeout =
		timeoutRaw === undefined ? FUNNEL_STUDY_TIMEOUT_MS : Number.parseInt(timeoutRaw, 10)
	if (
		inferRaw === undefined ||
		tinyRaw === undefined ||
		smallRaw === undefined ||
		mediumRaw === undefined ||
		agentRaw === undefined ||
		outRaw === undefined
	) {
		throw new Error(
			'Missing required study paths; provide --infer, --tiny, --small, --medium, --agent, and --out (or AGENT_INFER_DIR / AGENT_FUNNEL_* environment variables)',
		)
	}
	const resolved: FunnelStudyOptions = {
		infer: resolve(inferRaw),
		models: {
			tiny: resolve(tinyRaw),
			small: resolve(smallRaw),
			medium: resolve(mediumRaw),
			agent: resolve(agentRaw),
		},
		out: resolve(outRaw),
		timeout,
	}
	if (!isFunnelStudyOptions(resolved)) {
		throw new Error('Funnel study options contain an empty path or non-positive timeout')
	}
	return resolved
}

/** Loads `@orkestrel/infer` core and server namespaces dynamically from `inferDir/dist` without adding a dependency. */
export async function loadFunnelStudyInfer(inferDir: string): Promise<FunnelStudyInferRuntime> {
	const coreEntry = join(inferDir, 'dist', 'src', 'core', 'index.js')
	const serverEntry = join(inferDir, 'dist', 'src', 'server', 'index.js')
	if (!existsSync(coreEntry) || !existsSync(serverEntry)) {
		throw new Error(`Missing built @orkestrel/infer entries at ${coreEntry} and ${serverEntry}`)
	}
	const coreModule: unknown = await import(pathToFileURL(coreEntry).href)
	const serverModule: unknown = await import(pathToFileURL(serverEntry).href)
	if (!isFunnelStudyInferCore(coreModule) || !isFunnelStudyInferServer(serverModule)) {
		throw new Error(`Loaded modules at ${inferDir} do not satisfy FunnelStudyInferRuntime`)
	}
	return { core: coreModule, server: serverModule }
}

/** Grades one CPU funnel scenario criterion against its retained sealed custody evidence row. */
export function gradeFunnelStudyCriterion(target: StudyGradeTarget): StudyGradeVerdict {
	const assertion = target.criterion.assertion
	const observation = target.attempt?.observations.find((row) => row.goal === target.criterion.goal)
	const rowIndex = target.evidence.findIndex(
		(entry) =>
			entry.event === 'scenario' &&
			entry.goal === target.criterion.goal &&
			isRecord(entry.value) &&
			entry.value.scenario === target.trial.scenario,
	)
	const evidenceRow = rowIndex >= 0 ? target.evidence[rowIndex] : undefined
	if (
		!isFunnelStudyScenarioAssertion(assertion) ||
		observation === undefined ||
		evidenceRow === undefined ||
		!isRecord(evidenceRow.value)
	) {
		return {
			verdict: 'unknown',
			method: 'state',
			reason: 'Missing retained scenario proof evidence row',
			references: [],
		}
	}
	const passed =
		observation.failure === undefined &&
		observation.product?.partial === false &&
		evidenceRow.value.passed === assertion.passed
	const references: readonly StudyReference[] = [
		{ file: 'attempt' },
		{ file: 'evidence', row: rowIndex },
	]
	return {
		verdict: passed ? 'achieved' : 'unsuccessful',
		method: 'state',
		reason: passed
			? 'Retained live CPU proof satisfied all scenario assertions'
			: 'Retained live CPU proof failed scenario assertions',
		references,
	}
}

function stringifyCanonical(value: unknown): string {
	return canonicalStringify(value) ?? ''
}

function buildFunnelStudyManifest(options: FunnelStudyOptions): StudyManifest {
	const definitionDigest = hashStudyBytes(stringifyCanonical(FUNNEL_STUDY_DEFINITION))
	const rubricDigest = hashStudyBytes(stringifyCanonical(FUNNEL_STUDY_RUBRIC))
	const scenariosDigest = hashStudyBytes(stringifyCanonical(FUNNEL_STUDY_SCENARIOS))
	const profileDigest = hashStudyBytes(
		stringifyCanonical({ out: options.out, timeout: options.timeout }),
	)
	const runtimeDigest = hashStudyBytes(process.version)
	return {
		id: hashStudyBytes(
			stringifyCanonical([definitionDigest, rubricDigest, scenariosDigest, profileDigest]),
		),
		created: new Date().toISOString(),
		identity: {
			runtime: runtimeDigest,
			content: hashStudyBytes(FUNNEL_STUDY_NAME),
			agent: definitionDigest,
			subject: definitionDigest,
			provider: hashStudyBytes(options.infer),
			instrument: definitionDigest,
			fixtures: scenariosDigest,
			profile: profileDigest,
		},
		qualification: undefined,
		host: {},
		definition: FUNNEL_STUDY_DEFINITION,
		scenarios: FUNNEL_STUDY_SCENARIOS,
		schedule: buildStudySchedule(FUNNEL_STUDY_DEFINITION, FUNNEL_STUDY_SCENARIOS),
		bounds: FUNNEL_STUDY_ALLOWANCE,
	}
}

function mapStageEvent(event: FunnelStageEvent): FunnelStudyStageTrace {
	return {
		index: event.index,
		model: event.model,
		action: event.action,
		...(event.outcome === undefined ? {} : { outcome: event.outcome }),
		...(event.cause === undefined ? {} : { cause: event.cause }),
		duration: Math.round(event.duration),
	}
}

function countMessageTokens(backbone: FunnelStudyBackbone, messages: readonly Message[]): number {
	return backbone.tokenizer.encode(messages.map((message) => message.content).join('\n')).length
}

function countJudgeTokens(
	backbone: FunnelStudyBackbone,
	state: JudgeEntry,
	question: JudgeQuestion,
): number {
	const stateText = typeof state === 'string' ? state : stringifyCanonical(state)
	const instructions =
		question.instructions === undefined
			? ''
			: typeof question.instructions === 'string'
				? question.instructions
				: stringifyCanonical(question.instructions)
	return backbone.tokenizer.encode(
		instructions.length === 0 ? `${stateText}\nAnswer:` : `${stateText}\n${instructions}\nAnswer:`,
	).length
}

function createProviderObserver(inner: ProviderInterface): Readonly<{
	readonly provider: ProviderInterface
	readonly calls: () => number
	readonly messageCounts: () => readonly number[]
}> {
	const calls: string[] = []
	const messageCounts: number[] = []
	return {
		provider: {
			id: inner.id,
			name: inner.name,
			model: inner.model,
			generate: (messages, signal, tools, options) => {
				calls.push('generate')
				messageCounts.push(messages.length)
				return inner.generate(messages, signal, tools, options)
			},
			stream: (messages, signal, tools, options) => {
				calls.push('stream')
				messageCounts.push(messages.length)
				return inner.stream(messages, signal, tools, options)
			},
		},
		calls: () => calls.length,
		messageCounts: () => [...messageCounts],
	}
}

function createJudgeObserver(inner: JudgeInterface): Readonly<{
	readonly judge: JudgeInterface
	readonly calls: () => number
}> {
	const calls: string[] = []
	return {
		judge: {
			id: inner.id,
			name: inner.name,
			model: inner.model,
			ask: (request: JudgeRequest, signal: AbortSignal): Promise<JudgeResult> => {
				calls.push('ask')
				return inner.ask(request, signal)
			},
		},
		calls: () => calls.length,
	}
}

function createOrderLookupTool() {
	return createTool({
		name: 'lookup',
		description: 'Look up an order record by identifier.',
		parameters: {
			type: 'object',
			properties: { id: { type: 'string' } },
			required: ['id'],
			additionalProperties: false,
		},
		execute: (input) => {
			const id = isRecord(input) && typeof input.id === 'string' ? input.id : 'unknown'
			return `Order ${id}: Dana Reyes, refund $12.50, Tacoma depot.`
		},
	})
}

function createOrderLookup(): LedgerLookup {
	return {
		tool: createOrderLookupTool(),
		read: (args, text) => {
			if (text.startsWith('No record')) return undefined
			const id = typeof args.id === 'string' ? args.id.trim().toUpperCase() : ''
			return id.length > 0 ? { ids: [id], owners: [{ id, names: [] }] } : undefined
		},
	}
}

async function collectStreamOutput(
	stream: AsyncGenerator<ProviderDelta, ProviderResult>,
): Promise<Readonly<{ readonly deltas: readonly string[]; readonly settled: ProviderResult }>> {
	const deltas: string[] = []
	for (;;) {
		const step = await stream.next()
		if (step.done) return { deltas, settled: step.value }
		if (step.value.channel === 'content') deltas.push(step.value.text)
	}
}

async function runScenarioAcceptFast(
	mediumProvider: ProviderInterface,
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const funnel = createFunnel({
		stages: [
			{ provider: mediumProvider },
			{ provider: smallObserver.provider },
			{ provider: agentObserver.provider },
		],
		gate: {
			check: async ({ result }) =>
				result.content.includes('ORD-9921') && result.truncated !== true
					? { verdict: 'accept' }
					: { verdict: 'refuse', findings: ['missing exact order ID ORD-9921 or truncated'] },
		},
		fallback: 'UNAVAILABLE',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})
	const result = await funnel.generate(
		[{ id: 'u-accept', role: 'user', content: 'Reply with only the order ID ORD-9921.' }],
		signal,
	)
	const first = stageEvents[0]
	const passed =
		stageEvents.length === 1 &&
		first?.index === 0 &&
		first.action === 'answer' &&
		first.outcome === 'accept' &&
		smallObserver.calls() === 0 &&
		agentObserver.calls() === 0 &&
		funnel.model.split('>').length === 3 &&
		result.content.includes('ORD-9921') &&
		result.truncated !== true
	return {
		id: 'funnel-accept-fast',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			content: result.content,
			truncated: result.truncated === true,
			stage1Calls: smallObserver.calls(),
			stage2Calls: agentObserver.calls(),
			stages: stageEvents,
		},
	}
}

async function runScenarioAcceptRewrite(
	mediumProvider: ProviderInterface,
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const rawContents: string[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const canonicalAccepted = 'Verified canonical settlement: ORD-9921 ($12.50).'
	const funnel = createFunnel({
		stages: [
			{ provider: mediumProvider },
			{ provider: smallObserver.provider },
			{ provider: agentObserver.provider },
		],
		gate: {
			check: async ({ result }) => {
				rawContents.push(result.content)
				return result.content.includes('ORD-9921') && result.truncated !== true
					? { verdict: 'accept', content: canonicalAccepted }
					: { verdict: 'refuse', findings: ['missing exact order ID ORD-9921 or truncated'] }
			},
		},
		fallback: 'UNAVAILABLE',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})
	const prompt: readonly Message[] = [
		{ id: 'u-accept-rewrite', role: 'user', content: 'Reply with only the order ID ORD-9921.' },
	]
	const generated = await funnel.generate(prompt, signal)
	const streamed = await collectStreamOutput(funnel.stream(prompt, signal))
	const first = stageEvents[0]
	const second = stageEvents[1]
	const passed =
		stageEvents.length === 2 &&
		first?.index === 0 &&
		first.action === 'answer' &&
		first.outcome === 'accept' &&
		second?.index === 0 &&
		second.action === 'answer' &&
		second.outcome === 'accept' &&
		rawContents.length === 2 &&
		rawContents[0] !== canonicalAccepted &&
		rawContents[1] !== canonicalAccepted &&
		smallObserver.calls() === 0 &&
		agentObserver.calls() === 0 &&
		funnel.model.split('>').length === 3 &&
		generated.content === canonicalAccepted &&
		generated.truncated !== true &&
		streamed.settled.content === canonicalAccepted &&
		streamed.deltas.join('') === canonicalAccepted
	return {
		id: 'funnel-accept-rewrite',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			rawStage0Content: rawContents[0] ?? '',
			rewrittenContent: generated.content,
			streamDeltaCount: streamed.deltas.length,
			stage1Calls: smallObserver.calls(),
			stage2Calls: agentObserver.calls(),
			stages: stageEvents,
		},
	}
}

async function runScenarioRefineEscalation(
	smallProvider: ProviderInterface,
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const stage1Handoffs: string[] = []
	const stage2Handoffs: string[] = []
	const mediumObserver = createProviderObserver(mediumProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const refineTable = createFunnelTable(compileFunnel(FUNNEL_STUDY_REFINE_ROWS))
	const funnel = createFunnel({
		table: refineTable,
		stages: [
			{ provider: smallProvider },
			{
				provider: mediumObserver.provider,
				handoff: (messages, draft) => {
					stage1Handoffs.push(`${draft.model}:${draft.cause}:${draft.findings.join('|')}`)
					return [
						...messages,
						{
							id: 'handoff-verification-s1',
							role: 'user',
							content: `Previous draft (${draft.findings.join('; ')}) requires verification. Answer with only ORD-9921.`,
						},
					]
				},
			},
			{
				provider: agentObserver.provider,
				handoff: (messages, draft) => {
					stage2Handoffs.push(`${draft.model}:${draft.cause}`)
					return [
						...messages,
						{
							id: 'handoff-verification-s2',
							role: 'user',
							content: `Verify ORD-9921 after ${draft.findings.join('; ')}.`,
						},
					]
				},
			},
		],
		gate: {
			check: async ({ stage, result }) => {
				if (stage === 0) return { verdict: 'refuse', findings: ['unverified stage 0 draft'] }
				if (stage === 1) return { verdict: 'unconfirmed' }
				return result.content.includes('ORD-9921') && result.truncated !== true
					? { verdict: 'accept' }
					: { verdict: 'refuse', findings: ['missing exact order ID ORD-9921 or truncated'] }
			},
		},
		fallback: 'UNAVAILABLE',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})
	const result = await funnel.generate(
		[{ id: 'u-refine', role: 'user', content: 'Reply with only the order ID ORD-9921.' }],
		signal,
	)
	const s0 = stageEvents[0]
	const s1 = stageEvents[1]
	const s2 = stageEvents[2]
	const passed =
		stageEvents.length === 3 &&
		s0?.index === 0 &&
		s0.outcome === 'refuse' &&
		s0.action === 'refine' &&
		s0.cause === 'unsupported' &&
		s1?.index === 1 &&
		s1.outcome === 'unconfirmed' &&
		s1.action === 'defer' &&
		s1.cause === 'unconfirmed' &&
		s2?.index === 2 &&
		s2.outcome === 'accept' &&
		s2.action === 'answer' &&
		stage1Handoffs.length === 1 &&
		stage2Handoffs.length === 0 &&
		mediumObserver.messageCounts()[0] === 2 &&
		agentObserver.messageCounts()[0] === 1 &&
		funnel.model.split('>').length === 3 &&
		result.content.includes('ORD-9921') &&
		result.truncated !== true
	return {
		id: 'funnel-refine-escalation',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			tableDigest: refineTable.digest,
			stage1Handoffs,
			stage2Handoffs,
			stage1Messages: mediumObserver.messageCounts(),
			stage2Messages: agentObserver.messageCounts(),
			content: result.content,
			stages: stageEvents,
		},
	}
}

async function runScenarioWindowStream(
	smallBackbone: FunnelStudyBackbone,
	smallProvider: ProviderInterface,
	mediumBackbone: FunnelStudyBackbone,
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const mediumObserver = createProviderObserver(mediumProvider)
	const funnel = createFunnel({
		stages: [
			{
				provider: smallObserver.provider,
				window: 10,
				measure: (messages) => countMessageTokens(smallBackbone, messages),
			},
			{
				provider: mediumObserver.provider,
				window: 10,
				measure: (messages) => countMessageTokens(mediumBackbone, messages),
			},
			{ provider: agentProvider },
		],
		fallback: 'UNAVAILABLE',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})
	const stream = funnel.stream(
		[
			{
				id: 'u-stream',
				role: 'user',
				content:
					'Summarize in one short sentence: Order ORD-9921 for Dana Reyes ships Friday from Tacoma depot.',
			},
		],
		signal,
	)
	const { deltas, settled } = await collectStreamOutput(stream)
	const s0 = stageEvents[0]
	const s1 = stageEvents[1]
	const s2 = stageEvents[2]
	const passed =
		stageEvents.length === 3 &&
		smallObserver.calls() === 0 &&
		mediumObserver.calls() === 0 &&
		s0?.index === 0 &&
		s0.action === 'skip' &&
		s0.cause === 'long' &&
		s1?.index === 1 &&
		s1.action === 'skip' &&
		s1.cause === 'long' &&
		s2?.index === 2 &&
		s2.action === 'answer' &&
		s2.outcome === 'accept' &&
		deltas.length > 1 &&
		deltas.join('') === settled.content &&
		settled.content.trim().length > 0 &&
		funnel.model.split('>').length === 3
	return {
		id: 'funnel-window-stream',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			smallCalls: smallObserver.calls(),
			mediumCalls: mediumObserver.calls(),
			deltaCount: deltas.length,
			content: settled.content,
			stages: stageEvents,
		},
	}
}

async function runScenarioBudgetRoute(
	smallProvider: ProviderInterface,
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const mediumObserver = createProviderObserver(mediumProvider)
	const exhaustedStage0Budget = createTokenBudget({ id: 'stage-0-exhausted', max: 1 })
	exhaustedStage0Budget.consume({ prompt: 1, completion: 1, total: 2 })
	const mediumStage1Budget = createTokenBudget({ id: 'stage-1-active', max: 512 })
	const funnel = createFunnel({
		stages: [
			{ provider: smallObserver.provider, budget: exhaustedStage0Budget },
			{ provider: mediumObserver.provider, budget: mediumStage1Budget },
			{ provider: agentProvider },
		],
		gate: {
			check: async ({ stage, result }) => {
				if (stage === 1) return { verdict: 'unconfirmed' }
				return result.content.includes('ORD-9921') && result.truncated !== true
					? { verdict: 'accept' }
					: { verdict: 'refuse', findings: ['missing exact order ID ORD-9921 or truncated'] }
			},
		},
		fallback: 'UNAVAILABLE',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})
	const result = await funnel.generate(
		[{ id: 'u-budget', role: 'user', content: 'Reply with only the order ID ORD-9921.' }],
		signal,
	)
	const s0 = stageEvents[0]
	const s1 = stageEvents[1]
	const s2 = stageEvents[2]
	const passed =
		stageEvents.length === 3 &&
		smallObserver.calls() === 0 &&
		mediumObserver.calls() === 1 &&
		mediumStage1Budget.consumed > 0 &&
		s0?.index === 0 &&
		s0.action === 'skip' &&
		s0.cause === 'unavailable' &&
		s1?.index === 1 &&
		s1.outcome === 'unconfirmed' &&
		s1.action === 'defer' &&
		s2?.index === 2 &&
		s2.outcome === 'accept' &&
		s2.action === 'answer' &&
		result.content.includes('ORD-9921') &&
		result.truncated !== true &&
		funnel.model.split('>').length === 3
	return {
		id: 'funnel-budget-routing',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			smallCalls: smallObserver.calls(),
			mediumCalls: mediumObserver.calls(),
			stage1BudgetConsumed: mediumStage1Budget.consumed,
			content: result.content,
			stages: stageEvents,
		},
	}
}

async function runScenarioAbstainTerminal(
	smallProvider: ProviderInterface,
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const gateEvents: FunnelStudyStageTrace[] = []
	const unconfirmedFunnel = createFunnel({
		stages: [
			{ provider: smallProvider },
			{ provider: mediumProvider },
			{ provider: agentProvider },
		],
		gate: { check: async () => ({ verdict: 'unconfirmed' }) },
		fallback: 'UNAVAILABLE_UNCONFIRMED',
		on: { stage: (event) => gateEvents.push(mapStageEvent(event)) },
	})
	const unconfirmedResult = await unconfirmedFunnel.generate(
		[{ id: 'u-abstain-gate', role: 'user', content: 'State order ORD-9921.' }],
		signal,
	)

	const budgetEvents: FunnelStudyStageTrace[] = []
	const exhausted0 = createTokenBudget({ max: 1 })
	const exhausted1 = createTokenBudget({ max: 1 })
	const exhausted2 = createTokenBudget({ max: 1 })
	exhausted0.consume({ prompt: 1, completion: 1, total: 2 })
	exhausted1.consume({ prompt: 1, completion: 1, total: 2 })
	exhausted2.consume({ prompt: 1, completion: 1, total: 2 })
	const obs0 = createProviderObserver(smallProvider)
	const obs1 = createProviderObserver(mediumProvider)
	const obs2 = createProviderObserver(agentProvider)
	const budgetFunnel = createFunnel({
		stages: [
			{ provider: obs0.provider, budget: exhausted0 },
			{ provider: obs1.provider, budget: exhausted1 },
			{ provider: obs2.provider, budget: exhausted2 },
		],
		fallback: 'UNAVAILABLE_BUDGET',
		on: { stage: (event) => budgetEvents.push(mapStageEvent(event)) },
	})
	const budgetResult = await budgetFunnel.generate(
		[{ id: 'u-abstain-budget', role: 'user', content: 'State order ORD-9921.' }],
		signal,
	)

	const passed =
		gateEvents.length === 3 &&
		gateEvents[0]?.action === 'defer' &&
		gateEvents[1]?.action === 'defer' &&
		gateEvents[2]?.action === 'abstain' &&
		gateEvents[2].cause === 'unconfirmed' &&
		unconfirmedResult.content === 'UNAVAILABLE_UNCONFIRMED' &&
		budgetEvents.length === 3 &&
		budgetEvents[0]?.action === 'skip' &&
		budgetEvents[1]?.action === 'skip' &&
		budgetEvents[2]?.action === 'abstain' &&
		budgetEvents[2].cause === 'unavailable' &&
		obs0.calls() === 0 &&
		obs1.calls() === 0 &&
		obs2.calls() === 0 &&
		unconfirmedFunnel.model.split('>').length === 3 &&
		budgetFunnel.model.split('>').length === 3 &&
		budgetResult.content === 'UNAVAILABLE_BUDGET'
	return {
		id: 'funnel-abstain-terminal',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: unconfirmedFunnel.model,
			unconfirmedContent: unconfirmedResult.content,
			budgetContent: budgetResult.content,
			gateEvents,
			budgetEvents,
		},
	}
}

async function runScenarioConflictTerminal(
	mediumProvider: ProviderInterface,
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const canonicalConflict = 'Verified ledger conflict: order ORD-9921 refund is $12.50.'
	const funnel = createFunnel({
		stages: [
			{ provider: mediumProvider },
			{ provider: smallObserver.provider },
			{ provider: agentObserver.provider },
		],
		gate: {
			check: async ({ result }) =>
				result.content.includes('VERIFIED_CONFLICT_MARKER')
					? { verdict: 'accept' }
					: { verdict: 'conflict', content: canonicalConflict },
		},
		fallback: 'FALLBACK_TEXT',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})
	const messages: readonly Message[] = [
		{ id: 'u-conflict', role: 'user', content: 'State the refund amount for order ORD-9921.' },
	]
	const result = await funnel.generate(messages, signal)
	const s0 = stageEvents[0]
	const passed =
		stageEvents.length === 1 &&
		s0?.index === 0 &&
		s0.outcome === 'conflict' &&
		s0.action === 'abstain' &&
		s0.cause === 'conflict' &&
		smallObserver.calls() === 0 &&
		agentObserver.calls() === 0 &&
		result.content === canonicalConflict &&
		funnel.model.split('>').length === 3
	return {
		id: 'funnel-conflict-terminal',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			content: result.content,
			stage1Calls: smallObserver.calls(),
			stage2Calls: agentObserver.calls(),
			stages: stageEvents,
		},
	}
}

async function runScenarioFaultTerminal(
	smallProvider: ProviderInterface,
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const faultEvents: FunnelFaultEvent[] = []
	const mediumObserver = createProviderObserver(mediumProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const funnel = createFunnel({
		stages: [
			{ provider: smallProvider },
			{ provider: mediumObserver.provider },
			{ provider: agentObserver.provider },
		],
		gate: {
			check: async () => {
				throw new Error('authoritative verification store offline')
			},
		},
		fallback: 'FALLBACK_FAULT',
		on: {
			stage: (event) => stageEvents.push(mapStageEvent(event)),
			fault: (event) => faultEvents.push(event),
		},
	})
	const result = await funnel.generate(
		[{ id: 'u-fault', role: 'user', content: 'State the order reference ORD-9921.' }],
		signal,
	)
	const s0 = stageEvents[0]
	const f0 = faultEvents[0]
	const passed =
		stageEvents.length === 1 &&
		s0?.index === 0 &&
		s0.outcome === 'fault' &&
		s0.action === 'abstain' &&
		s0.cause === 'fault' &&
		faultEvents.length === 1 &&
		f0?.index === 0 &&
		f0.source === 'gate' &&
		mediumObserver.calls() === 0 &&
		agentObserver.calls() === 0 &&
		result.content === 'FALLBACK_FAULT' &&
		funnel.model.split('>').length === 3
	return {
		id: 'funnel-fault-terminal',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			content: result.content,
			stage1Calls: mediumObserver.calls(),
			stage2Calls: agentObserver.calls(),
			faultSources: faultEvents.map((event) => ({ index: event.index, source: event.source })),
			stages: stageEvents,
		},
	}
}

function buildScenarioLedgerFunnelJudge(
	tinyBackbone: FunnelStudyBackbone,
	smallBackbone: FunnelStudyBackbone,
	tinyJudge: JudgeInterface,
	smallJudge: JudgeInterface,
	mediumJudge: JudgeInterface,
	events: FunnelStudyStageTrace[],
): JudgeInterface {
	return createFunnelJudge({
		stages: [
			{
				judge: tinyJudge,
				window: 256,
				measure: (state, question) => countJudgeTokens(tinyBackbone, state, question),
				band: createLedgerBand({ thresholds: FUNNEL_STUDY_THRESHOLDS, margin: 0.35 }),
			},
			{
				judge: smallJudge,
				window: 256,
				measure: (state, question) => countJudgeTokens(smallBackbone, state, question),
				band: createLedgerBand({ thresholds: FUNNEL_STUDY_THRESHOLDS, margin: 0.25 }),
			},
			{ judge: mediumJudge },
		],
		on: { stage: (event) => events.push(mapStageEvent(event)) },
	})
}

async function probeBlockedLedgerTools(
	ledger: LedgerInterface,
	signal: AbortSignal,
): Promise<
	Readonly<{
		readonly calibrateCode: string
		readonly respondCode: string
		readonly conversationMessages: number
	}>
> {
	try {
		const calibrateCode = await ledger.calibrate(signal).then(
			() => 'none',
			(error: unknown) => (isFunnelError(error) ? error.code : 'other'),
		)
		const respondCode = await ledger.respond('What is my delivery code?', signal).then(
			() => 'none',
			(error: unknown) => (isFunnelError(error) ? error.code : 'other'),
		)
		return {
			calibrateCode,
			respondCode,
			conversationMessages: ledger.conversation.messages().length,
		}
	} finally {
		ledger.destroy()
	}
}

async function runScenarioLedgerRefusesFunnelProvider(
	tinyBackbone: FunnelStudyBackbone,
	smallBackbone: FunnelStudyBackbone,
	tinyJudge: JudgeInterface,
	smallJudge: JudgeInterface,
	mediumJudge: JudgeInterface,
	smallProvider: ProviderInterface,
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const smallObserver = createProviderObserver(smallProvider)
	const mediumObserver = createProviderObserver(mediumProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const threeStageFunnel = createFunnel({
		stages: [
			{ provider: smallObserver.provider },
			{ provider: mediumObserver.provider },
			{ provider: agentObserver.provider },
		],
		fallback: 'UNAVAILABLE',
	})
	const judgeEvents: FunnelStudyStageTrace[] = []
	const threeStageJudge = buildScenarioLedgerFunnelJudge(
		tinyBackbone,
		smallBackbone,
		tinyJudge,
		smallJudge,
		mediumJudge,
		judgeEvents,
	)
	const directToolErrorCode = await threeStageFunnel
		.generate([{ id: 'u-tools', role: 'user', content: 'Run lookup.' }], signal, [
			toolToDefinition(createOrderLookupTool()),
		])
		.then(
			() => 'none',
			(error: unknown) => (isFunnelError(error) ? error.code : 'other'),
		)
	const blockedLedger = createLedger(threeStageFunnel, {
		system: 'You are a concise support desk assistant.',
		judge: threeStageJudge,
		capacity: 900,
		predict: 32,
		lookups: [createOrderLookup()],
		questions: LEDGER_QUESTIONS,
		thresholds: FUNNEL_STUDY_THRESHOLDS,
		topics: [{ name: 'orders', criterion: 'Orders, deliveries, refunds, or delivery codes.' }],
		think: false,
		agent: { limit: 3 },
	})
	const checkResult = await probeBlockedLedgerTools(blockedLedger, signal)
	const passed =
		threeStageFunnel.model.split('>').length === 3 &&
		threeStageJudge.model.split('>').length === 3 &&
		directToolErrorCode === 'TOOLS' &&
		checkResult.calibrateCode === 'TOOLS' &&
		checkResult.respondCode === 'TOOLS' &&
		checkResult.conversationMessages === 0 &&
		smallObserver.calls() === 0 &&
		mediumObserver.calls() === 0 &&
		agentObserver.calls() === 0 &&
		judgeEvents.length === 0
	return {
		id: 'ledger-refuses-funnel-provider',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			funnelModel: threeStageFunnel.model,
			judgeModel: threeStageJudge.model,
			directToolErrorCode,
			calibrateCode: checkResult.calibrateCode,
			respondCode: checkResult.respondCode,
			conversationMessages: checkResult.conversationMessages,
		},
	}
}

async function captureColdLedgerSnapshot(
	ledger: LedgerInterface,
	signal: AbortSignal,
): Promise<
	Readonly<{
		readonly gauge: { readonly scale: number; readonly overhead: number }
		readonly replyContent: string
		readonly replyPartial: boolean
		readonly snapshot: LedgerSnapshot
	}>
> {
	try {
		const gauge = await ledger.calibrate(signal)
		ledger.conversation.add({ role: 'user', content: 'My delivery code is 4471.' })
		ledger.conversation.add({
			role: 'user',
			content: 'Actually my delivery code changed to 9182.',
		})
		const reply = await ledger.respond(
			'What is my delivery code now? Reply with the number only.',
			signal,
		)
		return {
			gauge,
			replyContent: reply.content,
			replyPartial: reply.partial,
			snapshot: ledger.snapshot(),
		}
	} finally {
		ledger.destroy()
	}
}

async function runWarmLedgerRespond(
	ledger: LedgerInterface,
	requestEvents: readonly string[],
	signal: AbortSignal,
): Promise<
	Readonly<{
		readonly gauge: LedgerInterface['gauge']
		readonly replyContent: string
		readonly replyPartial: boolean
		readonly passTurns: number
		readonly snapshot: LedgerSnapshot
	}>
> {
	try {
		ledger.conversation.add({
			role: 'user',
			content: 'Note: customer Dana Reyes requested Friday shipping.',
		})
		const reply7 = await ledger.respond(
			'What is my delivery code now? Reply with the number only.',
			signal,
		)
		return {
			gauge: ledger.gauge,
			replyContent: reply7.content,
			replyPartial: reply7.partial,
			passTurns: requestEvents.length,
			snapshot: ledger.snapshot(),
		}
	} finally {
		ledger.destroy()
	}
}

async function runScenarioLedgerFilingAndHydrate(
	tinyBackbone: FunnelStudyBackbone,
	smallBackbone: FunnelStudyBackbone,
	tinyJudge: JudgeInterface,
	smallJudge: JudgeInterface,
	mediumJudge: JudgeInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<
	Readonly<{
		readonly filed: FunnelStudyScenarioOutcome
		readonly hydrate: FunnelStudyScenarioOutcome
	}>
> {
	const started6 = performance.now()
	const judgeEvents6: FunnelStudyStageTrace[] = []
	const funnelJudge6 = buildScenarioLedgerFunnelJudge(
		tinyBackbone,
		smallBackbone,
		tinyJudge,
		smallJudge,
		mediumJudge,
		judgeEvents6,
	)
	const lookup = createOrderLookup()
	const ledger6 = createLedger(agentProvider, {
		system: 'You are a concise support desk assistant.',
		judge: funnelJudge6,
		capacity: 900,
		predict: 32,
		lookups: [lookup],
		questions: LEDGER_QUESTIONS,
		thresholds: FUNNEL_STUDY_THRESHOLDS,
		topics: [{ name: 'orders', criterion: 'Orders, deliveries, refunds, or delivery codes.' }],
		think: false,
		agent: { limit: 3 },
	})

	const snapshot6 = await captureColdLedgerSnapshot(ledger6, signal)

	const judgments6 = snapshot6.snapshot.conversation.judgments ?? []
	const hasStage0Participation = judgeEvents6.some((event) => event.index === 0)
	const hasBandEscalation = judgeEvents6.some(
		(event) => event.action === 'defer' && event.outcome === 'unconfirmed',
	)
	const hasAcceptedQuestion = judgeEvents6.some((event) => event.action === 'answer')
	const allNormalized6 =
		judgments6.length >= 5 && judgments6.every((entry) => entry.model === funnelJudge6.model)
	const passed6 =
		funnelJudge6.model.split('>').length === 3 &&
		snapshot6.gauge.scale > 0 &&
		snapshot6.gauge.overhead > 0 &&
		hasStage0Participation &&
		hasBandEscalation &&
		hasAcceptedQuestion &&
		allNormalized6 &&
		!snapshot6.replyPartial &&
		snapshot6.replyContent.includes('9182') &&
		!snapshot6.replyContent.includes('4471')

	const filed: FunnelStudyScenarioOutcome = {
		id: 'ledger-funnel-judge-filing',
		passed: passed6,
		durationMs: Math.round(performance.now() - started6),
		details: {
			judgeModel: funnelJudge6.model,
			providerModel: agentProvider.model,
			gauge: snapshot6.gauge,
			replyContent: snapshot6.replyContent,
			judgmentCount: judgments6.length,
			judgeEvents: judgeEvents6,
		},
	}

	const started7 = performance.now()
	const judgeEvents7: FunnelStudyStageTrace[] = []
	const funnelJudge7 = buildScenarioLedgerFunnelJudge(
		tinyBackbone,
		smallBackbone,
		tinyJudge,
		smallJudge,
		mediumJudge,
		judgeEvents7,
	)
	const providerObserver7 = createProviderObserver(agentProvider)
	const ledger7 = createLedger(providerObserver7.provider, {
		system: 'You are a concise support desk assistant.',
		judge: funnelJudge7,
		capacity: 900,
		predict: 32,
		lookups: [createOrderLookup()],
		questions: LEDGER_QUESTIONS,
		thresholds: FUNNEL_STUDY_THRESHOLDS,
		topics: [{ name: 'orders', criterion: 'Orders, deliveries, refunds, or delivery codes.' }],
		think: false,
		agent: { limit: 3 },
		snapshot: snapshot6.snapshot,
	})

	const requestEvents7: string[] = []
	ledger7.agent.emitter.on('request', () => requestEvents7.push('request'))
	const run7 = await runWarmLedgerRespond(ledger7, requestEvents7, signal)

	const judgments7 = run7.snapshot.conversation.judgments ?? []
	const passed7 =
		funnelJudge7.model === funnelJudge6.model &&
		run7.gauge !== undefined &&
		run7.gauge.overhead === snapshot6.gauge.overhead &&
		providerObserver7.calls() === run7.passTurns &&
		judgeEvents7.length < judgeEvents6.length &&
		judgments7.length > judgments6.length &&
		judgments7.every((entry) => entry.model === funnelJudge7.model) &&
		!run7.replyPartial &&
		run7.replyContent.includes('9182')

	const hydrate: FunnelStudyScenarioOutcome = {
		id: 'ledger-hydrate-cache-reuse',
		passed: passed7,
		durationMs: Math.round(performance.now() - started7),
		details: {
			judgeModel: funnelJudge7.model,
			sameJudgeModel: funnelJudge7.model === funnelJudge6.model,
			providerCalls: providerObserver7.calls(),
			passTurns: run7.passTurns,
			coldJudgeEvents: judgeEvents6.length,
			warmJudgeEvents: judgeEvents7.length,
			priorJudgmentCount: judgments6.length,
			hydratedJudgmentCount: judgments7.length,
			replyContent: run7.replyContent,
			judgeEvents: judgeEvents7,
		},
	}

	return { filed, hydrate }
}

async function runScenarioJudgeWindowAndFault(
	tinyBackbone: FunnelStudyBackbone,
	tinyJudge: JudgeInterface,
	smallJudge: JudgeInterface,
	mediumJudge: JudgeInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const skipEvents: FunnelStudyStageTrace[] = []
	const tinyObserverA = createJudgeObserver(tinyJudge)
	const mediumObserverA = createJudgeObserver(mediumJudge)
	const judgeA = createFunnelJudge({
		stages: [
			{
				judge: tinyObserverA.judge,
				window: 8,
				measure: (state, question) => countJudgeTokens(tinyBackbone, state, question),
			},
			{
				judge: smallJudge,
				band: () => 'unconfirmed',
			},
			{ judge: mediumObserverA.judge },
		],
		on: { stage: (event) => skipEvents.push(mapStageEvent(event)) },
	})
	const windowResult = await judgeA.ask(
		{
			state: 'user: Customer Dana Reyes asked to ship order ORD-9921 from Tacoma depot on Friday.',
			questions: { cat: LEDGER_QUESTIONS.category },
		},
		signal,
	)

	const faultEvents: FunnelFaultEvent[] = []
	const smallObserverB = createJudgeObserver(smallJudge)
	const mediumObserverB = createJudgeObserver(mediumJudge)
	const judgeB = createFunnelJudge({
		stages: [
			{
				judge: tinyJudge,
				band: () => {
					throw new Error('band fault')
				},
			},
			{ judge: smallObserverB.judge },
			{ judge: mediumObserverB.judge },
		],
		on: { fault: (event) => faultEvents.push(event) },
	})
	const faultCode = await judgeB
		.ask(
			{
				state: 'user: Order ORD-9921 confirmed.',
				questions: { cat: LEDGER_QUESTIONS.category },
			},
			signal,
		)
		.then(
			() => 'none',
			(error: unknown) => (isFunnelError(error) ? error.code : 'other'),
		)

	const answerCat = windowResult.answers.cat
	const skip0 = skipEvents[0]
	const skip1 = skipEvents[1]
	const skip2 = skipEvents[2]
	const f0 = faultEvents[0]
	const passed =
		skipEvents.length === 3 &&
		skip0?.index === 0 &&
		skip0.action === 'skip' &&
		skip0.cause === 'long' &&
		skip1?.index === 1 &&
		skip1.action === 'defer' &&
		skip1.cause === 'unconfirmed' &&
		skip2?.index === 2 &&
		skip2.action === 'answer' &&
		skip2.outcome === 'accept' &&
		tinyObserverA.calls() === 0 &&
		mediumObserverA.calls() === 1 &&
		judgeA.model.split('>').length === 3 &&
		judgeB.model.split('>').length === 3 &&
		windowResult.model === judgeA.model &&
		answerCat !== undefined &&
		isJudgeAnswer(answerCat) &&
		faultEvents.length === 1 &&
		f0?.index === 0 &&
		f0.source === 'band' &&
		faultCode === 'FAULT' &&
		smallObserverB.calls() === 0 &&
		mediumObserverB.calls() === 0
	return {
		id: 'funnel-judge-window-and-fault',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			windowJudgeModel: judgeA.model,
			skipEvents,
			mediumCallsOnCascade: mediumObserverA.calls(),
			answerForm: answerCat?.form ?? 'none',
			faultCode,
			stage1CallsAfterFault: smallObserverB.calls(),
			stage2CallsAfterFault: mediumObserverB.calls(),
			faultSources: faultEvents.map((event) => ({ index: event.index, source: event.source })),
		},
	}
}

async function runScenarioSchemaMaskReuse(
	runtime: FunnelStudyInferRuntime,
	mediumBackbone: FunnelStudyBackbone,
	mediumProvider: ProviderInterface,
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const compileStarted = performance.now()
	const grammar = runtime.core.compileSchemaGrammar(FUNNEL_STUDY_ORDER_SCHEMA)
	const createdMasks: unknown[] = []
	const reusedMask = runtime.core.createSchemaMask({
		grammar,
		tokenizer: mediumBackbone.tokenizer,
	})
	createdMasks.push(reusedMask)
	const startupCompileMs = Math.round((performance.now() - compileStarted) * 100) / 100

	const clearStarted = performance.now()
	const stateA = reusedMask.clear()
	const stateB = reusedMask.clear()
	const warmClearMs = Math.round((performance.now() - clearStarted) * 100) / 100

	const stageEvents: FunnelStudyStageTrace[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const agentObserver = createProviderObserver(agentProvider)
	const funnel = createFunnel({
		stages: [
			{ provider: mediumProvider },
			{ provider: smallObserver.provider },
			{ provider: agentObserver.provider },
		],
		gate: {
			check: async ({ result }) =>
				result.truncated !== true &&
				parseJSONAs(result.content, isFunnelStudyOrderRecord) !== undefined
					? { verdict: 'accept' }
					: { verdict: 'refuse', findings: ['invalid or truncated order schema JSON'] },
		},
		fallback: 'UNAVAILABLE',
		on: { stage: (event) => stageEvents.push(mapStageEvent(event)) },
	})

	const coldStarted = performance.now()
	const firstResult = await funnel.generate(
		[
			{
				id: 'u-schema-1',
				role: 'user',
				content: 'Return JSON with orderId "ORD-9921" and verified true.',
			},
		],
		signal,
		undefined,
		{ schema: FUNNEL_STUDY_ORDER_SCHEMA },
	)
	const coldRequestMs = Math.round(performance.now() - coldStarted)

	const warmStarted = performance.now()
	const secondResult = await funnel.generate(
		[
			{
				id: 'u-schema-2',
				role: 'user',
				content: 'Return JSON with orderId "ORD-9922" and verified false.',
			},
		],
		signal,
		undefined,
		{ schema: FUNNEL_STUDY_ORDER_SCHEMA },
	)
	const warmRequestMs = Math.round(performance.now() - warmStarted)

	const firstParsed = parseJSONAs(firstResult.content, isFunnelStudyOrderRecord)
	const secondParsed = parseJSONAs(secondResult.content, isFunnelStudyOrderRecord)
	const s0 = stageEvents[0]
	const s1 = stageEvents[1]
	const passed =
		!reusedMask.accepts(stateA) &&
		!reusedMask.accepts(stateB) &&
		stageEvents.length === 2 &&
		s0?.index === 0 &&
		s0.action === 'answer' &&
		s0.outcome === 'accept' &&
		s1?.index === 0 &&
		s1.action === 'answer' &&
		s1.outcome === 'accept' &&
		smallObserver.calls() === 0 &&
		agentObserver.calls() === 0 &&
		funnel.model.split('>').length === 3 &&
		firstResult.truncated !== true &&
		secondResult.truncated !== true &&
		firstParsed !== undefined &&
		secondParsed !== undefined &&
		firstParsed.orderId === 'ORD-9921' &&
		firstParsed.verified === true &&
		secondParsed.orderId === 'ORD-9922' &&
		secondParsed.verified === false &&
		firstResult.content !== secondResult.content
	return {
		id: 'funnel-schema-mask-reuse',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			reusedMaskConstructCount: createdMasks.length,
			startupCompileMs,
			warmClearMs,
			coldRequestMs,
			warmRequestMs,
			firstContent: firstResult.content,
			secondContent: secondResult.content,
			invariant:
				'Pre-compile and reuse one SchemaMask instance per fixed schema at startup (never per request); long-lived InferProvider instances reuse up to 16 schemas in PROVIDER_MASK_CACHE.',
			stages: stageEvents,
		},
	}
}

async function loadCpuBackbone(
	runtime: FunnelStudyInferRuntime,
	path: string,
	limit: number,
	signal: AbortSignal,
): Promise<FunnelStudyBackbone> {
	const source = await runtime.server.createFileSource(path, { signal })
	const backbone = await runtime.core.createBackbone(source, {
		executor: runtime.core.createSerialExecutor(),
		limit,
		signal,
	})
	if (!isFunnelStudyBackbone(backbone)) {
		throw new Error(`Loaded backbone from ${path} failed structural validation`)
	}
	return backbone
}

function buildScenarioObservation(outcome: FunnelStudyScenarioOutcome): Readonly<{
	readonly duration: number
	readonly observation: StudyObservation
}> {
	return {
		duration: Math.max(1, outcome.durationMs),
		observation: {
			goal: 'proof',
			product: {
				value: { scenario: outcome.id, passed: outcome.passed },
				partial: false,
			},
			failure: undefined,
			usage: [
				{ role: 'agent', calls: 1, tokens: 1, bytes: 1, duration: Math.max(1, outcome.durationMs) },
			],
			duration: Math.max(1, outcome.durationMs),
			executed: true,
		},
	}
}

/** Loads the four real CPU GGUFs one time, executes all thirteen N-stage proof scenarios, seals custody, and grades the rubric. */
export async function executeFunnelStudyScenarios(
	runtime: FunnelStudyInferRuntime,
	options: FunnelStudyOptions,
	signal: AbortSignal,
): Promise<FunnelStudyReport> {
	const started = performance.now()
	const tiny = await loadCpuBackbone(runtime, options.models.tiny, 512, signal)
	const small = await loadCpuBackbone(runtime, options.models.small, 512, signal)
	const medium = await loadCpuBackbone(runtime, options.models.medium, 512, signal)
	const agent = await loadCpuBackbone(runtime, options.models.agent, 1024, signal)

	try {
		const smallProvider = runtime.core.createInferProvider({
			backbone: small,
			sampler: { temperature: 0, seed: 7 },
			limit: 24,
		})
		const mediumProvider = runtime.core.createInferProvider({
			backbone: medium,
			sampler: { temperature: 0, seed: 7 },
			limit: 32,
		})
		const agentProvider = runtime.core.createInferProvider({
			backbone: agent,
			format: runtime.core.createQwen35Format(),
			think: false,
			sampler: { temperature: 0, seed: 7 },
			limit: 32,
		})
		const tinyJudge = runtime.core.createInferJudge({ backbone: tiny, readout: true })
		const smallJudge = runtime.core.createInferJudge({ backbone: small, readout: true })
		const mediumJudge = runtime.core.createInferJudge({ backbone: medium, readout: true })

		const s1 = await runScenarioAcceptFast(mediumProvider, smallProvider, agentProvider, signal)
		const s2 = await runScenarioAcceptRewrite(mediumProvider, smallProvider, agentProvider, signal)
		const s3 = await runScenarioRefineEscalation(
			smallProvider,
			mediumProvider,
			agentProvider,
			signal,
		)
		const s4 = await runScenarioWindowStream(
			small,
			smallProvider,
			medium,
			mediumProvider,
			agentProvider,
			signal,
		)
		const s5 = await runScenarioBudgetRoute(smallProvider, mediumProvider, agentProvider, signal)
		const s6 = await runScenarioAbstainTerminal(
			smallProvider,
			mediumProvider,
			agentProvider,
			signal,
		)
		const s7 = await runScenarioConflictTerminal(
			mediumProvider,
			smallProvider,
			agentProvider,
			signal,
		)
		const s8 = await runScenarioFaultTerminal(smallProvider, mediumProvider, agentProvider, signal)
		const s9 = await runScenarioLedgerRefusesFunnelProvider(
			tiny,
			small,
			tinyJudge,
			smallJudge,
			mediumJudge,
			smallProvider,
			mediumProvider,
			agentProvider,
			signal,
		)
		const { filed: s10, hydrate: s11 } = await runScenarioLedgerFilingAndHydrate(
			tiny,
			small,
			tinyJudge,
			smallJudge,
			mediumJudge,
			agentProvider,
			signal,
		)
		const s12 = await runScenarioJudgeWindowAndFault(
			tiny,
			tinyJudge,
			smallJudge,
			mediumJudge,
			signal,
		)
		const s13 = await runScenarioSchemaMaskReuse(
			runtime,
			medium,
			mediumProvider,
			smallProvider,
			agentProvider,
			signal,
		)

		const outcomes: readonly FunnelStudyScenarioOutcome[] = [
			s1,
			s2,
			s3,
			s4,
			s5,
			s6,
			s7,
			s8,
			s9,
			s10,
			s11,
			s12,
			s13,
		]
		const manifest = buildFunnelStudyManifest(options)
		const store = new StudyResultStore({ directory: options.out, manifest })
		await store.create()

		const control: StudyControlInterface = new StudyControl()
		const seriesScope: StudyScopeInterface = new StudyScope({
			limit: FUNNEL_STUDY_ALLOWANCE.series,
			control,
			label: 'Series',
		})
		const meter = new StudyMeter({
			request: FUNNEL_STUDY_ALLOWANCE.request,
			scopes: [seriesScope],
			control,
		})
		try {
			for (const trial of manifest.schedule) {
				const outcome = outcomes.find((entry) => entry.id === trial.scenario)
				if (outcome === undefined) throw new Error(`Missing outcome for scenario ${trial.scenario}`)
				const sink = await store.start(trial)
				const ticket = meter.admit({ role: 'agent', tokens: 64, bytes: 1024 })
				await sink.append({
					event: 'scenario',
					goal: 'proof',
					value: {
						scenario: outcome.id,
						passed: outcome.passed,
						durationMs: outcome.durationMs,
						details: outcome.details,
					},
				})
				const metered = buildScenarioObservation(outcome)
				ticket.finish({
					role: 'agent',
					calls: 1,
					tokens: 1,
					bytes: 1,
					duration: metered.duration,
				})
				await store.finish({
					trial,
					duration: metered.duration,
					failure: undefined,
					executed: true,
					observations: [metered.observation],
				})
			}
			const seal = await store.seal()
			const view = await readStudyResult(options.out)
			if (view.status !== 'sealed') {
				throw new Error(`Expected sealed study result at ${options.out}, received ${view.status}`)
			}
			const evidence = await collectStudyEvidence(view)
			const judgments: readonly StudyJudgment[] = gradeStudyEvidence(
				{
					manifest: view.manifest,
					rubric: FUNNEL_STUDY_RUBRIC,
					attempts: view.attempts,
					evidence,
				},
				gradeFunnelStudyCriterion,
			)
			const achieved = judgments.filter((judgment) => judgment.verdict === 'achieved').length
			return {
				study: FUNNEL_STUDY_NAME,
				status: view.status,
				sealId: seal.id,
				out: options.out,
				models: {
					tiny: {
						digest: tiny.digest,
						family: tiny.architecture.family,
						layers: tiny.architecture.layers,
					},
					small: {
						digest: small.digest,
						family: small.architecture.family,
						layers: small.architecture.layers,
					},
					medium: {
						digest: medium.digest,
						family: medium.architecture.family,
						layers: medium.architecture.layers,
					},
					agent: {
						digest: agent.digest,
						family: agent.architecture.family,
						layers: agent.architecture.layers,
					},
				},
				scenarios: outcomes,
				judgments,
				achieved,
				total: judgments.length,
				durationMs: Math.round(performance.now() - started),
			}
		} finally {
			meter.close()
			seriesScope.close()
			control.close()
		}
	} finally {
		await agent.destroy()
		await medium.destroy()
		await small.destroy()
		await tiny.destroy()
	}
}
