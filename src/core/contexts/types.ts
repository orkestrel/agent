import type { ConversationInterface, ConversationManagerInterface } from '../conversations/index.js'
import type { Message } from '../types.js'
import type { TokenUsage } from '@orkestrel/budget'
import type { EmitterErrorHandler, EmitterHooks, EmitterInterface } from '@orkestrel/emitter'
import type { ToolManagerInterface } from '@orkestrel/tool'
import type { FileInput, FileInterface, WorkspaceManagerInterface } from '@orkestrel/workspace'

/**
 * Names the machine-readable condition a {@link import('./errors.js').ContextError} reports.
 *
 * @remarks
 * `'SNAPSHOT'`: a `snapshot` option that `isMemoSnapshot` refuses after it is copied through JSON.
 */
export type ContextErrorCode = 'SNAPSHOT' | 'IMAGES'

/**
 * Represents an immutable instruction — a named directive a richer context places between the
 * system prompt and the conversation, ordered by descending {@link priority}.
 *
 * @remarks
 * Assembled once from its {@link InstructionInput} (the `id` minted by the storing
 * layer) and never mutated. `name` keys it in an {@link InstructionManagerInterface}
 * (last write wins); `priority` orders the rendered list (higher first). Default: `0`.
 * The {@link import('./AgentContext.js').AgentContext} build step renders it through
 * its manager's `render` (`content`) under the manager's `open` header.
 */
export interface InstructionInterface {
	readonly id: string
	readonly name: string
	readonly content: string
	/** Ranks the instruction — higher renders first. Default: `0`. */
	readonly priority: number
	/**
	 * Holds a fully-rendered per-item override of this instruction's prompt text — the
	 * most-specific level of the {@link import('./AgentContext.js').AgentContext} build
	 * cascade, beating every format level for this item. Present only when supplied on the
	 * {@link InstructionInput} (round-tripped through the manager, like a message's
	 * `images`); absent ⇒ the cascade decides.
	 */
	readonly override?: string
}

/**
 * Carries the minimal data to author an {@link InstructionInterface} — the `id` is minted by
 * the {@link InstructionManagerInterface} that stores it, so a caller supplies only
 * `name` / `content` and an optional `priority`. Default: `0`.
 */
export interface InstructionInput {
	readonly name: string
	readonly content: string
	/** Weights the ordering (higher renders first). Default: `0`. */
	readonly priority?: number
	/**
	 * Holds a fully-rendered override of this instruction's prompt text — the most-specific
	 * level of the {@link import('./AgentContext.js').AgentContext} build cascade (beats the
	 * manager-options format and the built-in rendering for this item). Round-tripped onto the
	 * stored {@link InstructionInterface} when given (present-when-supplied, like `images`).
	 */
	readonly override?: string
}

/**
 * Maps the push observation surface of an {@link InstructionManagerInterface} — the
 * mutation moments a fire-and-forget observer subscribes to through `manager.emitter.on`.
 *
 * @remarks
 * `add` carries the created (or replaced) {@link InstructionInterface}; `remove`
 * carries the removed instruction's `name`; `clear` is a pure signal (no payload).
 * Listener isolation is the emitter's: a listener throw is routed to the
 * emitter's `error` handler (the `error` option), never onto this map, so a buggy
 * observer can never corrupt a mutation. Declared as a `type` alias (not `interface
 * extends EventMap`) so the type-literal satisfies `EventMap` structurally.
 */
export type InstructionManagerEventMap = {
	/** Reports an instruction added (or a same-name one replaced) — the created instruction. */
	readonly add: readonly [instruction: InstructionInterface]
	/** Reports an instruction removed — its `name`. */
	readonly remove: readonly [name: string]
	/** Reports every instruction removed. */
	readonly clear: readonly []
}

/**
 * Configures `createInstructionManager` — the reserved `on` hooks plus an optional
 * per-section format override.
 *
 * @remarks
 * `on` is the reserved listener key: initial listeners for the manager's
 * {@link InstructionManagerEventMap}, wired at construction. `format` is the
 * manager-options level of the {@link import('./AgentContext.js').AgentContext} build
 * cascade — a {@link ContextSectionFormat} the manager consults in its own `open` /
 * `render` / `close` (falling back to the built-in when a member is omitted), so it beats
 * the built-in, while a per-item {@link InstructionInput.override} still beats it.
 * Omitted ⇒ the built-in framing applies.
 */
export interface InstructionManagerOptions {
	readonly on?: EmitterHooks<InstructionManagerEventMap>
	/** Holds the emitter's listener-error handler — a listener throw routes here, not to a domain event. */
	readonly error?: EmitterErrorHandler
	/** Holds a manager-level format override that beats the built-in; see {@link AgentContextInterface.build}. */
	readonly format?: ContextSectionFormat<InstructionInterface>
}

/**
 * Registers {@link InstructionInterface} values keyed by `name` — `add` (one or a batch) mints each `id`
 * and overwrites a same-name instruction, last write wins, while `instructions()` lists them sorted
 * by descending `priority` and stable for ties.
 *
 * @remarks
 * - **Build contract.** `open` is the section header a richer context renders
 *   the instructions under, `render(instruction)` renders one instruction, and `close` is
 *   the trailing line after them, each resolved through the item override, the
 *   manager-options `format`, and the built-in. Together they let an
 *   {@link import('./AgentContext.js').AgentContext} assemble an instructions block.
 * - **Observable.** The owned `emitter` ({@link InstructionManagerEventMap})
 *   carries `add` / `remove` / `clear` for fire-and-forget observers; the emitter
 *   isolates a listener throw and routes it to its `error` handler (the `error` option).
 */
export interface InstructionManagerInterface {
	readonly emitter: EmitterInterface<InstructionManagerEventMap>
	readonly count: number
	/**
	 * Names the section header a context renders the instructions under — the manager-options
	 * `open`, else the built-in `'## Instructions'`.
	 */
	readonly open: string
	/**
	 * Holds the line a context renders after the instructions — the manager-options `close`, or
	 * `undefined` when none, because there is no built-in close and so no closing line.
	 */
	readonly close: string | undefined
	/**
	 * Adds one {@link InstructionInput}, or a batch — mints each `id`; adding an instruction whose
	 * name is already stored overwrites it, last write wins.
	 *
	 * @param input - One {@link InstructionInput}, or a batch
	 * @returns The stored instruction, or the stored batch in input order
	 * @throws {ContractError} Thrown when an input fails `instructionInputContract`: a missing required member, an undeclared member, or a declared member holding `undefined` (`code: 'structure'`); a refused batch stores nothing
	 */
	add(input: InstructionInput): InstructionInterface
	add(inputs: readonly InstructionInput[]): readonly InstructionInterface[]
	/**
	 * Looks up one instruction by name (`undefined` when absent).
	 *
	 * @param name - The instruction name to look up
	 * @returns The stored instruction, or `undefined` when absent
	 */
	instruction(name: string): InstructionInterface | undefined
	/**
	 * Lists every instruction, sorted by descending `priority` (stable for equal priorities).
	 *
	 * @returns Every stored instruction, highest `priority` first
	 */
	instructions(): readonly InstructionInterface[]
	/**
	 * Renders one instruction for the prompt — its `override`, else the manager-options
	 * `render`, else its `content`.
	 *
	 * @param instruction - The instruction to render
	 * @returns The instruction's prompt text, `''` when its `override` is `''`
	 */
	render(instruction: InstructionInterface): string
	/**
	 * Removes one instruction by name, or a batch. True if every supplied name was removed; false
	 * otherwise.
	 *
	 * @param name - One instruction name, or a batch
	 * @returns True if every supplied name was present and removed; false otherwise
	 */
	remove(name: string): boolean
	remove(names: readonly string[]): boolean
	/** Removes every instruction. */
	clear(): void
}

