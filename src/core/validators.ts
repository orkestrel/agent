import type { JudgeAnswer, JudgeEntry, JudgeQuestion } from './types.js'
import {
	arrayOf,
	attempt,
	holds,
	isArray,
	isFiniteNumber,
	isJSONValue,
	isRecord,
	isString,
	nullableOf,
	optionalOf,
} from '@orkestrel/contract'

/**
 * Checks whether a value is a judge entry: a non-empty string, a non-empty JSON record, or a non-empty
 * JSON array.
 *
 * @remarks
 * Total: a cycle, a non-JSON member, a class instance, and an untrusted input return false. `''`,
 * `[]`, and `{}` give a judge nothing to read, so they return false. `null` is not an entry; a
 * criteria guard admits it where the protocol keeps it.
 *
 * @param value - The unknown entry candidate
 * @returns True if the value is a non-empty string or JSON structure the model can read; false otherwise
 * @example
 * ```ts
 * isJudgeEntry('Customer asks for a refund') // true
 * isJudgeEntry({ ticket: 4182, tags: ['billing'] }) // true
 * isJudgeEntry(null) // false
 * isJudgeEntry({ opened: new Date() }) // false
 * ```
 */
export function isJudgeEntry(value: unknown): value is JudgeEntry {
	if (isString(value)) return value.length > 0
	if (isArray(value)) return isJSONValue(value) && value.length > 0
	return isRecord(value) && isJSONValue(value) && Object.keys(value).length > 0
}

/**
 * Checks whether a value is a well-formed judge question of the choice, score, or noul form.
 *
 * @remarks
 * Total: an untrusted input returns false. A choice needs at least 2 options and a score at least 2
 * levels, because the confidence formula divides by the candidate count; a description or a level
 * can be `null`. `instructions` and noul `criteria` are omitted when absent and never `null`. The
 * guard is exact on the question's own keys: an unknown member, and an own `undefined` optional,
 * return false, as `judgeQuestionContract` does. Server limits on option, level, and question counts
 * are left to the server.
 *
 * @param value - The unknown question candidate
 * @returns True if the value is a question the judge engine can send; false otherwise
 * @example
 * ```ts
 * isJudgeQuestion({ form: 'choice', criteria: { billing: null, bug: 'Software defect' } }) // true
 * isJudgeQuestion({ form: 'score', criteria: ['Cosmetic', null, 'Blocking'] }) // true
 * isJudgeQuestion({ form: 'noul', instructions: 'Is a refund owed?' }) // true
 * isJudgeQuestion({ form: 'choice', criteria: { billing: null } }) // false
 * ```
 */
export function isJudgeQuestion(value: unknown): value is JudgeQuestion {
	const checked = attempt(() => {
		if (!isRecord(value)) return false
		const { form, instructions, criteria } = value
		if (instructions !== undefined && !isJudgeEntry(instructions)) return false
		const owned = 1 + (instructions === undefined ? 0 : 1) + (criteria === undefined ? 0 : 1)
		if (Object.keys(value).length !== owned) return false
		if (form === 'choice') {
			return (
				isRecord(criteria) &&
				Object.keys(criteria).length >= 2 &&
				Object.values(criteria).every(nullableOf(isJudgeEntry))
			)
		}
		if (form === 'score') {
			return arrayOf(nullableOf(isJudgeEntry))(criteria) && criteria.length >= 2
		}
		if (form !== 'noul') return false
		if (criteria === undefined) return true
		if (!isRecord(criteria)) return false
		const held = (criteria.true === undefined ? 0 : 1) + (criteria.false === undefined ? 0 : 1)
		return (
			Object.keys(criteria).length === held &&
			optionalOf(isJudgeEntry)(criteria.true) &&
			optionalOf(isJudgeEntry)(criteria.false)
		)
	})
	return checked.success && checked.value
}

