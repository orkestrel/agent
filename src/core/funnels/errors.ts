import type { CodedErrorOptions } from '../types.js'
import type { FunnelErrorCode } from './types.js'
import { holds, INTRINSICS, isFunction, isObject } from '@orkestrel/contract'

/**
 * Reports an invalid configuration, table definition, tool invocation, exhaustion condition, or
 * terminal band fault raised by `Funnel`, `FunnelJudge`, or `FunnelTable`.
 *
 * @remarks
 * Carries a machine-readable `code` from {@link FunnelErrorCode} and an optional structured
 * `context` record locating the failing stage or rule. Narrow an unknown caught value with
 * {@link isFunnelError} before branching on `error.code`.
 */
export class FunnelError extends Error {
	/**
	 * Names the machine-readable failure condition (`'STAGES'`, `'TABLE'`, `'EXHAUSTED'`,
	 * `'TOOLS'`, or `'FAULT'`).
	 */
	readonly code: FunnelErrorCode
	/** Holds structured context values locating the failing rule or stage, when supplied. */
	readonly context: Readonly<Record<string, unknown>> | undefined

	/**
	 * Creates the error with its machine code, message, and optional `cause` and `context`.
	 *
	 * @param code - The machine-readable {@link FunnelErrorCode}
	 * @param message - The human-readable failure explanation
	 * @param options - Optional error cause and structured diagnostic context
	 */
	constructor(code: FunnelErrorCode, message: string, options?: CodedErrorOptions) {
		super(message, options?.cause === undefined ? undefined : { cause: options.cause })
		this.name = 'FunnelError'
		INTRINSICS.define(this, Symbol.for('@orkestrel/agent.FunnelError'), { value: this })
		this.code = code
		this.context = options?.context
	}
}

/**
 * Narrows an unknown caught value to a {@link FunnelError} across package copies by inspecting its
 * prototype chain, non-enumerable identity brand, valid `code`, and optional `context` shape.
 *
 * @param value - The value to inspect
 * @returns True if `value` is a genuine {@link FunnelError}; false otherwise
 *
 * @example
 * ```ts
 * import { FunnelError, isFunnelError } from '@orkestrel/agent'
 *
 * try {
 * 	throw new FunnelError('STAGES', 'empty stages')
 * } catch (error) {
 * 	if (isFunnelError(error)) error.code // 'STAGES'
 * }
 * ```
 */
export function isFunnelError(value: unknown): value is FunnelError {
	return holds(() => {
		if (!(
			value instanceof Error &&
			INTRINSICS.prototype(value) !== Error.prototype &&
			INTRINSICS.describe(value, Symbol.for('@orkestrel/agent.FunnelError'))?.value === value
		))
			return false
		const code = INTRINSICS.reflect.read(value, 'code')
		if (!(
			code === 'STAGES' ||
			code === 'TABLE' ||
			code === 'EXHAUSTED' ||
			code === 'TOOLS' ||
			code === 'FAULT'
		))
			return false
		const context = INTRINSICS.reflect.read(value, 'context')
		return context === undefined || isObject(context) || isFunction(context)
	})
}
