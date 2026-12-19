import type {
	ConversationInput,
	ConversationInterface,
	ConversationManagerInterface,
	ConversationManagerOptions,
	ConversationStoreInterface,
} from './types.js'
import { isArray, preview, refuseOptionKeys } from '@orkestrel/contract'
import { CONVERSATION_INPUT_KEYS, CONVERSATION_MANAGER_KEYS } from './constants.js'
import { Conversation } from './Conversation.js'
import { ConversationError } from './errors.js'
import { removeEntries } from '../helpers.js'

/**
 * Registers {@link Conversation} instances keyed by `id`, in insertion order, with an active pointer —
 * the id-keyed store over the conversation layer, the `active` / `switch` seam the
 * {@link import('../contexts/index.js').AgentContext} renders, and the durable `open` / `save`
 * store seam. Event-free (a registry, like
 * {@link import('@orkestrel/workspace').WorkspaceManager}); the observability lives on each
 * {@link Conversation}.
 *
 * @remarks
 * - **Registry.** Conversations live in an insertion-ordered `Map` keyed by `id`. `add(input?)`
 *   mints a {@link Conversation} (its `id` from `input` or `crypto.randomUUID()`) and stores it (an
 *   already-present `id` throws a `ConversationError` coded `'ID'`, because replacing a live
 *   conversation would orphan its turns). `count` is the map size, `conversation(id)` looks one up,
 *   `conversations()` lists them in insertion order.
 * - **Active pointer.** `active` is the active conversation (the conversation an agent run binds
 *   when it names none), `undefined` until the first `add` (which auto-activates it — a registry
 *   with conversations always has one active). A subsequent `add` leaves `active` unchanged.
 *   `switch(id)` re-points `active` to the conversation with `id` and returns it; an unknown `id`
 *   returns `undefined` and leaves `active` unchanged (the lenient lookup style — never throws,
 *   no added error code).
 * - **Removal.** `remove` drops one by id, or a batch — `true` only when every supplied id was
 *   removed; removing the active conversation sets `active` to `undefined`. `clear` empties the registry
 *   and sets `active` to `undefined`.
 * - **Event-free.** A purely registry store — no Emitter, no events (each conversation owns
 *   its own observable `emitter`).
 *
 * @example
 * ```ts
 * const manager = new ConversationManager()
 * const conversation = manager.add() // auto-activates — active === conversation
 * manager.add({ id: 'scratch' }) // leaves active unchanged
 * manager.switch('scratch') // re-points active to the 'scratch' conversation
 * manager.count // 2
 * ```
 */
export class ConversationManager implements ConversationManagerInterface {
	readonly #conversations = new Map<string, ConversationInterface>()
	// The active conversation's id — the message source the context renders; `undefined` until the
	// first `add` auto-activates one (kept as an id, never a stale reference, so a re-add / removal
	// of that id is reflected through the live map lookup in `active`).
	#active: string | undefined
	// The optional durable store backing `open` / `save`; `undefined` ⇒ registry-only (both lenient).
	readonly #store: ConversationStoreInterface | undefined
	readonly #saves = new Map<string, Promise<void>>()
	readonly #opening = new Map<string, number>()
	#clearEpoch = 0
	readonly #drops = new Map<string, number>()

	constructor(options?: ConversationManagerOptions) {
		refuseOptionKeys(
			options,
			CONVERSATION_MANAGER_KEYS,
			'ConversationManager',
			'ConversationManagerOptions',
		)
		this.#store = options?.store
	}

	get count(): number {
		return this.#conversations.size
	}

	get active(): ConversationInterface | undefined {
		return this.#active === undefined ? undefined : this.#conversations.get(this.#active)
	}

	conversation(id: string): ConversationInterface | undefined {
		return this.#conversations.get(id)
	}

