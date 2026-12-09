import type { Memo, Recollection, RecollectionEntry, ScopeFilter, Skill } from './types.js'
import type { Message } from '../types.js'
import type { ContractInterface } from '@orkestrel/contract'
import type {
	FileInterface,
	WorkspaceInterface,
	WorkspaceManagerInterface,
} from '@orkestrel/workspace'
import { isTokenUsage } from '@orkestrel/budget'
import {
	attempt,
	ContractError,
	describeFaults,
	isError,
	isObject,
	isRecord,
	isString,
} from '@orkestrel/contract'
import { isBinary } from '@orkestrel/workspace'
import { ContextError } from './errors.js'
import { filterAllowList } from '../helpers.js'

/**
 * Renders a path-addressed text body as a fenced reference block — a `File: <path>` label line
 * over a language-tagged fence, the framing the
 * active-workspace text-file render of {@link import('./AgentContext.js').AgentContext} emits.
 *
 * @remarks
 * Produces `` File: <path>\n```<language>\n<content>\n``` `` — the `File:` label line, then a
 * fenced code block tagged with `language`, the `content` verbatim inside. The fence is one
 * backtick longer than the longest backtick run in `content`, and never shorter than three (the
 * CommonMark rule), so file text holding a triple backtick cannot close the block early and
 * land outside it; content with no run of three or more keeps the three-backtick fence. Pure
 * string assembly, total — never throws. The one fenced-file format string for the whole
 * module — `AgentContext.build()` frames an active workspace's text files with it (each carries
 * its own `language` on its {@link import('@orkestrel/workspace').FileContent} text arm).
 *
 * @param path - The file path shown on the `File:` label line
 * @param language - The fenced-code language tag (for example `'typescript'`)
 * @param content - The file body rendered verbatim inside the fence
 * @returns The fenced reference block
 *
 * @example
 * ```ts
 * import { renderFencedFile } from '@orkestrel/agent'
 *
 * renderFencedFile('src/main.ts', 'typescript', 'const x = 1')
 * // 'File: src/main.ts\n```typescript\nconst x = 1\n```'
 * ```
 */
