import type {
	FunnelDraft,
	FunnelFaultEvent,
	FunnelRowSet,
	FunnelStageEvent,
	Message,
	ProviderDelta,
	ProviderResult,
	ProviderStreamOptions,
} from '@src/core'
import {
	FUNNEL_ROWS,
	Funnel,
	LEDGER_QUESTIONS,
	ProviderAbortError,
	compileFunnel,
	createAgent,
	createAuthority,
	createFunnelJudge,
	createFunnelTable,
	createLedger,
	createLedgerBand,
	isFunnelError,
	isProviderAbortError,
} from '@src/core'
import { createTokenBudget } from '@orkestrel/budget'
import { isContractError } from '@orkestrel/contract'
import { captureError, createRecorder, waitForAbort } from '@orkestrel/test'
import { createTool, createToolManager } from '@orkestrel/tool'
import { describe, expect, it } from 'vitest'
import {
	LEDGER_DESK_THRESHOLDS,
	appendAssistantFunnelDraft,
	appendUserFunnelDraft,
	createEmptyLedgerLookup,
	createGuideLedgerJudge,
	createRecordingFunnelGate,
	createRecordingFunnelJudge,
	createRecordingFunnelProvider,
	createReturnFailingStream,
	createScriptedProvider,
	drainFunnelStream,
	runRandomizedFunnelTrial,
} from '../../../setup.js'

const BASE_MESSAGES: readonly Message[] = Object.freeze([
	{ id: 'u1', role: 'user', content: 'Summarize invoice 42.' },
])

const OPT_IN_REFINE_ROWS: FunnelRowSet = Object.freeze({
	before: FUNNEL_ROWS.before,
	after: Object.freeze([
		Object.freeze({
			id: 'refine-inner',
			last: false,
			follows: true,
			outcome: 'refuse',
			action: 'refine',
			cause: 'unsupported',
		}),
		...FUNNEL_ROWS.after,
	]),
})

const TEST_SCHEMA = Object.freeze({
	type: 'object',
	properties: { answer: { type: 'string' } },
	required: ['answer'],
})

