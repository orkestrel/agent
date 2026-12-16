import {
	FUNNEL_ROWS,
	funnelAfterRowContract,
	funnelBeforeRowContract,
	funnelRowSetContract,
	funnelVerdictContract,
} from '@src/core'
import { describe, expect, it } from 'vitest'

describe('funnel contracts', () => {
	it('validates default row entries and well-formed gate verdicts', () => {
		for (const row of FUNNEL_ROWS.before) {
			expect(funnelBeforeRowContract.is(row)).toBe(true)
		}
		for (const row of FUNNEL_ROWS.after) {
			expect(funnelAfterRowContract.is(row)).toBe(true)
		}
		expect(funnelRowSetContract.is(FUNNEL_ROWS)).toBe(true)
		expect(
			funnelVerdictContract.is({
				verdict: 'refuse',
				findings: ['missing invoice field'],
			}),
		).toBe(true)
	})

	it('refuses padded ids, empty outcome lists, invalid verdicts, and empty findings', () => {
		expect(funnelBeforeRowContract.is({ id: ' padded ', action: 'execute' })).toBe(false)
		expect(funnelAfterRowContract.is({ id: 'bad', outcome: [], action: 'answer' })).toBe(false)
		expect(funnelRowSetContract.is({ before: [], after: FUNNEL_ROWS.after })).toBe(false)
		expect(funnelVerdictContract.is({ verdict: 'conflict', findings: [''] })).toBe(false)
		expect(funnelVerdictContract.is({ verdict: 'unknown' })).toBe(false)
	})
})
