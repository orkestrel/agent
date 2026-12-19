// Model: Agent overlapping #runs mutual exclusion, abort/early-break teardown, and Channel park/wake
// Traces: src/core/agents/Agent.ts:204-210
// Traces: src/core/agents/Agent.ts:326-529
// Traces: src/core/agents/Channel.ts:37-94
// Contract boundary: src/core/agents/Channel.ts:22-23 (return() while drain is parked waits for next push, close, or fail)
//
// Bounds:
// - 2 run slots (r0, r1) over 2 conversations (c0, c1) and 2 budgets (b0, b1)
// - MAX_PUSH = 2 on r0's channel

const MAX_PUSH = 2

interface AgentRunLeaseState {
	r0Phase: 'idle' | 'running' | 'done' | 'error'
	r0Conv: 'none' | 'c0' | 'c1'
	r0Budget: 'none' | 'b0' | 'b1'
	r0Aborted: boolean
	r0Timeout: boolean
	r1Phase: 'idle' | 'running' | 'done' | 'error'
	r1Conv: 'none' | 'c0' | 'c1'
	r1Budget: 'none' | 'b0' | 'b1'
	r1Aborted: boolean
	r1Timeout: boolean
	activeRuns: number
	chanBuffered: number
	chanPushed: number
	chanTaken: number
	chanParked: boolean
	chanClosed: boolean
	chanFailed: boolean
	consumerBroken: boolean
}

const state: AgentRunLeaseState = {
	r0Phase: 'idle',
	r0Conv: 'none',
	r0Budget: 'none',
	r0Aborted: false,
	r0Timeout: false,
	r1Phase: 'idle',
	r1Conv: 'none',
	r1Budget: 'none',
	r1Aborted: false,
	r1Timeout: false,
	activeRuns: 0,
	chanBuffered: 0,
	chanPushed: 0,
	chanTaken: 0,
	chanParked: false,
	chanClosed: false,
	chanFailed: false,
	consumerBroken: false,
}

function conflictsWith(
	otherPhase: 'idle' | 'running' | 'done' | 'error',
	otherConv: 'none' | 'c0' | 'c1',
	otherBudget: 'none' | 'b0' | 'b1',
	conv: 'c0' | 'c1',
	budget: 'b0' | 'b1',
): boolean {
	if (otherPhase !== 'running') return false
	return otherConv === conv || otherBudget === budget
}

function settleRun0(outcome: 'done' | 'error'): void {
	state.r0Timeout = false
	state.activeRuns -= 1
	state.r0Phase = outcome
	state.r0Conv = 'none'
	state.r0Budget = 'none'
	state.chanClosed = true
	if (outcome === 'error') state.chanFailed = true
	state.chanParked = false
}

function settleRun1(outcome: 'done' | 'error'): void {
	state.r1Timeout = false
	state.activeRuns -= 1
	state.r1Phase = outcome
	state.r1Conv = 'none'
	state.r1Budget = 'none'
}

export function startRun0(conv: 'c0' | 'c1', budget: 'b0' | 'b1'): void {
	if (state.r0Phase !== 'idle') return
	if (conflictsWith(state.r1Phase, state.r1Conv, state.r1Budget, conv, budget)) return
	state.r0Phase = 'running'
	state.r0Conv = conv
	state.r0Budget = budget
	state.r0Timeout = true
	state.activeRuns += 1
}

export function startRun1(conv: 'c0' | 'c1', budget: 'b0' | 'b1'): void {
	if (state.r1Phase !== 'idle') return
	if (conflictsWith(state.r0Phase, state.r0Conv, state.r0Budget, conv, budget)) return
	state.r1Phase = 'running'
	state.r1Conv = conv
	state.r1Budget = budget
	state.r1Timeout = true
	state.activeRuns += 1
}

export function handleAbort0(): void {
	if (state.r0Phase !== 'running' || state.r0Aborted) return
	state.r0Aborted = true
}

export function handleAbort1(): void {
	if (state.r1Phase !== 'running' || state.r1Aborted) return
	state.r1Aborted = true
}

export function agentAbortAll(): void {
	if (state.r0Phase === 'running') state.r0Aborted = true
	if (state.r1Phase === 'running') state.r1Aborted = true
}

export function pushChunk0(): void {
	if (state.r0Phase !== 'running' || state.chanClosed || state.chanPushed >= MAX_PUSH) return
	state.chanPushed += 1
	state.chanBuffered += 1
	state.chanParked = false
}

export function parkDrain0(): void {
	if (
		state.r0Phase !== 'running' ||
		state.chanBuffered > 0 ||
		state.chanClosed ||
		state.chanFailed
	) {
		return
	}
	state.chanParked = true
}

export function drainTake0(): void {
	if (state.chanBuffered <= 0) return
	state.chanBuffered -= 1
	state.chanTaken += 1
	state.chanParked = false
}

export function consumerEarlyBreak0(): void {
	if (state.r0Phase !== 'running' || state.consumerBroken) return
	state.consumerBroken = true
	state.r0Aborted = true
}

export function finishRun0(): void {
	if (state.r0Phase !== 'running') return
	settleRun0('done')
}

export function failRun0(): void {
	if (state.r0Phase !== 'running') return
	settleRun0('error')
}

export function finishRun1(): void {
	if (state.r1Phase !== 'running') return
	settleRun1('done')
}

export function failRun1(): void {
	if (state.r1Phase !== 'running') return
	settleRun1('error')
}

export function conversationAndBudgetExclusive(): boolean {
	if (state.r0Phase !== 'running' || state.r1Phase !== 'running') return true
	return state.r0Conv !== state.r1Conv && state.r0Budget !== state.r1Budget
}

export function activeRunsMatchesLiveSlots(): boolean {
	const live = (state.r0Phase === 'running' ? 1 : 0) + (state.r1Phase === 'running' ? 1 : 0)
	return state.activeRuns === live
}

export function timeoutClearedWhenSettled(): boolean {
	const ok0 = state.r0Phase === 'running' || !state.r0Timeout
	const ok1 = state.r1Phase === 'running' || !state.r1Timeout
	return ok0 && ok1
}

export function channelConservationAndNoLostWakeup(): boolean {
	if (state.chanPushed !== state.chanBuffered + state.chanTaken) return false
	if (state.chanParked && (state.chanBuffered > 0 || state.chanClosed || state.chanFailed)) {
		return false
	}
	return true
}

export function earlyBreakAbortsRun(): boolean {
	return !state.consumerBroken || state.r0Aborted || state.r0Phase !== 'running'
}
