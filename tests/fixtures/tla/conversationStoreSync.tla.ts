// Model: ConversationManager per-id save serialization and open clear/remove epoch guard
// Traces: src/core/conversations/ConversationManager.ts:119-167
// Traces: src/core/conversations/ConversationManager.ts:169-184
// Traces: src/core/conversations/ConversationManager.ts:196-202
// Traces: src/core/conversations/ConversationManager.ts:206-213
interface ConversationStoreSyncState {
	registryState: 'absent' | 'live' | 'removed' | 'cleared'
	storeVersion: 0 | 1 | 2
	saveFirstPhase: 'idle' | 'writing' | 'written'
	saveSecondPhase: 'idle' | 'queued' | 'written'
	openPhase: 'idle' | 'reading' | 'hydrated' | 'discarded'
	clearEpoch: 0 | 1
	openClearEpoch: 0 | 1
	dropEpoch: 0 | 1
	openDropEpoch: 0 | 1
}

const state: ConversationStoreSyncState = {
	registryState: 'live',
	storeVersion: 0,
	saveFirstPhase: 'idle',
	saveSecondPhase: 'idle',
	openPhase: 'idle',
	clearEpoch: 0,
	openClearEpoch: 0,
	dropEpoch: 0,
	openDropEpoch: 0,
}

export function beginFirstSave(): void {
	if (state.registryState !== 'live' || state.saveFirstPhase !== 'idle') return
	state.saveFirstPhase = 'writing'
}

export function queueSecondSave(): void {
	if (state.saveFirstPhase !== 'writing' || state.saveSecondPhase !== 'idle') return
	state.saveSecondPhase = 'queued'
}

export function commitFirstSave(): void {
	if (state.saveFirstPhase !== 'writing') return
	state.storeVersion = 1
	state.saveFirstPhase = 'written'
}

export function commitSecondSave(): void {
	if (state.saveSecondPhase !== 'queued') return
	if (state.saveFirstPhase === 'writing') return
	state.storeVersion = 2
	state.saveSecondPhase = 'written'
}

export function beginOpen(): void {
	if (state.openPhase !== 'idle') return
	state.openClearEpoch = state.clearEpoch
	state.openDropEpoch = state.dropEpoch
	state.openPhase = 'reading'
}

export function clearRegistry(): void {
	if (state.clearEpoch !== 0) return
	state.clearEpoch = 1
	state.registryState = 'cleared'
}

export function dropConversation(): void {
	if (state.dropEpoch !== 0 || state.registryState !== 'live') return
	state.dropEpoch = 1
	state.registryState = 'removed'
}

export function finishOpen(): void {
	if (state.openPhase !== 'reading') return
	if (state.clearEpoch !== state.openClearEpoch || state.dropEpoch !== state.openDropEpoch) {
		state.openPhase = 'discarded'
		return
	}
	state.openPhase = 'hydrated'
	state.registryState = 'live'
}

export function latestSaveNeverReverted(): boolean {
	return !(state.saveSecondPhase === 'written' && state.storeVersion === 1)
}

export function staleOpenNeverHydrates(): boolean {
	return !(
		state.openPhase === 'hydrated' &&
		state.registryState === 'live' &&
		(state.clearEpoch !== state.openClearEpoch || state.dropEpoch !== state.openDropEpoch)
	)
}