	conversations(): readonly ConversationInterface[] {
		return [...this.#conversations.values()]
	}

	add(input?: ConversationInput): ConversationInterface {
		refuseOptionKeys(input, CONVERSATION_INPUT_KEYS, 'ConversationManager', 'ConversationInput')
		const held = input?.id ?? input?.snapshot?.id
		if (held !== undefined && this.#conversations.has(held)) {
			throw new ConversationError(
				'ID',
				`conversation ${preview(held)} is already live; pick another id, or remove it first`,
				{ context: { conversation: held } },
			)
		}
		// An optional `snapshot` hydrates through the declared `ConversationOptions.snapshot` seam.
		const conversation = new Conversation({
			...(input?.id === undefined ? {} : { id: input.id }),
			...(input?.on === undefined ? {} : { on: input.on }),
			...(input?.error === undefined ? {} : { error: input.error }),
			...(input?.snapshot === undefined ? {} : { snapshot: input.snapshot }),
		})
		this.#conversations.set(conversation.id, conversation)
		// First conversation auto-activates: a registry that holds conversations always has one active.
		if (this.#active === undefined) this.#active = conversation.id
		return conversation
	}

	switch(id: string): ConversationInterface | undefined {
		// Lenient (mirrors `conversation(id)`): an unknown id re-points nothing and returns undefined.
		const conversation = this.#conversations.get(id)
		if (conversation === undefined) return undefined
		this.#active = id
		return conversation
	}

	async open(id: string): Promise<ConversationInterface | undefined> {
		const existing = this.#conversations.get(id)
		if (existing !== undefined) {
			this.#active = id
			return existing
		}
		if (this.#store === undefined) return undefined
		this.#opening.set(id, (this.#opening.get(id) ?? 0) + 1)
		const clearEpoch = this.#clearEpoch
		const dropEpoch = this.#drops.get(id) ?? 0
		const outcome: {
			snapshot: Awaited<ReturnType<ConversationStoreInterface['get']>>
		} = { snapshot: undefined }
		try {
			outcome.snapshot = await this.#store.get(id)
			if (this.#clearEpoch !== clearEpoch || (this.#drops.get(id) ?? 0) !== dropEpoch) {
				return undefined
			}
		} finally {
			const left = (this.#opening.get(id) ?? 1) - 1
			if (left > 0) this.#opening.set(id, left)
			else {
				this.#opening.delete(id)
				this.#drops.delete(id)
			}
		}
		const snapshot = outcome.snapshot
		// A conversation registered while the read was pending is live state; the stored snapshot
		// is older, so it must not overwrite it.
		const registered = this.#conversations.get(id)
		if (registered !== undefined) {
			this.#active = id
			return registered
		}
		if (snapshot === undefined) return undefined
		// A store answering with another conversation's snapshot would register and activate the
		// wrong id, so only a snapshot of `id` hydrates.
		if (snapshot.id !== id) {
			throw new ConversationError(
				'SNAPSHOT',
				`the store answered ${preview(id)} with the snapshot of ${preview(snapshot.id)}; a store returns only the row of the id it is asked`,
			)
		}
		const conversation = this.add({ snapshot })
		// Re-point `active` explicitly: `add` only auto-activates the first conversation, so an open
		// into a non-empty registry must still make the rehydrated one active.
		this.#active = conversation.id
		return conversation
	}

	async save(id: string): Promise<boolean> {
		const conversation = this.#conversations.get(id)
		const store = this.#store
		if (store === undefined || conversation === undefined) return false
		const snapshot = conversation.snapshot()
		const current = (this.#saves.get(id) ?? Promise.resolve())
			.catch(() => undefined)
			.then(() => store.set(snapshot))
		this.#saves.set(id, current)
		try {
			await current
		} finally {
			if (this.#saves.get(id) === current) this.#saves.delete(id)
		}
		return true
	}

	remove(id: string): boolean
	remove(ids: readonly string[]): boolean
	remove(ids: string | readonly string[]): boolean {
		if (isArray(ids)) {
			// Each present id still clears `active` when it was the active conversation.
			return removeEntries(ids, (id) => this.#drop(id))
		}
		return this.#drop(ids)
	}

	clear(): void {
		this.#clearEpoch += 1
		this.#drops.clear()
		this.#conversations.clear()
		// An emptied registry has no active conversation.
		this.#active = undefined
	}

	// Delete one conversation by id; when it was the active one, clear the active pointer (a removed
	// conversation can never stay active).
	#drop(id: string): boolean {
		const removed = this.#conversations.delete(id)
		if (removed) {
			if (this.#opening.has(id)) this.#drops.set(id, (this.#drops.get(id) ?? 0) + 1)
			if (this.#active === id) this.#active = undefined
		}
		return removed
	}
}
