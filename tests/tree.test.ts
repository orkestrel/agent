import { fileURLToPath } from 'node:url'
import * as tla from 'tla'
import { createLogicalReasoner, createReason } from '@orkestrel/reason'
import {
	appendMatrixConflict,
	collectMatrixOwed,
	dropMatrixRow,
	executeScenarios,
	filterMatrixRows,
	renderMatrixFindings,
	renderMatrixOwed,
	renderTLAFindings,
	replaceMatrixOutcome,
	replaceMatrixRow,
	replaceMatrixWhy,
	resolveRoot,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixReason,
	scanMatrixSilent,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
	scanTLASource,
} from '@orkestrel/test'
import {
	listMatrices,
	listTLASpecs,
	readMatrices,
	readMatrix,
	readTLASpec,
	scanTLA,
	scanTLACitations,
} from '@orkestrel/test/server'
import { describe, expect, it } from 'vitest'
import {
	AGENT_LIFECYCLE_EVENTS,
	AGENT_LIFECYCLE_INITIAL,
	AGENT_LIFECYCLE_SPOKEN,
	AGENT_LIFECYCLE_STATES,
	AGENT_LIFECYCLE_TERMINAL,
	AUTHORITY_RULE_SPOKEN,
	AUTHORITY_TABLE_SPOKEN,
	AgentMatrixDriver,
	FUNNEL_TABLE_SPOKEN,
	buildAgentLifecycleCases,
	buildAgentLifecycleScenarios,
	buildAuthorityDecisionCases,
	buildAuthorityTableCases,
	buildFunnelTableCases,
} from './setup.js'
import {
	AGENT_FORBIDDEN_DEPENDENCIES,
	AGENT_TLA_CASES,
	collectForbiddenDependencies,
	readAgentRuntimeDependencies,
	resolveAgentMatrixDirectory,
	resolveAgentTLADirectory,
	scanAgentReasonImports,
} from './setupServer.js'

const AGENT_ROOT = fileURLToPath(resolveRoot(import.meta))
const MATRIX_DIRECTORY = resolveAgentMatrixDirectory()
const TLA_DIRECTORY = resolveAgentTLADirectory()

describe('agent matrix inventory', () => {
	it('discovers and parses every tracked matrix with zero static or owed findings', () => {
		expect(listMatrices(MATRIX_DIRECTORY)).toStrictEqual([
			'agent',
			'authority',
			'authorityTable',
			'funnelTable',
		])
		const matrices = readMatrices(MATRIX_DIRECTORY)
		expect(matrices.map((matrix) => matrix.scope)).toStrictEqual([
			'agent',
			'authority',
			'authorityTable',
			'funnelTable',
		])
		const findings = matrices.flatMap((matrix) => scanMatrix(matrix))
		expect(renderMatrixFindings(findings)).toBe('')
		const owed = collectMatrixOwed(matrices)
		expect(owed).toStrictEqual([])
		expect(renderMatrixOwed(owed)).toBe('')
	})
})

describe('authority rule decision matrix', () => {
	const authority = readMatrix(MATRIX_DIRECTORY, 'authority')
	const cases = buildAuthorityDecisionCases()
	const subjects = cases.map((entry) => entry.subject)

	it('passes static conflict, spoken grounding, and idle-row scans', () => {
		expect(renderMatrixFindings(scanMatrix(authority))).toBe('')
		expect(renderMatrixFindings(scanMatrixSpoken(authority, AUTHORITY_RULE_SPOKEN))).toBe('')
		expect(renderMatrixFindings(scanMatrixIdle(authority, subjects))).toBe('')
	})

	it('covers every rule, fallback, and consequential decision without silent subjects', () => {
		expect(renderMatrixFindings(scanMatrixCases(authority, cases, 'ruled'))).toBe('')
		for (const key of ['verdict', 'zone']) {
			expect(renderMatrixFindings(scanMatrixSilent(authority, subjects, key))).toBe('')
		}
	})

	it('detects planted row drops, outcome mutations, conflicts, and ungrounded prose', () => {
		const dropped = dropMatrixRow(authority, 'authority-1')
		expect(scanMatrixSilent(dropped, subjects, 'verdict').length).toBeGreaterThan(0)
		expect(scanMatrixCases(dropped, cases, 'ruled').length).toBeGreaterThan(0)

		const mutated = replaceMatrixOutcome(authority, 'authority-1', 'verdict', 'deny')
		expect(scanMatrixCases(mutated, cases, 'ruled').length).toBeGreaterThan(0)

		const conflicted = appendMatrixConflict(authority, 'authority-1', 'verdict', 'deny')
		expect(scanMatrix(conflicted).length).toBeGreaterThan(0)

		const ungrounded = replaceMatrixWhy(
			replaceMatrixRow(authority, 'authority-2', (row) => ({ ...row, checks: [] })),
			'authority-2',
			'Raises allow to ask for a consequential tool without naming the column.',
		)
		expect(scanMatrixSpoken(ungrounded, AUTHORITY_RULE_SPOKEN).length).toBeGreaterThan(0)
	})
})

