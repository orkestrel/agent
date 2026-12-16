import type { ContractShape } from '@orkestrel/contract'
import {
	arrayShape,
	booleanShape,
	literalShape,
	objectShape,
	optionalShape,
	stringShape,
	unionShape,
} from '@orkestrel/contract'
import {
	FUNNEL_AFTER_ACTIONS,
	FUNNEL_BEFORE_ACTIONS,
	FUNNEL_CAUSES,
	FUNNEL_OUTCOMES,
	FUNNEL_VERDICT_OUTCOMES,
} from './constants.js'

/** Describes one ordered {@link FunnelBeforeRow} entry accepted by `compileFunnel`. */
export const funnelBeforeRowShape = objectShape({
	id: stringShape({ min: 1, pattern: /^\S(?:[\s\S]*\S)?$/ }),
	last: optionalShape(booleanShape()),
	fits: optionalShape(booleanShape()),
	spare: optionalShape(booleanShape()),
	action: literalShape(FUNNEL_BEFORE_ACTIONS),
	cause: optionalShape(literalShape(FUNNEL_CAUSES)),
}) satisfies ContractShape

/** Describes one ordered {@link FunnelAfterRow} entry accepted by `compileFunnel`. */
export const funnelAfterRowShape = objectShape({
	id: stringShape({ min: 1, pattern: /^\S(?:[\s\S]*\S)?$/ }),
	last: optionalShape(booleanShape()),
	follows: optionalShape(booleanShape()),
	outcome: optionalShape(
		unionShape(
			literalShape(FUNNEL_OUTCOMES),
			arrayShape(literalShape(FUNNEL_OUTCOMES), { min: 1 }),
		),
	),
	action: literalShape(FUNNEL_AFTER_ACTIONS),
	cause: optionalShape(literalShape(FUNNEL_CAUSES)),
}) satisfies ContractShape

/** Describes the {@link FunnelRowSet} bundle compiled into `FunnelDefinitionSet`. */
export const funnelRowSetShape = objectShape({
	before: arrayShape(funnelBeforeRowShape, { min: 1 }),
	after: arrayShape(funnelAfterRowShape, { min: 1 }),
}) satisfies ContractShape

/** Describes a {@link FunnelVerdict} returned by an injected `FunnelGateInterface`. */
export const funnelVerdictShape = objectShape({
	verdict: literalShape(FUNNEL_VERDICT_OUTCOMES),
	content: optionalShape(stringShape()),
	findings: optionalShape(arrayShape(stringShape({ min: 1 }))),
}) satisfies ContractShape
