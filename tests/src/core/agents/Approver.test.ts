import type { APPROVER_OPTION_KEYS, ApproverOptions, AuthorityDecision } from '@src/core'
import {
	CANARY_SENTINELS,
	buildOptionDoors,
	createToolCall,
	readDoorRefusal,
} from '../../../setup.js'
import { getEventListeners } from 'node:events'
import { isContractError } from '@orkestrel/contract'
import { captureError, createRecorder, invokeUnchecked, waitForDelay } from '@orkestrel/test'
import { MAX_TIMEOUT_MS } from '@orkestrel/timeout'
import { describe, expect, expectTypeOf, it } from 'vitest'
import { AUTHORITY_NOTES, Approver, createApprover, isAgentError } from '@src/core'

// The approver in isolation: the bound handler, the ask registry keyed by the call object, the
// minted id, the frame members, strict approval, the missed mark, and the run-signal cleanup. The
// approver wired into a run is covered in Agent.test.ts.

describe('Approver', () => {
	const decision: AuthorityDecision = { zone: 'files', verdict: 'ask', reason: 'needs a look' }

	it('returns one bound ask on every read', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write', arguments: { path: 'a.txt' } })

		expect(approver.ask).toBe(approver.ask)
		const pending = Reflect.apply(approver.ask, undefined, [{ call }, decision, controller.signal])

		expect(approver.frame(call)).toBeDefined()
		controller.abort()
		expect(await pending).toBe(false)
	})

	it('registers an ask before it suspends', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write', arguments: { path: 'a.txt' } })

		const pending = approver.ask({ call }, decision, controller.signal)

		expect(approver.frame(call)).toMatchObject({ category: 'ask', name: 'write' })
		controller.abort()
		expect(await pending).toBe(false)
	})

	it('frames name, zone, and arguments only', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({
			id: 'c7',
			name: 'write',
			arguments: { path: 'a.txt', mode: 'w' },
		})

		const pending = approver.ask({ call }, decision, controller.signal)
		const frame = approver.frame(call)

		expect(Object.keys(frame ?? {}).toSorted()).toEqual([
			'arguments',
			'category',
			'id',
			'name',
			'zone',
		])
		expect(frame).toMatchObject({
			category: 'ask',
			name: 'write',
			zone: 'files',
			arguments: '{"mode":"w","path":"a.txt"}',
		})
		controller.abort()
		expect(await pending).toBe(false)
	})

	it('mints an id apart from the call id', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const first = createToolCall({ id: 'c1', name: 'write' })
		const second = createToolCall({ id: 'c1', name: 'write' })

		const pending = [
			approver.ask({ call: first }, decision, controller.signal),
			approver.ask({ call: second }, decision, controller.signal),
		]
		const ids = [first, second].map((call) => {
			const frame = approver.frame(call)
			return frame !== undefined && !(frame instanceof Promise) && frame.category === 'ask'
				? frame.id
				: undefined
		})

		expect(new Set(ids).size).toBe(2)
		expect(ids).not.toContain('c1')
		expect(ids).not.toContain(undefined)
		controller.abort()
		expect(await Promise.all(pending)).toEqual([false, false])
	})

	it('approves only on approved true', async () => {
		const approver = new Approver()
		const signal = new AbortController().signal

		for (const approved of ['true', 1, null, true]) {
			const call = createToolCall({ name: 'write' })
			const pending = approver.ask({ call }, decision, signal)
			const frame = await approver.frame(call)
			const id = frame?.category === 'ask' ? frame.id : ''

			expect(Reflect.apply(approver.answer, approver, [{ id, approved }])).toBe(true)
			expect(await pending).toBe(approved === true)
		}
	})

	it('answers false for an unknown id', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write' })

		const pending = approver.ask({ call }, decision, controller.signal)

		expect(approver.answer({ id: 'unknown', approved: true })).toBe(false)
		expect(approver.frame(call)).toBeDefined()
		controller.abort()
		expect(await pending).toBe(false)
	})

	it('refuses a second answer to one id', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const first = createToolCall({ id: 'c1', name: 'write' })
		const second = createToolCall({ id: 'c2', name: 'write' })

		const settled = approver.ask({ call: first }, decision, controller.signal)
		const frame = await approver.frame(first)
		const id = frame?.category === 'ask' ? frame.id : ''
		expect(approver.answer({ id, approved: true })).toBe(true)
		expect(approver.answer({ id, approved: true })).toBe(false)
		expect(await settled).toBe(true)
		const waiting = approver.ask({ call: second }, decision, controller.signal)

		expect(approver.answer({ id, approved: true })).toBe(false)
		expect(approver.frame(second)).toBeDefined()
		controller.abort()
		expect(await waiting).toBe(false)
	})

	it('settles to the call the page saw', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const first = createToolCall({ id: 'c1', name: 'write', arguments: { path: 'a.txt' } })
		const second = createToolCall({ id: 'c2', name: 'write', arguments: { path: 'b.txt' } })

		const waiting = approver.ask({ call: first }, decision, controller.signal)
		const answered = approver.ask({ call: second }, decision, controller.signal)
		const frame = await approver.frame(second)
		const id = frame?.category === 'ask' ? frame.id : ''

		expect(approver.answer({ id, approved: true })).toBe(true)
		expect(await answered).toBe(true)
		expect(approver.frame(first)).toMatchObject({ arguments: '{"path":"a.txt"}' })
		controller.abort()
		expect(await waiting).toBe(false)
	})

	it('refuses an ask after a missed frame', async () => {
		const approver = new Approver()
		const call = createToolCall({ name: 'write' })

		expect(approver.frame(call)).toBeUndefined()
		const error = await Promise.resolve(
			approver.ask({ call }, decision, new AbortController().signal),
		).then(
			() => undefined,
			(reason: unknown) => reason,
		)

		expect(isAgentError(error) && error.code).toBe('APPROVER')
	})

	it('refuses a second ask for one call', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write' })

		const waiting = approver.ask({ call }, decision, controller.signal)
		const error = await Promise.resolve(approver.ask({ call }, decision, controller.signal)).then(
			() => undefined,
			(reason: unknown) => reason,
		)

		expect(isAgentError(error) && error.code).toBe('APPROVER')
		expect(approver.frame(call)).toBeDefined()
		controller.abort()
		expect(await waiting).toBe(false)
	})

	it('drops the ask when the run aborts', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write' })

		const pending = approver.ask({ call }, decision, controller.signal)
		const frame = await approver.frame(call)
		controller.abort()

		expect(await pending).toBe(false)
		expect(frame?.category === 'ask' && approver.answer({ id: frame.id, approved: true })).toBe(
			false,
		)
		expect(getEventListeners(controller.signal, 'abort')).toEqual([])
	})

	it('releases the run signal on an answer', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write' })

		const pending = approver.ask({ call }, decision, controller.signal)
		const frame = await approver.frame(call)
		expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1)
		expect(frame?.category === 'ask' && approver.answer({ id: frame.id, approved: true })).toBe(
			true,
		)

		expect(await pending).toBe(true)
		expect(controller.signal.aborted).toBe(false)
		expect(getEventListeners(controller.signal, 'abort')).toEqual([])
	})

	it('resolves false on an aborted signal', async () => {
		const approver = new Approver()
		const call = createToolCall({ name: 'write' })

		expect(await approver.ask({ call }, decision, AbortSignal.abort())).toBe(false)
		expect(approver.frame(call)).toBeUndefined()
	})

	it('refuses arguments it cannot render', async () => {
		const approver = new Approver()
		const cyclic: Record<string, unknown> = { path: 'a.txt' }
		cyclic.self = cyclic
		const unreadable = new Proxy(
			{ path: 'a.txt' },
			{
				get() {
					throw new Error('unreadable path')
				},
			},
		)

		for (const args of [cyclic, unreadable]) {
			const call = createToolCall({ name: 'write', arguments: args })
			const error = await Promise.resolve(
				approver.ask({ call }, decision, new AbortController().signal),
			).then(
				() => undefined,
				(reason: unknown) => reason,
			)

			expect(isAgentError(error) && error.code).toBe('APPROVER')
			expect(approver.frame(call)).toBeUndefined()
		}
	})

	it('encodes the call name in a refusal', async () => {
		const approver = new Approver()
		const controller = new AbortController()
		const name = `${CANARY_SENTINELS.name}\n"${'x'.repeat(80)}`
		const call = createToolCall({ name })

		const waiting = approver.ask({ call }, decision, controller.signal)
		const error = await Promise.resolve(approver.ask({ call }, decision, controller.signal)).then(
			() => undefined,
			(reason: unknown) => reason,
		)

		expect(isAgentError(error) && error.code).toBe('APPROVER')
		const message = error instanceof Error ? error.message : ''
		expect(message).toContain(CANARY_SENTINELS.name)
		expect(message).not.toContain('\n')
		expect(message).not.toContain(name)
		controller.abort()
		expect(await waiting).toBe(false)
	})

	it('refuses invalid timeout options and non-function gate handlers', () => {
		for (const bad of [-1, 1.5, Number.NaN, MAX_TIMEOUT_MS + 1, '100', null]) {
			const error = captureError(() =>
				invokeUnchecked(undefined, createApprover, [{ timeout: bad }]),
			)
			expect(isContractError(error) ? error.code : undefined).toBe('range')
		}
		expect(invokeUnchecked(undefined, createApprover, [{ timeout: undefined }])).toBeDefined()
		expect(createApprover({})).toBeDefined()
		expect(createApprover({ timeout: 0 })).toBeDefined()
		const approver = new Approver()
		const badGate = captureError(() => invokeUnchecked(approver, approver.gate, ['not-a-fn']))
		expect(isContractError(badGate) ? badGate.code : undefined).toBe('placement')
	})

	it('expires an unanswered waiting ask after timeout without aborting the run signal and cleans up listeners', async () => {
		const approver = createApprover({ timeout: 25 })
		const controller = new AbortController()
		const call = createToolCall({ name: 'write', arguments: { path: 'a.txt' } })

		const pending = approver.ask({ call }, decision, controller.signal)
		const frame = await approver.frame(call)
		const outcome = await pending

		expect(outcome).toEqual({
			approved: false,
			note: AUTHORITY_NOTES.expired,
			reason: 'approval timed out',
		})
		expect(controller.signal.aborted).toBe(false)
		expect(frame?.category === 'ask' && approver.answer({ id: frame.id, approved: true })).toBe(
			false,
		)
		expect(getEventListeners(controller.signal, 'abort')).toEqual([])
	})

	it('clears the per-ask timeout cleanly when answered or aborted before expiry', async () => {
		const approver = createApprover({ timeout: 40 })
		const firstController = new AbortController()
		const firstCall = createToolCall({ id: 'c1', name: 'write' })
		const firstPending = approver.ask({ call: firstCall }, decision, firstController.signal)
		const firstFrame = await approver.frame(firstCall)
		expect(
			firstFrame?.category === 'ask' && approver.answer({ id: firstFrame.id, approved: true }),
		).toBe(true)
		expect(await firstPending).toBe(true)
		expect(getEventListeners(firstController.signal, 'abort')).toEqual([])

		const secondController = new AbortController()
		const secondCall = createToolCall({ id: 'c2', name: 'write' })
		const secondPending = approver.ask({ call: secondCall }, decision, secondController.signal)
		secondController.abort('cancelled')
		expect(await secondPending).toBe(false)
		expect(getEventListeners(secondController.signal, 'abort')).toEqual([])
	})

	it('reserves a gating slot synchronously, ignores answers while gating, arms timeout only on ask, and releases the frame in place', async () => {
		const approver = createApprover({ timeout: 50 })
		const controller = new AbortController()
		const call = createToolCall({ name: 'write', arguments: { path: 'a.txt' } })
		const gateRelease = Promise.withResolvers<void>()
		const ticketIds = createRecorder<[string]>()
		const gated = approver.gate(async (_context, _decision, ticket) => {
			ticketIds.handler(ticket.id)
			await gateRelease.promise
			return { verdict: 'ask' }
		})

		const pending = gated({ call }, decision, controller.signal)
		const framePromise = approver.frame(call)
		expect(framePromise).toBeInstanceOf(Promise)
		// Hold the gate longer than `timeout` (70ms > 50ms) to prove gate time does not consume approval time.
		await waitForDelay(70)
		// An answer targeting the minted ticket id while still gating must be ignored.
		expect(approver.answer({ id: ticketIds.calls[0]?.[0] ?? '', approved: true })).toBe(false)
		gateRelease.resolve()
		const frame = await framePromise
		expect(frame).toMatchObject({
			category: 'ask',
			id: ticketIds.calls[0]?.[0],
			name: 'write',
			zone: 'files',
			arguments: '{"path":"a.txt"}',
		})
		// Answering immediately after `'ask'` opens settles to `true` before the newly armed 50ms timeout.
		expect(frame?.category === 'ask' && approver.answer({ id: frame.id, approved: true })).toBe(
			true,
		)
		expect(await pending).toBe(true)
	})

	it('resolves frame to undefined without emitting an ask on gate allow, gate deny, throw, invalid return, and run abort', async () => {
		const approver = createApprover()
		const controller = new AbortController()

		// Gate allow
		const allowCall = createToolCall({ id: 'a1', name: 'write' })
		const allowGate = approver.gate(async () => ({ verdict: 'allow' }))
		const allowPending = allowGate({ call: allowCall }, decision, controller.signal)
		expect(await approver.frame(allowCall)).toBeUndefined()
		expect(await allowPending).toEqual({ approved: true })

		// Gate deny with note and reason
		const denyCall = createToolCall({ id: 'd1', name: 'write' })
		const denyGate = approver.gate(async () => ({
			verdict: 'deny',
			note: 'Not saved: locked.',
			reason: 'locked',
		}))
		const denyPending = denyGate({ call: denyCall }, decision, controller.signal)
		expect(await approver.frame(denyCall)).toBeUndefined()
		expect(await denyPending).toEqual({
			approved: false,
			note: 'Not saved: locked.',
			reason: 'locked',
		})

		// Gate throw resolves frame to undefined and rejects ask
		const boom = new Error('db offline')
		const throwCall = createToolCall({ id: 't1', name: 'write' })
		const throwGate = approver.gate(async () => {
			throw boom
		})
		const throwPending = throwGate({ call: throwCall }, decision, controller.signal)
		const throwFrame = approver.frame(throwCall)
		const caughtThrow = await Promise.resolve(throwPending).then(
			() => undefined,
			(error: unknown) => error,
		)
		expect(await throwFrame).toBeUndefined()
		expect(caughtThrow).toBe(boom)

		// Invalid gate returns fail closed with APPROVER error and resolve frame to undefined
		for (const bad of [
			{ verdict: 'maybe' },
			{ verdict: 'ask', note: 'extra' },
			{ verdict: 'allow', extra: 1 },
			{ verdict: 'deny', note: '' },
			{ verdict: 'deny', note: '   ' },
			{ verdict: 'deny', reason: 42 },
			{ verdict: 'deny', extra: 1 },
			null,
		]) {
			const badCall = createToolCall({ name: 'write' })
			const badGate = approver.gate(() => invokeUnchecked(undefined, () => bad, []))
			const badPending = badGate({ call: badCall }, decision, controller.signal)
			const badFrame = approver.frame(badCall)
			const badError = await Promise.resolve(badPending).then(
				() => undefined,
				(error: unknown) => error,
			)
			expect(await badFrame).toBeUndefined()
			expect(isAgentError(badError) ? badError.code : undefined).toBe('APPROVER')
		}

		// Run signal abort while gate is pending resolves frame to undefined and returns false
		const abortController = new AbortController()
		const abortCall = createToolCall({ id: 'ab1', name: 'write' })
		const never = Promise.withResolvers<{ readonly verdict: 'ask' }>()
		const abortGate = approver.gate(() => never.promise)
		const abortPending = abortGate({ call: abortCall }, decision, abortController.signal)
		const abortFrame = approver.frame(abortCall)
		abortController.abort('stop')
		expect(await abortFrame).toBeUndefined()
		expect(await abortPending).toBe(false)

		// Missed frame before gate still fails closed with APPROVER without entering handler
		const entered = createRecorder<[]>()
		const missedCall = createToolCall({ id: 'm1', name: 'write' })
		expect(approver.frame(missedCall)).toBeUndefined()
		const missedGate = approver.gate(async () => {
			entered.handler()
			return { verdict: 'ask' }
		})
		const missedError = await Promise.resolve(
			missedGate({ call: missedCall }, decision, controller.signal),
		).then(
			() => undefined,
			(error: unknown) => error,
		)
		expect(isAgentError(missedError) ? missedError.code : undefined).toBe('APPROVER')
		expect(entered.count).toBe(0)
	})

	it('resolves false without waiting or leaking listeners when call arguments abort synchronously', async () => {
		const approver = createApprover()
		const controller = new AbortController()
		const call = createToolCall({
			name: 'write',
			arguments: {
				get path() {
					controller.abort('mid-prepare')
					return 'a.txt'
				},
			},
		})

		const pending = approver.ask({ call }, decision, controller.signal)
		const frame = approver.frame(call)
		// Bound the race so a regression that leaks the waiting ask fails fast instead of timing out.
		const outcome = await Promise.race([pending, waitForDelay(50).then(() => 'hung')])

		expect(frame).toBeUndefined()
		expect(outcome).toBe(false)
		expect(getEventListeners(controller.signal, 'abort')).toEqual([])
	})

	it('resolves false without registering or invoking the handler when call arguments abort synchronously during a gate', async () => {
		const approver = createApprover()
		const controller = new AbortController()
		const entered = createRecorder<[]>()
		const call = createToolCall({
			name: 'write',
			arguments: {
				get path() {
					controller.abort('mid-prepare')
					return 'a.txt'
				},
			},
		})
		const gated = approver.gate(async () => {
			entered.handler()
			return { verdict: 'ask' }
		})

		const pending = gated({ call }, decision, controller.signal)
		const frame = approver.frame(call)

		expect(frame).toBeUndefined()
		expect(await pending).toBe(false)
		expect(entered.count).toBe(0)
		expect(getEventListeners(controller.signal, 'abort')).toEqual([])
	})

	it('resolves false and an undefined frame without waiting or leaking listeners when a gate result getter aborts synchronously', async () => {
		const approver = createApprover()
		const controller = new AbortController()
		const call = createToolCall({ name: 'write', arguments: { path: 'a.txt' } })
		const gated = approver.gate(async () => ({
			get verdict(): 'ask' {
				controller.abort('mid-parse')
				return 'ask'
			},
		}))

		const pending = gated({ call }, decision, controller.signal)
		const frame = await approver.frame(call)
		// Bound the race so a regression that leaks the waiting ask fails fast instead of timing out.
		const outcome = await Promise.race([pending, waitForDelay(50).then(() => 'hung')])

		expect(frame).toBeUndefined()
		expect(outcome).toBe(false)
		expect(getEventListeners(controller.signal, 'abort')).toEqual([])
	})
})

describe('Approver — the census door refuses a member its type does not declare', () => {
	it.each(
		buildOptionDoors().filter(
			(door) => door.owner === 'Approver' && ['ApproverOptions'].includes(door.shape),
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
			Exclude<keyof ApproverOptions, (typeof APPROVER_OPTION_KEYS)[number]>
		>().toEqualTypeOf<never>()
		expectTypeOf<
			Exclude<(typeof APPROVER_OPTION_KEYS)[number], keyof ApproverOptions>
		>().toEqualTypeOf<never>()
	})
})
