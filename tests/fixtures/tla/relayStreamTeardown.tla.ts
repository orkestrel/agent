// Model: RelayStream inbound abort, body cancel, pull, and pre-aborted teardown
// Traces: src/core/providers/RelayStream.ts:35-137
// Contract boundary: src/core/providers/RelayStream.ts:21-23 (tests/src/core/providers/RelayStream.test.ts:126-145)
// Contract boundary: src/core/providers/RelayStream.ts:50-61 (tests/src/core/providers/RelayStream.test.ts:307-319)
//
// Bounds:
// - MAX_FRAMES = 2
// - Single RelayStream instance, 1 inbound signal, 1 pull loop

const MAX_FRAMES = 2

interface RelayStreamTeardownState {
	constructed: boolean
	preAborted: boolean
	settled: boolean
	listenerAttached: boolean
	upstreamAborted: boolean
	upstreamReturns: number
	framesEmitted: number
	closedCount: number
	enqueuedAfterSettled: boolean
	pullState: 'idle' | 'inNext' | 'inCatchReturn'
	abortState: 'idle' | 'returning' | 'done'
	idleFlip: boolean
}

const state: RelayStreamTeardownState = {
	constructed: false,
	preAborted: false,
	settled: false,
	listenerAttached: false,
	upstreamAborted: false,
	upstreamReturns: 0,
	framesEmitted: 0,
	closedCount: 0,
	enqueuedAfterSettled: false,
	pullState: 'idle',
	abortState: 'idle',
	idleFlip: false,
}

export function construct(preAborted: boolean): void {
	if (state.constructed) return
	state.constructed = true
	state.preAborted = preAborted
	state.upstreamAborted = preAborted
	state.listenerAttached = !preAborted
}

export function pullStart(): void {
	if (!state.constructed || state.settled || state.pullState !== 'idle' || state.closedCount > 0) {
		return
	}
	state.pullState = 'inNext'
}

export function pullYieldDelta(): void {
	if (state.pullState !== 'inNext' || state.framesEmitted >= MAX_FRAMES) return
	if (state.settled) {
		state.pullState = 'idle'
		return
	}
	if (state.closedCount > 0) {
		state.enqueuedAfterSettled = true
	}
	state.framesEmitted += 1
	state.pullState = 'idle'
}

export function pullFinishDone(): void {
	if (state.pullState !== 'inNext') return
	if (state.settled) {
		state.pullState = 'idle'
		return
	}
	state.settled = true
	state.listenerAttached = false
	state.closedCount += 1
	state.pullState = 'idle'
}

export function pullErrorOrProtocol(): void {
	if (state.pullState !== 'inNext') return
	if (state.settled) {
		state.pullState = 'idle'
		return
	}
	state.settled = true
	state.listenerAttached = false
	state.closedCount += 1
	state.upstreamAborted = true
	state.pullState = 'inCatchReturn'
}

export function pullCatchFinishReturn(): void {
	if (state.pullState !== 'inCatchReturn') return
	state.upstreamReturns += 1
	state.pullState = 'idle'
}

export function inboundAbort(): void {
	if (!state.constructed || state.settled || state.preAborted || state.abortState !== 'idle') return
	state.settled = true
	state.upstreamAborted = true
	state.abortState = 'returning'
}

export function cancelBody(): void {
	if (!state.constructed || state.settled || state.abortState !== 'idle') return
	state.settled = true
	state.upstreamAborted = true
	state.abortState = 'returning'
}

export function abortFinishReturn(): void {
	if (state.abortState !== 'returning') return
	state.upstreamReturns += 1
	state.listenerAttached = false
	state.abortState = 'done'
}

export function discardPreAborted(): void {
	if (
		!state.constructed ||
		!state.preAborted ||
		state.settled ||
		state.pullState !== 'idle' ||
		state.abortState !== 'idle'
	) {
		return
	}
	state.settled = true
}

export function terminalStutter(): void {
	if (
		state.constructed &&
		state.settled &&
		state.pullState === 'idle' &&
		state.abortState !== 'returning'
	) {
		state.idleFlip = !state.idleFlip
	}
}

export function noEnqueueAfterSettled(): boolean {
	return !state.enqueuedAfterSettled
}

export function singleClose(): boolean {
	return state.closedCount <= 1 && !(state.closedCount > 0 && state.abortState !== 'idle')
}

export function listenerReleasedWhenSettled(): boolean {
	if (!state.settled || state.pullState !== 'idle' || state.abortState === 'returning') {
		return true
	}
	return !state.listenerAttached
}

export function upstreamReturnedAtMostOnce(): boolean {
	return state.upstreamReturns <= 1
}

export function upstreamReturnedOnAbortOrError(): boolean {
	if (
		!state.settled ||
		!state.upstreamAborted ||
		state.preAborted ||
		state.pullState !== 'idle' ||
		state.abortState === 'returning'
	) {
		return true
	}
	return state.upstreamReturns === 1
}
