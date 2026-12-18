import type { AuthorityContext, AuthorityDecision, AuthorityRow } from '@src/core'
import {
	AuthorityTable,
	compileAuthority,
	contextToAuthoritySubject,
	createAgent,
	createAuthorityTable,
	createScope,
	isAgentError,
	ruleToAuthorityDecision,
} from '@src/core'
import { isContractError, objectShape, stringShape } from '@orkestrel/contract'
import {
	createAtom,
	createLogicalDefinition,
	createLogicalReasoner,
	createReason,
	createRule,
} from '@orkestrel/reason'
import { captureError, createRecorder, invokeUnchecked } from '@orkestrel/test'
import { createTool, createToolManager } from '@orkestrel/tool'
import { describe, expect, it } from 'vitest'
import {
	buildAndConclusion,
	buildOptionDoors,
	createScriptedApprover,
	createScriptedProvider,
	evaluateClosureFromRows,
	readDoorRefusal,
} from '../../../../setup.js'

describe('AuthorityTable — option door and construction refusals', () => {
	it.each(
		buildOptionDoors().filter(
			(door) => door.owner === 'AuthorityTable' && door.shape === 'AuthorityTableOptions',
		),
	)('refuses a stray member on $shape with a ContractError', async (door) => {
		const error = await readDoorRefusal(door)
		expect(isContractError(error) ? [error.code, error.context] : error).toEqual([
			'structure',
			{ path: ['stray'] },
		])
	})

	it('refuses non-object options, missing or invalid definition, and non-function ask handler', () => {
		const nonObject = captureError(() => invokeUnchecked(undefined, createAuthorityTable, [null]))
		expect(isContractError(nonObject) && nonObject.code).toBe('structure')

		const missing = captureError(() => invokeUnchecked(undefined, createAuthorityTable, [{}]))
		expect(isContractError(missing) && missing.code).toBe('structure')

		const nonDefinition = captureError(() =>
			createAuthorityTable({
				definition: invokeUnchecked(undefined, (value: string) => value, ['not-a-definition']),
			}),
		)
		expect(isAgentError(nonDefinition) && nonDefinition.code).toBe('AUTHORITY')

		const badAsk = captureError(() =>
			createAuthorityTable({
				definition: compileAuthority([], { zone: 'default', verdict: 'deny' }),
				ask: invokeUnchecked(undefined, (value: string) => value, ['not-a-function']),
			}),
		)
		expect(isContractError(badAsk) && badAsk.code).toBe('bound')
	})

	it('refuses reason validation failures (empty rules, empty premises, duplicate ids, bad conclusion, depth below 1)', () => {
		const emptyRules = captureError(() =>
			createAuthorityTable({
				definition: createLogicalDefinition('a', 'A', []),
			}),
		)
		expect(isAgentError(emptyRules) && emptyRules.code).toBe('AUTHORITY')

		const emptyPremises = captureError(() =>
			createAuthorityTable({
				definition: createLogicalDefinition('a', 'A', [
					createRule('r1', [], buildAndConclusion('z', 'allow')),
				]),
			}),
		)
		expect(isAgentError(emptyPremises) && emptyPremises.code).toBe('AUTHORITY')

		const duplicateIds = captureError(() =>
			createAuthorityTable({
				definition: createLogicalDefinition('a', 'A', [
					createRule(
						'dup',
						[createAtom('name', 'equals', 'read')],
						buildAndConclusion('z', 'allow'),
					),
					createRule('dup', [createAtom('name', 'not', 'read')], buildAndConclusion('z', 'deny')),
				]),
			}),
		)
		expect(isAgentError(duplicateIds) && duplicateIds.code).toBe('AUTHORITY')

		const badConclusion = captureError(() =>
			createAuthorityTable({
				definition: createLogicalDefinition('a', 'A', [
					createRule('r1', [createAtom('name', 'not', null)], createAtom('zone', 'above', 5)),
				]),
			}),
		)
		expect(isAgentError(badConclusion) && badConclusion.code).toBe('AUTHORITY')

		const depthZero = captureError(() =>
			createAuthorityTable({
				definition: {
					...compileAuthority([], { zone: 'default', verdict: 'allow' }),
					depth: 0,
				},
			}),
		)
		expect(isAgentError(depthZero) && depthZero.code).toBe('AUTHORITY')
	})

	it('refuses vocabulary violations (unknown field, bad operator, padded name, empty array, non-boolean flag, shape, disabled rule, invalid conclusion)', () => {
		const base = compileAuthority([], { zone: 'default', verdict: 'deny' })
		const withShape = { ...base, shape: objectShape({ name: stringShape() }) }
		const shapeErr = captureError(() => new AuthorityTable({ definition: withShape }))
		expect(isAgentError(shapeErr) && shapeErr.code).toBe('AUTHORITY')
		expect(isAgentError(shapeErr) ? shapeErr.context : undefined).toEqual({
			findings: ['authority definition must not carry a shape member'],
		})

		const unknownField = createLogicalDefinition('a', 'A', [
			createRule('r1', [createAtom('other', 'equals', 'read')], buildAndConclusion('z', 'allow')),
		])
		const unknownFieldErr = captureError(() => new AuthorityTable({ definition: unknownField }))
		expect(isAgentError(unknownFieldErr) && unknownFieldErr.code).toBe('AUTHORITY')

		const disabledRule = createLogicalDefinition('a', 'A', [
			{
				...createRule('r1', [createAtom('name', 'not', null)], buildAndConclusion('z', 'allow')),
				enabled: false,
			},
		])
		const disabledErr = captureError(() => new AuthorityTable({ definition: disabledRule }))
		expect(isAgentError(disabledErr) && disabledErr.code).toBe('AUTHORITY')

		const padded = createLogicalDefinition('a', 'A', [
			createRule('r1', [createAtom('name', 'equals', ' read')], buildAndConclusion('z', 'allow')),
		])
		const paddedErr = captureError(() => new AuthorityTable({ definition: padded }))
		expect(isAgentError(paddedErr) && paddedErr.code).toBe('AUTHORITY')

		const emptyArray = createLogicalDefinition('a', 'A', [
			createRule('r1', [createAtom('name', 'any', [])], buildAndConclusion('z', 'allow')),
		])
		const emptyArrayErr = captureError(() => new AuthorityTable({ definition: emptyArray }))
		expect(isAgentError(emptyArrayErr) && emptyArrayErr.code).toBe('AUTHORITY')

		const badOperator = createLogicalDefinition('a', 'A', [
			createRule('r1', [createAtom('name', 'above', 1)], buildAndConclusion('z', 'allow')),
		])
		const badOpErr = captureError(() => new AuthorityTable({ definition: badOperator }))
		expect(isAgentError(badOpErr) && badOpErr.code).toBe('AUTHORITY')

		const nonBooleanFlag = createLogicalDefinition('a', 'A', [
			createRule(
				'r1',
				[createAtom('consequential', 'equals', 'yes')],
				buildAndConclusion('z', 'ask'),
			),
		])
		const badFlagErr = captureError(() => new AuthorityTable({ definition: nonBooleanFlag }))
		expect(isAgentError(badFlagErr) && badFlagErr.code).toBe('AUTHORITY')

		const nonStringReason = createLogicalDefinition('a', 'A', [
			createRule('r1', [createAtom('name', 'not', null)], {
				form: 'compound',
				operator: 'and',
				operands: [
					createAtom('zone', 'equals', 'z'),
					createAtom('verdict', 'equals', 'deny'),
					createAtom('reason', 'equals', 42),
				],
			}),
		])
		const badReasonErr = captureError(() => new AuthorityTable({ definition: nonStringReason }))
		expect(isAgentError(badReasonErr) && badReasonErr.code).toBe('AUTHORITY')
	})

	it('refuses gaps (uncovered subject), overlaps (multiple met rules), and dead (shadowed) rows', () => {
		const gapped = createLogicalDefinition('a', 'A', [
			createRule(
				'r1',
				[createAtom('name', 'equals', 'read')],
				buildAndConclusion('files', 'allow'),
			),
		])
		const gapErr = captureError(() => new AuthorityTable({ definition: gapped }))
		expect(isAgentError(gapErr) && gapErr.code).toBe('AUTHORITY')

		const overlapped = createLogicalDefinition('a', 'A', [
			createRule(
				'r1',
				[createAtom('name', 'equals', 'read')],
				buildAndConclusion('files', 'allow'),
			),
			createRule('r2', [createAtom('pure', 'equals', true)], buildAndConclusion('files', 'allow')),
			createRule(
				'r3',
				[createAtom('name', 'not', 'read'), createAtom('pure', 'equals', false)],
				buildAndConclusion('default', 'deny'),
			),
		])
		const overlapErr = captureError(() => new AuthorityTable({ definition: overlapped }))
		expect(isAgentError(overlapErr) && overlapErr.code).toBe('AUTHORITY')
		expect(isAgentError(overlapErr) ? overlapErr.context : undefined).toEqual({
			subject: { name: 'read', pure: true, untrusted: false, consequential: false },
			rules: ['r1', 'r2'],
		})

		const shadowed = compileAuthority(
			[
				{ id: 'all', zone: 'default', verdict: 'allow' },
				{ id: 'dead', name: 'delete', zone: 'restricted', verdict: 'deny' },
			],
			{ zone: 'default', verdict: 'deny' },
		)
		const deadErr = captureError(() => new AuthorityTable({ definition: shadowed }))
		expect(isAgentError(deadErr) && deadErr.code).toBe('AUTHORITY')
		expect(isAgentError(deadErr) ? deadErr.context : undefined).toEqual({ rule: 'dead' })
	})
})

