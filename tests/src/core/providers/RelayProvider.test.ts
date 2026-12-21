import type {
	ProviderInterface,
	ProviderRequest,
	RelayFrame,
	RelayProviderOptions,
	RELAY_PROVIDER_KEYS,
} from '@src/core'
import { ContractError, isContractError, parseJSONAs, seededRandom } from '@orkestrel/contract'
import { createNDJSONParser, isNDJSONError } from '@orkestrel/ndjson'
import {
	buildChunkSequences,
	captureError,
	captureProduction,
	createRecorder,
	createRefusingFetch,
	createStreamingFetch,
	feedChunks,
	partitionChunks,
	requireValue,
	roundTripJSON,
} from '@orkestrel/test'
import {
	createRelayProvider,
	isProviderError,
	providerRequestContract,
	relayFrameContract,
	ProviderAbortError,
	ProviderError,
	RelayProvider,
} from '@src/core'
import { describe, expect, expectTypeOf, it } from 'vitest'
import {
	createHostileSerializer,
	createToolCall,
	drainProvider,
	RecordedTransport,
	RELAY_RESULT_FRAME,
	SCRIPTED_MODEL,
	buildOptionDoors,
	readDoorRefusal,
} from '../../../setup.js'

describe('RelayProvider', () => {
	it('preserves an error-body failure that races the caller abort', async () => {
		const abort = new AbortController()
		const cause = new Error('body failed')
		const transport = new RecordedTransport(
			() =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								controller.error(cause)
								abort.abort('stop')
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 503 },
				),
		)
		const provider = createRelayProvider({
			url: 'http://relay.test',
			model: SCRIPTED_MODEL,
			fetch: transport.fetch,
		})
		await expect(provider.generate([], abort.signal)).rejects.toMatchObject({
			code: 'ABORT',
			cause: { code: 'HTTP', status: 503, cause },
		})
	})
	it('exposes the configured replay policy and its default', () => {
		const provider = new RelayProvider({
			url: 'https://relay.test',
			model: SCRIPTED_MODEL,
			replay: 'turn',
		})
		expect(provider.replay).toBe('turn')
		expect(new RelayProvider({ url: 'https://relay.test', model: SCRIPTED_MODEL }).replay).toBe(
			'none',
		)
	})
	it('exposes the configured model and sends none on the wire', () => {
		const provider = new RelayProvider({ url: 'https://relay.test', model: 'qwen3:4b' })
		expect(provider.model).toBe('qwen3:4b')
		expect(provider.encode({ messages: [{ id: 'a', role: 'user', content: 'ping' }] })).toEqual({
			messages: [{ id: 'a', role: 'user', content: 'ping' }],
		})
	})

	it('sends the snapshot of hostile parameters and never consults their serializer', async () => {
		const transport = new RecordedTransport(() => new Response(RELAY_RESULT_FRAME))
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: transport.fetch,
		})
		const request: ProviderRequest = {
			messages: [],
			tools: [{ name: 'hostile', parameters: createHostileSerializer() }],
		}
		expect(
			await provider.generate(request.messages, new AbortController().signal, request.tools),
		).toEqual({ content: 'answer' })
		const sent = await requireValue(transport.requests[0]).text()
		expect(sent).toBe('{"messages":[],"tools":[{"name":"hostile","parameters":{"x":1}}]}')
		expect(parseJSONAs(sent, providerRequestContract.is)).toEqual({
			messages: [],
			tools: [{ name: 'hostile', parameters: { x: 1 } }],
		})
	})
	it('sends the snapshot of a hostile schema and never consults its serializer', async () => {
		const transport = new RecordedTransport(() => new Response(RELAY_RESULT_FRAME))
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: transport.fetch,
		})
		const request: ProviderRequest = {
			messages: [],
			options: { schema: createHostileSerializer() },
		}
		expect(
			await provider.generate(
				request.messages,
				new AbortController().signal,
				undefined,
				request.options,
			),
		).toEqual({ content: 'answer' })
		const sent = await requireValue(transport.requests[0]).text()
		expect(sent).toBe('{"messages":[],"options":{"schema":{"x":1}}}')
		expect(parseJSONAs(sent, providerRequestContract.is)).toEqual({
			messages: [],
			options: { schema: { x: 1 } },
		})
	})
	it('sends the snapshot of hostile call arguments and never consults their serializer', async () => {
		const transport = new RecordedTransport(() => new Response(RELAY_RESULT_FRAME))
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: transport.fetch,
		})
		const request: ProviderRequest = {
			messages: [
				{
					id: 'message',
					role: 'assistant',
					content: '',
					calls: [createToolCall({ arguments: createHostileSerializer() })],
				},
			],
		}
		expect(await provider.generate(request.messages, new AbortController().signal)).toEqual({
			content: 'answer',
		})
		const sent = await requireValue(transport.requests[0]).text()
		expect(parseJSONAs(sent, providerRequestContract.is)).toEqual({
			messages: [
				{
					id: 'message',
					role: 'assistant',
					content: '',
					calls: [createToolCall({ arguments: { x: 1 } })],
				},
			],
		})
	})
	it('returns the factory provider behind the shared provider interface', async () => {
		expectTypeOf(createRelayProvider).returns.toEqualTypeOf<ProviderInterface>()
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch([RELAY_RESULT_FRAME]),
		})
		expect(provider.name).toBe('relay')
		expect(provider.replay).toBe('none')
		expect(await provider.generate([], new AbortController().signal)).toEqual({
			content: 'answer',
		})
	})
	it('refuses a request whose getter throws and carries the read failure as the cause', () => {
		const failure = new Error('hostile read')
		const refusal = captureError(() =>
			new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL }).encode({
				messages: [
					{
						id: 'ask',
						role: 'user',
						get content(): string {
							throw failure
						},
					},
				],
			}),
		)
		if (!(refusal instanceof ProviderError)) throw new Error('the projection was not refused')
		expect(refusal.code).toBe('PROTOCOL')
		expect(refusal.message).toBe('relay request is not JSON')
		expect(refusal.cause).toBe(failure)
	})
	it('carries the projection failure as the refusal cause', () => {
		const provider = new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL })
		const refusal = captureError(() =>
			provider.encode({
				messages: [],
				tools: [{ name: 'invalid', parameters: { value: Infinity } }],
			}),
		)
		if (!(refusal instanceof ProviderError)) throw new Error('the projection was not refused')
		expect(refusal.code).toBe('PROTOCOL')
		expect(refusal.message).toBe('relay request is not JSON')
		expect(refusal.cause).toBeInstanceOf(ContractError)
	})
	it('owns a valid request snapshot without changing its JSON values', () => {
		const provider = new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL })
		const parameters = { x: 1 }
		const schema = { type: 'object' }
		const request: ProviderRequest = {
			messages: [],
			tools: [{ name: 'valid', parameters }],
			options: { schema },
		}
		const snapshot = provider.encode(request)
		if (!providerRequestContract.is(snapshot)) throw new Error('invalid request snapshot')
		expect(parseJSONAs(JSON.stringify(snapshot), providerRequestContract.is)).toEqual(request)
		parameters.x = 2
		schema.type = 'string'
		expect(parseJSONAs(JSON.stringify(snapshot), providerRequestContract.is)).toEqual({
			messages: [],
			tools: [{ name: 'valid', parameters: { x: 1 } }],
			options: { schema: { type: 'object' } },
		})
	})
	it('refuses an error frame carrying a decorative code member', () => {
		expectTypeOf<Extract<RelayFrame, { channel: 'error' }>>().toEqualTypeOf<{
			readonly channel: 'error'
			readonly message: string
		}>()
		const provider = new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL })
		const frame = { channel: 'error', code: 'PROVIDER', message: 'unavailable' }
		expect(relayFrameContract.is(frame)).toBe(false)
		expect(() => provider.read(frame)).toThrow('invalid relay frame')
		expect(relayFrameContract.is({ channel: 'error', message: 'unavailable' })).toBe(true)
	})
	it('projects declared request fields and omits extra execution context before a JSON round trip', () => {
		const provider = new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL })
		const call = {
			...createToolCall({ arguments: { x: 1 } }),
			context: { signal: new AbortController().signal, caller: { subject: 'local-only' } },
		}
		const request: ProviderRequest = {
			messages: [
				{
					id: 'message',
					role: 'assistant',
					content: 'answer',
					images: ['image'],
					calls: [call],
				},
				{ id: 'answer', role: 'tool', content: '2', call: 'c1' },
				{ id: 'unnamed', role: 'tool', content: '3' },
			],
			tools: [{ name: 'add', description: 'Adds values', parameters: { x: { type: 'number' } } }],
			options: { think: false, schema: { type: 'object' } },
		}
		const wire = provider.encode(request)
		expect(providerRequestContract.is(wire)).toBe(true)
		expect(parseJSONAs(JSON.stringify(wire), providerRequestContract.is)).toEqual(wire)
		expect(wire).toEqual({
			...request,
			messages: [
				{ ...request.messages[0], calls: [createToolCall({ arguments: { x: 1 } })] },
				...request.messages.slice(1),
			],
		})
		expect(JSON.stringify(wire)).toContain(
			'{"id":"answer","role":"tool","content":"2","call":"c1"},{"id":"unnamed","role":"tool","content":"3"}',
		)
		expect(request.messages[0]?.calls?.[0]).toBe(call)
		expect(call.context.caller).toEqual({ subject: 'local-only' })
	})
	it('carries thinking in the relay body and exposes the replay policy', () => {
		const provider = new RelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			replay: 'turn',
		})
		const wire = provider.encode({
			messages: [
				{ id: 'a', role: 'assistant', content: 'answer', thinking: 'weigh the fares' },
				{ id: 'b', role: 'assistant', content: 'plain' },
			],
		})
		expect(wire).toEqual({
			messages: [
				{ id: 'a', role: 'assistant', content: 'answer', thinking: 'weigh the fares' },
				{ id: 'b', role: 'assistant', content: 'plain' },
			],
		})
		expect(provider.replay).toBe('turn')
		expect(new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL }).replay).toBe(
			'none',
		)
	})
	it('rejects non-JSON arguments before fetching', async () => {
		const transport = createRefusingFetch()
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: transport.fetch,
		})
		await expect(
			provider.generate(
				[
					{
						id: 'message',
						role: 'assistant',
						content: '',
						calls: [createToolCall({ arguments: { invalid: createToolCall } })],
					},
				],
				new AbortController().signal,
			),
		).rejects.toMatchObject({ code: 'PROTOCOL', message: 'relay request is not JSON' })
		expect(transport.signals).toEqual([])
	})
	it('rejects non-JSON parameters and schema', () => {
		const provider = new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL })
		expect(() =>
			provider.encode({
				messages: [],
				tools: [{ name: 'invalid', parameters: { value: Infinity } }],
			}),
		).toThrow('relay request is not JSON')
		expect(() =>
			provider.encode({ messages: [], options: { schema: { value: createToolCall } } }),
		).toThrow('relay request is not JSON')
	})
	it('maps validated thinking and content frames and keeps literal thinking tags', async () => {
		const content = '<think>literal</think>'
		const result = { content, thinking: 'reason' }
		const frames = [
			{ channel: 'thinking', text: 'reason' },
			{ channel: 'content', text: content },
			{ channel: 'result', result },
		]
		for (const frame of frames) expect(relayFrameContract.is(roundTripJSON(frame))).toBe(true)
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch(frames.map((frame) => `${JSON.stringify(frame)}\n`)),
		})
		expect(await drainProvider(provider.stream([], new AbortController().signal))).toEqual({
			deltas: frames.slice(0, 2),
			result,
		})
	})
	it('reconstructs an abort frame with its complete partial and an unaborted local signal', async () => {
		const partial = {
			content: 'partial',
			thinking: 'reason',
			tools: [createToolCall()],
			usage: { prompt: 1, completion: 2, total: 3 },
		}
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch([JSON.stringify({ channel: 'abort', partial }) + '\n']),
		})
		const signal = new AbortController().signal
		await expect(provider.generate([], signal)).rejects.toEqual(new ProviderAbortError(partial))
		expect(signal.aborted).toBe(false)
	})
	it('refuses malformed frames and missing terminal results', async () => {
		const provider = new RelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch(['{"channel":"content","text":"prefix"}\n']),
		})
		expect(() => provider.read({ channel: 'content', text: 4 })).toThrow('invalid relay frame')
		expect(() => provider.read({ channel: 'error', code: 'HTTP', message: 'secret' })).toThrow(
			'invalid relay frame',
		)
		await expect(provider.generate([], new AbortController().signal)).rejects.toMatchObject({
			code: 'PROTOCOL',
		})
	})
	it('recovers a fragmented unterminated final result with fresh framing per call', async () => {
		const provider = new RelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch(['{"channel":"res', 'ult","result":{"content":"answer"}}']),
		})
		expect(provider.name).toBe('relay')
		expect(provider.frame()).not.toBe(provider.frame())
		expect(await provider.generate([], new AbortController().signal)).toEqual({ content: 'answer' })
		expect(await provider.generate([], new AbortController().signal)).toEqual({ content: 'answer' })
		const parser = provider.frame()
		expect(parser.parse('{"channel":"content","text":"discard"}')).toEqual([])
		parser.clear()
		expect(provider.finish(parser)).toEqual([])
		expect(requireValue(provider.id)).toBeTypeOf('string')
	})
	it('refuses a non-object line by default', () => {
		const provider = new RelayProvider({ url: 'http://relay.test/', model: SCRIPTED_MODEL })
		const record = captureError(() => provider.frame().parse('[]\n'))
		if (!isNDJSONError(record)) throw new Error('the non-object line was not refused')
		expect(record.code).toBe('RECORD')
		const syntax = captureError(() => provider.frame().parse('invalid\n'))
		if (!isNDJSONError(syntax)) throw new Error('the malformed line was not refused')
		expect(syntax.code).toBe('SYNTAX')
	})
	it('calls a supplied factory once per call', async () => {
		const recorder = createRecorder()
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			parser: () => {
				recorder.handler()
				return createNDJSONParser({ strict: true })
			},
			fetch: createStreamingFetch([RELAY_RESULT_FRAME]),
		})
		expect(await provider.generate([], new AbortController().signal)).toEqual({ content: 'answer' })
		expect(await provider.generate([], new AbortController().signal)).toEqual({ content: 'answer' })
		expect(recorder.count).toBe(2)
	})
	it('skips a malformed line when lenient', async () => {
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			parser: () => createNDJSONParser({ strict: false }),
			fetch: createStreamingFetch(['invalid\n', RELAY_RESULT_FRAME]),
		})
		expect(await provider.generate([], new AbortController().signal)).toEqual({ content: 'answer' })
	})
	it('rejects a refused line as PROTOCOL', async () => {
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch(['[]\n']),
		})
		const settled = await captureProduction(() =>
			provider.generate([], new AbortController().signal),
		)
		if (settled.status === 'fulfilled') throw new Error('the refused line resolved the call')
		const refusal: unknown = settled.reason
		if (!isProviderError(refusal)) throw new Error('the refusal is not a provider error')
		expect(refusal.code).toBe('PROTOCOL')
		expect(refusal.message).toBe('provider error: malformed wire record')
		if (!isNDJSONError(refusal.cause)) throw new Error('the cause is not the parser refusal')
		expect(refusal.cause.code).toBe('RECORD')
	})
	it('rejects a refused tail as PROTOCOL', async () => {
		const provider = createRelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
			fetch: createStreamingFetch(['{"channel":']),
		})
		const settled = await captureProduction(() =>
			provider.generate([], new AbortController().signal),
		)
		if (settled.status === 'fulfilled') throw new Error('the refused tail resolved the call')
		const refusal: unknown = settled.reason
		if (!isProviderError(refusal)) throw new Error('the refusal is not a provider error')
		expect(refusal.code).toBe('PROTOCOL')
		expect(refusal.message).toBe('provider error: malformed wire record')
		if (!isNDJSONError(refusal.cause)) throw new Error('the cause is not the parser refusal')
		expect(refusal.cause.code).toBe('SYNTAX')
	})
	it('parses framed NDJSON lines identically across fixed, two-way, and random chunk sequences', () => {
		const provider = new RelayProvider({
			url: 'http://relay.test/',
			model: SCRIPTED_MODEL,
		})
		const frames = [
			{ channel: 'thinking', text: 'plan step' },
			{ channel: 'content', text: 'Answer: 42' },
			{ channel: 'result', result: { content: 'Answer: 42', thinking: 'plan step' } },
		]
		const wire = frames.map((frame) => `${JSON.stringify(frame)}\n`).join('')
		const sequences = [
			...buildChunkSequences(wire),
			partitionChunks(wire, seededRandom(1)),
			partitionChunks(wire, seededRandom(2)),
		]
		for (const chunks of sequences) {
			expect(feedChunks(provider.frame(), chunks)).toEqual(frames)
		}
	})
})

