import type { FunnelRowSet, Message } from '@src/core'
import {
	FUNNEL_OUTCOMES,
	FUNNEL_ROWS,
	compileFunnel,
	computeFunnelDigest,
	computeFunnelStep,
	computeLiveStages,
	computeStageFit,
	createFunnelTable,
	isFunnelError,
	readJudgeModel,
	requireStageModel,
	ruleToFunnelDecision,
	scanFunnelTable,
	validateFunnelHandoff,
} from '@src/core'
import { isContractError } from '@orkestrel/contract'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import { createThrowingModelJudge } from '../../../setup.js'

describe('funnel helpers', () => {
	it('scans valid compiled tables cleanly and flags structural defects', () => {
		const compiled = compileFunnel(FUNNEL_ROWS)
		expect(scanFunnelTable(compiled.before, 'before', FUNNEL_OUTCOMES)).toEqual([])
		expect(scanFunnelTable(compiled.after, 'after', FUNNEL_OUTCOMES)).toEqual([])

		const withUnknownField = {
			...compiled.before,
			rules: [
				{
					id: 'bad-field',
					name: 'bad-field',
					premises: [
						{
							form: 'atom' as const,
							check: { field: 'follows', operator: 'equals' as const, value: true },
						},
					],
					conclusion: {
						form: 'atom' as const,
						check: { field: 'action', operator: 'equals' as const, value: 'execute' },
					},
				},
			],
		}
		expect(scanFunnelTable(withUnknownField, 'before', FUNNEL_OUTCOMES).length).toBeGreaterThan(0)

		const disabledRule = {
			...compiled.before,
			rules: compiled.before.rules.map((rule, index) =>
				index === 0 ? { ...rule, enabled: false } : rule,
			),
		}
		expect(scanFunnelTable(disabledRule, 'before', FUNNEL_OUTCOMES).length).toBeGreaterThan(0)
	})

	it('projects rules, computes derived steps, and computes canonical digests', () => {
		const compiled = compileFunnel(FUNNEL_ROWS)
		const table = createFunnelTable(compiled)
		const firstRule = compiled.before.rules[0]
		if (firstRule === undefined) throw new Error('expected first before rule')
		expect(ruleToFunnelDecision(firstRule)).toEqual({ action: 'skip', cause: 'long' })

		expect(
			computeFunnelStep(table, { phase: 'before', last: false, fits: false, spare: true }),
		).toEqual({
			decision: { action: 'skip', cause: 'long' },
			advances: true,
			terminal: false,
		})
		expect(
			computeFunnelStep(table, {
				phase: 'after',
				last: false,
				follows: false,
				outcome: 'accept',
			}),
		).toEqual({
			decision: { action: 'answer' },
			advances: false,
			terminal: true,
		})

		const digestA = computeFunnelDigest({ stages: ['a', 'b'], gated: false })
		const digestB = computeFunnelDigest({ gated: false, stages: ['a', 'b'] })
		const digestC = computeFunnelDigest({ stages: ['a', 'c'], gated: false })
		expect(digestA).toBe(digestB)
		expect(digestA).not.toBe(digestC)
	})

	it('derives live streaming eligibility per stage from tables and gate presence', () => {
		const table = createFunnelTable(compileFunnel(FUNNEL_ROWS))
		expect(computeLiveStages([table, table], [false, false], false)).toEqual([false, true])
		expect(computeLiveStages([table, table], [false, false], true)).toEqual([false, false])

		const strictLastRows: FunnelRowSet = {
			before: [{ id: 'go', action: 'execute' }],
			after: [
				{ id: 'inner-err', last: false, outcome: 'error', action: 'defer', cause: 'error' },
				{ id: 'inner-rest', last: false, action: 'answer' },
				{ id: 'final', last: true, outcome: 'error', action: 'fail' },
				{ id: 'final-ok', last: true, action: 'answer' },
			],
		}
		const liveFinalTable = createFunnelTable(compileFunnel(strictLastRows))
		expect(computeLiveStages([liveFinalTable, liveFinalTable], [false, false], false)).toEqual([
			false,
			true,
		])
		expect(computeLiveStages([liveFinalTable, liveFinalTable], [false, false], true)).toEqual([
			false,
			false,
		])

		const answerOnErrorTable = createFunnelTable(
			compileFunnel({
				before: [{ id: 'go', action: 'execute' }],
				after: [{ id: 'all', action: 'answer' }],
			}),
		)
		expect(computeLiveStages([answerOnErrorTable], [false], false)).toEqual([false])
	})

	it('enforces append-only user-role zero-leak fit guardrails in validateFunnelHandoff', () => {
		const original: readonly Message[] = [{ id: 'u1', role: 'user', content: 'Question?' }]
		const valid = [...original, { id: 'h1', role: 'user' as const, content: 'Draft: X' }]
		expect(validateFunnelHandoff(original, valid, 100, () => 20)).toEqual(valid)

		const replaced = [{ id: 'u1', role: 'user' as const, content: 'Edited' }, valid[1]]
		expect(validateFunnelHandoff(original, replaced)).toBeUndefined()

		const assistantRole = [...original, { id: 'h1', role: 'assistant' as const, content: 'Draft' }]
		expect(validateFunnelHandoff(original, assistantRole)).toBeUndefined()

		const leakedThinking = [
			...original,
			{ id: 'h1', role: 'user' as const, content: 'Draft', thinking: 'chain' },
		]
		expect(validateFunnelHandoff(original, leakedThinking)).toBeUndefined()

		const leakedCalls = [
			...original,
			{
				id: 'h1',
				role: 'user' as const,
				content: 'Draft',
				calls: [{ id: 'c1', name: 'tool', arguments: {} }],
			},
		]
		expect(validateFunnelHandoff(original, leakedCalls)).toBeUndefined()

		const duplicateId = [...original, { id: 'u1', role: 'user' as const, content: 'Draft' }]
		expect(validateFunnelHandoff(original, duplicateId)).toBeUndefined()

		const overflow = validateFunnelHandoff(original, valid, 10, () => 25)
		expect(overflow).toBeUndefined()

		const measureThrows = validateFunnelHandoff(original, valid, 10, () => {
			throw new Error('token failure')
		})
		expect(measureThrows).toBeUndefined()
	})

	it('rejects empty or separator-bearing stage models and reports safe fit errors', () => {
		expect(requireStageModel('qwen3.5:4b', 'Funnel', 0)).toBe('qwen3.5:4b')
		for (const bad of ['', 'a>b', 'a#b', 42]) {
			const error = captureError(() => requireStageModel(bad, 'Funnel', 1))
			expect(isContractError(error) ? error.code : error).toBe('placement')
		}

		expect(
			readJudgeModel(
				{
					id: 'j',
					name: 's1',
					model: 'system1',
					ask: async () => ({ model: 'system1', answers: {} }),
				},
				0,
			),
		).toBe('system1')
		const throwingJudgeError = captureError(() => readJudgeModel(createThrowingModelJudge(), 0))
		expect(isContractError(throwingJudgeError) ? throwingJudgeError.code : throwingJudgeError).toBe(
			'placement',
		)

		expect(computeStageFit(() => 50, 100)).toEqual({ fits: true })
		expect(computeStageFit(() => 150, 100)).toEqual({ fits: false })
		const failedFit = computeStageFit(() => Number.NaN, 100)
		expect(failedFit.fits).toBe(false)
		expect(isFunnelError(failedFit.error)).toBe(true)
	})
})