describe('AuthorityTable — evaluation, immutability, ask, and loop guarantees', () => {
	it('evaluates named tools, witness fallback with unlisted name collision, frozen omit-reason decisions, and resists caller mutation', () => {
		const definition = compileAuthority(
			[
				{ id: 'unlisted-rule', name: 'unlisted', zone: 'special', verdict: 'ask' },
				{ id: 'reads', name: 'read', zone: 'files', verdict: 'allow' },
				{
					id: 'effects',
					consequential: true,
					zone: 'effects',
					verdict: 'ask',
					reason: 'Effectful tool requires confirmation.',
				},
			],
			{ zone: 'default', verdict: 'deny', reason: 'Tool not listed.' },
		)
		const mutable = JSON.parse(JSON.stringify(definition))
		const authority = new AuthorityTable({ definition: mutable })
		mutable.rules[1].conclusion.operands[1].check.value = 'deny'

		const readDecision = authority.evaluate({
			call: { id: '1', name: 'read', arguments: {} },
			tool: { name: 'read', annotations: { consequential: true } },
		})
		expect(readDecision).toEqual({ zone: 'files', verdict: 'allow' })
		expect(Object.isFrozen(readDecision)).toBe(true)
		expect('reason' in readDecision).toBe(false)

		expect(
			authority.evaluate({
				call: { id: '1b', name: 'unlisted', arguments: {} },
				tool: { name: 'unlisted' },
			}),
		).toEqual({ zone: 'special', verdict: 'ask' })
		expect(
			authority.evaluate({
				call: { id: '2', name: 'run', arguments: {} },
				tool: { name: 'run', annotations: { consequential: true } },
			}),
		).toEqual({ zone: 'effects', verdict: 'ask', reason: 'Effectful tool requires confirmation.' })
		expect(
			authority.evaluate({
				call: { id: '3', name: 'other', arguments: {} },
				tool: { name: 'other' },
			}),
		).toEqual({ zone: 'default', verdict: 'deny', reason: 'Tool not listed.' })
	})

	it('throws when flags are read and context.tool is absent, reads absent or non-boolean annotations as false, succeeds for name-only tables without tool, and rejects blank or padded names', () => {
		for (const flagKey of ['pure', 'untrusted', 'consequential'] as const) {
			const table = new AuthorityTable({
				definition: compileAuthority([{ id: 'flag', [flagKey]: true, zone: 'z', verdict: 'ask' }], {
					zone: 'default',
					verdict: 'allow',
				}),
			})
			const missingToolErr = captureError(() =>
				table.evaluate({ call: { id: '1', name: 'read', arguments: {} } }),
			)
			expect(isAgentError(missingToolErr) && missingToolErr.code).toBe('AUTHORITY')

			const nonBooleanAnnotation = invokeUnchecked<AuthorityContext>(
				undefined,
				(value: AuthorityContext) => value,
				[
					{
						call: { id: '1b', name: 'read', arguments: {} },
						tool: { name: 'read', annotations: { [flagKey]: 'yes' } },
					},
				],
			)
			expect(table.evaluate(nonBooleanAnnotation)).toEqual({ zone: 'default', verdict: 'allow' })
			expect(
				table.evaluate({
					call: { id: '1c', name: 'read', arguments: {} },
					tool: { name: 'read' },
				}),
			).toEqual({ zone: 'default', verdict: 'allow' })
		}

		const nameOnlyTable = new AuthorityTable({
			definition: compileAuthority(
				[{ id: 'reads', name: 'read', zone: 'files', verdict: 'allow' }],
				{
					zone: 'default',
					verdict: 'deny',
				},
			),
		})
		expect(nameOnlyTable.evaluate({ call: { id: '2', name: 'read', arguments: {} } })).toEqual({
			zone: 'files',
			verdict: 'allow',
		})

		for (const badName of ['', '   ', 'read ', ' ghost ']) {
			const invalidCall = captureError(() =>
				nameOnlyTable.evaluate({ call: { id: '3', name: badName, arguments: {} } }),
			)
			expect(isAgentError(invalidCall) && invalidCall.code).toBe('AUTHORITY')
		}
	})

	it('delegates ask when configured, rejects APPROVER when omitted, and respects loop scope and consequential floor', async () => {
		const definition = compileAuthority(
			[{ id: 'reads', name: 'read', zone: 'files', verdict: 'allow' }],
			{ zone: 'default', verdict: 'deny' },
		)
		const noAsk = createAuthorityTable({ definition })
		const noAskErr = await Promise.resolve()
			.then(() =>
				noAsk.ask?.(
					{ call: { id: '1', name: 'read', arguments: {} }, tool: { name: 'read' } },
					{ zone: 'files', verdict: 'ask' },
					new AbortController().signal,
				),
			)
			.then(
				() => undefined,
				(error: unknown) => error,
			)
		expect(isAgentError(noAskErr) && noAskErr.code).toBe('APPROVER')

		const approver = createScriptedApprover([true, false])
		const withAsk = createAuthorityTable({ definition, ask: approver.ask })
		const readCalls = createRecorder<readonly [unknown]>()
		const secretCalls = createRecorder<readonly [unknown]>()
		const tools = createToolManager()
		tools.add(
			createTool({
				name: 'read',
				description: 'Read a note.',
				annotations: { consequential: true },
				execute: (args) => {
					readCalls.handler(args)
					return 'ok'
				},
			}),
		)
		tools.add(
			createTool({
				name: 'secret',
				description: 'Secret tool outside scope.',
				execute: (args) => {
					secretCalls.handler(args)
					return 'secret'
				},
			}),
		)
		const provider = createScriptedProvider([
			{
				content: '',
				tools: [
					{ id: 'c1', name: 'read', arguments: {} },
					{ id: 'c2', name: 'read', arguments: {} },
					{ id: 'c3', name: 'secret', arguments: {} },
				],
			},
			{ content: 'Done.' },
		])
		const agent = createAgent(provider, {
			tools,
			authority: withAsk,
			scope: createScope({ name: 'reads', tools: ['read'] }),
		})
		const result = await agent.generate({ prompt: { content: 'Run.' } })
		expect(result.content).toBe('Done.')
		expect(approver.calls).toHaveLength(2)
		expect(readCalls.calls).toHaveLength(1)
		expect(secretCalls.calls).toHaveLength(0)
	})
})