describe('Funnel', () => {
	it('preserves N=1 ungated result identically apart from composite model identity and live streams', async () => {
		const single = createScriptedProvider(
			[
				{
					content: 'exact answer',
					thinking: 'reason',
					truncated: true,
					usage: { prompt: 3, completion: 4, total: 7 },
				},
			],
			{ model: 'qwen3.5:4b' },
		)
		const stageEvents = createRecorder<readonly [event: FunnelStageEvent]>()
		const receivedOptions: Array<ProviderStreamOptions | undefined> = []
		const wrapped = createRecordingFunnelProvider({
			id: 'single',
			model: 'qwen3.5:4b',
			onCall: (_messages, callOptions) => receivedOptions.push(callOptions),
			generate: (messages, signal, callOptions) =>
				single.generate(messages, signal, undefined, callOptions),
			streamDeltas: () => [
				{ channel: 'thinking', text: 'reason' },
				{ channel: 'content', text: 'exact answer' },
			],
		})
		const funnel = new Funnel({
			stages: [{ provider: wrapped }],
			fallback: 'abstained',
			on: { stage: stageEvents.handler },
		})

		expect(funnel.model).toMatch(/^qwen3\.5:4b#[0-9a-f]{16}$/u)
		expect(funnel.model).not.toBe('qwen3.5:4b')
		expect(funnel.replay).toBe('none')

		const { deltas, result } = await drainFunnelStream(
			funnel.stream(BASE_MESSAGES, new AbortController().signal, undefined, { think: true }),
		)

		expect(deltas).toEqual([
			{ channel: 'thinking', text: 'reason' },
			{ channel: 'content', text: 'exact answer' },
		])
		expect(result).toEqual({
			content: 'exact answer',
			thinking: 'reason',
			truncated: true,
			usage: { prompt: 3, completion: 4, total: 7 },
		})
		expect(receivedOptions[0]).toEqual({ think: true })
		expect(stageEvents.calls).toHaveLength(1)
		expect(stageEvents.calls[0]?.[0].action).toBe('answer')
		expect(stageEvents.calls[0]?.[0].outcome).toBe('accept')
	})

	it('derives deterministic composite model across instances and refuses > or # in stage models', () => {
		const s0 = createScriptedProvider([], { model: 'micro-16m' })
		const s1 = createScriptedProvider([], { model: 'qwen3.5:4b' })
		const first = new Funnel({ stages: [{ provider: s0 }, { provider: s1 }], fallback: 'none' })
		const second = new Funnel({
			stages: [{ provider: s0 }, { provider: s1 }],
			fallback: 'different-fallback',
		})
		const changed = new Funnel({
			stages: [{ provider: s0, window: 256, measure: () => 10 }, { provider: s1 }],
			fallback: 'none',
		})
		expect(first.model).toBe(second.model)
		expect(first.model).not.toBe(changed.model)

		for (const badModel of ['bad>model', 'bad#model']) {
			const badProvider = createScriptedProvider([], { model: badModel })
			const error = captureError(
				() => new Funnel({ stages: [{ provider: badProvider }], fallback: 'none' }),
			)
			expect(isContractError(error) ? error.code : error).toBe('placement')
		}
	})

	it('terminates in at most N stage calls across randomized N in 1..6 and stops on conflict immediately', async () => {
		const trials = await Promise.all(
			Array.from({ length: 30 }, (_, trial) => runRandomizedFunnelTrial(20261216, trial)),
		)
		for (const observed of trials) {
			expect(observed.terminatedCleanly).toBe(true)
			expect(observed.stageCallCount).toBeLessThanOrEqual(observed.n)
			expect(observed.gateCallCount).toBeLessThanOrEqual(observed.n)
			expect(observed.conflictShortCircuited).toBe(true)
		}
	})

	it('replaces accepted content cleanly, suppresses inner thinking, forces think=false when gated, and separates concurrent call ids', async () => {
		const weak = createScriptedProvider([{ content: 'weak draft', thinking: 'secret chain' }], {
			model: 'm0',
		})
		const strong = createScriptedProvider(
			[
				{
					content: 'raw strong',
					thinking: 'clean reason',
					usage: { prompt: 10, completion: 5, total: 15 },
				},
				{
					content: 'raw strong 2',
					thinking: 'clean reason 2',
					usage: { prompt: 10, completion: 5, total: 15 },
				},
			],
			{ model: 'm1' },
		)
		const stageEvents = createRecorder<readonly [event: FunnelStageEvent]>()
		const receivedOptions: Array<ProviderStreamOptions | undefined> = []

		const capturingStrong = createRecordingFunnelProvider({
			id: 'strong',
			model: 'm1',
			onCall: (_messages, options) => receivedOptions.push(options),
			generate: (messages, signal, options) =>
				strong.generate(messages, signal, undefined, options),
		})

		const funnel = new Funnel({
			stages: [{ provider: weak }, { provider: capturingStrong }],
			fallback: 'fallback',
			gate: createRecordingFunnelGate(async (input) =>
				input.stage === 0
					? { verdict: 'unconfirmed' }
					: { verdict: 'accept', content: 'canonical strong answer' },
			),
			on: { stage: stageEvents.handler },
		})

		const { deltas, result } = await drainFunnelStream(
			funnel.stream(BASE_MESSAGES, new AbortController().signal, undefined, {
				think: true,
				schema: TEST_SCHEMA,
			}),
		)

		const thinkingDeltas = deltas.filter((delta: ProviderDelta) => delta.channel === 'thinking')
		expect(thinkingDeltas).toEqual([{ channel: 'thinking', text: 'clean reason' }])
		expect(deltas).toEqual([
			{ channel: 'thinking', text: 'clean reason' },
			{ channel: 'content', text: 'canonical strong answer' },
		])
		expect(result).toEqual({
			content: 'canonical strong answer',
			thinking: 'clean reason',
			usage: { prompt: 10, completion: 5, total: 15 },
		})
		expect(receivedOptions[0]).toEqual({ think: false, schema: TEST_SCHEMA })

		await funnel.generate(BASE_MESSAGES, new AbortController().signal)
		const callIds = new Set(stageEvents.calls.map(([event]) => event.call))
		expect(callIds.size).toBe(2)
	})

	it('forwards clean handoff on defer and enforces single-hop append-only user-role fit guardrails on refine', async () => {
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
		const table = createFunnelTable(compileFunnel(refineRows))
		const faultEvents = createRecorder<readonly [event: FunnelFaultEvent]>()
		const stage1Messages: Array<readonly Message[]> = []
		const stage2Messages: Array<readonly Message[]> = []

		const p0 = createScriptedProvider(
			[{ content: 'draft-0' }, { content: 'draft-1' }, { content: 'draft-2' }],
			{
				model: 'm0',
			},
		)
		const p1 = createRecordingFunnelProvider({
			id: 'p1',
			model: 'm1',
			generate: async (messages) => {
				stage1Messages.push(messages)
				return { content: 'p1-refused' }
			},
		})
		const p2 = createRecordingFunnelProvider({
			id: 'p2',
			model: 'm2',
			generate: async (messages) => {
				stage2Messages.push(messages)
				return { content: 'p2-accepted' }
			},
		})

		const validFunnel = new Funnel({
			table,
			stages: [
				{ provider: p0 },
				{ provider: p1, handoff: appendUserFunnelDraft },
				{ provider: p2 },
			],
			gate: createRecordingFunnelGate(async (input) => {
				if (input.stage === 0) return { verdict: 'refuse', findings: ['needs verification'] }
				if (input.stage === 1) return { verdict: 'unconfirmed' }
				return { verdict: 'accept' }
			}),
			fallback: 'fallback',
			on: { fault: faultEvents.handler },
		})

		const accepted = await validFunnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(accepted.content).toBe('p2-accepted')
		expect(stage1Messages[0]).toHaveLength(2)
		expect(stage1Messages[0]?.[1]?.role).toBe('user')
		expect(stage2Messages[0]).toEqual(BASE_MESSAGES)
		expect(faultEvents.calls).toEqual([])

		const emptyFindingsDegrade = new Funnel({
			table,
			stages: [{ provider: p0 }, { provider: p1, handoff: appendUserFunnelDraft }],
			gate: createRecordingFunnelGate(async (input) =>
				input.stage === 0 ? { verdict: 'refuse' } : { verdict: 'accept' },
			),
			fallback: 'fallback',
			on: { fault: faultEvents.handler },
		})
		await emptyFindingsDegrade.generate(BASE_MESSAGES, new AbortController().signal)
		expect(stage1Messages[1]).toEqual(BASE_MESSAGES)
		expect(faultEvents.calls[0]?.[0].source).toBe('handoff')

		const hostileFunnel = new Funnel({
			table,
			stages: [
				{ provider: p0 },
				{
					provider: p1,
					window: 50,
					measure: (msgs) => msgs.length * 10,
					handoff: appendAssistantFunnelDraft,
				},
			],
			gate: createRecordingFunnelGate(async (input) =>
				input.stage === 0 ? { verdict: 'refuse', findings: ['bad'] } : { verdict: 'accept' },
			),
			fallback: 'fallback',
			on: { fault: faultEvents.handler },
		})
		await hostileFunnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(stage1Messages[2]).toEqual(BASE_MESSAGES)
		expect(faultEvents.calls[1]?.[0].source).toBe('handoff')
	})

	it('aborts cleanly at stage and gate boundaries with empty buffered partial and timeout enforcement', async () => {
		const controller = new AbortController()
		const s0 = createScriptedProvider(
			[{ content: 'never-leaked', usage: { prompt: 4, completion: 2, total: 6 } }],
			{ model: 'm0' },
		)
		const blockingGateFunnel = new Funnel({
			stages: [{ provider: s0 }],
			fallback: 'fallback',
			gate: createRecordingFunnelGate(async (_input, signal) => {
				controller.abort(new Error('user stop'))
				await waitForAbort(signal)
				return { verdict: 'accept' }
			}),
		})

		const gateAbort = await blockingGateFunnel
			.generate(BASE_MESSAGES, controller.signal)
			.catch((error: unknown) => error)
		if (!isProviderAbortError(gateAbort))
			throw new Error('expected ProviderAbortError on gate abort')
		expect(gateAbort.partial.content).toBe('')
		expect(gateAbort.partial.usage).toEqual({ prompt: 4, completion: 2, total: 6 })

		const liveTimeoutFunnel = new Funnel({
			stages: [
				{
					provider: {
						id: 'live-slow',
						name: 'live-slow',
						model: 'slow',
						generate: async (_messages, signal) => {
							await waitForAbort(signal)
							return { content: 'late' }
						},
						stream: async function* streamWithPartial(
							_messages,
							signal,
						): AsyncGenerator<ProviderDelta, ProviderResult> {
							yield { channel: 'content', text: 'partial-live' }
							await waitForAbort(signal)
							throw new ProviderAbortError({
								content: 'partial-live',
								usage: { prompt: 2, completion: 1, total: 3 },
							})
						},
					},
				},
			],
			fallback: 'fallback',
			timeout: 20,
		})

		const timedOut = await liveTimeoutFunnel
			.generate(BASE_MESSAGES, new AbortController().signal)
			.catch((error: unknown) => error)
		if (!isProviderAbortError(timedOut)) throw new Error('expected ProviderAbortError on timeout')
		expect(timedOut.partial.content).toBe('partial-live')
		expect(timedOut.partial.usage).toEqual({ prompt: 2, completion: 1, total: 3 })
	})

	it('enforces usage cumulative rules, budget ceilings, abstain usage omission, and tool exclusions cleanly', async () => {
		const p0 = createScriptedProvider(
			[
				{ content: 'first', usage: { prompt: 5, completion: 2, total: 7 } },
				{ content: 'first-again', usage: { prompt: 5, completion: 2, total: 7 } },
			],
			{ model: 'm0' },
		)
		const p1 = createScriptedProvider(
			[{ content: 'second', usage: { prompt: 20, completion: 10, total: 30 } }],
			{ model: 'm1' },
		)
		const budget0 = createTokenBudget({ max: 10 })

		const nonCumulative = new Funnel({
			stages: [{ provider: p0, budget: budget0 }, { provider: p1 }],
			gate: createRecordingFunnelGate(async (input) => ({
				verdict: input.stage === 0 ? 'unconfirmed' : 'accept',
			})),
			fallback: 'fallback',
		})
		const resDefault = await nonCumulative.generate(BASE_MESSAGES, new AbortController().signal)
		expect(resDefault.usage).toEqual({ prompt: 20, completion: 10, total: 30 })
		expect(budget0.consumed).toBe(2)

		const missingUsage = createScriptedProvider([{ content: 'no-usage' }], { model: 'm-none' })
		const cumulativeWithGap = new Funnel({
			stages: [{ provider: p0 }, { provider: missingUsage }],
			gate: createRecordingFunnelGate(async (input) => ({
				verdict: input.stage === 0 ? 'unconfirmed' : 'accept',
			})),
			fallback: 'fallback',
			cumulative: true,
		})
		const gapResult = await cumulativeWithGap.generate(BASE_MESSAGES, new AbortController().signal)
		expect(gapResult.usage).toBeUndefined()

		const exhaustedBudget = createTokenBudget({ max: 1 })
		exhaustedBudget.consume({ prompt: 1, completion: 1, total: 2 })
		const budgetFunnel = new Funnel({
			stages: [
				{
					provider: createScriptedProvider([{ content: 'unused' }], { model: 'm0' }),
					budget: exhaustedBudget,
				},
			],
			fallback: 'budget-fallback',
		})
		const exhausted = await budgetFunnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(exhausted.content).toBe('budget-fallback')
		expect(exhausted.usage).toBeUndefined()

		const echoTool = { name: 'echo', description: 'Echo input' }
		const toolError = await nonCumulative
			.generate(BASE_MESSAGES, new AbortController().signal, [echoTool])
			.catch((error: unknown) => error)
		expect(isFunnelError(toolError) ? toolError.code : toolError).toBe('TOOLS')

		const sparseStages: Array<{ readonly provider: typeof p0 }> = []
		sparseStages[1] = { provider: p0 }
		const sparseError = captureError(
			() => new Funnel({ stages: sparseStages, fallback: 'fallback' }),
		)
		expect(isFunnelError(sparseError) ? sparseError.code : sparseError).toBe('STAGES')
	})

	it('isolates caller messages from handoff mutation, closes early-returned live streams, escalates inner ProviderAbortError, and preserves usage on late abort', async () => {
		const callerMessages: Message[] = [{ id: 'u1', role: 'user', content: 'Question?' }]
		const stage1Received: Array<readonly Message[]> = []
		const mutateFunnel = new Funnel({
			stages: [
				{
					provider: createScriptedProvider([{ content: 'draft-0' }], { model: 'm0' }),
				},
				{
					provider: createRecordingFunnelProvider({
						id: 'p1-mutate',
						model: 'm1',
						onCall: (messages) => {
							stage1Received.push(messages)
						},
						generate: async () => ({ content: 'recovered' }),
					}),
					handoff: (messages) => {
						const mutable = [...messages]
						mutable.push({
							id: 'poison',
							role: 'assistant',
							content: 'Injected',
							thinking: 'leak',
						})
						if (Array.isArray(messages)) {
							Object.assign(messages, { length: 0 })
						}
						return mutable
					},
				},
			],
			gate: createRecordingFunnelGate(async (input) => ({
				verdict: input.stage === 0 ? 'refuse' : 'accept',
			})),
			fallback: 'fallback',
		})
		const mutateResult = await mutateFunnel.generate(callerMessages, new AbortController().signal)
		expect(mutateResult.content).toBe('recovered')
		expect(callerMessages).toEqual([{ id: 'u1', role: 'user', content: 'Question?' }])
		expect(stage1Received[0]).toEqual(callerMessages)

		const generatorEvents: string[] = []
		const earlyStreamFunnel = new Funnel({
			stages: [
				{
					provider: createRecordingFunnelProvider({
						id: 'live-early',
						model: 'm0',
						streamDeltas: () => [
							{ channel: 'content', text: 'first' },
							{ channel: 'content', text: 'second' },
						],
						generate: async () => ({ content: 'firstsecond' }),
						onClose: () => {
							generatorEvents.push('closed')
						},
					}),
				},
			],
			fallback: 'fallback',
		})
		const liveStream = earlyStreamFunnel.stream(callerMessages, new AbortController().signal)
		const firstStep = await liveStream.next()
		expect(firstStep.done).toBe(false)
		await liveStream.return({ content: 'done-early' })
		expect(generatorEvents).toEqual(['closed'])

		const innerAbortStage0 = createRecordingFunnelProvider({
			id: 'inner-abort-0',
			model: 'm0',
			generate: async () => {
				throw new ProviderAbortError({
					content: 'partial-inner',
					usage: { prompt: 7, completion: 3, total: 10 },
				})
			},
		})
		const innerAbortFunnel = new Funnel({
			stages: [
				{ provider: innerAbortStage0 },
				{
					provider: createScriptedProvider(
						[{ content: 'final', usage: { prompt: 10, completion: 5, total: 15 } }],
						{ model: 'm1' },
					),
				},
			],
			cumulative: true,
			fallback: 'fallback',
		})
		const innerAbortRes = await innerAbortFunnel.generate(
			callerMessages,
			new AbortController().signal,
		)
		expect(innerAbortRes.content).toBe('final')
		expect(innerAbortRes.usage).toEqual({ prompt: 17, completion: 8, total: 25 })

		const lateBudget = createTokenBudget({ max: 100 })
		const lateController = new AbortController()
		const lateFunnel = new Funnel({
			stages: [
				{
					provider: createRecordingFunnelProvider({
						id: 'late-abort',
						model: 'm0',
						generate: async () => {
							lateController.abort('late')
							return { content: 'late', usage: { prompt: 11, completion: 4, total: 15 } }
						},
					}),
					budget: lateBudget,
				},
			],
			gate: createRecordingFunnelGate(async () => ({ verdict: 'accept' })),
			fallback: 'fallback',
		})
		const lateErr = await lateFunnel
			.generate(callerMessages, lateController.signal)
			.catch((error: unknown) => error)
		if (!isProviderAbortError(lateErr)) throw new Error('expected ProviderAbortError on late abort')
		expect(lateErr.partial.usage).toEqual({ prompt: 11, completion: 4, total: 15 })
		expect(lateBudget.consumed).toBe(4)
	})

	it('keeps default FUNNEL_ROWS on clean defer even when a downstream stage declares handoff', async () => {
		const stageEvents = createRecorder<readonly [event: FunnelStageEvent]>()
		const faultEvents = createRecorder<readonly [event: FunnelFaultEvent]>()
		const handoffRecorder =
			createRecorder<readonly [messages: readonly Message[], draft: FunnelDraft]>()
		const stage1Messages: Array<readonly Message[]> = []

		const p0 = createScriptedProvider([{ content: 'draft-0' }], { model: 'm0' })
		const p1 = createRecordingFunnelProvider({
			id: 'p1',
			model: 'm1',
			generate: async (messages) => {
				stage1Messages.push(messages)
				return { content: 'p1-clean-answer' }
			},
		})

		const funnel = new Funnel({
			stages: [
				{ provider: p0 },
				{
					provider: p1,
					handoff: (messages, draft) => {
						handoffRecorder.handler(messages, draft)
						return appendUserFunnelDraft(messages, draft)
					},
				},
			],
			gate: createRecordingFunnelGate(async (input) =>
				input.stage === 0 ? { verdict: 'refuse', findings: ['mismatch'] } : { verdict: 'accept' },
			),
			fallback: 'fallback',
			on: { stage: stageEvents.handler, fault: faultEvents.handler },
		})

		const result = await funnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(result.content).toBe('p1-clean-answer')
		expect(handoffRecorder.calls).toEqual([])
		expect(stageEvents.calls[0]?.[0].action).toBe('defer')
		expect(stage1Messages[0]).toEqual(BASE_MESSAGES)
		expect(faultEvents.calls).toEqual([])
	})

	it('degrades invalid, throwing, or overflowing refine handoffs cleanly to original messages with a handoff fault', async () => {
		const table = createFunnelTable(compileFunnel(OPT_IN_REFINE_ROWS))
		const p0 = createScriptedProvider(
			[
				{ content: 'd0' },
				{ content: 'd1' },
				{ content: 'd2' },
				{ content: 'd3' },
				{ content: 'd4' },
			],
			{ model: 'm0' },
		)

		const kinds = ['throw', 'overflow', 'mutatePrefix', 'twoMessages', 'duplicateId'] as const

		for (const kind of kinds) {
			const faultEvents = createRecorder<readonly [event: FunnelFaultEvent]>()
			const seen: Array<readonly Message[]> = []
			const p1 = createRecordingFunnelProvider({
				id: `p1-${kind}`,
				model: 'm1',
				generate: async (messages) => {
					seen.push(messages)
					return { content: `recovered:${kind}` }
				},
			})
			const funnel = new Funnel({
				table,
				stages: [
					{ provider: p0 },
					{
						provider: p1,
						window: kind === 'overflow' ? 1 : 10,
						measure: (messages) => messages.length,
						handoff: (messages) => {
							if (kind === 'throw') throw new Error('handoff boom')
							if (kind === 'overflow') {
								return [
									...messages,
									{ id: 'too-long', role: 'user', content: 'long appended draft' },
								]
							}
							if (kind === 'mutatePrefix') {
								return [
									{ id: 'u1', role: 'user', content: 'Rewritten prompt.' },
									{ id: 'h1', role: 'user', content: 'Diagnostic draft.' },
								]
							}
							if (kind === 'twoMessages') {
								return [
									...messages,
									{ id: 'h1', role: 'user', content: 'First' },
									{ id: 'h2', role: 'user', content: 'Second' },
								]
							}
							return [...messages, { id: 'u1', role: 'user', content: 'Duplicate id diagnostic.' }]
						},
					},
				],
				gate: createRecordingFunnelGate(async (input) =>
					input.stage === 0
						? { verdict: 'refuse', findings: ['needs check'] }
						: { verdict: 'accept' },
				),
				fallback: 'fallback',
				on: { fault: faultEvents.handler },
			})

			const res = await funnel.generate(BASE_MESSAGES, new AbortController().signal)
			expect(res.content).toBe(`recovered:${kind}`)
			expect(seen[0]).toEqual(BASE_MESSAGES)
			expect(faultEvents.calls).toHaveLength(1)
			expect(faultEvents.calls[0]?.[0].source).toBe('handoff')
			expect(faultEvents.calls[0]?.[0].index).toBe(1)
		}
	})

	it('keeps opt-in refine strictly single-hop across 3 stages without chaining prior handoffs', async () => {
		const table = createFunnelTable(compileFunnel(OPT_IN_REFINE_ROWS))
		const handoffInputs: Array<{
			readonly stage: number
			readonly messages: readonly Message[]
			readonly draft: FunnelDraft
		}> = []
		const stageCalls: Array<readonly Message[]> = []

		const funnel = new Funnel({
			table,
			stages: [
				{
					provider: createRecordingFunnelProvider({
						id: 's0',
						model: 'm0',
						generate: async (messages) => {
							stageCalls.push(messages)
							return { content: 'draft-s0' }
						},
					}),
				},
				{
					provider: createRecordingFunnelProvider({
						id: 's1',
						model: 'm1',
						generate: async (messages) => {
							stageCalls.push(messages)
							return { content: 'draft-s1' }
						},
					}),
					handoff: (messages, draft) => {
						handoffInputs.push({ stage: 1, messages, draft })
						return [
							...messages,
							{ id: 'diag-s0', role: 'user', content: `S0 finding: ${draft.findings.join(',')}` },
						]
					},
				},
				{
					provider: createRecordingFunnelProvider({
						id: 's2',
						model: 'm2',
						generate: async (messages) => {
							stageCalls.push(messages)
							return { content: 'final-s2' }
						},
					}),
					handoff: (messages, draft) => {
						handoffInputs.push({ stage: 2, messages, draft })
						return [
							...messages,
							{ id: 'diag-s1', role: 'user', content: `S1 finding: ${draft.findings.join(',')}` },
						]
					},
				},
			],
			gate: createRecordingFunnelGate(async (input) => {
				if (input.stage === 0) return { verdict: 'refuse', findings: ['s0-miss'] }
				if (input.stage === 1) return { verdict: 'refuse', findings: ['s1-miss'] }
				return { verdict: 'accept' }
			}),
			fallback: 'fallback',
		})

		const res = await funnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(res.content).toBe('final-s2')
		expect(handoffInputs).toHaveLength(2)
		expect(handoffInputs[0]?.messages).toEqual(BASE_MESSAGES)
		expect(handoffInputs[0]?.draft.stage).toBe(0)
		expect(handoffInputs[1]?.messages).toEqual(BASE_MESSAGES)
		expect(handoffInputs[1]?.draft.stage).toBe(1)
		expect(stageCalls[2]?.[0]).toEqual(BASE_MESSAGES[0])
		expect(stageCalls[2]?.[1]?.id).toBe('diag-s1')
	})

	it('isolates defer answers from priming-sensitive stage 1 providers where refine triggers abstention on generate and stream', async () => {
		const refineTable = createFunnelTable(compileFunnel(OPT_IN_REFINE_ROWS))
		const primingSensitiveP1 = createRecordingFunnelProvider({
			id: 'sensitive-p1',
			model: 'm1',
			generate: async (messages) => ({
				content: messages.length === 1 ? 'grounded-answer' : 'primed-abstain',
			}),
		})
		const gate = createRecordingFunnelGate(async (input) => {
			if (input.stage === 0) return { verdict: 'refuse', findings: ['ungrounded'] }
			if (input.result.content === 'grounded-answer') return { verdict: 'accept' }
			return { verdict: 'conflict', content: 'abstained' }
		})
		const stages = [
			{ provider: createScriptedProvider([{ content: 'draft' }], { model: 'm0' }) },
			{ provider: primingSensitiveP1, handoff: appendUserFunnelDraft },
		]

		const deferFunnel = new Funnel({ stages, gate, fallback: 'fallback' })
		const refineFunnel = new Funnel({ table: refineTable, stages, gate, fallback: 'fallback' })

		const deferGen = await deferFunnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(deferGen.content).toBe('grounded-answer')

		const deferStream = await drainFunnelStream(
			deferFunnel.stream(BASE_MESSAGES, new AbortController().signal),
		)
		expect(deferStream.result.content).toBe('grounded-answer')
		expect(deferStream.deltas.map((delta) => delta.text).join('')).toBe('grounded-answer')

		const refineGen = await refineFunnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(refineGen.content).toBe('abstained')

		const refineStream = await drainFunnelStream(
			refineFunnel.stream(BASE_MESSAGES, new AbortController().signal),
		)
		expect(refineStream.result.content).toBe('abstained')
	})

	it('clears stale refine draft across a before-skipped middle stage and ignores handoff on unconfirmed or error outcomes', async () => {
		const refineTable = createFunnelTable(compileFunnel(OPT_IN_REFINE_ROWS))
		const stage1HandoffCalls: number[] = []
		const stage2HandoffCalls: number[] = []
		const stage2Seen: Array<readonly Message[]> = []
		const skippedDraftFunnel = new Funnel({
			table: refineTable,
			stages: [
				{
					provider: createScriptedProvider([{ content: 'draft-0' }], { model: 'm0' }),
				},
				{
					provider: createScriptedProvider([{ content: 'never-called' }], { model: 'm1' }),
					window: 1,
					measure: () => 5,
					handoff: (messages, draft) => {
						stage1HandoffCalls.push(draft.stage)
						return appendUserFunnelDraft(messages, draft)
					},
				},
				{
					provider: createRecordingFunnelProvider({
						id: 's2-clean',
						model: 'm2',
						generate: async (messages) => {
							stage2Seen.push(messages)
							return { content: 's2-clean-answer' }
						},
					}),
					handoff: (messages, draft) => {
						stage2HandoffCalls.push(draft.stage)
						return appendUserFunnelDraft(messages, draft)
					},
				},
			],
			gate: createRecordingFunnelGate(async (input) =>
				input.stage === 0 ? { verdict: 'refuse', findings: ['needs-s1'] } : { verdict: 'accept' },
			),
			fallback: 'fallback',
		})

		const skippedRes = await skippedDraftFunnel.generate(
			BASE_MESSAGES,
			new AbortController().signal,
		)
		expect(skippedRes.content).toBe('s2-clean-answer')
		expect(stage1HandoffCalls).toEqual([0])
		expect(stage2HandoffCalls).toEqual([])
		expect(stage2Seen[0]).toEqual(BASE_MESSAGES)

		const unconfirmedHandoffCalls: number[] = []
		const unconfirmedSeen: Array<readonly Message[]> = []
		const unconfirmedFunnel = new Funnel({
			table: refineTable,
			stages: [
				{ provider: createScriptedProvider([{ content: 'draft-u0' }], { model: 'm0' }) },
				{
					provider: createRecordingFunnelProvider({
						id: 's1-unconfirmed',
						model: 'm1',
						generate: async (messages) => {
							unconfirmedSeen.push(messages)
							return { content: 's1-unconfirmed-answer' }
						},
					}),
					handoff: (messages, draft) => {
						unconfirmedHandoffCalls.push(draft.stage)
						return appendUserFunnelDraft(messages, draft)
					},
				},
			],
			gate: createRecordingFunnelGate(async (input) =>
				input.stage === 0 ? { verdict: 'unconfirmed' } : { verdict: 'accept' },
			),
			fallback: 'fallback',
		})

		const unconfirmedRes = await unconfirmedFunnel.generate(
			BASE_MESSAGES,
			new AbortController().signal,
		)
		expect(unconfirmedRes.content).toBe('s1-unconfirmed-answer')
		expect(unconfirmedHandoffCalls).toEqual([])
		expect(unconfirmedSeen[0]).toEqual(BASE_MESSAGES)

		const errorHandoffCalls: number[] = []
		const errorSeen: Array<readonly Message[]> = []
		const errorFunnel = new Funnel({
			table: refineTable,
			stages: [
				{
					provider: createRecordingFunnelProvider({
						id: 's0-boom',
						model: 'm0',
						generate: async () => {
							throw new Error('stage-0-boom')
						},
					}),
				},
				{
					provider: createRecordingFunnelProvider({
						id: 's1-after-error',
						model: 'm1',
						generate: async (messages) => {
							errorSeen.push(messages)
							return { content: 's1-after-error-answer' }
						},
					}),
					handoff: (messages, draft) => {
						errorHandoffCalls.push(draft.stage)
						return appendUserFunnelDraft(messages, draft)
					},
				},
			],
			fallback: 'fallback',
		})

		const errorRes = await errorFunnel.generate(BASE_MESSAGES, new AbortController().signal)
		expect(errorRes.content).toBe('s1-after-error-answer')
		expect(errorHandoffCalls).toEqual([])
		expect(errorSeen[0]).toEqual(BASE_MESSAGES)
	})

	it('enforces toolless contract through createAgent while separating createLedger calibration and lookup passes onto FunnelJudge', async () => {
		const stage0Calls: number[] = []
		const funnel = new Funnel({
			stages: [
				{
					provider: createRecordingFunnelProvider({
						id: 'funnel-s0',
						model: 'm0',
						generate: async () => {
							stage0Calls.push(0)
							return { content: 'stage0' }
						},
					}),
				},
				{ provider: createScriptedProvider([{ content: 'stage1' }], { model: 'm1' }) },
			],
			fallback: 'fallback',
		})

		const tools = createToolManager()
		tools.add(
			createTool({
				name: 'echo',
				description: 'Echoes text.',
				parameters: { type: 'object', properties: {} },
				execute: () => 'ok',
			}),
		)
		const agent = createAgent(funnel, {
			tools,
			authority: createAuthority({ fallback: { zone: 'default', verdict: 'allow' } }),
		})
		agent.context.messages.add({ role: 'user', content: 'Run echo tool.' })
		const agentError = await agent.generate().catch((error: unknown) => error)
		expect(isFunnelError(agentError) && agentError.code === 'TOOLS').toBe(true)
		expect(stage0Calls).toEqual([])

		const funnelJudge = createFunnelJudge({
			stages: [
				{
					judge: createRecordingFunnelJudge({
						id: 'weak-j',
						model: 'weak-j',
						ask: async (request) => ({
							model: 'weak-j',
							answers: Object.fromEntries(
								Object.entries(request.questions).map(([id, question]) => [
									id,
									question.form === 'choice'
										? {
												form: 'choice',
												probabilities: {
													fact: 0.72,
													rule: 0.14,
													correction: 0.04,
													request: 0.03,
													opinion: 0.03,
													chatter: 0.02,
													distractor: 0.02,
												},
											}
										: { form: 'noul', noul: 0.1 },
								]),
							),
						}),
					}),
					band: createLedgerBand({ thresholds: LEDGER_DESK_THRESHOLDS, margin: 0.1 }),
				},
				{ judge: createGuideLedgerJudge() },
			],
		})

		const uncalibratedLedger = createLedger(funnel, {
			judge: funnelJudge,
			system: 'Answer from records.',
			topics: [{ name: 'status', criterion: 'account status' }],
			questions: LEDGER_QUESTIONS,
			thresholds: LEDGER_DESK_THRESHOLDS,
			capacity: 8192,
			predict: 1024,
		})
		const calError = await uncalibratedLedger
			.calibrate(new AbortController().signal)
			.catch((error: unknown) => error)
		expect(isFunnelError(calError) && calError.code === 'TOOLS').toBe(true)
		const respError = await uncalibratedLedger
			.respond('Check status.')
			.catch((error: unknown) => error)
		expect(isFunnelError(respError) && respError.code === 'TOOLS').toBe(true)
		expect(uncalibratedLedger.conversation.messages()).toEqual([])
		expect(stage0Calls).toEqual([])
		uncalibratedLedger.destroy()

		const pass1ToolErrors: unknown[] = []
		const pass2Funnel = new Funnel({
			stages: [
				{ provider: createScriptedProvider([{ content: 'Pass 2 clean reply.' }], { model: 'm0' }) },
			],
			fallback: 'fallback',
		})
		const preGaugedLedger = createLedger(pass2Funnel, {
			judge: funnelJudge,
			system: 'Answer from records.',
			topics: [{ name: 'status', criterion: 'account status' }],
			questions: LEDGER_QUESTIONS,
			thresholds: LEDGER_DESK_THRESHOLDS,
			capacity: 8192,
			predict: 1024,
			gauge: { scale: 1, overhead: 0 },
			lookups: [createEmptyLedgerLookup()],
		})
		preGaugedLedger.agent.emitter.on('error', (error) => pass1ToolErrors.push(error))
		const recovered = await preGaugedLedger.respond('Check status.')
		expect(recovered.passes).toHaveLength(2)
		expect(recovered.passes[1]?.content).toBe('Pass 2 clean reply.')
		expect(pass1ToolErrors.some((error) => isFunnelError(error) && error.code === 'TOOLS')).toBe(
			true,
		)
		preGaugedLedger.destroy()

		const singleProvider = createScriptedProvider(
			[
				{ content: '', usage: { prompt: 120, completion: 0, total: 120 } },
				{ content: '', usage: { prompt: 40, completion: 0, total: 40 } },
				{ content: 'Single-provider answer.' },
			],
			{ model: 'single-tool-model' },
		)
		const composedLedger = createLedger(singleProvider, {
			judge: funnelJudge,
			system: 'Answer from records.',
			topics: [{ name: 'status', criterion: 'account status' }],
			questions: LEDGER_QUESTIONS,
			thresholds: LEDGER_DESK_THRESHOLDS,
			capacity: 8192,
			predict: 1024,
		})
		const okResult = await composedLedger.respond('Check status.')
		expect(okResult.passes.at(-1)?.content).toBe('Single-provider answer.')
		composedLedger.destroy()
	})

	it('reuses the warm default transition table across instances while preserving custom table overrides', async () => {
		const stages = [
			{ provider: createScriptedProvider([{ content: '' }, { content: '' }], { model: 'm0' }) },
			{
				provider: createScriptedProvider([{ content: 'fallback ok' }, { content: 'fallback ok' }], {
					model: 'm1',
				}),
			},
		]
		const gate = createRecordingFunnelGate(async (input) =>
			input.stage === 0 ? { verdict: 'refuse' } : { verdict: 'accept' },
		)
		const first = new Funnel({ stages, gate, fallback: 'x' })
		const second = new Funnel({ stages, gate, fallback: 'x' })
		expect(first.model).toBe(second.model)

		const customTable = createFunnelTable(compileFunnel(OPT_IN_REFINE_ROWS))
		const custom = new Funnel({ stages, gate, table: customTable, fallback: 'x' })
		expect(custom.model).not.toBe(first.model)

		const firstOut = await first.generate(BASE_MESSAGES, new AbortController().signal)
		const secondOut = await second.generate(BASE_MESSAGES, new AbortController().signal)
		expect(firstOut.content).toBe('fallback ok')
		expect(secondOut.content).toBe('fallback ok')
	})

	it('routes a synchronous stream() throw through stage error handling', async () => {
		const faults: FunnelFaultEvent[] = []
		const stages: FunnelStageEvent[] = []
		const streamBoom = new Error('sync stream boom')
		const funnel = new Funnel({
			stages: [
				{
					provider: {
						id: 'sync-throw',
						name: 'sync-throw',
						model: 'm0',
						generate: async () => ({ content: 'unused' }),
						stream: () => {
							throw streamBoom
						},
					},
				},
			],
			fallback: 'fallback',
			on: {
				fault: (event) => faults.push(event),
				stage: (event) => stages.push(event),
			},
		})
		const stream = funnel.stream(BASE_MESSAGES, new AbortController().signal)
		await expect(stream.next()).rejects.toBe(streamBoom)
		expect(faults.map((event) => event.source)).toEqual(['stage'])
		expect(stages.some((event) => event.index === 0 && event.outcome === 'error')).toBe(true)
	})

	it('propagates a consumer early return() rejection without emitting a stage fault or deferring', async () => {
		const faults: FunnelFaultEvent[] = []
		const returnBoom = new Error('return failed')
		const funnel = new Funnel({
			stages: [
				{
					provider: {
						id: 'live-return-fail',
						name: 'live-return-fail',
						model: 'm0',
						generate: async () => ({ content: 'unused' }),
						stream: () => createReturnFailingStream(returnBoom),
					},
				},
			],
			fallback: 'fallback',
			on: {
				fault: (event) => faults.push(event),
			},
		})
		const stream = funnel.stream(BASE_MESSAGES, new AbortController().signal)
		const first = await stream.next()
		expect(first.done).toBe(false)
		await expect(stream.return({ content: 'done-early' })).rejects.toBe(returnBoom)
		expect(faults).toEqual([])
	})
})

describe('Funnel — multi-adapter routing on a shared base provider', () => {
	it('hashes stage adapter into model digest, preserves unadapted digest, validates labels, and forwards/emits adapters', async () => {
		const seenOptions: Array<ProviderStreamOptions | undefined> = []
		const stageEvents: FunnelStageEvent[] = []
		const faultEvents: FunnelFaultEvent[] = []
		const replies: readonly ProviderResult[] = [
			{ content: 'draft', adapter: 'triage-digest' },
			{ content: 'final', adapter: 'code-digest' },
		]
		const cursorState = { value: 0 }
		const sharedBase = createRecordingFunnelProvider({
			id: 'shared-1b',
			model: 'sovereign-1b',
			onCall: (_messages, options) => {
				seenOptions.push(options)
			},
			generate: async () => {
				const next = replies[cursorState.value] ?? { content: 'overflow' }
				cursorState.value += 1
				return next
			},
		})
		const gate = createRecordingFunnelGate(async ({ stage }) => ({
			verdict: stage === 0 ? 'refuse' : 'accept',
		}))
		const unadapted = new Funnel({
			stages: [{ provider: sharedBase }, { provider: sharedBase }],
			fallback: 'none',
			gate,
		})
		const adapted = new Funnel({
			stages: [
				{ provider: sharedBase, adapter: 'triage' },
				{ provider: sharedBase, adapter: 'code' },
			],
			fallback: 'none',
			gate,
			on: {
				stage: (event) => stageEvents.push(event),
				fault: (event) => faultEvents.push(event),
			},
		})
		expect(unadapted.model.startsWith('sovereign-1b>sovereign-1b#')).toBe(true)
		expect(adapted.model.startsWith('sovereign-1b>sovereign-1b#')).toBe(true)
		expect(adapted.model).not.toBe(unadapted.model)

		const same = new Funnel({
			stages: [
				{ provider: sharedBase, adapter: 'triage' },
				{ provider: sharedBase, adapter: 'code' },
			],
			fallback: 'none',
			gate,
		})
		expect(adapted.model).toBe(same.model)

		const result = await adapted.generate(BASE_MESSAGES, new AbortController().signal, undefined, {
			adapter: 'caller-default',
		})
		expect(result.content).toBe('final')
		expect(result.adapter).toBe('code-digest')
		expect(seenOptions).toEqual([
			{ think: false, adapter: 'triage' },
			{ think: false, adapter: 'code' },
		])
		expect(stageEvents.map((event) => event.adapter)).toEqual(['triage', 'code'])
		expect(faultEvents).toEqual([])

		for (const bad of ['', '   ', 'a>b', 'a#b', 'a@b']) {
			const stageError = captureError(
				() => new Funnel({ stages: [{ provider: sharedBase, adapter: bad }], fallback: 'none' }),
			)
			expect(isContractError(stageError) ? stageError.code : stageError).toBe('placement')
			const callError = await adapted
				.generate(BASE_MESSAGES, new AbortController().signal, undefined, { adapter: bad })
				.then(
					() => undefined,
					(error: unknown) => error,
				)
			expect(isContractError(callError) ? callError.code : callError).toBe('placement')
		}

		// Funnel stays TOOLS-free even when stage adapters are configured.
		const toolError = await adapted
			.generate(BASE_MESSAGES, new AbortController().signal, [{ name: 'lookup' }])
			.then(
				() => undefined,
				(error: unknown) => error,
			)
		expect(isFunnelError(toolError) ? toolError.code : toolError).toBe('TOOLS')
	})

	it('canonicalizes one-or-many adapter lists order-independently in digests, overrides caller defaults with [], and rejects invalid arrays', async () => {
		const seenOptions: Array<ProviderStreamOptions | undefined> = []
		const stageEvents: FunnelStageEvent[] = []
		const sharedBase = createRecordingFunnelProvider({
			id: 'shared-multi',
			model: 'sovereign-1b',
			onCall: (_messages, options) => {
				seenOptions.push(options)
			},
			generate: async () => ({ content: 'ok', adapter: ['z', 'a', 'z'] }),
		})
		const gate = createRecordingFunnelGate(async ({ stage }) => ({
			verdict: stage === 0 ? 'refuse' : 'accept',
		}))
		const omitted = new Funnel({ stages: [{ provider: sharedBase }], fallback: 'none' })
		const explicitBase = new Funnel({
			stages: [{ provider: sharedBase, adapter: [] }],
			fallback: 'none',
		})
		expect(explicitBase.model).not.toBe(omitted.model)

		const single = new Funnel({
			stages: [{ provider: sharedBase, adapter: 'a' }],
			fallback: 'none',
		})
		const singleton = new Funnel({
			stages: [{ provider: sharedBase, adapter: ['a'] }],
			fallback: 'none',
		})
		expect(singleton.model).toBe(single.model)

		const ab = new Funnel({
			stages: [{ provider: sharedBase, adapter: ['a', 'b'] }],
			fallback: 'none',
		})
		const baDup = new Funnel({
			stages: [{ provider: sharedBase, adapter: ['b', 'a', 'a'] }],
			fallback: 'none',
		})
		expect(baDup.model).toBe(ab.model)

		const mixed = new Funnel({
			stages: [{ provider: sharedBase, adapter: [] }, { provider: sharedBase }],
			fallback: 'none',
			gate,
			on: { stage: (event) => stageEvents.push(event) },
		})
		const result = await mixed.generate(BASE_MESSAGES, new AbortController().signal, undefined, {
			adapter: ['b', 'a', 'a'],
		})
		expect(result.adapter).toEqual(['a', 'z'])
		expect(Object.isFrozen(result.adapter)).toBe(true)
		expect(seenOptions).toEqual([
			{ think: false, adapter: [] },
			{ think: false, adapter: ['a', 'b'] },
		])
		expect(stageEvents.map((event) => event.adapter)).toEqual([[], ['a', 'b']])

		for (const bad of [
			['ok', ''],
			['ok', 'a>b'],
			['ok', 'a#b'],
			['ok', 'a@b'],
		]) {
			const stageError = captureError(
				() => new Funnel({ stages: [{ provider: sharedBase, adapter: bad }], fallback: 'none' }),
			)
			expect(isContractError(stageError) ? stageError.code : stageError).toBe('placement')
			const callError = await mixed
				.generate(BASE_MESSAGES, new AbortController().signal, undefined, { adapter: bad })
				.then(
					() => undefined,
					(error: unknown) => error,
				)
			expect(isContractError(callError) ? callError.code : callError).toBe('placement')
		}
	})
})
