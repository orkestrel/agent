import type {
	FunnelAfterRow,
	FunnelBeforeRow,
	FunnelDefinitionSet,
	FunnelOutcome,
	FunnelRowSet,
} from './types.js'
import type { Expression, Rule } from '@orkestrel/reason'
import { describeFaults, isArray, isRecord } from '@orkestrel/contract'
import { funnelAfterRowContract, funnelBeforeRowContract } from './contracts.js'
import { FunnelError } from './errors.js'
import { freezeFunnelValue } from './helpers.js'

/**
 * Compiles ordered `before` and `after` funnel row lists into exclusive, deeply frozen
 * `@orkestrel/reason` `LogicalDefinition` values evaluated first-match-wins.
 *
 * @remarks
 * Validates dense arrays, distinct row `id` strings within each phase, and valid row contracts
 * before emitting mutually exclusive rules with explicit `not` premises over earlier matches. No
 * fallback row is inserted; `FunnelTable` verifies completeness, non-overlap, dead rows, and
 * termination obligations over the enumerated domain.
 *
 * @param rows - Ordered `before` and `after` rule rows evaluated first-match-wins
 * @returns Deeply frozen `FunnelDefinitionSet` holding `before` and `after` logical definitions
 * @throws {FunnelError} Thrown when `rows`, a row array, a row entry, or a row `id` is invalid (code `'TABLE'`)
 *
 * @example
 * ```ts
 * import { compileFunnel, FUNNEL_ROWS } from '@orkestrel/agent'
 *
 * const compiled = compileFunnel(FUNNEL_ROWS)
 * compiled.before.rules.length // 5
 * ```
 */
