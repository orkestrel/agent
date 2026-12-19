import type {
	ProviderDelta,
	ProviderResult,
	RelayFrame,
	RelayStreamInterface,
	RelayStreamOptions,
} from './types.js'
import type { ThinkingReplay } from '../types.js'
import { refuseOptionKeys } from '@orkestrel/contract'
import { RELAY_CONTENT_TYPE, RELAY_PROVIDER_MESSAGE, RELAY_STREAM_KEYS } from './constants.js'
import { ProviderError, isProviderAbortError } from './errors.js'
import { relayFrameContract } from './contracts.js'
import { stripThinking } from '../helpers.js'

/**
 * Streams a provider call as validated NDJSON frames under response backpressure.
 *
 * @remarks
 * Cancellation aborts upstream before returning its iterator. Request listeners are
 * released on settlement. Unexpected provider failures carry a fixed public message.
 * An inbound abort leaves the response body neither closed nor errored — a server runtime
 * cancels that body when the client disconnects — so a consumer that aborts the inbound
 * signal itself must cancel the body rather than keep reading it.
 *
 * @example
 * ```ts
 * import type { ProviderInterface } from '@orkestrel/agent'
 * import { RelayStream } from '@orkestrel/agent'
 *
 * export function respond(provider: ProviderInterface, signal: AbortSignal): Response {
 * 	return new RelayStream({ provider, request: { messages: [] }, signal }).response
 * }
 * ```
 */
export class RelayStream implements RelayStreamInterface {
	static readonly #encoder = new TextEncoder()
	readonly #replay: ThinkingReplay
	readonly #upstream = new AbortController()
	readonly #iterator: AsyncGenerator<ProviderDelta, ProviderResult>
	readonly #signal: AbortSignal
	readonly #listener: () => void
	readonly #response: Response
	#settled = false

	constructor(options: RelayStreamOptions) {
		refuseOptionKeys(options, RELAY_STREAM_KEYS, 'RelayStream', 'RelayStreamOptions')
		this.#replay = options.provider.replay ?? 'none'
		this.#signal = options.signal
		this.#listener = this.#abort.bind(this)
		if (this.#signal.aborted) this.#abortProvider()
		this.#iterator = options.provider.stream(
			stripThinking(options.request.messages, this.#replay),
			this.#upstream.signal,
			options.request.tools,
			options.request.options,
		)
		if (this.#signal.aborted) {
			if (!this.#upstream.signal.aborted) this.#abortProvider()
		} else {
			this.#signal.addEventListener('abort', this.#listener, { once: true })
		}
		this.#response = new Response(
			new ReadableStream<Uint8Array>({
				pull: this.#pull.bind(this),
				cancel: this.#abort.bind(this),
			}),
			{ headers: { 'content-type': RELAY_CONTENT_TYPE, 'cache-control': 'no-store' } },
		)
	}

	/** Exposes the pull-driven response for the provider call. */
	get response(): Response {
		return this.#response
	}

	async #pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
		if (this.#settled) return
		try {
			const step = await this.#iterator.next()
			if (this.#settled) return
			this.#write(controller, step.done ? { channel: 'result', result: step.value } : step.value)
			if (step.done) this.#finish(controller)
		} catch (error) {
			if (this.#settled) return
			const frame: RelayFrame = isProviderAbortError(error)
				? { channel: 'abort', partial: error.partial }
				: { channel: 'error', message: RELAY_PROVIDER_MESSAGE }
			this.#write(
				controller,
				relayFrameContract.is(frame)
					? frame
					: { channel: 'error', message: RELAY_PROVIDER_MESSAGE },
			)
			this.#finish(controller)
			this.#abortProvider()
			await this.#return()
		}
	}

	async #abort(): Promise<void> {
		if (this.#settled) return
		this.#settled = true
		this.#abortProvider()
		try {
			await this.#return()
		} finally {
			this.#release()
		}
	}

	async #return(): Promise<void> {
		try {
			await this.#iterator.return({ content: '' })
		} catch {
			// A settled response has no error channel for upstream cleanup failures.
		}
	}

	#write(controller: ReadableStreamDefaultController<Uint8Array>, frame: RelayFrame): void {
		if (!relayFrameContract.is(frame)) throw new ProviderError('PROTOCOL', 'invalid relay frame')
		controller.enqueue(RelayStream.#encoder.encode(`${JSON.stringify(frame)}\n`))
	}

	#finish(controller: ReadableStreamDefaultController<Uint8Array>): void {
		this.#settled = true
		this.#release()
		controller.close()
	}

	#abortProvider(): void {
		this.#upstream.abort(this.#signal.reason)
	}

	#release(): void {
		this.#signal.removeEventListener('abort', this.#listener)
	}
}
