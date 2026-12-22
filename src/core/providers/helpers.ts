import type {
	AnswerMeasure,
	FailureRead,
	ProviderDelta,
	ProviderInterface,
	ProviderOptions,
	ProviderRequest,
	ProviderResult,
	RelayOptions,
	RelayRefusal,
	SystemOneAnswer,
	SystemOneQuestion,
	SystemOneUsage,
	TextRead,
} from './types.js'
import type { JudgeAnswer, JudgeQuestion, JudgeResult, Message, Refusal } from '../types.js'
import type { TokenUsage } from '@orkestrel/budget'
import type { Result } from '@orkestrel/contract'
import type { ToolCall, ToolDefinition } from '@orkestrel/tool'
import { isTokenUsage } from '@orkestrel/budget'
import {
	attempt,
	boundsOf,
	canonicalStringify,
	ContractError,
	failure,
	isArray,
	isFunction,
	isNumber,
	isObject,
	isString,
	preview,
	success,
} from '@orkestrel/contract'
import { JudgeError, ProviderError } from './errors.js'
import { MAX_ERROR_BODY_LENGTH } from './constants.js'
import { isProviderResult } from './validators.js'
import { requireAdapterLabels, sanitizeUsage, sumUsage } from '../helpers.js'
import { isAdapterLabels } from '../validators.js'

/**
 * Assembles a provider result with only populated optional fields.
 *
 * @param content - The authoritative answer
 * @param thinking - The joined reasoning
 * @param tools - The accumulated calls
 * @param usage - The reported token usage
 * @param truncated - Whether the model stopped at its own limit, or undefined when the wire did not report it
 * @param adapter - Optional opaque adapter label or label array that served the turn (`[]` selects the explicit unadapted base; arrays are deduplicated, sorted lexicographically, and frozen)
 * @returns The assembled result
 * @example
 * ```ts
 * buildProviderResult('ok', '', [], undefined, undefined) // { content: 'ok' }
 * ```
 */
export function buildProviderResult(
	content: string,
	thinking: string,
	tools: readonly ToolCall[],
	usage: TokenUsage | undefined,
	truncated: boolean | undefined,
	adapter?: string | readonly string[],
): ProviderResult {
	const canonicalAdapter =
		adapter === undefined
			? undefined
			: requireAdapterLabels(adapter, 'buildProviderResult', ['adapter'])
	return {
		content,
		...(thinking.length === 0 ? {} : { thinking }),
		...(tools.length === 0 ? {} : { tools }),
		...(usage === undefined ? {} : { usage }),
		...(truncated === undefined ? {} : { truncated }),
		...(canonicalAdapter === undefined ? {} : { adapter: canonicalAdapter }),
	}
}

/**
 * Reads a foreign delta's two members once into an owned copy, the value a run checks and consumes.
 *
 * @remarks
 * A stream checks every delta, so this is a hand read rather than a record guard. Reading each member
 * once means a getter can't pass the check with one value and hand the run another. Unknown members
 * and a class instance pass, and an unreadable member reads as no delta.
 *
 * @param value - The value the stream yielded
 * @returns The owned delta, or undefined when the value is not one
 *
 * @example
 * ```ts
 * readProviderDelta({ channel: 'content', text: 'Hi' }) // { channel: 'content', text: 'Hi' }
 * readProviderDelta({ channel: 'audio', text: 'Hi' }) // undefined
 * ```
 */
export function readProviderDelta(value: unknown): ProviderDelta | undefined {
	if (typeof value !== 'object' || value === null) return undefined
	try {
		const { channel, text }: { readonly channel?: unknown; readonly text?: unknown } = value
		return (channel === 'content' || channel === 'thinking') && typeof text === 'string'
			? { channel, text }
			: undefined
	} catch {
		return undefined
	}
}

/**
 * Owns a provider's settled result: reads each published member of the foreign value once into a fresh
 * record, checks that copy, and returns it, or throws a coded error the run rejects with.
 *
 * @remarks
 * The check is {@link isProviderResult}, so a class instance carrying the published members passes and
 * an unknown member is left behind. `usage` is copied count by count; `tools` keeps the array the
 * provider returned. An absent `usage` stays absent, which the loop bills as its estimate.
 *
 * @param value - The value a provider's stream returned
 * @returns The owned result
 * @throws {ProviderError} Thrown when the value does not carry the published members (code `PROTOCOL`)
 *
 * @example
 * ```ts
 * requireProviderResult({ content: 'answer', extra: true }) // { content: 'answer' }
 * requireProviderResult({}) // throws ProviderError ('PROTOCOL')
 * ```
 */
