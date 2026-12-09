import type {
	RecollectionHandler,
	ScopeFilter,
	ScopeInput,
	ScopeInterface,
	SelectionHandler,
} from '../types.js'
import { refuseOptionKeys } from '@orkestrel/contract'
import { SCOPE_FILTER_KEYS, SCOPE_KEYS } from '../constants.js'
import { intersectFilters } from '../helpers.js'

/**
 * Represents a named, immutable filter over a richer context's items — an optional allow-list per
 * category (`instructions` / `skills` / `memos` / `tools` / `files` / `workspaces` /
 * `recollections`), each keyed by
 * that category's identity (an instruction's, a skill's, a memo's, a tool's, or a recollection
 * entry's `name`, a workspace
 * file's `path`, a workspace's `id`) and read as an allow-list:
 * `undefined` lets everything pass, `[]` lets nothing pass, and a non-empty list passes the listed
 * keys alone. `narrow` composes a tighter child by set intersection.
 *
 * @remarks
 * - **A category list is three-way.** `undefined` ⇒ no constraint on that category (all
 *   pass); `[]` ⇒ none pass; a non-empty list ⇒ only the listed keys pass. The build
 *   step / loop apply this through `filterAllowList`.
 * - **Immutable.** The `id` is minted at construction; every supplied list is copied in
 *   (so a later mutation of the caller's array can't leak in), and the lists are
 *   `readonly`. A `Scope` is never mutated after construction — `narrow` returns a new
 *   one rather than altering this one.
 * - **`narrow` is set-intersection (immutable composition).** A child scope's visible set
 *   per category is the intersection of this scope's list and the config's list — but
 *   `undefined` means "no constraint", so it acts as the universal set: intersecting
 *   `undefined` with a list yields the list, and `undefined` with `undefined` stays
 *   `undefined`. Narrowing can only tighten, never widen — a key excluded by a parent
 *   can never be re-admitted by a child. The child keeps this scope's `name`, `select`, and
 *   `recollect` handlers.
 * - **Exact.** The constructor refuses an own enumerable member of its input outside
 *   `SCOPE_KEYS`, and `narrow` one of its filter outside `SCOPE_FILTER_KEYS`, with a
 *   `ContractError` coded `'structure'`, so a misspelled list never builds an open scope. A
 *   declared member holding `undefined` reads as omitted.
 *
 * @example
 * ```ts
 * const scope = new Scope({ name: 'reader', tools: ['search', 'read'] })
 * // narrow intersects: tools ∩ ['read', 'write'] = ['read'] (write was never in the parent).
 * const tighter = scope.narrow({ tools: ['read', 'write'] })
 * tighter.tools // ['read']
 * // instructions had no parent constraint (undefined) → the child's list passes through.
 * tighter.narrow({ instructions: ['safety'] }).instructions // ['safety']
 * ```
 */
export class Scope implements ScopeInterface {
	readonly id: string = crypto.randomUUID()
	readonly name: string
	readonly instructions?: readonly string[]
	readonly skills?: readonly string[]
	readonly memos?: readonly string[]
	readonly tools?: readonly string[]
	readonly files?: readonly string[]
	readonly workspaces?: readonly string[]
	readonly recollections?: readonly string[]
	readonly select?: SelectionHandler
	readonly recollect?: RecollectionHandler

	constructor(input: ScopeInput) {
		refuseOptionKeys(input, SCOPE_KEYS, 'Scope', 'ScopeInput')
		this.name = input.name
		if (input.select !== undefined) this.select = input.select
		if (input.recollect !== undefined) this.recollect = input.recollect
		// Copy each supplied list in (a later mutation of the caller's array can't leak in);
		// an omitted list stays `undefined` — the absence of a constraint.
		if (input.instructions !== undefined) this.instructions = [...input.instructions]
		if (input.skills !== undefined) this.skills = [...input.skills]
		if (input.memos !== undefined) this.memos = [...input.memos]
		if (input.tools !== undefined) this.tools = [...input.tools]
		if (input.files !== undefined) this.files = [...input.files]
		if (input.workspaces !== undefined) this.workspaces = [...input.workspaces]
		if (input.recollections !== undefined) this.recollections = [...input.recollections]
	}

	narrow(config: ScopeFilter): ScopeInterface {
		refuseOptionKeys(config, SCOPE_FILTER_KEYS, 'Scope', 'ScopeFilter')
		return new Scope({
			name: this.name,
			...(this.select === undefined ? {} : { select: this.select }),
			...(this.recollect === undefined ? {} : { recollect: this.recollect }),
			...intersectFilters(this, config),
		})
	}
}
