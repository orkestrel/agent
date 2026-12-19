// Model: JudgmentManager version guard, Conversation pending drop, and Classifier refusal guard
// Traces: src/core/conversations/JudgmentManager.ts:72-77
// Traces: src/core/conversations/JudgmentManager.ts:79-83
// Traces: src/core/conversations/JudgmentManager.ts:85-149
// Traces: src/core/conversations/JudgmentManager.ts:153-200
// Traces: src/core/conversations/JudgmentManager.ts:202-210
// Traces: src/core/conversations/JudgmentManager.ts:212-238
// Traces: src/core/conversations/Conversation.ts:73-97
// Traces: src/core/conversations/Conversation.ts:103-105
// Traces: src/core/conversations/Conversation.ts:190-202
// Traces: src/core/conversations/Conversation.ts:204-217
// Traces: src/core/conversations/Conversation.ts:219-231
// Traces: src/core/conversations/Conversation.ts:233-247
// Traces: src/core/ledgers/Classifier.ts:465-555
interface JudgmentRetentionState {
	sourceState: 'present' | 'removed' | 'cleared'
	askPhase: 'idle' | 'inFlight' | 'answered' | 'refused'
	clearVersion: 0 | 1
	askClearVersion: 0 | 1
	idVersion: 0 | 1 | 2
	askIdVersion: 0 | 1 | 2
	storedJudgment: 'none' | 'stale' | 'fresh'
}

const state: JudgmentRetentionState = {
	sourceState: 'present',
	askPhase: 'idle',
	clearVersion: 0,
	askClearVersion: 0,
	idVersion: 0,
	askIdVersion: 0,
	storedJudgment: 'none',
}

export function beginAsk(): void {
	if (state.askPhase !== 'idle' || state.sourceState !== 'present') return
	state.askClearVersion = state.clearVersion
	state.askIdVersion = state.idVersion
	state.askPhase = 'inFlight'
}

export function removeSourceAndJudgment(): void {
	if (state.sourceState !== 'present') return
	state.sourceState = 'removed'
	state.idVersion = state.idVersion === 0 ? 1 : 2
	state.storedJudgment = 'none'
}

export function clearConversation(): void {
	if (state.clearVersion !== 0) return
	state.sourceState = 'cleared'
	state.clearVersion = 1
	state.storedJudgment = 'none'
}

export function addNewerJudgment(): void {
	if (state.idVersion !== 0 || state.sourceState !== 'present') return
	state.idVersion = 1
	state.storedJudgment = 'fresh'
}

export function settleAskAnswer(): void {
	if (state.askPhase !== 'inFlight') return
	if (state.clearVersion !== state.askClearVersion || state.idVersion !== state.askIdVersion) {
		state.askPhase = 'answered'
		return
	}
	state.askPhase = 'answered'
	state.storedJudgment = 'stale'
}

export function settleQuestionRefusal(): void {
	if (state.askPhase !== 'inFlight') return
	if (state.sourceState !== 'present') {
		state.askPhase = 'refused'
		return
	}
	state.askPhase = 'refused'
	state.storedJudgment = 'stale'
}

export function staleAskNeverStored(): boolean {
	return !(
		state.askPhase === 'answered' &&
		state.storedJudgment === 'stale' &&
		(state.sourceState !== 'present' ||
			state.idVersion !== state.askIdVersion ||
			state.clearVersion !== state.askClearVersion)
	)
}

export function refusalRequiresPresentSource(): boolean {
	return !(
		state.askPhase === 'refused' &&
		state.storedJudgment === 'stale' &&
		state.sourceState !== 'present'
	)
}
