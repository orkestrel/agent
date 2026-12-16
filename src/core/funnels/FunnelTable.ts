import type {
	FunnelDecision,
	FunnelOutcome,
	FunnelSubject,
	FunnelTableInterface,
	FunnelTableOptions,
} from './types.js'
import type { LogicalDefinition } from '@orkestrel/reason'
import {
	arrayOf,
	cloneJSONValue,
	isBoolean,
	isDefined,
	isRecord,
	optionalOption,
	requiredOption,
	resolveOptions,
} from '@orkestrel/contract'
import { createLogicalReasoner, createReason, isLogicalDefinition } from '@orkestrel/reason'
import { FUNNEL_OUTCOMES, FUNNEL_TERMINAL_OUTCOMES } from './constants.js'
import { FunnelError } from './errors.js'
import {
	computeFunnelDigest,
	freezeFunnelValue,
	ruleToFunnelDecision,
	scanFunnelTable,
} from './helpers.js'
import { isFunnelOutcome } from './validators.js'

/**
 * Validates and enumerates compiled `before` and `after` `@orkestrel/reason` transition
 * definitions once at construction, answering every stage step through O(1) table lookup.
 *
 * @remarks
 * - **Refuses at construction.** Rejects malformed options or stray keys (`ContractError`),
 *   invalid definitions, unknown fields or operators, empty or missing `'accept'`/`'error'`
 *   outcomes, coverage gaps, overlaps, unread subjects, dead rules, or violations of termination
 *   obligations `T1`–`T5` (`FunnelError` coded `'TABLE'`).
 * - **Bounded enumeration.** Evaluates all 8 `(last, fits, spare)` states in `before` and all
 *   `3 * outcomes.length` reachable `(last, follows, outcome)` states (`last` implies `!follows`) in
 *   `after` once through a local reasoner destroyed before returning.
 * - **Zero reason calls during execution.** `evaluate` projects stage facts onto the precomputed
 *   frozen slots without invoking the `@orkestrel/reason` package.
 *
 * @example
 * ```ts
 * import { compileFunnel, FUNNEL_ROWS, FunnelTable } from '@orkestrel/agent'
 *
 * const table = new FunnelTable(compileFunnel(FUNNEL_ROWS))
 * table.evaluate({ phase: 'before', last: false, fits: false, spare: true })
 * // { action: 'skip', cause: 'long' }
 * ```
 */
export class FunnelTable implements FunnelTableInterface {
	readonly #digest: string
	readonly #outcomes: readonly FunnelOutcome[]
	readonly #terminal: readonly FunnelOutcome[]
	readonly #outcomeIndex: ReadonlyMap<FunnelOutcome, number>
	readonly #before: readonly FunnelDecision[]
	readonly #after: readonly FunnelDecision[]

