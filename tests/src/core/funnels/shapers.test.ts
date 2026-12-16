import {
	funnelAfterRowShape,
	funnelBeforeRowShape,
	funnelRowSetShape,
	funnelVerdictShape,
} from '@src/core'
import { createContract } from '@orkestrel/contract'
import { describe, expect, it } from 'vitest'

describe('funnel shapes', () => {
	it('declares closed object shapes across rows and verdicts', () => {
		expect(createContract(funnelBeforeRowShape).schema.type).toBe('object')
		expect(createContract(funnelAfterRowShape).schema.type).toBe('object')
		expect(createContract(funnelRowSetShape).schema.type).toBe('object')
		expect(createContract(funnelVerdictShape).schema.type).toBe('object')
	})
})
