import type {
	FunnelFaultEvent,
	FunnelStageEvent,
	JudgeEntry,
	JudgeInterface,
	JudgeQuestion,
	JudgeRequest,
	JudgeResult,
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
import { canonicalStringify, isRecord } from '@orkestrel/contract'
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
}> {
	const calls: string[] = []
	return {
		provider: {
			id: inner.id,
			name: inner.name,
			model: inner.model,
			generate: (messages, signal, tools, options) => {
				calls.push('generate')
				return inner.generate(messages, signal, tools, options)
			},
			stream: (messages, signal, tools, options) => {
				calls.push('stream')
				return inner.stream(messages, signal, tools, options)
			},
		},
		calls: () => calls.length,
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
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const agentObserver = createProviderObserver(agentProvider)
	const funnel = createFunnel({
		stages: [{ provider: mediumProvider }, { provider: agentObserver.provider }],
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
		agentObserver.calls() === 0 &&
		result.content.includes('ORD-9921') &&
		result.truncated !== true &&
		funnel.model.length > 0
	return {
		id: 'funnel-accept-fast',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			content: result.content,
			truncated: result.truncated === true,
			stage1Calls: agentObserver.calls(),
			stages: stageEvents,
		},
	}
}

async function runScenarioRefineEscalation(
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const handoffs: string[] = []
	const refineTable = createFunnelTable(compileFunnel(FUNNEL_STUDY_REFINE_ROWS))
	const funnel = createFunnel({
		table: refineTable,
		stages: [
			{ provider: smallProvider },
			{
				provider: agentProvider,
				handoff: (messages, draft) => {
					handoffs.push(`${draft.model}:${draft.cause}:${draft.findings.join('|')}`)
					return [
						...messages,
						{
							id: 'handoff-verification',
							role: 'user',
							content: `Previous draft (${draft.findings.join('; ')}) did not satisfy verification. Answer with only ORD-9921.`,
						},
					]
				},
			},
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
		[{ id: 'u-refine', role: 'user', content: 'Reply with only the order ID ORD-9921.' }],
		signal,
	)
	const s0 = stageEvents[0]
	const s1 = stageEvents[1]
	const passed =
		stageEvents.length === 2 &&
		s0?.index === 0 &&
		s0.outcome === 'refuse' &&
		s0.action === 'refine' &&
		s0.cause === 'unsupported' &&
		handoffs.length === 1 &&
		s1?.index === 1 &&
		s1.outcome === 'accept' &&
		s1.action === 'answer' &&
		result.content.includes('ORD-9921') &&
		result.truncated !== true &&
		funnel.model.length > 0
	return {
		id: 'funnel-refine-escalation',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			tableDigest: refineTable.digest,
			handoffs,
			content: result.content,
			stages: stageEvents,
		},
	}
}

async function runScenarioWindowStream(
	smallBackbone: FunnelStudyBackbone,
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const smallObserver = createProviderObserver(smallProvider)
	const funnel = createFunnel({
		stages: [
			{
				provider: smallObserver.provider,
				window: 10,
				measure: (messages) => countMessageTokens(smallBackbone, messages),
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
	const passed =
		stageEvents.length === 2 &&
		smallObserver.calls() === 0 &&
		s0?.index === 0 &&
		s0.action === 'skip' &&
		s0.cause === 'long' &&
		s1?.index === 1 &&
		s1.action === 'answer' &&
		s1.outcome === 'accept' &&
		deltas.length > 1 &&
		deltas.join('') === settled.content &&
		settled.content.trim().length > 0 &&
		funnel.model.length > 0
	return {
		id: 'funnel-window-stream',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			smallCalls: smallObserver.calls(),
			deltaCount: deltas.length,
			content: settled.content,
			stages: stageEvents,
		},
	}
}

async function runScenarioConflictTerminal(
	mediumProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const agentObserver = createProviderObserver(agentProvider)
	const canonicalConflict = 'Verified ledger conflict: order ORD-9921 refund is $12.50.'
	const funnel = createFunnel({
		stages: [{ provider: mediumProvider }, { provider: agentObserver.provider }],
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
	const toolErrorCode = await funnel
		.generate(messages, signal, [toolToDefinition(createOrderLookupTool())])
		.then(
			() => 'none',
			(error: unknown) => (isFunnelError(error) ? error.code : 'other'),
		)
	const s0 = stageEvents[0]
	const passed =
		stageEvents.length === 1 &&
		s0?.index === 0 &&
		s0.outcome === 'conflict' &&
		s0.action === 'abstain' &&
		s0.cause === 'conflict' &&
		agentObserver.calls() === 0 &&
		result.content === canonicalConflict &&
		funnel.model.length > 0 &&
		toolErrorCode === 'TOOLS'
	return {
		id: 'funnel-conflict-terminal',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			content: result.content,
			stage1Calls: agentObserver.calls(),
			toolErrorCode,
			stages: stageEvents,
		},
	}
}

async function runScenarioFaultTerminal(
	smallProvider: ProviderInterface,
	agentProvider: ProviderInterface,
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const stageEvents: FunnelStudyStageTrace[] = []
	const faultEvents: FunnelFaultEvent[] = []
	const agentObserver = createProviderObserver(agentProvider)
	const funnel = createFunnel({
		stages: [{ provider: smallProvider }, { provider: agentObserver.provider }],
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
		agentObserver.calls() === 0 &&
		result.content === 'FALLBACK_FAULT' &&
		funnel.model.length > 0
	return {
		id: 'funnel-fault-terminal',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			model: funnel.model,
			content: result.content,
			stage1Calls: agentObserver.calls(),
			faultSources: faultEvents.map((event) => ({ index: event.index, source: event.source })),
			stages: stageEvents,
		},
	}
}

function buildScenarioLedgerFunnelJudge(
	tinyBackbone: FunnelStudyBackbone,
	tinyJudge: JudgeInterface,
	smallJudge: JudgeInterface,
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
			{ judge: smallJudge },
		],
		on: { stage: (event) => events.push(mapStageEvent(event)) },
	})
}

async function runScenarioLedgerFilingAndHydrate(
	tinyBackbone: FunnelStudyBackbone,
	tinyJudge: JudgeInterface,
	smallJudge: JudgeInterface,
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
		tinyJudge,
		smallJudge,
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

	const snapshot6: Readonly<{
		gauge: { readonly scale: number; readonly overhead: number }
		replyContent: string
		replyPartial: boolean
		snapshot: LedgerSnapshot
	}> = await (async () => {
		try {
			const gauge = await ledger6.calibrate(signal)
			ledger6.conversation.add({ role: 'user', content: 'My delivery code is 4471.' })
			ledger6.conversation.add({
				role: 'user',
				content: 'Actually my delivery code changed to 9182.',
			})
			const reply = await ledger6.respond(
				'What is my delivery code now? Reply with the number only.',
				signal,
			)
			return {
				gauge,
				replyContent: reply.content,
				replyPartial: reply.partial,
				snapshot: ledger6.snapshot(),
			}
		} finally {
			ledger6.destroy()
		}
	})()

	const judgments6 = snapshot6.snapshot.conversation.judgments ?? []
	const hasDirectAccept = judgeEvents6.some(
		(event) => event.index === 0 && event.action === 'answer',
	)
	const hasBandEscalation = judgeEvents6.some(
		(event) => event.index === 0 && event.action === 'defer' && event.outcome === 'unconfirmed',
	)
	const hasStage1Answer = judgeEvents6.some(
		(event) => event.index === 1 && event.action === 'answer',
	)
	const allNormalized6 =
		judgments6.length >= 5 && judgments6.every((entry) => entry.model === funnelJudge6.model)
	const passed6 =
		snapshot6.gauge.scale > 0 &&
		snapshot6.gauge.overhead > 0 &&
		hasDirectAccept &&
		hasBandEscalation &&
		hasStage1Answer &&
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
		tinyJudge,
		smallJudge,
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
	const run7 = await (async () => {
		try {
			ledger7.conversation.add({
				role: 'user',
				content: 'Note: customer Dana Reyes requested Friday shipping.',
			})
			const reply7 = await ledger7.respond(
				'What is my delivery code now? Reply with the number only.',
				signal,
			)
			return {
				gauge: ledger7.gauge,
				replyContent: reply7.content,
				replyPartial: reply7.partial,
				passTurns: requestEvents7.length,
				snapshot: ledger7.snapshot(),
			}
		} finally {
			ledger7.destroy()
		}
	})()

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
	signal: AbortSignal,
): Promise<FunnelStudyScenarioOutcome> {
	const started = performance.now()
	const skipEvents: FunnelStudyStageTrace[] = []
	const judgeA = createFunnelJudge({
		stages: [
			{
				judge: tinyJudge,
				window: 8,
				measure: (state, question) => countJudgeTokens(tinyBackbone, state, question),
			},
			{ judge: smallJudge },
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
	const smallObserver = createJudgeObserver(smallJudge)
	const judgeB = createFunnelJudge({
		stages: [
			{
				judge: tinyJudge,
				band: () => {
					throw new Error('band fault')
				},
			},
			{ judge: smallObserver.judge },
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
	const f0 = faultEvents[0]
	const passed =
		skipEvents.length === 2 &&
		skip0?.index === 0 &&
		skip0.action === 'skip' &&
		skip0.cause === 'long' &&
		skip1?.index === 1 &&
		skip1.action === 'answer' &&
		skip1.outcome === 'accept' &&
		windowResult.model === judgeA.model &&
		answerCat !== undefined &&
		isJudgeAnswer(answerCat) &&
		faultEvents.length === 1 &&
		f0?.index === 0 &&
		f0.source === 'band' &&
		faultCode === 'FAULT' &&
		smallObserver.calls() === 0
	return {
		id: 'funnel-judge-window-and-fault',
		passed,
		durationMs: Math.round(performance.now() - started),
		details: {
			windowJudgeModel: judgeA.model,
			skipEvents,
			answerForm: answerCat?.form ?? 'none',
			faultCode,
			stage1CallsAfterFault: smallObserver.calls(),
			faultSources: faultEvents.map((event) => ({ index: event.index, source: event.source })),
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

/** Loads the four real CPU GGUFs once, executes all eight proof scenarios, seals custody, and grades the rubric. */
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

		const s1 = await runScenarioAcceptFast(mediumProvider, agentProvider, signal)
		const s2 = await runScenarioRefineEscalation(smallProvider, agentProvider, signal)
		const s3 = await runScenarioWindowStream(small, smallProvider, agentProvider, signal)
		const s4 = await runScenarioConflictTerminal(mediumProvider, agentProvider, signal)
		const s5 = await runScenarioFaultTerminal(smallProvider, agentProvider, signal)
		const { filed: s6, hydrate: s7 } = await runScenarioLedgerFilingAndHydrate(
			tiny,
			tinyJudge,
			smallJudge,
			agentProvider,
			signal,
		)
		const s8 = await runScenarioJudgeWindowAndFault(tiny, tinyJudge, smallJudge, signal)

		const outcomes: readonly FunnelStudyScenarioOutcome[] = [s1, s2, s3, s4, s5, s6, s7, s8]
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