/**
 * Overrides one context section's format — an `open` / `render` / `close` trio
 * that frames a section in the {@link import('./AgentContext.js').AgentContext} build
 * cascade: a top line rendered once before the items, a per-item rendering, and a bottom
 * line rendered once after the items.
 *
 * @remarks
 * `open`, `render`, and `close` are optional and resolved independently (so an override may set only
 * the top, only the per-item rendering, only the bottom, or any mix). A section assembles
 * as `[open, ...items.map(render), close]` with empty / absent slots dropped, the survivors
 * blank-line (`\n\n`) joined — so `open` + `close` together let you wrap the whole
 * group (for example `open: '<instructions>'` … `close: '</instructions>'`). The memo and skill
 * indexes join their rendered items with a single newline into the one block their section holds,
 * so an item rendered to `''` leaves an empty line in that block, and a sole item rendered to `''`
 * leaves the header alone. `open` is the
 * section's leading text (the header, or a group's opening tag); `render` turns one section
 * item (an instruction, a memo, or a skill) into its prompt text; `close` is the trailing text.
 * `open` and `render` cascade through the
 * built-in floor (`open` ⇒ the manager's built-in header, `render` ⇒ the manager's built-in
 * rendering); `close` has no built-in, so an unset `close` yields no closing line.
 * It is the unit a manager's `Options` carry — see {@link AgentContextInterface.build} for
 * the full precedence.
 *
 * @typeParam T - The section item the `render` override formats
 */
export interface ContextSectionFormat<T> {
	/**
	 * Holds text rendered once before the section's items — the section header or a group's
	 * opening wrapper, for example `'<instructions>'`; omitted ⇒ the next cascade level decides
	 * (defaulting to the built-in header).
	 */
	readonly open?: string
	/** Overrides one item's rendering; omitted ⇒ the next cascade level decides. */
	readonly render?: (member: T) => string
	/**
	 * Holds text rendered once after the section's items — a group's closing wrapper, for
	 * example `'</instructions>'`; omitted ⇒ no closing line (there is no built-in close).
	 */
	readonly close?: string
}

/**
 * Lists the per-category allow-lists a {@link ScopeInterface} carries — an optional `readonly
 * string[]` for `instructions`, for `skills`, for `memos`, for `tools`, for `files`, for
 * `workspaces`, and for `recollections`, each keyed by that category's identity (an instruction's,
 * a skill's, a memo's, a tool's, or a recollection entry's `name`, a workspace file's `path`, a
 * workspace's `id`) and read as an allow-list: `undefined` lets everything pass, `[]` lets
 * nothing pass, and a non-empty list passes the listed keys alone.
 *
 * @remarks
 * Each list is three-way (see {@link import('../helpers.js').filterAllowList}): `undefined`
 * ⇒ no constraint on that category (all pass); `[]` ⇒ none pass; a non-empty list ⇒ only
 * the listed keys pass. It is the shape both a {@link ScopeInput} and `Scope.narrow`
 * accept (a `name`-less narrowing config). `files` filters the rendered workspace's files (by
 * `path`) in {@link AgentContextInterface.build} — both the text files folded into the context
 * message and the image files attached to the last user message — and `workspaces` decides
 * whether that workspace renders at all. Two lists bound a write as well as a read: the
 * `remember` built-in writes only a name a defined `memos` list holds, and the `switch` built-in
 * selects only an id a defined `workspaces` list holds. The `files` list also bounds the workspace
 * tool of `@orkestrel/toolbox`, which receives it as `caller.files`, an
 * {@link import('../agents/types.js').AgentCaller} member.
 */
export interface ScopeFilter {
	/** Lists the allowed instruction names matched against the `name` property (`undefined` ⇒ all, `[]` ⇒ none, else only-listed). */
	readonly instructions?: readonly string[]
	/** Lists the allowed skill names matched against the `name` property (`undefined` ⇒ all, `[]` ⇒ none, else only-listed). */
	readonly skills?: readonly string[]
	/**
	 * Lists the allowed memo names matched against the `name` property (`undefined` ⇒ all, `[]` ⇒ none, else only-listed).
	 * A write is the exception: the `remember` built-in writes only a name a defined list holds, so
	 * `undefined` lets it write none.
	 */
	readonly memos?: readonly string[]
	/**
	 * Lists the allowed tool names matched against the `name` property (`undefined` ⇒ all, `[]` ⇒ none, else only-listed).
	 * The loop advertises and dispatches only admitted tools, checking scope before authority.
	 * If no definition is advertised, the reply ends the run without dispatching its calls.
	 */
	readonly tools?: readonly string[]
	/**
	 * Lists the allowed active-workspace file paths matched against the `path` property (`undefined` ⇒ all, `[]` ⇒ none, else only-listed) —
	 * the filter {@link AgentContextInterface.build} applies to the rendered workspace's
	 * {@link import('@orkestrel/workspace').WorkspaceInterface.files} before rendering them (text → the context message, image →
	 * the last user message). Each tool call receives the list as `caller.files`, and the workspace
	 * tool of `@orkestrel/toolbox` reaches the listed paths alone.
	 */
	readonly files?: readonly string[]
	/**
	 * Lists the allowed workspace ids matched against the `id` property (`undefined` ⇒ all, `[]` ⇒ none, else only-listed).
	 * A selection is the exception: the `switch` built-in selects only an id a defined list holds, so
	 * `undefined` lets it select none.
	 */
	readonly workspaces?: readonly string[]
	/**
	 * Lists the allowed recollection entry names matched against the `name` property (`undefined` ⇒
	 * all, `[]` ⇒ none, else only-listed). When the intersected list is `[]`, `recollect` returns
	 * `undefined` without calling the handler.
	 */
	readonly recollections?: readonly string[]
}

/**
 * Carries one remembered entry added by a {@link RecollectionHandler} for the turn's prompt.
 *
 * @remarks
 * Rendered under `RECOLLECTION_SECTION_HEADER` as `### name` followed by `content`; entries whose
 * `content` is blank are omitted when building the prompt.
 */
export interface RecollectionEntry {
	/** Identifies the entry for `ScopeFilter.recollections` filtering and renders as its heading. */
	readonly name: string
	/** Holds the Markdown or plain-text body rendered under the entry heading. */
	readonly content: string
}

/**
 * Carries the remembered context entries of the next prompt and the receipt for them.
 *
 * @remarks
 * A {@link RecollectionHandler} returns one per recollect site, and
 * {@link AgentContextInterface.build} renders its scope-admitted non-blank `entries` into the
 * `## Recollections` section at the end of the synthetic `user` context message. It never replaces
 * conversation history and carries no conversation-mutation discard check.
 *
 * @example
 * ```ts
 * const recollection: Recollection = {
 * 	entries: [{ name: 'account-facts', content: 'Account tier is Enterprise.' }],
 * }
 * ```
 */
export interface Recollection {
	/** Lists the recollection entries rendered under `RECOLLECTION_SECTION_HEADER` in order. */
	readonly entries: readonly RecollectionEntry[]
	/** Holds the usage this recollection spent, on success and on failure alike. */
	readonly usage?: TokenUsage
	/** Holds the error a handler gave up on, or the fault `recollect` raises when the return is malformed. */
	readonly fault?: Error
	/** Lists the errors a handler recovered from and built this recollection past; reported through `fault` events without rejecting the run. */
	readonly recoveries?: readonly Error[]
}