/**
 * Checks whether a value is a stored judge answer of the choice, score, or noul form.
 *
 * @remarks
 * Total: an untrusted input returns false. The guard is exact on the answer's own keys and reads each
 * probability as a finite number, with noul bounded to `[0, 1]`. Whether the answer fits
 * its question belongs to the write. Every
 * judgment of a hydrate reads this guard, so it counts keys by hand rather than through a built one,
 * and `judgeAnswerContract` holds it in lockstep: an answer the contract accepts passes here.
 *
 * @param value - The value to test
 * @returns True if the value has the shape of a {@link JudgeAnswer}; false otherwise
 * @example
 * ```ts
 * isJudgeAnswer({ form: 'noul', noul: 0.9 }) // true
 * isJudgeAnswer({ form: 'choice', probabilities: { billing: 1 } }) // true
 * isJudgeAnswer({ form: 'noul', noul: 0.9, note: 'extra' }) // false
 * ```
 */
export function isJudgeAnswer(value: unknown): value is JudgeAnswer {
	return holds(() => {
		if (!isRecord(value) || Object.keys(value).length !== 2) return false
		const { form, noul, probabilities } = value
		if (form === 'noul') return isFiniteNumber(noul) && noul >= 0 && noul <= 1
		if (form === 'score') return arrayOf(isFiniteNumber)(probabilities)
		return (
			form === 'choice' &&
			isRecord(probabilities) &&
			Object.values(probabilities).every(isFiniteNumber)
		)
	})
}

/**
 * Checks whether a value is a positive safe integer.
 * @param value - The value to inspect
 * @returns True if the value is a positive safe integer; false otherwise
 * @example
 * ```ts
 * isPositiveSafeInteger(4096) // true
 * isPositiveSafeInteger(0) // false
 * ```
 */
export function isPositiveSafeInteger(value: unknown): value is number {
	return isFiniteNumber(value) && Number.isSafeInteger(value) && value > 0
}

/**
 * Checks whether a value is a non-negative safe integer, `-0` included.
 *
 * @remarks
 * Total: a non-number, `NaN`, an infinity, a fraction, a negative number, and an integer past
 * `Number.MAX_SAFE_INTEGER` return false. It differs from `isNonNegativeInteger` in
 * `@orkestrel/contract` at two values: that guard rejects `-0` and admits an unsafe integer such
 * as `2 ** 53`, while this guard admits `-0` and rejects `2 ** 53`.
 *
 * @param value - The unknown count or limit candidate
 * @returns True if the value is a safe integer at or above zero; false otherwise
 * @example
 * ```ts
 * isNonNegativeSafeInteger(0) // true
 * isNonNegativeSafeInteger(-0) // true
 * isNonNegativeSafeInteger(2 ** 53) // false
 * isNonNegativeSafeInteger(1.5) // false
 * ```
 */
export function isNonNegativeSafeInteger(value: unknown): value is number {
	return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0
}

/**
 * Checks whether a value is a valid opaque adapter label: a non-empty, non-whitespace-only string
 * free of `>`, `#`, and `@`.
 *
 * @param value - The unknown adapter label candidate
 * @returns True if `value` is a valid opaque adapter label; false otherwise
 * @example
 * ```ts
 * isAdapterLabel('ts-fix') // true
 * isAdapterLabel('  ') // false
 * isAdapterLabel('a#b') // false
 * ```
 */
export function isAdapterLabel(value: unknown): value is string {
	return (
		isString(value) &&
		value.trim().length > 0 &&
		!value.includes('>') &&
		!value.includes('#') &&
		!value.includes('@')
	)
}

/**
 * Checks whether a value is one valid opaque adapter label or a dense array of valid opaque
 * adapter labels (including `[]`, which selects the explicit unadapted base).
 *
 * @param value - The unknown adapter label or label-list candidate
 * @returns True if `value` is a valid label or dense array of valid labels; false otherwise
 * @example
 * ```ts
 * isAdapterLabels('ts-fix') // true
 * isAdapterLabels([]) // true
 * isAdapterLabels(['dom-api', 'ts-fix']) // true
 * isAdapterLabels(['ts-fix', 'bad#x']) // false
 * ```
 */
export function isAdapterLabels(value: unknown): value is string | readonly string[] {
	return isAdapterLabel(value) || arrayOf(isAdapterLabel)(value)
}
