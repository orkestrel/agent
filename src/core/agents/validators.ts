import type {
	AgentBuiltin,
	AgentCaller,
	AgentDelegate,
	AgentDelegateHandler,
	AuthorityDecision,
	AuthorityOutcome,
	AuthorityVerdict,
} from './types.js'
import type { AgentContextInterface } from '../contexts/types.js'
import {
	arrayOf,
	holds,
	isBoolean,
	isFunction,
	isObject,
	isRecord,
	isString,
	matchesExactKeys,
	objectOf,
	optionalOf,
} from '@orkestrel/contract'
import { MAX_TIMEOUT_MS } from '@orkestrel/timeout'
import { SCOPE_FILTER_KEYS } from '../contexts/constants.js'
import { isScope } from '../contexts/validators.js'
import { isPositiveSafeInteger } from '../validators.js'
import { AGENT_DELEGATE_KEYS, ARGUMENT_BLANK_PATTERN } from './constants.js'

/**
 * Checks whether a value names a built-in: `load`, `unload`, `memo`, `remember`, or `switch`.
 *
 * @param value - The unknown name candidate
 * @returns True if the value names a built-in; false otherwise
 *
 * @example
 * ```ts
 * isAgentBuiltin('load') // true
 * isAgentBuiltin('open') // false
 * ```
 */
export function isAgentBuiltin(value: unknown): value is AgentBuiltin {
	return (
		value === 'load' ||
		value === 'unload' ||
		value === 'memo' ||
		value === 'remember' ||
		value === 'switch'
	)
}

/**
 * Checks whether a value is an authority verdict: `allow`, `ask`, or `deny`.
 *
 * @param value - The unknown verdict candidate
 * @returns True if the value names a verdict; false otherwise
 *
 * @example
 * ```ts
 * isAuthorityVerdict('ask') // true
 * isAuthorityVerdict('maybe') // false
 * ```
 */
export function isAuthorityVerdict(value: unknown): value is AuthorityVerdict {
	return value === 'allow' || value === 'ask' || value === 'deny'
}

/**
 * Checks whether a value is an authority decision: an object whose `zone` is a string, whose
 * `verdict` is `allow`, `ask`, or `deny`, and whose `reason` is absent or a string.
 *
 * @remarks
 * Total: each member is read once, unknown members are admitted, and a non-object, a 0.0.34
 * `{ zone, allowed }` decision, an unknown verdict, a throwing getter, and a revoked or throwing
 * `Proxy` return false rather than throw.
 *
 * @param value - The unknown decision candidate
 * @returns True if the value satisfies the decision contract; false otherwise
 *
 * @example
 * ```ts
 * isAuthorityDecision({ zone: 'default', verdict: 'ask', reason: 'confirm' }) // true
 * isAuthorityDecision({ zone: 'default', allowed: true }) // false
 * ```
 */
export function isAuthorityDecision(value: unknown): value is AuthorityDecision {
	return objectOf({ zone: isString, verdict: isAuthorityVerdict, reason: isString }, ['reason'])(
		value,
	)
}

/**
 * Checks whether a value is an agent caller: a plain record whose own keys are exactly `workspace`
 * and `files`, whose `workspace` is `undefined` or an object, and whose `files` is `undefined` or an
 * array of strings.
 *
 * @remarks
 * Total: each member is read once, and an omitted, inherited, or undeclared member, a throwing
 * accessor, and a revoked `Proxy` return false rather than throw. It checks the shape a caller
 * carries, never that `workspace` is a live workspace: a value that crossed a wire passes when it
 * holds that shape, so accept its `workspace` only as the very instance your own registry holds
 * under that id.
 *
 * @param value - The unknown caller candidate, such as `ToolContext.caller`
 * @returns True if the value satisfies the caller contract; false otherwise
 *
 * @example
 * ```ts
 * isAgentCaller({ workspace: undefined, files: undefined }) // true
 * isAgentCaller({ workspace: 'returns' }) // false
 * ```
 */
export function isAgentCaller(value: unknown): value is AgentCaller {
	return holds(() => {
		if (!isRecord(value) || !matchesExactKeys(value, ['workspace', 'files'])) return false
		const workspace = value.workspace
		const files = value.files
		return (
			(workspace === undefined || isObject(workspace)) &&
			(files === undefined || arrayOf(isString)(files))
		)
	})
}

/**
 * Checks whether a value is a well-formed {@link AgentDelegate} declaration; total.
 *
 * @remarks
 * Exact over `AGENT_DELEGATE_KEYS` and `SCOPE_FILTER_KEYS`: an undeclared member on the delegate or
 * its `scope` returns false. Requires a nonblank, trimmed `name` that is not an
 * {@link AgentBuiltin}, a nonblank `description`, a plain `scope` record of optional string arrays,
 * positive safe integer `calls`, `limit`, `timeout` (up to `MAX_TIMEOUT_MS`), and `budget` when
 * present, a conforming `provider` with a non-empty `model` when present, a string `system` when
 * present, and a boolean or function `think` when present. An unreadable member or revoked `Proxy`
 * returns false rather than throw.
 *
 * @param value - The unknown delegate candidate
 * @returns True if the value satisfies the delegate contract; false otherwise
 *
 * @example
 * ```ts
 * isAgentDelegate({ name: 'researcher', description: 'Check facts.', scope: {} }) // true
 * isAgentDelegate({ name: 'load', description: 'Shadow.', scope: {} }) // false
 * ```
 */
