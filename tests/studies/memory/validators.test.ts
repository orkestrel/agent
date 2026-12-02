import { describe, expect, it } from 'vitest'
import {
	STUDY_MEMORY_TEXT,
	isStudyMemoryArm,
	isStudyMemoryAssertion,
	isStudyMemoryCheckpoint,
	isStudyMemoryClassifier,
	isStudyMemoryInput,
	isStudyMemoryLedger,
	isStudyMemoryOptions,
	isStudyMemoryProvider,
	isStudyMemoryAgent,
	isStudyMemoryRuntime,
	isStudyMemoryWire,
} from '../../../studies/memory/index.js'
import {
	MEMORY_DESK_CHECKPOINT,
	MEMORY_DESK_CHECKPOINT_REFUSALS,
	STUDY_MEMORY_MODULES,
	MEMORY_TRIAGE_INVALID,
} from '../../setupStudy.js'

describe('memory declaration and mechanical evidence', () => {
	it('requires the triage primitives from the admitted Agent namespace', () => {
		expect(isStudyMemoryRuntime(STUDY_MEMORY_MODULES.agent)).toBe(true)
		expect(isStudyMemoryRuntime(null)).toBe(false)
		expect(isStudyMemoryRuntime({})).toBe(false)
		expect(
			isStudyMemoryRuntime({ ...STUDY_MEMORY_MODULES.agent, createSystemOneJudge: undefined }),
		).toBe(false)
		expect(
			isStudyMemoryRuntime({ ...STUDY_MEMORY_MODULES.agent, JudgeAbortError: undefined }),
		).toBe(false)
		expect(
			isStudyMemoryRuntime({ ...STUDY_MEMORY_MODULES.agent, isJudgeAbortError: undefined }),
		).toBe(false)
		expect(
			isStudyMemoryRuntime({ ...STUDY_MEMORY_MODULES.agent, buildJudgeResult: undefined }),
		).toBe(false)
	})
	it('rejects legacy triage settings because the provider owns the pin', () => {
		expect(isStudyMemoryOptions({ triage: { model: 'tev1', digest: 'a'.repeat(64) } })).toBe(false)
		for (const triage of MEMORY_TRIAGE_INVALID) expect(isStudyMemoryOptions({ triage })).toBe(false)
	})
	it('accepts exactly the declared settings members and refuses unknown keys and invalid values', () => {
		const names = Array.from({ length: 13 }, (_, index) => `checkpoint-${index}`)
		const accepted: ReadonlyArray<readonly [string, unknown]> = [
			['empty', {}],
			['observe false', { observe: false }],
			['observe true', { observe: true }],
			['no checkpoints', { observe: true, checkpoints: [] }],
			['longest checkpoint', { observe: true, checkpoints: ['x'.repeat(128)] }],
			['all members', { observe: true, checkpoints: names.slice(0, 12) }],
			['more checkpoints than the former cap', { observe: true, checkpoints: names }],
			['undefined members', { observe: undefined, checkpoints: undefined }],
		]
		const refused: ReadonlyArray<readonly [string, unknown]> = [
			['undefined', undefined],
			['null', null],
			['array', []],
			['string', 'observe'],
			['number', 7],
			['unknown key', { extra: 1 }],
			['unknown key beside observe', { observe: true, extra: true }],
			['cased key', { Observe: true }],
			['the gauge the removed compaction arm read', { gauge: { scale: 1, overhead: 0 } }],
			['an undefined gauge', { gauge: undefined }],
			['text observe', { observe: 'true' }],
			['null observe', { observe: null }],
			['checkpoints without observe', { checkpoints: ['a'] }],
			['checkpoints with observe false', { observe: false, checkpoints: ['a'] }],
			['text checkpoints', { observe: true, checkpoints: 'a' }],
			['null checkpoints', { observe: true, checkpoints: null }],
			['empty checkpoint', { observe: true, checkpoints: [''] }],
			['duplicate checkpoint', { observe: true, checkpoints: ['a', 'a'] }],
			['long checkpoint', { observe: true, checkpoints: ['x'.repeat(129)] }],
			['non-text checkpoint', { observe: true, checkpoints: [1] }],
			['rolling key', { observe: true, rolling: true }],
		]
		for (const [label, value] of accepted)
			expect([label, isStudyMemoryOptions(value)]).toEqual([label, true])
		for (const [label, value] of refused)
			expect([label, isStudyMemoryOptions(value)]).toEqual([label, false])
	})

	it('admits metadata, and refuses a retired correction and a stale version key', () => {
		const metadata = { calls: 8192, bytes: 67108864, duration: 600000 }
		expect(isStudyMemoryOptions({ metadata })).toBe(true)
		for (const settings of [
			{ correction: {} },
			{ metadata, correction: { narrow: true } },
			{ version: '0.40.13', metadata },
		])
			expect([settings, isStudyMemoryOptions(settings)]).toEqual([settings, false])
	})

	it('admits a non-negative safe integer judge placement and refuses malformed placements', () => {
		for (const gpu of [0, 1, Number.MAX_SAFE_INTEGER])
			expect(isStudyMemoryOptions({ judge: { gpu } })).toBe(true)
		expect(isStudyMemoryOptions({ judge: undefined })).toBe(true)
		for (const judge of [
			{ gpu: -1 },
			{ gpu: 0.5 },
			{ gpu: '0' },
			{ gpu: 0, extra: true },
			{ gpu: Number.MAX_SAFE_INTEGER + 1 },
			{ gpu: Number.NaN },
			{ gpu: Number.POSITIVE_INFINITY },
			{},
			null,
			[],
			0,
		])
			expect([judge, isStudyMemoryOptions({ judge })]).toEqual([judge, false])
	})

	it('checks each admitted capability its treatments invoke and tolerates a hostile namespace', () => {
		const { agent, provider } = STUDY_MEMORY_MODULES
		expect(isStudyMemoryAgent(agent)).toBe(true)
		expect(isStudyMemoryLedger(agent)).toBe(true)
		expect(isStudyMemoryProvider(provider)).toBe(true)
		expect(isStudyMemoryClassifier(provider)).toBe(true)
		// A runtime without Ledger capabilities serves the Full arm.
		const surface = {
			Agent: agent.Agent,
			createConversationManager: agent.createConversationManager,
			createAuthority: agent.createAuthority,
			estimateRequest: agent.estimateRequest,
			measureRequest: agent.measureRequest,
		}
		expect(isStudyMemoryAgent(surface)).toBe(true)
		expect(isStudyMemoryLedger(surface)).toBe(false)
		for (const missing of Object.keys(surface)) {
			const remaining = Object.entries(surface).filter(([key]) => key !== missing)
			expect([missing, isStudyMemoryAgent(Object.fromEntries(remaining))]).toEqual([missing, false])
		}
		expect(isStudyMemoryAgent({ ...surface, estimateRequest: 'guard' })).toBe(false)
		expect(isStudyMemoryAgent({ ...surface, Agent: {} })).toBe(false)
		expect(isStudyMemoryAgent({ ...surface, createAuthority: {} })).toBe(false)
		const ledger = {
			createLedger: agent.createLedger,
			LEDGER_QUESTIONS: agent.LEDGER_QUESTIONS,
			LEDGER_NOTES: agent.LEDGER_NOTES,
		}
		expect(isStudyMemoryLedger(ledger)).toBe(true)
		for (const missing of Object.keys(ledger)) {
			const remaining = Object.entries(ledger).filter(([key]) => key !== missing)
			expect([missing, isStudyMemoryLedger(Object.fromEntries(remaining))]).toEqual([
				missing,
				false,
			])
		}
		expect(isStudyMemoryLedger({ ...ledger, LEDGER_NOTES: 'notes' })).toBe(false)
		expect(isStudyMemoryLedger({ ...ledger, LEDGER_NOTES: {} })).toBe(false)
		expect(
			isStudyMemoryLedger({ createLedger: agent.createLedger, LEDGER_QUESTIONS: 'questions' }),
		).toBe(false)
		// A provider without the judge factory serves every arm except records.
		expect(isStudyMemoryProvider({ createOllama: provider.createOllama })).toBe(false)
		expect(
			isStudyMemoryProvider({
				createOllama: provider.createOllama,
				extractMetrics: provider.extractMetrics,
			}),
		).toBe(true)
		expect(
			isStudyMemoryClassifier({
				createOllama: provider.createOllama,
				extractMetrics: provider.extractMetrics,
			}),
		).toBe(false)
		const hostile = new Proxy(
			{},
			{
				has: () => {
					throw new Error('has')
				},
			},
		)
		for (const value of [{}, undefined, null, hostile])
			expect([
				isStudyMemoryAgent(value),
				isStudyMemoryLedger(value),
				isStudyMemoryProvider(value),
				isStudyMemoryClassifier(value),
			]).toEqual([false, false, false, false])
	})

	it('accepts bounded inputs and rejects repeated source ids and malformed foreign namespaces', () => {
		expect(
			isStudyMemoryInput({
				prompt: 'request',
				arrivals: [{ id: 'one', content: 'fact' }],
				records: [],
			}),
		).toBe(true)
		expect(
			isStudyMemoryInput({
				prompt: 'request',
				arrivals: [
					{ id: 'one', content: 'fact' },
					{ id: 'one', content: 'fact' },
				],
				records: [],
			}),
		).toBe(false)
		const record = { id: 'one', name: 'Owner', content: 'fact' }
		expect(
			isStudyMemoryInput({ prompt: 'request', arrivals: [], records: [record, { ...record }] }),
		).toBe(false)
		// An arrival and a record may share an identifier: each list holds its own namespace.
		expect(
			isStudyMemoryInput({
				prompt: 'request',
				arrivals: [{ id: 'one', content: 'fact' }],
				records: [record],
			}),
		).toBe(true)
		expect(isStudyMemoryInput({ prompt: 'x'.repeat(16385), arrivals: [], records: [] })).toBe(false)
		expect(isStudyMemoryAgent({})).toBe(false)
		expect(isStudyMemoryProvider({})).toBe(false)
		expect(isStudyMemoryArm('records')).toBe(true)
		expect(isStudyMemoryArm('full')).toBe(true)
		expect(isStudyMemoryArm('plain')).toBe(true)
		expect(isStudyMemoryArm('compaction')).toBe(false)
		expect(isStudyMemoryArm('unsupported')).toBe(false)
		expect(isStudyMemoryAssertion({ observation: 'result', partial: false })).toBe(true)
		expect(isStudyMemoryAssertion({ observation: 'result', partial: 'false' })).toBe(false)
		expect(isStudyMemoryAssertion({ observation: 'summary' })).toBe(false)
	})
})

