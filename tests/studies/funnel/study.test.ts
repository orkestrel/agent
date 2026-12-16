import type { StudyAttempt, StudyManifest, StudyObservation } from '@orkestrel/study'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compileFunnel, createFunnelTable } from '@orkestrel/agent'
import { canonicalStringify } from '@orkestrel/contract'
import { buildStudySchedule, validateStudyInputs } from '@orkestrel/study'
import {
	StudyResultStore,
	collectStudyEvidence,
	gradeStudyEvidence,
	hashStudyBytes,
	readStudyResult,
} from '@orkestrel/study/server'
import { createScratch, destroyScratch } from '@orkestrel/test/server'
import {
	FUNNEL_STUDY_ALLOWANCE,
	FUNNEL_STUDY_DEFINITION,
	FUNNEL_STUDY_NAME,
	FUNNEL_STUDY_REFINE_ROWS,
	FUNNEL_STUDY_RUBRIC,
	FUNNEL_STUDY_SCENARIO_IDS,
	FUNNEL_STUDY_SCENARIOS,
	gradeFunnelStudyCriterion,
	isFunnelStudyBackbone,
	isFunnelStudyInferCore,
	isFunnelStudyInferServer,
	isFunnelStudyOptions,
	isFunnelStudyScenarioAssertion,
	resolveFunnelStudyOptions,
} from '../../../studies/funnel/index.ts'

function noop(): undefined {
	return undefined
}

