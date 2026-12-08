import { createInMemoryConversationStore } from '@src/core'
import { roundTripJSON } from '@orkestrel/test'
import { requireValue } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import {
	buildConversationSnapshot,
	exerciseConversationStoreDeleteAbsent,
	exerciseConversationStoreDeleteThenAbsent,
	exerciseConversationStoreGetAbsent,
	exerciseConversationStoreRoundTrip,
	CONVERSATION_STORE_ROUND_TRIP_EXPECTATION,
	exerciseConversationStoreTwoIds,
	exerciseConversationStoreUpsert,
	TOOL_SNAPSHOT,
	JUDGMENT_SNAPSHOT,
} from '../../../../setup.js'

// The C-c InMemoryConversationStore — the in-memory default behind the ConversationStoreInterface
// persistence seam (get / set / delete, async, keyed by a snapshot's own id). It persists the
// ConversationSnapshot (the self-contained, pure-JSON conversation state) UNCHANGED. REAL data only
// — a real Conversation's `snapshot()` carrying BOTH messages AND a judgment, NO mocks.

// The shared `ConversationStoreInterface` contract scenarios (round-trip / upsert / delete & absent /
// two-ids-coexist) plus the real `buildConversationSnapshot` fixture both store twins drive live in
// tests/setup.ts, so the scenario + snapshot logic stay in ONE place. `setup.ts` exports
// each scenario as a plain function returning its result (NO `describe` / `it` / `expect` bound in), so
// THIS file registers the battery against the memory factory and asserts on what each scenario
// returns, keeping only its TWIN-SPECIFIC blocks: the JSON driver-swap-parity round-trip and the
// tool-message round-trip. The snapshot and message guards live in
// tests/src/core/conversations/validators.test.ts, beside their module.
describe('InMemoryConversationStore', () => {
	it('persists judgment answers, refusals, and recorded times', async () => {
		const { got } = await exerciseConversationStoreRoundTrip(
			createInMemoryConversationStore,
			async () => JUDGMENT_SNAPSHOT,
		)
		expect(got).toEqual(JUDGMENT_SNAPSHOT)
	})
	describe('set and get round-trip (messages + judgments)', () => {
		it('returns an equal snapshot from set then get (messages + judgments survive)', async () => {
			const { snapshot, got } = await exerciseConversationStoreRoundTrip(
				createInMemoryConversationStore,
				buildConversationSnapshot,
			)
			// The retrieved snapshot deep-equals what was stored (the durable payload survives intact).
			expect(got).toEqual(snapshot)
			// It carries messages AND a judgment (round-trip is non-vacuous).
			expect(got?.messages.map((message) => message.content)).toEqual(
				CONVERSATION_STORE_ROUND_TRIP_EXPECTATION.messages,
			)
			expect(got?.judgments?.map((judgment) => judgment.id)).toEqual(
				CONVERSATION_STORE_ROUND_TRIP_EXPECTATION.judgments,
			)
		})
	})

	describe('upsert (set replaces under the same id)', () => {
		it('replaces an existing snapshot under the same id on set', async () => {
			const { second, got } = await exerciseConversationStoreUpsert(
				createInMemoryConversationStore,
				buildConversationSnapshot,
			)
			expect(got).toEqual(second)
		})
	})

	describe('delete and absent', () => {
		it('returns undefined after set then delete then get', async () => {
			const { before, after } = await exerciseConversationStoreDeleteThenAbsent(
				createInMemoryConversationStore,
				buildConversationSnapshot,
			)
			expect(before).toBeDefined()
			expect(after).toBeUndefined()
		})

		it('ignores deleting an absent id without throwing', async () => {
			await expect(
				exerciseConversationStoreDeleteAbsent(createInMemoryConversationStore),
			).resolves.toBeUndefined()
		})

		it('returns undefined for get of an absent id', async () => {
			expect(
				await exerciseConversationStoreGetAbsent(createInMemoryConversationStore),
			).toBeUndefined()
		})
	})

	describe('two distinct conversation ids', () => {
		it('coexists across two distinct conversation ids without cross-contamination', async () => {
			const { alpha, beta } = await exerciseConversationStoreTwoIds(
				createInMemoryConversationStore,
				buildConversationSnapshot,
			)
			expect(alpha.before).toEqual(alpha.snapshot)
			expect(beta.before).toEqual(beta.snapshot)
			// Dropping one leaves the other intact.
			expect(alpha.after).toBeUndefined()
			expect(beta.after).toEqual(beta.snapshot)
		})
	})
})

describe('InMemoryConversationStore JSON driver-swap parity', () => {
	it('survives JSON.stringify and JSON.parse identically on the retrieved snapshot', async () => {
		// After `set`, the retrieved payload must survive a full JSON round-trip, so it persists
		// unchanged across ANY JSON / SQLite / IndexedDB backend.
		const store = createInMemoryConversationStore()
		const snapshot = await buildConversationSnapshot()

		await store.set(snapshot)
		const got = requireValue(await store.get(snapshot.id))
		// `JSONSafe` maps the all-optional `NoulCriteria` under a judgment to `never`, so the round trip
		// is typed `unknown` here.
		expect(roundTripJSON<unknown>(got)).toEqual(got)
	})
})

describe('InMemoryConversationStore — tool messages with and without call', () => {
	it('round-trips a tool message naming its call beside one saved without call', async () => {
		const { got } = await exerciseConversationStoreRoundTrip(
			createInMemoryConversationStore,
			async () => TOOL_SNAPSHOT,
		)
		expect(got).toEqual(TOOL_SNAPSHOT)
		expect(roundTripJSON<unknown>(got)).toEqual(TOOL_SNAPSHOT)
		expect(got?.messages.at(-1)?.call).toBe('call-oslo')
		expect(got?.messages.find((message) => message.id === 'tool-paris')).not.toHaveProperty('call')
	})
})
