// Model: Agent.#fail aborts active delegates before releasing #runs
// Traces: src/core/agents/Agent.ts:464-478
// Traces: src/core/agents/Agent.ts:1317-1370
// Traces: src/core/agents/Agent.ts:1411-1486
interface AgentDelegateFailureState {
	parentPhase: 'active' | 'done' | 'failed'
	slotHeld: boolean
	parentAborted: boolean
	delegatePhase: 'idle' | 'active' | 'aborted' | 'done'
}

const state: AgentDelegateFailureState = {
	parentPhase: 'active',
	slotHeld: true,
	parentAborted: false,
	delegatePhase: 'idle',
}

export function startDelegate(): void {
	if (state.parentPhase !== 'active' || !state.slotHeld || state.delegatePhase !== 'idle') return
	state.delegatePhase = 'active'
}

export function failParent(): void {
	if (state.parentPhase !== 'active') return
	state.parentAborted = true
	state.slotHeld = false
	state.parentPhase = 'failed'
}

export function finishParent(): void {
	if (state.parentPhase !== 'active' || state.delegatePhase === 'active') return
	state.slotHeld = false
	state.parentPhase = 'done'
}

export function observeParentAbort(): void {
	if (!state.parentAborted || state.delegatePhase !== 'active') return
	state.delegatePhase = 'aborted'
}

export function finishDelegate(): void {
	if (state.delegatePhase !== 'active' || state.parentAborted) return
	state.delegatePhase = 'done'
}

export function failedParentAbortsDelegate(): boolean {
	return state.parentPhase !== 'failed' || state.parentAborted
}
