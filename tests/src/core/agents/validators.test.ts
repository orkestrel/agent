import { MAX_TIMEOUT_MS } from '@orkestrel/timeout'
import { describe, expect, it } from 'vitest'
import { createWorkspaceManager } from '@orkestrel/workspace'
import {
	createAgentContext,
	createScope,
	isAgentBuiltin,
	isAgentCaller,
	isAgentContext,
	isAgentDelegate,
	isAgentDelegateHandler,
	isAuthorityDecision,
	isAuthorityOutcome,
} from '@src/core'
import { createHostileValues } from '@orkestrel/test'
import { BUILTIN_NAMES, buildAgentCallerCases, createScriptedProvider } from '../../../setup.js'

describe('isAuthorityDecision', () => {
	it.each(['allow', 'ask', 'deny'] as const)(
		'accepts the %s verdict with and without a reason',
		(verdict) => {
			expect(isAuthorityDecision({ zone: 'default', verdict })).toBe(true)
			expect(isAuthorityDecision({ zone: 'default', verdict, reason: 'why' })).toBe(true)
		},
	)

	it('accepts unknown members and inherited members', () => {
		expect(isAuthorityDecision({ zone: 'z', verdict: 'allow', extra: 1 })).toBe(true)
		expect(isAuthorityDecision(Object.create({ zone: 'z', verdict: 'deny' }))).toBe(true)
	})

	it.each([
		['a 0.0.34 allowed decision', { zone: 'z', allowed: true }],
		['a 0.0.34 denied decision', { zone: 'z', allowed: false, reason: 'no' }],
		['an unknown verdict', { zone: 'z', verdict: 'maybe' }],
		['a boolean verdict', { zone: 'z', verdict: true }],
		['a missing zone', { verdict: 'allow' }],
		['a non-string zone', { zone: 1, verdict: 'allow' }],
		['a non-string reason', { zone: 'z', verdict: 'deny', reason: 1 }],
		['null', null],
		['undefined', undefined],
		['a string', 'allow'],
		['a number', 0],
		['an array', ['z', 'allow']],
	])('refuses %s', (_label, value) => {
		expect(isAuthorityDecision(value)).toBe(false)
	})

	it('refuses a throwing getter without throwing', () => {
		const value = new Proxy(
			{ zone: 'z', verdict: 'allow' },
			{
				get(target, key) {
					if (key === 'verdict') throw new Error('getter crashed')
					return Reflect.get(target, key)
				},
			},
		)
		expect(() => isAuthorityDecision(value)).not.toThrow()
		expect(isAuthorityDecision(value)).toBe(false)
		expect(
			isAuthorityDecision({
				zone: 'z',
				get verdict(): string {
					throw new Error('getter crashed')
				},
			}),
		).toBe(false)
	})

	it('refuses a revoked Proxy without throwing', () => {
		const { proxy, revoke } = Proxy.revocable({ zone: 'z', verdict: 'allow' }, {})
		revoke()
		expect(() => isAuthorityDecision(proxy)).not.toThrow()
		expect(isAuthorityDecision(proxy)).toBe(false)
	})

	it('refuses a Proxy whose get trap throws without throwing', () => {
		const proxy = new Proxy(
			{ zone: 'z', verdict: 'allow' },
			{
				get() {
					throw new Error('trap crashed')
				},
			},
		)
		expect(() => isAuthorityDecision(proxy)).not.toThrow()
		expect(isAuthorityDecision(proxy)).toBe(false)
	})

	it('refuses every hostile value without throwing', () => {
		for (const [index, value] of createHostileValues().entries()) {
			expect(() => isAuthorityDecision(value), `hostile value ${index}`).not.toThrow()
			expect(isAuthorityDecision(value), `hostile value ${index}`).toBe(false)
		}
	})
})

describe('isAgentBuiltin', () => {
	it.each(BUILTIN_NAMES)('accepts the %s built-in', (name) => {
		expect(isAgentBuiltin(name)).toBe(true)
	})

	it.each(['task', 'open', 'LOAD', 'load ', ''])('refuses the name %j', (name) => {
		expect(isAgentBuiltin(name)).toBe(false)
	})

	it('refuses every hostile value without throwing', () => {
		for (const [index, value] of createHostileValues().entries()) {
			expect(() => isAgentBuiltin(value), `hostile value ${index}`).not.toThrow()
			expect(isAgentBuiltin(value), `hostile value ${index}`).toBe(false)
		}
	})
})

describe('isAgentCaller (claims A.6 and F.3)', () => {
	const workspace = createWorkspaceManager().add({ id: 'returns' })

	it.each(buildAgentCallerCases(workspace))(
		'reads $name as admitted: $admitted',
		({ value, admitted }) => {
			expect(() => isAgentCaller(value)).not.toThrow()
			expect(isAgentCaller(value)).toBe(admitted)
		},
	)

	it('refuses every hostile value without throwing', () => {
		for (const [index, value] of createHostileValues().entries()) {
			expect(() => isAgentCaller(value), `hostile value ${index}`).not.toThrow()
			expect(isAgentCaller(value), `hostile value ${index}`).toBe(false)
		}
	})
})