describe('authority table decision matrix', () => {
	const authorityTable = readMatrix(MATRIX_DIRECTORY, 'authorityTable')
	const cases = buildAuthorityTableCases(authorityTable)
	const subjects = cases.map((entry) => entry.subject)

	it('passes static conflict, spoken grounding, and idle-row scans', () => {
		expect(renderMatrixFindings(scanMatrix(authorityTable))).toBe('')
		expect(renderMatrixFindings(scanMatrixSpoken(authorityTable, AUTHORITY_TABLE_SPOKEN))).toBe('')
		expect(renderMatrixFindings(scanMatrixIdle(authorityTable, subjects))).toBe('')
	})

	it('matches live AuthorityTable and @orkestrel/reason engine evaluations without silent subjects', () => {
		expect(renderMatrixFindings(scanMatrixCases(authorityTable, cases, 'ruled'))).toBe('')
		for (const key of ['verdict', 'zone']) {
			expect(renderMatrixFindings(scanMatrixSilent(authorityTable, subjects, key))).toBe('')
		}
		const engine = createReason({ reasoners: [createLogicalReasoner()], bail: false })
		try {
			expect(
				renderMatrixFindings(scanMatrixReason(authorityTable, subjects, engine, 'ruled')),
			).toBe('')
		} finally {
			engine.destroy()
		}
	})

	it('detects planted row drops, outcome mutations, conflicts, ungrounded prose, idle rows, and engine parity mismatches', () => {
		const dropped = dropMatrixRow(authorityTable, 'authorityTable-1')
		expect(scanMatrixSilent(dropped, subjects, 'verdict').length).toBeGreaterThan(0)
		expect(scanMatrixCases(dropped, cases, 'ruled').length).toBeGreaterThan(0)

		const mutated = replaceMatrixOutcome(authorityTable, 'authorityTable-1', 'verdict', 'deny')
		expect(scanMatrixCases(mutated, cases, 'ruled').length).toBeGreaterThan(0)

		const conflicted = appendMatrixConflict(authorityTable, 'authorityTable-1', 'verdict', 'deny')
		expect(scanMatrix(conflicted).length).toBeGreaterThan(0)

		const ungrounded = replaceMatrixWhy(
			replaceMatrixRow(authorityTable, 'authorityTable-6', (row) => ({ ...row, checks: [] })),
			'authorityTable-6',
			'Denies untrusted tool calls without reading any condition column.',
		)
		expect(scanMatrixSpoken(ungrounded, AUTHORITY_TABLE_SPOKEN).length).toBeGreaterThan(0)

		const missingUntrusted = subjects.filter((subject) => subject.untrusted === false)
		expect(scanMatrixIdle(authorityTable, missingUntrusted).length).toBeGreaterThan(0)

		const emptyPremises = replaceMatrixRow(authorityTable, 'authorityTable-1', (row) => ({
			...row,
			checks: [],
		}))
		const engine = createReason({ reasoners: [createLogicalReasoner()], bail: false })
		try {
			expect(scanMatrixReason(emptyPremises, subjects, engine, 'ruled').length).toBeGreaterThan(0)
			expect(
				scanMatrixReason(
					authorityTable,
					subjects,
					{
						validate: (definition) => engine.validate(definition),
						reason: () => ({ reasoning: 'logical', rules: [] }),
					},
					'ruled',
				).length,
			).toBeGreaterThan(0)
		} finally {
			engine.destroy()
		}
	})
})

