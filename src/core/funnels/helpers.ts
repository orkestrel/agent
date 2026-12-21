import type { JudgeInterface, Message } from '../types.js'
import type {
	FunnelDecision,
	FunnelMeasureHandler,
	FunnelOutcome,
	FunnelStageEvent,
	FunnelStep,
	FunnelSubject,
	FunnelTableInterface,
} from './types.js'
import type { JSONValue } from '@orkestrel/contract'
import type { Expression, LogicalDefinition, Rule } from '@orkestrel/reason'
import {
	attempt,
	canonicalStringify,
	ContractError,
	isArray,
	isBoolean,
	isFiniteNumber,
	isString,
	preview,
} from '@orkestrel/contract'
import { isLogicalDefinition } from '@orkestrel/reason'
import { isMessage } from '../conversations/validators.js'
import { FUNNEL_AFTER_FIELDS, FUNNEL_BEFORE_FIELDS, FUNNEL_CAUSE_ACTIONS } from './constants.js'
import { FunnelError } from './errors.js'
import {
	isFunnelAfterAction,
	isFunnelBeforeAction,
	isFunnelCause,
	isFunnelDecision,
} from './validators.js'

/**
 * Inspects a compiled `LogicalDefinition` for one funnel phase (`'before'` or `'after'`) and
 * returns human-readable structural findings before domain enumeration runs.
 *
 * @remarks
 * Rejects definitions carrying a `shape`, disabled rules, fields outside the phase subject keys,
 * unsupported operators (`equals`, `not`, `any`, `none`), malformed operand values, or malformed
 * `action` / `cause` conclusions (`T3`, `T5`).
 *
 * @param definition - The `@orkestrel/reason` logical definition to inspect
 * @param phase - Whether the definition evaluates `'before'` or `'after'` subjects
 * @param outcomes - Allowed `FunnelOutcome` literals in this table's `after` universe
 * @returns Finding lines describing every violation; empty when structurally valid
 *
 * @example
 * ```ts
 * import { compileFunnel, FUNNEL_OUTCOMES, FUNNEL_ROWS, scanFunnelTable } from '@orkestrel/agent'
 *
 * const compiled = compileFunnel(FUNNEL_ROWS)
 * scanFunnelTable(compiled.before, 'before', FUNNEL_OUTCOMES) // []
 * ```
 */