describe('AuthorityTable — differential equivalence against runtime reason and closure Authority', () => {
	it('matches runtime @orkestrel/reason evaluation and closure Authority across all flag combinations and a 36-tool inventory', () => {
		const toolNames = Array.from({ length: 36 }, (_, index) => `tool_${index}`)
		const rows: readonly AuthorityRow[] = [
			{
				id: 'blocked',
				name: toolNames.slice(0, 6),
				zone: 'restricted',
				verdict: 'deny',
				reason: 'Restricted tool.',
			},
			{
				id: 'untrusted-effects',
				untrusted: true,
				consequential: true,
				zone: 'quarantine',
				verdict: 'deny',
				reason: 'Untrusted effect denied.',
			},
			{
				id: 'overlap-head',
				name: 'tool_6',
				pure: true,
				zone: 'direct-read',
				verdict: 'allow',
			},
			{
				id: 'safe-pure',
				name: toolNames.slice(6, 20),
				pure: true,
				consequential: false,
				zone: 'reads',
				verdict: 'allow',
			},
			{
				id: 'writes',
				name: toolNames.slice(20, 30),
				consequential: true,
				zone: 'writes',
				verdict: 'ask',
				reason: 'Confirm write.',
			},
			{
				id: 'tail-tools',
				name: toolNames.slice(30),
				zone: 'standard',
				verdict: 'allow',
			},
		]
		const fallback: AuthorityDecision = {
			zone: 'default',
			verdict: 'deny',
			reason: 'No row covers this tool.',
		}

		const definition = compileAuthority(rows, fallback)
		const table = new AuthorityTable({ definition })

		const engine = createReason({ reasoners: [createLogicalReasoner()], bail: false })
		const rulesById = new Map(definition.rules.map((rule) => [rule.id, rule]))
		try {
			for (const name of [...toolNames, 'unlisted_witness_probe']) {
				for (const pure of [false, true]) {
					for (const untrusted of [false, true]) {
						for (const consequential of [false, true]) {
							const context: AuthorityContext = {
								call: { id: 'c', name, arguments: {} },
								tool: { name, annotations: { pure, untrusted, consequential } },
							}
							const fromTable = table.evaluate(context)
							const fromClosure = evaluateClosureFromRows(rows, fallback, context)
							const subject = contextToAuthoritySubject(context)
							const reasonResult = engine.reason(subject, definition)
							if (reasonResult.reasoning !== 'logical') throw new Error('Expected logical result')
							const met = reasonResult.rules.filter((entry) => entry.state === 'met')
							expect(met).toHaveLength(1)
							const winningRule = rulesById.get(met[0]?.id ?? '')
							if (winningRule === undefined) throw new Error('Missing winning rule')
							const fromReason = ruleToAuthorityDecision(winningRule)

							expect(fromTable).toEqual(fromReason)
							expect(fromTable).toEqual(fromClosure)
						}
					}
				}
			}
		} finally {
			engine.destroy()
		}
	})

	it('constructs repeated distinct valid tables cleanly after earlier invalid table definitions', () => {
		const gapped = createLogicalDefinition('bad', 'Bad', [
			createRule(
				'r1',
				[createAtom('name', 'equals', 'read')],
				buildAndConclusion('files', 'allow'),
			),
		])
		const invalid = captureError(() => new AuthorityTable({ definition: gapped }))
		expect(isAgentError(invalid) && invalid.code).toBe('AUTHORITY')

		const firstDef = compileAuthority(
			[{ id: 'read-only', name: 'read', zone: 'files', verdict: 'allow' }],
			{ zone: 'default', verdict: 'deny' },
		)
		const secondDef = compileAuthority(
			[{ id: 'ask-write', name: 'write', consequential: true, zone: 'writes', verdict: 'ask' }],
			{ zone: 'default', verdict: 'allow' },
		)
		const first = new AuthorityTable({ definition: firstDef })
		const second = new AuthorityTable({ definition: secondDef })

		expect(first.evaluate({ call: { id: 'c1', name: 'read', arguments: {} } })).toEqual({
			zone: 'files',
			verdict: 'allow',
		})
		expect(
			second.evaluate({
				call: { id: 'c2', name: 'write', arguments: {} },
				tool: { name: 'write', annotations: { consequential: true } },
			}),
		).toEqual({
			zone: 'writes',
			verdict: 'ask',
		})
	})
})