describe('funnel table decision matrix', () => {
	const funnelTable = readMatrix(MATRIX_DIRECTORY, 'funnelTable')
	const cases = buildFunnelTableCases()
	const subjects = cases.map((entry) => entry.subject)

	it('passes static conflict, spoken grounding, and idle-row scans', () => {
		expect(renderMatrixFindings(scanMatrix(funnelTable))).toBe('')
		expect(renderMatrixFindings(scanMatrixSpoken(funnelTable, FUNNEL_TABLE_SPOKEN))).toBe('')
		expect(renderMatrixFindings(scanMatrixIdle(funnelTable, subjects))).toBe('')
	})

	it('matches live FunnelTable and @orkestrel/reason evaluations without silent subjects', () => {
		expect(renderMatrixFindings(scanMatrixCases(funnelTable, cases, 'ruled'))).toBe('')
		expect(renderMatrixFindings(scanMatrixSilent(funnelTable, subjects, 'action'))).toBe('')
		const engine = createReason({ reasoners: [createLogicalReasoner()], bail: false })
		try {
			expect(renderMatrixFindings(scanMatrixReason(funnelTable, subjects, engine, 'ruled'))).toBe(
				'',
			)
		} finally {
			engine.destroy()
		}
	})

	it('detects planted row drops, outcome mutations, conflicts, ungrounded prose, and idle rows', () => {
		const dropped = dropMatrixRow(funnelTable, 'funnelTable-1')
		expect(scanMatrixSilent(dropped, subjects, 'action').length).toBeGreaterThan(0)
		expect(scanMatrixCases(dropped, cases, 'ruled').length).toBeGreaterThan(0)

		const mutated = replaceMatrixOutcome(funnelTable, 'funnelTable-7', 'action', 'defer')
		expect(scanMatrixCases(mutated, cases, 'ruled').length).toBeGreaterThan(0)

		const conflicted = appendMatrixConflict(funnelTable, 'funnelTable-6', 'action', 'abstain')
		expect(scanMatrix(conflicted).length).toBeGreaterThan(0)

		const ungrounded = replaceMatrixWhy(
			replaceMatrixRow(funnelTable, 'funnelTable-6', (row) => ({ ...row, checks: [] })),
			'funnelTable-6',
			'Returns answer unconditionally without naming phase or outcome.',
		)
		expect(scanMatrixSpoken(ungrounded, FUNNEL_TABLE_SPOKEN).length).toBeGreaterThan(0)

		const missingBefore = subjects.filter((subject) => subject.phase === 'after')
		expect(scanMatrixIdle(funnelTable, missingBefore).length).toBeGreaterThan(0)
	})
})

describe('agent lifecycle transition matrix', () => {
	const lifecycle = readMatrix(MATRIX_DIRECTORY, 'agent')

	it('satisfies state-event completeness, catalog coverage, and transition invariants', () => {
		expect(renderMatrixFindings(scanMatrix(lifecycle))).toBe('')
		expect(
			renderMatrixFindings(
				scanMatrixTransitions(lifecycle, {
					states: AGENT_LIFECYCLE_STATES,
					events: AGENT_LIFECYCLE_EVENTS,
					initial: AGENT_LIFECYCLE_INITIAL,
					terminal: AGENT_LIFECYCLE_TERMINAL,
				}),
			),
		).toBe('')
		expect(
			renderMatrixFindings(scanMatrixUnlisted(lifecycle, 'from', AGENT_LIFECYCLE_STATES)),
		).toBe('')
		expect(
			renderMatrixFindings(scanMatrixUnlisted(lifecycle, 'event', AGENT_LIFECYCLE_EVENTS)),
		).toBe('')
		expect(renderMatrixFindings(scanMatrixSpoken(lifecycle, AGENT_LIFECYCLE_SPOKEN))).toBe('')
	})

	it('matches every live Agent lifecycle transition and sequential scenario', async () => {
		const cases = await buildAgentLifecycleCases()
		const subjects = cases.map((entry) => entry.subject)
		expect(renderMatrixFindings(scanMatrixIdle(lifecycle, subjects))).toBe('')
		expect(renderMatrixFindings(scanMatrixCases(lifecycle, cases, 'ruled'))).toBe('')
		await executeScenarios(buildAgentLifecycleScenarios(), () => new AgentMatrixDriver())
	})

	it('detects planted transition drops, outcome mutations, row filtering, and unlisted catalogs', () => {
		const dropped = dropMatrixRow(lifecycle, 'agent-1')
		expect(
			scanMatrixTransitions(dropped, {
				states: AGENT_LIFECYCLE_STATES,
				events: AGENT_LIFECYCLE_EVENTS,
				initial: AGENT_LIFECYCLE_INITIAL,
				terminal: AGENT_LIFECYCLE_TERMINAL,
			}).length,
		).toBeGreaterThan(0)

		const mutated = replaceMatrixOutcome(lifecycle, 'agent-6', 'to', 'done')
		expect(
			scanMatrixTransitions(mutated, {
				states: AGENT_LIFECYCLE_STATES,
				events: AGENT_LIFECYCLE_EVENTS,
				initial: AGENT_LIFECYCLE_INITIAL,
				terminal: AGENT_LIFECYCLE_TERMINAL,
			}).length,
		).toBeGreaterThan(0)

		const filtered = filterMatrixRows(lifecycle, (row) => row.id !== 'agent-4')
		expect(
			scanMatrixTransitions(filtered, {
				states: AGENT_LIFECYCLE_STATES,
				events: AGENT_LIFECYCLE_EVENTS,
				initial: AGENT_LIFECYCLE_INITIAL,
				terminal: AGENT_LIFECYCLE_TERMINAL,
			}).length,
		).toBeGreaterThan(0)

		expect(
			scanMatrixUnlisted(lifecycle, 'from', [...AGENT_LIFECYCLE_STATES, 'orphan']).length,
		).toBeGreaterThan(0)
	})
})

