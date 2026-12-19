// Model: AgentProvider.stream and readChunks lease cleanup across abort, timeout, throw, and early return
// Traces: src/core/providers/AgentProvider.ts:179-265
// Traces: src/core/providers/helpers.ts:202-249
// Traces: src/core/providers/helpers.ts:365-390
// Contract boundary: src/core/agents/Agent.ts:1503-1536 (Agent.#provide calls generator.return only on invalid delta; createTokenMeter.charge never throws on exhaustion)
//
// Bounds:
// - MAX_REQUESTS = 2
// - MAX_CHUNKS = 2

const MAX_REQUESTS = 2
const MAX_CHUNKS = 2

interface ProviderStreamLeaseState {
	phase: 'idle' | 'requesting' | 'arming' | 'reading' | 'yielded' | 'done' | 'aborted' | 'failed'
	requestsStarted: number
	chunksRead: number
	timeoutActive: boolean
	parserActive: boolean
	readerLocks: number
	abortListenerActive: boolean
	combinedAborted: boolean
	partialObserved: boolean
	successAfterAbort: boolean
}

const state: ProviderStreamLeaseState = {
	phase: 'idle',
	requestsStarted: 0,
	chunksRead: 0,
	timeoutActive: false,
	parserActive: false,
	readerLocks: 0,
	abortListenerActive: false,
	combinedAborted: false,
	partialObserved: false,
	successAfterAbort: false,
}

function finishCleanup(outcome: 'done' | 'aborted' | 'failed'): void {
	if (outcome === 'done' && state.combinedAborted) state.successAfterAbort = true
	if (outcome === 'aborted') state.partialObserved = state.chunksRead > 0
	state.abortListenerActive = false
	if (state.readerLocks > 0) state.readerLocks -= 1
	state.parserActive = false
	state.timeoutActive = false
	state.phase = outcome
}

export function startStream(preAborted: boolean): void {
	if (state.phase !== 'idle' || state.requestsStarted >= MAX_REQUESTS) return
	state.requestsStarted += 1
	if (preAborted) {
		state.combinedAborted = true
		state.phase = 'aborted'
		return
	}
	state.timeoutActive = true
	state.parserActive = true
	state.phase = 'requesting'
}

export function responseReady(): void {
	if (state.phase !== 'requesting') return
	if (state.combinedAborted) {
		finishCleanup('aborted')
		return
	}
	state.readerLocks += 1
	state.phase = 'arming'
}

export function armAbortComplete(): void {
	if (state.phase !== 'arming') return
	if (state.combinedAborted) {
		finishCleanup('aborted')
		return
	}
	state.abortListenerActive = true
	state.phase = 'reading'
}

export function readChunkAndEmit(): void {
	if (state.phase !== 'reading' || state.chunksRead >= MAX_CHUNKS) return
	if (state.combinedAborted) {
		finishCleanup('aborted')
		return
	}
	state.chunksRead += 1
	state.phase = 'yielded'
}

export function resumeAfterYield(): void {
	if (state.phase !== 'yielded') return
	if (state.combinedAborted) {
		finishCleanup('aborted')
		return
	}
	state.phase = 'reading'
}

export function eofSettle(): void {
	if (state.phase !== 'reading') return
	if (state.combinedAborted) {
		finishCleanup('aborted')
		return
	}
	finishCleanup('done')
}

export function parseOrTransportError(): void {
	if (state.phase !== 'requesting' && state.phase !== 'arming' && state.phase !== 'reading') return
	finishCleanup(state.combinedAborted ? 'aborted' : 'failed')
}

export function fireAbortOrTimeout(): void {
	if (
		(state.phase !== 'requesting' &&
			state.phase !== 'arming' &&
			state.phase !== 'reading' &&
			state.phase !== 'yielded') ||
		state.combinedAborted
	) {
		return
	}
	state.combinedAborted = true
}

export function consumerEarlyReturn(): void {
	if (state.phase !== 'yielded') return
	finishCleanup(state.combinedAborted ? 'aborted' : 'done')
}

export function clearForNextRequest(): void {
	if (
		(state.phase !== 'done' && state.phase !== 'aborted' && state.phase !== 'failed') ||
		state.requestsStarted >= MAX_REQUESTS
	) {
		return
	}
	state.phase = 'idle'
	state.chunksRead = 0
	state.combinedAborted = false
	state.partialObserved = false
	state.successAfterAbort = false
}

export function resourcesReleasedOnExit(): boolean {
	if (state.phase !== 'done' && state.phase !== 'aborted' && state.phase !== 'failed') return true
	return (
		!state.timeoutActive &&
		!state.parserActive &&
		!state.abortListenerActive &&
		state.readerLocks === 0
	)
}

export function resourceBoundsRespected(): boolean {
	return state.readerLocks >= 0 && state.readerLocks <= 1
}

export function noSuccessAfterAbort(): boolean {
	return !state.successAfterAbort
}

export function partialMatchesReadOnAbort(): boolean {
	return state.phase !== 'aborted' || state.partialObserved === state.chunksRead > 0
}
