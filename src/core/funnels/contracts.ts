import { createContract } from '@orkestrel/contract'
import {
	funnelAfterRowShape,
	funnelBeforeRowShape,
	funnelRowSetShape,
	funnelVerdictShape,
} from './shapers.js'

/** Validates one ordered `FunnelBeforeRow` entry for the `compileFunnel` compiler. */
export const funnelBeforeRowContract = createContract(funnelBeforeRowShape)

/** Validates one ordered `FunnelAfterRow` entry for the `compileFunnel` compiler. */
export const funnelAfterRowContract = createContract(funnelAfterRowShape)

/** Validates a bundled `FunnelRowSet` passed to the `compileFunnel` compiler. */
export const funnelRowSetContract = createContract(funnelRowSetShape)

/** Validates a gate `FunnelVerdict` response at runtime. */
export const funnelVerdictContract = createContract(funnelVerdictShape)