export function scanFunnelTable(
	definition: LogicalDefinition,
	phase: 'before' | 'after',
	outcomes: readonly FunnelOutcome[],
): readonly string[] {
	const outcome = attempt(() => {
		if (!isLogicalDefinition(definition)) {
			return [`funnel ${phase} definition must be a LogicalDefinition`]
		}
		const findings: string[] = []
		if (definition.shape !== undefined) {
			findings.push(`funnel ${phase} definition must not carry a shape member`)
		}
		const allowedFields: ReadonlySet<string> = new Set(
			phase === 'before' ? FUNNEL_BEFORE_FIELDS : FUNNEL_AFTER_FIELDS,
		)
		const allowedOutcomes = new Set<string>(outcomes)

		for (const rule of definition.rules) {
			if (rule.enabled === false) {
				findings.push(`rule "${rule.id}": disabled rules are forbidden in a funnel table`)
			}
			const premiseStack: Expression[] = [...rule.premises].reverse()
			while (premiseStack.length > 0) {
				const expr = premiseStack.pop()
				if (expr === undefined) continue
				if (expr.form === 'compound') {
					for (let index = expr.operands.length - 1; index >= 0; index -= 1) {
						const operand = expr.operands[index]
						if (operand !== undefined) premiseStack.push(operand)
					}
					continue
				}
				const { field, operator, value } = expr.check
				if (!isString(field) || !allowedFields.has(field)) {
					findings.push(`rule "${rule.id}": field must belong to ${phase} funnel subject`)
					continue
				}
				if (
					operator !== 'equals' &&
					operator !== 'not' &&
					operator !== 'any' &&
					operator !== 'none'
				) {
					findings.push(
						`rule "${rule.id}": field "${field}" uses unsupported operator "${operator}"`,
					)
					continue
				}
				if (field === 'outcome') {
					if (operator === 'equals' || operator === 'not') {
						if (!isString(value) || !allowedOutcomes.has(value)) {
							findings.push(
								`rule "${rule.id}": field "outcome" with "${operator}" must match a declared outcome`,
							)
						}
					} else if (!isArray(value) || value.length === 0) {
						findings.push(
							`rule "${rule.id}": field "outcome" with "${operator}" requires a non-empty array`,
						)
					} else {
						for (let index = 0; index < value.length; index += 1) {
							const entry = value[index]
							if (!(index in value) || !isString(entry) || !allowedOutcomes.has(entry)) {
								findings.push(
									`rule "${rule.id}": field "outcome" entry at index ${index} must match a declared outcome`,
								)
							}
						}
					}
				} else if (operator === 'equals' || operator === 'not') {
					if (!isBoolean(value)) {
						findings.push(
							`rule "${rule.id}": flag field "${field}" with "${operator}" requires a boolean`,
						)
					}
				} else if (!isArray(value) || value.length === 0) {
					findings.push(
						`rule "${rule.id}": flag field "${field}" with "${operator}" requires a non-empty array of booleans`,
					)
				} else {
					for (let index = 0; index < value.length; index += 1) {
						if (!(index in value) || !isBoolean(value[index])) {
							findings.push(
								`rule "${rule.id}": flag field "${field}" entry at index ${index} must be a boolean`,
							)
						}
					}
				}
			}

			const seenKeys = new Set<string>()
			const conclusionEntries: Array<readonly [string, unknown]> = []
			const conclusionStack: Expression[] = [rule.conclusion]
			while (conclusionStack.length > 0) {
				const expr = conclusionStack.pop()
				if (expr === undefined) continue
				if (expr.form === 'compound') {
					if (expr.operator !== 'and') {
						findings.push(
							`rule "${rule.id}": conclusion must combine equals atoms with "and", found "${expr.operator}"`,
						)
						continue
					}
					for (let index = expr.operands.length - 1; index >= 0; index -= 1) {
						const operand = expr.operands[index]
						if (operand !== undefined) conclusionStack.push(operand)
					}
					continue
				}
				const { field, operator, value } = expr.check
				if (!isString(field) || operator !== 'equals') {
					findings.push(`rule "${rule.id}": conclusion leaves must be equals atoms`)
					continue
				}
				if (field !== 'action' && field !== 'cause') {
					findings.push(`rule "${rule.id}": conclusion sets unknown field "${field}"`)
					continue
				}
				if (seenKeys.has(field)) {
					findings.push(`rule "${rule.id}": conclusion repeats field "${field}"`)
					continue
				}
				seenKeys.add(field)
				conclusionEntries.push([field, value])
			}

			const actionValue = conclusionEntries.find(([key]) => key === 'action')?.[1]
			const causeValue = conclusionEntries.find(([key]) => key === 'cause')?.[1]
			const validAction =
				phase === 'before' ? isFunnelBeforeAction(actionValue) : isFunnelAfterAction(actionValue)
			if (!validAction) {
				findings.push(`rule "${rule.id}": conclusion action is invalid for phase "${phase}"`)
			} else if (causeValue !== undefined && !isFunnelCause(causeValue)) {
				findings.push(`rule "${rule.id}": conclusion cause is invalid`)
			} else if (isFunnelBeforeAction(actionValue) || isFunnelAfterAction(actionValue)) {
				const needsCause = FUNNEL_CAUSE_ACTIONS.some((member) => member === actionValue)
				if (needsCause && causeValue === undefined) {
					findings.push(`rule "${rule.id}": action "${actionValue}" requires a cause (T3)`)
				} else if (!needsCause && causeValue !== undefined) {
					findings.push(`rule "${rule.id}": action "${actionValue}" must not carry a cause (T3)`)
				}
			}
		}

		return findings
	})
	return outcome.success
		? outcome.value
		: [`funnel ${phase} definition could not be scanned cleanly`]
}

