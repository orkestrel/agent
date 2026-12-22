import type { Message, ThinkingReplay } from '../types.js'
import type {
	ProviderDelta,
	ProviderInterface,
	ProviderResult,
	ProviderStreamOptions,
} from '../providers/types.js'
import type {
	FunnelAction,
	FunnelCause,
	FunnelDraft,
	FunnelEventMap,
	FunnelFaultSource,
	FunnelGateInterface,
	FunnelHandoffHandler,
	FunnelMeasureHandler,
	FunnelOptions,
	FunnelOutcome,
	FunnelTableInterface,
	FunnelVerdict,
} from './types.js'
import type { BudgetInterface, TokenUsage } from '@orkestrel/budget'
import type { EmitterInterface } from '@orkestrel/emitter'
import type { ToolDefinition } from '@orkestrel/tool'
import { linkSignal } from '@orkestrel/abort'
import { isBudget, isTokenUsage } from '@orkestrel/budget'
import {
	attempt,
	ContractError,
	isArray,
	isBoolean,
	isFunction,
	isObject,
	isRecord,
	isString,
	optionalOption,
	preview,
	refuseOptionKeys,
	requiredOption,
	resolveOptions,
} from '@orkestrel/contract'
import { Emitter } from '@orkestrel/emitter'
import { Timeout } from '@orkestrel/timeout'
import { requireAdapterLabels, sanitizeUsage, sumUsage } from '../helpers.js'
import { STREAM_OPTION_KEYS } from '../providers/constants.js'
import { isProviderAbortError, ProviderAbortError } from '../providers/errors.js'
import { requireProviderModel, requireProviderResult } from '../providers/helpers.js'
import { isAdapterLabels, isPositiveSafeInteger } from '../validators.js'
import { compileFunnel } from './compilers.js'
import { FUNNEL_NAME, FUNNEL_ROWS } from './constants.js'
import { FunnelError } from './errors.js'
import { FunnelTable } from './FunnelTable.js'
import {
	buildFunnelStageEvent,
	computeFunnelDigest,
	computeFunnelStep,
	computeLiveStages,
	computeStageFit,
	requireStageModel,
	validateFunnelHandoff,
} from './helpers.js'
import { isFunnelTable, isFunnelVerdict } from './validators.js'

/**
 * Routes toolless generation requests across an ordered sequence of `ProviderInterface` stages
 * governed by compiled `@orkestrel/reason` transition tables, host verification, and single-hop
 * refinement guardrails.
 *
 * @remarks
 * - **Single contract.** Implements `ProviderInterface` alone without adding clone interfaces or
 *   extra public methods.
 * - **Deterministic composite model.** Computes `model` once at construction from ordered stage
 *   models and a canonical configuration digest, staying constant across restarts and changing
 *   whenever stage models, stage adapters, tables, windows, handoffs, budgets, or gate presence
 *   change; a caller's own `adapter` never changes it.
 * - **Table-derived live streaming.** Buffers any stage whose reachable `after` outcomes can
 *   conclude `defer`, `refine`, or `abstain`, forwarding `thinking` and canonical `content` deltas
 *   only when accepted; ungated final stages whose outcomes conclude `answer` or `fail` stream live.
 * - **Tool exclusion.** Rejects tool-bearing requests (`tools` non-empty) with `FunnelError` coded
 *   `'TOOLS'`.
 * - **Clean `defer` default versus opt-in `refine`.** Default `FUNNEL_ROWS` uses `defer` on
 *   recoverable inner-stage outcomes (`refuse`, `unconfirmed`, `error`), so later stages receive
 *   only the untouched caller messages with zero upstream refusal priming. Opt-in `refine` requires
 *   both a custom `FunnelTable` row concluding `refine` and a target stage `handoff` handler plus
 *   non-empty gate `findings`; handoffs run single-hop against original caller messages and degrade
 *   to clean `defer` with a `'handoff'` fault on error, contract violation, or window overflow.
 */
export class Funnel implements ProviderInterface {
	static #defaultTable: FunnelTable | undefined
	readonly #id: string
	readonly #model: string
	readonly #stages: ReadonlyArray<
		Readonly<{
			provider: ProviderInterface
			model: string
			adapter: string | readonly string[] | undefined
			window: number | undefined
			measure: FunnelMeasureHandler | undefined
			handoff: FunnelHandoffHandler | undefined
			budget: BudgetInterface<TokenUsage> | undefined
			table: FunnelTableInterface
		}>
	>
	readonly #live: readonly boolean[]
	readonly #gate: FunnelGateInterface | undefined
	readonly #fallback: string
	readonly #cumulative: boolean
	readonly #timeout: number | undefined
	readonly #emitter: EmitterInterface<FunnelEventMap>