describe('isAgentContext', () => {
	const context = createAgentContext()
	const parts = {
		tools: context.tools,
		skills: context.skills,
		memos: context.memos,
		workspaces: context.workspaces,
	}

	it('accepts a real context, with and without a scope, and a structural one', () => {
		expect(isAgentContext(context)).toBe(true)
		expect(isAgentContext(createAgentContext({ scope: createScope({ name: 'host' }) }))).toBe(true)
		expect(isAgentContext({ ...parts, scope: undefined })).toBe(true)
		expect(isAgentContext(parts)).toBe(true)
	})

	it.each([
		['an empty record', {}],
		['a missing tools manager', { ...parts, tools: undefined }],
		['a scope that is not a scope', { ...parts, scope: 'host' }],
		['a tools manager without definitions', { ...parts, tools: { tool: context.tools.tool } }],
		['a memos manager without add', { ...parts, memos: { memo: context.memos.memo, memos: [] } }],
		['null', null],
		['a string', 'context'],
	])('refuses %s', (_name, value) => {
		expect(isAgentContext(value)).toBe(false)
	})

	it('returns false, never throws, for every hostile value', () => {
		for (const [index, value] of createHostileValues().entries()) {
			expect(() => isAgentContext(value), `hostile value ${index}`).not.toThrow()
			expect(isAgentContext(value), `hostile value ${index}`).toBe(false)
		}
	})
})

describe('isAgentDelegateHandler', () => {
	it('accepts any function and refuses every other value', () => {
		expect(isAgentDelegateHandler(async () => 'done')).toBe(true)
		expect(isAgentDelegateHandler(() => undefined)).toBe(true)
		for (const value of ['done', 7, null, undefined, {}, []]) {
			expect(isAgentDelegateHandler(value)).toBe(false)
		}
	})
})

describe('isAgentDelegate', () => {
	it('accepts minimal and fully populated delegate declarations', () => {
		const provider = createScriptedProvider([{ content: 'ok' }])
		expect(
			isAgentDelegate({
				name: 'researcher',
				description: 'Gather facts.',
				scope: {},
			}),
		).toBe(true)
		expect(
			isAgentDelegate({
				name: 'analyst',
				description: 'Analyze records.',
				scope: {
					instructions: ['tone'],
					skills: ['billing'],
					memos: ['pref'],
					tools: ['search'],
					files: ['notes.md'],
					workspaces: ['north'],
				},
				calls: 2,
				provider,
				system: 'Be concise.',
				limit: 3,
				timeout: 5_000,
				budget: 200,
				think: (context: { readonly index: number }) => context.index === 0,
			}),
		).toBe(true)
		expect(
			isAgentDelegate({
				name: 'plain',
				description: 'Plain delegate.',
				scope: {},
				think: false,
			}),
		).toBe(true)
	})

	it('refuses malformed, undeclared, and out-of-range delegate declarations', () => {
		const valid = { name: 'researcher', description: 'Gather facts.', scope: {} }
		const cases: readonly unknown[] = [
			{ ...valid, name: '' },
			{ ...valid, name: '   ' },
			{ ...valid, name: ' researcher' },
			{ ...valid, name: 'load' },
			{ ...valid, description: '' },
			{ ...valid, description: '   ' },
			{ ...valid, scope: null },
			{ ...valid, scope: { tools: [1] } },
			{ ...valid, scope: { unknownList: ['a'] } },
			{ ...valid, window: 100 },
			{ ...valid, extra: true },
			{ ...valid, calls: 0 },
			{ ...valid, calls: 1.5 },
			{ ...valid, limit: 0 },
			{ ...valid, timeout: 0 },
			{ ...valid, timeout: MAX_TIMEOUT_MS + 1 },
			{ ...valid, budget: -1 },
			{ ...valid, system: 42 },
			{ ...valid, think: 'auto' },
			{ ...valid, provider: { id: 'p', name: 'p', model: '' } },
		]
		for (const candidate of cases) expect(isAgentDelegate(candidate)).toBe(false)
	})

	it('refuses every hostile value without throwing', () => {
		for (const [index, value] of createHostileValues().entries()) {
			expect(() => isAgentDelegate(value), `hostile value ${index}`).not.toThrow()
			expect(isAgentDelegate(value), `hostile value ${index}`).toBe(false)
		}
	})
})

describe('isAuthorityOutcome', () => {
	it('accepts booleans, exact approved true, and exact approved false with optional nonblank note and string reason', () => {
		expect(isAuthorityOutcome(true)).toBe(true)
		expect(isAuthorityOutcome(false)).toBe(true)
		expect(isAuthorityOutcome({ approved: true })).toBe(true)
		expect(isAuthorityOutcome({ approved: false })).toBe(true)
		expect(isAuthorityOutcome({ approved: false, note: 'Not saved: locked.' })).toBe(true)
		expect(isAuthorityOutcome({ approved: false, reason: 'locked' })).toBe(true)
		expect(isAuthorityOutcome({ approved: false, reason: '' })).toBe(true)
		expect(
			isAuthorityOutcome({ approved: false, note: 'Not saved: locked.', reason: 'locked' }),
		).toBe(true)
		expect(isAuthorityOutcome({ approved: false, note: undefined, reason: undefined })).toBe(true)
	})

	it('refuses malformed, extra-key, blank-note, and unexpected outcome values without throwing', () => {
		const cases: readonly unknown[] = [
			null,
			undefined,
			'true',
			1,
			[],
			{},
			{ approved: 'yes' },
			{ approved: true, note: 'extra' },
			{ approved: true, reason: 'extra' },
			{ approved: true, extra: 1 },
			{ approved: false, extra: 1 },
			{ approved: false, note: '' },
			{ approved: false, note: '   ' },
			{ approved: false, note: '\u3164' },
			{ approved: false, note: 123 },
			{ approved: false, reason: 123 },
			Object.create({ approved: true }),
		]
		for (const candidate of cases) expect(isAuthorityOutcome(candidate)).toBe(false)
		for (const [index, value] of createHostileValues().entries()) {
			expect(() => isAuthorityOutcome(value), `hostile value ${index}`).not.toThrow()
			expect(isAuthorityOutcome(value), `hostile value ${index}`).toBe(false)
		}
	})
})