/**
 * Projects a validated `Rule` conclusion into a frozen `FunnelDecision` record.
 *
 * @param rule - A `@orkestrel/reason` rule scanned by `scanFunnelTable`
 * @returns Frozen `FunnelDecision` carrying `action` and optional `cause`
 * @throws {FunnelError} Thrown when the rule conclusion omits a valid decision (code `'TABLE'`)
 *
 * @example
 * ```ts
 * ruleToFunnelDecision({
 * 	id: 'r1',
 * 	name: 'r1',
 * 	premises: [],
 * 	conclusion: { form: 'atom', check: { field: 'action', operator: 'equals', value: 'answer' } },
 * }) // { action: 'answer' }
 * ```
 */
export function ruleToFunnelDecision(rule: Rule): FunnelDecision {
	const entries: Array<readonly [string, unknown]> = []
	const stack: Expression[] = [rule.conclusion]
	while (stack.length > 0) {
		const expr = stack.pop()
		if (expr === undefined) continue
		if (expr.form === 'compound') {
			if (expr.operator !== 'and') {
				throw new FunnelError(
					'TABLE',
					`funnel rule "${rule.id}" conclusion must use "and", found "${expr.operator}"`,
					{ context: { rule: rule.id } },
				)
			}
			for (let index = expr.operands.length - 1; index >= 0; index -= 1) {
				const operand = expr.operands[index]
				if (operand !== undefined) stack.push(operand)
			}
			continue
		}
		if (expr.check.operator !== 'equals') {
			throw new FunnelError(
				'TABLE',
				`funnel rule "${rule.id}" conclusion must assign with "equals"`,
				{ context: { rule: rule.id } },
			)
		}
		if (!isString(expr.check.field)) {
			throw new FunnelError(
				'TABLE',
				`funnel rule "${rule.id}" conclusion requires a string field`,
				{
					context: { rule: rule.id },
				},
			)
		}
		entries.push([expr.check.field, expr.check.value])
	}
	const action = entries.findLast(([field]) => field === 'action')?.[1]
	const cause = entries.findLast(([field]) => field === 'cause')?.[1]
	const candidate: unknown = {
		action,
		...(cause === undefined ? {} : { cause }),
	}
	if (!isFunnelDecision(candidate)) {
		throw new FunnelError('TABLE', `funnel rule "${rule.id}" produces an invalid FunnelDecision`, {
			context: { rule: rule.id, candidate },
		})
	}
	return Object.freeze(candidate)
}

/**
 * Evaluates a `FunnelTableInterface` for one stage subject and derives boolean loop flags.
 *
 * @param table - Compiled funnel transition table
 * @param subject - Pre-execution (`before`) or post-execution (`after`) stage facts
 * @returns Frozen `FunnelStep` pairing the decision with `advances` and `terminal` flags
 *
 * @example
 * ```ts
 * computeFunnelStep(table, { phase: 'before', last: false, fits: true, spare: true })
 * // { decision: { action: 'execute' }, advances: false, terminal: false }
 * ```
 */
export function computeFunnelStep(table: FunnelTableInterface, subject: FunnelSubject): FunnelStep {
	const decision = table.evaluate(subject)
	const { action } = decision
	const advances = action === 'skip' || action === 'defer' || action === 'refine'
	const terminal = action === 'answer' || action === 'abstain' || action === 'fail'
	return Object.freeze({ decision, advances, terminal })
}

/**
 * Computes a deterministic 16-digit hexadecimal digest of canonical JSON using dual-lane 32-bit FNV-1a.
 *
 * @param payload - Canonical configuration data contributing to funnel model identity
 * @returns Lowercase 16-character hexadecimal checksum
 * @throws {ContractError} Thrown when `payload` cannot render to canonical JSON (code `'placement'`)
 *
 * @example
 * ```ts
 * computeFunnelDigest({ stage: 0 }) // 16-character hex digest
 * ```
 */
export function computeFunnelDigest(payload: JSONValue): string {
	const text = canonicalStringify(payload)
	if (text === undefined) {
		throw new ContractError('Funnel digest payload must render to canonical JSON', {
			code: 'placement',
			context: { path: ['digest'], received: preview(payload) },
		})
	}
	const hash = [...text].reduce(
		(prior, character) => {
			const code = character.codePointAt(0) ?? 0
			return {
				first: Math.imul(prior.first ^ code, 16777619) >>> 0,
				second: Math.imul(prior.second ^ code, 16777619) >>> 0,
			}
		},
		{ first: 2166136261, second: 3335557771 },
	)
	return hash.first.toString(16).padStart(8, '0') + hash.second.toString(16).padStart(8, '0')
}