describe('agent runtime dependency boundary', () => {
	it('declares zero higher-layer or domain runtime dependencies and detects planted violations', () => {
		const deps = readAgentRuntimeDependencies()
		expect(deps.length).toBeGreaterThan(0)
		expect(deps).toContain('@orkestrel/contract')
		expect(deps).toContain('@orkestrel/reason')
		expect(collectForbiddenDependencies(deps)).toEqual([])

		for (const forbidden of AGENT_FORBIDDEN_DEPENDENCIES) {
			expect(collectForbiddenDependencies([...deps, forbidden])).toEqual([forbidden])
		}
	})

	it('pins @orkestrel/reason imports to the adapter files and allowed names, detecting planted violations', () => {
		expect(scanAgentReasonImports()).toEqual([])

		const plantedFile = [
			{
				path: 'src/core/agents/Agent.ts',
				content: "import { createReason } from '@orkestrel/reason'\nvoid createReason\n",
			},
		]
		expect(scanAgentReasonImports(plantedFile).length).toBe(1)

		const plantedTypeOnlyValue = [
			{
				path: 'src/core/agents/compilers.ts',
				content: "import { createReason } from '@orkestrel/reason'\nvoid createReason\n",
			},
			{
				path: 'src/core/agents/types.ts',
				content:
					"import { isLogicalDefinition } from '@orkestrel/reason'\nvoid isLogicalDefinition\n",
			},
		]
		expect(scanAgentReasonImports(plantedTypeOnlyValue).length).toBe(2)

		const plantedUnlisted = [
			{
				path: 'src/core/agents/authorities/AuthorityTable.ts',
				content:
					"import { createSubjectDoor, type Subject } from '@orkestrel/reason'\nvoid createSubjectDoor\nexport type X = Subject\n",
			},
		]
		expect(scanAgentReasonImports(plantedUnlisted).length).toBe(2)

		const plantedDynamicAndReexport = [
			{
				path: 'src/core/agents/helpers.ts',
				content:
					"export * from '@orkestrel/reason'\nexport async function load() { return import('@orkestrel/reason') }\n",
			},
		]
		expect(scanAgentReasonImports(plantedDynamicAndReexport).length).toBe(2)

		const plantedBypasses = [
			{
				path: 'src/core/agents/helpers.ts',
				content: "import pkg from '@orkestrel/reason/package.json'\nvoid pkg\n",
			},
			{
				path: 'src/core/agents/types.ts',
				content: "export type Leak = import('@orkestrel/reason').Subject\n",
			},
			{
				path: 'src/core/agents/authorities/AuthorityTable.ts',
				content:
					"import eq = require('@orkestrel/reason')\nconst c = require('@orkestrel/reason')\nvoid eq\nvoid c\n",
			},
			{
				path: 'src/core/agents/helpers.ts',
				content: 'export async function loadTemplate() { return import(`@orkestrel/reason`) }\n',
			},
			{
				path: 'src/core/agents/types.ts',
				content: "declare module '@orkestrel/reason' { export const extra: number }\n",
			},
			{
				path: 'src/core/agents/authorities/AuthorityTable.ts',
				content:
					"import * as ns from '@orkestrel/reason'\nimport { createReason as r, type LogicalDefinition as LD } from '@orkestrel/reason'\nvoid ns\nvoid r\nexport type X = LD\n",
			},
			{
				path: 'src/core/agents/Agent.ts',
				content: 'export const broken = (\n',
			},
		]
		expect(scanAgentReasonImports(plantedBypasses).length).toBe(10)
	})
})

describe('agent TLA-ts concurrency specifications', () => {
	it('matches the tracked fixture directory 1:1 against AGENT_TLA_CASES', () => {
		expect(listTLASpecs(TLA_DIRECTORY)).toStrictEqual(AGENT_TLA_CASES.map((entry) => entry.name))
	})

	it.each(AGENT_TLA_CASES)(
		'passes static, citation, model-check, and mutant-control gates for $name',
		async (entry) => {
			const source = readTLASpec(TLA_DIRECTORY, entry.name)
			expect(renderTLAFindings(scanTLASource(entry.name, source))).toBe('')
			expect(renderTLAFindings(scanTLACitations(AGENT_ROOT, entry, source))).toBe('')
			const result = await scanTLA(tla, entry, source)
			expect(renderTLAFindings(result.findings)).toBe('')
			expect(result.distinct).toBeGreaterThan(0)
			expect(result.distinct).toBeLessThanOrEqual(entry.states)
		},
		30_000,
	)
})
