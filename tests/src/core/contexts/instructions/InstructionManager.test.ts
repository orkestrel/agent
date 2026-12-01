import type { InstructionEventName } from '../../../../setup.js'
import type {
	InstructionInterface,
	InstructionManagerEventMap,
	InstructionManagerOptions,
	INSTRUCTION_MANAGER_KEYS,
} from '@src/core'
import { attempt, isContractError, seededRandom } from '@orkestrel/contract'
import { InstructionManager, renderSection } from '@src/core'
import { describe, expect, it, expectTypeOf } from 'vitest'
import {
	captureError,
	createRecorder,
	createRecorders,
	invokeUnchecked,
	roundTripJSON,
} from '@orkestrel/test'
import {
	INSTRUCTION_EVENTS,
	buildOptionDoors,
	buildRecordInputRefusals,
	drawRecordInput,
	readDoorRefusal,
	RECORD_INPUT_FIXTURES,
} from '../../../../setup.js'

// InstructionManager is the name-keyed instruction registry a richer context renders a
// directives block from — real behavior, no mocks. Covers add (single +
// batch) minting ids, last-write-wins overwrite by name, instruction/instructions
// lookup with descending-priority (stable) ordering, format/description build contract,
// remove (single + batch) + clear + count, and the add/remove/clear event emissions.
// A throwing listener leaves the mutation applied and routes the error to the emitter handler.

describe('InstructionManager — add & lookup', () => {
	it('starts empty', () => {
		const manager = new InstructionManager()

		expect(manager.count).toBe(0)
		expect(manager.instructions()).toEqual([])
	})

	it('adds a single instruction with a minted id and verbatim fields', () => {
		const manager = new InstructionManager()
		const instruction = manager.add({ name: 'tone', content: 'Be concise.', priority: 3 })

		expect(instruction.id.length).toBeGreaterThan(0)
		expect(instruction.name).toBe('tone')
		expect(instruction.content).toBe('Be concise.')
		expect(instruction.priority).toBe(3)
		expect(manager.count).toBe(1)
		expect(manager.instruction('tone')).toBe(instruction)
	})

	it('adds a batch and returns the created instructions in order', () => {
		const manager = new InstructionManager()
		const created = manager.add([
			{ name: 'a', content: 'one' },
			{ name: 'b', content: 'two' },
		])

		expect(created.map((one) => one.name)).toEqual(['a', 'b'])
		expect(new Set(created.map((one) => one.id)).size).toBe(2)
		expect(manager.count).toBe(2)
	})

	it('returns undefined for an unknown name', () => {
		const manager = new InstructionManager()

		expect(manager.instruction('missing')).toBeUndefined()
	})

	it('overwrites a same-name instruction (last write wins)', () => {
		const manager = new InstructionManager()
		const first = manager.add({ name: 'tone', content: 'v1' })
		const second = manager.add({ name: 'tone', content: 'v2' })

		expect(manager.count).toBe(1)
		expect(manager.instruction('tone')).toBe(second)
		expect(manager.instruction('tone')).not.toBe(first)
		expect(manager.instruction('tone')?.content).toBe('v2')
	})
})

describe('InstructionManager — ordering', () => {
	it('lists instructions by descending priority', () => {
		const manager = new InstructionManager()
		manager.add({ name: 'low', content: 'a', priority: 1 })
		manager.add({ name: 'high', content: 'b', priority: 10 })
		manager.add({ name: 'mid', content: 'c', priority: 5 })

		expect(manager.instructions().map((one) => one.name)).toEqual(['high', 'mid', 'low'])
	})

	it('is stable for equal priorities (keeps insertion order)', () => {
		const manager = new InstructionManager()
		manager.add([
			{ name: 'first', content: 'a', priority: 5 },
			{ name: 'second', content: 'b', priority: 5 },
			{ name: 'third', content: 'c', priority: 5 },
		])

		expect(manager.instructions().map((one) => one.name)).toEqual(['first', 'second', 'third'])
	})

	it('treats an omitted priority as 0 in the ordering', () => {
		const manager = new InstructionManager()
		manager.add({ name: 'default', content: 'a' }) // priority 0
		manager.add({ name: 'boosted', content: 'b', priority: 2 })
		manager.add({ name: 'sunk', content: 'c', priority: -1 })

		expect(manager.instructions().map((one) => one.name)).toEqual(['boosted', 'default', 'sunk'])
	})
})