export function requireProviderResult(value: unknown): ProviderResult {
	const owned = attempt(() => {
		if (!isObject(value) && !isFunction(value)) return undefined
		const thinking = Reflect.get(value, 'thinking')
		const tools = Reflect.get(value, 'tools')
		const usage = Reflect.get(value, 'usage')
		const truncated = Reflect.get(value, 'truncated')
		const adapter = Reflect.get(value, 'adapter')
		return {
			content: Reflect.get(value, 'content'),
			...(thinking === undefined ? {} : { thinking }),
			...(tools === undefined ? {} : { tools }),
			...(usage === undefined
				? {}
				: {
						usage: isObject(usage)
							? {
									prompt: Reflect.get(usage, 'prompt'),
									completion: Reflect.get(usage, 'completion'),
									total: Reflect.get(usage, 'total'),
								}
							: usage,
					}),
			...(truncated === undefined ? {} : { truncated }),
			...(adapter === undefined ? {} : { adapter }),
		}
	})
	if (owned.success && isProviderResult(owned.value)) {
		if (owned.value.adapter === undefined) return owned.value
		return {
			...owned.value,
			adapter: requireAdapterLabels(owned.value.adapter, 'requireProviderResult', ['adapter']),
		}
	}
	throw new ProviderError(
		'PROTOCOL',
		`provider error: a provider must return string content, with thinking, tools, usage, truncated, and adapter absent or of their published types, and usage counts finite and nonnegative; received ${preview(owned.success ? owned.value : value)}`,
		owned.success ? undefined : { cause: owned.error },
	)
}

/**
 * Returns the model a provider serves, read once, or throws a coded error before the agent,
 * ledger, or funnel that would hold the provider is built.
 *
 * @remarks
 * A provider is a foreign implementation, so the helper reads its `model` member once and never lets
 * the read throw: a provider that is not an object, a throwing getter, a member that is not a string,
 * and the empty string all refuse. The error's `context` carries the path `['provider', 'model']`,
 * the limit `'non-empty string'`, and a preview of the value read.
 *
 * @param provider - The provider passed to `createAgent`, `createLedger`, or `createFunnel`
 * @param owner - The constructor the refusal names
 * @returns The provider's `model`
 * @throws {ContractError} Thrown when `model` is missing, not a string, or empty (code `'placement'`)
 *
 * @example
 * ```ts
 * const browser = createRelayProvider({ url: 'https://app.example/relay', model: 'qwen3:4b' })
 * requireProviderModel(browser, 'Agent') // 'qwen3:4b'
 * requireProviderModel({ ...browser, model: '' }, 'Agent') // throws ContractError ('placement')
 * ```
 */
export function requireProviderModel(
	provider: ProviderInterface,
	owner: 'Agent' | 'Ledger' | 'Funnel',
): string {
	const read = attempt(() => Reflect.get(provider, 'model'))
	const model: unknown = read.success ? read.value : undefined
	if (isString(model) && model !== '') return model
	throw new ContractError(
		`${owner}: provider.model must be a non-empty string naming the model the provider serves; received ${preview(model)}`,
		{
			code: 'placement',
			context: { path: ['provider', 'model'], limit: 'non-empty string', received: preview(model) },
		},
	)
}

/**
 * Cancels a stream reader and releases its lock, swallowing a cancellation failure so the
 * caller's own outcome stands.
 *
 * @param reader - The reader to cancel and release
 * @returns A promise that settles after the lock is released
 *
 * @example
 * ```ts
 * const body = new Response('answer').body
 * if (body !== null) await releaseReader(body.getReader())
 * ```
 */
export async function releaseReader(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
	try {
		await reader.cancel()
	} catch {
		// Preserve the caller's outcome when the source refuses cancellation.
	} finally {
		reader.releaseLock()
	}
}

/**
 * Arms signal propagation to a byte reader and returns the controller that removes the listener.
 *
 * @param reader - The reader whose pending read an abort releases
 * @param signal - The optional caller signal
 * @returns The listener cleanup controller after any already-aborted cancellation settles
 * @example
 * ```ts
 * const reader = new ReadableStream<Uint8Array>().getReader()
 * const cleanup = await armReaderAbort(reader, new AbortController().signal)
 * cleanup.abort()
 * await releaseReader(reader)
 * ```
 */
export async function armReaderAbort(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	signal: AbortSignal | undefined,
): Promise<AbortController> {
	const cleanup = new AbortController()
	signal?.addEventListener(
		'abort',
		() => {
			void reader.cancel(signal.reason).catch(() => {
				// Preserve the caller's outcome when source cancellation rejects.
			})
		},
		{ once: true, signal: cleanup.signal },
	)
	if (signal?.aborted) {
		await reader.cancel(signal.reason).catch(() => {
			// An already-aborted read retains the same cancellation contract.
		})
		cleanup.abort()
	}
	return cleanup
}

