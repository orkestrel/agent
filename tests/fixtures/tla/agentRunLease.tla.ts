// Model: Agent overlapping #runs mutual exclusion, abort/early-break teardown, and Channel park/wake
// Traces: src/core/agents/Agent.ts:204-210
// Traces: src/core/agents/Agent.ts:291-530
// Traces: src/core/agents/Channel.ts:44-93
// Contract boundary: src/core/agents/Channel.ts:22-23 (return() while drain is parked waits for next push, close, or fail)
//
// Bounds:
// - 2 execution slots (first, second) over 2 conversations (first, second) and 2 budgets (first, second)
// - MAX_PUSH = 2 on the first slot channel

const MAX_PUSH = 2

interface AgentRunLeaseState {
	firstPhase: 'idle' | 'active' | 'done' | 'error'
	firstConversation: 'none' | 'first' | 'second'
	firstBudget: 'none' | 'first' | 'second'
	firstAborted: boolean
	firstTimeoutArmed: boolean
	secondPhase: 'idle' | 'active' | 'done' | 'error'
	secondConversation: 'none' | 'first' | 'second'
	secondBudget: 'none' | 'first' | 'second'
	secondAborted: boolean
	secondTimeoutArmed: boolean
	activeCount: number
	channelBuffered: number
	channelPushed: number
	channelTaken: number
	channelParked: boolean
	channelClosed: boolean
	channelFailed: boolean
	channelConsumer: 'open' | 'broken'
}

const state: AgentRunLeaseState = {
	firstPhase: 'idle',
	firstConversation: 'none',
	firstBudget: 'none',
	firstAborted: false,
	firstTimeoutArmed: false,
	secondPhase: 'idle',
	secondConversation: 'none',
	secondBudget: 'none',
	secondAborted: false,
	secondTimeoutArmed: false,
	activeCount: 0,
	channelBuffered: 0,
	channelPushed: 0,
	channelTaken: 0,
	channelParked: false,
	channelClosed: false,
	channelFailed: false,
	channelConsumer: 'open',
}

function conflictsWith(
	otherPhase: 'idle' | 'active' | 'done' | 'error',
	otherConversation: 'none' | 'first' | 'second',
	otherBudget: 'none' | 'first' | 'second',
	conversation: 'first' | 'second',
	budget: 'first' | 'second',
): boolean {
	if (otherPhase !== 'active') return false
	return otherConversation === conversation || otherBudget === budget
}

function settleFirst(outcome: 'done' | 'error'): void {
	state.firstTimeoutArmed = false
	state.activeCount -= 1
	state.firstPhase = outcome
	state.firstConversation = 'none'
	state.firstBudget = 'none'
	state.channelClosed = true
	if (outcome === 'error') state.channelFailed = true
	state.channelParked = false
}

function settleSecond(outcome: 'done' | 'error'): void {
	state.secondTimeoutArmed = false
	state.activeCount -= 1
	state.secondPhase = outcome
	state.secondConversation = 'none'
	state.secondBudget = 'none'
}

export function startFirst(conversation: 'first' | 'second', budget: 'first' | 'second'): void {
	if (state.firstPhase !== 'idle') return
	if (
		conflictsWith(
			state.secondPhase,
			state.secondConversation,
			state.secondBudget,
			conversation,
			budget,
		)
	) {
		return
	}
	state.firstPhase = 'active'
	state.firstConversation = conversation
	state.firstBudget = budget
	state.firstTimeoutArmed = true
	state.activeCount += 1
}

export function startSecond(conversation: 'first' | 'second', budget: 'first' | 'second'): void {
	if (state.secondPhase !== 'idle') return
	if (
		conflictsWith(
			state.firstPhase,
			state.firstConversation,
			state.firstBudget,
			conversation,
			budget,
		)
	) {
		return
	}
	state.secondPhase = 'active'
	state.secondConversation = conversation
	state.secondBudget = budget
	state.secondTimeoutArmed = true
	state.activeCount += 1
}

export function abortFirst(): void {
	if (state.firstPhase !== 'active' || state.firstAborted) return
	state.firstAborted = true
}

export function abortSecond(): void {
	if (state.secondPhase !== 'active' || state.secondAborted) return
	state.secondAborted = true
}

export function abortAll(): void {
	if (state.firstPhase === 'active') state.firstAborted = true
	if (state.secondPhase === 'active') state.secondAborted = true
}

export function pushFirstChunk(): void {
	if (state.firstPhase !== 'active' || state.channelClosed || state.channelPushed >= MAX_PUSH) {
		return
	}
	state.channelPushed += 1
	state.channelBuffered += 1
	state.channelParked = false
}

export function parkFirstDrain(): void {
	if (
		state.firstPhase !== 'active' ||
		state.channelBuffered > 0 ||
		state.channelClosed ||
		state.channelFailed
	) {
		return
	}
	state.channelParked = true
}

export function takeFirstChunk(): void {
	if (state.channelBuffered <= 0) return
	state.channelBuffered -= 1
	state.channelTaken += 1
	state.channelParked = false
}

export function breakFirstConsumer(): void {
	if (state.firstPhase !== 'active' || state.channelConsumer === 'broken') return
	state.channelConsumer = 'broken'
	state.firstAborted = true
}

export function finishFirst(): void {
	if (state.firstPhase !== 'active') return
	settleFirst('done')
}

export function failFirst(): void {
	if (state.firstPhase !== 'active') return
	settleFirst('error')
}

export function finishSecond(): void {
	if (state.secondPhase !== 'active') return
	settleSecond('done')
}

export function failSecond(): void {
	if (state.secondPhase !== 'active') return
	settleSecond('error')
}

export function conversationAndBudgetExclusive(): boolean {
	if (state.firstPhase !== 'active' || state.secondPhase !== 'active') return true
	return (
		state.firstConversation !== state.secondConversation && state.firstBudget !== state.secondBudget
	)
}

export function activeCountMatchesLiveSlots(): boolean {
	const live = (state.firstPhase === 'active' ? 1 : 0) + (state.secondPhase === 'active' ? 1 : 0)
	return state.activeCount === live
}

export function timeoutClearedWhenSettled(): boolean {
	const firstClear = state.firstPhase === 'active' || !state.firstTimeoutArmed
	const secondClear = state.secondPhase === 'active' || !state.secondTimeoutArmed
	return firstClear && secondClear
}

export function channelConservationAndNoLostWakeup(): boolean {
	if (state.channelPushed !== state.channelBuffered + state.channelTaken) return false
	if (
		state.channelParked &&
		(state.channelBuffered > 0 || state.channelClosed || state.channelFailed)
	) {
		return false
	}
	return true
}

export function earlyBreakAbortsExecution(): boolean {
	return state.channelConsumer !== 'broken' || state.firstAborted || state.firstPhase !== 'active'
}
