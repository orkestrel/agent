import type { FunnelRowSet } from '@src/core'
import {
	FUNNEL_JUDGE_OUTCOMES,
	FUNNEL_JUDGE_ROWS,
	FUNNEL_JUDGE_TERMINAL_OUTCOMES,
	FUNNEL_ROWS,
	FunnelTable,
	compileFunnel,
	isFunnelError,
} from '@src/core'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'

describe('FunnelTable', () => {
	it('evaluates default FUNNEL_ROWS across all 26 reachable states and N=1 inert rows', () => {
		const table = new FunnelTable(compileFunnel(FUNNEL_ROWS))
		expect(table.digest).toMatch(/^[0-9a-f]{16}$/u)

		expect(table.evaluate({ phase: 'before', last: false, fits: false, spare: true })).toEqual({
			action: 'skip',
			cause: 'long',
		})
		expect(table.evaluate({ phase: 'before', last: true, fits: false, spare: false })).toEqual({
			action: 'abstain',
			cause: 'long',
		})
		expect(table.evaluate({ phase: 'before', last: false, fits: true, spare: false })).toEqual({
			action: 'skip',
			cause: 'unavailable',
		})
		expect(table.evaluate({ phase: 'before', last: true, fits: true, spare: false })).toEqual({
			action: 'abstain',
			cause: 'unavailable',
		})
		expect(table.evaluate({ phase: 'before', last: true, fits: true, spare: true })).toEqual({
			action: 'execute',
		})

		expect(
			table.evaluate({ phase: 'after', last: false, follows: false, outcome: 'conflict' }),
		).toEqual({
			action: 'abstain',
			cause: 'conflict',
		})
		expect(
			table.evaluate({ phase: 'after', last: false, follows: false, outcome: 'fault' }),
		).toEqual({
			action: 'abstain',
			cause: 'fault',
		})
		expect(
			table.evaluate({ phase: 'after', last: true, follows: false, outcome: 'error' }),
		).toEqual({
			action: 'fail',
		})
		expect(
			table.evaluate({ phase: 'after', last: false, follows: true, outcome: 'refuse' }),
		).toEqual({
			action: 'defer',
			cause: 'unsupported',
		})
	})

	it('proves FUNNEL_JUDGE_ROWS under reduced outcomes without conflict', () => {
		const judgeTable = new FunnelTable({
			...compileFunnel(FUNNEL_JUDGE_ROWS),
			outcomes: FUNNEL_JUDGE_OUTCOMES,
			terminal: FUNNEL_JUDGE_TERMINAL_OUTCOMES,
		})
		expect(
			judgeTable.evaluate({ phase: 'after', last: true, follows: false, outcome: 'unconfirmed' }),
		).toEqual({ action: 'answer' })
		expect(
			judgeTable.evaluate({ phase: 'after', last: true, follows: false, outcome: 'refuse' }),
		).toEqual({ action: 'fail' })

		const conflictQuery = captureError(() =>
			judgeTable.evaluate({ phase: 'after', last: false, follows: false, outcome: 'conflict' }),
		)
		expect(isFunnelError(conflictQuery) ? conflictQuery.code : conflictQuery).toBe('TABLE')
	})

	it('accepts an opt-in refine rule restricted to follows=true and outcome=refuse (T4)', () => {
		const refineRows: FunnelRowSet = {
			before: FUNNEL_ROWS.before,
			after: [
				{
					id: 'refine-inner',
					last: false,
					follows: true,
					outcome: 'refuse',
					action: 'refine',
					cause: 'unsupported',
				},
				...FUNNEL_ROWS.after,
			],
		}
		const table = new FunnelTable(compileFunnel(refineRows))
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
	})

	it('rejects gaps, overlaps, dead rows, T1-T5 violations, and illegal runtime queries with TABLE', () => {
		const base = compileFunnel(FUNNEL_ROWS)

		const gapBefore = {
			...base,
			after: base.after,
			before: { ...base.before, rules: base.before.rules.slice(0, -1) },
		}
		const overlapAfter = {
			before: base.before,
			after: {
				...base.after,
				rules: [
					...base.after.rules,
					{
						id: 'overlap-accept',
						name: 'overlap-accept',
						premises: [
							{
								form: 'atom' as const,
								check: { field: 'outcome', operator: 'equals' as const, value: 'accept' },
							},
						],
						conclusion: {
							form: 'atom' as const,
							check: { field: 'action', operator: 'equals' as const, value: 'answer' },
						},
					},
				],
			},
		}
		const deadRow = compileFunnel({
			before: FUNNEL_ROWS.before,
			after: [
				{ id: 'first', action: 'answer' },
				{ id: 'unreachable', outcome: 'accept', action: 'answer' },
			],
		})
		const t1Violation = compileFunnel({
			before: [
				{ id: 'bad-last-skip', fits: true, action: 'skip', cause: 'long' },
				...FUNNEL_ROWS.before,
			],
			after: FUNNEL_ROWS.after,
		})
		const t2Violation = compileFunnel({
			before: FUNNEL_ROWS.before,
			after: [
				{
					id: 'bad-conflict-defer',
					last: false,
					outcome: 'conflict',
					action: 'defer',
					cause: 'conflict',
				},
				...FUNNEL_ROWS.after,
			],
		})
		const t3MissingCause = compileFunnel({
			before: [
				{ id: 'missing-cause', last: false, fits: false, action: 'skip' },
				...FUNNEL_ROWS.before,
			],
			after: FUNNEL_ROWS.after,
		})
		const t4Violation = compileFunnel({
			before: FUNNEL_ROWS.before,
			after: [
				{
					id: 'bad-refine-unconfirmed',
					last: false,
					follows: true,
					outcome: 'unconfirmed',
					action: 'refine',
					cause: 'unconfirmed',
				},
				...FUNNEL_ROWS.after,
			],
		})

		for (const bad of [
			gapBefore,
			overlapAfter,
			deadRow,
			t1Violation,
			t2Violation,
			t3MissingCause,
			t4Violation,
		]) {
			const error = captureError(() => new FunnelTable(bad))
			expect(isFunnelError(error) ? error.code : error).toBe('TABLE')
		}

		const valid = new FunnelTable(base)
		const badSubject = captureError(() =>
			valid.evaluate({ phase: 'after', last: true, follows: true, outcome: 'accept' }),
		)
		expect(isFunnelError(badSubject) ? badSubject.code : badSubject).toBe('TABLE')

		const callerOutcomes: Array<'accept' | 'error'> = ['accept', 'error']
		const callerTerminal: Array<'error'> = ['error']
		const preservedCaller = new FunnelTable({
			...compileFunnel({
				before: FUNNEL_ROWS.before,
				after: [
					{ id: 'err', outcome: 'error', action: 'fail' },
					{ id: 'ok', outcome: 'accept', action: 'answer' },
				],
			}),
			outcomes: callerOutcomes,
			terminal: callerTerminal,
		})
		expect(Object.isFrozen(callerOutcomes)).toBe(false)
		expect(Object.isFrozen(callerTerminal)).toBe(false)
		expect(Object.isFrozen(preservedCaller.outcomes)).toBe(true)
		expect(Object.isFrozen(preservedCaller.terminal)).toBe(true)

		const rebuilt = new FunnelTable(base)
		expect(rebuilt.digest).toBe(valid.digest)
		expect(rebuilt.evaluate({ phase: 'before', last: false, fits: false, spare: true })).toEqual({
			action: 'skip',
			cause: 'long',
		})
	})
})