/**
 * Retrieves persistent recollection entries to enrich the next prompt for one user request.
 *
 * @remarks
 * Receives the run's conversation, the user message the run serves (captured by the loop at run
 * entry), and the run's abort signal. A handler that spent metered calls before giving up returns
 * a {@link Recollection} with `fault` set and the usage spent, rather than throwing. A handler that
 * recovers from an error returns no `fault` and lists that error in `recoveries`.
 *
 * @param conversation - The conversation whose request triggered recollection
 * @param request - The user message captured at run entry
 * @param signal - The run's abort signal
 * @returns The recollection entries and any usage, fault, or recoveries
 *
 * @example
 * ```ts
 * const recollect: RecollectionHandler = async () => ({
 * 	entries: [{ name: 'facts', content: 'Customer prefers concise summaries.' }],
 * })
 * ```
 */
export type RecollectionHandler = (
	conversation: ConversationInterface,
	request: Message,
	signal: AbortSignal,
) => Promise<Recollection>

/**
 * Carries the conversation part of the next prompt and the receipt for it.
 *
 * @remarks
 * A {@link SelectionHandler} returns one per select site, and
 * {@link AgentContextInterface.build} folds its `messages` in place of the active conversation's
 * `messages()`. It carries no tool member: what a turn advertises and dispatches stays the scope's
 * `tools` allow-list. What the selection omitted is the conversation's `messages()` minus
 * `messages`; no second list is stored. `messages` holds conversation parts only:
 * {@link AgentContextInterface.select} turns a selection holding a `system` message into a `'ROLE'`
 * fault over the conversation's `messages()`.
 *
 * @example
 * ```ts
 * const selection: Selection = { messages: conversation.messages(), judgments: [] }
 * ```
 */
export interface Selection {
	/** Lists the messages `build` folds in place of the conversation's `messages()`, in prompt order: conversation parts only. */
	readonly messages: readonly Message[]
	/** Lists the keys of the judgments the selection rests on, reused or recorded. */
	readonly judgments: readonly string[]
	/** Holds the judge usage this selection spent, on success and on failure alike. */
	readonly usage?: TokenUsage
	/** Holds the error a handler gave up on, or the fault `select` raises over a handler's selection (a disallowed role or a changed conversation); `messages` is then the conversation's `messages()`. */
	readonly fault?: Error
	/** Lists the errors a handler recovered from and built this selection past; the agent reports each through its `fault` event before it builds, and none rejects a run. */
	readonly recoveries?: readonly Error[]
}

/**
 * Chooses the conversation messages the next prompt carries for one user request.
 *
 * @remarks
 * Receives the run's conversation, the user message the run serves (captured by the loop at run
 * entry), and the run's abort signal. A handler that spent judge calls before giving up returns a
 * {@link Selection} with `fault` set, `messages` as the conversation's `messages()`, and the usage
 * spent, rather than throwing. A handler that recovers from an error returns no `fault` and lists
 * that error in `recoveries`, so the host still observes it.
 *
 * @param conversation - The conversation whose messages the handler selects
 * @param request - The user message captured at run entry
 * @param signal - The run's abort signal
 * @returns The selected messages, the judgment keys they rest on, and any usage or fault
 *
 * @example
 * ```ts
 * const select: SelectionHandler = async (conversation) => ({
 * 	messages: conversation.messages(),
 * 	judgments: [],
 * })
 * ```
 */
export type SelectionHandler = (
	conversation: ConversationInterface,
	request: Message,
	signal: AbortSignal,
) => Promise<Selection>

/**
 * Carries the data to author a {@link ScopeInterface} — a {@link ScopeFilter} plus the
 * required `name` (a human label; the `id` is minted by the layer that stores it).
 */
export interface ScopeInput extends ScopeFilter {
	readonly name: string
	/**
	 * Holds the selection handler that overrides the agent default while this scope is active, and
	 * overrides the active scope's too while this scope is a run's.
	 */
	readonly select?: SelectionHandler
	/**
	 * Holds the recollection handler that overrides the agent default while this scope is active,
	 * and overrides the active scope's too while this scope is a run's.
	 */
	readonly recollect?: RecollectionHandler
}

/**
 * Represents a named, immutable filter over a richer context's items — the per-category allow-lists
 * ({@link ScopeFilter}) plus an `id` / `name`, and a `narrow` that composes a tighter child by set
 * intersection.
 *
 * @remarks
 * Each list is three-way (`undefined` ⇒ all, `[]` ⇒ none, else only-listed). `narrow`
 * returns a new scope whose per-category visible set is the intersection of this scope's
 * list and the config's — with `undefined` treated as the universal set (no constraint),
 * so `undefined ∩ list = list` and `undefined ∩ undefined = undefined`. Narrowing can
 * only tighten (a parent-excluded key never returns); the scope itself is never mutated.
 */
export interface ScopeInterface extends ScopeFilter {
	readonly id: string
	readonly name: string
	/**
	 * Holds the selection handler that overrides the agent default while this scope is active, and
	 * overrides the active scope's too while this scope is a run's.
	 */
	readonly select?: SelectionHandler
	/**
	 * Holds the recollection handler that overrides the agent default while this scope is active,
	 * and overrides the active scope's too while this scope is a run's.
	 */
	readonly recollect?: RecollectionHandler
	/**
	 * Composes a tighter child scope — each category is the set intersection of this scope's
	 * list and the list in `config` (an `undefined` side imposing no constraint), returned as a new
	 * scope that leaves this one unchanged.
	 *
	 * @remarks
	 * The child keeps this scope's `name`, `select`, and `recollect`, and mints its own `id`.
	 *
	 * @param config - The narrowing allow-lists (a `name`-less {@link ScopeFilter})
	 * @returns A new, tighter {@link ScopeInterface} (this one is left unchanged)
	 */
	narrow(config: ScopeFilter): ScopeInterface
}

/**
 * Maps the push observation surface of a {@link ScopeManagerInterface} — analogous to
 * {@link InstructionManagerEventMap}, but keyed by the minted `id`, so `add` never reports a
 * replaced scope.
 *
 * @remarks
 * `add` carries the added {@link ScopeInterface}; `remove` carries the removed
 * scope's `id`; `clear` is a pure signal. The emitter isolates a listener throw and routes
 * it to its `error` handler. A `type` alias so it satisfies `EventMap` structurally.
 */
export type ScopeManagerEventMap = {
	/** Reports a scope added — the added scope. */
	readonly add: readonly [scope: ScopeInterface]
	/** Reports a scope removed — its `id`. */
	readonly remove: readonly [id: string]
	/** Reports every scope removed. */
	readonly clear: readonly []
}

/**
 * Configures `createScopeManager` — the reserved `on` hooks: initial listeners for
 * the manager's {@link ScopeManagerEventMap}, wired at construction.
 */
export interface ScopeManagerOptions {
	readonly on?: EmitterHooks<ScopeManagerEventMap>
	/** Holds the emitter's listener-error handler — a listener throw routes here, not to a domain event. */
	readonly error?: EmitterErrorHandler
}