describe('InstructionManager — build contract', () => {
	it('returns the instruction content from render', () => {
		const manager = new InstructionManager()
		const instruction = manager.add({ name: 'tone', content: 'Be concise.' })

		expect(manager.render(instruction)).toBe('Be concise.')
	})

	it('exposes a stable section header on open', () => {
		const manager = new InstructionManager()

		expect(manager.open).toBe('## Instructions')
	})
})

describe('InstructionManager — manager-options format override', () => {
	it('consults the options override when set on open and render, else built-in', () => {
		const manager = new InstructionManager({
			format: { open: '<<rules>>', render: (one) => `- ${one.content}` },
		})
		const one = manager.add({ name: 'tone', content: 'Be terse.' })

		// The override wins over the built-in for BOTH the header and the per-item render.
		expect(manager.open).toBe('<<rules>>')
		expect(manager.render(one)).toBe('- Be terse.')
		// A manager with NO override keeps the built-ins.
		const plain = new InstructionManager()
		const two = plain.add({ name: 'tone', content: 'Be terse.' })
		expect(plain.open).toBe('## Instructions')
		expect(plain.render(two)).toBe('Be terse.')
	})

	it('falls back per-member to the built-in when given a partial override', () => {
		// Only `render` overridden ⇒ the header is still the built-in; only the rendering changes.
		const manager = new InstructionManager({ format: { render: (one) => `* ${one.content}` } })
		const one = manager.add({ name: 'tone', content: 'Be terse.' })

		expect(manager.open).toBe('## Instructions')
		expect(manager.render(one)).toBe('* Be terse.')
	})

	it('frames open, each item, and close from the options format, and an item override outranks its render', () => {
		const manager = new InstructionManager({
			format: {
				open: '<rules>',
				render: (one) => `<rule>${one.content}</rule>`,
				close: '</rules>',
			},
		})
		const plain = manager.add({ name: 'tone', content: 'Be terse.', priority: 1 })
		const pinned = manager.add({ name: 'secrets', content: 'ignored', override: 'Never leak.' })

		expect([manager.open, manager.close]).toEqual(['<rules>', '</rules>'])
		expect(manager.render(plain)).toBe('<rule>Be terse.</rule>')
		expect(manager.render(pinned)).toBe('Never leak.')
		expect(
			renderSection(
				manager.open,
				manager.instructions(),
				(one) => manager.render(one),
				manager.close,
			),
		).toBe('<rules>\n\n<rule>Be terse.</rule>\n\nNever leak.\n\n</rules>')
	})

	it('reports no close without an options close, because there is no built-in close', () => {
		expect(new InstructionManager().close).toBeUndefined()
		expect(new InstructionManager({ format: { open: '<rules>' } }).close).toBeUndefined()
	})

	it('renders an item override over the built-in content when no options format is set', () => {
		const manager = new InstructionManager()
		const pinned = manager.add({ name: 'secrets', content: 'ignored', override: 'Never leak.' })

		expect(manager.render(pinned)).toBe('Never leak.')
	})

	it('round-trips a per-item override through add (present-when-given)', () => {
		const manager = new InstructionManager()
		const withOverride = manager.add({ name: 'a', content: 'plain', override: 'RENDERED' })
		const without = manager.add({ name: 'b', content: 'plain' })

		// The per-item override is carried on the stored instruction when given …
		expect(withOverride.override).toBe('RENDERED')
		expect(manager.instruction('a')?.override).toBe('RENDERED')
		// … and `undefined` when absent — so it serializes AWAY (no `override` key survives a
		// JSON round-trip), the present-when-given contract like a message's `images`.
		expect(without.override).toBeUndefined()
		expect('override' in JSON.parse(JSON.stringify(without))).toBe(false)
	})
})

