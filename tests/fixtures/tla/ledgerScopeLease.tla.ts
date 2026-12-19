// Model: Ledger.#serve and #plan preserve pre-plan host scope narrowing on finally restore
// Traces: src/core/ledgers/Ledger.ts:694-828
// Traces: src/core/ledgers/Ledger.ts:1578-1733
interface LedgerScopeLeaseState {
	contextScope: 'entry' | 'hostNarrowed' | 'recallDropped' | 'hostReplaced'
	savedReplacedScope: 'none' | 'entry' | 'hostNarrowed'
	requestScope: 'none' | 'recallDropped'
	requestPhase: 'entered' | 'planned' | 'settled'
}

const state: LedgerScopeLeaseState = {
	contextScope: 'entry',
	savedReplacedScope: 'none',
	requestScope: 'none',
	requestPhase: 'entered',
}

export function hostNarrowBeforePlan(): void {
	if (state.requestPhase !== 'entered' || state.contextScope !== 'entry') return
	state.contextScope = 'hostNarrowed'
}

export function planDropRecall(): void {
	if (state.requestPhase !== 'entered') return
	state.savedReplacedScope = state.contextScope === 'hostNarrowed' ? 'hostNarrowed' : 'entry'
	state.requestScope = 'recallDropped'
	state.contextScope = 'recallDropped'
	state.requestPhase = 'planned'
}

export function hostReplaceDuringPass(): void {
	if (state.requestPhase !== 'planned') return
	state.contextScope = 'hostReplaced'
}

export function settleRequest(): void {
	if (state.requestPhase !== 'planned') return
	if (state.requestScope !== 'none' && state.contextScope === state.requestScope) {
		if (state.savedReplacedScope !== 'none') {
			state.contextScope = state.savedReplacedScope
			state.requestPhase = 'settled'
			return
		}
		state.contextScope = 'entry'
	}
	state.requestPhase = 'settled'
}

export function settlePreservesPrePlanNarrowing(): boolean {
	return !(
		state.requestPhase === 'settled' &&
		state.savedReplacedScope === 'hostNarrowed' &&
		state.contextScope === 'entry'
	)
}