/**
 * Reads a bounded HTTP failure excerpt and preserves an unreadable body's cause.
 *
 * @remarks
 * Both HTTP engines, the provider and the judge, translate a non-OK response here and throw
 * their own coded error from the result. When the excerpt is read and `signal` has aborted, the
 * abort is the call's outcome, so the signal's reason is thrown. When the body read fails, the
 * failure is returned as `cause` whether or not `signal` has aborted, so a read that raced the
 * abort stays recorded on the error the caller throws.
 *
 * @param response - The failed HTTP response
 * @param prefix - The error taxonomy prefix, including its trailing colon
 * @param signal - The call's combined caller and deadline signal
 * @returns The status message with any excerpt, the response status, and any body-read failure
 * @throws Thrown when the excerpt is read after `signal` aborts, with the signal's reason
 * @example
 * ```ts
 * await readFailure(new Response('unavailable', { status: 503 }), 'provider error:', new AbortController().signal)
 * // { message: 'provider error: 503 - unavailable', status: 503 }
 * ```
 */
export async function readFailure(
	response: Response,
	prefix: string,
	signal: AbortSignal,
): Promise<FailureRead> {
	const status = response.status
	const body = response.body
	if (body === null) {
		signal.throwIfAborted()
		return { message: `${prefix} ${status}`, status }
	}
	return readBodyText(body, MAX_ERROR_BODY_LENGTH, signal).then(
		(read) => {
			signal.throwIfAborted()
			return { message: `${prefix} ${status}${read.text === '' ? '' : ` - ${read.text}`}`, status }
		},
		(cause: unknown) => ({
			message: `${prefix} ${status} - (error body unavailable)`,
			status,
			...(cause === undefined ? {} : { cause }),
		}),
	)
}

/**
 * Reads a UTF-8 prefix of a byte stream and cancels its remainder.
 *
 * @remarks
 * The `limit` parameter bounds bytes passed to the decoder, including a partial final
 * character. An omitted limit reads to completion. A source may deliver a chunk larger
 * than the remaining limit; its unused bytes are discarded without decoding.
 * The read can overshoot by one source chunk. An abort leaves completion false.
 *
 * @param body - The readable byte stream
 * @param limit - The maximum byte prefix, or undefined for the complete stream
 * @param signal - The optional cancellation bound; abort returns the decoded prefix
 * @returns The decoded prefix and whether EOF occurred within the byte budget
 * @example
 * ```ts
 * import { readBodyText } from '@orkestrel/agent'
 *
 * const body = new Response('answer').body
 * if (body !== null) await readBodyText(body, 3) // { text: 'ans', complete: false }
 * ```
 */
export async function readBodyText(
	body: ReadableStream<Uint8Array>,
	limit?: number,
	signal?: AbortSignal,
): Promise<TextRead> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	try {
		const cleanup = await armReaderAbort(reader, signal)
		try {
			// Each step's decoded text and the byte budget left after it: the next read's budget is the
			// latest step's, and the text joins every step.
			const steps: Array<{ readonly text: string; readonly remaining: number }> = []
			for (;;) {
				const remaining = steps.at(-1)?.remaining ?? limit ?? Infinity
				const step = remaining > 0 && signal?.aborted !== true ? await reader.read() : undefined
				if (step === undefined || signal?.aborted === true || step.done) {
					return {
						text: steps.map((one) => one.text).join('') + decoder.decode(),
						complete: step?.done === true && signal?.aborted !== true,
					}
				}
				const bytes = step.value.subarray(0, remaining)
				steps.push({
					text: decoder.decode(bytes, { stream: true }),
					remaining: remaining - bytes.byteLength,
				})
			}
		} finally {
			cleanup.abort()
		}
	} finally {
		await releaseReader(reader)
	}
}

/**
 * Decodes UTF-8 chunks with a final flush and releases the stream on every exit.
 *
 * @param body - The readable byte stream
 * @param signal - The optional cancellation bound; abort ends iteration without further chunks
 * @returns Decoded text chunks, including a held decoder tail
 * @example
 * ```ts
 * const body = new Response('answer').body
 * if (body !== null) for await (const chunk of readChunks(body)) render(chunk)
 * ```
 */
export async function* readChunks(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<string> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	try {
		const cleanup = await armReaderAbort(reader, signal)
		try {
			if (signal?.aborted) return
			for (;;) {
				const step = await reader.read()
				if (signal?.aborted) return
				if (step.done) break
				const chunk = decoder.decode(step.value, { stream: true })
				if (chunk.length > 0) yield chunk
			}
			const tail = decoder.decode()
			if (tail.length > 0) yield tail
		} finally {
			cleanup.abort()
		}
	} finally {
		await releaseReader(reader)
	}
}