/**
 * Registers reusable {@link ScopeInterface} instances keyed by their minted `id` — `add`
 * mints + stores one (never overwrites), `scopes()` lists them in insertion order.
 *
 * @remarks
 * - **Registry.** `add(input)` mints a scope (an `id` + the per-category allow-lists) and
 *   stores it; `count` is how many are stored. `scope(id)` looks one up; `scopes()` lists
 *   them in insertion order. (Keyed by minted `id`, not `name`, so two scopes may share a
 *   `name` and `add` never overwrites.)
 * - **Observable.** The owned `emitter` ({@link ScopeManagerEventMap}) carries
 *   `add` / `remove` / `clear` for fire-and-forget observers; the emitter isolates a
 *   listener throw and routes it to its `error` handler (the `error` option).
 */
export interface ScopeManagerInterface {
	readonly emitter: EmitterInterface<ScopeManagerEventMap>
	readonly count: number
	/**
	 * Mints a scope from a {@link ScopeInput} (a `name` plus the per-category allow-lists) and
	 * stores it — always adds, never overwrites.
	 *
	 * @param input - The scope's `name`, allow-lists, and optional `select` handler
	 * @returns The stored scope, carrying its minted `id`
	 */
	add(input: ScopeInput): ScopeInterface
	/**
	 * Looks up one scope by id (`undefined` when absent).
	 *
	 * @param id - The minted scope id to look up
	 * @returns The stored scope, or `undefined` when absent
	 */
	scope(id: string): ScopeInterface | undefined
	/**
	 * Lists every scope, in insertion order.
	 *
	 * @returns Every stored scope, in insertion order
	 */
	scopes(): readonly ScopeInterface[]
	/**
	 * Removes one scope by id, or a batch. True if every supplied id was removed; false otherwise.
	 *
	 * @param id - One scope id, or a batch
	 * @returns True if every supplied id was present and removed; false otherwise
	 */
	remove(id: string): boolean
	remove(ids: readonly string[]): boolean
	/** Removes every scope. */
	clear(): void
}

/**
 * Holds one memo revision: a durable fact kept across conversations.
 *
 * @remarks
 * A {@link MemoManagerInterface} mints each revision from a {@link MemoInput} and never mutates
 * it. `name` keys the memo: a same-name `add` whose `description` or `content` changed supersedes
 * the memo with a later revision, and the earlier revision stays readable through `history`. A
 * revision's number is its position in `history(name)`, so no member stores it.
 */
export interface Memo {
	/** Identifies this revision; the manager mints a fresh one per revision. */
	readonly id: string
	/** Keys the memo; a same-name `add` supersedes it. */
	readonly name: string
	/** Holds the one-line entry the memo index shows. */
	readonly description: string
	/** Holds the body: the fact, why it holds, and how to apply it. */
	readonly content: string
	/** Records `Date.now()` at the revision's `add`, as `Judgment.time` does. */
	readonly time: number
	/** Names where the revision came from; present only when the input supplied it. */
	readonly origin?: MemoOrigin
}

/**
 * Names where a memo revision came from: a conversation and, optionally, one of its messages.
 *
 * @remarks
 * A memo's origin is asserted by whoever wrote the revision and is not verified.
 */
export interface MemoOrigin {
	/** Holds the id of the conversation the revision came from. */
	readonly conversation: string
	/** Holds the id of the message the revision came from. */
	readonly message?: string
}

/**
 * Carries the data to author a {@link Memo} revision; the {@link MemoManagerInterface} that
 * stores it mints the `id` and records the `time`.
 */
export interface MemoInput {
	readonly name: string
	readonly description: string
	readonly content: string
	/** Names where the revision came from; it never makes a revision on its own. */
	readonly origin?: MemoOrigin
}

/**
 * Holds every revision of a memo set, oldest first; the current memo of a name is its last
 * revision.
 *
 * @remarks
 * A {@link MemoManagerInterface} returns one from `snapshot()` and restores one through the
 * {@link MemoManagerOptions} `snapshot` option. It is plain data, so a JSON round trip keeps it
 * whole.
 */
export interface MemoSnapshot {
	/** Identifies the memo set. */
	readonly id: string
	/** Lists every revision, oldest first. */
	readonly memos: readonly Memo[]
}

/**
 * Maps the push observation surface of a {@link MemoManagerInterface}: the mutation moments a
 * fire-and-forget observer subscribes to through `manager.emitter.on`.
 *
 * @remarks
 * `add` carries the appended revision, and an unchanged re-add emits nothing; `remove` carries
 * the removed memo's `name`; `clear` is a pure signal (no payload). The emitter isolates a
 * listener throw and routes it to its `error` handler. A `type` alias so it satisfies `EventMap`
 * structurally.
 */
export type MemoManagerEventMap = {
	/** Reports a revision appended: the revision. */
	readonly add: readonly [memo: Memo]
	/** Reports a memo removed with its whole history: its `name`. */
	readonly remove: readonly [name: string]
	/** Reports every memo removed. */
	readonly clear: readonly []
}

/**
 * Configures `createMemoManager`: the memo set's identity, the reserved `on` hooks, a section
 * format override, and a snapshot to restore.
 *
 * @remarks
 * `id` names the memo set, for example a user or a project the host chooses; omitted ⇒ a minted
 * UUID. `snapshot` seeds the revisions, and a `snapshot.id` wins over `id`. Restoring is silent
 * (no events, because nothing was edited). `format` is the manager-options level of the build
 * cascade: it beats the built-in `open` and `render`.
 */
export interface MemoManagerOptions {
	readonly id?: string
	readonly on?: EmitterHooks<MemoManagerEventMap>
	/** Holds the emitter's listener-error handler — a listener throw routes here, not to a domain event. */
	readonly error?: EmitterErrorHandler
	/** Holds a manager-level format override that beats the built-in; see {@link AgentContextInterface.build}. */
	readonly format?: ContextSectionFormat<Memo>
	/** Holds the revisions to restore, oldest first. */
	readonly snapshot?: MemoSnapshot
}

/**
 * Registers {@link Memo} revisions keyed by `name`: `add` appends a revision when the text
 * changed, `memo(name)` returns the current revision, and `history(name)` lists every revision.
 *
 * @remarks
 * - **Revisions.** A same-name `add` whose `description` or `content` changed appends a revision
 *   with a fresh `id` and emits `add`. Re-adding unchanged text returns the current revision and
 *   emits nothing; a changed `origin` alone makes no revision.
 * - **Removal.** `remove` forgets a memo and its whole history, so a re-added name starts a fresh
 *   history. `clear` forgets every memo.
 * - **Build contract.** `open` is the section header, `render(memo)` renders one index line, and
 *   `close` is the trailing line, each resolved through the manager-options `format` and the
 *   built-in.
 * - **Observable.** The owned `emitter` ({@link MemoManagerEventMap}) carries `add` / `remove` /
 *   `clear`; the emitter isolates a listener throw and routes it to its `error` handler.
 */
