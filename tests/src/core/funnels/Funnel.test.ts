import type {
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
	ProviderAbortError,
	compileFunnel,
	createFunnelTable,
	isFunnelError,
	isProviderAbortError,
} from '@src/core'
import { createTokenBudget } from '@orkestrel/budget'
import { isContractError } from '@orkestrel/contract'
import { captureError, createRecorder, waitForAbort } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import {
	appendAssistantFunnelDraft,
	appendUserFunnelDraft,
	createRecordingFunnelGate,
	createRecordingFunnelProvider,
	createScriptedProvider,
	drainFunnelStream,
	runRandomizedFunnelTrial,
} from '../../../setup.js'

const BASE_MESSAGES: readonly Message[] = Object.freeze([
	{ id: 'u1', role: 'user', content: 'Summarize invoice 42.' },
])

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
})
