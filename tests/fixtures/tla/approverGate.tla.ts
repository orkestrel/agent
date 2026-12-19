// Model: Approver ask/gate/frame/answer/timeout/abort state machine
// Traces: src/core/agents/Approver.ts:111-335
// Traces: src/core/agents/Agent.ts:1158-1217
//
// Bounds:
// - Single ToolCall lifecycle with optional timeout and optional gate handler

interface ApproverGateState {
	phase: 'idle' | 'gating' | 'waiting' | 'settled'
	missed: boolean
	deferredFrameState: 'none' | 'pending' | 'resolvedFrame' | 'resolvedUndefined'
	signalAborted: boolean
	abortListenerAttached: boolean
	hasTimeout: boolean
	timeoutArmed: boolean
	terminalReason:
		| 'none'
		| 'allow'
		| 'deny'
		| 'throw'
		| 'answered'
		| 'aborted'
		| 'expired'
		| 'missed'
}

const state: ApproverGateState = {
	phase: 'idle',
	missed: false,
	deferredFrameState: 'none',
	signalAborted: false,
	abortListenerAttached: false,
	hasTimeout: false,
	timeoutArmed: false,
	terminalReason: 'none',
}

function openWaiting(): void {
	if (state.signalAborted) {
		state.phase = 'settled'
		state.terminalReason = 'aborted'
		if (state.deferredFrameState === 'pending') state.deferredFrameState = 'resolvedUndefined'
		return
	}
	state.phase = 'waiting'
	state.abortListenerAttached = true
	state.timeoutArmed = state.hasTimeout
	if (state.deferredFrameState === 'pending') state.deferredFrameState = 'resolvedFrame'
}

export function frameBeforeAsk(): void {
	if (state.phase !== 'idle' || state.missed) return
	state.missed = true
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
	if (state.phase !== 'waiting' && state.phase !== 'gating') return
	if (state.phase === 'gating') return
	state.phase = 'settled'
	state.abortListenerAttached = false
	state.timeoutArmed = false
	state.terminalReason = 'answered'
}

export function abortSignal(): void {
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

export function noLeakedListenerOrTimerWhenSettled(): boolean {
	if (state.phase !== 'settled') return true
	return !state.abortListenerAttached && !state.timeoutArmed
}

export function noWaitingWhenSignalAborted(): boolean {
	return !(state.phase === 'waiting' && state.signalAborted)
}

export function noAnswerWhileGating(): boolean {
	return !(state.terminalReason === 'answered' && state.deferredFrameState === 'pending')
}

export function deferredFrameResolvesOnExit(): boolean {
	return state.phase !== 'settled' || state.deferredFrameState !== 'pending'
}

export function missedNeverWaits(): boolean {
	return !(state.missed && state.phase === 'waiting')
}
