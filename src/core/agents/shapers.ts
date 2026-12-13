import type { ContractShape } from '@orkestrel/contract'
import {
	arrayShape,
	booleanShape,
	integerShape,
	jsonShape,
	literalShape,
	numberShape,
	objectShape,
	optionalShape,
	recordShape,
	stringShape,
	unionShape,
} from '@orkestrel/contract'
import { MAX_TIMEOUT_MS } from '@orkestrel/timeout'
import { CONVERSATION_ROLES } from '../constants.js'
import { messageInputShape, tokenUsageShape } from '../shapers.js'
import { BUILTIN_LIMITS } from './constants.js'

/**
 * Describes a durable agent job — the record `AgentRegistry.build` checks exactly, so a misspelled key
 * refuses instead of running an agent without it.
 *
 * @remarks
 * `children` holds JSON records, because each child crosses this shape at its own `build`. Each
 * bound states what the build reads: `limit` an integer from 1 through `Number.MAX_SAFE_INTEGER`,
 * `timeout` an integer from 0 through `MAX_TIMEOUT_MS`, and `budget` a number of at least 0. A seed
 * message plays a `ConversationRole`, so a `system` message refuses here. A `scope` holds the
 * `skills`, `memos`, and `workspaces` lists, each required, and no other member; `builtins` admits
 * only the names of `AgentBuiltin`, and `collectJobRefusals` reads what a list of them cannot state.
 */
export const agentJobShape = objectShape({
	provider: stringShape(),
	messages: optionalShape(
		arrayShape(
			objectShape({ ...messageInputShape.properties, role: literalShape(CONVERSATION_ROLES) }),
		),
	),
	system: optionalShape(stringShape()),
	tools: optionalShape(arrayShape(stringShape())),
	authority: optionalShape(stringShape()),
	pacer: optionalShape(stringShape()),
	limit: optionalShape(integerShape({ min: 1, max: Number.MAX_SAFE_INTEGER })),
	timeout: optionalShape(integerShape({ min: 0, max: MAX_TIMEOUT_MS })),
	budget: optionalShape(numberShape({ min: 0 })),
	scope: optionalShape(
		objectShape({
			skills: arrayShape(stringShape()),
			memos: arrayShape(stringShape()),
			workspaces: arrayShape(stringShape()),
		}),
	),
	workspace: optionalShape(stringShape()),
	builtins: optionalShape(
		arrayShape(literalShape(['load', 'unload', 'memo', 'remember', 'switch'])),
	),
	children: optionalShape(arrayShape(recordShape(jsonShape()))),
}) satisfies ContractShape

/**
 * Describes the agent frame wire — one exact object per `AgentFrame` arm, discriminated by
 * `category`.
 *
 * @remarks
 * A `turn` frame carries its zero-based provider call `index`; a `call` frame carries the started
 * tool's `id` and `name`; an executed `tool` frame carries `id`, `name`, and `success`, while a
 * denied or refused `tool` frame carries only `success: false`; an `ask` frame carries the minted
 * `id`, the tool `name`, the decision's `zone`, and the `arguments` text; a `finish` frame carries
 * the result's `content`, `partial`, `usage`, and stop `layer`; an `error` frame carries nothing.
 * The guard refuses every extra member; the contract parser drops extra members.
 */
export const agentFrameShape = unionShape(
	objectShape({ category: literalShape(['turn']), index: integerShape({ min: 0 }) }),
	objectShape({ category: literalShape(['token']), content: stringShape() }),
	objectShape({ category: literalShape(['think']), content: stringShape() }),
	objectShape({ category: literalShape(['call']), id: stringShape(), name: stringShape() }),
	objectShape({
		category: literalShape(['tool']),
		id: stringShape(),
		name: stringShape(),
		success: booleanShape(),
	}),
	objectShape({ category: literalShape(['tool']), success: literalShape([false]) }),
	objectShape({
		category: literalShape(['usage']),
		usage: tokenUsageShape,
		estimate: numberShape(),
	}),
	objectShape({
		category: literalShape(['ask']),
		id: stringShape(),
		name: stringShape(),
		zone: stringShape(),
		arguments: stringShape(),
	}),
	objectShape({
		category: literalShape(['finish']),
		content: stringShape(),
		partial: booleanShape(),
		usage: optionalShape(tokenUsageShape),
		layer: optionalShape(literalShape(['meter', 'budget', 'model'])),
	}),
	objectShape({ category: literalShape(['error']) }),
) satisfies ContractShape

/**
 * Describes the agent prompt wire — the `content` and optional `images` of one user turn, read by
 * the run's `prompt` option and by a page's request body.
 *
 * @remarks
 * The guard refuses every other member, a `role`, an `id`, and a message history included; the
 * contract parser drops extra members.
 */