export interface MemoManagerInterface {
	/** Identifies the memo set: the snapshot's `id`, else the `id` option, else a minted UUID. */
	readonly id: string
	readonly emitter: EmitterInterface<MemoManagerEventMap>
	/** Counts the memo names held. */
	readonly count: number
	/** Names the section header: the manager-options `open`, else the built-in `'## Memos'`. */
	readonly open: string
	/** Holds the line after the memos: the manager-options `close`, or `undefined` when none. */
	readonly close: string | undefined
	/**
	 * Adds one {@link MemoInput}, or a batch, appending a revision only when the name holds no
	 * current revision with the same `description` and `content`.
	 *
	 * @remarks
	 * A batch runs in input order, each input compared against the state the inputs before it
	 * left.
	 *
	 * @param input - One {@link MemoInput}, or a batch
	 * @returns The appended or unchanged current revision, or the batch's results in input order
	 * @throws {ContractError} Thrown when an input fails `memoInputContract`: a missing required member, an undeclared member, or a declared member holding `undefined` (`code: 'structure'`); a refused batch stores nothing
	 */
	add(input: MemoInput): Memo
	add(inputs: readonly MemoInput[]): readonly Memo[]
	/**
	 * Looks up the current revision of one memo (`undefined` when absent).
	 *
	 * @param name - The memo name to look up
	 * @returns The name's last revision, or `undefined` when absent
	 */
	memo(name: string): Memo | undefined
	/**
	 * Lists the current revision of every memo, ordered by each name's first revision.
	 *
	 * @returns Each name's last revision
	 */
	memos(): readonly Memo[]
	/**
	 * Lists every revision of one memo, oldest first.
	 *
	 * @param name - The memo name to look up
	 * @returns A fresh array of the name's revisions, `[]` for an unknown name
	 */
	history(name: string): readonly Memo[]
	/**
	 * Renders one memo's index line: the manager-options `render`, else `- name: description`.
	 *
	 * @param memo - The memo to render
	 * @returns The memo's prompt text
	 */
	render(memo: Memo): string
	/**
	 * Removes one memo and its whole history by name, or a batch. True if every supplied name was
	 * removed; false otherwise.
	 *
	 * @param name - One memo name, or a batch
	 * @returns True if every supplied name was present and removed; false otherwise
	 */
	remove(name: string): boolean
	remove(names: readonly string[]): boolean
	/** Removes every memo. */
	clear(): void
	/**
	 * Returns the memo set as plain data: its `id` and every revision, oldest first.
	 *
	 * @returns A fresh {@link MemoSnapshot}
	 */
	snapshot(): MemoSnapshot
}

/**
 * Persists a {@link MemoSnapshot} by its memo set id — the async `get` / `set` / `delete`
 * primitives, holding no expiry, the memo twin of {@link
 * import('../conversations/types.js').ConversationStoreInterface}.
 *
 * @remarks
 * The store keeps the whole memo set, every revision oldest first, as one snapshot per id, as
 * every fleet store keeps one value per id: the in-memory
 * {@link import('./stores/InMemoryMemoStore.js').InMemoryMemoStore} and its driver-pluggable twin
 * {@link import('./stores/DatabaseMemoStore.js').DatabaseMemoStore} (the snapshot as one opaque
 * JSON column) share this one interface. Restoring is a caller concern: a host passes a resolved
 * snapshot to `createMemoManager({ snapshot })`.
 *
 * Every primitive is async, so a database round trip fits the same shape as the memory one. The
 * snapshot carries its own id, so `set` takes no separate id. A stored memo set lives until an
 * explicit `delete`.
 */
export interface MemoStoreInterface {
	/**
	 * Resolves the stored snapshot for `id`, or `undefined` if none is stored.
	 *
	 * @param id - The memo set id to resolve (a {@link MemoSnapshot.id})
	 * @returns The stored snapshot, or `undefined` if absent
	 */
	get(id: string): Promise<MemoSnapshot | undefined>
	/**
	 * Inserts or replaces a snapshot under its own `snapshot.id`.
	 *
	 * @param snapshot - The snapshot to store, keyed by its `id`
	 */
	set(snapshot: MemoSnapshot): Promise<void>
	/**
	 * Drops a snapshot by id; an absent id is a no-op.
	 *
	 * @param id - The memo set id to drop
	 */
	delete(id: string): Promise<void>
}

/**
 * Represents one row of the table a {@link
 * import('./stores/DatabaseMemoStore.js').DatabaseMemoStore} persists — a memo set `id` plus its
 * {@link MemoSnapshot} held as one opaque JSON column, read back as `unknown` and narrowed on
 * `get`.
 *
 * @remarks
 * The `snapshot` column is a `rawShape`, so the row type stays flat and reads back as `unknown`;
 * the store narrows it with {@link import('./validators.js').isMemoSnapshot}. `id` mirrors
 * {@link MemoSnapshot.id}, the primary key, so a `set` writes `{ id: snapshot.id, snapshot }`.
 */
export interface MemoSnapshotRow {
	readonly id: string
	/** Holds the whole {@link MemoSnapshot} as one opaque JSON blob, read back as `unknown` and narrowed on `get`. */
	readonly snapshot: unknown
}

/**
 * Holds one skill: a name and a description the index shows, the body a run shows, the tools it
 * holds back, and bundled files.
 *
 * @remarks
 * A {@link SkillManagerInterface} mints it from a {@link SkillInput} and never mutates it. Its
 * `files` are immutable `@orkestrel/workspace` file values.
 */
export interface Skill {
	/** Identifies the skill; the manager mints a fresh one per `add`. */
	readonly id: string
	/** Keys the skill; a same-name `add` replaces it. */
	readonly name: string
	/** Holds the one-line entry the skill index shows. */
	readonly description: string
	/**
	 * Holds the body a run renders while it shows the skill: last in the `system` message, under
	 * `## Loaded skills`, for the run's conversation alone. A blank body renders nothing.
	 */
	readonly content: string
	/**
	 * Names the tools the skill holds back: while a turn advertises `load`, each is advertised only
	 * while a shown skill names it, within the turn's ceiling.
	 */
	readonly tools: readonly string[]
	/** Lists the bundled files. */
	readonly files: readonly FileInterface[]
	/**
	 * Holds the optional opaque adapter label or canonical sorted-unique label array associated with
	 * this skill (`[]` selects the explicit unadapted base).
	 */
	readonly adapter?: string | readonly string[]
}

/**
 * Carries the data to author a {@link Skill}; the {@link SkillManagerInterface} that stores it
 * mints the `id` and each file.
 */
export interface SkillInput {
	readonly name: string
	readonly description: string
	readonly content: string
	/**
	 * Names the tools the skill holds back until it is shown. The manager copies the list, and
	 * refuses a value that is neither absent nor an array of strings with a `ContractError` coded
	 * `'placement'`. Default: none.
	 */
	readonly tools?: readonly string[]
	/** Lists the bundled files to mint with `createFile`. Default: none. */
	readonly files?: readonly FileInput[]
	/**
	 * Names an optional opaque adapter label or array of labels associated with this skill (`[]`
	 * selects the explicit unadapted base; arrays are deduplicated, sorted lexicographically by
	 * UTF-16 code unit, and frozen). Never rendered into prompt text; hosts map labels to backend
	 * adapters outside `@orkestrel/agent`. Default: none.
	 */
	readonly adapter?: string | readonly string[]
}

/**
 * Holds what one run shows within its ceiling: the loaded skills and the selected workspace.
 *
 * @remarks
 * The agent loop derives one for each turn and passes it to `build`: the skills from the
 * conversation's stored calls of the built-ins a run enables, and the workspace from the thread's
 * last `switch`, else the `workspace` option of the run or the agent. Every read of it passes the
 * ceiling and the registries, so a name that is not registered or not admitted shows nothing.
 *
 * @example
 * ```ts
 * const disclosure: AgentDisclosure = { skills: ['refunds'], workspace: 'orders' }
 * ```
 */
export interface AgentDisclosure {
	/** Names the loaded skills, in load order. */
	readonly skills: readonly string[]
	/** Names the selected workspace; omitted ⇒ the registry's active workspace. */
	readonly workspace?: string
}