describe('memory checkpoint guard', () => {
	it('accepts case stores that file taken arrivals by their own case id, and an empty list on a control', () => {
		expect(isStudyMemoryCheckpoint(MEMORY_DESK_CHECKPOINT)).toBe(true)
		expect(isStudyMemoryCheckpoint({ ...MEMORY_DESK_CHECKPOINT, cases: [] })).toBe(true)
		expect(
			isStudyMemoryCheckpoint({ conversation: {}, records: [], arrivals: [], cases: [] }),
		).toBe(true)
		// A statement text at the bound is admitted.
		expect(
			isStudyMemoryCheckpoint({
				...MEMORY_DESK_CHECKPOINT,
				cases: [
					{
						id: 'BC-7302',
						statements: [
							{
								id: 'ev-02-1',
								content: `BC-7302 ${'x'.repeat(STUDY_MEMORY_TEXT - 'BC-7302 '.length)}`,
							},
						],
					},
				],
			}),
		).toBe(true)
	})

	it('refuses each malformed case store', () => {
		expect(MEMORY_DESK_CHECKPOINT_REFUSALS.length).toBeGreaterThan(0)
		for (const { name, value } of MEMORY_DESK_CHECKPOINT_REFUSALS)
			expect({ name, admitted: isStudyMemoryCheckpoint(value) }).toEqual({ name, admitted: false })
	})
})