function createCustodyFixtureManifest(directory: string): StudyManifest {
	const digest = hashStudyBytes(canonicalStringify(FUNNEL_STUDY_DEFINITION) ?? '')
	const profileDigest = hashStudyBytes(directory)
	return {
		id: hashStudyBytes(`${digest}:${profileDigest}`),
		created: '2026-12-16T00:00:00.000Z',
		identity: {
			runtime: digest,
			content: hashStudyBytes(FUNNEL_STUDY_NAME),
			agent: digest,
			subject: digest,
			provider: undefined,
			instrument: digest,
			fixtures: hashStudyBytes(canonicalStringify(FUNNEL_STUDY_SCENARIOS) ?? ''),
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

describe('the CPU funnel study', () => {
	it('parses CLI flags and environment variables into resolved study paths', () => {
		const cli = resolveFunnelStudyOptions(
			[
				'--infer',
				'../infer',
				'--tiny',
				'tiny.gguf',
				'--small',
				'small.gguf',
				'--medium',
				'medium.gguf',
				'--agent',
				'agent.gguf',
				'--out',
				'tmp/studies/out',
				'--timeout',
				'90000',
			],
			{},
		)
		expect(cli).toEqual({
			infer: resolve('../infer'),
			models: {
				tiny: resolve('tiny.gguf'),
				small: resolve('small.gguf'),
				medium: resolve('medium.gguf'),
				agent: resolve('agent.gguf'),
			},
			out: resolve('tmp/studies/out'),
			timeout: 90000,
		})

		const envResolved = resolveFunnelStudyOptions([], {
			AGENT_INFER_DIR: '../infer',
			AGENT_FUNNEL_TINY: 't.gguf',
			AGENT_FUNNEL_SMALL: 's.gguf',
			AGENT_FUNNEL_MEDIUM: 'm.gguf',
			AGENT_FUNNEL_AGENT: 'a.gguf',
			AGENT_FUNNEL_OUT: 'tmp/studies/env',
		})
		expect(isFunnelStudyOptions(envResolved)).toBe(true)
		expect(() => resolveFunnelStudyOptions(['--infer', '../infer'], {})).toThrow(
			/Missing required study paths/,
		)
		expect(() =>
			resolveFunnelStudyOptions(
				[
					'--infer',
					'../infer',
					'--tiny',
					't.gguf',
					'--small',
					's.gguf',
					'--medium',
					'm.gguf',
					'--agent',
					'a.gguf',
					'--out',
					'out',
					'--timeout',
					'0',
				],
				{},
			),
		).toThrow(/non-positive timeout/)
	})

	it('validates dynamic infer and assertion shapes with positive and negative controls', () => {
		const coreCandidate = {
			createSerialExecutor: noop,
			createBackbone: noop,
			createInferProvider: noop,
			createInferJudge: noop,
			createQwen35Format: noop,
		}
		expect(isFunnelStudyInferCore(coreCandidate)).toBe(true)
		expect(isFunnelStudyInferCore({ ...coreCandidate, createInferJudge: undefined })).toBe(false)
		expect(isFunnelStudyInferServer({ createFileSource: noop })).toBe(true)
		expect(isFunnelStudyInferServer({})).toBe(false)
		expect(
			isFunnelStudyBackbone({
				architecture: { family: 'llama', layers: 8 },
				digest: 'abc',
				limit: 512,
				tokenizer: { encode: () => [] },
				destroy: noop,
			}),
		).toBe(true)
		expect(isFunnelStudyBackbone({ digest: 'abc' })).toBe(false)
		expect(isFunnelStudyScenarioAssertion({ scenario: 'funnel-accept-fast', passed: true })).toBe(
			true,
		)
		expect(isFunnelStudyScenarioAssertion({ scenario: '', passed: true })).toBe(false)
	})

	it('compiles the refinement transition table and satisfies study declaration checks', () => {
		const table = createFunnelTable(compileFunnel(FUNNEL_STUDY_REFINE_ROWS))
		expect(
			table.evaluate({ phase: 'after', last: false, follows: true, outcome: 'refuse' }),
		).toEqual({
			action: 'refine',
			cause: 'unsupported',
		})
		expect(
			table.evaluate({ phase: 'after', last: false, follows: false, outcome: 'refuse' }),
		).toEqual({
			action: 'defer',
			cause: 'unsupported',
		})
		expect(
			table.evaluate({ phase: 'after', last: false, follows: true, outcome: 'conflict' }),
		).toEqual({
			action: 'abstain',
			cause: 'conflict',
		})
		expect(
			table.evaluate({ phase: 'after', last: false, follows: true, outcome: 'fault' }),
		).toEqual({
			action: 'abstain',
			cause: 'fault',
		})
		expect(FUNNEL_STUDY_SCENARIO_IDS).toHaveLength(8)
		expect(() =>
			validateStudyInputs(FUNNEL_STUDY_DEFINITION, FUNNEL_STUDY_SCENARIOS, FUNNEL_STUDY_RUBRIC, {
				name: 'cpu',
				agent: 'dist/src/core/index.js',
				subject: 'dist/src/core/index.js',
				roots: ['.'],
				bounds: FUNNEL_STUDY_ALLOWANCE,
				room: { context: 70000, output: 1024, safety: 512, think: false },
				provider: undefined,
				qualification: undefined,
				settings: undefined,
			}),
		).not.toThrow()
	})

	it('grades sealed custody scenarios as achieved and detects a planted failure', async () => {
		const scratch = createScratch({ prefix: 'funnel-study-grade-' })
		try {
			const resultDir = join(scratch.path, 'sealed')
			const manifest = createCustodyFixtureManifest(resultDir)
			const store = new StudyResultStore({ directory: resultDir, manifest })
			await store.create()
			for (const trial of manifest.schedule) {
				const sink = await store.start(trial)
				const passed = trial.scenario !== 'funnel-conflict-terminal'
				await sink.append({
					event: 'scenario',
					goal: 'proof',
					value: { scenario: trial.scenario, passed },
				})
				const observation: StudyObservation = {
					goal: 'proof',
					product: { value: { scenario: trial.scenario, passed }, partial: false },
					failure: undefined,
					usage: [],
					duration: 5,
					executed: true,
				}
				const attempt: StudyAttempt = {
					trial,
					observations: [observation],
					failure: undefined,
					duration: 5,
					executed: true,
				}
				await store.finish(attempt)
			}
			await store.seal()
			const view = await readStudyResult(resultDir)
			expect(view.status).toBe('sealed')
			if (view.status !== 'sealed')
				throw new Error(`Expected sealed result, received ${view.status}`)
			const evidence = await collectStudyEvidence(view)
			const judgments = gradeStudyEvidence(
				{
					manifest: view.manifest,
					rubric: FUNNEL_STUDY_RUBRIC,
					attempts: view.attempts,
					evidence,
				},
				gradeFunnelStudyCriterion,
			)
			expect(judgments).toHaveLength(8)
			expect(judgments.filter((entry) => entry.verdict === 'achieved')).toHaveLength(7)
			const planted = judgments.find(
				(entry) => entry.criterion === 'funnel-conflict-terminal-state',
			)
			expect(planted?.verdict).toBe('unsuccessful')
		} finally {
			await destroyScratch(scratch)
		}
	})
})
