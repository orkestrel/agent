import type { ScopeInterface } from '@src/core'
import { isContractError } from '@orkestrel/contract'
import { captureError, invokeUnchecked } from '@orkestrel/test'
import { createScope, Scope, SCOPE_FILTER_KEYS, SCOPE_KEYS } from '@src/core'
import { describe, expect, expectTypeOf, it } from 'vitest'
import {
	buildRequiredScopeInput,
	createRecordedSelection,
	omitMember,
	rejectSelection,
	serveScopeArm,
} from '../../../../setup.js'

// Scope is the named, immutable allow-list filter over a context's items — real
// behavior, no mocks. Covers construction (a minted id + the per-category
// lists, copied in), and narrow's set-INTERSECTION semantics under the "undefined =
// universal set (no constraint)" rule: undefined ∩ undefined = undefined, undefined ∩
// list = the list, list ∩ list = the intersection, [] ⇒ none — narrowing only tightens.

describe('Scope — construction', () => {
	it('mints an id and a name, with every list undefined when omitted', () => {
		const scope = new Scope({ name: 'open' })

		expect(scope.id.length).toBeGreaterThan(0)
		expect(scope.name).toBe('open')
		expect(scope.instructions).toBeUndefined()
		expect(scope.tools).toBeUndefined()
		expect(scope.files).toBeUndefined()
	})

	it('carries the three per-category allow-lists verbatim', () => {
		const scope = new Scope({
			name: 'full',
			instructions: ['safety'],
			tools: ['search', 'read'],
			files: ['src/main.ts', 'icon.png'],
		})

		expect(scope.instructions).toEqual(['safety'])
		expect(scope.tools).toEqual(['search', 'read'])
		expect(scope.files).toEqual(['src/main.ts', 'icon.png'])
	})

	it('mints a distinct id per scope', () => {
		const a = new Scope({ name: 'x' })
		const b = new Scope({ name: 'x' })

		expect(a.id).not.toBe(b.id)
	})

	it('copies each supplied list in — a later mutation of the caller array cannot leak in', () => {
		const tools = ['search']
		const scope = new Scope({ name: 'r', tools })
		tools.push('write')

		expect(scope.tools).toEqual(['search'])
	})

	it('copies the skills and memos lists', () => {
		const skills = ['review']
		const memos = ['tone']
		const scope = new Scope({ name: 'r', skills, memos })
		skills.push('triage')
		memos.push('reach')

		expect(scope.skills).toEqual(['review'])
		expect(scope.memos).toEqual(['tone'])
	})

	it('distinguishes an empty list ([] ⇒ none) from an omitted one (undefined ⇒ all)', () => {
		const scope = new Scope({ name: 'none-tools', tools: [] })

		expect(scope.tools).toEqual([])
		expect(scope.instructions).toBeUndefined()
	})
})

describe('Scope — the workspaces list', () => {
	it('copies a supplied workspaces list in, and leaves it undefined when omitted', () => {
		const workspaces = ['north']
		const scope = new Scope({ name: 'r', workspaces })
		workspaces.push('south')

		expect(scope.workspaces).toEqual(['north'])
		expect(new Scope({ name: 'open' }).workspaces).toBeUndefined()
		expect(new Scope({ name: 'none', workspaces: [] }).workspaces).toEqual([])
	})

	it('intersects workspaces on narrow while keeping an unconstrained side open', () => {
		const scope = new Scope({ name: 'r', workspaces: ['north', 'south'] })

		expect(scope.narrow({ workspaces: ['south', 'east'] }).workspaces).toEqual(['south'])
		expect(scope.narrow({}).workspaces).toEqual(['north', 'south'])
		expect(new Scope({ name: 'open' }).narrow({ workspaces: ['east'] }).workspaces).toEqual([
			'east',
		])
		expect(new Scope({ name: 'open' }).narrow({}).workspaces).toBeUndefined()
	})
})

