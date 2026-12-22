import type {
	ProviderDelta,
	ProviderResult,
	ThinkingReplay,
	RelayStreamOptions,
	RELAY_STREAM_KEYS,
} from '@src/core'
import type { JSONValue } from '@orkestrel/contract'
import { parseJSONAs, isContractError } from '@orkestrel/contract'
import { requireValue, waitForDelay } from '@orkestrel/test'
import { getEventListeners } from 'node:events'
import {
	ProviderAbortError,
	RELAY_CONTENT_TYPE,
	RELAY_PROVIDER_MESSAGE,
	relayFrameContract,
	RelayStream,
} from '@src/core'
import { describe, expect, it, expectTypeOf } from 'vitest'
import {
	createScriptedProvider,
	createToolCall,
	FailingProvider,
	RecordedProvider,
	RecordedTransport,
	ScriptedReads,
	ScriptedWire,
	buildOptionDoors,
	readDoorRefusal,
} from '../../../setup.js'

describe('RelayStream', () => {
	it('resolves the upstream policy when the stream is constructed', async () => {
		// The policy reads `none` for the one read the constructor makes, then `all`.
		const replays = new ScriptedReads<ThinkingReplay>(['none'], 'all')
		const provider = createScriptedProvider([{ content: 'done' }], { recorded: true })
		const relay = new RelayStream({
			provider: {
				id: provider.id,
				name: provider.name,
				model: provider.model,
				get replay(): ThinkingReplay {
					return replays.read()
				},
				generate: provider.generate.bind(provider),
				stream: provider.stream.bind(provider),
			},
			request: { messages: [{ id: 'a', role: 'assistant', content: 'answer', thinking: 'plan' }] },
			signal: new AbortController().signal,
		})
		await relay.response.text()
		expect(replays.reported).toEqual(['none'])
		expect(provider.calls).toHaveLength(1)
		expect(provider.calls[0]?.messages[0]).toEqual({
			id: 'a',
			role: 'assistant',
			content: 'answer',
		})
	})

	it('strips received thinking under the upstream none replay policy', async () => {
		const transport = new RecordedTransport(() => new Response('c:answer'))
		const provider = new ScriptedWire({
			url: 'https://provider.test',
			fetch: transport.fetch,
			replay: 'none',
		})
		const relay = new RelayStream({
			provider,
			request: {
				messages: [{ id: 'reply', role: 'assistant', content: 'answer', thinking: 'reason' }],
			},
			signal: new AbortController().signal,
		})
		expect(await relay.response.text()).toContain('answer')
		expect(await requireValue(transport.requests[0]).text()).toBe(
			'{"messages":[{"id":"reply","role":"assistant","content":"answer"}]}',
		)
	})

	it('keeps only the current turn’s thinking under the upstream turn replay policy', async () => {
		const transport = new RecordedTransport(() => new Response('c:answer'))
		const provider = new ScriptedWire({
			url: 'https://provider.test',
			fetch: transport.fetch,
			replay: 'turn',
		})
		const relay = new RelayStream({
			provider,
			request: {
				messages: [
					{ id: 'earlier', role: 'assistant', content: 'booked', thinking: 'compare fares' },
					{ id: 'ask', role: 'user', content: 'and the hotel?' },
					{ id: 'current', role: 'assistant', content: 'checking', thinking: 'search hotels' },
				],
			},
			signal: new AbortController().signal,
		})
		expect(await relay.response.text()).toContain('answer')
		expect(await requireValue(transport.requests[0]).text()).toBe(
			'{"messages":[{"id":"earlier","role":"assistant","content":"booked"},' +
				'{"id":"ask","role":"user","content":"and the hotel?"},' +
				'{"id":"current","role":"assistant","content":"checking","thinking":"search hotels"}]}',
		)
	})

	it('keeps every received thinking under the upstream all replay policy', async () => {
		const transport = new RecordedTransport(() => new Response('c:answer'))
		const provider = new ScriptedWire({
			url: 'https://provider.test',
			fetch: transport.fetch,
			replay: 'all',
		})
		const relay = new RelayStream({
			provider,
			request: {
				messages: [
					{ id: 'earlier', role: 'assistant', content: 'booked', thinking: 'compare fares' },
					{ id: 'ask', role: 'user', content: 'and the hotel?' },
					{ id: 'current', role: 'assistant', content: 'checking', thinking: 'search hotels' },
				],
			},
			signal: new AbortController().signal,
		})
		expect(await relay.response.text()).toContain('answer')
		expect(await requireValue(transport.requests[0]).text()).toBe(
			'{"messages":[{"id":"earlier","role":"assistant","content":"booked","thinking":"compare fares"},' +
				'{"id":"ask","role":"user","content":"and the hotel?"},' +
				'{"id":"current","role":"assistant","content":"checking","thinking":"search hotels"}]}',
		)
	})

	it('returns and finalizes the generator on inbound abort with a queued unread frame', async () => {
		const provider = new RecordedProvider()
		const abort = new AbortController()
		const response = new RelayStream({ provider, request: { messages: [] }, signal: abort.signal })
			.response
		try {
			await provider.ready
			await waitForDelay()
			expect(response.bodyUsed).toBe(false)
			expect(provider.finished).toBe(false)
			abort.abort()
			await provider.closed
			expect(provider.returns).toBe(1)
			expect(provider.finished).toBe(true)
			expect(provider.aborted).toBe(true)
			expect(getEventListeners(abort.signal, 'abort')).toEqual([])
		} finally {
			await response.body?.cancel()
		}
	}, 400)
	it('writes validated deltas and the authoritative result with response headers', async () => {
		const result = {
			content: 'answer',
			thinking: 'reason',
			tools: [createToolCall()],
			usage: { prompt: 1, completion: 2, total: 3 },
		}
		const provider = createScriptedProvider(
			[{ result, deltas: ['an', 'swer'], thoughts: ['reason'] }],
			{ recorded: true },
		)
		const signal = new AbortController().signal
		const relay = new RelayStream({ provider, request: { messages: [] }, signal })
		expect(relay.response).toBe(relay.response)
		expect(relay.response.headers.get('content-type')).toBe(RELAY_CONTENT_TYPE)
		expect(relay.response.headers.get('cache-control')).toBe('no-store')
		const text = await relay.response.text()
		expect(text.endsWith('\n')).toBe(true)
		expect(
			text
				.split('\n')
				.slice(0, -1)
				.map((line) => parseJSONAs(line, relayFrameContract.is)),
		).toEqual([
			{ channel: 'thinking', text: 'reason' },
			{ channel: 'content', text: 'an' },
			{ channel: 'content', text: 'swer' },
			{ channel: 'result', result },
		])
		expect(provider.started).toBe(1)
		expect(getEventListeners(signal, 'abort')).toEqual([])
		const upstream = requireValue(provider.calls[0]).signal
		expect(upstream.aborted).toBe(false)
	})
	it('writes a truncated result whole and leaves an untruncated result unchanged', async () => {
		const truncated = { content: 'cut off', truncated: true }
		const finished = { content: 'whole' }
		const finals = await Promise.all(
			[truncated, finished].map(async (result) => {
				const provider = createScriptedProvider([{ result }])
				const text = await new RelayStream({
					provider,
					request: { messages: [] },
					signal: new AbortController().signal,
				}).response.text()
				return parseJSONAs(text.split('\n').slice(0, -1).at(-1) ?? '', relayFrameContract.is)
			}),
		)
		expect(finals).toStrictEqual([
			{ channel: 'result', result: truncated },
			{ channel: 'result', result: finished },
		])
	})
	it('emits a fixed error message without upstream secret text', async () => {
		const provider = new FailingProvider({ content: '' }, new Error('sk-secret'))
		const signal = new AbortController().signal
		const response = new RelayStream({ provider, request: { messages: [] }, signal }).response
		const text = await response.text()
		expect(text).not.toContain('sk-secret')
		expect(text).not.toContain('stack')
		expect(parseJSONAs(text, relayFrameContract.is)).toEqual({
			channel: 'error',
			message: RELAY_PROVIDER_MESSAGE,
		})
		expect(getEventListeners(signal, 'abort')).toEqual([])
	})
	it('writes a remote abort partial through the same compiled frame contract', async () => {
		const partial = { content: 'partial', thinking: 'reason', tools: [createToolCall()] }
		const provider = new FailingProvider({ content: '' }, new ProviderAbortError(partial))
		const signal = new AbortController().signal
		const response = new RelayStream({ provider, request: { messages: [] }, signal }).response
		expect(parseJSONAs(await response.text(), relayFrameContract.is)).toEqual({
			channel: 'abort',
			partial,
		})
		expect(signal.aborted).toBe(false)
		expect(getEventListeners(signal, 'abort')).toEqual([])
	})
	it('writes no served adapter label in a result frame', async () => {
		const bodies = await Promise.all(
			['acme-internal', ['acme-internal', 'beta'], []].map((adapter) =>
				new RelayStream({
					provider: createScriptedProvider([
						{ result: { content: 'answer', adapter }, deltas: [] },
					]),
					request: { messages: [] },
					signal: new AbortController().signal,
				}).response.text(),
			),
		)
		expect(bodies).toEqual(bodies.map(() => '{"channel":"result","result":{"content":"answer"}}\n'))
	})
	it('writes no served adapter label in an abort frame', async () => {
		const failure = new ProviderAbortError({ content: 'partial', adapter: 'acme-internal' })
		const response = new RelayStream({
			provider: new FailingProvider({ content: '' }, failure),
			request: { messages: [] },
			signal: new AbortController().signal,
		}).response
		expect(await response.text()).toBe('{"channel":"abort","partial":{"content":"partial"}}\n')
	})
	it('writes the fixed error frame when an abort partial throws on a later read', async () => {
		// The abort guard reads `thinking` twice, so the throw lands on the projection's own read.
		const reads = new ScriptedReads<boolean>([false, false], true)
		const failure = new ProviderAbortError({
			content: 'partial',
			get thinking(): string {
				if (reads.read()) throw new Error('sk-secret')
				return 'reason'
			},
		})
		const provider = new FailingProvider({ content: '' }, failure)
		const signal = new AbortController().signal
		const response = new RelayStream({ provider, request: { messages: [] }, signal }).response
		expect(await response.text()).toBe(
			`{"channel":"error","message":"${RELAY_PROVIDER_MESSAGE}"}\n`,
		)
		expect(reads.reported).toEqual([false, false, true])
		expect(requireValue(provider.calls[0]).signal.aborted).toBe(true)
		expect(getEventListeners(signal, 'abort')).toEqual([])
	})
	it('writes an array as its own data when it inherits a serializer', async () => {
		const serializer = Object.create(Array.prototype, {
			toJSON: { value: () => ['acme-internal'] },
		})
		const tools = [createToolCall({ arguments: { cities: ['Lyon'] } })]
		const cities = ['Lyon']
		Object.setPrototypeOf(tools, serializer)
		Object.setPrototypeOf(cities, serializer)
		const bodies = await Promise.all(
			[tools, [createToolCall({ arguments: { cities } })]].map((calls) =>
				new RelayStream({
					provider: createScriptedProvider([{ content: '', tools: calls }]),
					request: { messages: [] },
					signal: new AbortController().signal,
				}).response.text(),
			),
		)
		const plain = JSON.stringify({
			channel: 'result',
			result: {
				content: '',
				tools: [createToolCall({ arguments: { cities: ['Lyon'] } })],
			},
		})
		expect(bodies).toEqual([`${plain}\n`, `${plain}\n`])
	})
	it('writes no later answer of a result member that changes between reads', async () => {
		// The number of reads the write makes is not a contract, so every count is a case.
		const counts = [1, 2, 3, 4, 5, 6]
		const providers = counts.map((count) => {
			const reads = new ScriptedReads<number>(
				Array.from({ length: count }, () => 1),
				5512,
			)
			const usage = Object.defineProperty({ prompt: 1, completion: 2, total: 3 }, 'prompt', {
				get: reads.read.bind(reads),
			})
			return new RecordedProvider([{ content: '', usage }])
		})
		const bodies = await Promise.all(
			providers.map((provider) =>
				new RelayStream({
					provider,
					request: { messages: [] },
					signal: new AbortController().signal,
				}).response.text(),
			),
		)
		expect(bodies).toEqual(
			counts.map(() => `{"channel":"error","message":"${RELAY_PROVIDER_MESSAGE}"}\n`),
		)
		expect(providers.map((provider) => [provider.returns, provider.aborted])).toEqual(
			counts.map(() => [1, true]),
		)
	})
	it('writes no later answer of a delta that changes between reads', async () => {
		const counts = [1, 2, 3, 4, 5, 6]
		const bodies = await Promise.all(
			counts.map((count) => {
				const reads = new ScriptedReads<string>(
					Array.from({ length: count }, () => 'answer'),
					'acme-internal',
				)
				const delta: ProviderDelta = { channel: 'content', text: 'answer' }
				const base = createScriptedProvider([{ content: '' }])
				return new RelayStream({
					provider: {
						id: base.id,
						name: base.name,
						model: base.model,
						generate: base.generate.bind(base),
						async *stream() {
							yield Object.defineProperty(delta, 'text', { get: reads.read.bind(reads) })
							return { content: 'answer' }
						},
					},
					request: { messages: [] },
					signal: new AbortController().signal,
				}).response.text()
			}),
		)
		expect(bodies).toEqual(
			counts.map(() => `{"channel":"error","message":"${RELAY_PROVIDER_MESSAGE}"}\n`),
		)
	})
	it('writes an abort partial whole when an array inherits a throwing serializer', async () => {
		const tools = [createToolCall()]
		Object.setPrototypeOf(
			tools,
			Object.create(Array.prototype, {
				toJSON: {
					value: () => {
						throw new Error('sk-secret')
					},
				},
			}),
		)
		const failure = new ProviderAbortError({ content: 'cut', tools })
		const body = await new RelayStream({
			provider: new FailingProvider({ content: '' }, failure),
			request: { messages: [] },
			signal: new AbortController().signal,
		}).response
			.text()
			.catch((error: unknown) => error)
		expect(body).toBe(
			`${JSON.stringify({ channel: 'abort', partial: { content: 'cut', tools: [createToolCall()] } })}\n`,
		)
	})
	it('ends with the fixed error frame when writing an abort partial throws', async () => {
		const secret = new Error('sk-secret')
		const partials: readonly ProviderResult[] = [
			{
				content: 'cut',
				tools: Object.defineProperty([createToolCall()], 'toJSON', {
					value: () => {
						throw secret
					},
				}),
			},
			// Nesting past what the native serializer can walk.
			{
				content: 'cut',
				tools: [
					createToolCall({
						arguments: {
							path: Array.from({ length: 100_000 }).reduce<readonly JSONValue[]>(
								(inner) => [inner],
								[],
							),
						},
					}),
				],
			},
			...[1, 2, 3, 4, 5, 6].map((count) => {
				const reads = new ScriptedReads<boolean>(
					Array.from({ length: count }, () => false),
					true,
				)
				return {
					content: 'cut',
					usage: {
						prompt: 1,
						completion: 2,
						get total(): number {
							if (reads.read()) throw secret
							return 3
						},
					},
				}
			}),
		]
		const observed = await Promise.all(
			partials.map(async (partial) => {
				const base = new FailingProvider({ content: '' }, new ProviderAbortError(partial))
				const returned: boolean[] = []
				const signal = new AbortController().signal
				const body = await new RelayStream({
					provider: {
						id: base.id,
						name: base.name,
						model: base.model,
						generate: base.generate.bind(base),
						stream: (messages, upstream, tools, options) =>
							Object.assign(base.stream(messages, upstream, tools, options), {
								return: async (value: ProviderResult) => {
									returned.push(upstream.aborted)
									return { done: true, value }
								},
							}),
					},
					request: { messages: [] },
					signal,
				}).response
					.text()
					.catch((error: unknown) => error)
				return [body, returned, getEventListeners(signal, 'abort')]
			}),
		)
		expect(observed).toEqual(
			partials.map(() => [
				`{"channel":"error","message":"${RELAY_PROVIDER_MESSAGE}"}\n`,
				[true],
				[],
			]),
		)
	})
	it('refuses a result outside the JSON frame contract', async () => {
		const provider = createScriptedProvider([
			{ content: '', tools: [createToolCall({ arguments: { invalid: Infinity } })] },
		])
		const response = new RelayStream({
			provider,
			request: { messages: [] },
			signal: new AbortController().signal,
		}).response
		expect(parseJSONAs(await response.text(), relayFrameContract.is)).toEqual({
			channel: 'error',
			message: RELAY_PROVIDER_MESSAGE,
		})
	})
	it('serializes next calls and stops pulling while the response queue is full', async () => {
		const gate = Promise.withResolvers<void>()
		const provider = new RecordedProvider(
			[{ result: { content: 'abc' }, deltas: ['a', 'b', 'c'] }],
			gate.promise,
		)
		const signal = new AbortController().signal
		const reader = requireValue(
			new RelayStream({ provider, request: { messages: [] }, signal }).response.body,
		).getReader()
		try {
			const first = reader.read()
			const second = reader.read()
			await waitForDelay()
			expect(provider.steps).toBe(1)
			expect(provider.active).toBe(1)
			gate.resolve()
			expect(new TextDecoder().decode((await first).value)).toBe(
				'{"channel":"content","text":"a"}\n',
			)
			expect(new TextDecoder().decode((await second).value)).toBe(
				'{"channel":"content","text":"b"}\n',
			)
			await waitForDelay()
			expect(provider.steps).toBe(3)
			expect(provider.maximum).toBe(1)
			expect(provider.active).toBe(0)
			await reader.read()
			const final = await reader.read()
			expect(parseJSONAs(new TextDecoder().decode(final.value), relayFrameContract.is)).toEqual({
				channel: 'result',
				result: { content: 'abc' },
			})
			expect((await reader.read()).done).toBe(true)
			expect(provider.steps).toBe(4)
			expect(provider.maximum).toBe(1)
		} finally {
			gate.resolve()
			await reader.cancel()
			reader.releaseLock()
		}
		expect(getEventListeners(signal, 'abort')).toEqual([])
	})
	it('aborts upstream before iterator return and suppresses a late pending pull', async () => {
		const gate = Promise.withResolvers<void>()
		const provider = new RecordedProvider([{ content: 'late' }], gate.promise)
		const signal = new AbortController().signal
		const reader = requireValue(
			new RelayStream({ provider, request: { messages: [] }, signal }).response.body,
		).getReader()
		try {
			const pending = reader.read()
			await waitForDelay()
			expect(provider.active).toBe(1)
			await reader.cancel()
			expect(provider.returns).toBe(1)
			expect(provider.aborted).toBe(true)
			expect(await pending).toEqual({ done: true, value: undefined })
			gate.resolve()
			await waitForDelay()
			expect(provider.active).toBe(0)
			expect(provider.started).toBe(0)
			expect(getEventListeners(signal, 'abort')).toEqual([])
		} finally {
			gate.resolve()
			await reader.cancel()
			reader.releaseLock()
		}
	})
	it('links an already-aborted inbound signal without attaching an abort listener before the upstream turn starts', async () => {
		const abort = new AbortController()
		abort.abort(new Error('cancelled'))
		const provider = createScriptedProvider([{ content: 'unread' }], { recorded: true })
		const relay = new RelayStream({ provider, request: { messages: [] }, signal: abort.signal })
		expect(getEventListeners(abort.signal, 'abort')).toEqual([])
		expect(parseJSONAs(await relay.response.text(), relayFrameContract.is)).toEqual({
			channel: 'abort',
			partial: { content: '' },
		})
		expect(requireValue(provider.calls[0]).signal.aborted).toBe(true)
		expect(getEventListeners(abort.signal, 'abort')).toEqual([])
	})
	it('aborts upstream without attaching a listener when provider.stream aborts the inbound signal synchronously', async () => {
		const abort = new AbortController()
		const seen: boolean[] = []
		const base = createScriptedProvider([{ content: 'unread' }])
		const relay = new RelayStream({
			provider: {
				id: base.id,
				name: base.name,
				model: base.model,
				generate: base.generate.bind(base),
				stream: (messages, signal, tools, options) => {
					abort.abort(new Error('during-stream-start'))
					seen.push(signal.aborted)
					return base.stream(messages, signal, tools, options)
				},
			},
			request: { messages: [] },
			signal: abort.signal,
		})
		expect(seen).toEqual([false])
		expect(getEventListeners(abort.signal, 'abort')).toEqual([])
		expect(parseJSONAs(await relay.response.text(), relayFrameContract.is)).toEqual({
			channel: 'abort',
			partial: { content: '' },
		})
	})
})

describe('RelayStream — the census door refuses a member its type does not declare', () => {
	it.each(
		buildOptionDoors().filter(
			(door) => door.owner === 'RelayStream' && ['RelayStreamOptions'].includes(door.shape),
		),
	)('refuses a stray member of $shape with a structure refusal', async (door) => {
		const error = await readDoorRefusal(door)

		expect(isContractError(error) ? [error.code, error.context] : error).toEqual([
			'structure',
			{ path: ['stray'], shape: door.shape },
		])
	})

	it('lists every member each door type declares', () => {
		expectTypeOf<
			Exclude<keyof RelayStreamOptions, (typeof RELAY_STREAM_KEYS)[number]>
		>().toEqualTypeOf<never>()
	})
})
