import type {
	AuthorityContext,
	AuthorityDecision,
	AuthorityHandler,
	AuthorityInterface,
	AuthorityOutcome,
	AuthorityTableOptions,
} from '../types.js'
import type { LogicalDefinition, Rule } from '@orkestrel/reason'
import {
	cloneJSONValue,
	isArray,
	isDefined,
	isFunction,
	isObject,
	isString,
	optionalOption,
	requiredOption,
	resolveOptions,
} from '@orkestrel/contract'
import { createLogicalReasoner, createReason, isLogicalDefinition } from '@orkestrel/reason'
import { AgentError } from '../errors.js'
import { ruleToAuthorityDecision, scanAuthorityTable } from '../helpers.js'

/**
 * Decides tool calls from an exclusive `LogicalDefinition` value validated and enumerated one time
 * at construction through the `@orkestrel/reason` package, answering each `evaluate` call by indexed
 * table lookup.
 *
 * @remarks
 * - **Refuses at construction.** Throws a `ContractError` instance on malformed options or stray
 *   keys, and throws an `AgentError` instance coded `'AUTHORITY'` when the definition fails
 *   validation in the `@orkestrel/reason` package, reads a field outside `AuthoritySubject` members
 *   or uses an unsupported operator, concludes an invalid decision, leaves any enumerated subject
 *   uncovered (gap) or covered by multiple rules (overlap), leaves a subject unread, or contains a
 *   rule no enumerated subject meets (dead row).
 * - **Enumerated domain.** Extracts every tool `name` string mentioned in rule premises plus a
 *   synthetic witness for all other names, crosses that name set with the annotation flags read by
 *   the definition, evaluates each subject once through a shared logical reasoner,
 *   and stores frozen decisions by name and flag mask.
 * - **Zero reason calls on hot dispatch.** The `evaluate` method projects the call name and active
 *   tool annotations and returns the stored frozen decision without calling the `@orkestrel/reason`
 *   package. When the table reads at least one annotation flag and the `context.tool` member is
 *   absent, the `evaluate` method throws so the caller treats the facts as unread and denies.
 *
 * @example
 * ```ts
 * import { AuthorityTable, compileAuthority } from '@orkestrel/agent'
 *
 * const definition = compileAuthority(
 * 	[{ id: 'reads', name: 'read', zone: 'files', verdict: 'allow' }],
 * 	{ zone: 'default', verdict: 'deny' },
 * )
 * const authority = new AuthorityTable({ definition })
 * authority.evaluate({ call: { id: '1', name: 'read', arguments: {} }, tool: { name: 'read' } })
 * // { zone: 'files', verdict: 'allow' }
 * ```
 */
export class AuthorityTable implements AuthorityInterface {
	static #reason: ReturnType<typeof createReason> | undefined
	readonly #handler: AuthorityHandler | undefined
	readonly #flagMask: number
	readonly #byName: ReadonlyMap<string, ReadonlyArray<AuthorityDecision | undefined>>
	readonly #witness: ReadonlyArray<AuthorityDecision | undefined>