/**
 * Derives the winner, its probability, the published confidence, and a score answer's expected
 * level from a judge answer's distribution.
 *
 * @remarks
 * The winner is the first strictly greatest candidate in enumeration order: an option name in
 * criteria order for a fresh answer and in the order its store returned for a restored record,
 * a level index, or `'false'` then `'true'` for a noul, so a noul of exactly 0.5
 * names `'false'`. Confidence follows the TypeSafe formulas, whatever confidence a server sent: a
 * choice reads `(max(p) - 1/n) / (1 - 1/n)`, a noul reads `|2p - 1|` (the choice formula at
 * n = 2), and a score reads `max(0, 1 - spread / even_spread)`, where `spread` sums each level's
 * probability times its distance from the winning level and `even_spread` is the mean distance
 * from the middle level. `score` is the expected level `sum(i * p_i)` and is set only for a score
 * answer.
 *
 * @param answer - The answer whose distribution is read
 * @returns The derived measures
 * @throws JudgeError Thrown when a choice or score answer has fewer than 2 candidates
 * (code `PROTOCOL`), because the confidence formulas divide by the candidate count
 * @example
 * ```ts
 * measureAnswer({ form: 'choice', probabilities: { billing: 0.88, technical: 0.12, sales: 0 } })
 * // { winner: 'billing', probability: 0.88, confidence: 0.82 } to 2 decimals
 * measureAnswer({ form: 'score', probabilities: [0, 0.57, 0.43] })
 * // { winner: '1', probability: 0.57, confidence: 0.355, score: 1.43 } to 3 decimals
 * measureAnswer({ form: 'noul', noul: 0.5 }) // { winner: 'false', probability: 0.5, confidence: 0 }
 * ```
 */
export function measureAnswer(answer: JudgeAnswer): AnswerMeasure {
	if (answer.form === 'noul') {
		const yes = answer.noul > 0.5
		return {
			winner: yes ? 'true' : 'false',
			probability: yes ? answer.noul : 1 - answer.noul,
			confidence: Math.abs(2 * answer.noul - 1),
		}
	}
	const candidates: ReadonlyArray<readonly [string, number]> =
		answer.form === 'choice'
			? Object.entries(answer.probabilities)
			: answer.probabilities.map((probability, level) => [String(level), probability])
	const count = candidates.length
	if (count < 2) {
		throw new JudgeError('PROTOCOL', 'judge error: an answer needs at least 2 candidates')
	}
	// The first strictly greatest candidate wins a tie. The spread visits a hole in a score
	// distribution as an undefined candidate, which the destructuring refuses; `reduce` skips it.
	const { winner, index, probability } = [...candidates].reduce(
		(top, [name, candidate], position) =>
			candidate > top.probability ? { winner: name, index: position, probability: candidate } : top,
		{ winner: '', index: 0, probability: -Infinity },
	)
	if (answer.form === 'choice') {
		return { winner, probability, confidence: (probability - 1 / count) / (1 - 1 / count) }
	}
	const spread = answer.probabilities.reduce(
		(sum, candidate, level) => sum + candidate * Math.abs(level - index),
		0,
	)
	const even = answer.probabilities.reduce(
		(sum, _candidate, level) => sum + Math.abs(level - (count - 1) / 2),
		0,
	)
	const score = answer.probabilities.reduce((sum, candidate, level) => sum + level * candidate, 0)
	return { winner, probability, confidence: Math.max(0, 1 - spread / (even / count)), score }
}

/**
 * Merges the results of a judge request's calls into one result.
 *
 * @remarks
 * Pure and total. Answers and refusals are joined by question id; `refusals` is omitted when no
 * call refused a question. Each call's usage passes through {@link sanitizeUsage} and the totals
 * add through {@link sumUsage}; `usage` is omitted when no call reported one. The model is the
 * first call's, or the given model when the list is empty, as the empty partial of a cancel
 * before the first call requires.
 *
 * @param model - The judge's configured model, reported when no call completed
 * @param results - The completed calls' results in call order
 * @returns The merged result
 * @example
 * ```ts
 * buildJudgeResult('tev1:0.8b', []) // { model: 'tev1:0.8b', answers: {} }
 * buildJudgeResult('jev-latest', [
 * 	{ model: 'jev-1.13.0', answers: { urgent: { form: 'noul', noul: 0.95 } } },
 * 	{ model: 'jev-1.13.0', answers: {}, refusals: { team: { missing: ['sales'] } } },
 * ])
 * // { model: 'jev-1.13.0', answers: { urgent: ... }, refusals: { team: { missing: ['sales'] } } }
 * ```
 */
