import {
	BUILTIN_ARGUMENT_CASES,
	BUILTIN_NAMES,
	AGENT_WIRE_FRAMES,
	REFUSED_WIRE_ANSWERS,
	REFUSED_WIRE_FRAMES,
	REFUSED_WIRE_PROMPTS,
	AGENT_JOB_CASES,
	JOB_BOUND_OWNERS,
	JOB_BOUND_VALUES,
	drawJobBounds,
} from '../../../setup.js'
import { attempt, seededRandom } from '@orkestrel/contract'
import { describe, expect, it } from 'vitest'
import {
	agentAnswerContract,
	agentFrameContract,
	agentPromptContract,
	agentJobContract,
	authorityRowContract,
	builtinToolContracts,
	BUILTIN_LIMITS,
	delegateToolContract,
} from '@src/core'

// The agent wire contracts: every frame arm accepted, every off-wire member refused, and the
// guard, the parser, and the generator agreeing.

describe('agent wire contracts', () => {
	it.each(AGENT_JOB_CASES)('validates job `$name`', ({ value, admitted }) => {
		expect(agentJobContract.is(value)).toBe(admitted)
	})

	it('parses seeded durable jobs', () => {
		for (const seed of Array.from({ length: 32 }, (_, index) => index + 1)) {
			const value = agentJobContract.generate(seededRandom(seed))
			expect(agentJobContract.is(value)).toBe(true)
			expect(agentJobContract.parse(value)).toEqual(value)
		}
	})
	it('accepts every frame arm', () => {
		for (const [title, frame] of AGENT_WIRE_FRAMES) {
			expect([title, agentFrameContract.is(frame)]).toEqual([title, true])
		}
	})

	it('refuses frame members off the wire', () => {
		for (const [title, frame] of REFUSED_WIRE_FRAMES) {
			expect([title, agentFrameContract.is(frame)]).toEqual([title, false])
		}
	})

	it('refuses a prompt with a role or id', () => {
		expect(
			agentPromptContract.is({ content: 'Check the invoice.', images: ['aW52b2ljZQ=='] }),
		).toBe(true)
		for (const [title, prompt] of REFUSED_WIRE_PROMPTS) {
			expect([title, agentPromptContract.is(prompt)]).toEqual([title, false])
		}
	})

	it('refuses an answer that is not exact', () => {
		expect(agentAnswerContract.is({ id: 'a1', approved: false })).toBe(true)
		for (const [title, answer] of REFUSED_WIRE_ANSWERS) {
			expect([title, agentAnswerContract.is(answer)]).toEqual([title, false])
		}
	})

	it('refuses a throwing Proxy', () => {
		const hostile = new Proxy(
			{ category: 'error', content: '', id: 'a1', approved: true },
			{
				get() {
					throw new Error('unreadable member')
				},
			},
		)

		expect([
			agentFrameContract.is(hostile),
			agentPromptContract.is(hostile),
			agentAnswerContract.is(hostile),
		]).toEqual([false, false, false])
	})

	it('agrees with parse on seeded values', () => {
		for (const seed of Array.from({ length: 32 }, (_, index) => index + 1)) {
			expect(agentFrameContract.is(agentFrameContract.generate(seededRandom(seed)))).toBe(true)
			expect(agentPromptContract.is(agentPromptContract.generate(seededRandom(seed)))).toBe(true)
			expect(agentAnswerContract.is(agentAnswerContract.generate(seededRandom(seed)))).toBe(true)
		}
		for (const [, frame] of AGENT_WIRE_FRAMES) {
			expect(agentFrameContract.parse(frame)).toEqual(frame)
		}
		const prompt = { content: 'Check the invoice.', images: ['aW52b2ljZQ=='] }
		const answer = { id: 'a1', approved: true }
		expect([agentPromptContract.parse(prompt), agentAnswerContract.parse(answer)]).toEqual([
			prompt,
			answer,
		])
	})
})

