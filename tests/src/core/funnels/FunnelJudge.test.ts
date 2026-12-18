import type {
	FunnelFaultEvent,
	JudgeQuestion,
	JudgeRequest,
	JudgeResult,
	LedgerAgentInterface,
} from '@src/core'
import {
	FUNNEL_JUDGE_OUTCOMES,
	FUNNEL_JUDGE_ROWS,
	FunnelJudge,
	JudgeAbortError,
	JudgeError,
	compileFunnel,
	createFunnelTable,
	createLedger,
	createLedgerBand,
	isFunnelError,
	isJudgeAbortError,
	isJudgeError,
} from '@src/core'
import { createTokenBudget } from '@orkestrel/budget'
import { captureError, createRecorder, waitForAbort } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import {
	buildLedgerChoiceQuestion,
	buildLedgerOptions,
	createRecordingFunnelJudge,
	createScriptedProvider,
} from '../../../setup.js'

const NOUL_QUESTION: JudgeQuestion = Object.freeze({
	form: 'noul',
	instructions: 'Does this message apply?',
})

describe('FunnelJudge', () => {
	it('routes per-question across stages, accepts JSON object state, merges answers cleanly, and stamps composite model identity', async () => {
		const stage0Calls = createRecorder<readonly [request: JudgeRequest]>()
		const stage1Calls = createRecorder<readonly [request: JudgeRequest]>()

		const j0 = createRecordingFunnelJudge({
			id: 'j0',
			model: 'judge-16m',
			ask: async (request) => {
				stage0Calls.handler(request)
				return {
					model: 'judge-16m',
					answers: {
						q1: { form: 'noul', noul: 0.96 },
						q2: { form: 'noul', noul: 0.52 },
					},
					usage: { prompt: 12, completion: 2, total: 14 },
				}
			},
		})
		const j1 = createRecordingFunnelJudge({
			id: 'j1',
			model: 'judge-4b',
			ask: async (request) => {
				stage1Calls.handler(request)
				return {
					model: 'judge-4b',
					answers: {
						q2: { form: 'noul', noul: 0.88 },
						q3: { form: 'noul', noul: 0.91 },
					},
					usage: { prompt: 40, completion: 4, total: 44 },
				}
			},
		})

		const funnelJudge = new FunnelJudge({
			stages: [
				{
					judge: j0,
					window: 100,
					measure: (_state, question) =>
						question.form === 'noul' && question.instructions === 'Long?' ? 200 : 20,
					band: (_question, answer) =>
						answer.form === 'noul' && Math.abs(answer.noul - 0.5) < 0.2 ? 'unconfirmed' : 'accept',
				},
				{ judge: j1 },
			],
		})

		expect(funnelJudge.model).toMatch(/^judge-16m>judge-4b#[0-9a-f]{16}$/u)

		const result = await funnelJudge.ask(
			{
				state: { order: 'ORD-77', message: 'Customer updated order ORD-77 delivery window.' },
				questions: {
					q1: { form: 'noul', instructions: 'Short?' },
					q2: { form: 'noul', instructions: 'Borderline?' },
					q3: { form: 'noul', instructions: 'Long?' },
				},
			},
			new AbortController().signal,
		)

		expect(result.model).toBe(funnelJudge.model)
		expect(result.answers).toEqual({
			q1: { form: 'noul', noul: 0.96 },
			q2: { form: 'noul', noul: 0.88 },
			q3: { form: 'noul', noul: 0.91 },
		})
		expect(result.usage).toEqual({ prompt: 52, completion: 6, total: 58 })
		expect(Object.keys(stage0Calls.calls[0]?.[0].questions ?? {})).toEqual(['q1', 'q2'])
		expect(Object.keys(stage1Calls.calls[0]?.[0].questions ?? {})).toEqual(['q3', 'q2'])
	})

	it('maps last-stage long skips to QUESTION, budget exhaustion to EXHAUSTED, inner wire refusals cleanly, and band fault to FAULT without escalating', async () => {
		const finalCalls = createRecorder<readonly [request: JudgeRequest]>()
		const faults = createRecorder<readonly [event: FunnelFaultEvent]>()

		const innerRefusing = createRecordingFunnelJudge({
			id: 'j-ref',
			model: 'judge-16m',
			ask: async () => ({
				model: 'judge-16m',
				answers: {},
				refusals: { q1: { missing: ['context'] } },
			}),
		})
		const finalJudge = createRecordingFunnelJudge({
			id: 'jf',
			model: 'judge-4b',
			ask: async (request) => {
				finalCalls.handler(request)
				return { model: 'judge-4b', answers: { q1: { form: 'noul', noul: 0.9 } } }
			},
		})

		const escalatedRefusal = new FunnelJudge({
			stages: [{ judge: innerRefusing }, { judge: finalJudge }],
		})
		const resolvedAfterInnerRefusal = await escalatedRefusal.ask(
			{ state: 'state', questions: { q1: NOUL_QUESTION } },
			new AbortController().signal,
		)
		expect(resolvedAfterInnerRefusal.answers).toEqual({ q1: { form: 'noul', noul: 0.9 } })

		const preserveRefusalTable = createFunnelTable({
			...compileFunnel({
				before: FUNNEL_JUDGE_ROWS.before,
				after: FUNNEL_JUDGE_ROWS.after.map((row) =>
					row.id === 'fail-refuse' ? { ...row, action: 'answer' as const } : row,
				),
			}),
			outcomes: FUNNEL_JUDGE_OUTCOMES,
			terminal: ['fault'],
		})
		const finalSoftRefusal = new FunnelJudge({
			table: preserveRefusalTable,
			stages: [{ judge: innerRefusing }],
		})
		const softRefusalResult = await finalSoftRefusal.ask(
			{ state: 'state', questions: { q1: NOUL_QUESTION } },
			new AbortController().signal,
		)
		expect(softRefusalResult.refusals).toEqual({ q1: { missing: ['context'] } })

		const innerThrowsProtocol = createRecordingFunnelJudge({
			id: 'j-proto',
			model: 'judge-16m',
			ask: async () => {
				throw new JudgeError('PROTOCOL', 'malformed upstream wire body')
			},
		})
		const escalatedProtocol = new FunnelJudge({
			stages: [{ judge: innerThrowsProtocol }, { judge: finalJudge }],
			on: { fault: faults.handler },
		})
		const recoveredProtocol = await escalatedProtocol.ask(
			{ state: 'state', questions: { q1: NOUL_QUESTION } },
			new AbortController().signal,
		)
		expect(recoveredProtocol.answers).toEqual({ q1: { form: 'noul', noul: 0.9 } })
		expect(faults.calls[0]?.[0].source).toBe('stage')

		const longFinal = new FunnelJudge({
			stages: [{ judge: finalJudge, window: 10, measure: () => 50 }],
		})
		const longError = await longFinal
			.ask({ state: 'too long', questions: { q1: NOUL_QUESTION } }, new AbortController().signal)
			.catch((error: unknown) => error)
		expect(isJudgeError(longError) ? longError.code : longError).toBe('QUESTION')

		const exhaustedBudget = createTokenBudget({ max: 1 })
		exhaustedBudget.consume({ prompt: 1, completion: 1, total: 2 })
		const exhaustedFinal = new FunnelJudge({
			stages: [{ judge: finalJudge, budget: exhaustedBudget }],
		})
		const exhaustedError = await exhaustedFinal
			.ask({ state: 'state', questions: { q1: NOUL_QUESTION } }, new AbortController().signal)
			.catch((error: unknown) => error)
		expect(isFunnelError(exhaustedError) ? exhaustedError.code : exhaustedError).toBe('EXHAUSTED')

		const faultyStage = new FunnelJudge({
			stages: [
				{
					judge: finalJudge,
					band: () => {
						throw new Error('broken band')
					},
				},
				{ judge: finalJudge },
			],
			on: { fault: faults.handler },
		})
		const callsBeforeFault = finalCalls.calls.length
		const bandError = await faultyStage
			.ask({ state: 'state', questions: { q1: NOUL_QUESTION } }, new AbortController().signal)
			.catch((error: unknown) => error)
		expect(isFunnelError(bandError) ? bandError.code : bandError).toBe('FAULT')
		expect(finalCalls.calls).toHaveLength(callsBeforeFault + 1)
		expect(faults.calls[1]?.[0].source).toBe('band')
	})

	it('stamps composite model on JudgeAbortError partial and preserves completed-stage answers only', async () => {
		const controller = new AbortController()
		const j0 = createRecordingFunnelJudge({
			id: 'j0',
			model: 'judge-16m',
			ask: async () => ({
				model: 'judge-16m',
				answers: {
					q1: { form: 'noul', noul: 0.95 },
					q2: { form: 'noul', noul: 0.5 },
				},
				usage: { prompt: 5, completion: 1, total: 6 },
			}),
		})
		const j1 = createRecordingFunnelJudge({
			id: 'j1',
			model: 'judge-4b',
			ask: async (_request, signal) => {
				controller.abort(new Error('cancel stage 1'))
				await waitForAbort(signal)
				throw new JudgeAbortError({
					model: 'judge-4b',
					answers: { q2: { form: 'noul', noul: 0.9 } },
					usage: { prompt: 10, completion: 2, total: 12 },
				})
			},
		})
		const funnelJudge = new FunnelJudge({
			stages: [
				{
					judge: j0,
					band: (_q, answer) =>
						answer.form === 'noul' && answer.noul < 0.7 ? 'unconfirmed' : 'accept',
				},
				{ judge: j1 },
			],
		})

		const abortError = await funnelJudge
			.ask(
				{
					state: 'state',
					questions: {
						q1: { form: 'noul', instructions: 'A?' },
						q2: { form: 'noul', instructions: 'B?' },
					},
				},
				controller.signal,
			)
			.catch((error: unknown) => error)
		if (!isJudgeAbortError(abortError)) throw new Error('expected JudgeAbortError')
		expect(abortError.partial.model).toBe(funnelJudge.model)
		expect(abortError.partial.answers).toEqual({ q1: { form: 'noul', noul: 0.95 } })
		expect(abortError.partial.usage).toEqual({ prompt: 15, completion: 3, total: 18 })
	})

	it('integrates end to end with Ledger and Classifier, caching under composite model and honoring HOLD vs transient EXHAUSTED', async () => {
		const baseOptions = buildLedgerOptions({
			topics: [{ name: 'billing', criterion: 'Billing, charges, or refunds' }],
			lookups: [],
		})
		const s0Calls = createRecorder<readonly [request: JudgeRequest]>()
		const s1Calls = createRecorder<readonly [request: JudgeRequest]>()

		const judge16m = createRecordingFunnelJudge({
			id: 'j16m',
			model: 'tiny-16m',
			ask: async (request) => {
				s0Calls.handler(request)
				const answers: Record<string, JudgeResult['answers'][string]> = Object.fromEntries(
					Object.entries(request.questions).map(([id, question]) => [
						id,
						question.form === 'choice'
							? {
									form: 'choice',
									probabilities: {
										fact: 0.55,
										rule: 0.05,
										correction: 0.05,
										request: 0.25,
										opinion: 0.05,
										chatter: 0.03,
										distractor: 0.02,
									},
								}
							: { form: 'noul', noul: 0.95 },
					]),
				)
				return { model: 'tiny-16m', answers, usage: { prompt: 8, completion: 1, total: 9 } }
			},
		})
		const judge4b = createRecordingFunnelJudge({
			id: 'j4b',
			model: 'strong-4b',
			ask: async (request) => {
				s1Calls.handler(request)
				const answers: Record<string, JudgeResult['answers'][string]> = Object.fromEntries(
					Object.entries(request.questions).map(([id, question]) => [
						id,
						question.form === 'choice'
							? {
									form: 'choice',
									probabilities: {
										fact: 0.92,
										rule: 0.02,
										correction: 0.01,
										request: 0.02,
										opinion: 0.01,
										chatter: 0.01,
										distractor: 0.01,
									},
								}
							: { form: 'noul', noul: 0.92 },
					]),
				)
				return { model: 'strong-4b', answers, usage: { prompt: 30, completion: 2, total: 32 } }
			},
		})

		const funnelJudge = new FunnelJudge({
			stages: [
				{
					judge: judge16m,
					band: createLedgerBand({ thresholds: baseOptions.thresholds, margin: 0.15 }),
				},
				{ judge: judge4b },
			],
		})
		const ledger = createLedger(
			createScriptedProvider(
				[
					{ content: 'Done.', usage: { prompt: 20, completion: 5, total: 25 } },
					{ content: 'Calibrate', usage: { prompt: 25, completion: 2, total: 27 } },
					{ content: 'Done.', usage: { prompt: 20, completion: 5, total: 25 } },
					{ content: 'Done again.', usage: { prompt: 20, completion: 5, total: 25 } },
				],
				{ model: '4b' },
			),
			{
				...baseOptions,
				gauge: { scale: 1, overhead: 0 },
				judge: funnelJudge,
			},
		)
		const agentTypeCheck: LedgerAgentInterface = ledger.agent
		void agentTypeCheck

		await ledger.respond('Order ORD-10 was billed $50.')
		expect(s0Calls.calls.length + s1Calls.calls.length).toBeGreaterThan(0)
		expect(s1Calls.calls.length).toBeGreaterThan(0)
		expect(
			ledger.conversation.judgments
				.judgments()
				.every((judgment) => judgment.model === funnelJudge.model),
		).toBe(true)

		// Snapshot hydrate with identical FunnelJudge reuses cached judgments for existing messages.
		const snapshot = ledger.snapshot()
		const rehydrated = createLedger(
			createScriptedProvider([{ content: 'Cached reply.' }], { model: '4b' }),
			{
				...baseOptions,
				gauge: { scale: 1, overhead: 0 },
				judge: funnelJudge,
				snapshot,
			},
		)
		const beforeSecond = s0Calls.calls.length + s1Calls.calls.length
		expect(rehydrated.conversation.judgments.judgments().length).toBeGreaterThan(0)
		expect(beforeSecond).toBeGreaterThan(0)

		// Inner QUESTION escalates cleanly; final QUESTION creates a persisted HOLD judgment without failing respond.
		const innerQuestionJudge = new FunnelJudge({
			stages: [
				{
					judge: createRecordingFunnelJudge({
						id: 'j16-q',
						model: 'tiny-16m',
						ask: async () => {
							throw new JudgeError('QUESTION', 'too complex for 16m')
						},
					}),
				},
				{
					judge: createRecordingFunnelJudge({
						id: 'j4b-q',
						model: 'strong-4b',
						ask: async () => {
							throw new JudgeError('QUESTION', 'final refuse')
						},
					}),
				},
			],
		})
		const holdLedger = createLedger(
			createScriptedProvider([{ content: 'Proceeded.' }], { model: '4b' }),
			{
				...baseOptions,
				gauge: { scale: 1, overhead: 0 },
				judge: innerQuestionJudge,
			},
		)
		await holdLedger.respond('Held statement.')
		expect(
			holdLedger.conversation.judgments
				.judgments()
				.some((judgment) => judgment.refusal !== undefined),
		).toBe(true)

		// Transient EXHAUSTED budget rejects respond without writing a permanent refusal HOLD.
		const exhaustedBudget = createTokenBudget({ max: 1 })
		exhaustedBudget.consume({ prompt: 1, completion: 1, total: 2 })
		const transientLedger = createLedger(
			createScriptedProvider([{ content: 'Unused.' }], { model: '4b' }),
			{
				...baseOptions,
				gauge: { scale: 1, overhead: 0 },
				judge: new FunnelJudge({ stages: [{ judge: judge4b, budget: exhaustedBudget }] }),
			},
		)
		const transientFailure = await transientLedger
			.respond('New statement for retry.')
			.catch((error: unknown) => error)
		expect(isFunnelError(transientFailure) ? transientFailure.code : transientFailure).toBe(
			'EXHAUSTED',
		)
		expect(
			transientLedger.conversation.judgments
				.judgments()
				.some((judgment) => judgment.refusal !== undefined),
		).toBe(false)
		expect(buildLedgerChoiceQuestion().form).toBe('choice')

		const sparseStages: Array<{ readonly judge: typeof judge4b }> = []
		sparseStages[1] = { judge: judge4b }
		const sparseError = captureError(() => new FunnelJudge({ stages: sparseStages }))
		expect(isFunnelError(sparseError) ? sparseError.code : sparseError).toBe('STAGES')
	})

	it('escalates inner JudgeAbortError, rejects terminal refuse with QUESTION, clones object state, and isolates malformed stage results', async () => {
		const terminalRefuseJudge = new FunnelJudge({
			stages: [
				{
					judge: createRecordingFunnelJudge({
						id: 'j-refuse',
						model: 'j0',
						ask: async () => ({
							model: 'j0',
							answers: {},
							refusals: { q1: { missing: ['context'] } },
						}),
					}),
				},
			],
		})
		const terminalRefuseErr = await terminalRefuseJudge
			.ask({ state: 'S', questions: { q1: NOUL_QUESTION } }, new AbortController().signal)
			.catch((error: unknown) => error)
		expect(isJudgeError(terminalRefuseErr) ? terminalRefuseErr.code : terminalRefuseErr).toBe(
			'QUESTION',
		)

		const innerBudget = createTokenBudget({ max: 100 })
		const innerAbortJudge = new FunnelJudge({
			stages: [
				{
					judge: createRecordingFunnelJudge({
						id: 'j-inner-abort',
						model: 'j0',
						ask: async () => {
							throw new JudgeAbortError({
								model: 'j0',
								answers: {},
								usage: { prompt: 8, completion: 2, total: 10 },
							})
						},
					}),
					budget: innerBudget,
				},
				{
					judge: createRecordingFunnelJudge({
						id: 'j-fallback',
						model: 'j1',
						ask: async () => ({
							model: 'j1',
							answers: { q1: { form: 'noul', noul: 0.9 } },
							usage: { prompt: 12, completion: 3, total: 15 },
						}),
					}),
				},
			],
		})
		const innerAbortRes = await innerAbortJudge.ask(
			{ state: 'S', questions: { q1: NOUL_QUESTION } },
			new AbortController().signal,
		)
		expect(innerAbortRes.answers['q1']).toEqual({ form: 'noul', noul: 0.9 })
		expect(innerAbortRes.usage).toEqual({ prompt: 20, completion: 5, total: 25 })
		expect(innerBudget.consumed).toBe(2)

		const mutableState: { topic: string } = { topic: 'refund' }
		const seenStates: unknown[] = []
		const isolationJudge = new FunnelJudge({
			stages: [
				{
					judge: createRecordingFunnelJudge({
						id: 'j-bad-answer',
						model: 'j0',
						ask: async (request) => {
							seenStates.push(request.state)
							mutableState.topic = 'tampered'
							return {
								model: 'j0',
								answers: { q1: { form: 'noul', noul: Number.NaN } },
							}
						},
					}),
				},
				{
					judge: createRecordingFunnelJudge({
						id: 'j-clean',
						model: 'j1',
						ask: async (request) => {
							seenStates.push(request.state)
							return {
								model: 'j1',
								answers: { q1: { form: 'noul', noul: 0.85 } },
							}
						},
					}),
				},
			],
		})
		const isolatedRes = await isolationJudge.ask(
			{ state: mutableState, questions: { q1: NOUL_QUESTION } },
			new AbortController().signal,
		)
		expect(isolatedRes.answers['q1']).toEqual({ form: 'noul', noul: 0.85 })
		expect(seenStates).toEqual([{ topic: 'refund' }, { topic: 'refund' }])

		const lateBudget = createTokenBudget({ max: 100 })
		const lateController = new AbortController()
		const lateJudge = new FunnelJudge({
			stages: [
				{
					judge: createRecordingFunnelJudge({
						id: 'j-late-0',
						model: 'j0',
						ask: async () => ({
							model: 'j0',
							answers: { q1: { form: 'noul', noul: 0.9 } },
							usage: { prompt: 5, completion: 1, total: 6 },
						}),
					}),
				},
				{
					judge: createRecordingFunnelJudge({
						id: 'j-late-1',
						model: 'j1',
						ask: async () => {
							lateController.abort('late')
							return {
								model: 'j1',
								answers: { q2: { form: 'noul', noul: 0.9 } },
								usage: { prompt: 11, completion: 4, total: 15 },
							}
						},
					}),
					budget: lateBudget,
				},
			],
		})
		const lateErr = await lateJudge
			.ask(
				{ state: 'S', questions: { q1: NOUL_QUESTION, q2: NOUL_QUESTION } },
				lateController.signal,
			)
			.catch((error: unknown) => error)
		if (!isJudgeAbortError(lateErr)) throw new Error('expected JudgeAbortError on late abort')
		expect(lateErr.partial.usage).toEqual({ prompt: 16, completion: 5, total: 21 })
		expect(lateBudget.consumed).toBe(4)
	})

	it('reuses the warm default judge table across instances while preserving custom table overrides', async () => {
		const stages = [
			{
				judge: createRecordingFunnelJudge({
					id: 'j-def-0',
					model: 'j0',
					ask: async () => ({ model: 'j0', answers: { q1: { form: 'noul', noul: 0.5 } } }),
				}),
				band: createLedgerBand({ thresholds: buildLedgerOptions().thresholds, margin: 0.1 }),
			},
			{
				judge: createRecordingFunnelJudge({
					id: 'j-def-1',
					model: 'j1',
					ask: async () => ({ model: 'j1', answers: { q1: { form: 'noul', noul: 0.9 } } }),
				}),
			},
		]
		const first = new FunnelJudge({ stages })
		const second = new FunnelJudge({ stages })
		expect(first.model).toBe(second.model)

		const customTable = createFunnelTable({
			...compileFunnel(FUNNEL_JUDGE_ROWS),
			outcomes: FUNNEL_JUDGE_OUTCOMES,
			terminal: ['fault', 'accept'],
		})
		const custom = new FunnelJudge({ stages, table: customTable })
		expect(custom.model).not.toBe(first.model)

		const req: JudgeRequest = { state: 'S', questions: { q1: NOUL_QUESTION } }
		expect((await first.ask(req, new AbortController().signal)).answers['q1']).toEqual({
			form: 'noul',
			noul: 0.9,
		})
		expect((await second.ask(req, new AbortController().signal)).answers['q1']).toEqual({
			form: 'noul',
			noul: 0.9,
		})
	})
})
