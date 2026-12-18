import type { JudgeInterface, JudgeQuestion, JudgeRequest, JudgeResult } from '../types.js'
import type {
	FunnelAction,
	FunnelBandHandler,
	FunnelCause,
	FunnelEventMap,
	FunnelFaultSource,
	FunnelJudgeMeasureHandler,
	FunnelJudgeOptions,
	FunnelOutcome,
	FunnelTableInterface,
} from './types.js'
import type { BudgetInterface, TokenUsage } from '@orkestrel/budget'
import type { EmitterInterface } from '@orkestrel/emitter'
import { linkSignal } from '@orkestrel/abort'
import { isBudget, isTokenUsage } from '@orkestrel/budget'
import {
	attempt,
	ContractError,
	isArray,
	isFunction,
	isObject,
	isRecord,
	optionalOption,
	preview,
	requiredOption,
	resolveOptions,
} from '@orkestrel/contract'
import { Emitter } from '@orkestrel/emitter'
import { Timeout } from '@orkestrel/timeout'
import { copyJSON } from '../cloners.js'
import { judgeQuestionContract } from '../contracts.js'
import { isJudgeAbortError, JudgeAbortError } from '../errors.js'
import { describeQuestionRefusal, sanitizeUsage, scanJudgmentTies } from '../helpers.js'
import { isJudgeError, JudgeError } from '../providers/errors.js'
import { buildJudgeResult } from '../providers/helpers.js'
import {
	isJudgeAnswer,
	isJudgeEntry,
	isJudgeQuestion,
	isPositiveSafeInteger,
} from '../validators.js'
import { compileFunnel } from './compilers.js'
import {
	FUNNEL_JUDGE_OUTCOMES,
	FUNNEL_JUDGE_ROWS,
	FUNNEL_JUDGE_TERMINAL_OUTCOMES,
	FUNNEL_NAME,
} from './constants.js'
import { FunnelError } from './errors.js'
import { FunnelTable } from './FunnelTable.js'
import {
	buildFunnelStageEvent,
	computeFunnelDigest,
	computeFunnelStep,
	computeStageFit,
	readJudgeModel,
} from './helpers.js'
import { isFunnelBandVerdict, isFunnelTable } from './validators.js'

/**
 * Routes `JudgeRequest` questions per-question across ordered `JudgeInterface` stages governed
 * by compiled `@orkestrel/reason` tables, stage-local confidence bands, and token-window gates.
 *
 * @remarks
 * - **Single contract.** Implements `JudgeInterface` alone without adding clone interfaces or extra
 *   public methods.
 * - **Model stability across restarts.** Computes a deterministic composite `model` string at
 *   construction and stamps it onto every returned `JudgeResult` and `JudgeAbortError.partial`, so
 *   `JudgmentManager` and `Classifier` cache entries remain coherent across restarts and stage shifts.
 * - **Determinism of holds vs retries.** An inner-stage `long` skip or stage refusal advances to
 *   the following stage without creating a permanent question hold; only a terminal last-stage `long`
 *   skip or stage `'QUESTION'` refusal rejects with `JudgeError` coded `'QUESTION'`, while budget
 *   exhaustion rejects with `FunnelError` coded `'EXHAUSTED'`.
 * - **Ledger separation.** Connects cleanly to `LedgerOptions.judge` together with
 *   `createLedgerBand`, keeping multi-stage filing separate from `LedgerOptions.provider` (which
 *   must accept tools such as `recall`, whereas `Funnel` rejects non-empty `tools` with
 *   `FunnelError` coded `'TOOLS'`).
 */
export class FunnelJudge implements JudgeInterface {
	static #defaultTable: FunnelTable | undefined
	readonly #id: string
	readonly #model: string
	readonly #stages: ReadonlyArray<
		Readonly<{
			judge: JudgeInterface
			model: string
			window: number | undefined
			measure: FunnelJudgeMeasureHandler | undefined
			band: FunnelBandHandler | undefined
			budget: BudgetInterface<TokenUsage> | undefined
			table: FunnelTableInterface
		}>
	>
	readonly #timeout: number | undefined
	readonly #emitter: EmitterInterface<FunnelEventMap>

