import type {
	LedgerBandMargin,
	LedgerLookupFinding,
	LedgerQuestion,
	LedgerSnapshot,
	LedgerThreshold,
} from './types.js'
import { arrayOf, holds, isFiniteNumber, isRecord, isString } from '@orkestrel/contract'
import { LEDGER_BAND_MARGIN_KEYS, LEDGER_CATEGORIES } from './constants.js'
import { isConversationSnapshot } from '../conversations/validators.js'
import { isJudgeEntry, isJudgeQuestion } from '../validators.js'

/**
 * Checks whether a value is finite and lies in the interval (0, 1].
 * @param value - The value to inspect
 * @returns True if the value is a valid ledger fraction; false otherwise
 * @example
 * ```ts
 * isFraction(0.8) // true
 * ```
 */
export function isFraction(value: unknown): value is number {
	return isFiniteNumber(value) && value > 0 && value <= 1
}

/**
 * Checks whether a value holds the wording a ledger files with: a choice `category` question whose
 * criteria describe every category, a non-empty `topic` string, and noul `amends` and `supersedes`
 * questions.
 *
 * @remarks
 * A ledger asks these on every message, so a hole in them would otherwise surface as filing that quietly
 * stays undecided. Total: an unreadable member returns false.
 *
 * @param value - The value to inspect
 * @returns True if the value holds the wording the ledger's questions read; false otherwise
 * @example
 * ```ts
 * isLedgerQuestion(LEDGER_QUESTIONS) // true
 * isLedgerQuestion({ topic: 'Does it concern this?' }) // false
 * ```
 */
export function isLedgerQuestion(value: unknown): value is LedgerQuestion {
	return holds(() => {
		if (!isRecord(value)) return false
		const { category, topic, amends, supersedes } = value
		if (!isJudgeQuestion(category) || category.form !== 'choice') return false
		const { criteria } = category
		return (
			LEDGER_CATEGORIES.every((one) => isJudgeEntry(criteria[one])) &&
			isString(topic) &&
			topic.trim() !== '' &&
			isJudgeQuestion(amends) &&
			amends.form === 'noul' &&
			isJudgeQuestion(supersedes) &&
			supersedes.form === 'noul'
		)
	})
}

/**
 * Checks whether a value is a ledger snapshot whose marked ids name messages of its own conversation.
 *
 * @remarks
 * `conversation` must pass `isConversationSnapshot`, and `requests`, `notes`, and `failures` must be
 * dense arrays of strings. Each request and note id must name a `user` message of
 * `conversation.messages` and each failure id a `tool` message, so an id the conversation no longer
 * holds is refused. A `gauge`, when present, must hold a finite `scale` greater than 0, a finite
 * `overhead` of at least 0, a string `digest`, and a non-empty string `model`. The guard is exact: an unknown member and an own `undefined` `gauge` return
 * false, at the snapshot and in its `gauge`. Unreadable members and untrusted inputs return false. The
 * guard is structural: it admits a conversation holding a stored `system` role
 * or a repeated id, which `requireConversationSnapshot` and the `Conversation` constructor then
 * refuse as the stored-data check a ledger's hydrate runs.
 *
 * @param value - The value to inspect, such as a parsed checkpoint
 * @returns True if the value has the shape of a ledger snapshot whose marked ids name messages of its own conversation; false otherwise
 * @example
 * ```ts
 * const conversation = { id: 'c1', messages: [{ id: 'm1', role: 'user', content: 'Check FX-111.' }] }
 * isLedgerSnapshot({ conversation, requests: ['m1'], notes: [], failures: [] }) // true
 * isLedgerSnapshot({ conversation, requests: [], notes: [], failures: ['m1'] }) // false
 * ```
 */