describe('Scope — narrow (set-intersection)', () => {
	it('intersects list ∩ list to the keys present in BOTH', () => {
		const parent = new Scope({ name: 'p', tools: ['a', 'b', 'c'] })

		const child = parent.narrow({ tools: ['b', 'c', 'd'] })

		expect(child.tools).toEqual(['b', 'c'])
	})

	it('narrows skills and memos by intersection', () => {
		const parent = new Scope({ name: 'p', skills: ['review', 'triage'], memos: ['tone'] })

		const child = parent.narrow({ skills: ['triage', 'draft'], memos: ['tone', 'reach'] })

		expect(child.skills).toEqual(['triage'])
		expect(child.memos).toEqual(['tone'])
	})

	it('passes the child list through when the parent imposes no constraint (undefined ∩ list = list)', () => {
		const parent = new Scope({ name: 'p' }) // instructions undefined ⇒ no constraint

		const child = parent.narrow({ instructions: ['safety'] })

		expect(child.instructions).toEqual(['safety'])
	})

	it('keeps the parent list when the child imposes no constraint (list ∩ undefined = list)', () => {
		const parent = new Scope({ name: 'p', tools: ['a', 'b'] })

		const child = parent.narrow({}) // tools omitted ⇒ no further constraint

		expect(child.tools).toEqual(['a', 'b'])
	})

	it('stays undefined when neither side constrains (undefined ∩ undefined = undefined)', () => {
		const parent = new Scope({ name: 'p' })

		const child = parent.narrow({})

		expect(child.tools).toBeUndefined()
		expect(child.instructions).toBeUndefined()
	})

	it('admits NOTHING when the child list is empty ([] ⇒ none)', () => {
		const parent = new Scope({ name: 'p', tools: ['a', 'b'] })

		expect(parent.narrow({ tools: [] }).tools).toEqual([])
	})

	it('admits NOTHING when the parent list is empty (∅ ∩ anything = ∅)', () => {
		const parent = new Scope({ name: 'p', tools: [] })

		expect(parent.narrow({ tools: ['a'] }).tools).toEqual([])
	})

	it('tightens only so a parent-excluded key never returns through narrowing', () => {
		const parent = new Scope({ name: 'p', tools: ['a'] })

		// 'b' was never in the parent, so it cannot be re-admitted by a child.
		expect(parent.narrow({ tools: ['a', 'b'] }).tools).toEqual(['a'])
	})

	it('narrows every category independently in one call', () => {
		const parent = new Scope({
			name: 'p',
			instructions: ['i1', 'i2'],
			files: ['f1', 'f2'],
			// `tools` omitted ⇒ no parent constraint (the undefined ∩ list case following).
		})

		const child = parent.narrow({
			instructions: ['i2', 'i3'],
			tools: ['t1'],
			files: [],
		})

		expect(child.instructions).toEqual(['i2']) // list ∩ list
		expect(child.files).toEqual([]) // [] ⇒ none
		expect(child.tools).toEqual(['t1']) // undefined ∩ list = list
	})

	it('returns a NEW scope, leaving the parent unchanged (immutable)', () => {
		const parent = new Scope({ name: 'p', tools: ['a', 'b'] })

		const child = parent.narrow({ tools: ['a'] })

		expect(child).not.toBe(parent)
		expect(parent.tools).toEqual(['a', 'b']) // the parent is untouched
		expect(child.id).not.toBe(parent.id)
	})

	it('keeps the scope’s name across a narrow', () => {
		const parent = new Scope({ name: 'reader', tools: ['a'] })

		expect(parent.narrow({ tools: ['a'] }).name).toBe('reader')
	})

	it('composes across repeated narrows (intersection chains)', () => {
		const scope = new Scope({ name: 'p', tools: ['a', 'b', 'c', 'd'] })

		const narrowed = scope.narrow({ tools: ['a', 'b', 'c'] }).narrow({ tools: ['b', 'c', 'e'] })

		expect(narrowed.tools).toEqual(['b', 'c'])
	})
})

describe('Scope — the selection handler travels with the scope', () => {
	it('refuses a description outside the scope contract (claim O.6)', () => {
		const input = { name: 'triage', description: 'Ticket review' }
		const error = captureError(() => new Scope(input))

		expect(isContractError(error) && error.code).toBe('structure')
		expect(isContractError(error) ? error.context : undefined).toEqual({
			path: ['description'],
			shape: 'ScopeInput',
		})
	})

	it('carries `select` when supplied and leaves it undefined when omitted', () => {
		const selection = createRecordedSelection()
		const scope = createScope({
			name: 'triage',
			select: selection.handler,
		})

		expect(scope.select).toBe(selection.handler)
		const plain = new Scope({ name: 'plain' })
		expect(plain.select).toBeUndefined()
	})

	it('keeps `name` and `select` through `narrow` and re-mints the `id`', () => {
		const parent = new Scope({
			name: 'triage',
			tools: ['search', 'reply'],
			select: rejectSelection,
		})

		const child = parent.narrow({ tools: ['reply'] })

		expect(child.name).toBe('triage')
		expect(child.select).toBe(rejectSelection)
		expect(child.tools).toEqual(['reply'])
		expect(child.id).not.toBe(parent.id)
	})

	it('narrows a scope without a handler to a child without one', () => {
		const child = new Scope({ name: 'plain' }).narrow({ tools: [] })

		expect(child.select).toBeUndefined()
	})

	it('refuses `select` in the `narrow` argument, so only the parent handler travels', () => {
		expectTypeOf<Parameters<ScopeInterface['narrow']>[0]>().not.toHaveProperty('select')
		expectTypeOf<Parameters<ScopeInterface['narrow']>[0]>().not.toHaveProperty('description')
		const parent = new Scope({ name: 'triage', select: rejectSelection })
		// A widened value skips the excess-property check, so the runtime door refuses the extra member.
		const config = { tools: ['reply'], select: createRecordedSelection().handler }

		const error = captureError(() => parent.narrow(config))

		expect(isContractError(error) && error.code).toBe('structure')
		expect(parent.narrow({ tools: ['reply'] }).select).toBe(rejectSelection)
	})
})

