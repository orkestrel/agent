// Model: Funnel live stream start/next error capture vs consumer early return() teardown
// Traces: src/core/funnels/Funnel.ts:424-580
interface FunnelLiveTeardownState {
	streamPhase: 'idle' | 'open' | 'yielded' | 'closed' | 'faulted'
	errorOrigin: 'none' | 'start' | 'next' | 'consumerReturn'
	stageFailureCaught: boolean
	stageFaultEmitted: boolean
	iteratorClosed: boolean
}

const state: FunnelLiveTeardownState = {
	streamPhase: 'idle',
	errorOrigin: 'none',
	stageFailureCaught: false,
	stageFaultEmitted: false,
	iteratorClosed: false,
}

export function startStreamOk(): void {
	if (state.streamPhase !== 'idle') return
	state.streamPhase = 'open'
}

export function startStreamThrow(): void {
	if (state.streamPhase !== 'idle') return
	state.errorOrigin = 'start'
	state.stageFailureCaught = true
	state.streamPhase = 'faulted'
}

export function yieldDelta(): void {
	if (state.streamPhase !== 'open') return
	state.streamPhase = 'yielded'
}

export function resumeNext(): void {
	if (state.streamPhase !== 'yielded') return
	state.streamPhase = 'open'
}

export function nextThrow(): void {
	if (state.streamPhase !== 'open') return
	state.errorOrigin = 'next'
	state.stageFailureCaught = true
	state.iteratorClosed = true
	state.streamPhase = 'faulted'
}

export function consumerReturnOk(): void {
	if (state.streamPhase !== 'yielded' || state.iteratorClosed) return
	state.iteratorClosed = true
	state.streamPhase = 'closed'
}

export function consumerReturnThrow(): void {
	if (state.streamPhase !== 'yielded' || state.iteratorClosed) return
	state.errorOrigin = 'consumerReturn'
	state.iteratorClosed = true
	state.streamPhase = 'closed'
}

export function emitStageFault(): void {
	if (state.errorOrigin === 'none' || state.stageFaultEmitted) return
	if (!state.stageFailureCaught) return
	state.stageFaultEmitted = true
}

export function startThrowCapturesStageFailure(): boolean {
	return state.errorOrigin !== 'start' || state.stageFailureCaught
}

export function consumerReturnNeverEmitsStageFault(): boolean {
	return !(state.errorOrigin === 'consumerReturn' && state.stageFaultEmitted)
}