export function buildJudgeResult(model: string, results: readonly JudgeResult[]): JudgeResult {
	// The spread visits a hole in `results` as an undefined result, as iteration does; `reduce` skips it.
	const calls = [...results]
	const answers = calls.reduce<Readonly<Record<string, JudgeAnswer>>>(
		(merged, result) => ({ ...merged, ...result.answers }),
		{},
	)
	const refusals = calls.reduce<Readonly<Record<string, Refusal>>>(
		(merged, result) => ({ ...merged, ...result.refusals }),
		{},
	)
	const usage = calls.reduce<TokenUsage | undefined>(
		(total, result) =>
			result.usage === undefined ? total : sumUsage(total, sanitizeUsage(result.usage)),
		undefined,
	)
	return {
		model: results[0]?.model ?? model,
		answers,
		...(Object.keys(refusals).length === 0 ? {} : { refusals }),
		...(usage === undefined ? {} : { usage }),
	}
}

/**
 * Builds a request's JSON headers, awaiting the caller's header hook inside the call's
 * cancellation bound.
 *
 * @remarks
 * The headers start with `Content-Type: application/json`; each entry the hook returns is set
 * over them, so the hook overrides the content type only when it returns that header. The hook
 * receives `signal` and races its abort, and the abort listener is removed on every exit. Both
 * HTTP engines, the provider and the judge, read their headers here.
 *
 * @param hook - The caller's header hook, or undefined for the JSON content type alone
 * @param signal - The call's combined caller and deadline signal
 * @returns The request headers
 * @throws Thrown when the signal aborts before the hook settles, with the signal's reason, and
 * when the hook throws or rejects, with the hook's own failure
 * @example
 * ```ts
 * const signal = new AbortController().signal
 * // API_KEY stands for the server's bearer key.
 * const headers = await buildProviderHeaders(() => ({ authorization: 'Bearer API_KEY' }), signal)
 * headers.get('authorization') // 'Bearer API_KEY'
 * headers.get('content-type') // 'application/json'
 * ```
 */
export async function buildProviderHeaders(
	hook: ProviderOptions['headers'],
	signal: AbortSignal,
): Promise<Headers> {
	const headers = new Headers({ 'Content-Type': 'application/json' })
	if (hook === undefined) return headers
	const cleanup = new AbortController()
	const aborted = Promise.withResolvers<never>()
	signal.addEventListener('abort', () => aborted.reject(signal.reason), {
		once: true,
		signal: cleanup.signal,
	})
	try {
		signal.throwIfAborted()
		const entries = await Promise.race([
			Promise.resolve().then(() => hook(signal)),
			aborted.promise,
		])
		for (const [key, value] of Object.entries(entries)) headers.set(key, value)
		return headers
	} finally {
		cleanup.abort()
	}
}

/**
 * Projects a provider request onto the declared members the relay wire carries.
 *
 * @remarks
 * Each message keeps `id`, `role`, `content`, and any `calls`, `call`, `images`, and `thinking`;
 * each call keeps only `id`, `name`, and `arguments`, so a local execution context never reaches
 * the wire. Each tool keeps `name` and any `description` and `parameters`, and the options keep
 * any `think`, `schema`, and `adapter`. A valid `adapter` list crosses as a frozen, sorted copy
 * without repeats, and an invalid `adapter` value crosses unchanged for the caller's validation to
 * refuse. An absent member stays absent. The projection shares every other nested value with the
 * input rather than copying it, so the caller snapshots and validates the result; a throwing
 * getter propagates its failure.
 *
 * @param request - The domain conversation and call configuration
 * @returns The request with only the members the relay wire declares
 * @example
 * ```ts
 * requestToRelay({
 * 	messages: [{ id: 'turn-1', role: 'user', content: 'Track BW-5512' }],
 * 	options: { think: false },
 * })
 * // { messages: [{ id: 'turn-1', role: 'user', content: 'Track BW-5512' }], options: { think: false } }
 * ```
 */
export function requestToRelay(request: ProviderRequest): ProviderRequest {
	return {
		messages: request.messages.map((message) => ({
			id: message.id,
			role: message.role,
			content: message.content,
			...(message.calls === undefined
				? {}
				: {
						calls: message.calls.map((call) => ({
							id: call.id,
							name: call.name,
							arguments: call.arguments,
						})),
					}),
			...(message.call === undefined ? {} : { call: message.call }),
			...(message.images === undefined ? {} : { images: message.images }),
			...(message.thinking === undefined ? {} : { thinking: message.thinking }),
		})),
		...(request.tools === undefined
			? {}
			: {
					tools: request.tools.map((tool) => ({
						name: tool.name,
						...(tool.description === undefined ? {} : { description: tool.description }),
						...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
					})),
				}),
		...(request.options === undefined
			? {}
			: {
					options: {
						...(request.options.think === undefined ? {} : { think: request.options.think }),
						...(request.options.schema === undefined ? {} : { schema: request.options.schema }),
						...(request.options.adapter === undefined
							? {}
							: {
									adapter: isAdapterLabels(request.options.adapter)
										? requireAdapterLabels(request.options.adapter, 'requestToRelay', [
												'options',
												'adapter',
											])
										: request.options.adapter,
								}),
					},
				}),
	}
}