export function renderFencedFile(path: string, language: string, content: string): string {
	const runs = content.match(/`+/g) ?? []
	const longest = runs.reduce((most, run) => Math.max(most, run.length), 0)
	const fence = '`'.repeat(Math.max(3, longest + 1))
	return `File: ${path}\n${fence}${language}\n${content}\n${fence}`
}

/**
 * Renders one context section — the resolved `open`, each item's rendering, and the resolved
 * `close` when one exists, blank-line joined; `undefined` when the section has no items.
 *
 * @remarks
 * Pure and total. A section with no items renders nothing (`undefined`), so an empty or fully
 * scoped-out manager stays silent — its `open` / `close` appear only when the section has items.
 * An empty or absent slot is dropped before the join, so an `open: ''`, a `close: ''`, an unset
 * `close` (there is no built-in close), and an item rendered to `''` each add no blank line; a
 * section whose every slot is empty renders nothing (`undefined`).
 *
 * @typeParam T - The section item being rendered
 * @param open - The section's resolved leading text
 * @param members - The already scope-filtered items
 * @param render - Renders one item to its prompt text
 * @param close - The section's resolved trailing text, or `undefined` for none
 * @returns The rendered section, or `undefined` when there are no items or every slot is empty
 *
 * @example
 * ```ts
 * renderSection('## Instructions', [{ content: 'Be terse.' }], (one) => one.content, undefined)
 * // '## Instructions\n\nBe terse.'
 * renderSection('<rules>', [], (one) => one.content, '</rules>') // undefined (no items)
 * ```
 */
export function renderSection<T>(
	open: string,
	members: readonly T[],
	render: (member: T) => string,
	close: string | undefined,
): string | undefined {
	if (members.length === 0) return undefined
	const lines = [open, ...members.map(render), close].flatMap((line) =>
		line === undefined || line === '' ? [] : [line],
	)
	return lines.length === 0 ? undefined : lines.join('\n\n')
}

/**
 * Copies a message with image data merged onto its `images` — the message's own images first,
 * then the attached data, keeping every other field and never mutating the original.
 *
 * @remarks
 * Pure and total: the original message is never mutated. Every other field the source message
 * carries (`calls`, `call`, `thinking`) is kept as given, and an absent one stays absent,
 * mirroring the store's present-when-given convention.
 *
 * @param message - The message to copy (left unchanged)
 * @param payloads - The base64 image data to attach
 * @returns A new message carrying the merged `images`
 *
 * @example
 * ```ts
 * // IMAGE_BASE64 stands for the base64 text of one image.
 * attachImages({ id: '1', role: 'user', content: 'Describe' }, ['IMAGE_BASE64'])
 * // { id: '1', role: 'user', content: 'Describe', images: ['IMAGE_BASE64'] }
 * ```
 */
export function attachImages(message: Message, payloads: readonly string[]): Message {
	return { ...message, images: [...(message.images ?? []), ...payloads] }
}

/**
 * Attaches image data to a conversation's last user message — the turn a vision provider reads
 * images off — as a new array with that one message replaced by its carrying copy, and unchanged
 * when there is no data or no user turn.
 *
 * @remarks
 * Pure and total: the conversation and its messages are never mutated, and the returned array
 * replaces exactly the one target message with the copy {@link attachImages} builds. Empty
 * data returns the conversation unchanged. Data with no user message to carry it refuses, an empty
 * conversation included, because leaving the images out would run without them. A hole in a sparse
 * conversation is not a user message.
 *
 * @param conversation - The messages to attach into (left unchanged)
 * @param payloads - The base64 image data to attach
 * @returns The conversation with its last user message replaced by the carrying copy
 * @throws ContextError Thrown when there is data and no user message to carry it (code `'IMAGES'`)
 *
 * @example
 * ```ts
 * attachUserImages([{ id: '1', role: 'user', content: 'Describe' }], ['IMAGE_BASE64'])
 * // [{ id: '1', role: 'user', content: 'Describe', images: ['IMAGE_BASE64'] }]
 * ```
 */
export function attachUserImages(
	conversation: readonly Message[],
	payloads: readonly string[],
): readonly Message[] {
	if (payloads.length === 0) return conversation
	const target = conversation.findLastIndex(
		(message: Message | undefined) => message?.role === 'user',
	)
	if (target === -1) {
		throw new ContextError(
			'IMAGES',
			`the active workspace holds ${payloads.length} image file(s) and the conversation holds no user turn to carry them; add a user message or scope the files out`,
		)
	}
	return conversation.map((message, index) =>
		index === target ? attachImages(message, payloads) : message,
	)
}

/**
 * Collects the `base64` payload of the image files in a workspace file list — the data an agent
 * context attaches to the last user message.
 *
 * @remarks
 * Pure and total. `isBinary` narrows the tagless content to its binary arm (a total guard,
 * never an assertion), then the MIME prefix gates it to an image, so a text file and a non-image
 * binary (a PDF) are both skipped. Order follows the file list.
 *
 * @param files - The (already scope-filtered) workspace files
 * @returns The `base64` payload of each image file, in file order
 *
 * @example
 * ```ts
 * collectImageData([createFile({ path: 'a.png', content: { base64: 'IMAGE_BASE64', mime: 'image/png' } })])
 * // ['IMAGE_BASE64']
 * ```
 */
export function collectImageData(files: readonly FileInterface[]): readonly string[] {
	// The spread visits a hole in `files` as an undefined file, as iteration does; `flatMap` skips it.
	return [...files].flatMap((file) =>
		isBinary(file.content) && file.content.mime.startsWith('image/') ? [file.content.base64] : [],
	)
}

/**
 * Intersects two scope category lists under the "`undefined` is the universal set" rule — a
 * fresh copy that can only tighten, and the primitive a scope narrows through.
 *
 * @remarks
 * Pure and total, and it can only tighten: `undefined` ∩ `undefined` is `undefined` (still no
 * constraint); `undefined` ∩ a list is a copy of that list (the `undefined` side imposes
 * nothing); a list ∩ a list keeps the child keys the parent also allows, so a parent-excluded
 * key can never be re-admitted. Every returned list is a fresh copy, so a later mutation of
 * either input cannot leak into the result.
 *
 * @param parent - The parent's allow-list (`undefined` ⇒ no constraint)
 * @param child - The narrowing allow-list (`undefined` ⇒ no constraint)
 * @returns The intersected allow-list, or `undefined` when neither side constrains
 *
 * @example
 * ```ts
 * intersectKeys(['read', 'write'], ['write', 'admin']) // ['write']
 * intersectKeys(undefined, ['read']) // ['read']
 * intersectKeys(undefined, undefined) // undefined
 * ```
 */
export function intersectKeys(
	parent: readonly string[] | undefined,
	child: readonly string[] | undefined,
): readonly string[] | undefined {
	if (parent === undefined) return child === undefined ? undefined : [...child]
	if (child === undefined) return [...parent]
	const allowed = new Set(parent)
	return child.filter((key) => allowed.has(key))
}

/**
 * Intersects two scope filters list by list; an absent side constrains nothing.
 *
 * @remarks
 * Pure, and it can only tighten. Each list of the result is {@link intersectKeys} over the two
 * sides' lists, each read one time, in the order `instructions`, `skills`, `memos`, `tools`,
 * `files`, `workspaces`, and `recollections`. A list neither side constrains is omitted, and every returned list is
 * a fresh copy.
 * `Scope.narrow`, a run's build, and a ledger's answer-pass scope compose their layers through it.
 *
 * @param parent - The outer filter, such as the context scope (`undefined` ⇒ no constraint)
 * @param child - The inner filter, such as a run scope (`undefined` ⇒ no constraint)
 * @returns The intersected filter
 *
 * @example
 * ```ts
 * import { intersectFilters } from '@orkestrel/agent'
 *
 * intersectFilters({ tools: ['read', 'write'] }, { tools: ['write', 'admin'], files: [] })
 * // { tools: ['write'], files: [] }
 * ```
 */
export function intersectFilters(
	parent: ScopeFilter | undefined,
	child: ScopeFilter | undefined,
): ScopeFilter {
	const instructions = intersectKeys(parent?.instructions, child?.instructions)
	const skills = intersectKeys(parent?.skills, child?.skills)
	const memos = intersectKeys(parent?.memos, child?.memos)
	const tools = intersectKeys(parent?.tools, child?.tools)
	const files = intersectKeys(parent?.files, child?.files)
	const workspaces = intersectKeys(parent?.workspaces, child?.workspaces)
	const recollections = intersectKeys(parent?.recollections, child?.recollections)
	return {
		...(instructions === undefined ? {} : { instructions }),
		...(skills === undefined ? {} : { skills }),
		...(memos === undefined ? {} : { memos }),
		...(tools === undefined ? {} : { tools }),
		...(files === undefined ? {} : { files }),
		...(workspaces === undefined ? {} : { workspaces }),
		...(recollections === undefined ? {} : { recollections }),
	}
}

/**
 * Resolves the workspace a run renders and acts on: the one `selected` names, else the registry's
 * active one, kept only while `allowed` admits its id.
 *
 * @remarks
 * A selection the registry does not hold resolves to `undefined` and never falls back to the active
 * workspace. `allowed` is three-way, as {@link import('../helpers.js').filterAllowList} reads it.
 * `AgentContext.build`, the caller an agent run hands each tool call, and a ledger's calibration
 * resolve through it, so what a request renders and what a call receives come from one rule.
 *
 * @param workspaces - The workspace registry to read
 * @param selected - The id a `switch` call or the `workspace` option selected, or `undefined`
 * @param allowed - The ceiling's `workspaces` list (`undefined` ⇒ every id, `[]` ⇒ none)
 * @returns The workspace, or `undefined` when none resolves
 *
 * @example
 * ```ts
 * import { resolveWorkspace } from '@orkestrel/agent'
 *
 * resolveWorkspace(agent.context.workspaces, 'returns', ['returns']) // the registered returns workspace
 * ```
 */
export function resolveWorkspace(
	workspaces: WorkspaceManagerInterface,
	selected: string | undefined,
	allowed: readonly string[] | undefined,
): WorkspaceInterface | undefined {
	const workspace = selected === undefined ? workspaces.active : workspaces.workspace(selected)
	return workspace !== undefined && filterAllowList(allowed, [workspace.id], (id) => id).length > 0
		? workspace
		: undefined
}

/**
 * Renders one index line for a memo or a skill — `- name: description`, the built-in `render` of
 * the memo and skill managers.
 *
 * @remarks
 * Pure and total. A run of line-break code points in the name or the description renders as one
 * space, so the entry is one line.
 *
 * @param entry - The memo or skill whose `name` and `description` the line shows
 * @returns The index line
 *
 * @example
 * ```ts
 * import { renderIndexEntry } from '@orkestrel/agent'
 *
 * renderIndexEntry({ name: 'tone', description: 'Prefers short replies.' })
 * // '- tone: Prefers short replies.'
 * ```
 */
export function renderIndexEntry(entry: Pick<Memo, 'name' | 'description'>): string {
	return renderIndexLine(`${entry.name}: ${entry.description}`)
}

/**
 * Renders one index line from its text as `- text`, with each run of line-break code points as one
 * space.
 *
 * @remarks
 * Pure and total. The memo and skill index lines and the workspace index lines render through it,
 * so text in an index never opens another line or heading.
 *
 * @param text - The line's text
 * @returns The index line
 *
 * @example
 * ```ts
 * import { renderIndexLine } from '@orkestrel/agent'
 *
 * renderIndexLine('orders') // '- orders'
 * ```
 */
export function renderIndexLine(text: string): string {
	return `- ${text}`.replace(/[\n\v\f\r\u0085\u2028\u2029]+/g, ' ')
}

/**
 * Renders one loaded skill's body: `### name`, a blank line, then its content.
 *
 * @remarks
 * Pure and total. The context build renders each shown skill through it under the loaded skills
 * header, last in the system message.
 *
 * @param skill - The skill whose name and content the body shows
 * @returns The body
 *
 * @example
 * ```ts
 * import { renderSkillBody } from '@orkestrel/agent'
 *
 * renderSkillBody({ name: 'refunds', content: 'Check the order first.' })
 * // '### refunds\n\nCheck the order first.'
 * ```
 */
export function renderSkillBody(skill: Pick<Skill, 'name' | 'content'>): string {
	return `### ${skill.name}\n\n${skill.content}`
}

/**
 * Checks a stored record's input against its exact contract, and throws a `ContractError` coded
 * `'structure'` when it fails.
 *
 * @remarks
 * The input must pass the contract's `is` guard: a missing required member, a member the input type
 * does not declare, a declared member holding `undefined`, and a member of another type each refuse,
 * so nothing a refused input carries is stored. A class instance refuses, and the contract reads own
 * enumerable string keys alone, as every option door does. The contract's `audit` runs only after a refusal, and
 * the message names the owner, the input type, and every fault with the members to send. The
 * `context` holds the first fault's `path` and the input type as its `shape`.
 *
 * @param input - The input to check
 * @param contract - The input's compiled contract
 * @param owner - The entity named at the head of the refusal
 * @param shape - The input type named in the refusal and its `context`
 * @throws ContractError Thrown when the input fails the contract (code `'structure'`)
 *
 * @example
 * ```ts
 * import { memoInputContract, requireRecordInput } from '@orkestrel/agent'
 *
 * requireRecordInput({ name: 'tone', description: 'Prefers short replies.', content: 'Answer briefly.' }, memoInputContract, 'MemoManager', 'MemoInput') // returns
 * requireRecordInput({ name: 'tone', description: undefined, content: 'Answer briefly.' }, memoInputContract, 'MemoManager', 'MemoInput') // throws ContractError ('structure')
 * ```
 */
export function requireRecordInput(
	input: unknown,
	contract: Pick<ContractInterface<unknown>, 'is' | 'audit' | 'schema'>,
	owner: string,
	shape: string,
): void {
	if (contract.is(input)) return
	const faults = contract.audit(input)
	throw new ContractError(
		`${owner}: a ${shape} must hold each required member and no other, every member of its declared type\n${describeFaults(faults, contract.schema)}`,
		{ code: 'structure', context: { path: faults[0]?.path ?? [], shape } },
	)
}

/**
 * Validates and copies an untrusted recollection handler return in a single read pass, turning any
 * off-shape member, throwing getter, or revoked proxy into a faulted {@link Recollection} while
 * preserving valid `usage` and `recoveries`.
 *
 * @param value - Untrusted value returned from a {@link RecollectionHandler}
 * @returns Owned normalized {@link Recollection}
 *
 * @example
 * ```ts
 * import { readRecollection } from '@orkestrel/agent'
 *
 * readRecollection({ entries: [{ name: 'facts', content: 'VIP' }] })
 * readRecollection({ entries: [], recoveries: 123 }) // { entries: [], fault: Error(...) }
 * ```
 */
export function readRecollection(value: unknown): Recollection {
	const reason =
		'recollection handler must return an object with valid entries, optional TokenUsage usage, optional Error fault, and optional Error[] recoveries'
	const outcome = attempt(() => {
		if (!isObject(value)) return undefined
		const rawEntries: unknown = Reflect.get(value, 'entries')
		const rawUsage: unknown = Reflect.get(value, 'usage')
		const rawFault: unknown = Reflect.get(value, 'fault')
		const rawRecoveries: unknown = Reflect.get(value, 'recoveries')

		const ownedUsage = isRecord(rawUsage)
			? {
					prompt: Reflect.get(rawUsage, 'prompt'),
					completion: Reflect.get(rawUsage, 'completion'),
					total: Reflect.get(rawUsage, 'total'),
				}
			: undefined
		const usage = isTokenUsage(ownedUsage) ? ownedUsage : undefined
		const usageValid = rawUsage === undefined || usage !== undefined

		const fault = isError(rawFault) ? rawFault : undefined
		const faultValid = rawFault === undefined || fault !== undefined

		const mappedRecoveries = Array.isArray(rawRecoveries)
			? Array.from(rawRecoveries, (entry: unknown) => (isError(entry) ? entry : undefined))
			: undefined
		const recoveries =
			mappedRecoveries !== undefined && mappedRecoveries.every((entry) => entry !== undefined)
				? mappedRecoveries.filter((entry): entry is Error => entry !== undefined)
				: undefined
		const recoveriesValid = rawRecoveries === undefined || recoveries !== undefined

		const mappedEntries = Array.isArray(rawEntries)
			? Array.from(rawEntries, (entry: unknown) => {
					if (!isObject(entry)) return undefined
					const name: unknown = Reflect.get(entry, 'name')
					const content: unknown = Reflect.get(entry, 'content')
					return isString(name) && isString(content) ? { name, content } : undefined
				})
			: undefined
		const entries =
			mappedEntries !== undefined && mappedEntries.every((entry) => entry !== undefined)
				? mappedEntries.filter((entry): entry is RecollectionEntry => entry !== undefined)
				: undefined
		const entriesValid = entries !== undefined

		return {
			valid: entriesValid && usageValid && faultValid && recoveriesValid,
			entries: entries ?? [],
			usage,
			fault,
			recoveries,
		}
	})
	if (!outcome.success) {
		return { entries: [], fault: new Error(reason, { cause: outcome.error }) }
	}
	const snapshot = outcome.value
	if (snapshot === undefined || !snapshot.valid) {
		return {
			entries: [],
			...(snapshot?.usage === undefined ? {} : { usage: snapshot.usage }),
			...(snapshot?.recoveries === undefined ? {} : { recoveries: snapshot.recoveries }),
			fault:
				snapshot?.fault === undefined
					? new Error(reason)
					: new Error(reason, { cause: snapshot.fault }),
		}
	}
	return {
		entries: snapshot.entries,
		...(snapshot.usage === undefined ? {} : { usage: snapshot.usage }),
		...(snapshot.fault === undefined ? {} : { fault: snapshot.fault }),
		...(snapshot.recoveries === undefined ? {} : { recoveries: snapshot.recoveries }),
	}
}
