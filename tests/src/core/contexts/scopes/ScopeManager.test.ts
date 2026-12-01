import type { ScopeEventName } from '../../../../setup.js'
import type {
	ScopeInterface,
	ScopeManagerEventMap,
	ScopeManagerOptions,
	SCOPE_MANAGER_KEYS,
} from '@src/core'
import { isContractError } from '@orkestrel/contract'
import { ScopeManager } from '@src/core'
import { describe, expect, it, expectTypeOf } from 'vitest'
import { createRecorder, createRecorders } from '@orkestrel/test'
import { SCOPE_EVENTS, buildOptionDoors, readDoorRefusal } from '../../../../setup.js'

// ScopeManager is the id-keyed registry of reusable named scopes — real
// behavior, no mocks. Covers add (minting an id, never overwriting),
// scope/scopes lookup + insertion order, and remove (single + batch) + clear + count.
// A throwing listener leaves the mutation applied and routes the error to the emitter handler.

describe('ScopeManager — add & lookup', () => {
	it('starts empty', () => {
		const manager = new ScopeManager()

		expect(manager.count).toBe(0)
		expect(manager.scopes()).toEqual([])
	})

	it('adds a scope with a minted id and the supplied lists', () => {
		const manager = new ScopeManager()
		const scope = manager.add({ name: 'reader', tools: ['search'] })

		expect(scope.id.length).toBeGreaterThan(0)
		expect(scope.name).toBe('reader')
		expect(scope.tools).toEqual(['search'])
		expect(manager.count).toBe(1)
		expect(manager.scope(scope.id)).toBe(scope)
	})

	it('returns undefined for an unknown id', () => {
		const manager = new ScopeManager()

		expect(manager.scope('missing')).toBeUndefined()
	})

	it('always adds — two scopes sharing a name coexist (never overwrites)', () => {
		const manager = new ScopeManager()
		const first = manager.add({ name: 'dupe', tools: ['a'] })
		const second = manager.add({ name: 'dupe', tools: ['b'] })

		expect(manager.count).toBe(2)
		expect(first.id).not.toBe(second.id)
		expect(manager.scope(first.id)).toBe(first)
		expect(manager.scope(second.id)).toBe(second)
	})

	it('lists scopes in insertion order', () => {
		const manager = new ScopeManager()
		const a = manager.add({ name: 'a' })
		const b = manager.add({ name: 'b' })
		const c = manager.add({ name: 'c' })

		expect(manager.scopes()).toEqual([a, b, c])
	})
})

describe('ScopeManager — remove & clear', () => {
	it('removes one by id and reports presence', () => {
		const manager = new ScopeManager()
		const scope = manager.add({ name: 'gone' })

		expect(manager.remove(scope.id)).toBe(true)
		expect(manager.remove(scope.id)).toBe(false)
		expect(manager.count).toBe(0)
	})

	it('removes a batch and returns true only when every supplied id was removed', () => {
		const manager = new ScopeManager()
		const a = manager.add({ name: 'a' })
		const b = manager.add({ name: 'b' })
		manager.add({ name: 'c' })

		// A partly applied batch is distinguishable from a fully applied one.
		expect(manager.remove([a.id, 'missing', b.id])).toBe(false)
		expect(manager.count).toBe(1)
		expect(manager.remove(['nope', 'gone'])).toBe(false)

		const c = manager.add({ name: 'c2' })
		const d = manager.add({ name: 'd' })
		expect(manager.remove([c.id, d.id])).toBe(true)
	})

	it('clears every scope', () => {
		const manager = new ScopeManager()
		manager.add({ name: 'a' })
		manager.add({ name: 'b' })

		manager.clear()

		expect(manager.count).toBe(0)
		expect(manager.scopes()).toEqual([])
	})
})

describe('ScopeManager — emitter (the push observation surface)', () => {
	it('fires add on each added scope, in order', () => {
		const manager = new ScopeManager()
		const events = createRecorders<ScopeManagerEventMap, ScopeEventName>(
			manager.emitter,
			SCOPE_EVENTS,
		)
		const one = manager.add({ name: 'a' })
		const two = manager.add({ name: 'b' })

		expect(events.add.calls).toEqual([[one], [two]])
	})

	it('fires remove on a real removal; a miss emits nothing', () => {
		const manager = new ScopeManager()
		const scope = manager.add({ name: 'a' })
		const events = createRecorders<ScopeManagerEventMap, ScopeEventName>(
			manager.emitter,
			SCOPE_EVENTS,
		)

		expect(manager.remove(scope.id)).toBe(true)
		expect(manager.remove('missing')).toBe(false)
		expect(events.remove.calls).toEqual([[scope.id]])
	})

	it('fires one remove per actually-removed id on a batch', () => {
		const manager = new ScopeManager()
		const a = manager.add({ name: 'a' })
		const b = manager.add({ name: 'b' })
		const events = createRecorders<ScopeManagerEventMap, ScopeEventName>(
			manager.emitter,
			SCOPE_EVENTS,
		)

		manager.remove([a.id, 'missing', b.id])
		expect(events.remove.calls).toEqual([[a.id], [b.id]])
	})

	it('fires clear when emptied', () => {
		const manager = new ScopeManager()
		manager.add({ name: 'a' })
		const events = createRecorders<ScopeManagerEventMap, ScopeEventName>(
			manager.emitter,
			SCOPE_EVENTS,
		)

		manager.clear()
		expect(events.clear.calls).toEqual([[]])
	})

	it('wires initial listeners through the reserved on option', () => {
		const added = createRecorder<[scope: ScopeInterface]>()
		const manager = new ScopeManager({ on: { add: added.handler } })
		manager.add({ name: 'a' })

		expect(added.count).toBe(1)
		expect(added.calls[0]?.[0]?.name).toBe('a')
	})

	it('isolates a throwing add listener so it cannot corrupt the registry and routes to the error handler', () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const manager = new ScopeManager({ error: errors.handler })
		manager.emitter.on('add', () => {
			throw new Error('add observer blew up')
		})

		const scope = manager.add({ name: 'a' })
		// THE LOAD-BEARING ASSERTION: the scope landed despite the throwing observer.
		expect(manager.scope(scope.id)).toBe(scope)
		expect(manager.count).toBe(1)
		// The error handler received (error, event) — note the arg order.
		expect(errors.calls).toEqual([[expect.any(Error), 'add']])
		// A subsequent add still works after the throw.
		manager.add({ name: 'b' })
		expect(manager.count).toBe(2)
	})

	it('contains a throwing error handler so it neither escapes nor recurses', () => {
		const errors = createRecorder<readonly [error: unknown, event: string]>()
		const manager = new ScopeManager({
			error: (error, event) => {
				errors.handler(error, event)
				throw new Error('error handler blew up too')
			},
		})
		manager.emitter.on('add', () => {
			throw new Error('add listener blew up')
		})

		// The add STILL lands — neither throw escaped.
		const scope = manager.add({ name: 'a' })
		expect(manager.scope(scope.id)).toBe(scope)
		// Fired exactly once (its own throw was swallowed, not re-entered — no recursion).
		expect(errors.count).toBe(1)
		expect(errors.calls[0]?.[1]).toBe('add')
	})
})

describe('ScopeManager — the census door refuses a member its type does not declare', () => {
	it.each(
		buildOptionDoors().filter(
			(door) => door.owner === 'ScopeManager' && ['ScopeManagerOptions'].includes(door.shape),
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
			Exclude<keyof ScopeManagerOptions, (typeof SCOPE_MANAGER_KEYS)[number]>
		>().toEqualTypeOf<never>()
	})
})