/**
 * Projects a provider result onto the declared members the relay wire carries back to a page.
 *
 * @remarks
 * The projection keeps `content` and any `thinking`, `tools`, `usage`, and `truncated`, in that
 * order. The `adapter` that served the turn stays behind, so a page learns no label the server
 * chose, and so does every undeclared member. The projection shares every nested value with the
 * input rather than copying it, so the caller validates the result; a throwing getter propagates
 * its failure.
 *
 * @param result - The settled result or the abort partial of the upstream turn
 * @returns The result with only the members the relay wire declares
 * @example
 * ```ts
 * resultToRelay({ content: 'BW-5512 is in Lyon.', adapter: 'ts-fix' })
 * // { content: 'BW-5512 is in Lyon.' }
 * ```
 */
export function resultToRelay(result: ProviderResult): ProviderResult {
	const { content, thinking, tools, usage, truncated } = result
	return {
		content,
		...(thinking === undefined ? {} : { thinking }),
		...(tools === undefined ? {} : { tools }),
		...(usage === undefined ? {} : { usage }),
		...(truncated === undefined ? {} : { truncated }),
	}
}

/**
 * Builds the request a relay forwards under its system turn, tool definition, and adapter policy,
 * or every refusal that policy finds.
 *
 * @remarks
 * One pass collects every refused member, however many there are; {@link joinRelayRefusals} bounds
 * the body that reports them. A page `system` message is refused unless
 * `policy.system.accept` is `true`; under it, only one content-only page message at index 0 is
 * admitted. When `policy.system.text` is defined, the forwarded request starts with one composed
 * system message whose content is that text, joined with `'\n\n'` before an admitted page head's
 * content, and the page head is removed; when it is undefined, an admitted page head is forwarded
 * unchanged. A page tool definition of a declared name must equal the declared one after both are
 * projected as {@link requestToRelay} projects them, key order ignored, and the declared copy is
 * forwarded; a definition of an undeclared name is forwarded only when `policy.tools.accept` is
 * `true`; each occurrence of a name after its first is refused. Each label in the page's
 * `options.adapter` that `policy.adapters` does not list is refused, and `[]` is refused only while
 * `policy.adapters` is undefined. The forwarded tools keep the page's order and stay absent when
 * the page sent none; the messages after the head and the options pass unchanged. The helper is
 * deterministic except the composed head's id, which takes `crypto.randomUUID()`.
 *
 * @param request - The page request the relay contract admitted
 * @param policy - The relay's system turn, tool definition, and adapter policy
 * @returns The request to forward, or every refusal in message, tool, then adapter order
 * @throws {ContractError} Thrown when comparing a page definition with the declared one of its
 * name reads a `parameters` member that throws, such as a getter or a `Proxy` trap, which parsed
 * JSON never has
 * @example
 * ```ts
 * const built = buildRelayRequest(
 * 	{ messages: [{ id: 'u1', role: 'user', content: 'Track BW-5512' }] },
 * 	{ system: { text: 'Answer for the shipping desk.' } },
 * )
 * built.success && built.value.messages[0]?.content // 'Answer for the shipping desk.'
 * ```
 */