export function compileFunnel(rows: FunnelRowSet): FunnelDefinitionSet {
	if (!isRecord(rows)) {
		throw new FunnelError('TABLE', 'compileFunnel requires a FunnelRowSet record')
	}
	if (!isArray(rows.before) || rows.before.length === 0) {
		throw new FunnelError('TABLE', 'compileFunnel requires a non-empty dense before row list')
	}
	if (!isArray(rows.after) || rows.after.length === 0) {
		throw new FunnelError('TABLE', 'compileFunnel requires a non-empty dense after row list')
	}

	const beforeRows: FunnelBeforeRow[] = []
	const beforeIds = new Set<string>()
	for (let index = 0; index < rows.before.length; index += 1) {
		if (!(index in rows.before)) {
			throw new FunnelError('TABLE', `funnel before row ${index} is missing (sparse array)`, {
				context: { phase: 'before', row: index },
			})
		}
		const candidate = rows.before[index]
		if (!funnelBeforeRowContract.is(candidate)) {
			throw new FunnelError(
				'TABLE',
				`funnel before row ${index} is malformed: ${describeFaults(funnelBeforeRowContract.audit(candidate), funnelBeforeRowContract.schema)}`,
				{ context: { phase: 'before', row: index } },
			)
		}
		if (beforeIds.has(candidate.id)) {
			throw new FunnelError('TABLE', `duplicate funnel before row id "${candidate.id}"`, {
				context: { phase: 'before', rule: candidate.id },
			})
		}
		beforeIds.add(candidate.id)
		beforeRows.push(candidate)
	}

	const afterRows: FunnelAfterRow[] = []
	const afterIds = new Set<string>()
	for (let index = 0; index < rows.after.length; index += 1) {
		if (!(index in rows.after)) {
			throw new FunnelError('TABLE', `funnel after row ${index} is missing (sparse array)`, {
				context: { phase: 'after', row: index },
			})
		}
		const candidate = rows.after[index]
		if (!funnelAfterRowContract.is(candidate)) {
			throw new FunnelError(
				'TABLE',
				`funnel after row ${index} is malformed: ${describeFaults(funnelAfterRowContract.audit(candidate), funnelAfterRowContract.schema)}`,
				{ context: { phase: 'after', row: index } },
			)
		}
		if (afterIds.has(candidate.id)) {
			throw new FunnelError('TABLE', `duplicate funnel after row id "${candidate.id}"`, {
				context: { phase: 'after', rule: candidate.id },
			})
		}
		afterIds.add(candidate.id)
		afterRows.push(candidate)
	}

	const priorBefore: Expression[] = []
	const beforeRules: Rule[] = []
	for (const row of beforeRows) {
		const positives: Expression[] = []
		if (row.last !== undefined) {
			positives.push({
				form: 'atom',
				check: { field: 'last', operator: 'equals', value: row.last },
			})
		}
		if (row.fits !== undefined) {
			positives.push({
				form: 'atom',
				check: { field: 'fits', operator: 'equals', value: row.fits },
			})
		}
		if (row.spare !== undefined) {
			positives.push({
				form: 'atom',
				check: { field: 'spare', operator: 'equals', value: row.spare },
			})
		}
		const rowMatch: Expression =
			positives.length === 0
				? { form: 'atom', check: { field: 'last', operator: 'any', value: [true, false] } }
				: positives.length === 1 && positives[0] !== undefined
					? positives[0]
					: { form: 'compound', operator: 'and', operands: positives }
		const premises: Expression[] = [
			...positives,
			...priorBefore.map((expression): Expression => ({
				form: 'compound',
				operator: 'not',
				operands: [expression],
			})),
		]
		if (premises.length === 0) premises.push(rowMatch)
		const conclusionOperands: Expression[] = [
			{ form: 'atom', check: { field: 'action', operator: 'equals', value: row.action } },
		]
		if (row.cause !== undefined) {
			conclusionOperands.push({
				form: 'atom',
				check: { field: 'cause', operator: 'equals', value: row.cause },
			})
		}
		beforeRules.push({
			id: row.id,
			name: row.id,
			premises,
			conclusion:
				conclusionOperands.length === 1 && conclusionOperands[0] !== undefined
					? conclusionOperands[0]
					: { form: 'compound', operator: 'and', operands: conclusionOperands },
		})
		priorBefore.push(rowMatch)
	}

	const priorAfter: Expression[] = []
	const afterRules: Rule[] = []
	for (const row of afterRows) {
		const positives: Expression[] = []
		if (row.last !== undefined) {
			positives.push({
				form: 'atom',
				check: { field: 'last', operator: 'equals', value: row.last },
			})
		}
		if (row.follows !== undefined) {
			positives.push({
				form: 'atom',
				check: { field: 'follows', operator: 'equals', value: row.follows },
			})
		}
		if (row.outcome !== undefined) {
			const outcomes: readonly FunnelOutcome[] = isArray(row.outcome)
				? Array.from(new Set(row.outcome))
				: [row.outcome]
			positives.push(
				outcomes.length === 1
					? { form: 'atom', check: { field: 'outcome', operator: 'equals', value: outcomes[0] } }
					: { form: 'atom', check: { field: 'outcome', operator: 'any', value: outcomes } },
			)
		}
		const rowMatch: Expression =
			positives.length === 0
				? { form: 'atom', check: { field: 'last', operator: 'any', value: [true, false] } }
				: positives.length === 1 && positives[0] !== undefined
					? positives[0]
					: { form: 'compound', operator: 'and', operands: positives }
		const premises: Expression[] = [
			...positives,
			...priorAfter.map((expression): Expression => ({
				form: 'compound',
				operator: 'not',
				operands: [expression],
			})),
		]
		if (premises.length === 0) premises.push(rowMatch)
		const conclusionOperands: Expression[] = [
			{ form: 'atom', check: { field: 'action', operator: 'equals', value: row.action } },
		]
		if (row.cause !== undefined) {
			conclusionOperands.push({
				form: 'atom',
				check: { field: 'cause', operator: 'equals', value: row.cause },
			})
		}
		afterRules.push({
			id: row.id,
			name: row.id,
			premises,
			conclusion:
				conclusionOperands.length === 1 && conclusionOperands[0] !== undefined
					? conclusionOperands[0]
					: { form: 'compound', operator: 'and', operands: conclusionOperands },
		})
		priorAfter.push(rowMatch)
	}

	const compiled: FunnelDefinitionSet = {
		before: {
			reasoning: 'logical',
			id: 'funnel-before',
			name: 'FunnelBefore',
			rules: beforeRules,
			strategy: 'forward',
		},
		after: {
			reasoning: 'logical',
			id: 'funnel-after',
			name: 'FunnelAfter',
			rules: afterRules,
			strategy: 'forward',
		},
	}

	return freezeFunnelValue(compiled)
}
