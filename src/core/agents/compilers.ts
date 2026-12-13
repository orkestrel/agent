import type { AuthorityDecision, AuthorityRow } from './types.js'
import type { Expression, LogicalDefinition, Rule } from '@orkestrel/reason'
import { describeFaults, isArray } from '@orkestrel/contract'
import { authorityRowContract } from './contracts.js'
import { AgentError } from './errors.js'
import { isAuthorityDecision } from './validators.js'

/**
 * Compiles ordered {@link AuthorityRow} entries and a fallback decision into an exclusive
 * `LogicalDefinition` value whose first matching row decides each call.
 *
 * @remarks
 * Refuses malformed rows through the `authorityRowContract` validator, duplicate row `id` values,
 * sparse arrays, and a missing or invalid `fallback` decision (requiring a non-empty `zone` string)
 * with an `AgentError` coded `'AUTHORITY'`. Earlier pure-`name` rules fold into `not` or `none`
 * atoms on later rows, and disjoint `name` rules omit unreachable negations while preserving exact
 * first-match-wins semantics. The returned definition and all nested rules and expressions are
 * deeply frozen.
 *
 * @param rows - Ordered authority rows evaluated first-match-wins
 * @param fallback - Required fallback decision returned when no row matches
 * @returns Deeply frozen exclusive `LogicalDefinition` value for the `createAuthorityTable` factory
 * @throws {AgentError} Thrown when the `rows` array, a row entry, a row `id` value, or the
 * `fallback` decision is invalid (code `'AUTHORITY'`)
 *
 * @example
 * ```ts
 * import { compileAuthority } from '@orkestrel/agent'
 *
 * const definition = compileAuthority(
 * 	[{ id: 'reads', name: 'read', zone: 'files', verdict: 'allow' }],
 * 	{ zone: 'default', verdict: 'deny' },
 * )
 * definition.rules.length // 2
 * ```
 */