	/**
	 * Constructs and proves a compiled funnel transition table.
	 *
	 * @param options - Compiled `before` and `after` logical definitions plus optional outcome constraints
	 */
	constructor(options: FunnelTableOptions) {
		const resolved = resolveOptions(
			options,
			{
				before: requiredOption(isDefined, { limit: 'a LogicalDefinition' }),
				after: requiredOption(isDefined, { limit: 'a LogicalDefinition' }),
				outcomes: optionalOption(arrayOf(isFunnelOutcome), { limit: 'an array of FunnelOutcome' }),
				terminal: optionalOption(arrayOf(isFunnelOutcome), { limit: 'an array of FunnelOutcome' }),
			},
			{ door: 'FunnelTable' },
		)
		if (!isLogicalDefinition(resolved.before)) {
			throw new FunnelError('TABLE', 'FunnelTable requires a LogicalDefinition for before')
		}
		if (!isLogicalDefinition(resolved.after)) {
			throw new FunnelError('TABLE', 'FunnelTable requires a LogicalDefinition for after')
		}

		const outcomes = Object.freeze(
			resolved.outcomes === undefined ? [...FUNNEL_OUTCOMES] : [...resolved.outcomes],
		) satisfies readonly FunnelOutcome[]
		const outcomeSet = new Set<FunnelOutcome>(outcomes)
		if (
			outcomeSet.size !== outcomes.length ||
			!outcomeSet.has('accept') ||
			!outcomeSet.has('error')
		) {
			throw new FunnelError(
				'TABLE',
				'FunnelTable outcomes must hold unique FunnelOutcome entries including accept and error',
				{ context: { outcomes } },
			)
		}

		const terminal = Object.freeze(
			resolved.terminal === undefined
				? FUNNEL_TERMINAL_OUTCOMES.filter((entry) => outcomeSet.has(entry))
				: [...resolved.terminal],
		)
		const terminalSet = new Set<FunnelOutcome>(terminal)
		if (terminalSet.size !== terminal.length || terminal.some((entry) => !outcomeSet.has(entry))) {
			throw new FunnelError(
				'TABLE',
				'FunnelTable terminal outcomes must be unique entries drawn from outcomes',
				{ context: { terminal, outcomes } },
			)
		}

		const beforeFindings = scanFunnelTable(resolved.before, 'before', outcomes)
		if (beforeFindings.length > 0) {
			throw new FunnelError(
				'TABLE',
				`funnel before definition is invalid: ${beforeFindings.join('; ')}`,
				{ context: { phase: 'before', findings: beforeFindings } },
			)
		}
		const afterFindings = scanFunnelTable(resolved.after, 'after', outcomes)
		if (afterFindings.length > 0) {
			throw new FunnelError(
				'TABLE',
				`funnel after definition is invalid: ${afterFindings.join('; ')}`,
				{ context: { phase: 'after', findings: afterFindings } },
			)
		}

		const clonedBefore = cloneJSONValue(resolved.before)
		const clonedAfter = cloneJSONValue(resolved.after)
		if (!isLogicalDefinition(clonedBefore) || !isLogicalDefinition(clonedAfter)) {
			throw new FunnelError('TABLE', 'FunnelTable could not clone definitions cleanly')
		}
		const before = freezeFunnelValue(clonedBefore)
		const after = freezeFunnelValue(clonedAfter)

		const beforeDecisionsByRule = new Map(
			before.rules.map((rule) => [rule.id, ruleToFunnelDecision(rule)] as const),
		)
		const afterDecisionsByRule = new Map(
			after.rules.map((rule) => [rule.id, ruleToFunnelDecision(rule)] as const),
		)

		const reason = createReason({ reasoners: [createLogicalReasoner()], bail: false })
		try {
			const beforeValidation = reason.validate(before)
			if (!beforeValidation.valid) {
				throw new FunnelError(
					'TABLE',
					`funnel before definition failed validation: ${beforeValidation.errors.join('; ')}`,
					{ context: { phase: 'before', errors: beforeValidation.errors } },
				)
			}
			const afterValidation = reason.validate(after)
			if (!afterValidation.valid) {
				throw new FunnelError(
					'TABLE',
					`funnel after definition failed validation: ${afterValidation.errors.join('; ')}`,
					{ context: { phase: 'after', errors: afterValidation.errors } },
				)
			}

			const matchedBefore = new Set<string>()
			const beforeSlots = Object.freeze(
				[0, 1, 2, 3, 4, 5, 6, 7].map((slot) => {
					const last = (slot & 4) !== 0
					const fits = (slot & 2) !== 0
					const spare = (slot & 1) !== 0
					const subject = { last, fits, spare }
					const decision = this.#evaluateDefinition(
						reason,
						before,
						beforeDecisionsByRule,
						matchedBefore,
						subject,
						'before',
					)
					if (last && decision.action === 'skip') {
						throw new FunnelError(
							'TABLE',
							'funnel before table violates termination obligation T1 by skipping on last stage',
							{ context: { phase: 'before', subject, decision } },
						)
					}
					return decision
				}),
			)
			for (const rule of before.rules) {
				if (!matchedBefore.has(rule.id)) {
					throw new FunnelError(
						'TABLE',
						`funnel before rule "${rule.id}" can never match any enumerated subject`,
						{ context: { phase: 'before', rule: rule.id } },
					)
				}
			}

			const positions: ReadonlyArray<readonly [last: boolean, follows: boolean]> = [
				[false, false],
				[false, true],
				[true, false],
			]
			const matchedAfter = new Set<string>()
			const afterSlots = Object.freeze(
				positions.flatMap(([last, follows]) =>
					outcomes.map((outcome) => {
						const subject = { last, follows, outcome }
						const decision = this.#evaluateDefinition(
							reason,
							after,
							afterDecisionsByRule,
							matchedAfter,
							subject,
							'after',
						)
						if (last && (decision.action === 'defer' || decision.action === 'refine')) {
							throw new FunnelError(
								'TABLE',
								`funnel after table violates termination obligation T1 with "${decision.action}" on last stage`,
								{ context: { phase: 'after', subject, decision } },
							)
						}
						if (
							terminalSet.has(outcome) &&
							decision.action !== 'answer' &&
							decision.action !== 'abstain' &&
							decision.action !== 'fail'
						) {
							throw new FunnelError(
								'TABLE',
								`funnel after table violates termination obligation T2 on terminal outcome "${outcome}" with "${decision.action}"`,
								{ context: { phase: 'after', subject, decision } },
							)
						}
						if (decision.action === 'refine' && (!follows || outcome !== 'refuse')) {
							throw new FunnelError(
								'TABLE',
								'funnel after table violates obligation T4: refine requires follows=true and outcome="refuse"',
								{ context: { phase: 'after', subject, decision } },
							)
						}
						return decision
					}),
				),
			)
			for (const rule of after.rules) {
				if (!matchedAfter.has(rule.id)) {
					throw new FunnelError(
						'TABLE',
						`funnel after rule "${rule.id}" can never match any enumerated subject`,
						{ context: { phase: 'after', rule: rule.id } },
					)
				}
			}