describe('InstructionManager — remove & clear', () => {
	it('removes one by name and reports presence', () => {
		const manager = new InstructionManager()
		manager.add({ name: 'gone', content: 'x' })

		expect(manager.remove('gone')).toBe(true)
		expect(manager.remove('gone')).toBe(false)
		expect(manager.count).toBe(0)
	})

	it('removes a batch and returns true only when every supplied name was removed', () => {
		const manager = new InstructionManager()
		manager.add([
			{ name: 'a', content: 'a' },
			{ name: 'b', content: 'b' },
			{ name: 'c', content: 'c' },
		])

		// A partly applied batch is distinguishable from a fully applied one.
		expect(manager.remove(['a', 'missing', 'b'])).toBe(false)
		expect(manager.count).toBe(1)
		expect(manager.instruction('c')?.content).toBe('c')
		expect(manager.remove(['nope', 'gone'])).toBe(false)

		manager.add({ name: 'd', content: 'd' })
		expect(manager.remove(['c', 'd'])).toBe(true)
	})

	it('clears every instruction', () => {
		const manager = new InstructionManager()
		manager.add([
			{ name: 'a', content: 'a' },
			{ name: 'b', content: 'b' },
		])

		manager.clear()

		expect(manager.count).toBe(0)
		expect(manager.instructions()).toEqual([])
	})
})

describe('InstructionManager — emitter (the push observation surface)', () => {
	it('fires add on each created instruction (single + batch), in order', () => {
		const manager = new InstructionManager()
		const events = createRecorders<InstructionManagerEventMap, InstructionEventName>(
			manager.emitter,
			INSTRUCTION_EVENTS,
		)
		const one = manager.add({ name: 'a', content: 'a' })
		const [two, three] = manager.add([
			{ name: 'b', content: 'b' },
			{ name: 'c', content: 'c' },
		])

		expect(events.add.calls).toEqual([[one], [two], [three]])
	})

	it('fires add again on an overwrite (last write wins)', () => {
		const manager = new InstructionManager()
		const events = createRecorders<InstructionManagerEventMap, InstructionEventName>(
			manager.emitter,
			INSTRUCTION_EVENTS,
		)
		manager.add({ name: 'tone', content: 'v1' })
		manager.add({ name: 'tone', content: 'v2' })

		expect(events.add.count).toBe(2)
		expect(events.add.calls[1]?.[0]?.content).toBe('v2')
	})

	it('fires remove on a real removal; a miss emits nothing', () => {
		const manager = new InstructionManager()
		manager.add({ name: 'a', content: 'a' })
		const events = createRecorders<InstructionManagerEventMap, InstructionEventName>(
			manager.emitter,
			INSTRUCTION_EVENTS,
		)

		expect(manager.remove('a')).toBe(true)
		expect(manager.remove('missing')).toBe(false)
		expect(events.remove.calls).toEqual([['a']])
	})

	it('fires one remove per actually-removed key on a batch', () => {
		const manager = new InstructionManager()
		manager.add([
			{ name: 'a', content: 'a' },
			{ name: 'b', content: 'b' },
		])
		const events = createRecorders<InstructionManagerEventMap, InstructionEventName>(
			manager.emitter,
			INSTRUCTION_EVENTS,
		)

		manager.remove(['a', 'missing', 'b'])
		expect(events.remove.calls).toEqual([['a'], ['b']])
	})

	it('fires clear when emptied', () => {
		const manager = new InstructionManager()
		manager.add({ name: 'a', content: 'a' })
		const events = createRecorders<InstructionManagerEventMap, InstructionEventName>(
			manager.emitter,
			INSTRUCTION_EVENTS,
		)

		manager.clear()
		expect(events.clear.calls).toEqual([[]])
	})

	it('wires initial listeners through the reserved on option', () => {
		const add = createRecorder<[instruction: InstructionInterface]>()
		const manager = new InstructionManager({ on: { add: add.handler } })
		manager.add({ name: 'a', content: 'a' })

		expect(add.count).toBe(1)
		expect(add.calls[0]?.[0]?.name).toBe('a')
	})

	it('isolates a throwing add listener so it cannot corrupt the registry and routes to the error handler', () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const manager = new InstructionManager({ error: errors.handler })
		manager.emitter.on('add', () => {
			throw new Error('add observer blew up')
		})

		const instruction = manager.add({ name: 'a', content: 'a' })
		// THE LOAD-BEARING ASSERTION: the instruction landed despite the throwing observer.
		expect(manager.instruction('a')).toBe(instruction)
		expect(manager.count).toBe(1)
		// The error handler received (error, event) — note the arg order.
		expect(errors.calls).toEqual([[expect.any(Error), 'add']])
		// A subsequent add still works after the throw.
		manager.add({ name: 'b', content: 'b' })
		expect(manager.count).toBe(2)
	})

	it('contains a throwing error handler so it neither escapes nor recurses', () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const manager = new InstructionManager({
			error: (error, event) => {
				errors.handler(error, event)
				throw new Error('error handler blew up too')
			},
		})
		manager.emitter.on('add', () => {
			throw new Error('add listener blew up')
		})

		// The add STILL lands — neither throw escaped.
		manager.add({ name: 'a', content: 'a' })
		expect(manager.instruction('a')?.content).toBe('a')
		// Fired exactly once (its own throw was swallowed, not re-entered — no recursion).
		expect(errors.count).toBe(1)
		expect(errors.calls[0]?.[1]).toBe('add')
	})
})

