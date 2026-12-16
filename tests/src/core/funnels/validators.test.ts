import {
	FUNNEL_ACTIONS,
	FUNNEL_AFTER_ACTIONS,
	FUNNEL_BAND_VERDICTS,
	FUNNEL_BEFORE_ACTIONS,
	FUNNEL_CAUSES,
	FUNNEL_OUTCOMES,
	FUNNEL_ROWS,
	compileFunnel,
	createFunnelTable,
	isFunnelAction,
	isFunnelAfterAction,
	isFunnelBandVerdict,
	isFunnelBeforeAction,
	isFunnelCause,
	isFunnelDecision,
	isFunnelOutcome,
	isFunnelTable,
	isFunnelVerdict,
} from '@src/core'
import { createHostileValues } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'

describe('funnel validators', () => {
	it('accepts declared enum members and well-formed decisions, verdicts, and tables', () => {
		for (const outcome of FUNNEL_OUTCOMES) expect(isFunnelOutcome(outcome)).toBe(true)
		for (const cause of FUNNEL_CAUSES) expect(isFunnelCause(cause)).toBe(true)
		for (const action of FUNNEL_BEFORE_ACTIONS) expect(isFunnelBeforeAction(action)).toBe(true)
		for (const action of FUNNEL_AFTER_ACTIONS) expect(isFunnelAfterAction(action)).toBe(true)
		for (const action of FUNNEL_ACTIONS) expect(isFunnelAction(action)).toBe(true)
		for (const verdict of FUNNEL_BAND_VERDICTS) expect(isFunnelBandVerdict(verdict)).toBe(true)

		expect(isFunnelDecision({ action: 'answer' })).toBe(true)
		expect(isFunnelDecision({ action: 'skip', cause: 'long' })).toBe(true)
		expect(isFunnelVerdict({ verdict: 'accept' })).toBe(true)
		expect(isFunnelVerdict({ verdict: 'conflict', content: 'Contradictory source records.' })).toBe(
			true,
		)
		expect(isFunnelTable(createFunnelTable(compileFunnel(FUNNEL_ROWS)))).toBe(true)
	})

	it('refuses off-shape values, blank conflicts, own undefined optional keys, and hostile inputs', () => {
		expect(isFunnelOutcome('other')).toBe(false)
		expect(isFunnelCause('other')).toBe(false)
		expect(isFunnelBeforeAction('answer')).toBe(false)
		expect(isFunnelAfterAction('execute')).toBe(false)
		expect(isFunnelAction('cancel')).toBe(false)
		expect(isFunnelBandVerdict('conflict')).toBe(false)
		expect(isFunnelDecision({ action: 'answer', cause: undefined })).toBe(false)
		expect(isFunnelDecision({ action: 'answer', extra: 1 })).toBe(false)
		expect(isFunnelVerdict({ verdict: 'conflict' })).toBe(false)
		expect(isFunnelVerdict({ verdict: 'conflict', content: '   ' })).toBe(false)
		expect(isFunnelVerdict({ verdict: 'refuse', findings: [''] })).toBe(false)
		expect(isFunnelTable({ digest: '', outcomes: [], terminal: [], evaluate: () => ({}) })).toBe(
			false,
		)

		for (const hostile of createHostileValues()) {
			expect(isFunnelDecision(hostile)).toBe(false)
			expect(isFunnelVerdict(hostile)).toBe(false)
			expect(isFunnelTable(hostile)).toBe(false)
		}
	})
})