	/**
	 * Validates stages, compiled tables, and options, then freezes the composite `model` and
	 * per-stage live streaming flags once at construction.
	 *
	 * @param options - Ordered stages, fallback text, optional gate, transition table, deadline, and listeners
	 */
	constructor(options: FunnelOptions) {
		const resolved = resolveOptions(
			options,
			{
				stages: requiredOption(isArray, { limit: 'a non-empty array of FunnelStage' }),
				gate: optionalOption(
					(value: unknown): value is FunnelGateInterface =>
						(isObject(value) || isFunction(value)) && isFunction(Reflect.get(value, 'check')),
					{ limit: 'a FunnelGateInterface' },
				),
				table: optionalOption(isFunnelTable, { limit: 'a FunnelTableInterface' }),
				fallback: requiredOption(isString, { limit: 'a string' }),
				cumulative: optionalOption(isBoolean, { limit: 'a boolean' }),
				timeout: optionalOption(isPositiveSafeInteger, { limit: 'a positive safe integer' }),
				on: optionalOption(isRecord, { limit: 'an EmitterHooks record' }),
				error: optionalOption(isFunction, { limit: 'an EmitterErrorHandler' }),
			},
			{ door: 'Funnel' },
		)

		if (resolved.stages.length === 0) {
			throw new FunnelError('STAGES', 'Funnel requires at least one stage')
		}

		for (let index = 0; index < resolved.stages.length; index += 1) {
			const entry = resolved.stages[index]
			if (!(index in resolved.stages) || !isRecord(entry)) {
				throw new FunnelError('STAGES', `Funnel stage ${index} must be a FunnelStage object`, {
					context: { stage: index },
				})
			}
		}

		const needsDefaultTable =
			resolved.table === undefined &&
			resolved.stages.some((entry) => isRecord(entry) && entry.table === undefined)
		const defaultTable = needsDefaultTable
			? (Funnel.#defaultTable ??= new FunnelTable(compileFunnel(FUNNEL_ROWS)))
			: undefined
		const sharedTable = resolved.table ?? defaultTable

		const resolvedStages = resolved.stages.map((entry, index) => {
			const givenAdapter: unknown = isRecord(entry) ? entry.adapter : undefined
			const checkedAdapter =
				givenAdapter === undefined
					? undefined
					: requireAdapterLabels(givenAdapter, 'Funnel', ['stages', String(index), 'adapter'])
			const stage = resolveOptions(
				entry,
				{
					provider: requiredOption(
						(value: unknown): value is ProviderInterface =>
							(isObject(value) || isFunction(value)) &&
							isFunction(Reflect.get(value, 'generate')) &&
							isFunction(Reflect.get(value, 'stream')),
						{ limit: 'a ProviderInterface' },
					),
					adapter: optionalOption(isAdapterLabels, {
						limit: "a non-empty string without '>', '#', or '@' or an array of such strings",
					}),
					window: optionalOption(isPositiveSafeInteger, { limit: 'a positive safe integer' }),
					measure: optionalOption(
						(value: unknown): value is FunnelMeasureHandler => isFunction(value),
						{ limit: 'a FunnelMeasureHandler' },
					),
					handoff: optionalOption(
						(value: unknown): value is FunnelHandoffHandler => isFunction(value),
						{ limit: 'a FunnelHandoffHandler' },
					),
					budget: optionalOption(
						(value: unknown): value is BudgetInterface<TokenUsage> => isBudget(value),
						{ limit: 'a BudgetInterface' },
					),
					table: optionalOption(isFunnelTable, { limit: 'a FunnelTableInterface' }),
				},
				{ door: `Funnel stage ${index}` },
			)
			const model = requireStageModel(
				requireProviderModel(stage.provider, 'Funnel'),
				'Funnel',
				index,
			)
			if (stage.window !== undefined && stage.measure === undefined) {
				throw new FunnelError(
					'STAGES',
					`Funnel stage ${index} requires measure when window is set`,
					{ context: { stage: index } },
				)
			}
			const stageTable = stage.table ?? sharedTable
			if (stageTable === undefined) {
				throw new FunnelError('TABLE', `Funnel stage ${index} resolved no transition table`, {
					context: { stage: index },
				})
			}
			return Object.freeze({
				provider: stage.provider,
				model,
				adapter: checkedAdapter,
				window: stage.window,
				measure: stage.measure,
				handoff: stage.handoff,
				budget: stage.budget,
				table: stageTable,
			})
		})

		const gated = resolved.gate !== undefined
		const followsFlags = resolvedStages.map((_, index) => {
			const nextStage = resolvedStages[index + 1]
			return nextStage !== undefined && nextStage.handoff !== undefined
		})

		this.#id = crypto.randomUUID()
		this.#stages = Object.freeze(resolvedStages)
		this.#live = computeLiveStages(
			resolvedStages.map((stage) => stage.table),
			followsFlags,
			gated,
		)
		this.#gate = resolved.gate
		this.#fallback = resolved.fallback
		this.#cumulative = resolved.cumulative ?? false
		this.#timeout = resolved.timeout
		this.#emitter = new Emitter<FunnelEventMap>({
			...(resolved.on === undefined ? {} : { on: resolved.on }),
			...(resolved.error === undefined ? {} : { error: resolved.error }),
		})
		this.#model = `${resolvedStages.map((stage) => stage.model).join('>')}#${computeFunnelDigest({
			gated,
			stages: resolvedStages.map((stage) => ({
				model: stage.model,
				...(stage.adapter === undefined
					? {}
					: { adapter: isArray(stage.adapter) ? stage.adapter : [stage.adapter] }),
				table: stage.table.digest,
				window: stage.window ?? null,
				handoff: stage.handoff !== undefined,
				budget: stage.budget === undefined ? null : stage.budget.max,
			})),
		})}`
	}

	/** Exposes the instance's minted UUID. */
	get id(): string {
		return this.#id
	}

	/** Identifies the funnel provider backend (`'funnel'`). */
	get name(): string {
		return FUNNEL_NAME
	}

	/** Exposes the deterministic composite model identifier built from ordered stage models and configuration digest. */
	get model(): string {
		return this.#model
	}

	/** Reports `'none'` so agents never replay upstream chain-of-thought back through the funnel. */
	get replay(): ThinkingReplay {
		return 'none'
	}

	/**
	 * Generates one complete turn by draining {@link Funnel.stream}.
	 *
	 * @param messages - Immutable caller conversation history
	 * @param signal - Cancellation signal bounding execution
	 * @param tools - Rejected with `FunnelError` `'TOOLS'` whenever non-empty
	 * @param options - Optional per-call generation options (`think` is forced false on gated funnels)
	 * @returns Final settled `ProviderResult`
	 */
	async generate(
		messages: readonly Message[],
		signal: AbortSignal,
		tools?: readonly ToolDefinition[],
		options?: ProviderStreamOptions,
	): Promise<ProviderResult> {
		const stream = this.stream(messages, signal, tools, options)
		for (;;) {
			const step = await stream.next()
			if (step.done) return step.value
		}
	}

	/**
	 * Evaluates ordered stages, streaming deltas live when a stage's table proves it terminal or
	 * replaying buffered outputs after acceptance.
	 *
	 * @param messages - Immutable caller conversation history
	 * @param signal - Cancellation signal bounding execution
	 * @param tools - Rejected with `FunnelError` `'TOOLS'` whenever non-empty
	 * @param options - Optional per-call generation options (`think` is forced false on gated funnels)
	 * @returns Content and native thinking deltas followed by the settled `ProviderResult`
	 */
	async *stream(
		messages: readonly Message[],
		signal: AbortSignal,
		tools?: readonly ToolDefinition[],
		options?: ProviderStreamOptions,
	): AsyncGenerator<ProviderDelta, ProviderResult> {
		refuseOptionKeys(options, STREAM_OPTION_KEYS, 'Funnel', 'ProviderStreamOptions')
		const callerAdapter =
			options?.adapter === undefined
				? undefined
				: requireAdapterLabels(options.adapter, 'Funnel', ['options', 'adapter'])
		if (!isArray(messages)) {
			throw new ContractError(`Funnel: messages must be an array; received ${preview(messages)}`, {
				code: 'placement',
				context: { path: ['messages'] },
			})
		}
		if (tools !== undefined) {
			if (!isArray(tools)) {
				throw new ContractError(`Funnel: tools must be an array when defined`, {
					code: 'placement',
					context: { path: ['tools'] },
				})
			}
			if (tools.length > 0) {
				throw new FunnelError('TOOLS', 'Funnel rejects tool-bearing requests', {
					context: { count: tools.length },
				})
			}
		}
		if (signal.aborted) {
			throw new ProviderAbortError({ content: '' }, { cause: signal.reason })
		}

		const ownedMessages: readonly Message[] = Object.freeze(
			messages.map((message) => (isRecord(message) ? Object.freeze({ ...message }) : message)),
		)
		const timeout = this.#timeout === undefined ? undefined : new Timeout({ ms: this.#timeout })
		const call = crypto.randomUUID()
		const callOptions: ProviderStreamOptions | undefined =
			this.#gate === undefined
				? options === undefined
					? undefined
					: callerAdapter === undefined
						? options
						: { ...options, adapter: callerAdapter }
				: {
						...(options ?? {}),
						...(callerAdapter === undefined ? {} : { adapter: callerAdapter }),
						think: false,
					}
		const state: {
			pendingDraft: FunnelDraft | undefined
			abortUsage: TokenUsage | undefined
			totalUsage: TokenUsage | undefined
			allUsageKnown: boolean
			executedCount: number
		} = {
			pendingDraft: undefined,
			abortUsage: undefined,
			totalUsage: undefined,
			allUsageKnown: true,
			executedCount: 0,
		}

		try {
			const combined = timeout === undefined ? signal : linkSignal(timeout.signal, signal)
			timeout?.start()
			const count = this.#stages.length
			for (let index = 0; index < count; index += 1) {
				const stage = this.#stages[index]
				if (stage === undefined) continue
				if (combined.aborted) {
					throw new ProviderAbortError(
						{
							content: '',
							...(state.abortUsage === undefined ? {} : { usage: state.abortUsage }),
						},
						{ cause: combined.reason },
					)
				}

				const started = performance.now()
				const last = index === count - 1
				const nextStage = this.#stages[index + 1]
				const follows = !last && nextStage !== undefined && nextStage.handoff !== undefined

				const stageMessages = this.#prepareStageMessages(
					ownedMessages,
					stage,
					state.pendingDraft,
					call,
					index,
					callerAdapter,
				)
				state.pendingDraft = undefined

				const stageAdapter = stage.adapter ?? callerAdapter
				const stageOptions: ProviderStreamOptions | undefined =
					callOptions === undefined && stageAdapter === undefined
						? undefined
						: {
								...(callOptions ?? {}),
								...(stageAdapter === undefined ? {} : { adapter: stageAdapter }),
							}
				const { measure } = stage
				const fit =
					stage.window === undefined || measure === undefined
						? { fits: true }
						: computeStageFit(() => measure(stageMessages), stage.window)
				if (fit.error !== undefined) {
					this.#emitFault(call, index, stage.model, 'measure', fit.error, stageAdapter)
				}
				const spare =
					stage.budget === undefined
						? true
						: !stage.budget.exhausted && !stage.budget.signal.aborted

				const beforeStep = computeFunnelStep(stage.table, {
					phase: 'before',
					last,
					fits: fit.fits,
					spare,
				})
				if (beforeStep.decision.action === 'skip') {
					this.#emitStage(call, index, stage.model, beforeStep.decision.action, {
						adapter: stageAdapter,
						cause: beforeStep.decision.cause,
						duration: performance.now() - started,
					})
					continue
				}
				if (beforeStep.decision.action === 'abstain') {
					this.#emitStage(call, index, stage.model, beforeStep.decision.action, {
						adapter: stageAdapter,
						cause: beforeStep.decision.cause,
						duration: performance.now() - started,
					})
					const usage = this.#selectResultUsage(
						undefined,
						state.totalUsage,
						state.allUsageKnown,
						state.executedCount,
					)
					if (this.#fallback.length > 0) yield { channel: 'content', text: this.#fallback }
					return {
						content: this.#fallback,
						...(usage === undefined ? {} : { usage }),
					}
				}

				if (this.#live[index] === true) {
					if (combined.aborted) {
						throw new ProviderAbortError(
							{
								content: '',
								...(state.abortUsage === undefined ? {} : { usage: state.abortUsage }),
							},
							{ cause: combined.reason },
						)
					}
					const liveStream: {
						iterator: AsyncIterator<ProviderDelta, ProviderResult> | undefined
						result: ProviderResult | undefined
						done: boolean
					} = {
						iterator: undefined,
						result: undefined,
						done: false,
					}
					const stageFailure: { caught: boolean; error: unknown } = {
						caught: false,
						error: undefined,
					}
					try {
						try {
							liveStream.iterator = stage.provider.stream(
								stageMessages,
								combined,
								undefined,
								stageOptions,
							)
						} catch (error) {
							stageFailure.caught = true
							stageFailure.error = error
						}
						if (!stageFailure.caught && liveStream.iterator !== undefined) {
							for (;;) {
								const stepped: {
									caught: boolean
									error: unknown
									done: boolean
									delta: ProviderDelta | undefined
									value: ProviderResult | undefined
								} = {
									caught: false,
									error: undefined,
									done: false,
									delta: undefined,
									value: undefined,
								}
								try {
									const step = await liveStream.iterator.next()
									if (step.done) {
										stepped.done = true
										stepped.value = step.value
									} else {
										stepped.delta = step.value
									}
								} catch (error) {
									stepped.caught = true
									stepped.error = error
								}
								if (stepped.caught) {
									stageFailure.caught = true
									stageFailure.error = stepped.error
									break
								}
								if (stepped.done) {
									liveStream.done = true
									liveStream.result = stepped.value
									break
								}
								if (stepped.delta !== undefined) yield stepped.delta
							}
						}
					} finally {
						if (liveStream.iterator !== undefined && !liveStream.done) {
							liveStream.done = true
							if (stageFailure.caught) {
								await liveStream.iterator.return?.({ content: '' }).catch(() => undefined)
							} else {
								await liveStream.iterator.return?.({ content: '' })
							}
						}
					}
					if (stageFailure.caught) {
						const error = stageFailure.error
						if (combined.aborted) {
							const partial = isProviderAbortError(error) ? error.partial : { content: '' }
							const partialUsage =
								partial.usage !== undefined && isTokenUsage(partial.usage)
									? sanitizeUsage(partial.usage)
									: undefined
							if (partialUsage !== undefined) {
								this.#chargeBudget(
									stage.budget,
									partialUsage,
									call,
									index,
									stage.model,
									stageAdapter,
								)
							}
							const mergedAbortUsage =
								partialUsage === undefined
									? state.abortUsage
									: sumUsage(state.abortUsage, partialUsage)
							throw new ProviderAbortError(
								{
									content: partial.content,
									...(partial.thinking === undefined ? {} : { thinking: partial.thinking }),
									...(partial.tools === undefined ? {} : { tools: partial.tools }),
									...(partial.truncated === undefined ? {} : { truncated: partial.truncated }),
									...(isAdapterLabels(partial.adapter)
										? {
												adapter: requireAdapterLabels(partial.adapter, 'Funnel', [
													'partial',
													'adapter',
												]),
											}
										: {}),
									...(mergedAbortUsage === undefined ? {} : { usage: mergedAbortUsage }),
								},
								error === combined.reason ? undefined : { cause: error },
							)
						}
						state.executedCount += 1
						const innerPartialUsage =
							isProviderAbortError(error) &&
							error.partial.usage !== undefined &&
							isTokenUsage(error.partial.usage)
								? sanitizeUsage(error.partial.usage)
								: undefined
						if (innerPartialUsage !== undefined) {
							state.totalUsage = sumUsage(state.totalUsage, innerPartialUsage)
							state.abortUsage = sumUsage(state.abortUsage, innerPartialUsage)
							this.#chargeBudget(
								stage.budget,
								innerPartialUsage,
								call,
								index,
								stage.model,
								stageAdapter,
							)
						} else {
							state.allUsageKnown = false
						}
						this.#emitFault(call, index, stage.model, 'stage', error, stageAdapter)
						const afterError = computeFunnelStep(stage.table, {
							phase: 'after',
							last,
							follows,
							outcome: 'error',
						})
						this.#emitStage(call, index, stage.model, afterError.decision.action, {
							adapter: stageAdapter,
							outcome: 'error',
							cause: afterError.decision.cause,
							usage: innerPartialUsage,
							duration: performance.now() - started,
						})
						if (afterError.decision.action === 'defer') {
							state.pendingDraft = undefined
							continue
						}
						if (afterError.decision.action === 'abstain') {
							const usage = this.#selectResultUsage(
								innerPartialUsage,
								state.totalUsage,
								state.allUsageKnown,
								state.executedCount,
							)
							if (this.#fallback.length > 0) yield { channel: 'content', text: this.#fallback }
							return {
								content: this.#fallback,
								...(usage === undefined ? {} : { usage }),
							}
						}
						throw error
					}

					if (combined.aborted) {
						const rawResult = liveStream.result
						const rawUsage =
							isRecord(rawResult) && rawResult.usage !== undefined && isTokenUsage(rawResult.usage)
								? sanitizeUsage(rawResult.usage)
								: undefined
						if (rawUsage !== undefined) {
							this.#chargeBudget(stage.budget, rawUsage, call, index, stage.model, stageAdapter)
						}
						const mergedAbortUsage =
							rawUsage === undefined ? state.abortUsage : sumUsage(state.abortUsage, rawUsage)
						const partialContent =
							isRecord(rawResult) && isString(rawResult.content) ? rawResult.content : ''
						throw new ProviderAbortError(
							{
								content: partialContent,
								...(mergedAbortUsage === undefined ? {} : { usage: mergedAbortUsage }),
							},
							{ cause: combined.reason },
						)
					}

					const liveResult = requireProviderResult(liveStream.result)
					const liveUsage =
						liveResult.usage === undefined ? undefined : sanitizeUsage(liveResult.usage)
					state.executedCount += 1
					if (liveUsage === undefined) state.allUsageKnown = false
					else {
						state.totalUsage = sumUsage(state.totalUsage, liveUsage)
						state.abortUsage = sumUsage(state.abortUsage, liveUsage)
						this.#chargeBudget(stage.budget, liveUsage, call, index, stage.model, stageAdapter)
					}

					const liveOutcome: FunnelOutcome = 'accept'
					const afterLive = computeFunnelStep(stage.table, {
						phase: 'after',
						last,
						follows,
						outcome: liveOutcome,
					})
					this.#emitStage(call, index, stage.model, afterLive.decision.action, {
						adapter: stageAdapter,
						outcome: liveOutcome,
						cause: afterLive.decision.cause,
						usage: liveUsage,
						duration: performance.now() - started,
					})
					if (afterLive.decision.action === 'abstain') {
						const usage = this.#selectResultUsage(
							liveUsage,
							state.totalUsage,
							state.allUsageKnown,
							state.executedCount,
						)
						return {
							content: this.#fallback,
							...(usage === undefined ? {} : { usage }),
						}
					}
					const usage = this.#selectResultUsage(
						liveUsage,
						state.totalUsage,
						state.allUsageKnown,
						state.executedCount,
					)
					return {
						content: liveResult.content,
						...(liveResult.thinking === undefined ? {} : { thinking: liveResult.thinking }),
						...(liveResult.truncated === undefined ? {} : { truncated: liveResult.truncated }),
						...(liveResult.adapter === undefined ? {} : { adapter: liveResult.adapter }),
						...(usage === undefined ? {} : { usage }),
					}
				}

				const attemptState: {
					result: ProviderResult | undefined
					usage: TokenUsage | undefined
					outcome: FunnelOutcome
					verdict: FunnelVerdict | undefined
					stageError: unknown
				} = {
					result: undefined,
					usage: undefined,
					outcome: 'error',
					verdict: undefined,
					stageError: undefined,
				}

				const rawState: { value: unknown; settled: boolean } = { value: undefined, settled: false }
				try {
					rawState.value = await stage.provider.generate(
						stageMessages,
						combined,
						undefined,
						stageOptions,
					)
					rawState.settled = true
				} catch (error) {
					if (combined.aborted) {
						const partialUsage =
							isProviderAbortError(error) &&
							error.partial.usage !== undefined &&
							isTokenUsage(error.partial.usage)
								? sanitizeUsage(error.partial.usage)
								: undefined
						if (partialUsage !== undefined) {
							this.#chargeBudget(stage.budget, partialUsage, call, index, stage.model, stageAdapter)
						}
						const mergedAbortUsage =
							partialUsage === undefined
								? state.abortUsage
								: sumUsage(state.abortUsage, partialUsage)
						throw new ProviderAbortError(
							{
								content: '',
								...(mergedAbortUsage === undefined ? {} : { usage: mergedAbortUsage }),
							},
							error === combined.reason ? undefined : { cause: error },
						)
					}
					state.executedCount += 1
					const innerPartialUsage =
						isProviderAbortError(error) &&
						error.partial.usage !== undefined &&
						isTokenUsage(error.partial.usage)
							? sanitizeUsage(error.partial.usage)
							: undefined
					if (innerPartialUsage !== undefined) {
						attemptState.usage = innerPartialUsage
						state.totalUsage = sumUsage(state.totalUsage, innerPartialUsage)
						state.abortUsage = sumUsage(state.abortUsage, innerPartialUsage)
						this.#chargeBudget(
							stage.budget,
							innerPartialUsage,
							call,
							index,
							stage.model,
							stageAdapter,
						)
					} else {
						state.allUsageKnown = false
					}
					attemptState.stageError = error
					attemptState.outcome = 'error'
					this.#emitFault(call, index, stage.model, 'stage', error, stageAdapter)
				}

				if (rawState.settled) {
					if (combined.aborted) {
						const rawValue = rawState.value
						const lateUsage =
							isRecord(rawValue) && rawValue.usage !== undefined && isTokenUsage(rawValue.usage)
								? sanitizeUsage(rawValue.usage)
								: undefined
						if (lateUsage !== undefined) {
							this.#chargeBudget(stage.budget, lateUsage, call, index, stage.model, stageAdapter)
						}
						const mergedAbortUsage =
							lateUsage === undefined ? state.abortUsage : sumUsage(state.abortUsage, lateUsage)
						throw new ProviderAbortError(
							{
								content: '',
								...(mergedAbortUsage === undefined ? {} : { usage: mergedAbortUsage }),
							},
							{ cause: combined.reason },
						)
					}
					const validatedAttempt = attempt(() => requireProviderResult(rawState.value))
					if (!validatedAttempt.success) {
						state.executedCount += 1
						state.allUsageKnown = false
						attemptState.stageError = validatedAttempt.error
						attemptState.outcome = 'error'
						this.#emitFault(call, index, stage.model, 'stage', validatedAttempt.error, stageAdapter)
					} else {
						const validated = validatedAttempt.value
						attemptState.result = validated
						const stageUsage =
							validated.usage === undefined ? undefined : sanitizeUsage(validated.usage)
						attemptState.usage = stageUsage
						state.executedCount += 1
						if (stageUsage === undefined) state.allUsageKnown = false
						else {
							state.totalUsage = sumUsage(state.totalUsage, stageUsage)
							state.abortUsage = sumUsage(state.abortUsage, stageUsage)
							this.#chargeBudget(stage.budget, stageUsage, call, index, stage.model, stageAdapter)
						}
					}
				}

				if (attemptState.result !== undefined) {
					if (this.#gate === undefined) {
						attemptState.outcome = 'accept'
					} else {
						if (combined.aborted) {
							throw new ProviderAbortError(
								{
									content: '',
									...(state.abortUsage === undefined ? {} : { usage: state.abortUsage }),
								},
								{ cause: combined.reason },
							)
						}
						const gateState: { value: unknown; settled: boolean } = {
							value: undefined,
							settled: false,
						}
						try {
							gateState.value = await this.#gate.check(
								{
									stage: index,
									request: {
										messages: stageMessages,
										...(stageOptions === undefined ? {} : { options: stageOptions }),
									},
									result: attemptState.result,
								},
								combined,
							)
							gateState.settled = true
						} catch (error) {
							if (combined.aborted) {
								throw new ProviderAbortError(
									{
										content: '',
										...(state.abortUsage === undefined ? {} : { usage: state.abortUsage }),
									},
									error === combined.reason ? undefined : { cause: error },
								)
							}
							attemptState.outcome = 'fault'
							this.#emitFault(call, index, stage.model, 'gate', error, stageAdapter)
						}
						if (gateState.settled) {
							if (combined.aborted) {
								throw new ProviderAbortError(
									{
										content: '',
										...(state.abortUsage === undefined ? {} : { usage: state.abortUsage }),
									},
									{ cause: combined.reason },
								)
							}
							const checked = gateState.value
							if (!isFunnelVerdict(checked)) {
								attemptState.outcome = 'fault'
								this.#emitFault(
									call,
									index,
									stage.model,
									'gate',
									new FunnelError(
										'FAULT',
										`Funnel gate returned an invalid verdict at stage ${index}: ${preview(checked)}`,
									),
									stageAdapter,
								)
							} else {
								attemptState.verdict = checked
								attemptState.outcome = checked.verdict
							}
						}
					}
				}

				const afterStep = computeFunnelStep(stage.table, {
					phase: 'after',
					last,
					follows,
					outcome: attemptState.outcome,
				})
				const { action, cause } = afterStep.decision

				if (action === 'refine') {
					const findings = attemptState.verdict?.findings
					if (
						attemptState.outcome === 'refuse' &&
						attemptState.result !== undefined &&
						findings !== undefined &&
						findings.length > 0 &&
						cause !== undefined
					) {
						state.pendingDraft = Object.freeze({
							stage: index,
							model: stage.model,
							...(stageAdapter === undefined ? {} : { adapter: stageAdapter }),
							content: attemptState.result.content,
							cause,
							findings: Object.freeze([...findings]),
						})
						this.#emitStage(call, index, stage.model, 'refine', {
							adapter: stageAdapter,
							outcome: attemptState.outcome,
							cause,
							usage: attemptState.usage,
							duration: performance.now() - started,
						})
						continue
					}
					this.#emitFault(
						call,
						index,
						stage.model,
						'handoff',
						new FunnelError(
							'FAULT',
							`Funnel stage ${index} attempted refine without non-empty gate findings`,
						),
						stageAdapter,
					)
					this.#emitStage(call, index, stage.model, 'defer', {
						adapter: stageAdapter,
						outcome: attemptState.outcome,
						cause: 'unsupported',
						usage: attemptState.usage,
						duration: performance.now() - started,
					})
					continue
				}

				this.#emitStage(call, index, stage.model, action, {
					adapter: stageAdapter,
					outcome: attemptState.outcome,
					cause,
					usage: attemptState.usage,
					duration: performance.now() - started,
				})

				if (action === 'defer') continue

				if (action === 'fail') {
					if (attemptState.stageError !== undefined) throw attemptState.stageError
					throw new FunnelError('FAULT', `Funnel stage ${index} terminated with fail action`, {
						context: { stage: index, outcome: attemptState.outcome },
					})
				}

				if (action === 'abstain') {
					const content = attemptState.verdict?.content ?? this.#fallback
					const usage = this.#selectResultUsage(
						attemptState.usage,
						state.totalUsage,
						state.allUsageKnown,
						state.executedCount,
					)
					if (content.length > 0) yield { channel: 'content', text: content }
					return {
						content,
						...(usage === undefined ? {} : { usage }),
					}
				}

				const settled = attemptState.result
				const content = attemptState.verdict?.content ?? settled?.content ?? this.#fallback
				const thinking = settled?.thinking
				const usage = this.#selectResultUsage(
					attemptState.usage,
					state.totalUsage,
					state.allUsageKnown,
					state.executedCount,
				)
				if (thinking !== undefined && thinking.length > 0) {
					yield { channel: 'thinking', text: thinking }
				}
				if (content.length > 0) {
					yield { channel: 'content', text: content }
				}
				return {
					content,
					...(thinking === undefined ? {} : { thinking }),
					...(settled?.truncated === undefined ? {} : { truncated: settled.truncated }),
					...(settled?.adapter === undefined ? {} : { adapter: settled.adapter }),
					...(usage === undefined ? {} : { usage }),
				}
			}

			throw new FunnelError('EXHAUSTED', 'Funnel finished every stage without a terminal decision')
		} finally {
			timeout?.clear()
		}
	}

	#prepareStageMessages(
		original: readonly Message[],
		stage: Readonly<{
			adapter: string | readonly string[] | undefined
			window: number | undefined
			measure: FunnelMeasureHandler | undefined
			handoff: FunnelHandoffHandler | undefined
			model: string
		}>,
		draft: FunnelDraft | undefined,
		call: string,
		index: number,
		callerAdapter: string | readonly string[] | undefined,
	): readonly Message[] {
		const { handoff } = stage
		const stageAdapter = stage.adapter ?? callerAdapter
		if (draft === undefined || handoff === undefined) return original
		const handoffAttempt = attempt(() => handoff([...original], draft))
		if (!handoffAttempt.success) {
			this.#emitFault(call, index, stage.model, 'handoff', handoffAttempt.error, stageAdapter)
			return original
		}
		const verified = validateFunnelHandoff(
			original,
			handoffAttempt.value,
			stage.window,
			stage.measure,
		)
		if (verified === undefined) {
			this.#emitFault(
				call,
				index,
				stage.model,
				'handoff',
				new FunnelError(
					'FAULT',
					`Funnel stage ${index} handoff broke append-only, role, or fit guardrails`,
					{ context: { stage: index } },
				),
				stageAdapter,
			)
			return original
		}
		return verified
	}

	#selectResultUsage(
		answeringUsage: TokenUsage | undefined,
		totalUsage: TokenUsage | undefined,
		allUsageKnown: boolean,
		executedCount: number,
	): TokenUsage | undefined {
		if (!this.#cumulative) return answeringUsage
		return executedCount > 0 && allUsageKnown ? totalUsage : undefined
	}

	#chargeBudget(
		budget: BudgetInterface<TokenUsage> | undefined,
		usage: TokenUsage,
		call: string,
		index: number,
		model: string,
		adapter: string | readonly string[] | undefined,
	): void {
		if (budget === undefined) return
		const charged = attempt(() => {
			budget.consume(usage)
		})
		if (!charged.success) {
			this.#emitFault(call, index, model, 'budget', charged.error, adapter)
		}
	}

	#emitStage(
		call: string,
		index: number,
		model: string,
		action: FunnelAction,
		details: Readonly<{
			adapter?: string | readonly string[] | undefined
			outcome?: FunnelOutcome | undefined
			cause?: FunnelCause | undefined
			usage?: TokenUsage | undefined
			duration: number
		}>,
	): void {
		this.#emitter.emit(
			'stage',
			buildFunnelStageEvent({
				call,
				index,
				model,
				...(details.adapter === undefined ? {} : { adapter: details.adapter }),
				...(details.outcome === undefined ? {} : { outcome: details.outcome }),
				action,
				...(details.cause === undefined ? {} : { cause: details.cause }),
				...(details.usage === undefined ? {} : { usage: details.usage }),
				duration: details.duration,
			}),
		)
	}

	#emitFault(
		call: string,
		index: number,
		model: string,
		source: FunnelFaultSource,
		error: unknown,
		adapter: string | readonly string[] | undefined,
	): void {
		this.#emitter.emit('fault', {
			call,
			index,
			model,
			...(adapter === undefined ? {} : { adapter }),
			source,
			error,
		})
	}
}
