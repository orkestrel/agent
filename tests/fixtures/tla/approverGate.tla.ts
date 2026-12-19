// Model: Approver ask/gate/frame/answer/timeout/abort state machine
// Traces: src/core/agents/Approver.ts:67-336
// Traces: src/core/agents/Agent.ts:1157-1216
//
// Bounds:
// - Single ToolCall lifecycle with optional timeout and optional gate handler

interface ApproverGateState {
	phase: 'idle' | 'gating' | 'waiting' | 'settled'
	missed: boolean
	frameIssued: boolean
	deferredFrameState: 'none' | 'pending' | 'resolvedFrame' | 'resolvedUndefined'
	signalAborted: boolean
	abortListenerAttached: boolean
	hasTimeout: boolean
	timeoutArmed: boolean
	enteredWaiting: boolean
	terminalReason:
		| 'none'
		| 'allow'
		| 'deny'
		| 'throw'
		| 'answered'
		| 'aborted'
		| 'expired'
		| 'missed'
	idleFlip: boolean
}

const state: ApproverGateState = {
	phase: 'idle',
	missed: false,
	frameIssued: false,
	deferredFrameState: 'none',
	signalAborted: false,
	abortListenerAttached: false,
	hasTimeout: false,
	timeoutArmed: false,
	enteredWaiting: false,
	terminalReason: 'none',
	idleFlip: false,
}

function openWaiting(): void {
	if (state.signalAborted) {
		state.phase = 'settled'
		state.terminalReason = 'aborted'
		if (state.deferredFrameState === 'pending') state.deferredFrameState = 'resolvedUndefined'
		return
	}
	state.phase = 'waiting'
	state.enteredWaiting = true
	state.abortListenerAttached = true
	state.timeoutArmed = state.hasTimeout
	if (state.deferredFrameState === 'pending') state.deferredFrameState = 'resolvedFrame'
}

export function frameBeforeAsk(): void {
	if (state.phase !== 'idle' || state.frameIssued) return
	state.missed = true
	state.frameIssued = true
}

export function enterDirect(hasTimeout: boolean, abortInPrepare: boolean): void {
	if (state.phase !== 'idle') return
	if (state.missed) {
		state.phase = 'settled'
		state.terminalReason = 'missed'
		return
	}
	if (state.signalAborted) {
		state.phase = 'settled'
		state.terminalReason = 'aborted'
		return
	}
	state.hasTimeout = hasTimeout
	if (abortInPrepare) state.signalAborted = true
	openWaiting()
}

export function enterGated(hasTimeout: boolean): void {
	if (state.phase !== 'idle') return
	if (state.missed) {
		state.phase = 'settled'
		state.terminalReason = 'missed'
		return
	}
	if (state.signalAborted) {
		state.phase = 'settled'
		state.terminalReason = 'aborted'
		return
	}
	state.hasTimeout = hasTimeout
	state.phase = 'gating'
	state.deferredFrameState = 'pending'
}

export function frameCall(): void {
	if ((state.phase !== 'gating' && state.phase !== 'waiting') || state.frameIssued) return
	state.frameIssued = true
}

export function gateSettle(
	verdict: 'allow' | 'deny' | 'throw' | 'ask',
	abortInParse: boolean,
): void {
	if (state.phase !== 'gating') return
	if (state.signalAborted) {
		state.phase = 'settled'
		state.terminalReason = 'aborted'
		state.deferredFrameState = 'resolvedUndefined'
		return
	}
	if (abortInParse) state.signalAborted = true
	if (verdict === 'allow') {
		state.phase = 'settled'
		state.terminalReason = 'allow'
		state.deferredFrameState = 'resolvedUndefined'
		return
	}
	if (verdict === 'deny' || verdict === 'throw') {
		state.phase = 'settled'
		state.terminalReason = verdict
		state.deferredFrameState = 'resolvedUndefined'
		return
	}
	openWaiting()
}

export function answerHost(): void {
	if (state.phase !== 'waiting') return
	state.phase = 'settled'
	state.abortListenerAttached = false
	state.timeoutArmed = false
	state.terminalReason = 'answered'
}

export function runAbort(): void {
	if (state.signalAborted) return
	state.signalAborted = true
	if (state.phase === 'gating') {
		state.phase = 'settled'
		state.deferredFrameState = 'resolvedUndefined'
		state.terminalReason = 'aborted'
	} else if (state.phase === 'waiting') {
		state.phase = 'settled'
		state.abortListenerAttached = false
		state.timeoutArmed = false
		state.terminalReason = 'aborted'
	}
}

export function timeoutExpire(): void {
	if (state.phase !== 'waiting' || !state.timeoutArmed) return
	state.phase = 'settled'
	state.abortListenerAttached = false
	state.timeoutArmed = false
	state.terminalReason = 'expired'
}

export function terminalStutter(): void {
	if (state.phase === 'settled') {
		state.idleFlip = !state.idleFlip
	}
}

export function noLeakedListenerOrTimerWhenSettled(): boolean {
	if (state.phase !== 'settled') return true
	return !state.abortListenerAttached && !state.timeoutArmed
}

export function noWaitingWhenSignalAborted(): boolean {
	return !(state.phase === 'waiting' && state.signalAborted)
}

export function noAnswerWhileGating(): boolean {
	return state.terminalReason !== 'answered' || state.enteredWaiting
}

export function deferredFrameResolvesOnExit(): boolean {
	return state.phase !== 'settled' || state.deferredFrameState !== 'pending'
}

export function missedNeverWaits(): boolean {
	return !state.missed || !state.enteredWaiting
}