export const agentPromptShape = objectShape({
	content: stringShape(),
	images: optionalShape(arrayShape(stringShape())),
}) satisfies ContractShape

/**
 * Describes the agent answer wire — the `id` of one `ask` frame and a boolean `approved`.
 *
 * @remarks
 * The guard refuses every extra member and an `approved` that is not a boolean; the contract parser
 * drops extra members.
 */
export const agentAnswerShape = objectShape({
	id: stringShape(),
	approved: booleanShape(),
}) satisfies ContractShape

/**
 * Describes the arguments of the `load` and `unload` built-ins — one `skill` name, non-empty and
 * at most `BUILTIN_LIMITS.name` code points.
 *
 * @remarks
 * The tool's door refuses a missing, empty, over-long, or extra member before the handler runs,
 * and repairs a value that converts to a string without loss, such as a number. A value of white
 * space alone passes the door; the handler refuses it as it refuses any name it cannot use.
 */
export const loadToolShape = objectShape({
	skill: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.name,
		description: 'A skill name from the skills index',
	}),
}) satisfies ContractShape

/**
 * Describes the arguments of the `memo` built-in — one memo `name`, non-empty and at most
 * `BUILTIN_LIMITS.name` code points.
 *
 * @remarks
 * The tool's door refuses a missing, empty, over-long, or extra member before the handler runs,
 * and repairs a value that converts to a string without loss, such as a number. A value of white
 * space alone passes the door; the handler refuses it as it refuses any name it cannot use.
 */
export const memoToolShape = objectShape({
	name: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.name,
		description: 'A memo name from the memos index',
	}),
}) satisfies ContractShape

/**
 * Describes the arguments of the `remember` built-in — a memo `name`, the one-line `description`
 * the memos index shows, and the `content`, each non-empty and within its `BUILTIN_LIMITS` cap.
 *
 * @remarks
 * The tool's door refuses a missing, empty, over-long, or extra member before the handler runs,
 * and repairs a value that converts to a string without loss, such as a number. A value of white
 * space alone passes the door; the handler refuses it as it refuses any name it cannot use.
 */
export const rememberToolShape = objectShape({
	name: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.name,
		description: 'A memo name the host lists for you to write',
	}),
	description: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.description,
		description: 'One line the memos index shows',
	}),
	content: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.content,
		description: 'The fact, why it holds, and how to apply it',
	}),
}) satisfies ContractShape

/**
 * Describes the arguments of the `switch` built-in — one `workspace` id, non-empty and at most
 * `BUILTIN_LIMITS.name` code points.
 *
 * @remarks
 * The tool's door refuses a missing, empty, over-long, or extra member before the handler runs,
 * and repairs a value that converts to a string without loss, such as a number. A value of white
 * space alone passes the door; the handler refuses it as it refuses any name it cannot use.
 */
export const switchToolShape = objectShape({
	workspace: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.name,
		description: 'A workspace id from the workspaces index',
	}),
}) satisfies ContractShape

/**
 * Describes the arguments of a delegate tool — one `task` string, non-empty and at most
 * `BUILTIN_LIMITS.task` code points.
 *
 * @remarks
 * The tool's door refuses a missing, empty, over-long, or extra member before the handler runs,
 * and repairs a value that converts to a string without loss, such as a number. A value of white
 * space alone passes the door; the handler refuses it before counting the call or building a child.
 */
export const delegateToolShape = objectShape({
	task: stringShape({
		min: 1,
		max: BUILTIN_LIMITS.task,
		description: 'The task for the delegate to complete',
	}),
}) satisfies ContractShape

/**
 * Describes one ordered {@link AuthorityRow} entry compiled by the `compileAuthority` function.
 *
 * @remarks
 * The compiled guard and audit refuse missing required members, blank or padded `id` and `name`
 * values, empty `name` arrays, empty `zone` strings, unknown `verdict` values, and undeclared
 * properties; the parser drops undeclared properties.
 */
export const authorityRowShape = objectShape({
	id: stringShape({ min: 1, pattern: /^\S(?:[\s\S]*\S)?$/ }),
	name: optionalShape(
		unionShape(
			stringShape({ min: 1, pattern: /^\S(?:[\s\S]*\S)?$/ }),
			arrayShape(stringShape({ min: 1, pattern: /^\S(?:[\s\S]*\S)?$/ }), { min: 1 }),
		),
	),
	pure: optionalShape(booleanShape()),
	untrusted: optionalShape(booleanShape()),
	consequential: optionalShape(booleanShape()),
	zone: stringShape({ min: 1 }),
	verdict: literalShape(['allow', 'ask', 'deny']),
	reason: optionalShape(stringShape()),
}) satisfies ContractShape
