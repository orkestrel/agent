import type {
	FunnelAction,
	FunnelAfterAction,
	FunnelBandVerdict,
	FunnelBeforeAction,
	FunnelCause,
	FunnelDecision,
	FunnelOutcome,
	FunnelTableInterface,
	FunnelVerdict,
} from './types.js'
import {
	andOf,
	arrayOf,
	holds,
	isFunction,
	isObject,
	isRecord,
	isString,
} from '@orkestrel/contract'
import {
	FUNNEL_ACTIONS,
	FUNNEL_AFTER_ACTIONS,
	FUNNEL_BAND_VERDICTS,
	FUNNEL_BEFORE_ACTIONS,
	FUNNEL_CAUSES,
	FUNNEL_OUTCOMES,
	FUNNEL_VERDICT_OUTCOMES,
} from './constants.js'

/**
 * Checks whether a value is a declared `FunnelOutcome`.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a `FunnelOutcome`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelOutcome('accept') // true
 * ```
 */
export function isFunnelOutcome(value: unknown): value is FunnelOutcome {
	return isString(value) && FUNNEL_OUTCOMES.some((member) => member === value)
}

/**
 * Checks whether a value is a declared `FunnelCause`.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a `FunnelCause`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelCause('unconfirmed') // true
 * ```
 */
export function isFunnelCause(value: unknown): value is FunnelCause {
	return isString(value) && FUNNEL_CAUSES.some((member) => member === value)
}

/**
 * Checks whether a value is a declared `FunnelBeforeAction`.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a `FunnelBeforeAction`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelBeforeAction('execute') // true
 * ```
 */
export function isFunnelBeforeAction(value: unknown): value is FunnelBeforeAction {
	return isString(value) && FUNNEL_BEFORE_ACTIONS.some((member) => member === value)
}

/**
 * Checks whether a value is a declared `FunnelAfterAction`.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a `FunnelAfterAction`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelAfterAction('answer') // true
 * ```
 */
export function isFunnelAfterAction(value: unknown): value is FunnelAfterAction {
	return isString(value) && FUNNEL_AFTER_ACTIONS.some((member) => member === value)
}

/**
 * Checks whether a value is a declared `FunnelAction`.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a `FunnelAction`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelAction('refine') // true
 * ```
 */
export function isFunnelAction(value: unknown): value is FunnelAction {
	return isString(value) && FUNNEL_ACTIONS.some((member) => member === value)
}

/**
 * Checks whether a value is a well-formed `FunnelDecision`.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a valid `FunnelDecision`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelDecision({ action: 'answer' }) // true
 * ```
 */
export function isFunnelDecision(value: unknown): value is FunnelDecision {
	return holds(() => {
		if (!isRecord(value)) return false
		const { action, cause } = value
		const owned = 1 + (cause === undefined ? 0 : 1)
		if (Object.keys(value).length !== owned) return false
		if (!isFunnelAction(action)) return false
		return cause === undefined || isFunnelCause(cause)
	})
}

/**
 * Checks whether a value is a valid `FunnelVerdict` returned by a gate.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a valid `FunnelVerdict`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelVerdict({ verdict: 'accept' }) // true
 * ```
 */
export function isFunnelVerdict(value: unknown): value is FunnelVerdict {
	return holds(() => {
		if (!isRecord(value)) return false
		const { verdict, content, findings } = value
		if (!isString(verdict) || !FUNNEL_VERDICT_OUTCOMES.some((member) => member === verdict)) {
			return false
		}
		if (content !== undefined && !isString(content)) return false
		if (
			findings !== undefined &&
			!arrayOf(andOf(isString, (entry: string): entry is string => entry.length > 0))(findings)
		) {
			return false
		}
		const owned = 1 + (content === undefined ? 0 : 1) + (findings === undefined ? 0 : 1)
		if (Object.keys(value).length !== owned) return false
		return verdict !== 'conflict' || (isString(content) && content.trim().length > 0)
	})
}

/**
 * Checks whether a value is a valid `FunnelBandVerdict` returned by a judge band handler.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` is a `FunnelBandVerdict`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelBandVerdict('accept') // true
 * ```
 */
export function isFunnelBandVerdict(value: unknown): value is FunnelBandVerdict {
	return isString(value) && FUNNEL_BAND_VERDICTS.some((member) => member === value)
}

/**
 * Checks whether a value satisfies the structural `FunnelTableInterface` contract.
 *
 * @param value - Unknown candidate value
 * @returns True if `value` implements `FunnelTableInterface`; false otherwise
 *
 * @example
 * ```ts
 * isFunnelTable(createFunnelTable(compileFunnel(FUNNEL_ROWS))) // true
 * ```
 */
export function isFunnelTable(value: unknown): value is FunnelTableInterface {
	return holds(() => {
		if (!isObject(value) && !isFunction(value)) return false
		const digest = Reflect.get(value, 'digest')
		const outcomes = Reflect.get(value, 'outcomes')
		const terminal = Reflect.get(value, 'terminal')
		const evaluate = Reflect.get(value, 'evaluate')
		if (!isString(digest) || digest.length === 0 || !isFunction(evaluate)) return false
		return arrayOf(isFunnelOutcome)(outcomes) && arrayOf(isFunnelOutcome)(terminal)
	})
}
