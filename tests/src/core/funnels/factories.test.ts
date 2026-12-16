import {
	FUNNEL_ROWS,
	Funnel,
	FunnelJudge,
	FunnelTable,
	compileFunnel,
	createFunnel,
	createFunnelJudge,
	createFunnelTable,
} from '@src/core'
import { describe, expect, it } from 'vitest'
import { createScriptedProvider } from '../../../setup.js'

describe('funnel factories', () => {
	it('constructs Funnel, FunnelJudge, and FunnelTable instances behind their core interfaces', () => {
		const table = createFunnelTable(compileFunnel(FUNNEL_ROWS))
		expect(table).toBeInstanceOf(FunnelTable)

		const provider = createScriptedProvider([{ content: 'ok' }], { model: 'm0' })
		const funnel = createFunnel({ stages: [{ provider }], fallback: 'none' })
		expect(funnel).toBeInstanceOf(Funnel)
		expect(funnel.name).toBe('funnel')

		const judge = createFunnelJudge({
			stages: [
				{
					judge: {
						id: 'j0',
						name: 'j0',
						model: 'm0',
						ask: async () => ({ model: 'm0', answers: {} }),
					},
				},
			],
		})
		expect(judge).toBeInstanceOf(FunnelJudge)
		expect(judge.name).toBe('funnel')
	})
})
