import type { FunnelRowSet } from '@src/core'
import { FUNNEL_ROWS, compileFunnel, isFunnelError } from '@src/core'
import { captureError, invokeUnchecked } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'

describe('compileFunnel', () => {
	it('compiles frozen mutually exclusive definitions from FUNNEL_ROWS with not premises', () => {
		const definitions = compileFunnel(FUNNEL_ROWS)
		expect(Object.isFrozen(definitions)).toBe(true)
		expect(Object.isFrozen(definitions.before)).toBe(true)
		expect(Object.isFrozen(definitions.after)).toBe(true)
		expect(definitions.before.rules.length).toBe(FUNNEL_ROWS.before.length)
		expect(definitions.after.rules.length).toBe(FUNNEL_ROWS.after.length)
		const secondBefore = definitions.before.rules[1]
		expect(
			secondBefore?.premises.some((expr) => expr.form === 'compound' && expr.operator === 'not'),
		).toBe(true)
	})

	it('supports outcome arrays and unconditional catch-all rows', () => {
		const rows: FunnelRowSet = {
			before: [{ id: 'always-execute', action: 'execute' }],
			after: [
				{ id: 'terminal', outcome: ['conflict', 'fault'], action: 'abstain', cause: 'fault' },
				{ id: 'rest', action: 'answer' },
			],
		}
		const compiled = compileFunnel(rows)
		expect(compiled.before.rules).toHaveLength(1)
		expect(compiled.after.rules).toHaveLength(2)
	})

	it('refuses non-object inputs, empty arrays, sparse arrays, duplicate ids, and malformed rows with TABLE', () => {
		const sparseBefore = [...FUNNEL_ROWS.before]
		delete sparseBefore[0]
		const sparseAfter = [...FUNNEL_ROWS.after]
		delete sparseAfter[1]

		const cases: readonly unknown[] = [
			'not-a-rowset',
			{ before: [], after: FUNNEL_ROWS.after },
			{ before: FUNNEL_ROWS.before, after: [] },
			{ before: sparseBefore, after: FUNNEL_ROWS.after },
			{ before: FUNNEL_ROWS.before, after: sparseAfter },
			{
				before: [
					{ id: 'dup', fits: false, last: false, action: 'skip', cause: 'long' },
					{ id: 'dup', fits: true, action: 'execute' },
				],
				after: FUNNEL_ROWS.after,
			},
			{
				before: FUNNEL_ROWS.before,
				after: [
					{ id: 'dup', outcome: 'accept', action: 'answer' },
					{ id: 'dup', outcome: 'error', action: 'fail' },
				],
			},
			{
				before: [{ id: '   ', action: 'execute' }],
				after: FUNNEL_ROWS.after,
			},
		]

		for (const candidate of cases) {
			const thrown = captureError(() => invokeUnchecked(undefined, compileFunnel, [candidate]))
			expect(isFunnelError(thrown) ? thrown.code : thrown).toBe('TABLE')
		}
	})
})