export function buildRelayRequest(
	request: ProviderRequest,
	policy: Pick<RelayOptions, 'system' | 'tools' | 'adapters'>,
): Result<ProviderRequest, readonly RelayRefusal[]> {
	const refusals: RelayRefusal[] = []
	const admits = policy.system?.accept === true
	for (const [index, message] of request.messages.entries()) {
		if (message.role !== 'system') continue
		if (!admits) {
			refusals.push({ reason: 'system', index })
			continue
		}
		if (
			index !== 0 ||
			message.thinking !== undefined ||
			message.calls !== undefined ||
			message.call !== undefined ||
			message.images !== undefined
		) {
			refusals.push({ reason: 'head', index })
		}
	}
	const declared = new Map<string, ToolDefinition>()
	const definitions = policy.tools?.definitions ?? []
	for (const tool of requestToRelay({ messages: [], tools: definitions }).tools ?? []) {
		declared.set(tool.name, tool)
	}
	const sent =
		request.tools === undefined
			? undefined
			: requestToRelay({ messages: [], tools: request.tools }).tools
	const forwarded: ToolDefinition[] = []
	const seen = new Set<string>()
	for (const [index, tool] of (sent ?? []).entries()) {
		const server = declared.get(tool.name)
		if (seen.has(tool.name)) {
			refusals.push({ reason: 'mismatch', index, name: tool.name })
		} else if (server !== undefined) {
			const encoded = canonicalStringify(server)
			if (encoded === undefined || encoded !== canonicalStringify(tool)) {
				refusals.push({ reason: 'mismatch', index, name: tool.name })
			} else forwarded.push(server)
		} else if (policy.tools?.accept === true) {
			forwarded.push(tool)
		} else refusals.push({ reason: 'tool', index, name: tool.name })
		seen.add(tool.name)
	}
	const adapter = request.options?.adapter
	if (adapter !== undefined) {
		const admitted = new Set(policy.adapters)
		const labels = isArray(adapter) ? adapter : [adapter]
		if (labels.length === 0 && policy.adapters === undefined) {
			refusals.push({ reason: 'adapter', index: 0 })
		}
		for (const [index, label] of labels.entries()) {
			if (!admitted.has(label)) refusals.push({ reason: 'adapter', index, name: label })
		}
	}
	if (refusals.length > 0) return failure(refusals)
	const text = policy.system?.text
	const first = request.messages[0]
	const page = first?.role === 'system' ? first : undefined
	const head: Message | undefined =
		text === undefined
			? undefined
			: {
					id: crypto.randomUUID(),
					role: 'system',
					content: page === undefined ? text : `${text}\n\n${page.content}`,
				}
	const messages =
		head === undefined
			? request.messages
			: [head, ...(page === undefined ? request.messages : request.messages.slice(1))]
	return success({
		messages,
		...(sent === undefined ? {} : { tools: forwarded }),
		...(request.options === undefined ? {} : { options: request.options }),
	})
}

/**
 * Joins relay refusals into the bounded text a `422` response body carries.
 *
 * @remarks
 * Each refusal takes one line, as {@link describeRelayRefusal} writes it, in the order given. A
 * list whose lines measure at most `MAX_ERROR_BODY_LENGTH` UTF-8 bytes joins whole. A longer list
 * keeps its longest prefix that fits beside a closing line, `more refused members not listed: N`,
 * where `N` counts the refusals left out, and the helper reads no refusal after the first one that
 * overflows. The bound is the one a page reads an error body to, so the closing line always
 * reaches the page.
 *
 * @param refusals - The refusals to report, in order
 * @returns The joined lines, or an empty string for an empty list
 * @example
 * ```ts
 * joinRelayRefusals([
 * 	{ reason: 'head', index: 1 },
 * 	{ reason: 'adapter', index: 0, name: 'ts-fix' },
 * ])
 * // 'messages[1]: the relay admits one system message, at index 0, carrying content only
 * // options.adapter "ts-fix": the relay refuses an adapter label it does not list; list it in adapters'
 * ```
 */
export function joinRelayRefusals(refusals: readonly RelayRefusal[]): string {
	const encoder = new TextEncoder()
	const lines: string[] = []
	for (const refusal of refusals) {
		lines.push(describeRelayRefusal(refusal))
		if (encoder.encode(lines.join('\n')).byteLength > MAX_ERROR_BODY_LENGTH) break
	}
	const whole = lines.join('\n')
	if (encoder.encode(whole).byteLength <= MAX_ERROR_BODY_LENGTH) return whole
	const closing = 'more refused members not listed: '
	while (
		encoder.encode([...lines, `${closing}${refusals.length - lines.length}`].join('\n'))
			.byteLength > MAX_ERROR_BODY_LENGTH
	) {
		lines.pop()
	}
	return [...lines, `${closing}${refusals.length - lines.length}`].join('\n')
}

/**
 * Describes one relay refusal as the line its `422` response body carries.
 *
 * @remarks
 * A line holds only the member's key path, the expected shape, the option that admits the member,
 * and, for a tool or an adapter label, the name the page sent as `preview` renders it, so no page
 * content or server text reaches it. `preview` JSON-encodes the name; an encoding longer than 64
 * characters renders as its opening quote, at most 63 escaped characters that split no escape or
 * surrogate pair, and `…`, so a rendered name holds at most 65 characters. A line names only the
 * tool names and adapter labels the page sent, so the page learns no server tool name or listed
 * label it did not send.
 *
 * @param refusal - The refused member and where it sits
 * @returns The refusal line
 * @example
 * ```ts
 * describeRelayRefusal({ reason: 'tool', index: 0, name: 'weather' })
 * // 'tools[0] "weather": the relay refuses a tool it does not declare; declare it in tools.definitions, or set tools.accept to admit page tools'
 * ```
 */