export function isAgentDelegate(value: unknown): value is AgentDelegate {
	return holds(() => {
		if (!isRecord(value)) return false
		const delegateKeys: readonly string[] = AGENT_DELEGATE_KEYS
		if (!Object.keys(value).every((key) => delegateKeys.includes(key))) return false
		const { name, description, scope, calls, provider, system, limit, timeout, budget, think } =
			value
		if (
			!isString(name) ||
			ARGUMENT_BLANK_PATTERN.test(name) ||
			name.trim() !== name ||
			isAgentBuiltin(name)
		)
			return false
		if (!isString(description) || ARGUMENT_BLANK_PATTERN.test(description)) return false
		if (!isRecord(scope)) return false
		const scopeKeys: readonly string[] = SCOPE_FILTER_KEYS
		if (!Object.keys(scope).every((key) => scopeKeys.includes(key))) return false
		const list = optionalOf(arrayOf(isString))
		if (
			!list(scope.instructions) ||
			!list(scope.skills) ||
			!list(scope.memos) ||
			!list(scope.tools) ||
			!list(scope.files) ||
			!list(scope.workspaces) ||
			!list(scope.recollections)
		)
			return false
		if (calls !== undefined && !isPositiveSafeInteger(calls)) return false
		if (provider !== undefined) {
			if (!isObject(provider)) return false
			const id = Reflect.get(provider, 'id')
			const providerName = Reflect.get(provider, 'name')
			const model = Reflect.get(provider, 'model')
			const generate = Reflect.get(provider, 'generate')
			const stream = Reflect.get(provider, 'stream')
			if (
				!isString(id) ||
				!isString(providerName) ||
				!isString(model) ||
				model === '' ||
				!isFunction(generate) ||
				!isFunction(stream)
			)
				return false
		}
		if (system !== undefined && !isString(system)) return false
		if (limit !== undefined && !isPositiveSafeInteger(limit)) return false
		if (timeout !== undefined && (!isPositiveSafeInteger(timeout) || timeout > MAX_TIMEOUT_MS))
			return false
		if (budget !== undefined && !isPositiveSafeInteger(budget)) return false
		if (think !== undefined && !isBoolean(think) && !isFunction(think)) return false
		return true
	})
}

/**
 * Checks whether a value carries the {@link AgentContextInterface} members a run reads: a `tools`,
 * `skills`, `memos`, and `workspaces` manager with the methods the run calls, and a `scope` that is
 * `undefined` or a scope; total.
 *
 * @remarks
 * It checks each member as its declared type and admits unknown members and class instances, so any
 * implementation the interface admits passes; it never calls a method. An unreadable member or revoked
 * `Proxy` returns false rather than throw.
 *
 * @param value - The unknown context candidate
 * @returns True if the value carries the context members a run reads; false otherwise
 *
 * @example
 * ```ts
 * isAgentContext(createAgent(provider).context) // true
 * isAgentContext({ tools: {} }) // false
 * ```
 */
export function isAgentContext(value: unknown): value is AgentContextInterface {
	return holds(() => {
		if (!isObject(value)) return false
		const managers: ReadonlyArray<readonly [string, readonly string[]]> = [
			['tools', ['tool', 'definitions', 'execute']],
			['skills', ['skill', 'skills']],
			['memos', ['memo', 'memos', 'add']],
			['workspaces', ['workspaces']],
		]
		const scope = Reflect.get(value, 'scope')
		return (
			managers.every(([key, names]) => {
				const manager = Reflect.get(value, key)
				return isObject(manager) && names.every((name) => isFunction(Reflect.get(manager, name)))
			}) &&
			(scope === undefined || isScope(scope))
		)
	})
}

/**
 * Checks whether a value is an {@link AgentDelegateHandler}: a function; total.
 *
 * @remarks
 * A function carries no declared parameter list a guard can read, so the check holds for any function
 * and never calls it.
 *
 * @param value - The unknown handler candidate
 * @returns True if the value is a function; false otherwise
 *
 * @example
 * ```ts
 * isAgentDelegateHandler(async () => 'done') // true
 * isAgentDelegateHandler('done') // false
 * ```
 */
export function isAgentDelegateHandler(value: unknown): value is AgentDelegateHandler {
	return isFunction(value)
}

/**
 * Checks whether a value is a valid {@link AuthorityOutcome} — a boolean, exact `{ approved: true }`,
 * or exact `{ approved: false, note?, reason? }` with a nonblank string `note` and string `reason`;
 * total.
 *
 * @param value - The unknown authority outcome candidate
 * @returns True if the value is a valid authority outcome; false otherwise
 *
 * @example
 * ```ts
 * isAuthorityOutcome(true) // true
 * isAuthorityOutcome({ approved: false, note: 'Not saved: locked.' }) // true
 * isAuthorityOutcome({ approved: false, note: '' }) // false
 * ```
 */
export function isAuthorityOutcome(value: unknown): value is AuthorityOutcome {
	return holds(() => {
		if (isBoolean(value)) return true
		if (!isRecord(value)) return false
		const keys = Object.keys(value)
		const approved = value.approved
		if (approved === true) return keys.length === 1
		if (approved !== false) return false
		if (!keys.every((key) => key === 'approved' || key === 'note' || key === 'reason')) return false
		const note = value.note
		const reason = value.reason
		if (note !== undefined && (!isString(note) || ARGUMENT_BLANK_PATTERN.test(note))) return false
		if (reason !== undefined && !isString(reason)) return false
		return true
	})
}
