import { collectPaced } from '../../../setup.js'
import { describe, expect, it } from 'vitest'
import { Channel } from '@src/core'
import { collect, createRecorder, waitForCondition, waitForDelay } from '@orkestrel/test'

// These tests pin the SUBTLE write/read decoupling the Agent relies on indirectly: a
// producer (`push` / `close` / `fail`) and its consumers (`drain`) interleave through the
// park without dropping, truncating, duplicating, or re-ordering a chunk — including the
// lost-wakeup case, where a push must wake a consumer already parked on an empty buffer, and
// the concurrent case, where an end must wake every parked consumer. Real async iteration.

describe('Channel — lost-wakeup (park then push)', () => {
	it('delivers a value pushed while a consumer is parked', async () => {
		const channel = new Channel<number>()
		// Start draining BEFORE any push so the iterator parks on an empty buffer.
		const drained = collect(channel.drain())
		// Let the consumer reach its parked await, then push — this is the lost-wakeup case:
		// the push must wake the parked reader and the value must be delivered, not dropped.
		await waitForDelay(10)
		channel.push(1)
		await waitForDelay(10)
		channel.push(2)
		await waitForDelay(10)
		channel.close()
		expect(await drained).toEqual([1, 2])
	})

	it('retains a push that lands between two pulls without losing it', async () => {
		const channel = new Channel<number>()
		const iterator = channel.drain()
		// First pull parks (buffer empty); a push wakes it and resolves with the value.
		const first = iterator.next()
		await waitForDelay(10)
		channel.push(1)
		expect((await first).value).toBe(1)
		// Second pull parks again; the next push between pulls is likewise not lost.
		const second = iterator.next()
		await waitForDelay(10)
		channel.push(2)
		expect((await second).value).toBe(2)
		channel.close()
		expect((await iterator.next()).done).toBe(true)
	})
})

describe('Channel — undefined values', () => {
	it('drains pushed undefined values in FIFO order', async () => {
		const channel = new Channel<number | undefined>()
		channel.push(1)
		channel.push(undefined)
		channel.push(3)
		channel.close()
		expect(await collect(channel.drain())).toStrictEqual([1, undefined, 3])
	})

	it('delivers undefined pushed while a consumer is parked', async () => {
		const channel = new Channel<undefined>()
		const drained = collect(channel.drain())
		await waitForDelay(10)
		channel.push(undefined)
		channel.close()
		expect(await drained).toStrictEqual([undefined])
	})
})

describe('Channel — buffer-before-close (no truncation)', () => {
	it('drains every chunk pushed before close, then ends', async () => {
		const channel = new Channel<number>()
		// Push 3, then close synchronously — all three must yield before `done`.
		channel.push(1)
		channel.push(2)
		channel.push(3)
		channel.close()
		const iterator = channel.drain()
		expect(await collect(iterator)).toEqual([1, 2, 3])
		expect((await iterator.next()).done).toBe(true)
	})

	it('flushes a value buffered before close even when drained late', async () => {
		const channel = new Channel<string>()
		channel.push('a')
		channel.close()
		// The consumer starts AFTER push+close — the buffered value still flushes first,
		// then the iterator returns (close does not discard buffered chunks).
		expect(await collect(channel.drain())).toEqual(['a'])
	})
})

describe('Channel — fail', () => {
	it('throws the recorded error from drain', async () => {
		const channel = new Channel<number>()
		const error = new Error('boom')
		channel.fail(error)
		await expect(collect(channel.drain())).rejects.toBe(error)
	})

	it('yields already-buffered chunks before throwing', async () => {
		const channel = new Channel<number>()
		channel.push(1)
		channel.push(2)
		channel.fail(new Error('late'))
		const iterator = channel.drain()
		await expect(iterator.next()).resolves.toEqual({ done: false, value: 1 })
		await expect(iterator.next()).resolves.toEqual({ done: false, value: 2 })
		await expect(iterator.next()).rejects.toThrow('late')
	})

	it('keeps the FIRST failure — a later fail cannot override it', async () => {
		const channel = new Channel<number>()
		const first = new Error('first')
		channel.fail(first)
		channel.fail(new Error('second'))
		await expect(collect(channel.drain())).rejects.toBe(first)
	})

	it('keeps the recorded failure even when a later close arrives', async () => {
		const channel = new Channel<number>()
		const error = new Error('failed')
		channel.fail(error)
		// A close after a fail does not turn the channel into a clean end — drain still throws.
		channel.close()
		await expect(collect(channel.drain())).rejects.toBe(error)
	})

	it('rejects a reader parked on an empty buffer', async () => {
		const channel = new Channel<number>()
		const error = new Error('parked')
		const drained = collect(channel.drain())
		await waitForDelay()
		channel.fail(error)
		await expect(drained).rejects.toBe(error)
	})
})