export function compileAuthority(
	rows: readonly AuthorityRow[],
	fallback: AuthorityDecision,
): LogicalDefinition {
	if (!isArray(rows)) {
		throw new AgentError(
			'AUTHORITY',
			'compileAuthority requires a dense array of AuthorityRow entries',
		)
	}
	if (!isAuthorityDecision(fallback) || fallback.zone.length === 0) {
		throw new AgentError(
			'AUTHORITY',
			"compileAuthority requires a fallback decision with a non-empty string zone and verdict ('allow' | 'ask' | 'deny')",
		)
	}
	const validatedRows: AuthorityRow[] = []
	const seenIds = new Set<string>()
	for (let index = 0; index < rows.length; index += 1) {
		if (!(index in rows)) {
			throw new AgentError('AUTHORITY', `authority row ${index} is missing (sparse array)`, {
				context: { row: index },
			})
		}
		const candidate = rows[index]
		if (!authorityRowContract.is(candidate)) {
			throw new AgentError(
				'AUTHORITY',
				`authority row ${index} is malformed: ${describeFaults(authorityRowContract.audit(candidate), authorityRowContract.schema)}`,
				{ context: { row: index } },
			)
		}
		if (seenIds.has(candidate.id)) {
			throw new AgentError('AUTHORITY', `duplicate authority row id "${candidate.id}"`, {
				context: { rule: candidate.id },
			})
		}
		seenIds.add(candidate.id)
		validatedRows.push(candidate)
	}

	const fallbackId =
		Iterator.from(new Array(seenIds.size + 1).keys())
			.map((offset) => (offset === 0 ? 'fallback' : `fallback-${offset}`))
			.find((candidate) => !seenIds.has(candidate)) ?? 'fallback'

	const entries: ReadonlyArray<
		Readonly<{
			id: string
			name?: string | readonly string[]
			pure?: boolean
			untrusted?: boolean
			consequential?: boolean
			zone: string
			verdict: AuthorityDecision['verdict']
			reason?: string
		}>
	> = [
		...validatedRows,
		{
			id: fallbackId,
			zone: fallback.zone,
			verdict: fallback.verdict,
			...(fallback.reason === undefined ? {} : { reason: fallback.reason }),
		},
	]

	const earlierPureNames: string[] = []
	const earlierPureNameSet = new Set<string>()
	const earlierOther: Array<
		Readonly<{ names: ReadonlySet<string> | undefined; expression: Expression }>
	> = []
	const compiledRules: Rule[] = []

	for (const entry of entries) {
		const normalizedNames =
			entry.name === undefined
				? undefined
				: typeof entry.name === 'string'
					? [entry.name]
					: Array.from(new Set(entry.name))
		const rowNameSet = normalizedNames === undefined ? undefined : new Set(normalizedNames)

		const positiveAtoms: Expression[] = []
		if (normalizedNames !== undefined) {
			positiveAtoms.push(
				normalizedNames.length === 1
					? {
							form: 'atom',
							check: { field: 'name', operator: 'equals', value: normalizedNames[0] },
						}
					: { form: 'atom', check: { field: 'name', operator: 'any', value: normalizedNames } },
			)
		}
		if (entry.pure !== undefined) {
			positiveAtoms.push({
				form: 'atom',
				check: { field: 'pure', operator: 'equals', value: entry.pure },
			})
		}
		if (entry.untrusted !== undefined) {
			positiveAtoms.push({
				form: 'atom',
				check: { field: 'untrusted', operator: 'equals', value: entry.untrusted },
			})
		}
		if (entry.consequential !== undefined) {
			positiveAtoms.push({
				form: 'atom',
				check: { field: 'consequential', operator: 'equals', value: entry.consequential },
			})
		}

		const premises: Expression[] = [...positiveAtoms]
		if (normalizedNames !== undefined) {
			const blocked = normalizedNames.filter((name) => earlierPureNameSet.has(name))
			if (blocked.length === 1) {
				premises.push({
					form: 'atom',
					check: { field: 'name', operator: 'not', value: blocked[0] },
				})
			} else if (blocked.length > 1) {
				premises.push({ form: 'atom', check: { field: 'name', operator: 'none', value: blocked } })
			}
			for (const prior of earlierOther) {
				if (
					prior.names === undefined ||
					normalizedNames.some((candidate) => prior.names?.has(candidate) === true)
				) {
					premises.push({ form: 'compound', operator: 'not', operands: [prior.expression] })
				}
			}
		} else {
			if (earlierPureNames.length === 1) {
				premises.push({
					form: 'atom',
					check: { field: 'name', operator: 'not', value: earlierPureNames[0] },
				})
			} else if (earlierPureNames.length > 1) {
				premises.push({
					form: 'atom',
					check: { field: 'name', operator: 'none', value: [...earlierPureNames] },
				})
			}
			for (const prior of earlierOther) {
				premises.push({ form: 'compound', operator: 'not', operands: [prior.expression] })
			}
		}

		if (premises.length === 0) {
			premises.push({ form: 'atom', check: { field: 'name', operator: 'not', value: null } })
		}

		const conclusionOperands: Expression[] = [
			{ form: 'atom', check: { field: 'zone', operator: 'equals', value: entry.zone } },
			{ form: 'atom', check: { field: 'verdict', operator: 'equals', value: entry.verdict } },
		]
		if (entry.reason !== undefined) {
			conclusionOperands.push({
				form: 'atom',
				check: { field: 'reason', operator: 'equals', value: entry.reason },
			})
		}

		compiledRules.push({
			id: entry.id,
			name: entry.id,
			premises,
			conclusion: { form: 'compound', operator: 'and', operands: conclusionOperands },
		})

		if (
			normalizedNames !== undefined &&
			entry.pure === undefined &&
			entry.untrusted === undefined &&
			entry.consequential === undefined
		) {
			for (const name of normalizedNames) {
				if (!earlierPureNameSet.has(name)) {
					earlierPureNameSet.add(name)
					earlierPureNames.push(name)
				}
			}
		} else {
			const positiveExpression: Expression =
				positiveAtoms.length === 0
					? { form: 'atom', check: { field: 'name', operator: 'not', value: null } }
					: positiveAtoms.length === 1 && positiveAtoms[0] !== undefined
						? positiveAtoms[0]
						: { form: 'compound', operator: 'and', operands: positiveAtoms }
			earlierOther.push({ names: rowNameSet, expression: positiveExpression })
		}
	}

	const definition: LogicalDefinition = {
		reasoning: 'logical',
		id: 'authority',
		name: 'Authority',
		rules: compiledRules,
		strategy: 'forward',
	}

	const stack: unknown[] = [definition]
	while (stack.length > 0) {
		const value = stack.pop()
		if (typeof value !== 'object' || value === null || Object.isFrozen(value)) continue
		Object.freeze(value)
		if (Array.isArray(value)) {
			for (const element of value) stack.push(element)
		} else {
			for (const child of Object.values(value)) stack.push(child)
		}
	}

	return definition
}