export function describeRelayRefusal(refusal: RelayRefusal): string {
	switch (refusal.reason) {
		case 'system':
			return `messages[${refusal.index}]: the relay refuses a system message; the server writes the system turn through system.text, and system.accept admits one page system message at index 0`
		case 'head':
			return `messages[${refusal.index}]: the relay admits one system message, at index 0, carrying content only`
		case 'tool':
			return `tools[${refusal.index}] ${preview(refusal.name)}: the relay refuses a tool it does not declare; declare it in tools.definitions, or set tools.accept to admit page tools`
		case 'mismatch':
			return `tools[${refusal.index}] ${preview(refusal.name)}: the definition must equal the relay's declared definition of that name, and a name appears once`
		case 'adapter':
			return refusal.name === undefined
				? 'options.adapter: the relay refuses the unadapted base; define adapters to admit it'
				: `options.adapter ${preview(refusal.name)}: the relay refuses an adapter label it does not list; list it in adapters`
	}
}

/**
 * Projects a judge question onto the System One wire while preserving omitted members.
 *
 * @param question - The domain question to send
 * @returns The wire question with `type` replacing `form`
 * @example
 * ```ts
 * questionToSystemOne({ form: 'noul' }) // { type: 'noul' }
 * ```
 */
export function questionToSystemOne(question: JudgeQuestion): SystemOneQuestion {
	return {
		type: question.form,
		...(question.instructions === undefined ? {} : { instructions: question.instructions }),
		...(question.criteria === undefined ? {} : { criteria: question.criteria }),
	}
}

/**
 * Extracts a System One distribution in question criteria order and drops server measures.
 *
 * @remarks
 * Every requested candidate must have a finite probability in [0, 1]; the helper checks each
 * requested candidate itself and reads no other member. Score maps and arrays project onto the
 * requested levels. Additional candidates are ignored, sums are unconstrained, and probabilities
 * are preserved without normalization.
 *
 * @param answer - The wire answer to decode
 * @param question - The question defining the form and candidate order
 * @returns The domain answer, or undefined for a mismatched form or a requested candidate whose
 * probability is missing, not finite, or outside [0, 1]
 * @example
 * ```ts
 * extractSystemOneAnswer({ type: 'noul', noul: 0.9 }, { form: 'noul' })
 * // { form: 'noul', noul: 0.9 }
 * ```
 */
export function extractSystemOneAnswer(
	answer: SystemOneAnswer,
	question: JudgeQuestion,
): JudgeAnswer | undefined {
	const bounded = boundsOf(0, 1)
	if (answer.type === 'noul' && question.form === 'noul') {
		return bounded(answer.noul) ? { form: 'noul', noul: answer.noul } : undefined
	}
	if (answer.type === 'choice' && question.form === 'choice') {
		const labels = Object.keys(question.criteria)
		const entries = labels.flatMap((label) => {
			const probability = Object.hasOwn(answer.probabilities, label)
				? answer.probabilities[label]
				: undefined
			return bounded(probability) ? [[label, probability] as const] : []
		})
		return entries.length === labels.length
			? { form: 'choice', probabilities: Object.fromEntries(entries) }
			: undefined
	}
	if (answer.type !== 'score' || question.form !== 'score') return undefined
	// `keys()` visits a hole in the criteria list too, so a hole is a requested level.
	const levels = [...question.criteria.keys()]
	const probabilities = levels.flatMap((level) => {
		const probability = Object.hasOwn(answer.probabilities, level)
			? isArray(answer.probabilities)
				? answer.probabilities[level]
				: answer.probabilities[String(level)]
			: undefined
		return bounded(probability) ? [probability] : []
	})
	return probabilities.length === levels.length ? { form: 'score', probabilities } : undefined
}

/**
 * Maps complete System One token counts onto validated token usage.
 *
 * @param usage - The optional wire token counts
 * @returns Token usage, or undefined for missing, null, negative, or non-finite counts
 * @example
 * ```ts
 * extractSystemOneUsage({ input_tokens: 975, output_tokens: 4 })
 * // { prompt: 975, completion: 4, total: 979 }
 * ```
 */
export function extractSystemOneUsage(usage: SystemOneUsage | undefined): TokenUsage | undefined {
	const extracted = attempt(() => {
		if (usage === undefined) return undefined
		const { input_tokens: prompt, output_tokens: completion } = usage
		if (!isNumber(prompt) || !isNumber(completion)) return undefined
		const result = { prompt, completion, total: prompt + completion }
		return isTokenUsage(result) ? result : undefined
	})
	return extracted.success ? extracted.value : undefined
}