/**
 * Derives per-stage live streaming eligibility from compiled `after` transitions at construction.
 *
 * @remarks
 * A stage can stream deltas live only if every reachable non-`error` outcome — and `error` itself —
 * concludes `'answer'` or `'fail'`, preventing a buffered stage from emitting tokens that an inner defer,
 * refine, or abstain could later retract.
 *
 * @param tables - Stage-effective transition tables (`length >= 1`)
 * @param follows - Whether stage `i + 1` defines a `handoff` handler per stage `i`
 * @param gated - Whether a funnel gate evaluates non-error stage responses
 * @returns Frozen boolean flags aligned with `tables`
 *
 * @example
 * ```ts
 * computeLiveStages([table, table], [true, false], false) // [false, true]
 * ```
 */
export function computeLiveStages(
	tables: readonly FunnelTableInterface[],
	follows: readonly boolean[],
	gated: boolean,
): readonly boolean[] {
	const count = tables.length
	if (gated) return Object.freeze(tables.map(() => false))
	return Object.freeze(
		tables.map((table, index) => {
			const last = index === count - 1
			const stageFollows = last ? false : Boolean(follows[index])
			return table.outcomes
				.filter((outcome) => outcome === 'accept' || outcome === 'error')
				.every((outcome) => {
					const { action } = table.evaluate({
						phase: 'after',
						last,
						follows: stageFollows,
						outcome,
					})
					return outcome === 'error' ? action === 'fail' : action === 'answer' || action === 'fail'
				})
		}),
	)
}

/**
 * Validates the message list returned by a stage `FunnelHandoffHandler`, enforcing append-only
 * original prefix identity, single `user`-role candidate framing with zero reasoning or tool
 * leakage, unique message id, and next-stage token fit.
 *
 * @param original - Immutable base message list passed to the handoff handler
 * @param candidate - Returned value from the handoff handler
 * @param window - Optional next-stage token ceiling
 * @param measure - Optional token counter aligned with `window`
 * @returns Verified candidate list when every guardrail holds; `undefined` on any violation
 *
 * @example
 * ```ts
 * const base: readonly Message[] = [{ id: 'm1', role: 'user', content: 'hi' }]
 * validateFunnelHandoff(base, [...base, { id: 'm2', role: 'user', content: 'Draft follow-up' }])
 * ```
 */
export function validateFunnelHandoff(
	original: readonly Message[],
	candidate: unknown,
	window?: number,
	measure?: FunnelMeasureHandler,
): readonly Message[] | undefined {
	if (!isArray(candidate) || candidate.length !== original.length + 1) return undefined
	for (let index = 0; index < original.length; index += 1) {
		if (!(index in candidate) || !Object.is(candidate[index], original[index])) return undefined
	}
	const appended = candidate[original.length]
	if (!isMessage(appended)) return undefined
	const role = appended.role
	const content = appended.content
	const id = appended.id
	if (
		role !== 'user' ||
		content.trim().length === 0 ||
		id.trim().length === 0 ||
		appended.calls !== undefined ||
		appended.call !== undefined ||
		appended.thinking !== undefined ||
		appended.images !== undefined
	) {
		return undefined
	}
	if (original.some((message) => message.id === id)) return undefined
	const frozenAppended: Message = Object.freeze({ id, role: 'user', content })
	const typed = [...original, frozenAppended]
	if (window !== undefined && measure !== undefined) {
		const measured = attempt(() => measure(typed))
		if (!measured.success || !isFiniteNumber(measured.value) || measured.value < 0) return undefined
		if (measured.value > window) return undefined
	}
	return Object.freeze(typed)
}