describe('agentJobContract — the bounds a build reads (claim J.1)', () => {
	it.each(
		JOB_BOUND_OWNERS.flatMap(({ member, build }) =>
			JOB_BOUND_VALUES.map((value) => ({ member, build, value })),
		),
	)(
		'admits $member $value exactly where its construction accepts it',
		({ member, build, value }) => {
			expect(agentJobContract.is({ provider: 'main', [member]: value })).toBe(
				attempt(() => build(value)).success,
			)
		},
	)

	it('admits each bound exactly where its construction accepts it, over seeded numbers', () => {
		const values = drawJobBounds(4207, 400)
		const differ = JOB_BOUND_OWNERS.flatMap(({ member, build }) =>
			values
				.filter(
					(value) =>
						agentJobContract.is({ provider: 'main', [member]: value }) !==
						attempt(() => build(value)).success,
				)
				.map((value) => [member, value]),
		)
		expect(differ).toEqual([])
		// The draws reach both answers for every bound.
		expect(
			JOB_BOUND_OWNERS.map(
				({ build }) => new Set(values.map((value) => attempt(() => build(value)).success)).size,
			),
		).toEqual([2, 2, 2])
	})
})

describe('builtinToolContracts', () => {
	it('keys every built-in, in the order a run creates them, frozen', () => {
		expect(Object.keys(builtinToolContracts)).toEqual(BUILTIN_NAMES)
		expect(Object.isFrozen(builtinToolContracts)).toBe(true)
	})

	it.each(BUILTIN_ARGUMENT_CASES)(
		'pairs each shape with the contract compiled from it: $name',
		({ shape, value, admitted }) => {
			const entries = Object.values(builtinToolContracts).filter((entry) => entry.shape === shape)

			expect(entries.length).toBeGreaterThan(0)
			for (const entry of entries) expect(entry.contract.is(value)).toBe(admitted)
		},
	)

	it('validates delegate arguments through delegateToolContract', () => {
		expect(delegateToolContract.is({ task: 'Check status.' })).toBe(true)
		expect(delegateToolContract.is({ task: 'x'.repeat(BUILTIN_LIMITS.task) })).toBe(true)
		expect(delegateToolContract.is({ task: '' })).toBe(false)
		expect(delegateToolContract.is({ task: 'x'.repeat(BUILTIN_LIMITS.task + 1) })).toBe(false)
		expect(delegateToolContract.is({ task: 'Check status.', extra: 1 })).toBe(false)
	})
})

describe('authorityRowContract', () => {
	it('accepts valid ordered rows and refuses invalid fields, padding, or extra keys', () => {
		expect(authorityRowContract.is({ id: 'r1', zone: 'files', verdict: 'allow' })).toBe(true)
		expect(
			authorityRowContract.is({
				id: 'r2',
				name: ['read', 'list'],
				pure: true,
				untrusted: false,
				consequential: false,
				zone: 'files',
				verdict: 'ask',
				reason: 'Confirm read.',
			}),
		).toBe(true)

		expect(authorityRowContract.is({ id: '', zone: 'files', verdict: 'allow' })).toBe(false)
		expect(authorityRowContract.is({ id: ' r1', zone: 'files', verdict: 'allow' })).toBe(false)
		expect(authorityRowContract.is({ id: 'r1', name: '', zone: 'files', verdict: 'allow' })).toBe(
			false,
		)
		expect(
			authorityRowContract.is({ id: 'r1', name: ' read ', zone: 'files', verdict: 'allow' }),
		).toBe(false)
		expect(authorityRowContract.is({ id: 'r1', name: [], zone: 'files', verdict: 'allow' })).toBe(
			false,
		)
		expect(
			authorityRowContract.is({ id: 'r1', name: ['read', ' '], zone: 'files', verdict: 'allow' }),
		).toBe(false)
		expect(authorityRowContract.is({ id: 'r1', zone: '', verdict: 'allow' })).toBe(false)
		expect(authorityRowContract.is({ id: 'r1', zone: 'files', verdict: 'permit' })).toBe(false)
		expect(
			authorityRowContract.is({ id: 'r1', zone: 'files', verdict: 'allow', stray: true }),
		).toBe(false)
		expect(
			authorityRowContract.is({ id: 'r1', pure: 'yes', zone: 'files', verdict: 'allow' }),
		).toBe(false)
		expect(authorityRowContract.is({ id: 'r1', reason: 42, zone: 'files', verdict: 'allow' })).toBe(
			false,
		)
		expect(authorityRowContract.schema.type).toBe('object')
		for (const seed of Array.from({ length: 16 }, (_, index) => index + 1)) {
			const row = authorityRowContract.generate(seededRandom(seed))
			expect(authorityRowContract.is(row)).toBe(true)
			expect(authorityRowContract.parse(row)).toEqual(row)
		}
	})
})