			this.#before = beforeSlots
			this.#after = afterSlots
		} finally {
			reason.destroy()
		}

		this.#outcomes = outcomes
		this.#terminal = terminal
		this.#outcomeIndex = new Map(outcomes.map((outcome, index) => [outcome, index]))
		this.#digest = computeFunnelDigest({
			before,
			after,
			outcomes: [...outcomes],
			terminal: [...terminal],
		})
	}

	/** Holds the deterministic 16-digit hexadecimal digest of both definitions and domains. */
	get digest(): string {
		return this.#digest
	}

	/** Lists the declared `after`-phase outcomes proven at construction. */
	get outcomes(): readonly FunnelOutcome[] {
		return this.#outcomes
	}

	/** Lists the outcomes restricted to terminal conclusions (`answer`, `abstain`, or `fail`). */
	get terminal(): readonly FunnelOutcome[] {
		return this.#terminal
	}

	/**
	 * Looks up the frozen `FunnelDecision` precomputed at construction without invoking `@orkestrel/reason`.
	 *
	 * @param subject - Pre-execution (`before`) or post-execution (`after`) stage facts
	 * @returns Frozen `FunnelDecision` naming the resolved `action` and optional `cause`
	 * @throws {FunnelError} Thrown when `subject` is malformed, sets `follows` on `last`, or uses an undeclared outcome (code `'TABLE'`)
	 */
	evaluate(subject: FunnelSubject): FunnelDecision {
		if (!isRecord(subject)) {
			throw new FunnelError('TABLE', 'funnel table evaluation requires a FunnelSubject record')
		}
		if (subject.phase === 'before') {
			if (!isBoolean(subject.last) || !isBoolean(subject.fits) || !isBoolean(subject.spare)) {
				throw new FunnelError(
					'TABLE',
					'before funnel subject requires boolean last, fits, and spare',
				)
			}
			const slot = (subject.last ? 4 : 0) | (subject.fits ? 2 : 0) | (subject.spare ? 1 : 0)
			const decision = this.#before[slot]
			if (decision === undefined) {
				throw new FunnelError('TABLE', 'funnel before slot is unpopulated', {
					context: { slot, subject },
				})
			}
			return decision
		}
		if (subject.phase === 'after') {
			if (!isBoolean(subject.last) || !isBoolean(subject.follows)) {
				throw new FunnelError('TABLE', 'after funnel subject requires boolean last and follows')
			}
			if (subject.last && subject.follows) {
				throw new FunnelError('TABLE', 'after funnel subject forbids follows=true when last=true', {
					context: { subject },
				})
			}
			const outcomeOffset = isFunnelOutcome(subject.outcome)
				? this.#outcomeIndex.get(subject.outcome)
				: undefined
			if (outcomeOffset === undefined) {
				throw new FunnelError(
					'TABLE',
					'after funnel subject outcome is outside declared outcomes',
					{
						context: { outcome: subject.outcome, outcomes: this.#outcomes },
					},
				)
			}
			const position = subject.last ? 2 : subject.follows ? 1 : 0
			const decision = this.#after[position * this.#outcomes.length + outcomeOffset]
			if (decision === undefined) {
				throw new FunnelError('TABLE', 'funnel after slot is unpopulated', {
					context: { position, outcomeOffset, subject },
				})
			}
			return decision
		}
		throw new FunnelError('TABLE', 'funnel subject requires phase "before" or "after"')
	}

	#evaluateDefinition(
		reason: ReturnType<typeof createReason>,
		definition: LogicalDefinition,
		decisionsByRule: ReadonlyMap<string, FunnelDecision>,
		matched: Set<string>,
		subject: Readonly<Record<string, boolean | string>>,
		phase: 'before' | 'after',
	): FunnelDecision {
		const result = reason.reason(subject, definition)
		if (
			result.reasoning !== 'logical' ||
			!result.success ||
			result.faults.length > 0 ||
			result.refusals.length > 0
		) {
			throw new FunnelError('TABLE', `funnel ${phase} subject could not be evaluated cleanly`, {
				context: { phase, subject, faults: result.faults },
			})
		}
		const unread = result.rules.find((entry) => entry.state === 'unread')
		if (unread !== undefined) {
			throw new FunnelError('TABLE', `funnel ${phase} rule "${unread.id}" left subject unread`, {
				context: { phase, rule: unread.id, subject },
			})
		}
		const met = result.rules.filter((entry) => entry.state === 'met')
		if (met.length === 0) {
			throw new FunnelError(
				'TABLE',
				`funnel ${phase} table leaves subject without a matching rule`,
				{
					context: { phase, subject },
				},
			)
		}
		if (met.length > 1) {
			const ids = met.map((entry) => entry.id)
			throw new FunnelError('TABLE', `funnel ${phase} table overlaps rules ${ids.join(', ')}`, {
				context: { phase, subject, rules: ids },
			})
		}
		const winner = met[0]
		if (winner === undefined) {
			throw new FunnelError(
				'TABLE',
				`funnel ${phase} table leaves subject without a matching rule`,
				{
					context: { phase, subject },
				},
			)
		}
		matched.add(winner.id)
		const decision = decisionsByRule.get(winner.id)
		if (decision === undefined) {
			throw new FunnelError('TABLE', `funnel ${phase} rule "${winner.id}" holds no decision`, {
				context: { phase, rule: winner.id },
			})
		}
		return decision
	}
}