/**
 * Validates that a stage model string is non-empty and free of `>` and `#` separator characters.
 *
 * @param model - Candidate stage `model` string
 * @param owner - Composite constructor naming the context (`'Funnel'` or `'FunnelJudge'`)
 * @param index - Zero-based stage index
 * @returns Validated stage model identifier
 * @throws {ContractError} Thrown when empty, non-string, or containing `>` or `#` (code `'placement'`)
 *
 * @example
 * ```ts
 * requireStageModel('small-4b', 'Funnel', 0) // 'small-4b'
 * ```
 */
export function requireStageModel(
	model: unknown,
	owner: 'Funnel' | 'FunnelJudge',
	index: number,
): string {
	if (!isString(model) || model.length === 0 || model.includes('>') || model.includes('#')) {
		throw new ContractError(
			`${owner}: stage ${index} model must be a non-empty string without '>' or '#'; received ${preview(model)}`,
			{
				code: 'placement',
				context: {
					path: ['stages', String(index), 'model'],
					limit: "non-empty string without '>' or '#'",
					received: preview(model),
				},
			},
		)
	}
	return model
}

/**
 * Reads a `JudgeInterface` model name safely once and enforces stage model naming constraints.
 *
 * @param judge - Stage judge implementation
 * @param index - Zero-based stage index
 * @returns Validated judge model string
 * @throws {ContractError} Thrown when missing, empty, non-string, or containing `>` or `#` (code `'placement'`)
 *
 * @example
 * ```ts
 * readJudgeModel(judge, 0) // judge.model
 * ```
 */
export function readJudgeModel(judge: JudgeInterface, index: number): string {
	const read = attempt(() => Reflect.get(judge, 'model'))
	return requireStageModel(read.success ? read.value : undefined, 'FunnelJudge', index)
}

/**
 * Measures one stage prompt or question safely, converting thrown or non-finite readings into a
 * non-fitting result alongside the caught error for fault reporting.
 *
 * @param measure - Stage measurement callback returning token count
 * @param window - Positive token ceiling configured on the stage
 * @returns Fit flag plus any thrown or non-finite measurement fault
 *
 * @example
 * ```ts
 * computeStageFit(() => 128, 4096) // { fits: true }
 * ```
 */
export function computeStageFit(
	measure: () => number,
	window: number,
): { readonly fits: boolean; readonly error?: unknown } {
	const measured = attempt(measure)
	if (!measured.success) return { fits: false, error: measured.error }
	if (!isFiniteNumber(measured.value) || measured.value < 0) {
		return {
			fits: false,
			error: new FunnelError(
				'FAULT',
				`stage measurement must return a finite nonnegative number; received ${preview(measured.value)}`,
			),
		}
	}
	return { fits: measured.value <= window }
}

/**
 * Computes a deterministic frozen copy of a `FunnelStageEvent` record with defined optional fields only.
 *
 * @param event - Populated `FunnelStageEvent` record
 * @returns Frozen stage event record
 *
 * @example
 * ```ts
 * buildFunnelStageEvent({ call: 'c1', index: 0, model: 'small-4b', action: 'answer', duration: 2 })
 * ```
 */
export function buildFunnelStageEvent(event: FunnelStageEvent): FunnelStageEvent {
	return Object.freeze({
		call: event.call,
		index: event.index,
		model: event.model,
		...(event.adapter === undefined ? {} : { adapter: event.adapter }),
		...(event.outcome === undefined ? {} : { outcome: event.outcome }),
		action: event.action,
		...(event.cause === undefined ? {} : { cause: event.cause }),
		...(event.usage === undefined ? {} : { usage: event.usage }),
		duration: event.duration,
	})
}

/**
 * Freezes a mutable object or array graph recursively in place so compiled rule definitions
 * remain deeply immutable.
 *
 * @param root - The root object or array to freeze
 * @returns The frozen root value typed identically to `root`
 *
 * @example
 * ```ts
 * freezeFunnelValue({ tag: 'frozen' })
 * ```
 */
export function freezeFunnelValue<T>(root: T): T {
	const stack: unknown[] = [root]
	while (stack.length > 0) {
		const value = stack.pop()
		if (typeof value !== 'object' || value === null || Object.isFrozen(value)) continue
		Object.freeze(value)
		if (isArray(value)) {
			for (const element of value) stack.push(element)
		} else {
			for (const child of Object.values(value)) stack.push(child)
		}
	}
	return root
}