export function isLedgerSnapshot(value: unknown): value is LedgerSnapshot {
	return holds(() => {
		if (!isRecord(value)) return false
		const { conversation, requests, notes, failures, gauge } = value
		if (Object.keys(value).length !== 4 + Number(gauge !== undefined)) return false
		if (!isConversationSnapshot(conversation)) return false
		const isIds = arrayOf(isString)
		if (!isIds(requests) || !isIds(notes) || !isIds(failures)) return false
		if (gauge !== undefined) {
			if (!isRecord(gauge) || Object.keys(gauge).length !== 4) return false
			const { scale, overhead, digest, model } = gauge
			if (
				!isFiniteNumber(scale) ||
				scale <= 0 ||
				!isFiniteNumber(overhead) ||
				overhead < 0 ||
				!isString(digest) ||
				!isString(model) ||
				model === ''
			)
				return false
		}
		const roles = new Map(conversation.messages.map((message) => [message.id, message.role]))
		return (
			requests.every((id) => roles.get(id) === 'user') &&
			notes.every((id) => roles.get(id) === 'user') &&
			failures.every((id) => roles.get(id) === 'tool')
		)
	})
}

/**
 * Checks whether a value is a {@link LedgerLookupFinding}: a record with a string `id`, `name`, and
 * `text`, a record of `arguments`, and a `result` that is `undefined` or holds a dense list of string
 * `ids` and a dense list of owners, each with a string `id` and a dense list of string `names`;
 * total.
 *
 * @remarks
 * A hole in an owner list or in an owner's names, which would otherwise surface as a `TypeError` where
 * the registry is built, returns false. `targets`, when present, must be a dense list of strings.
 * Unreadable members and revoked proxies return false.
 *
 * @param value - The value to inspect
 * @returns True if the value is a well-formed lookup finding; false otherwise
 * @example
 * ```ts
 * isLedgerFinding({ id: 'm1', name: 'lookup', arguments: {}, text: 'No record', result: undefined }) // true
 * isLedgerFinding({ id: 'm1', name: 'lookup', arguments: {}, text: 'x', result: { ids: [7], owners: [] } }) // false
 * ```
 */
export function isLedgerFinding(value: unknown): value is LedgerLookupFinding {
	return holds(() => {
		if (!isRecord(value)) return false
		const { id, name, text, result, targets } = value
		if (!isString(id) || !isString(name) || !isString(text) || !isRecord(value.arguments))
			return false
		if (targets !== undefined && !arrayOf(isString)(targets)) return false
		if (result === undefined) return true
		if (!isRecord(result)) return false
		const isOwner = arrayOf((owner: unknown) => {
			return isRecord(owner) && isString(owner.id) && arrayOf(isString)(owner.names)
		})
		return arrayOf(isString)(result.ids) && isOwner(result.owners)
	})
}

/**
 * Checks whether a value is a valid {@link LedgerBandMargin}: a plain record declaring only keys
 * in `LEDGER_BAND_MARGIN_KEYS`, each with a finite nonnegative number when defined; total.
 *
 * @param value - The value to inspect
 * @returns True if every own member is a declared margin key with a finite nonnegative number; false otherwise
 */
export function isLedgerBandMargin(value: unknown): value is LedgerBandMargin {
	return holds(() => {
		if (!isRecord(value)) return false
		const allowed = new Set<string>(LEDGER_BAND_MARGIN_KEYS)
		for (const key of Object.keys(value)) {
			if (!allowed.has(key)) return false
			const entry = Reflect.get(value, key)
			if (!isFiniteNumber(entry) || entry < 0) return false
		}
		return true
	})
}

/**
 * Checks whether a value is a valid {@link LedgerThreshold} record with all five cutoffs in `(0, 1]`; total.
 *
 * @param value - The value to inspect
 * @returns True if `category`, `topic`, `amends`, `supersedes`, and `correction` are valid fractions; false otherwise
 */
export function isLedgerThreshold(value: unknown): value is LedgerThreshold {
	return holds(() => {
		if (!isRecord(value)) return false
		if (Object.keys(value).length !== 5) return false
		return (
			isFraction(value.category) &&
			isFraction(value.topic) &&
			isFraction(value.amends) &&
			isFraction(value.supersedes) &&
			isFraction(value.correction)
		)
	})
}