/**
 * Maps the push observation surface of a {@link SkillManagerInterface}, as
 * {@link InstructionManagerEventMap} does for instructions.
 *
 * @remarks
 * `add` carries the created (or replaced) {@link Skill}; `remove` carries the removed skill's
 * `name`; `clear` is a pure signal. The emitter isolates a listener throw and routes it to its
 * `error` handler. A `type` alias so it satisfies `EventMap` structurally.
 */
export type SkillManagerEventMap = {
	/** Reports a skill added (or a same-name one replaced): the created skill. */
	readonly add: readonly [skill: Skill]
	/** Reports a skill removed: its `name`. */
	readonly remove: readonly [name: string]
	/** Reports every skill removed. */
	readonly clear: readonly []
}

/** Configures `createSkillManager`: the reserved `on` hooks and a section format override. */
export interface SkillManagerOptions {
	readonly on?: EmitterHooks<SkillManagerEventMap>
	/** Holds the emitter's listener-error handler — a listener throw routes here, not to a domain event. */
	readonly error?: EmitterErrorHandler
	/** Holds a manager-level format override that beats the built-in; see {@link AgentContextInterface.build}. */
	readonly format?: ContextSectionFormat<Skill>
}

/**
 * Registers {@link Skill} values keyed by `name`: `add` mints each skill and overwrites a
 * same-name skill, last write wins, while `skills()` lists them in insertion order.
 *
 * @remarks
 * - **Registry.** A same-name `add` replaces the stored skill, mints a fresh `id`, keeps the
 *   name's position, and emits `add`. The host supplies skills and Agent persists none, so the
 *   manager carries no `history` and no `snapshot`.
 * - **Build contract.** `open` is the section header, `render(skill)` renders one index line, and
 *   `close` is the trailing line, each resolved through the manager-options `format` and the
 *   built-in.
 * - **Observable.** The owned `emitter` ({@link SkillManagerEventMap}) carries `add` / `remove` /
 *   `clear`; the emitter isolates a listener throw and routes it to its `error` handler.
 */
export interface SkillManagerInterface {
	readonly emitter: EmitterInterface<SkillManagerEventMap>
	readonly count: number
	/** Names the section header: the manager-options `open`, else the built-in `'## Skills'`. */
	readonly open: string
	/** Holds the line after the skills: the manager-options `close`, or `undefined` when none. */
	readonly close: string | undefined
	/**
	 * Adds one {@link SkillInput}, or a batch: mints each `id` and file, copies each `tools` list,
	 * and overwrites a same-name skill, last write wins.
	 *
	 * @remarks
	 * Each input is checked and minted before any skill is stored or emitted, so a refused batch
	 * stores nothing. A `tools` member is read first, then the input meets `skillInputContract`.
	 *
	 * @param input - One {@link SkillInput}, or a batch
	 * @returns The stored skill, or the stored batch in input order
	 * @throws {ContractError} Thrown when a `tools` member is neither absent nor an array of strings (`code: 'placement'`)
	 * @throws {ContractError} Thrown when an input fails `skillInputContract`: a missing required member, an undeclared member, or a declared member holding `undefined` (`code: 'structure'`)
	 */
	add(input: SkillInput): Skill
	add(inputs: readonly SkillInput[]): readonly Skill[]
	/**
	 * Looks up one skill by name (`undefined` when absent).
	 *
	 * @param name - The skill name to look up
	 * @returns The stored skill, or `undefined` when absent
	 */
	skill(name: string): Skill | undefined
	/**
	 * Lists every skill, in insertion order.
	 *
	 * @returns Every stored skill
	 */
	skills(): readonly Skill[]
	/**
	 * Renders one skill's index line: the manager-options `render`, else `- name: description`.
	 *
	 * @param skill - The skill to render
	 * @returns The skill's prompt text
	 */
	render(skill: Skill): string
	/**
	 * Removes one skill by name, or a batch. True if every supplied name was removed; false
	 * otherwise.
	 *
	 * @param name - One skill name, or a batch
	 * @returns True if every supplied name was present and removed; false otherwise
	 */
	remove(name: string): boolean
	remove(names: readonly string[]): boolean
	/** Removes every skill. */
	clear(): void
}

/**
 * Configures `createAgentContext` — the optional system prompt plus the pre-built managers to
 * reuse: an `instructions` registry, a `skills` registry, a `memos` set, a `workspaces` registry
 * (the only document channel), a `conversations` registry (the message source), a `tools` registry
 * (the loop's advertise and dispatch surface), an initial `scope`, and optional `select` and
 * `recollect` handlers.
 *
 * @remarks
 * `system` is the optional system prompt prepended to the turn's input. `instructions` / `skills` /
 * `memos` / `workspaces` are optional pre-built context managers to reuse (bring your own registry);
 * when one is omitted, the context creates a fresh empty one. `tools` supplies the loop's
 * call-dispatch and provider-advertising registry; it never renders into the prompt. `scope` is the
 * initial active filter applied at `build()` time (and at the loop's tool-advertise step); it
 * can be changed through the context's `apply` method afterwards. Default: `undefined`, no filtering.
 * `conversations` is the structural {@link ConversationManagerInterface} the
 * context's message source flows from: `messages` is the manager's active conversation and
 * `build()` folds that conversation's `messages()`. When omitted, a fresh
 * {@link ConversationManagerInterface} is created and a default conversation is added (so
 * `messages` is always defined). All default to a context with no system prompt, empty registries,
 * no scope, and a fresh conversation registry holding one default conversation. `select` is the
 * agent's default {@link SelectionHandler}, which the active scope's `select` and a run scope's
 * `select` override; omitted, `select()` returns `undefined` while neither scope holds a handler.
 */
export interface AgentContextOptions {
	readonly system?: string
	/**
	 * Holds the loop's pre-built tool registry for provider advertising and call dispatch; an empty one is
	 * created when omitted. Tools never render into the prompt returned by the `build()` method.
	 */
	readonly tools?: ToolManagerInterface
	/** Reuses a pre-built instruction registry; an empty one is created when omitted. */
	readonly instructions?: InstructionManagerInterface
	/** Reuses a pre-built skill registry whose index `build()` renders in the `system` message; an empty one is created when omitted. */
	readonly skills?: SkillManagerInterface
	/** Reuses a pre-built memo set whose index `build()` renders in the `user` context message; an empty one is created when omitted. */
	readonly memos?: MemoManagerInterface
	/**
	 * Reuses a pre-built {@link WorkspaceManagerInterface}; a fresh empty one is created when
	 * omitted (so `context.workspaces` is always present). `build()` renders one workspace's files
	 * by carrier — the one its `disclosure` option names, else the active one — text files into the
	 * `user` context message after the system message (fenced), image files attached to the last user
	 * message. That one workspace is the sole document/image context. The registry is structural;
	 * change its active workspace through `workspaces.switch(id)`.
	 */
	readonly workspaces?: WorkspaceManagerInterface
	/** Sets the initial active scope (the build-time filter); `undefined` ⇒ no filtering. */
	readonly scope?: ScopeInterface
	/**
	 * Reuses a pre-built {@link ConversationManagerInterface}; a fresh empty one is created when
	 * omitted. The constructor adds a default conversation when the manager has no active one, so
	 * `messages` — the manager's active conversation, which an agent run binds when it names no
	 * conversation — is always defined. `build()` folds the active conversation's `messages()`, or a
	 * passed selection's `messages`. The scope's filters never touch messages; message inclusion is the
	 * conversation's and, when a handler is set, the selection's. In an agent run, a scope change
	 * reaches the tools and the head at the next turn's snapshot, where a changed list rebuilds the
	 * head, and a `select` change waits for the next run, whose entry is the one select site. The
	 * registry is structural; change its
	 * active conversation through the manager's `switch(id)`, which sets the next run's default and
	 * never moves a live run.
	 */
	readonly conversations?: ConversationManagerInterface
	/**
	 * Holds the agent's default selection handler; the active scope's `select` overrides it, and a
	 * run scope's `select` overrides both. Omitted ⇒ with no scope handler either, `build()` folds the
	 * active conversation's `messages()`.
	 */
	readonly select?: SelectionHandler
	/**
	 * Holds the agent's default recollection handler; the active scope's `recollect` overrides it,
	 * and a run scope's `recollect` overrides both. Omitted ⇒ with no scope handler either,
	 * `recollect()` returns `undefined` synchronously.
	 */
	readonly recollect?: RecollectionHandler
}

