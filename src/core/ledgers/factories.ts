import type { FunnelBandHandler } from '../funnels/types.js'
import type { ProviderInterface } from '../providers/types.js'
import type {
	LedgerBandMargin,
	LedgerBandOptions,
	LedgerInterface,
	LedgerOptions,
} from './types.js'
import { isFiniteNumber, optionalOption, requiredOption, resolveOptions } from '@orkestrel/contract'
import { matchesJSON, scanJudgmentTies } from '../helpers.js'
import { isJudgeAnswer, isJudgeQuestion } from '../validators.js'
import {
	DECISIVE_CATEGORIES,
	LEDGER_CATEGORIES,
	LEDGER_QUESTIONS,
	QUIET_CATEGORIES,
} from './constants.js'
import { Ledger } from './Ledger.js'
import { isLedgerBandMargin, isLedgerQuestion, isLedgerThreshold } from './validators.js'

/**
 * Creates a conversation ledger after checking its thresholds, allocation, and tool names.
 *
 * @remarks
 * Advertises `recall` together with configured `lookups` and `writes` during calibration and tool
 * passes, so `provider` must accept tool definitions. Passing a `Funnel` composite as `provider`
 * rejects calibration and tool-bearing passes with `FunnelError` coded `'TOOLS'`; compose
 * multi-stage filing through `options.judge` using `createFunnelJudge` and `createLedgerBand`
 * instead.
 *
 * @param provider - The provider that answers requests
 * @param options - The judge, projection policy, capacity, and agent bounds
 * @returns The ledger and its owned conversation and agent
 * @throws {LedgerError} Thrown when an option lies outside its documented bounds
 * @throws {ContractError} Thrown when the provider's `model` is missing, not a string, or empty (code `'placement'`)
 * @example
 * ```ts
 * const ledger = createLedger(provider, options)
 * const reply = await ledger.respond('Check the order.')
 * ```
 */
export function createLedger(provider: ProviderInterface, options: LedgerOptions): LedgerInterface {
	return new Ledger(provider, options)
}

/**
 * Builds a pure {@link FunnelBandHandler} mapping `Classifier` cutoffs and symmetric margins onto
 * `'accept'`, `'unconfirmed'`, or `'refuse'` verdicts for inner `FunnelJudge` stages.
 *
 * @remarks
 * Matches questions strictly by canonical JSON wording equality (`LEDGER_QUESTIONS` by default)
 * rather than caller message ids. Any choice category probability, summed quiet weight, summed
 * decisive weight, or correction score within `margin` (inclusive) of its matching cutoff returns
 * `'unconfirmed'`, escalating the question cleanly to the downstream judge stage; wording or form
 * mismatches return `'refuse'`.
 *
 * @param options - Fitted `thresholds`, uniform or per-question `margin`, and optional custom wording
 * @returns Pure stage band classifier suitable for `FunnelJudgeStage.band`
 * @throws {ContractError} Thrown when options, thresholds, margins, or question wordings are invalid
 *
 * @example
 * ```ts
 * import { createLedgerBand } from '@orkestrel/agent'
 *
 * const band = createLedgerBand({
 * 	thresholds: { category: 0.7, topic: 0.7, amends: 0.8, supersedes: 0.85, correction: 0.6 },
 * 	margin: 0.15,
 * })
 * ```
 */
export function createLedgerBand(options: LedgerBandOptions): FunnelBandHandler {
	const resolved = resolveOptions(
		options,
		{
			thresholds: requiredOption(isLedgerThreshold, {
				limit: 'a valid LedgerThreshold with fractions in (0, 1]',
			}),
			margin: requiredOption(
				(value: unknown): value is number | LedgerBandMargin =>
					(isFiniteNumber(value) && value >= 0) || isLedgerBandMargin(value),
				{ limit: 'a finite nonnegative number or LedgerBandMargin record' },
			),
			questions: optionalOption(isLedgerQuestion, { limit: 'a valid LedgerQuestion' }),
		},
		{ door: 'createLedgerBand' },
	)

	const { thresholds } = resolved
	const questions = resolved.questions ?? LEDGER_QUESTIONS
	const margins = isFiniteNumber(resolved.margin)
		? {
				category: resolved.margin,
				correction: resolved.margin,
				topic: resolved.margin,
				amends: resolved.margin,
				supersedes: resolved.margin,
			}
		: {
				category: resolved.margin.category ?? 0,
				correction: resolved.margin.correction ?? 0,
				topic: resolved.margin.topic ?? 0,
				amends: resolved.margin.amends ?? 0,
				supersedes: resolved.margin.supersedes ?? 0,
			}

	return (question, answer) => {
		if (!isJudgeQuestion(question) || !isJudgeAnswer(answer)) return 'refuse'
		if (scanJudgmentTies(question, answer).length > 0) return 'refuse'

		if (matchesJSON(question, questions.category)) {
			if (answer.form !== 'choice') return 'refuse'
			const quietWeight = QUIET_CATEGORIES.reduce(
				(sum, category) => sum + (answer.probabilities[category] ?? 0),
				0,
			)
			const decisiveWeight = DECISIVE_CATEGORIES.reduce(
				(sum, category) => sum + (answer.probabilities[category] ?? 0),
				0,
			)
			const borderlineCategory =
				LEDGER_CATEGORIES.some(
					(category) =>
						Math.abs((answer.probabilities[category] ?? 0) - thresholds.category) <=
						margins.category,
				) ||
				Math.abs(quietWeight - thresholds.category) <= margins.category ||
				Math.abs(decisiveWeight - thresholds.category) <= margins.category ||
				Math.abs((answer.probabilities.correction ?? 0) - thresholds.correction) <=
					margins.correction
			return borderlineCategory ? 'unconfirmed' : 'accept'
		}

		if (matchesJSON(question, questions.amends)) {
			if (answer.form !== 'noul') return 'refuse'
			return Math.abs(answer.noul - thresholds.amends) <= margins.amends ? 'unconfirmed' : 'accept'
		}

		if (matchesJSON(question, questions.supersedes)) {
			if (answer.form !== 'noul') return 'refuse'
			return Math.abs(answer.noul - thresholds.supersedes) <= margins.supersedes
				? 'unconfirmed'
				: 'accept'
		}

		if (question.form === 'noul' && matchesJSON(question.instructions, questions.topic)) {
			if (answer.form !== 'noul') return 'refuse'
			return Math.abs(answer.noul - thresholds.topic) <= margins.topic ? 'unconfirmed' : 'accept'
		}

		return 'refuse'
	}
}