describe('Scope — the input and filter doors refuse a member their type does not declare (claims O.1 to O.3, O.6)', () => {
	it('refuses a misspelled list key at createScope and builds no scope (claim O.6)', () => {
		const error = captureError(() =>
			invokeUnchecked(undefined, createScope, [{ name: 'reader', tool: ['search'] }]),
		)

		expect(isContractError(error) && error.code).toBe('structure')
		expect(isContractError(error) ? error.message : '').toBe(
			'Scope: unknown option "tool"; the options are name, select, recollect, instructions, skills, memos, tools, files, workspaces, recollections',
		)
	})

	it('refuses a misspelled list key at narrow (claim O.6)', () => {
		const scope = createScope({ name: 'reader', tools: ['search', 'read'] })
		const error = captureError(() => invokeUnchecked(scope, scope.narrow, [{ tool: ['read'] }]))

		expect(isContractError(error) && error.code).toBe('structure')
		expect(isContractError(error) ? error.message : '').toBe(
			'Scope: unknown option "tool"; the options are instructions, skills, memos, tools, files, workspaces, recollections',
		)
		expect(isContractError(error) ? error.context : undefined).toEqual({
			path: ['tool'],
			shape: 'ScopeFilter',
		})
	})

	it('admits an input and a filter that hold every declared member (claim O.2)', () => {
		const scope = createScope(buildRequiredScopeInput())
		const {
			name: _name,
			select: _select,
			recollect: _recollect,
			...filter
		} = buildRequiredScopeInput()

		expect(scope.narrow(filter).tools).toEqual(['refund'])
		expect(scope.narrow(filter).recollections).toEqual(['facts'])
	})

	it('reads each declared input member spelled undefined as omitted, from the first request (claim O.3)', async () => {
		const readings = await Promise.all(
			SCOPE_KEYS.filter((key) => key !== 'name').map(async (key) => {
				const omitted = omitMember(buildRequiredScopeInput(), key)
				const spelled = { ...omitMember(buildRequiredScopeInput(), key), [key]: undefined }
				return [key, await serveScopeArm(omitted), await serveScopeArm(spelled)] as const
			}),
		)

		expect(readings.map(([key, , spelled]) => [key, spelled])).toEqual(
			readings.map(([key, omitted]) => [key, omitted]),
		)
		expect(readings.filter(([, omitted]) => omitted.request === undefined)).toEqual([])
	})

	it('reads each declared filter member spelled undefined as omitted (claim O.3)', () => {
		const scope = createScope({ name: 'reader', tools: ['search', 'read'] })
		const {
			name: _name,
			select: _select,
			recollect: _recollect,
			...filter
		} = buildRequiredScopeInput()
		const readings = SCOPE_FILTER_KEYS.map((key) => [
			key,
			omitMember(
				invokeUnchecked<ScopeInterface>(scope, scope.narrow, [omitMember(filter, key)]),
				'id',
			),
			omitMember(
				invokeUnchecked<ScopeInterface>(scope, scope.narrow, [
					{ ...omitMember(filter, key), [key]: undefined },
				]),
				'id',
			),
		])

		expect(readings.map(([key, , spelled]) => [key, spelled])).toEqual(
			readings.map(([key, omitted]) => [key, omitted]),
		)
	})

	it('copies and narrows recollections three-way while preserving recollect across narrow()', () => {
		const source = ['profile', 'orders']
		const parent = createScope({
			name: 'desk',
			recollections: source,
			recollect: async () => ({ entries: [{ name: 'profile', content: 'Enterprise tier.' }] }),
		})
		source.push('secret')

		expect(parent.recollections).toEqual(['profile', 'orders'])
		expect(typeof parent.recollect).toBe('function')

		const openParent = createScope({
			name: 'open',
			recollect: async () => ({ entries: [{ name: 'profile', content: 'Open.' }] }),
		})
		expect(openParent.recollections).toBeUndefined()
		expect(openParent.narrow({ recollections: ['profile'] }).recollections).toEqual(['profile'])
		expect(openParent.narrow({ recollections: ['profile'] }).recollect).toBe(openParent.recollect)

		const child = parent.narrow({ recollections: ['orders', 'billing'] })
		expect(child.recollections).toEqual(['orders'])
		expect(child.recollect).toBe(parent.recollect)

		const closed = parent.narrow({ recollections: [] })
		expect(closed.recollections).toEqual([])
		expect(closed.narrow({ recollections: ['profile'] }).recollections).toEqual([])
	})
})