	constructor(options: AuthorityTableOptions) {
		const resolved = resolveOptions(
			options,
			{
				definition: requiredOption(isDefined, { limit: 'a LogicalDefinition' }),
				ask: optionalOption((value: unknown): value is AuthorityHandler => isFunction(value), {
					limit: 'a function',
				}),
			},
			{ door: 'AuthorityTable' },
		)
		if (!isLogicalDefinition(resolved.definition)) {
			throw new AgentError('AUTHORITY', 'AuthorityTable requires a LogicalDefinition')
		}
		const findings = scanAuthorityTable(resolved.definition)
		if (findings.length > 0) {
			throw new AgentError(
				'AUTHORITY',
				`authority table definition is invalid: ${findings.join('; ')}`,
				{ context: { findings } },
			)
		}
		const definition = cloneJSONValue(resolved.definition)
		if (!isLogicalDefinition(definition)) {
			throw new AgentError('AUTHORITY', 'AuthorityTable could not clone LogicalDefinition cleanly')
		}
		this.#freeze(definition)

		const decisionsByRule = new Map(
			definition.rules.map((rule) => [rule.id, ruleToAuthorityDecision(rule)] as const),
		)
		const { names, flagMask } = this.#inspect(definition.rules)
		this.#flagMask = flagMask

		const reason = (AuthorityTable.#reason ??= createReason({
			reasoners: [createLogicalReasoner({ trace: false })],
			bail: false,
			validate: false,
		}))
		const validation = reason.validate(definition)
		if (!validation.valid) {
			throw new AgentError(
				'AUTHORITY',
				`authority table definition is invalid: ${validation.errors.join('; ')}`,
				{ context: { errors: validation.errors } },
			)
		}

		const nameSet = new Set(names)
		const witnessName =
			Iterator.from(new Array(nameSet.size + 1).keys())
				.map((offset) => (offset === 0 ? 'unlisted' : `unlisted-${offset}`))
				.find((candidate) => !nameSet.has(candidate)) ?? 'unlisted'

		const activeSlots = [0, 1, 2, 3, 4, 5, 6, 7].filter((slot) => (slot & ~flagMask) === 0)
		const witnessRow = this.#evaluateRow(
			reason,
			definition,
			decisionsByRule,
			activeSlots,
			witnessName,
		)
		this.#witness = witnessRow.decisions
		const namedRows = names.map(
			(toolName) =>
				[
					toolName,
					this.#evaluateRow(reason, definition, decisionsByRule, activeSlots, toolName),
				] as const,
		)
		const reached = new Set<string>([
			...witnessRow.matched,
			...namedRows.flatMap(([, entry]) => entry.matched),
		])
		for (const rule of definition.rules) {
			if (!reached.has(rule.id)) {
				throw new AgentError(
					'AUTHORITY',
					`authority table rule "${rule.id}" can never match any enumerated subject`,
					{ context: { rule: rule.id } },
				)
			}
		}
		this.#byName = new Map(namedRows.map(([toolName, entry]) => [toolName, entry.decisions]))
		this.#handler = resolved.ask
	}

	/**
	 * Looks up the frozen `AuthorityDecision` record precomputed at construction for one call without calling the `@orkestrel/reason` package.
	 *
	 * @param context - The tool call and advertised tool definition to evaluate
	 * @returns Frozen authority decision for the call's name and active annotation flags
	 * @throws {AgentError} Thrown when the call name is blank or padded, or an inspected tool flag is unread (with the `'AUTHORITY'` code)
	 */
	evaluate(context: AuthorityContext): AuthorityDecision {
		const call = isObject(context) ? context.call : undefined
		if (!isObject(call)) {
			throw new AgentError('AUTHORITY', 'authority evaluation requires a call record')
		}
		const name = call.name
		if (!isString(name) || name.length === 0 || name.trim() !== name) {
			throw new AgentError(
				'AUTHORITY',
				'authority call name must be a non-empty string with no leading or trailing white space',
				{ context: { name } },
			)
		}
		const table = this.#byName.get(name) ?? this.#witness
		const tool = this.#flagMask !== 0 ? context.tool : undefined
		if (this.#flagMask !== 0 && !isObject(tool)) {
			throw new AgentError(
				'AUTHORITY',
				`authority facts for call "${name}" are unread because context.tool is absent`,
				{ context: { tool: name } },
			)
		}
		const rawAnnotations = isObject(tool) ? tool.annotations : undefined
		const annotations = isObject(rawAnnotations) ? rawAnnotations : undefined
		const slot =
			this.#flagMask === 0
				? 0
				: ((this.#flagMask & 1) !== 0 && annotations?.pure === true ? 1 : 0) |
					((this.#flagMask & 2) !== 0 && annotations?.untrusted === true ? 2 : 0) |
					((this.#flagMask & 4) !== 0 && annotations?.consequential === true ? 4 : 0)
		const decision = table[slot]
		if (decision === undefined) {
			throw new AgentError('AUTHORITY', `authority table has no decision for call "${name}"`, {
				context: { tool: name },
			})
		}
		return decision
	}

	/**
	 * Resolves a `true` outcome or an `{ approved: true }` outcome to approve one asked call through the bound handler; absent, rejects with an `AgentError` instance carrying the `'APPROVER'` code.
	 *
	 * @param context - The tool call and advertised tool definition awaiting approval
	 * @param decision - The `ask` decision returned by the `evaluate` method
	 * @param signal - Abort signal bounded by the run lifecycle
	 * @returns Approval outcome resolved by the host handler
	 * @throws {AgentError} Thrown when no `ask` handler was provided at construction (with the `'APPROVER'` code)
	 */
	async ask(
		context: AuthorityContext,
		decision: AuthorityDecision,
		signal: AbortSignal,
	): Promise<AuthorityOutcome> {
		if (this.#handler === undefined) {
			throw new AgentError('APPROVER', 'an asked call needs an approver and none is set', {
				context: { tool: context.call.name },
			})
		}
		return this.#handler(context, decision, signal)
	}

	#evaluateRow(
		reason: ReturnType<typeof createReason>,
		definition: LogicalDefinition,
		decisionsByRule: ReadonlyMap<string, AuthorityDecision>,
		activeSlots: readonly number[],
		subjectName: string,
	): Readonly<{
		decisions: ReadonlyArray<AuthorityDecision | undefined>
		matched: readonly string[]
	}> {
		const activeSet = new Set(activeSlots)
		const matched: string[] = []
		const decisions = Object.freeze(
			[0, 1, 2, 3, 4, 5, 6, 7].map((slot): AuthorityDecision | undefined => {
				if (!activeSet.has(slot)) return undefined
				const subject = {
					name: subjectName,
					pure: (slot & 1) !== 0,
					untrusted: (slot & 2) !== 0,
					consequential: (slot & 4) !== 0,
				}
				const result = reason.reason(subject, definition)
				if (
					result.reasoning !== 'logical' ||
					!result.success ||
					result.faults.length > 0 ||
					result.refusals.length > 0
				) {
					throw new AgentError(
						'AUTHORITY',
						`authority table subject "${subjectName}" could not be read`,
						{
							context: {
								subject,
								faults: result.faults,
								...(result.reasoning === 'logical' ? { refusals: result.refusals } : {}),
							},
						},
					)
				}
				const unread = result.rules.find((entry) => entry.state === 'unread')
				if (unread !== undefined) {
					throw new AgentError(
						'AUTHORITY',
						`authority table rule "${unread.id}" left subject "${subjectName}" unread`,
						{ context: { rule: unread.id, subject } },
					)
				}
				const met = result.rules.filter((entry) => entry.state === 'met')
				if (met.length === 0) {
					throw new AgentError(
						'AUTHORITY',
						`authority table leaves subject "${subjectName}" with no matching rule`,
						{ context: { subject } },
					)
				}
				if (met.length > 1) {
					const ids = met.map((entry) => entry.id)
					throw new AgentError(
						'AUTHORITY',
						`authority table overlaps rules ${ids.join(', ')} on subject "${subjectName}"`,
						{ context: { subject, rules: ids } },
					)
				}
				const winner = met[0]
				if (winner === undefined) {
					throw new AgentError(
						'AUTHORITY',
						`authority table leaves subject "${subjectName}" with no matching rule`,
						{ context: { subject } },
					)
				}
				matched.push(winner.id)
				const decision = decisionsByRule.get(winner.id)
				if (decision === undefined) {
					throw new AgentError(
						'AUTHORITY',
						`authority table rule "${winner.id}" holds no decision`,
						{ context: { rule: winner.id } },
					)
				}
				return decision
			}),
		)
		return { decisions, matched }
	}

	#freeze(root: unknown): void {
		const stack: unknown[] = [root]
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
	}

	#inspect(rules: readonly Rule[]): Readonly<{ names: readonly string[]; flagMask: number }> {
		const nameSet = new Set<string>()
		const fieldSet = new Set<string>()
		const stack: unknown[] = []
		for (const rule of rules) {
			for (const premise of rule.premises) stack.push(premise)
		}
		while (stack.length > 0) {
			const node = stack.pop()
			if (!isObject(node)) continue
			const form = Reflect.get(node, 'form')
			if (form === 'atom') {
				const check = Reflect.get(node, 'check')
				if (!isObject(check)) continue
				const field = Reflect.get(check, 'field')
				const value = Reflect.get(check, 'value')
				if (field === 'name') {
					if (isString(value)) nameSet.add(value)
					else if (isArray(value)) {
						for (const element of value) {
							if (isString(element)) nameSet.add(element)
						}
					}
				} else if (isString(field)) {
					fieldSet.add(field)
				}
			} else if (form === 'compound') {
				const operands = Reflect.get(node, 'operands')
				if (isArray(operands)) {
					for (const operand of operands) stack.push(operand)
				}
			}
		}
		const flagMask =
			(fieldSet.has('pure') ? 1 : 0) |
			(fieldSet.has('untrusted') ? 2 : 0) |
			(fieldSet.has('consequential') ? 4 : 0)
		return { names: Array.from(nameSet).sort(), flagMask }
	}
}