	/**
	 * Constructs a multi-stage judge funnel, proving default or supplied transition tables once.
	 *
	 * @param options - Ordered judge stages, optional shared table, whole-funnel timeout, and listeners
	 */
	constructor(options: FunnelJudgeOptions) {
		const resolved = resolveOptions(
			options,
			{
				stages: requiredOption(isArray, { limit: 'a non-empty array of FunnelJudgeStage' }),
				table: optionalOption(isFunnelTable, { limit: 'a FunnelTableInterface' }),
				timeout: optionalOption(isPositiveSafeInteger, { limit: 'a positive safe integer' }),
				on: optionalOption(isRecord, { limit: 'an EmitterHooks record' }),
				error: optionalOption(isFunction, { limit: 'an EmitterErrorHandler' }),
			},
			{ door: 'FunnelJudge' },
		)

		if (resolved.stages.length === 0) {
			throw new FunnelError('STAGES', 'FunnelJudge requires at least one stage')
		}

		for (let index = 0; index < resolved.stages.length; index += 1) {
			const entry = resolved.stages[index]
			if (!(index in resolved.stages) || !isRecord(entry)) {
				throw new FunnelError(
					'STAGES',
					`FunnelJudge stage ${index} must be a FunnelJudgeStage object`,
					{ context: { stage: index } },
				)
			}
		}

		const needsDefaultTable =
			resolved.table === undefined &&
			resolved.stages.some((entry) => isRecord(entry) && entry.table === undefined)
		const defaultTable = needsDefaultTable
			? (FunnelJudge.#defaultTable ??= new FunnelTable({
					...compileFunnel(FUNNEL_JUDGE_ROWS),
					outcomes: FUNNEL_JUDGE_OUTCOMES,
					terminal: FUNNEL_JUDGE_TERMINAL_OUTCOMES,
				}))
			: undefined
		const sharedTable = resolved.table ?? defaultTable

		const resolvedStages = resolved.stages.map((entry, index) => {
			const stage = resolveOptions(
				entry,
				{
					judge: requiredOption(
						(value: unknown): value is JudgeInterface =>
							(isObject(value) || isFunction(value)) && isFunction(Reflect.get(value, 'ask')),
						{ limit: 'a JudgeInterface' },
					),
					window: optionalOption(isPositiveSafeInteger, { limit: 'a positive safe integer' }),
					measure: optionalOption(
						(value: unknown): value is FunnelJudgeMeasureHandler => isFunction(value),
						{ limit: 'a FunnelJudgeMeasureHandler' },
					),
					band: optionalOption((value: unknown): value is FunnelBandHandler => isFunction(value), {
						limit: 'a FunnelBandHandler',
					}),
					budget: optionalOption(
						(value: unknown): value is BudgetInterface<TokenUsage> => isBudget(value),
						{ limit: 'a BudgetInterface' },
					),
					table: optionalOption(isFunnelTable, { limit: 'a FunnelTableInterface' }),
				},
				{ door: `FunnelJudge stage ${index}` },
			)
			const model = readJudgeModel(stage.judge, index)
			if (stage.window !== undefined && stage.measure === undefined) {
				throw new FunnelError(
					'STAGES',
					`FunnelJudge stage ${index} requires measure when window is set`,
					{ context: { stage: index } },
				)
			}
			const stageTable = stage.table ?? sharedTable
			if (stageTable === undefined) {
				throw new FunnelError('TABLE', `FunnelJudge stage ${index} resolved no transition table`, {
					context: { stage: index },
				})
			}
			return Object.freeze({
				judge: stage.judge,
				model,
				window: stage.window,
				measure: stage.measure,
				band: stage.band,
				budget: stage.budget,
				table: stageTable,
			})
		})

		this.#id = crypto.randomUUID()
		this.#stages = Object.freeze(resolvedStages)
		this.#timeout = resolved.timeout
		this.#emitter = new Emitter<FunnelEventMap>({
			...(resolved.on === undefined ? {} : { on: resolved.on }),
			...(resolved.error === undefined ? {} : { error: resolved.error }),
		})
		this.#model = `${resolvedStages.map((stage) => stage.model).join('>')}#${computeFunnelDigest({
			stages: resolvedStages.map((stage) => ({
				model: stage.model,
				table: stage.table.digest,
				window: stage.window ?? null,
				band: stage.band !== undefined,
				budget: stage.budget === undefined ? null : stage.budget.max,
			})),
		})}`
	}

	/** Exposes the instance's minted UUID. */
	get id(): string {
		return this.#id
	}

	/** Identifies the funnel judge backend (`'funnel'`). */
	get name(): string {
		return FUNNEL_NAME
	}

	/** Exposes the deterministic composite model identifier stamped onto every `JudgeResult`. */
	get model(): string {
		return this.#model
	}

	/**
	 * Resolves every question in `request` across the stage funnel, returning one merged
	 * `JudgeResult` whose `model` equals this judge's composite `model`.
	 *
	 * @param request - Target state text and keyed `JudgeQuestion` entries
	 * @param signal - Cancellation signal bounding execution
	 * @returns Merged `JudgeResult` holding accepted answers, any terminal refusals, cumulative usage, and `this.model`
	 * @throws {JudgeAbortError} Thrown on abort, carrying accepted completed-stage answers, spent usage, and `this.model`
	 * @throws {JudgeError} Thrown when a question is malformed, skipped on the last stage as too long, or refused at the last stage
	 * @throws {FunnelError} Thrown when stage budgets exhaust at the last stage (`'EXHAUSTED'`) or a band handler throws (`'FAULT'`)
	 */
	async ask(request: JudgeRequest, signal: AbortSignal): Promise<JudgeResult> {
		const rawState = isRecord(request) ? copyJSON(request.state) : undefined
		if (!isRecord(request) || !isJudgeEntry(rawState) || !isRecord(request.questions)) {
			throw new ContractError(
				`FunnelJudge: request must hold a JudgeEntry state and question record; received ${preview(request)}`,
				{ code: 'placement', context: { path: ['request'] } },
			)
		}
		if (signal.aborted) {
			throw new JudgeAbortError(buildJudgeResult(this.#model, []), { cause: signal.reason })
		}

		const rawEntries = Object.entries(request.questions)
		if (rawEntries.length === 0) {
			throw new JudgeError('QUESTION', 'judge error: no questions')
		}

		const validatedEntries: ReadonlyArray<readonly [string, JudgeQuestion]> = rawEntries.map(
			([id, rawQuestion]) => {
				const copy = copyJSON(rawQuestion)
				if (!isJudgeQuestion(copy)) {
					const faults = judgeQuestionContract.audit(copy)
					throw new JudgeError(
						'QUESTION',
						`judge error: ${describeQuestionRefusal(id, faults, judgeQuestionContract.schema)}`,
						{ context: { question: id, faults } },
					)
				}
				return [id, copy]
			},
		)

		const timeout = this.#timeout === undefined ? undefined : new Timeout({ ms: this.#timeout })
		const call = crypto.randomUUID()

		const completed: JudgeResult[] = []
		const queueState: { remaining: ReadonlyArray<readonly [string, JudgeQuestion]> } = {
			remaining: validatedEntries,
		}

		try {
			const combined = timeout === undefined ? signal : linkSignal(timeout.signal, signal)
			timeout?.start()
			const count = this.#stages.length
			for (let index = 0; index < count && queueState.remaining.length > 0; index += 1) {
				const stage = this.#stages[index]
				if (stage === undefined) continue
				if (combined.aborted) {
					throw new JudgeAbortError(buildJudgeResult(this.#model, completed), {
						cause: combined.reason,
					})
				}

				const started = performance.now()
				const last = index === count - 1
				const spare =
					stage.budget === undefined
						? true
						: !stage.budget.exhausted && !stage.budget.signal.aborted

				const skipped: Array<readonly [string, JudgeQuestion]> = []
				const batch: Array<readonly [string, JudgeQuestion]> = []

				const { measure } = stage
				for (const [id, question] of queueState.remaining) {
					const fit =
						stage.window === undefined || measure === undefined
							? { fits: true }
							: computeStageFit(() => measure(request.state, question), stage.window)
					if (fit.error !== undefined) {
						this.#emitFault(call, index, stage.model, 'measure', fit.error)
					}
					const beforeStep = computeFunnelStep(stage.table, {
						phase: 'before',
						last,
						fits: fit.fits,
						spare,
					})
					if (beforeStep.decision.action === 'skip') {
						skipped.push([id, question])
					} else if (beforeStep.decision.action === 'abstain') {
						this.#emitStage(call, index, stage.model, 'abstain', {
							cause: beforeStep.decision.cause,
							duration: performance.now() - started,
						})
						if (beforeStep.decision.cause === 'long') {
							throw new JudgeError(
								'QUESTION',
								`judge error: question ${id} exceeds final stage ${index} window`,
								{ context: { question: id, stage: index } },
							)
						}
						throw new FunnelError(
							'EXHAUSTED',
							`FunnelJudge stage ${index} exhausted its budget with no downstream stage`,
							{ context: { question: id, stage: index } },
						)
					} else {
						batch.push([id, question])
					}
				}

				if (batch.length === 0) {
					this.#emitStage(call, index, stage.model, 'skip', {
						cause: spare ? 'long' : 'unavailable',
						duration: performance.now() - started,
					})
					queueState.remaining = skipped
					continue
				}

				if (combined.aborted) {
					throw new JudgeAbortError(buildJudgeResult(this.#model, completed), {
						cause: combined.reason,
					})
				}

				const nextRemaining: Array<readonly [string, JudgeQuestion]> = [...skipped]
				const stageSummary: {
					outcome: FunnelOutcome
					action: FunnelAction
					cause: FunnelCause | undefined
					usage: TokenUsage | undefined
				} = {
					outcome: 'accept',
					action: 'answer',
					cause: undefined,
					usage: undefined,
				}

				const stageOutcome: { result: JudgeResult | undefined; settled: boolean } = {
					result: undefined,
					settled: false,
				}
				try {
					stageOutcome.result = await stage.judge.ask(
						{ state: rawState, questions: Object.fromEntries(batch) },
						combined,
					)
					stageOutcome.settled = true
				} catch (error) {
					if (combined.aborted) {
						if (isJudgeAbortError(error) && isTokenUsage(error.partial.usage)) {
							const partialUsage = sanitizeUsage(error.partial.usage)
							completed.push({
								model: this.#model,
								answers: {},
								usage: partialUsage,
							})
							this.#chargeBudget(stage.budget, partialUsage, call, index, stage.model)
						}
						throw new JudgeAbortError(
							buildJudgeResult(this.#model, completed),
							error === combined.reason ? undefined : { cause: error },
						)
					}
					if (isJudgeAbortError(error)) {
						const partialUsage = isTokenUsage(error.partial.usage)
							? sanitizeUsage(error.partial.usage)
							: undefined
						if (partialUsage !== undefined) {
							completed.push({
								model: this.#model,
								answers: {},
								usage: partialUsage,
							})
							this.#chargeBudget(stage.budget, partialUsage, call, index, stage.model)
						}
						this.#emitFault(call, index, stage.model, 'stage', error)
						const afterInnerAbort = computeFunnelStep(stage.table, {
							phase: 'after',
							last,
							follows: false,
							outcome: 'error',
						})
						this.#emitStage(call, index, stage.model, afterInnerAbort.decision.action, {
							outcome: 'error',
							cause: afterInnerAbort.decision.cause,
							usage: partialUsage,
							duration: performance.now() - started,
						})
						if (afterInnerAbort.decision.action === 'defer') {
							queueState.remaining = [...skipped, ...batch]
							continue
						}
						throw new JudgeAbortError(buildJudgeResult(this.#model, completed), { cause: error })
					}

					const errorOutcome: FunnelOutcome =
						isJudgeError(error) && error.code === 'QUESTION' ? 'refuse' : 'error'
					if (errorOutcome === 'error') {
						this.#emitFault(call, index, stage.model, 'stage', error)
					}
					const afterThrow = computeFunnelStep(stage.table, {
						phase: 'after',
						last,
						follows: false,
						outcome: errorOutcome,
					})
					this.#emitStage(call, index, stage.model, afterThrow.decision.action, {
						outcome: errorOutcome,
						cause: afterThrow.decision.cause,
						duration: performance.now() - started,
					})
					if (afterThrow.decision.action === 'defer') {
						queueState.remaining = [...skipped, ...batch]
						continue
					}
					throw error
				}

				const stageResult = stageOutcome.result
				if (stageOutcome.settled && combined.aborted) {
					if (isRecord(stageResult) && isTokenUsage(stageResult.usage)) {
						const lateUsage = sanitizeUsage(stageResult.usage)
						completed.push({
							model: this.#model,
							answers: {},
							usage: lateUsage,
						})
						this.#chargeBudget(stage.budget, lateUsage, call, index, stage.model)
					}
					throw new JudgeAbortError(buildJudgeResult(this.#model, completed), {
						cause: combined.reason,
					})
				}
				if (stageResult === undefined) continue

				if (
					!isRecord(stageResult) ||
					!isRecord(stageResult.answers) ||
					(stageResult.usage !== undefined && !isTokenUsage(stageResult.usage)) ||
					(stageResult.refusals !== undefined && !isRecord(stageResult.refusals))
				) {
					const invalidResultError = new JudgeError(
						'PROTOCOL',
						`judge error: stage ${index} returned a malformed result`,
						{ context: { stage: index } },
					)
					this.#emitFault(call, index, stage.model, 'stage', invalidResultError)
					const afterInvalidResult = computeFunnelStep(stage.table, {
						phase: 'after',
						last,
						follows: false,
						outcome: 'error',
					})
					this.#emitStage(call, index, stage.model, afterInvalidResult.decision.action, {
						outcome: 'error',
						cause: afterInvalidResult.decision.cause,
						duration: performance.now() - started,
					})
					if (afterInvalidResult.decision.action === 'defer') {
						queueState.remaining = [...skipped, ...batch]
						continue
					}
					throw invalidResultError
				}

				const usage = stageResult.usage === undefined ? undefined : sanitizeUsage(stageResult.usage)
				stageSummary.usage = usage
				if (usage !== undefined) {
					completed.push({ model: this.#model, answers: {}, usage })
					this.#chargeBudget(stage.budget, usage, call, index, stage.model)
				}

				for (const [id, question] of batch) {
					const refusal =
						stageResult.refusals !== undefined && Object.hasOwn(stageResult.refusals, id)
							? stageResult.refusals[id]
							: undefined
					if (refusal !== undefined) {
						const afterRefuse = computeFunnelStep(stage.table, {
							phase: 'after',
							last,
							follows: false,
							outcome: 'refuse',
						})
						stageSummary.outcome = 'refuse'
						stageSummary.action = afterRefuse.decision.action
						stageSummary.cause = afterRefuse.decision.cause
						if (afterRefuse.decision.action === 'defer') {
							nextRemaining.push([id, question])
							continue
						}
						if (afterRefuse.decision.action === 'answer') {
							completed.push({
								model: this.#model,
								answers: {},
								refusals: { [id]: refusal },
							})
							continue
						}
						this.#emitStage(call, index, stage.model, stageSummary.action, {
							outcome: stageSummary.outcome,
							cause: stageSummary.cause,
							usage: stageSummary.usage,
							duration: performance.now() - started,
						})
						throw new JudgeError('QUESTION', `judge error: stage ${index} refused question ${id}`, {
							context: { question: id, stage: index, refusal },
						})
					}

					const answer = Object.hasOwn(stageResult.answers, id)
						? stageResult.answers[id]
						: undefined
					if (answer === undefined) {
						const protocolError = new JudgeError(
							'PROTOCOL',
							`judge error: stage ${index} omitted question ${id}`,
							{ context: { question: id, stage: index } },
						)
						this.#emitFault(call, index, stage.model, 'stage', protocolError)
						const afterMissing = computeFunnelStep(stage.table, {
							phase: 'after',
							last,
							follows: false,
							outcome: 'error',
						})
						stageSummary.outcome = 'error'
						stageSummary.action = afterMissing.decision.action
						stageSummary.cause = afterMissing.decision.cause
						if (afterMissing.decision.action === 'defer') {
							nextRemaining.push([id, question])
							continue
						}
						this.#emitStage(call, index, stage.model, stageSummary.action, {
							outcome: stageSummary.outcome,
							cause: stageSummary.cause,
							usage: stageSummary.usage,
							duration: performance.now() - started,
						})
						throw protocolError
					}

					if (!isJudgeAnswer(answer) || scanJudgmentTies(question, answer).length > 0) {
						const protocolError = new JudgeError(
							'PROTOCOL',
							`judge error: stage ${index} returned invalid answer for question ${id}`,
							{ context: { question: id, stage: index } },
						)
						this.#emitFault(call, index, stage.model, 'stage', protocolError)
						const afterInvalid = computeFunnelStep(stage.table, {
							phase: 'after',
							last,
							follows: false,
							outcome: 'error',
						})
						stageSummary.outcome = 'error'
						stageSummary.action = afterInvalid.decision.action
						stageSummary.cause = afterInvalid.decision.cause
						if (afterInvalid.decision.action === 'defer') {
							nextRemaining.push([id, question])
							continue
						}
						this.#emitStage(call, index, stage.model, stageSummary.action, {
							outcome: stageSummary.outcome,
							cause: stageSummary.cause,
							usage: stageSummary.usage,
							duration: performance.now() - started,
						})
						throw protocolError
					}

					const bandEvaluation = this.#evaluateBand(
						stage.band,
						question,
						answer,
						call,
						index,
						stage.model,
					)
					const afterAnswer = computeFunnelStep(stage.table, {
						phase: 'after',
						last,
						follows: false,
						outcome: bandEvaluation.outcome,
					})
					if (bandEvaluation.outcome !== 'accept') {
						stageSummary.outcome = bandEvaluation.outcome
						stageSummary.action = afterAnswer.decision.action
						stageSummary.cause = afterAnswer.decision.cause
					}
					if (afterAnswer.decision.action === 'answer') {
						completed.push({
							model: this.#model,
							answers: { [id]: answer },
						})
						continue
					}
					if (afterAnswer.decision.action === 'defer') {
						nextRemaining.push([id, question])
						continue
					}
					if (bandEvaluation.outcome === 'fault') {
						throw new FunnelError(
							'FAULT',
							`FunnelJudge band handler faulted on question ${id} at stage ${index}`,
							{ cause: bandEvaluation.error, context: { question: id, stage: index } },
						)
					}
					if (bandEvaluation.outcome === 'refuse') {
						throw new JudgeError(
							'QUESTION',
							`judge error: stage ${index} band refused question ${id}`,
							{ context: { question: id, stage: index } },
						)
					}
					throw new FunnelError(
						'EXHAUSTED',
						`FunnelJudge stage ${index} exhausted with ${bandEvaluation.outcome}`,
						{ context: { question: id, stage: index } },
					)
				}

				this.#emitStage(call, index, stage.model, stageSummary.action, {
					outcome: stageSummary.outcome,
					cause: stageSummary.cause,
					usage: stageSummary.usage,
					duration: performance.now() - started,
				})
				queueState.remaining = nextRemaining
			}

			if (queueState.remaining.length > 0) {
				const firstPending = queueState.remaining[0]?.[0]
				throw new FunnelError(
					'EXHAUSTED',
					`FunnelJudge exhausted every stage with ${queueState.remaining.length} unresolved question(s)`,
					{ context: { count: queueState.remaining.length, question: firstPending } },
				)
			}

			return buildJudgeResult(this.#model, completed)
		} finally {
			timeout?.clear()
		}
	}

	#evaluateBand(
		band: FunnelBandHandler | undefined,
		question: JudgeQuestion,
		answer: JudgeResult['answers'][string],
		call: string,
		index: number,
		model: string,
	): { readonly outcome: FunnelOutcome; readonly error?: unknown } {
		if (band === undefined) return { outcome: 'accept' }
		const measured = attempt(() => band(question, answer))
		if (!measured.success) {
			this.#emitFault(call, index, model, 'band', measured.error)
			return { outcome: 'fault', error: measured.error }
		}
		if (!isFunnelBandVerdict(measured.value)) {
			const invalid = new FunnelError(
				'FAULT',
				`FunnelJudge band handler returned an invalid verdict: ${preview(measured.value)}`,
			)
			this.#emitFault(call, index, model, 'band', invalid)
			return { outcome: 'fault', error: invalid }
		}
		return { outcome: measured.value }
	}

	#chargeBudget(
		budget: BudgetInterface<TokenUsage> | undefined,
		usage: TokenUsage,
		call: string,
		index: number,
		model: string,
	): void {
		if (budget === undefined) return
		const charged = attempt(() => {
			budget.consume(usage)
		})
		if (!charged.success) {
			this.#emitFault(call, index, model, 'budget', charged.error)
		}
	}

	#emitStage(
		call: string,
		index: number,
		model: string,
		action: FunnelAction,
		details: Readonly<{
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
	): void {
		this.#emitter.emit('fault', { call, index, model, source, error })
	}
}