/**
 * Selects what one `build` call renders.
 *
 * @remarks
 * `selection` holds the conversation part in place of the active conversation's `messages()`. `scope`
 * holds a run's scope: the build filters by the context scope intersected with it, list by list,
 * so a run scope narrows the context scope and never widens it. `disclosure` names the skills
 * whose bodies close the `system` message and the workspace to render in place of the active one,
 * each kept only where its registry holds it and that intersection admits it. `switchable` lists
 * the admitted workspace ids in the context message, as an agent run does while it advertises
 * `switch`.
 *
 * @example
 * ```ts
 * context.build({ selection: { messages: conversation.messages(), judgments: [] }, scope })
 * ```
 */
export interface ContextBuildOptions {
	/** Holds the messages that replace the conversation's; omitted ⇒ the active conversation's `messages()`. */
	readonly selection?: Selection
	/** Holds the recollection entries rendered last in the synthetic `user` context message under `## Recollections`. */
	readonly recollection?: Recollection
	/** Holds a run's scope; the build filters by the context scope intersected with it. */
	readonly scope?: ScopeInterface
	/** Holds the skills whose bodies close the system message and the workspace to render. Default: no body, the active workspace. */
	readonly disclosure?: AgentDisclosure
	/** If `true`, the context message lists the admitted workspace ids; if `false`, it lists none. Default: `false`. */
	readonly switchable?: boolean
}

/**
 * Assembles a turn's provider input from the system prompt + the context managers +
 * the conversation, applying the active scope per category.
 *
 * @remarks
 * The richer context — `system` (the optional system prompt), the prompt context managers
 * (`instructions` / `skills` / `memos` / `workspaces` / `conversations`), `messages` (the active
 * conversation, satisfying {@link import('../conversations/index.js').MessageManagerInterface}), and the current `scope`
 * (the active {@link ScopeInterface} filter, or `undefined` for no filtering). `build()` folds the
 * system prompt, the scoped instructions, the scoped skills index, and the bodies of the skills
 * its `disclosure` option shows into one leading `system` message (under each manager's `open`,
 * each item through its `render`, the bodies last), renders the scoped memos index, the admitted
 * workspace ids when `switchable` is `true`, and the rendered workspace's scope-filtered text files
 * (fenced reference blocks) into one `user` context message after it, and appends the active
 * conversation's `messages()`, attaching the rendered workspace's scope-filtered image files' `base64`
 * payload to the last user message. The rendered workspace is the one `disclosure` names, else
 * the active one, and it is the sole document/image context. Tools are advertised to the provider
 * structurally (through `tools.definitions()`, scope-filtered by the loop), not serialized into
 * the prompt, so they never appear in the output of the `build()` method. The context managers are observable
 * (each through its own `emitter` property); the context itself is event-free.
 */