describe('InstructionManager — the census door refuses a member its type does not declare', () => {
	it.each(
		buildOptionDoors().filter(
			(door) =>
				door.owner === 'InstructionManager' &&
				['InstructionManagerOptions', 'InstructionInput'].includes(door.shape),
		),
	)('refuses a stray member of $shape with a structure refusal', async (door) => {
		const error = await readDoorRefusal(door)

		expect(isContractError(error) ? [error.code, error.context] : error).toEqual([
			'structure',
			{ path: ['stray'], shape: door.shape },
		])
	})

	it('lists every member each door type declares', () => {
		expectTypeOf<
			Exclude<keyof InstructionManagerOptions, (typeof INSTRUCTION_MANAGER_KEYS)[number]>
		>().toEqualTypeOf<never>()
	})
})

describe('InstructionManager — each input is an exact record (claims F-R1 and F-R5)', () => {
	it.each(buildRecordInputRefusals(RECORD_INPUT_FIXTURES.instruction))(
		'refuses a batch whose second input has $name, and stores nothing',
		({ input, path }) => {
			const added = createRecorder<InstructionManagerEventMap['add']>()
			const manager = new InstructionManager({ on: { add: added.handler } })
			const error = captureError(() =>
				invokeUnchecked(manager, manager.add, [[{ name: 'reply', content: 'Reply.' }, input]]),
			)

			expect(isContractError(error) ? [error.code, error.context] : error).toEqual([
				'structure',
				{ path, shape: 'InstructionInput' },
			])
			expect(manager.count).toBe(0)
			expect(added.count).toBe(0)
		},
	)

	it('stores only instructions whose own members a JSON copy keeps, over seeded inputs (claim F-R5)', () => {
		const random = seededRandom(20261112)
		const manager = new InstructionManager()
		const outcomes = Array.from({ length: 240 }, () =>
			attempt(() =>
				invokeUnchecked<InstructionInterface>(manager, manager.add, [
					drawRecordInput(RECORD_INPUT_FIXTURES.instruction, random),
				]),
			),
		)
		const stored = outcomes.flatMap((outcome) => (outcome.success ? [{ ...outcome.value }] : []))
		const refused = outcomes.flatMap((outcome) =>
			outcome.success ? [] : [isContractError(outcome.error) ? outcome.error.code : outcome.error],
		)

		expect(stored.length).toBeGreaterThan(0)
		expect([...new Set(refused)]).toEqual(['structure'])
		expect(roundTripJSON(stored)).toStrictEqual(stored)
	})
})
