import {
	appendMatrixConflict,
	collectMatrixOwed,
	dropMatrixRow,
	executeScenarios,
	filterMatrixRows,
	renderMatrixFindings,
	renderMatrixOwed,
	replaceMatrixOutcome,
	replaceMatrixRow,
	replaceMatrixWhy,
	scanMatrix,
	scanMatrixCases,
	scanMatrixIdle,
	scanMatrixSilent,
	scanMatrixSpoken,
	scanMatrixTransitions,
	scanMatrixUnlisted,
} from '@orkestrel/test'
import { listMatrices, readMatrices, readMatrix } from '@orkestrel/test/server'
import { describe, expect, it } from 'vitest'
import {
	AGENT_LIFECYCLE_EVENTS,
	AGENT_LIFECYCLE_INITIAL,
	AGENT_LIFECYCLE_SPOKEN,
	AGENT_LIFECYCLE_STATES,
	AGENT_LIFECYCLE_TERMINAL,
	AUTHORITY_RULE_SPOKEN,
	AgentMatrixDriver,
	buildAgentLifecycleCases,
	buildAgentLifecycleScenarios,
	buildAuthorityDecisionCases,
} from './setup.js'
import {
	AGENT_FORBIDDEN_DEPENDENCIES,
	collectForbiddenDependencies,
	readAgentRuntimeDependencies,
	resolveAgentMatrixDirectory,
	scanAgentReasonImports,
} from './setupServer.js'

const MATRIX_DIRECTORY = resolveAgentMatrixDirectory()

describe('agent matrix inventory', () => {
	it('discovers and parses every tracked matrix with zero static or owed findings', () => {
		expect(listMatrices(MATRIX_DIRECTORY)).toStrictEqual(['agent', 'authority'])
		const matrices = readMatrices(MATRIX_DIRECTORY)
		expect(matrices.map((matrix) => matrix.scope)).toStrictEqual(['agent', 'authority'])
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
				path: 'src/core/agents/Agent.ts',
				content: 'export const broken = (\n',
			},
		]
		expect(scanAgentReasonImports(plantedBypasses).length).toBe(7)
	})
})