describe('memory wire guard', () => {
	it('accepts wire values with or without timing and null counts', () => {
		expect(isStudyMemoryWire({ role: 'agent' })).toBe(true)
		expect(isStudyMemoryWire({ role: 'agent', timing: null })).toBe(true)
		expect(
			isStudyMemoryWire({ role: 'agent', timing: { counts: { prompt: 10, cached: 5 } } }),
		).toBe(true)
		expect(
			isStudyMemoryWire({ role: 'agent', timing: { counts: { prompt: null, cached: null } } }),
		).toBe(true)
		expect(
			isStudyMemoryWire({
				role: 'agent',
				prompt: 10,
				completion: null,
				timing: { counts: { prompt: 10, cached: 5 }, durations: { total: null } },
			}),
		).toBe(true)
	})

	it('refuses a non-record, a bad role, a bad counts member and a non-finite count', () => {
		expect(isStudyMemoryWire('wire')).toBe(false)
		expect(isStudyMemoryWire({})).toBe(false)
		expect(isStudyMemoryWire({ role: 1 })).toBe(false)
		expect(isStudyMemoryWire({ role: 'agent', timing: { counts: 'none' } })).toBe(false)
		expect(
			isStudyMemoryWire({ role: 'agent', timing: { counts: { prompt: Infinity, cached: 0 } } }),
		).toBe(false)
		expect(
			isStudyMemoryWire({ role: 'agent', timing: { counts: { prompt: 1, cached: 'x' } } }),
		).toBe(false)
		expect(isStudyMemoryWire({ role: 'agent', prompt: 'ten' })).toBe(false)
		expect(isStudyMemoryWire({ role: 'agent', completion: Infinity })).toBe(false)
		expect(
			isStudyMemoryWire({
				role: 'agent',
				timing: { counts: { prompt: 1, cached: 0 }, durations: 'none' },
			}),
		).toBe(false)
		expect(
			isStudyMemoryWire({
				role: 'agent',
				timing: { counts: { prompt: 1, cached: 0 }, durations: { total: 'x' } },
			}),
		).toBe(false)
	})
})