describe('Channel — concurrent readers', () => {
	it('ends every reader on close and hands each value to exactly one of them', async () => {
		const channel = new Channel<number>()
		const ended = createRecorder<[readonly number[]]>()
		// Both readers park on the empty buffer before the first push.
		void collect(channel.drain()).then(ended.handler)
		void collect(channel.drain()).then(ended.handler)
		await waitForDelay()
		channel.push(1)
		channel.push(2)
		channel.close()
		await waitForCondition('both concurrent readers end', () => ended.count === 2)
		const delivered = ended.calls.flatMap(([values]) => values)
		expect(delivered.toSorted((left, right) => left - right)).toEqual([1, 2])
	})

	it('rejects every parked reader on fail', async () => {
		const channel = new Channel<number>()
		const error = new Error('shared')
		const rejected = createRecorder<[unknown]>()
		void collect(channel.drain()).catch(rejected.handler)
		void collect(channel.drain()).catch(rejected.handler)
		await waitForDelay()
		channel.fail(error)
		await waitForCondition('both parked readers reject', () => rejected.count === 2)
		expect(rejected.calls).toEqual([[error], [error]])
	})
})

describe('Channel — push after end', () => {
	it('buffers a push after close for the next drain, which yields it and ends', async () => {
		const channel = new Channel<number>()
		channel.push(1)
		channel.close()
		expect(await collect(channel.drain())).toEqual([1])
		// A reader that already ended does not see the late value; a fresh drain does.
		channel.push(2)
		expect(await collect(channel.drain())).toEqual([2])
	})

	it('buffers a push after fail for the next drain, which yields it and then throws', async () => {
		const channel = new Channel<number>()
		const error = new Error('ended')
		channel.fail(error)
		channel.push(3)
		const iterator = channel.drain()
		await expect(iterator.next()).resolves.toEqual({ done: false, value: 3 })
		await expect(iterator.next()).rejects.toBe(error)
	})
})

describe('Channel — FIFO / backpressure', () => {
	it('drains many pre-buffered pushes in FIFO order', async () => {
		const channel = new Channel<number>()
		const inputs = Array.from({ length: 50 }, (_value, index) => index)
		for (const value of inputs) channel.push(value)
		channel.close()
		expect(await collect(channel.drain())).toEqual(inputs)
	})

	it('delivers every chunk in order to a slow consumer awaiting between pulls', async () => {
		const channel = new Channel<number>()
		const inputs = [10, 20, 30, 40]
		// The consumer awaits a delay between each pull while the producer pushes ahead;
		// every chunk must still arrive exactly once, in order (no drop, no reorder).
		const consumer = collectPaced(channel, 5)
		for (const value of inputs) {
			channel.push(value)
			await waitForDelay(2)
		}
		channel.close()
		const seen = await consumer
		expect(seen).toEqual(inputs)
	})

	it('interleaves pushes arriving during slow consumption without loss', async () => {
		const channel = new Channel<number>()
		const consumer = collectPaced(channel, 15)
		channel.push(1)
		await waitForDelay(5)
		channel.push(2)
		channel.push(3)
		await waitForDelay(5)
		channel.push(4)
		channel.close()
		const seen = await consumer
		expect(seen).toEqual([1, 2, 3, 4])
	})
})

