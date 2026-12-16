import type { JudgeInterface } from '../types.js'
import type { ProviderInterface } from '../providers/types.js'
import type {
	FunnelJudgeOptions,
	FunnelOptions,
	FunnelTableInterface,
	FunnelTableOptions,
} from './types.js'
import { Funnel } from './Funnel.js'
import { FunnelJudge } from './FunnelJudge.js'
import { FunnelTable } from './FunnelTable.js'

/**
 * Creates a `Funnel` composite implementing `ProviderInterface` over ordered escalation stages.
 *
 * @param options - Ordered stages, fallback content, optional verification gate, table, and listeners
 * @returns Composite provider exposed behind `ProviderInterface`
 *
 * @example
 * ```ts
 * import { createFunnel } from '@orkestrel/agent'
 *
 * const funnel = createFunnel({ stages: [{ provider }], fallback: 'No verified answer.' })
 * ```
 */
export function createFunnel(options: FunnelOptions): ProviderInterface {
	return new Funnel(options)
}

/**
 * Creates a `FunnelJudge` composite implementing `JudgeInterface` over ordered judge stages.
 *
 * @param options - Ordered judge stages, optional transition table, whole-funnel timeout, and listeners
 * @returns Composite judge exposed behind `JudgeInterface`
 *
 * @example
 * ```ts
 * import { createFunnelJudge } from '@orkestrel/agent'
 *
 * const judge = createFunnelJudge({ stages: [{ judge: finalJudge }] })
 * ```
 */
export function createFunnelJudge(options: FunnelJudgeOptions): JudgeInterface {
	return new FunnelJudge(options)
}

/**
 * Creates a compiled and proven `FunnelTableInterface` from `before` and `after` rule definitions.
 *
 * @param options - Compiled `before` and `after` logical definitions plus optional outcome constraints
 * @returns Proven transition table queried through O(1) lookup
 *
 * @example
 * ```ts
 * import { compileFunnel, createFunnelTable, FUNNEL_ROWS } from '@orkestrel/agent'
 *
 * const table = createFunnelTable(compileFunnel(FUNNEL_ROWS))
 * ```
 */
export function createFunnelTable(options: FunnelTableOptions): FunnelTableInterface {
	return new FunnelTable(options)
}