export interface AgentContextInterface {
	readonly system: string | undefined
	readonly instructions: InstructionManagerInterface
	/** Holds the always-present skill registry whose index `build()` renders in the `system` message. */
	readonly skills: SkillManagerInterface
	/** Holds the always-present memo set whose index `build()` renders in the `user` context message. */
	readonly memos: MemoManagerInterface
	/**
	 * Holds the {@link WorkspaceManagerInterface} one of whose workspaces `build()` renders by
	 * carrier — its text files folded into the `user` context message (fenced reference blocks) and
	 * its image files' `base64` payload attached to the last user message. That workspace is the one
	 * the `disclosure` build option names, else the active one, and it renders only while the
	 * scope's `workspaces` list admits it; it is the sole document/image context. Always present (a
	 * fresh empty manager when none was supplied). `build()` reads the registry and the workspace's
	 * `files()` fresh each call, and never moves `active`. With no workspace to render, nothing is
	 * rendered for workspaces.
	 */
	readonly workspaces: WorkspaceManagerInterface
	/**
	 * Holds the active conversation — the default conversation of the next agent run,
	 * never a live run's target, and always defined (the {@link conversations} registry always has
	 * an active conversation; a default is added at construction). It is the active
	 * {@link ConversationInterface} itself (which satisfies
	 * {@link import('../conversations/index.js').MessageManagerInterface} structurally), so appends through `messages` route to the
	 * active conversation and `build()` with no selection folds its `messages()`. Computed
	 * dynamically (it follows `conversations.switch(id)`), the same reference the active
	 * conversation exposes — no duplication. A run binds its conversation at its call, so a later
	 * switch can leave `messages` on another conversation than a live run's.
	 */
	readonly messages: ConversationInterface
	/**
	 * Holds the {@link ConversationManagerInterface} whose active conversation is `messages` —
	 * `build()` with no selection folds that conversation's `messages()`. Always holds an active
	 * conversation (a default is added at construction when none was supplied), so `messages` is
	 * always defined. `conversations.switch(id)` sets the conversation the next run binds when it
	 * names none, at any moment, and never moves a live run; a run that names its own
	 * `conversation` reads no pointer at all.
	 */
	readonly conversations: ConversationManagerInterface
	/**
	 * Holds the loop's tool registry for provider advertising and call dispatch. Tools are structural
	 * loop machinery and never render into the prompt returned by the `build()` method.
	 */
	readonly tools: ToolManagerInterface
	/** Holds the active scope applied at `build()` time + the loop's tool-advertise step (`undefined` ⇒ no filtering). */
	readonly scope: ScopeInterface | undefined
	/**
	 * Applies the given scope as the active per-turn filter; passing `undefined` explicitly
	 * removes filtering.
	 *
	 * @param scope - The scope to apply, or `undefined` to remove the active filter
	 *
	 * @example
	 * ```ts
	 * context.apply(scope)
	 * context.apply(undefined)
	 * ```
	 */
	apply(scope: ScopeInterface | undefined): void
	/**
	 * Runs the selection handler for one request — the run scope's `select`, else the active
	 * scope's, else the agent default — and checks that the conversation did not change under it.
	 *
	 * @remarks
	 * Resolves the handler once per call. With no handler in either home it returns `undefined`
	 * synchronously, so a caller awaits nothing. Otherwise it records the message ids of the
	 * given conversation's `messages()`, hands that conversation to the handler, and compares the ids
	 * after it settles, reading no other conversation, the active one included: an unchanged
	 * conversation returns the handler's {@link Selection}; a changed one returns a selection whose
	 * `fault` names the change, whose `messages` are the current `messages()`, and which carries the
	 * handler's `judgments`, `usage`, and `recoveries`. An unchanged conversation whose selection holds a message whose
	 * role is not a `ConversationRole`, such as a `system` message, returns the same shape with a
	 * `ConversationError` coded `'ROLE'` as its `fault`, which names the message's index and role and
	 * carries the handler's own `fault` as its `cause`. A handler throw rejects the returned promise
	 * with the thrown value. The context stays event-free; the agent emits the receipt.
	 *
	 * @param conversation - The conversation the handler selects over and the check compares
	 * @param request - The user message the run serves
	 * @param signal - The run's abort signal, passed to the handler
	 * @param scope - The run's scope, whose `select` runs in place of the active scope's; omitted ⇒ none
	 * @returns The pending {@link Selection}, or `undefined` when no handler is set
	 *
	 * @example
	 * ```ts
	 * const request = context.messages.add({ role: 'user', content: 'Summarize the ticket.' })
	 * const selection = await context.select(context.messages, request, new AbortController().signal)
	 * context.build({ selection })
	 * ```
	 */
	select(
		conversation: ConversationInterface,
		request: Message,
		signal: AbortSignal,
		scope?: ScopeInterface,
	): Promise<Selection> | undefined
	/**
	 * Runs the recollection handler for one request — the run scope's `recollect`, else the active
	 * scope's, else the agent default — and validates the returned {@link Recollection} shape.
	 *
	 * @remarks
	 * Resolves the handler once per call. With no handler in either home, or when the intersected
	 * `recollections` allow-list is `[]`, it returns `undefined` synchronously, so a caller awaits
	 * nothing and skips invoking the handler. Unlike {@link select}, `recollect` reads supplementary
	 * context rather than replacing messages, so no conversation-mutation discard check runs. A
	 * malformed return turns into a {@link Recollection} whose `entries` are `[]` and whose `fault`
	 * names the violation. A handler throw rejects the returned promise with the thrown value. The
	 * context stays event-free; the agent emits the receipt.
	 *
	 * @param conversation - The conversation passed to the recollection handler
	 * @param request - The user message the run serves
	 * @param signal - The run's abort signal, passed to the handler
	 * @param scope - The run's scope, whose `recollect` runs in place of the active scope's; omitted ⇒ none
	 * @returns The pending {@link Recollection}, or `undefined` when no handler runs
	 *
	 * @example
	 * ```ts
	 * const request = context.messages.add({ role: 'user', content: 'Summarize my account.' })
	 * const recollection = await context.recollect(
	 * 	context.messages,
	 * 	request,
	 * 	new AbortController().signal,
	 * )
	 * context.build({ recollection })
	 * ```
	 */
	recollect(
		conversation: ConversationInterface,
		request: Message,
		signal: AbortSignal,
		scope?: ScopeInterface,
	): Promise<Recollection> | undefined
	/**
	 * Builds the provider input for the next turn: a leading `system` message folding the
	 * prompt, the scope-filtered instructions, the scope-filtered skills index (each section's
	 * header and each item's rendering resolved through the format cascade), and last the bodies of
	 * the skills `disclosure` shows under `## Loaded skills`, then one `user` context message holding
	 * the scope-filtered memos index, the admitted workspace ids under `## Workspaces` when
	 * `switchable` is `true`, the rendered workspace's scope-filtered (`scope.files`) text files
	 * as fenced reference blocks in a `## Workspace` section, and last the scope-filtered non-blank
	 * `recollection` entries under `## Recollections`, then the active conversation's
	 * `messages()`, or the selection's `messages` when a selection is passed, with the rendered
	 * workspace's image files' `base64` payload attached to the last user message. With no override
	 * set, each section renders on its manager's built-in framing. The `system` message is prepended
	 * only when some part of it exists, the context message only when one of its sections renders,
	 * one workspace renders, tools are advertised structurally rather than in the prompt, and the
	 * input is built fresh on each call.
	 *
	 * @remarks
	 * **The shown bodies.** Each name `disclosure.skills` lists renders once, in the given order,
	 * as `### name` and the skill's `content`, when the skill registry holds it and the scope's
	 * `skills` list admits it; a blank body renders nothing, and an unregistered or excluded name
	 * renders nothing.
	 *
	 * **The rendered workspace (by carrier) — the sole document/image context.** It is the one
	 * `disclosure.workspace` names, else `workspaces.active`, and it renders only while the scope's
	 * `workspaces` list admits it; an unregistered `disclosure.workspace` renders none, and the build
	 * never moves `workspaces.active`. Its
	 * {@link import('@orkestrel/workspace').WorkspaceInterface.files} are filtered by
	 * `scope.files` (a three-way allow-list; `undefined` ⇒ all its files), then split by
	 * carrier: text files ({@link import('@orkestrel/workspace').isTextContent}) render into a dedicated
	 * `## Workspace` section in the context message — a `user` message with a minted id that
	 * follows the system message and is never stored — each a fenced
	 * `` File: <path>\n```<language>\n<text>\n``` `` block whose fence is one backtick longer than
	 * the longest backtick run in the text, and never shorter than three; binary files whose MIME
	 * starts with `image/` have their `base64` payload
	 * attached to the last user message (a vision provider reads images off a user turn).
	 * One workspace renders at most; with none to render, nothing is rendered for workspaces.
	 *
	 * **The format cascade.** Each manager section frames as `[open, ...items.map(render), close]`
	 * (empty / absent slots dropped, the survivors `\n\n`-joined), reading the manager's `open`,
	 * `render`, and `close`, and each index joins its items with a single newline into the one block
	 * its section holds. Each slot resolves independently, most-specific-first, across three
	 * levels — an item override, the manager-options {@link ContextSectionFormat}, and the
	 * manager's built-in. For the instructions manager's options format `O`:
	 * - **open** = `O.open ?? '## Instructions'` — **manager-options override > built-in** (the
	 *   leading text has no per-item level).
	 * - **item** `I` = `I.override ?? O.render?.(I) ?? I.content` — **item override >
	 *   manager-options override > built-in**.
	 * - **close** = `O.close` — **manager-options override** alone, with no built-in floor:
	 *   unset ⇒ `undefined` ⇒ no closing line. Paired with `open`, it wraps the group
	 *   (`open: '<instructions>'` … `close: '</instructions>'`).
	 *
	 * To apply a provider's framing preference, pass it as the manager-options `format` of the
	 * instructions manager the agent receives. Scope filtering runs before formatting, and the
	 * workspace image data attaches to the last user message.
	 *
	 * **A selection.** Given a {@link Selection}, the build folds `selection.messages` in place of the
	 * conversation's `messages()` and attaches the image data to the last user message of that array; the system and
	 * context messages are unchanged. The `system` message holds host-authored text alone, so a
	 * handler that adds text for the model, such as a ledger's records, writes it into a message of
	 * `selection.messages`.
	 *
	 * @param options - The selection whose `messages` replace the conversation's, a run's scope
	 *   intersected with the active one, what the build shows, and whether it lists the workspace ids;
	 *   omitted ⇒ the active conversation's `messages()` under the active scope, with no body and the
	 *   active workspace
	 * @returns The scoped conversation, prefixed by the context message when the scoped memos, the
	 *   listed workspace ids, or the rendered workspace's scoped text files are non-empty, and before
	 *   it by the assembled `system` message when the prompt, the scoped instructions, the scoped
	 *   skills, or the shown bodies are non-empty
	 */
	build(options?: ContextBuildOptions): readonly Message[]
}