describe('RelayProvider — the census door refuses a member its type does not declare', () => {
	it.each(
		buildOptionDoors().filter(
			(door) => door.owner === 'RelayProvider' && ['RelayProviderOptions'].includes(door.shape),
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
			Exclude<keyof RelayProviderOptions, (typeof RELAY_PROVIDER_KEYS)[number]>
		>().toEqualTypeOf<never>()
	})
})

describe('RelayProvider — adapter wire round-trip and validation', () => {
	it('forwards options.adapter on the wire and admits result.adapter without changing unadapted payloads', () => {
		const relay = new RelayProvider({ url: 'https://relay.example/relay', model: SCRIPTED_MODEL })
		const plain = JSON.stringify(relay.encode({ messages: [], options: { think: false } }))
		expect(plain).toBe('{"messages":[],"options":{"think":false}}')

		const adapted = JSON.stringify(
			relay.encode({ messages: [], options: { think: true, adapter: 'ts-fix' } }),
		)
		expect(adapted).toBe('{"messages":[],"options":{"think":true,"adapter":"ts-fix"}}')
		expect(parseJSONAs(adapted, providerRequestContract.is)).toEqual({
			messages: [],
			options: { think: true, adapter: 'ts-fix' },
		})

		const badRequest = captureError(() =>
			relay.encode({ messages: [], options: { adapter: 'bad#label' } }),
		)
		expect(isProviderError(badRequest) ? badRequest.code : badRequest).toBe('PROTOCOL')

		const frame = relay.read({
			channel: 'result',
			result: { content: 'ok', adapter: 'digest01' },
		})
		expect(frame.result).toEqual({ content: 'ok', adapter: 'digest01' })

		const badFrame = captureError(() =>
			relay.read({
				channel: 'result',
				result: { content: 'ok', adapter: '   ' },
			}),
		)
		expect(isProviderError(badFrame) ? badFrame.code : badFrame).toBe('PROTOCOL')

		const baseEncoded = JSON.stringify(relay.encode({ messages: [], options: { adapter: [] } }))
		expect(baseEncoded).toBe('{"messages":[],"options":{"adapter":[]}}')
		expect(parseJSONAs(baseEncoded, providerRequestContract.is)).toEqual({
			messages: [],
			options: { adapter: [] },
		})

		const multiEncoded = JSON.stringify(
			relay.encode({ messages: [], options: { adapter: ['b', 'a', 'a'] } }),
		)
		expect(multiEncoded).toBe('{"messages":[],"options":{"adapter":["a","b"]}}')
		expect(parseJSONAs(multiEncoded, providerRequestContract.is)).toEqual({
			messages: [],
			options: { adapter: ['a', 'b'] },
		})

		const badArrayRequest = captureError(() =>
			relay.encode({ messages: [], options: { adapter: ['ok', 'bad#label'] } }),
		)
		expect(isProviderError(badArrayRequest) ? badArrayRequest.code : badArrayRequest).toBe(
			'PROTOCOL',
		)

		const multiFrame = relay.read({
			channel: 'result',
			result: { content: 'ok', adapter: ['z', 'a', 'z'] },
		})
		expect(multiFrame.result).toEqual({ content: 'ok', adapter: ['a', 'z'] })
		expect(Object.isFrozen(multiFrame.result?.adapter)).toBe(true)

		const abortErr = captureError(() =>
			relay.read({
				channel: 'abort',
				partial: { content: 'cut', adapter: ['b', 'a', 'a'] },
			}),
		)
		expect(abortErr instanceof ProviderAbortError ? abortErr.partial.adapter : abortErr).toEqual([
			'a',
			'b',
		])
		expect(
			abortErr instanceof ProviderAbortError ? Object.isFrozen(abortErr.partial.adapter) : false,
		).toBe(true)

		const badArrayFrame = captureError(() =>
			relay.read({
				channel: 'result',
				result: { content: 'ok', adapter: ['ok', '   '] },
			}),
		)
		expect(isProviderError(badArrayFrame) ? badArrayFrame.code : badArrayFrame).toBe('PROTOCOL')
	})
})