describe('Channel — close idempotence & end semantics', () => {
	it('ends once closed and a second close is a harmless no-op', async () => {
		const channel = new Channel<number>()
		channel.push(1)
		channel.close()
		channel.close()
		expect(await collect(channel.drain())).toEqual([1])
	})

	it('ends immediately with no values on a fresh drain after a close', async () => {
		const channel = new Channel<number>()
		channel.close()
		// First drain ends empty; a second, fresh drain also ends empty (closed is sticky).
		expect(await collect(channel.drain())).toEqual([])
		expect(await collect(channel.drain())).toEqual([])
	})

	it('flushes the buffer before ending even when close precedes draining', async () => {
		const channel = new Channel<number>()
		channel.push(7)
		channel.push(8)
		channel.close()
		const iterator = channel.drain()
		expect((await iterator.next()).value).toBe(7)
		expect((await iterator.next()).value).toBe(8)
		expect((await iterator.next()).done).toBe(true)
	})

	it('treats signal with no parked reader as a no-op so a later drain still sees a push', async () => {
		const channel = new Channel<number>()
		// `push` signals with no reader parked yet — the buffer/flags hold the state, so a
		// drain started afterwards reads them without having missed the signal.
		channel.push(99)
		await waitForDelay(10)
		channel.close()
		expect(await collect(channel.drain())).toEqual([99])
	})
})

describe('Channel — partial reads and early return', () => {
	it('settles a parked return after a push', async () => {
		const channel = new Channel<number>()
		const iterator = channel.drain()
		const parked = iterator.next()
		await waitForDelay()
		const returned = iterator.return()
		expect(
			await Promise.race([returned.then(() => 'settled'), waitForDelay(20).then(() => 'parked')]),
		).toBe('parked')
		channel.push(1)
		expect(await parked).toEqual({ done: false, value: 1 })
		expect(await returned).toEqual({ done: true, value: undefined })
		// The returned reader took nothing after it ended, so a fresh reader sees only the later push.
		channel.push(2)
		channel.close()
		expect(await collect(channel.drain())).toEqual([2])
	})

	it('hands each of many values to one reader', async () => {
		const channel = new Channel<number>()
		const left = collect(channel.drain())
		const right = collect(channel.drain())
		await waitForDelay()
		const bursts = Array.from({ length: 20 }, (_burst, index) =>
			Array.from({ length: 15 }, (_value, offset) => index * 15 + offset),
		)
		for (const burst of bursts) {
			for (const value of burst) channel.push(value)
			await waitForDelay()
		}
		// Both readers take every value and park again before the end arrives.
		await waitForDelay()
		channel.close()
		const [leftValues, rightValues] = await Promise.all([left, right])
		const delivered = [...leftValues, ...rightValues]
		expect(delivered.toSorted((one, other) => one - other)).toEqual(bursts.flat())
		expect(delivered).toHaveLength(300)
		expect(leftValues).toEqual(leftValues.toSorted((one, other) => one - other))
		expect(rightValues).toEqual(rightValues.toSorted((one, other) => one - other))
	})

	it('yields the unread rest before close', async () => {
		const channel = new Channel<number>()
		channel.push(1)
		channel.push(2)
		channel.push(3)
		const iterator = channel.drain()
		expect(await iterator.next()).toEqual({ done: false, value: 1 })
		channel.push(4)
		channel.close()
		expect(await collect(iterator)).toEqual([2, 3, 4])
		expect(await collect(channel.drain())).toEqual([])
	})

	it('yields the unread rest before fail', async () => {
		const channel = new Channel<number>()
		const error = new Error('ended')
		channel.push(1)
		channel.push(2)
		channel.push(3)
		const iterator = channel.drain()
		expect(await iterator.next()).toEqual({ done: false, value: 1 })
		channel.push(4)
		channel.fail(error)
		await expect(iterator.next()).resolves.toEqual({ done: false, value: 2 })
		await expect(iterator.next()).resolves.toEqual({ done: false, value: 3 })
		await expect(iterator.next()).resolves.toEqual({ done: false, value: 4 })
		await expect(iterator.next()).rejects.toBe(error)
		await expect(collect(channel.drain())).rejects.toBe(error)
	})
})
