import type {
	AdapterHandler,
	AgentChunk,
	AgentInterface,
	AgentOptions,
	AgentResult,
	StreamInterface,
	ThinkHandler,
} from '../agents/index.js'
import type {
	AgentDisclosure,
	Recollection,
	ScopeFilter,
	ScopeInterface,
	Selection,
} from '../contexts/index.js'
import type { ConversationInterface, ConversationSnapshot } from '../conversations/index.js'
import type { ThinkingReplay } from '../types.js'
import type {
	ChoiceQuestion,
	JudgeEntry,
	JudgeInterface,
	Message,
	MessageRole,
	NoulQuestion,
} from '../types.js'
import type { LEDGER_CATEGORIES, LEDGER_MATCH_BASES } from './constants.js'
import type { LedgerError } from './errors.js'
import type { TokenUsage } from '@orkestrel/budget'
import type { ToolInterface } from '@orkestrel/tool'
import type { FlowPacerInterface } from '@orkestrel/workflow'

/** Names the category the ledger files a message under, one of {@link LEDGER_CATEGORIES}. */
export type LedgerCategory = (typeof LEDGER_CATEGORIES)[number]

/** Names what a retrieved match rests on, one of {@link LEDGER_MATCH_BASES}. */
export type LedgerMatchBasis = (typeof LEDGER_MATCH_BASES)[number]

/**
 * Carries the wording of every question the ledger asks its judge.
 *
 * @remarks
 * `category` is the choice question asked about each non-request message the category handler leaves open; its
 * criteria name every {@link LedgerCategory}. `topic` is the instructions of the noul question
 * asked for each desk topic, whose criteria the ledger frames from the topic, as
 * {@link LedgerTopic} states. `amends` and `supersedes` are the noul questions asked about an
 * earlier and a later message. The ledger asks each question as given, so a judgment reused across
 * ledgers matches only under the same wording. Pass the `LEDGER_QUESTIONS` constant for the
 * measured wording.
 */
export interface LedgerQuestion {
	readonly category: ChoiceQuestion & {
		readonly criteria: Readonly<Record<LedgerCategory, JudgeEntry>>
	}
	readonly topic: string
	readonly amends: NoulQuestion
	readonly supersedes: NoulQuestion
}

/**
 * Carries the probability cutoff of each reading the ledger takes from its judge.
 *
 * @remarks
 * `category` decides a category and the quiet and decisive groups; `topic` decides a desk topic;
 * `amends` and `supersedes` decide a pair. `correction` is the lower floor a message's `correction`
 * probability must reach before the ledger asks the pair questions about it. Each cutoff must be
 * finite, greater than 0, and at most 1. No default is supplied: a cutoff holds only for the
 * question wording and the judge it was fitted on.
 */
export interface LedgerThreshold {
	readonly category: number
	readonly topic: number
	readonly amends: number
	readonly supersedes: number
	readonly correction: number
}

/**
 * Carries one desk topic: the subject the ledger asks its judge about for statements and, when enabled, requests.
 *
 * @remarks
 * The ledger asks the {@link LedgerQuestion} `topic` instructions with the criteria
 * `The message concerns NAME: CRITERION` for true and `The message does not concern NAME` for
 * false, where `NAME` is `name` and `CRITERION` is `criterion`. `name` must be non-empty, unique
 * among the ledger's topics, and, trimmed and lowercased, neither `rules` nor an exchange key such as
 * `previous` or `previous-2`, the recall keys of the rules record and of an earlier exchange.
 */
export interface LedgerTopic {
	readonly name: string
	readonly criterion: string
	/**
	 * If `true`, the ledger asks this topic about each request as well as about each statement;
	 * if `false`, it asks it about statements only. Default: `true`.
	 */
	readonly requested?: boolean
}

/**
 * Carries the shares of context capacity and prompt budget: the overall prompt share, the skills
 * share, and the recollection share.
 *
 * @remarks
 * `prompt` is a share of the ledger's `capacity`; the overhead tokens of the gauge come out of it
 * before the opening takes the rest: the recent window, the current statements, and the request
 * copy with its Earlier index. `skills` is the share of the prompt budget, `(capacity - predict) * prompt`, that a thread's shown
 * skills can take: their bodies and the definitions they add beyond the calibrated set. A `load`
 * that would take the shown skills, the loads its batch already admitted, and its own skill past it
 * is denied with the {@link LedgerNote} `overflow` text. `recollection` is the share of that same
 * prompt budget that Pass 1's rendered `## Recollections` block can take: entries are admitted whole
 * in handler order while they fit, and any overflow entries are dropped and reported through
 * `recoveries`. Each share must be finite, greater than 0, and at most 1, and a member
 * `LEDGER_SHARE_KEYS` does not list refuses with a `ContractError` coded `'structure'`. Default:
 * the `DEFAULT_LEDGER_SHARE` constant, leaf by leaf.
 */
export interface LedgerShare {
	readonly prompt: number
	/** Holds the share of the prompt budget a thread's shown skills can take, bodies and tools together. */
	readonly skills: number
	/** Holds the share of the prompt budget Pass 1's rendered recollections block can take. */
	readonly recollection: number
}

/**
 * Carries the text of each note the ledger writes into its conversation or returns to the model.
 *
 * @remarks
 * `cue` is the last user message of an answer pass. `results` heads the note that carries what the
 * first pass's lookups and recalls returned. `repeat` is the failure a repeated tool call returns,
 * and the reason of the denial the ledger gives the identical retry of a call the authority denied;
 * the ledger reads a failure with exactly this text, or that denial, as a repeat. `closure` is the
 * failure a `recall` call returns after the request's recalls are spent, repeated, or out of room.
 * `overflow` is the reason of the denial the ledger gives a `load`, a `remember`, or a `switch` the
 * request or the thread has no room for. That denial stays out of the repeat stop, and a successful
 * `unload` in the same request reopens the call.
 */
export interface LedgerNote {
	readonly cue: string
	readonly results: string
	readonly repeat: string
	readonly closure: string
	/** Holds the reason the ledger denies a `load`, a `remember`, or a `switch` the request or the thread has no room for. */
	readonly overflow: string
}

/**
 * Carries one owner a lookup result names: its id and the names it goes by.
 *
 * @remarks
 * An owner is the party a record collects statements about, such as a customer account. `names`
 * can be empty when the result names the owner by id alone.
 */
export interface LedgerOwner {
	readonly id: string
	readonly names: readonly string[]
}

/** Carries what a lookup handler read from one lookup result: the ids it names and the owners among them. */
export interface LedgerLookupResult {
	readonly ids: readonly string[]
	readonly owners: readonly LedgerOwner[]
}

/**
 * Reads one successful lookup result into the ids and owners it names.
 *
 * @param args - The arguments the model called the lookup with
 * @param text - The result text the tool returned
 * @returns The ids and owners the result names, or undefined when the lookup found nothing
 *
 * @example
 * ```ts
 * const read: LedgerLookupHandler = (args, text) => {
 * 	if (text.startsWith('No record')) return undefined
 * 	const id = String(args.id ?? '').trim().toUpperCase()
 * 	return { ids: [id], owners: [{ id, names: [] }] }
 * }
 * ```
 */
export type LedgerLookupHandler = (
	args: Readonly<Record<string, unknown>>,
	text: string,
) => LedgerLookupResult | undefined

/**
 * Carries one application lookup: the tool the model calls and the handler that reads its results.
 *
 * @remarks
 * The ledger registers the tool behind a repeat stop beside its own `recall` tool, so the tool must
 * not be named `recall`, and no two lookups can share a tool name. A lookup is a read: a tool whose
 * call changes a record is a {@link LedgerWrite}.
 * The repeat stop compares the tool name and canonical arguments without normalizing strings.
 * A call the tool refuses for its arguments never counts as a run: when `execute` throws, or
 * returns a promise that rejects with, an error `isToolError` admits whose code is `'ARGUMENTS'`,
 * or an `Error` whose `cause` chain holds one, the request releases the call, so the identical call
 * runs again. Every other failure counts.
 * A call the authority denies, or whose ask is declined or left unanswered, never runs, and the
 * request records it. Its identical retry in a later turn of the same request is denied with the
 * {@link LedgerNote} `repeat` text before the authority evaluates or asks it, and ends the pass as a
 * repeat does. Its identical twin in the same batch was evaluated with it: the twin of a denied call
 * is denied as that retry is, and the twin of a declined or unanswered ask is refused without
 * entering the host's approver, after the agent reports its `ask` event, and the pass goes on.
 * The projection uses {@link identifyLookup}, which trims and uppercases top-level string
 * arguments when deciding which finding replaces an earlier one.
 * A throwing `read` handler makes the lookup failed: it files as chatter and replaces no finding.
 * A seed tool message with no recorded result counts as a successful lookup.
 * The ledger calls the `read` handler at most once for each lookup result in each selection and in
 * each `recall` call. It calls the handler again in a selection whose conversation changes while the
 * selection waits on the judge, and in a selection or call that a result's unreadable `ids` or
 * `owners` faults.
 */
export interface LedgerLookup {
	readonly tool: ToolInterface
	readonly read: LedgerLookupHandler
}

/** Carries what a write handler read from one write result: the ids and owners it names, and the ids whose state the call changed or removed. */
export interface LedgerWriteResult extends LedgerLookupResult {
	readonly targets: readonly string[]
}

/**
 * Reads one successful write result into the ids and owners it names and the ids whose state it changed.
 *
 * @param args - The arguments the model called the write with
 * @param text - The result text the tool returned
 * @returns The ids, owners, and targets the result names, or undefined when the call changed nothing
 *
 * @example
 * ```ts
 * const read: LedgerWriteHandler = (args, text) => {
 * 	if (text.startsWith('No change')) return undefined
 * 	const id = String(args.id ?? '').trim().toUpperCase()
 * 	return { ids: [id], owners: [{ id, names: [] }], targets: [id] }
 * }
 * ```
 */
export type LedgerWriteHandler = (
	args: Readonly<Record<string, unknown>>,
	text: string,
) => LedgerWriteResult | undefined

/**
 * Carries one application write: the `consequential` tool the model calls and the handler that reads its results.
 *
 * @remarks
 * The ledger registers the tool beside its lookups and `recall`, behind the same repeat stop, which
 * releases a call the tool refuses for its arguments and refuses, without entering the host's
 * approver, the identical retry or batch twin of a call the authority denied, declined, or left
 * unanswered, as a lookup's does: a retry in a later turn, and the twin of a denied call, end the
 * pass as a repeat, and the twin of a declined or unanswered ask is refused after the agent reports
 * its `ask` event, and the pass goes on. The
 * tool must carry `annotations.consequential: true`, must not be named `recall`, and can share no
 * name with a lookup or another write, and a ledger with writes requires `agent.authority`;
 * construction throws `LedgerError` with code `'WRITE'` otherwise. A write runs through the agent's
 * scope, the host authority, the `consequential` floor, and the host's approver like any tool.
 * The ledger files a successful result as a finding, as it files a lookup's, adding the ids its
 * string arguments name to `ids` and never to `targets`. The finding supersedes every earlier
 * finding whose `ids` or owner ids meet its `targets`, and every such finding without targets in
 * its own tool group, as {@link collectWriteSupersessions} reads them. A handler that returns
 * undefined reads a call that changed nothing, which retires nothing. A refused, denied, aborted,
 * or thrown call, and a throwing handler, file nothing and retire nothing. The ledger reads the
 * targets again from the conversation on every scan, so pass the same writes on every hydrate.
 * When a write runs, the ledger also calls the handler on its result once, and the request admits
 * again each lookup call whose finding the write retired, so a later read that checks the write
 * passes the repeat stop; a second identical read with no write between is still a repeat.
 */
export interface LedgerWrite {
	readonly tool: ToolInterface
	readonly read: LedgerWriteHandler
}

/**
 * Carries one successful lookup result as the ledger read it.
 *
 * @remarks
 * `id` is the tool message's id, `name` and `arguments` come from the call it answers, and `text`
 * is the result text. `result` is what the lookup's handler read, undefined for a lookup that found
 * nothing; an empty finding still replaces an earlier finding of the same call. `targets` is present
 * on the finding of a write whose handler read a result: the ids whose state the call changed or
 * removed, which supersede the earlier findings that name them.
 */
export interface LedgerLookupFinding {
	readonly id: string
	readonly name: string
	readonly arguments: Readonly<Record<string, unknown>>
	readonly text: string
	readonly result: LedgerLookupResult | undefined
	readonly targets?: readonly string[]
}

/**
 * Carries the ids the ledger's lookups named and the owners among them.
 *
 * @remarks
 * `ids` holds every id a lookup argument or result named, owner ids included. `owners` maps each
 * owner id to its names in the order the lookups returned them, so a record's title takes the first
 * name read.
 */
export interface LedgerRegistry {
	readonly ids: ReadonlySet<string>
	readonly owners: ReadonlyMap<string, readonly string[]>
}

/**
 * Carries a registry prepared for matching: its ids, each owner name's owners, and the compiled needles.
 *
 * @remarks
 * `ids` is the registry's own id set. `aliases` maps each owner name to the ids of the owners that
 * carry it, in registry order, and `carriers` maps each word of a name to the distinct names it
 * appears in. `names` maps each name to its whole-name needle, which matches in any case, and
 * `words` maps a name to the needles of its capitalized words that no other name carries, which
 * match in their own case; a name without such a word has no `words` entry. Every needle matches
 * at word edges and carries neither the `g` nor the `y` flag, so a test keeps no state.
 *
 * `keys` maps each folded word to the names it selects, in alias order: each name enters under its
 * least-carried run of letters and digits, a tie going to its first run, and under the folded form
 * of each word its `words` needles hold, and a value lists a name once. `ranks` holds each id's
 * position in `ids` and each name's position in `aliases`, in two maps because a name can spell an
 * id.
 */
export interface LedgerIndex {
	readonly ids: ReadonlySet<string>
	readonly aliases: ReadonlyMap<string, readonly string[]>
	readonly carriers: ReadonlyMap<string, readonly string[]>
	readonly names: ReadonlyMap<string, RegExp>
	readonly words: ReadonlyMap<string, readonly RegExp[]>
	readonly keys: ReadonlyMap<string, readonly string[]>
	readonly ranks: {
		readonly ids: ReadonlyMap<string, number>
		readonly names: ReadonlyMap<string, number>
	}
}

/**
 * Carries the price of a prompt in tokens, measured against the model the ledger serves.
 *
 * @remarks
 * `scale` is the tokens one unit of the `estimateMessages` estimate costs. `overhead` is the tokens
 * every request carries beyond its messages, such as the tool definitions and the chat framing.
 * `scale` must be finite and greater than 0, and `overhead` finite and at least 0.
 */
export interface LedgerGauge {
	readonly scale: number
	readonly overhead: number
}

/**
 * Carries a stored gauge: its price, the digest of the tool definitions that price measured, and the
 * provider model it was measured on.
 *
 * @remarks
 * `digest` is what the `digestLedgerTools` helper returns for the calibrated definitions: those the
 * calibration request carried, or, when the options supplied the gauge, the ledger's calibrated
 * definitions at construction. The calibrated set is every definition a turn can advertise but the
 * tools a registered skill holds back while `agent.builtins` enables `load`. `model` is the
 * `model` of the ledger's provider, a non-empty string. A hydrate reuses the price only when the
 * hydrated ledger's calibrated definitions have the same digest and its provider has the same
 * `model`, and each `respond` call compares the digest again, so a calibrated definition added or
 * removed since drops the gauge. A dropped gauge is reported by nothing but the hydrated ledger's
 * `gauge` reading undefined, and its first `respond` calibrates before its first pass.
 */
export interface LedgerGaugeSnapshot extends LedgerGauge {
	readonly digest: string
	readonly model: string
}

/**
 * Selects the agent bounds, hooks, pacer, and context libraries a ledger passes through to the agent it builds.
 *
 * @remarks
 * `limit` must be a positive safe integer. Default: the `DEFAULT_LEDGER_LIMIT` constant. The
 * ledger owns every other agent option: the conversation, the tools, the selection handler, and
 * the scope. One memo set can serve many ledgers of one principal, and the plan prices what these
 * libraries add to the head. `pacer` also reaches the ledger's classifier, which hands the host
 * a turn while it files, so a page passes it to keep the filing out of one long task. The classifier
 * and the loop race its yield against the run signal, so a pacer that ignores its signal still
 * ends on a cancel. The ledger's agent is always strict: a transient judge failure or another
 * selection failure rejects that `respond` call after the `fault` event, and the next call asks the
 * judge again about whatever is still unanswered. A question the judge refuses is held, as
 * {@link LedgerOptions} states, and the request goes on. A provider failure in the first pass is
 * the one failure the answer pass recovers. `authority` gates every lookup and write:
 * the ledger passes its agent one authority that denies a name the ledger doesn't advertise, allows
 * `recall`, and hands every other call to this authority's `evaluate`, and every asked call to its
 * `ask`. Without it, the ledger allows each lookup and holds no approver, so a `consequential`
 * lookup is denied as unanswered at every call. In one request, the ledger denies the identical
 * retry in a later turn of a lookup or write call the authority denied, declined, or left
 * unanswered as a repeat, before its `evaluate` method and with no ask, and its `ask` refuses the
 * identical twin in the same batch of a declined or unanswered ask without calling this authority's
 * `ask`, so a person is asked about such a call once per request. The agent still reports that
 * twin's `ask` event. `builtins` enables the built-in tools, `delegates` declares depth-1 child
 * agents served as tools, and `workspace` names the workspace every request renders, as
 * `AgentOptions` describes them. A ledger with `builtins` or `delegates` requires `authority`:
 * construction throws `AgentError` with code `'AUTHORITY'` without it. The ledger tests each
 * parent built-in call for a repeat and for room before this authority reads it, prices each
 * declared delegate in calibration and prompt planning, excludes `recall` from every child
 * delegate's ceiling, isolates child tool calls and authority checks from the parent request's
 * repeat stop, recall cap, room commitments, and gauge usage, and forwards every admitted call to
 * this authority's `evaluate` and, for parent calls, its `ask`. While `builtins` enables `load`,
 * calibration measures every definition but the tools a registered skill holds back.
 */
export type LedgerAgentOptions = Pick<
	AgentOptions,
	| 'limit'
	| 'timeout'
	| 'on'
	| 'pacer'
	| 'instructions'
	| 'skills'
	| 'memos'
	| 'workspaces'
	| 'authority'
	| 'builtins'
	| 'delegates'
	| 'workspace'
	| 'recollect'
>

/**
 * Configures a ledger: its judge and the wording and cutoffs it files with, the desk topics, the
 * context capacity and generation cap, and the optional first-pass thinking, lookups, writes,
 * gauge, shares, snapshot, and agent options.
 *
 * @remarks
 * `judge` answers every filing question. `system` is the application's system text, a date
 * sentence included; it opens the system message, which also holds the instructions and the skills index the `agent` option supplies. The memos index and the workspace text go into the context message after it. Each request sends the recent window, its newest exchanges, and the current statements whole, in conversation order, and then a copy of the request turn, which carries the Earlier index of what `recall` can read. `topics` lists the desk
 * topics. `questions` and `thresholds` are required with no default; pass the `LEDGER_QUESTIONS`
 * constant for the measured wording, and fit `thresholds` on the wording and the judge you pass. `capacity` is the model's context window in tokens and must be a positive safe
 * integer. Without `gauge`, or a `snapshot` gauge priced on the same calibrated definitions under the same provider `model`, the ledger calibrates before its first pass. The ledger prices with a supplied `gauge` as stated and compares it with no reported usage. `share` defaults leaf by leaf to `DEFAULT_LEDGER_SHARE`. The ledger writes the `LEDGER_NOTES` text.
 * The `recall` tool takes at most `LEDGER_RECALL_LIMIT` calls in one request and then refuses with
 * the {@link LedgerNote} `closure` text; a recall's identity is its trimmed `key` alone.
 * A judge rejection with a `JudgeError` coded `'QUESTION'` is deterministic: the ledger holds that
 * question as a refused `Judgment` under its key, with a `missing` list naming every candidate,
 * reports a `LedgerError` coded `'HOLD'` through the agent's `fault` event once, and goes on with
 * the question undecided. Every later request, and a ledger hydrated from the snapshot, reads the held
 * question as `'skipped'` and asks it no more, until the wording, a topic, the message, or the judge's
 * `model` changes, or the host removes the judgment or its message. One key holds one judgment, so a
 * judge that alternates between models A, B, and A asks a held question again on its return to A.
 * Every other judge rejection is transient: it rejects that `respond` call after the `fault` event,
 * stores nothing, and the next call asks again.
 * `predict` is the generation cap in tokens, including thinking. It must be a positive safe
 * integer less than `capacity`; construction throws `LedgerError` with code `'CAPACITY'`
 * otherwise. The plan budgets
 * `max(0, (capacity - predict) * share.prompt - (overhead - spared + added) - holdback) / (1 + LEDGER_SCALE_DRIFT)`.
 * `spared` and `added` are what `computeToolPrice` returns for the definitions the first pass
 * advertises with the thread's shown skills, against the calibrated set. While that pass advertises
 * `load`, `holdback` is the `computeSkillPrice` of the largest skill the ceiling admits, the thread
 * does not show, and the `skills` share can still admit, plus the price of one result: the longer
 * of the longest stored tool result and the gauge's reply reserve. Otherwise it is 0.
 * The ledger sends no request it prices over `capacity - predict`. A first pass or a later turn that
 * does not fit ends with the agent's `abort` reason `overflow`, and the answer pass answers; an
 * answer pass that does not fit with its note left out rejects `respond` with `LedgerError` code
 * `'OVERFLOW'`.
 * While the plan cuts the recent window's exchanges and the Earlier index's rows, it keeps cutting
 * until the first turn leaves `remainder - predict >= 2 * reserve` or nothing is left behind, and
 * it never withdraws `recall` while something is left behind. Runtime recall fits whole results to measured remaining capacity at the larger of the
 * gauge rate and the request's measured rate, allowing `LEDGER_SCALE_DRIFT` for new text. Lack of
 * room omits results without closing recall.
 * `writes` lists the {@link LedgerWrite} entries the model can call; a ledger with writes requires
 * `agent.authority`. `snapshot` hydrates the conversation and
 * the marked ids a ledger's `snapshot()` returned; construction throws `LedgerError` with code
 * `'SNAPSHOT'` when `isLedgerSnapshot` refuses it, and `ConversationError` with code `'ROLE'` or
 * `'SNAPSHOT'` when its conversation holds a `system` message or repeats an id.
 * An own enumerable member this type or the `agent` pick does not declare refuses at construction
 * with a `ContractError` coded `'structure'`, an `AgentOptions` member the pick leaves out included,
 * and a declared member holding `undefined` reads as omitted.
 */
export interface LedgerOptions {
	readonly judge: JudgeInterface
	readonly system: string
	readonly topics: readonly LedgerTopic[]
	readonly questions: LedgerQuestion
	readonly thresholds: LedgerThreshold
	readonly capacity: number
	readonly predict: number
	/**
	 * Selects thinking for the first pass; the answer pass always sends thinking `false`.
	 * A boolean fixes thinking for every turn of the first pass; a {@link ThinkHandler} resolves
	 * thinking per turn from {@link ThinkContext}; omission leaves the provider's default in effect.
	 * A thinking model asked for a reply with no tools might end its turn inside its reasoning or
	 * think to the generation cap, and the answer pass exists to produce the reply.
	 */
	readonly think?: boolean | ThinkHandler
	/**
	 * Selects an opaque adapter label or label array for ledger request passes (`[]` selects the
	 * explicit unadapted base; arrays are deduplicated, sorted lexicographically by UTF-16 code unit,
	 * and frozen); calibration omits it so prompt scaling measures the shared base tokenizer and
	 * template.
	 */
	readonly adapter?: string | readonly string[] | AdapterHandler
	readonly gauge?: LedgerGauge
	readonly lookups?: readonly LedgerLookup[]
	readonly writes?: readonly LedgerWrite[]
	readonly share?: Partial<LedgerShare>
	readonly agent?: LedgerAgentOptions
	/** Hydrates from a snapshot: its conversation, its marked ids, and its gauge when these options supply none and the gauge priced the same tool definitions under the same provider `model`, because a `gauge` option wins over `snapshot.gauge`. */
	readonly snapshot?: LedgerSnapshot
}

/**
 * Holds the JSON-serializable state a ledger hydrates from: its conversation and the message ids it marked.
 *
 * @remarks
 * `conversation` carries the messages and judgments. `requests` lists the user messages
 * `respond` appended, `notes` the user messages carrying `LEDGER_NOTES` text, and `failures` the
 * tool messages whose call or reading failed, each in conversation order. Each id names a message
 * of `conversation.messages`: a request or note a `user` message and a failure a `tool` message.
 * `gauge` carries the scale, the overhead, the required `digest` of the tool definitions they
 * priced, and the required `model` of the provider they were measured on. A hydrated ledger whose
 * definitions have another digest, or whose provider has another `model`, drops the gauge and
 * calibrates before its first pass; a gauge with no `digest` or no non-empty `model` refuses the
 * snapshot, and `snapshot()` omits a gauge whose definitions JSON cannot render. The gauge's observations of earlier requests are
 * not carried, so a hydrated ledger sizes `recall` results and the plan's room for them from its
 * fallback reserve until it completes a request. A held question is a refused judgment of `conversation`, so a hydrated
 * ledger under the same judge identity asks it no more. Hydrating a second ledger from one snapshot forks
 * it at the parent's frontier. The snapshot is exact: a member this type does not declare, such as
 * `window`, refuses the hydrate. A write's
 * retirements carry no member: the hydrated ledger reads each write's targets again from the
 * conversation and its failures, so a changed `writes` list brings retired reads back live.
 */
export interface LedgerSnapshot {
	readonly conversation: ConversationSnapshot
	readonly requests: readonly string[]
	readonly notes: readonly string[]
	readonly failures: readonly string[]
	readonly gauge?: LedgerGaugeSnapshot
}

/**
 * Carries the outcome of one request a ledger served: the agent result of its reply and every pass
 * it took.
 *
 * @remarks
 * `passes` holds the first pass and, when the ledger ran one, the answer pass. `content` and
 * `partial` are the last pass's, `usage` sums the passes' usage, and `thinking` joins the passes'
 * reasoning; each optional member is present when any pass reported it. `stop` is the last pass's
 * stop, when one stopped it. `attempts` lists every {@link ClassifierAttempt} the request's
 * selections recorded, in asking order. A request's attempt count is its logical questions, never
 * its physical wire calls.
 */
export interface LedgerResult extends AgentResult {
	readonly passes: readonly AgentResult[]
	readonly attempts: readonly ClassifierAttempt[]
}

/** Carries one price a request committed: the tokens, the count of calls observed when it was committed, and the skill a `load` names. */
export interface LedgerCommit {
	readonly price: number
	readonly turn: number
	readonly skill?: string
}

/** Carries a recall result, its accepted whole groups, lookup line translations, and provider-turn position. */
export interface LedgerListing {
	readonly result: string
	readonly lines: ReadonlyMap<string, string>
	readonly groups: readonly string[]
	readonly turn: number
}

/** Carries the answer note and the partial messages omitted from its prompt. */
export interface LedgerRecovery {
	readonly digest: string | undefined
	readonly omitted: ReadonlySet<string>
}

/**
 * Holds what one `respond` call of a ledger keeps while it serves its request: the request message,
 * the filing attempts, admitted recollection, and plan its selections produced, the gauge calls of its passes, and its
 * repeat and recall stops.
 *
 * @remarks
 * A ledger creates one request per `respond` call and drops it when the call settles, so no request
 * state reaches a later call or a ledger tool a host calls by hand between requests. Each agent run the call makes is a pass: `open`
 * starts one, and `selection`, `boundary`, `usage`, `signal`, and `aborted` read the current pass,
 * the last one opened.
 * `calls` lists the gauge calls of every pass in order. A call stays in flight, taking its usage and
 * thinking, until its pass observes the next call, and is final from then on.
 */
export interface LedgerRequestInterface {
	/** Holds the scope last applied by the ledger's plan, or undefined before one. */
	readonly scope: ScopeInterface | undefined
	/** Records the scope applied by the ledger's plan for conditional restoration at settle. */
	apply(scope: ScopeInterface): void
	/** Records an error the request's run reported through its `fault` event. */
	fault(error: unknown): void
	/**
	 * Reports whether the request's run reported this error through its `fault` event.
	 *
	 * @param error - The value a pass rejected with
	 * @returns True if the run reported it; false otherwise
	 */
	faulted(error: unknown): boolean
	/** Holds the request message, or undefined until `enter` appends it. */
	readonly message: Message | undefined
	/** Holds the selection the request's last successful plan produced, or undefined before one. */
	readonly plan: Selection | undefined
	/** Holds the recollection Pass 1 admitted for this request, or undefined when none ran. */
	readonly recollection: Recollection | undefined
	/** Holds the selection the current pass's run adopted last, or undefined before one. */
	readonly selection: Selection | undefined
	/** Holds the conversation length at the current pass's start or at its last adopted selection, or undefined before a pass. */
	readonly boundary: number | undefined
	/** Holds the summed usage of the current pass's selections and calls, or undefined while none reported usage. */
	readonly usage: TokenUsage | undefined
	/** Holds the gauge calls of every pass in order, the call in flight last. */
	readonly calls: readonly GaugeCall[]
	/** Holds the filing attempts of every planning selection the request made, in asking order. */
	readonly attempts: readonly ClassifierAttempt[]
	/** Holds the signal `abort` aborts for the current pass's run, or undefined before a pass. */
	readonly signal: AbortSignal | undefined
	/** Reports whether `abort` ended the current pass, read from `signal`; false before a pass. */
	readonly aborted: boolean
	/**
	 * Aborts the current pass's run through `signal`, with the reason `'stray'`, so the run ends after its turn.
	 *
	 * @remarks
	 * The ledger calls it when a turn that advertised no tools made a call. A later call, and a call
	 * before a pass opens, changes nothing.
	 */
	abort(): void
	/**
	 * Appends the request's content to a conversation as a user message, once, and holds it as `message`.
	 *
	 * @param conversation - The conversation the request is served from
	 * @returns The request message; a later call returns it without appending again
	 */
	enter(conversation: ConversationInterface): Message
	/**
	 * Opens a pass, which becomes the current pass.
	 *
	 * @param boundary - The conversation length when the pass's run starts
	 */
	open(boundary: number): void
	/**
	 * Records the recollection Pass 1 admitted for this request and adds any spent usage to the
	 * current pass.
	 *
	 * @param recollection - The admitted recollection
	 */
	recollect(recollection: Recollection): void
	/**
	 * Records the selection the current pass's run adopted and adds the usage it spent.
	 *
	 * @param selection - The selection the run built its prompt from
	 * @param boundary - The conversation length when the run adopted it
	 */
	adopt(selection: Selection, boundary: number): void
	/**
	 * Starts a gauge call in the current pass, making that pass's call in flight final.
	 *
	 * @param call - The call's estimate and advertised tool count
	 * @param position - The conversation length when the call starts
	 */
	observe(call: GaugeCall, position: number): void
	/**
	 * Adds one call's reported usage to the current pass and records it on the call in flight.
	 *
	 * @param usage - The usage the provider reported for the call
	 */
	spend(usage: TokenUsage): void
	/**
	 * Records the thinking share of the call in flight, read from the first assistant message after
	 * the call's position.
	 *
	 * @remarks
	 * Records nothing while the call in flight has no reported completion or no such message carries
	 * thinking.
	 *
	 * @param messages - The conversation's messages
	 */
	think(messages: readonly Message[]): void
	/**
	 * Appends the attempts of one planning selection and holds its plan when planning succeeded.
	 *
	 * @param attempts - The selection's filing attempts, in asking order
	 * @param plan - The planned selection, or undefined when planning failed
	 */
	file(attempts: readonly ClassifierAttempt[], plan?: Selection): void
	/**
	 * Admits one tool call of the request, compared by tool name and canonical arguments.
	 *
	 * @param name - The tool name
	 * @param args - The call's arguments
	 * @throws {Error} Thrown with the {@link LedgerNote} `repeat` text when the request already admitted the same call
	 * @throws {Error} Thrown when the arguments have no canonical identity
	 */
	admit(name: string, args: Readonly<Record<string, unknown>>): void
	/**
	 * Releases one tool call the request admitted, so a later `admit` of the same call passes.
	 *
	 * @remarks
	 * The call is compared as `admit` compares it. A call the request never admitted, or one whose
	 * arguments have no canonical identity, changes nothing.
	 *
	 * @param name - The tool name
	 * @param args - The call's arguments
	 */
	release(name: string, args: Readonly<Record<string, unknown>>): void
	/**
	 * Records one tool call the authority denied, declined, or left unanswered, so `denied` reports it for the rest of the request.
	 *
	 * @remarks
	 * The call is compared as `admit` compares it, and a denial admits nothing. A call whose arguments
	 * have no canonical identity changes nothing. The ledger records each lookup or write call the
	 * agent's `deny` event reports with a decision.
	 *
	 * @param name - The tool name
	 * @param args - The call's arguments
	 */
	deny(name: string, args: Readonly<Record<string, unknown>>): void
	/**
	 * Reports whether the request recorded this tool call as denied.
	 *
	 * @param name - The tool name
	 * @param args - The call's arguments
	 * @returns True if `deny` recorded the same call, compared as `admit` compares it; false otherwise
	 */
	denied(name: string, args: Readonly<Record<string, unknown>>): boolean
	/**
	 * Counts one `recall` call, closing the request's recall tool when its recalls reach the limit.
	 *
	 * @throws {Error} Thrown with the {@link LedgerNote} `closure` text when the recall tool is closed
	 */
	recall(): void
	/** Closes the request's recall tool, so every later `recall` call throws the closure note. */
	close(): void
	/**
	 * Holds the stored first line of each lookup a recall result listed, keyed by its listed line.
	 *
	 * @param result - The recall result text
	 * @param lines - Each listed lookup line mapped to the first line of its stored content
	 * @param groups - The complete candidate groups, in listing order; only groups present in the result are retained
	 */
	list(result: string, lines: ReadonlyMap<string, string>, groups: readonly string[]): void
	/** Holds each recall result with its accepted groups and provider-turn position. */
	readonly listings: readonly LedgerListing[]
	/**
	 * Returns the stored first lines a recall result listed.
	 *
	 * @param result - The recall result text
	 * @returns Each listed lookup line mapped to its stored first line, or undefined when no recall returned `result`
	 */
	lines(result: string): ReadonlyMap<string, string> | undefined
	/**
	 * Records the tokens one cleared call commits to the next prompt.
	 *
	 * @param price - The tokens the call commits
	 * @param skill - The skill the call loads, for a `load`
	 */
	commit(price: number, skill?: string): void
	/** Holds the tokens committed after the call in flight started. */
	readonly committed: number
	/** Holds the skills the loads committed after the call in flight started name, in commit order. */
	readonly loads: readonly string[]
}

/**
 * Holds the members of a ledger's agent a host reads: its emitter, id, status, context, and abort.
 *
 * @remarks
 * It is one frozen record the ledger builds at construction, and it holds no `generate` or `stream`
 * member, own or inherited, so the ledger's `respond` and `stream` methods are the only callers that
 * start a run on the agent: every run is a pass of the active `respond` or `stream` call, on the
 * ledger's `conversation`. The
 * `emitter`, `id`, and `context` members are the agent's own. The `status` member reads the agent's
 * live status, and `abort` ends the active pass partial with the reason it takes; because the caller
 * did not abort, the ledger then runs the answer pass. To serve another conversation, build another
 * ledger or another agent for it.
 *
 * @example
 * ```ts
 * import { createLedger } from '@orkestrel/agent'
 *
 * const ledger = createLedger(provider, options) // `provider` and `options` come from the host
 * ledger.agent.emitter.on('request', (_index, request) => log(request.tools?.length))
 * ledger.agent.status // 'idle'
 * 'generate' in ledger.agent // false
 * ```
 */
export type LedgerAgentInterface = Pick<
	AgentInterface,
	'emitter' | 'id' | 'status' | 'context' | 'abort'
>

/**
 * Serves the requests of one conversation through an agent whose prompt the ledger projects from
 * what the judge filed.
 *
 * @remarks
 * The ledger files every message of its conversation through the injected judge, projects the
 * owner records and the rules record from that filing, and sends the recent window of the newest
 * exchanges, the current statements whole, and a copy of the request turn carrying the Earlier index
 * of what `recall` reads. It owns its agent:
 * applying a scope that carries `select` displaces the ledger's selection handler. A message
 * removed from `conversation`, one by one or by `clear`, takes the ledger's marks of it at the
 * removal. A request in flight at the removal files no tool result onto another message, so neither
 * the next request nor a snapshot carries the message's state.
 */
export interface LedgerInterface {
	/**
	 * Holds the record of the agent the ledger drives, with the ledger's tools and selection handler;
	 * it starts no run, so the `respond` and `stream` methods run every pass.
	 */
	readonly agent: LedgerAgentInterface
	/** Holds the one conversation the ledger files and serves. */
	readonly conversation: ConversationInterface
	/** Holds the measured price of a prompt, or undefined until the ledger calibrates when neither the options nor a snapshot priced on the same tool definitions under the same provider `model` supplied one. */
	readonly gauge: LedgerGauge | undefined
	/**
	 * Appends `content` as a user message and serves it through to its reply.
	 *
	 * @remarks
	 * The ledger calibrates first while `gauge` is undefined, and again when the digest of its tool
	 * definitions at this call differs from the one its gauge priced. When the first pass ends
	 * without final
	 * text and the caller did not abort, the ledger adds the results and cue notes and makes one
	 * answer pass that advertises no tools. In either pass, a call the model makes in a turn that
	 * advertises no tools runs nothing and ends the pass after that turn, so such a pass makes one
	 * model generation, whatever the agent's `limit`; when every call of that turn failed, the ledger
	 * stores the reply without its calls, as a call-free turn stores it. That pass ends with the
	 * reply's text and `partial: false`, or partial with empty content when the reply carries no text. A rejected first pass counts as unfinished; when the
	 * answer pass rejects as well, `respond` rejects with that pass's error. A transient judge failure,
	 * or another selection failure, rejects `respond` after the agent's `fault` event; a question the
	 * judge refuses is held and reported through `fault` as {@link LedgerOptions} states, and the
	 * request goes on. A `respond`, `stream`, or `calibrate` call while any of them is in flight
	 * rejects with an `AgentError` whose `code` is `'CONCURRENCY'`, and a call after `destroy` rejects
	 * with `LedgerError` code `'DESTROYED'`. A calibration call that reports no prompt usage, or a prompt usage of 0 or less, rejects with
	 * `LedgerError` code `'GAUGE'`; a provider error during calibration rejects with that error. A calibration call, with the
	 * tool definitions, without them, or with the workspace text, that reports a prompt over `capacity`, the head included,
	 * rejects with the same code and stores no request.
	 * Every run on the ledger's agent is a pass of this method or of `stream`, because `agent` holds no
	 * `generate` or `stream` member. A direct call to `agent.context.select` for a message no active
	 * `respond` or `stream` call owns returns a selection whose `fault` is a `LedgerError` with code `'REQUEST'`, on
	 * `conversation` or another one, and asks the judge nothing; over another conversation, that
	 * selection carries that conversation's view alone. Calibration owns no message, so a direct
	 * selection during it faults the same way. Host code that calls a ledger tool by hand through
	 * `agent.context.tools` while a request runs reaches that request's state: a lookup or a write
	 * meets its repeat stop, and a `recall` call spends its recall limit. Between requests, and during
	 * calibration, such a call reads no request's state and runs with no repeat stop, recall limit, or
	 * close rule. Every rejection leaves the ledger free for a later call.
	 *
	 * @param content - The request text
	 * @param signal - An optional caller signal; an abort during calibration rejects with its reason; afterward it ends the request partial and skips the answer pass
	 * @returns The reply, the passes the request took, and the filing attempts of this request alone
	 * @throws {LedgerError} Thrown when a calibration call reports no prompt usage, or a prompt usage of 0 or less (code `'GAUGE'`)
	 * @throws {LedgerError} Thrown when a calibration call, with the tool definitions, without them, or with the workspace text, reports a prompt over `capacity`, the head included (code `'GAUGE'`)
	 * @throws {AgentError} Thrown when a request or calibration is active (code `'CONCURRENCY'`)
	 * @throws {LedgerError} Thrown after `destroy`, or after the host destroyed the emitter of `agent` or of `conversation` (code `'DESTROYED'`)
	 * @throws {ContractError} Thrown when `signal` is defined and is not a native `AbortSignal`
	 */
	respond(content: string, signal?: AbortSignal): Promise<LedgerResult>
	/**
	 * Appends `content` as a user message and serves it as `respond` does, yielding each pass's chunks as they arrive.
	 *
	 * @remarks
	 * The ledger serves the request as `respond` serves it, and drives each pass through its
	 * agent's stream: `events` yields the first pass's {@link AgentChunk} values, then the answer
	 * pass's when the ledger runs one, each in the order its provider streamed it, and `result`
	 * settles the {@link LedgerResult} `respond` would settle. A chunk carries no pass boundary, so
	 * the tokens of a first pass the answer pass replaces still reach the consumer, while
	 * `result.content` holds the last pass's content alone; read `result.content` as the reply.
	 * Breaking out of `events` early aborts the request as a caller abort does: the pass in flight
	 * ends partial and the ledger runs no answer pass. The handle's `abort` method ends the request
	 * the same way. Every refusal `respond` rejects with reaches the caller through `result`, and
	 * `events` throws it after the chunks before it, so the call itself never throws:
	 * `'CONCURRENCY'` while a request or calibration is in flight, `'DESTROYED'` after `destroy`, and
	 * a `ContractError` for a `signal` that is not a native `AbortSignal`. A handle whose `result` is
	 * never awaited raises no unhandled rejection.
	 *
	 * @param content - The request text
	 * @param signal - An optional caller signal, read as `respond` reads it
	 * @returns A live handle: `events` yields every pass's chunks, `result` settles the request, and `abort` ends it as a caller abort does
	 */
	stream(content: string, signal?: AbortSignal): StreamInterface<AgentChunk, LedgerResult>
	/**
	 * Measures the gauge, holds it as `gauge`, and returns it.
	 *
	 * @remarks
	 * The ledger sends the head its agent's context builds for an empty turn, with no workspace text and
	 * no conversation message, to the provider with the calibrated tool definitions and then without
	 * them, and the difference between the calls is the overhead cost. When the workspace the next
	 * request renders adds text, a third call carries the head and that text with no definitions, cut
	 * to the capacity the second call left over `LEDGER_SAMPLE_BYTES`, in characters. The scale is the
	 * reported prompt of the head with the workspace over its estimate, a cut text's tokens scaled to the
	 * whole text's estimate, and never under the head's own rate; with no workspace text it is the
	 * second call's prompt over the head's estimate. When the call with the definitions reports a
	 * prompt over `capacity`, the head included, the ledger sends no second call, stores no gauge, and
	 * rejects with `LedgerError` code `'GAUGE'`, whose `context` holds `capacity` and `prompt`; the
	 * call without them and the call with the workspace text refuse the same way. The ledger records the digest of the
	 * definitions the call with tools carried, and its snapshot stores that digest with the gauge.
	 * An abort during calibration rejects with the abort reason. A call during `respond`, `stream`, or
	 * `calibrate` rejects with `AgentError` code `'CONCURRENCY'`.
	 *
	 * @param signal - The signal that aborts every calibration call
	 * @returns The measured gauge
	 * @throws {LedgerError} Thrown when a call reports no prompt usage, or a prompt usage of 0 or less (code `'GAUGE'`)
	 * @throws {LedgerError} Thrown when a calibration call, with the tool definitions, without them, or with the workspace text, reports a prompt over `capacity`, the head included (code `'GAUGE'`)
	 * @throws {AgentError} Thrown when a request or calibration is active (code `'CONCURRENCY'`)
	 * @throws {LedgerError} Thrown after `destroy`, or after the host destroyed the emitter of `agent` or of `conversation` (code `'DESTROYED'`)
	 */
	calibrate(signal: AbortSignal): Promise<LedgerGauge>
	/**
	 * Serializes the conversation, the marked ids, and the gauge into a snapshot a later ledger hydrates from.
	 *
	 * @remarks
	 * The ledger first files every tool result whose message is appended; a result whose tool message
	 * is not yet appended is not captured. A call while a `respond`, `stream`, or `calibrate` call is
	 * in flight throws, because an entered, unanswered request would hydrate as a dangling request.
	 * The `gauge` member carries the digest of the tool definitions the gauge priced and the provider
	 * `model` it was measured on. The snapshot holds no mark of a message removed from
	 * `conversation`.
	 *
	 * @returns The snapshot, each id list in conversation order and `gauge` present after the ledger holds one whose definitions JSON renders
	 * @throws {AgentError} Thrown when a request or calibration is active (code `'CONCURRENCY'`)
	 * @throws {LedgerError} Thrown after `destroy`, or after the host destroyed the emitter of `agent` or of `conversation` (code `'DESTROYED'`)
	 */
	snapshot(): LedgerSnapshot
	/**
	 * Tears the ledger down: destroys its conversation's emitter and its agent's emitter, which ends every subscription on them, and refuses every later call.
	 *
	 * @remarks
	 * The ledger's capacity gate, filing, and marks run on listeners of those two emitters, so after
	 * `destroy` the `respond`, `stream`, `calibrate`, and `snapshot` methods refuse with `LedgerError`
	 * code `'DESTROYED'`, as they do once a host destroys either emitter by hand. The `agent`,
	 * `conversation`, and `gauge` members still read, and a second `destroy` call changes nothing. A
	 * call while a request or calibration is in flight throws and changes nothing: abort the request
	 * and await it first.
	 *
	 * @throws {AgentError} Thrown when a request or calibration is active (code `'CONCURRENCY'`)
	 */
	destroy(): void
	/**
	 * Reads the prompt budget and holdback terms for the current scope, optionally narrowed by `scope`,
	 * or returns `undefined` while `gauge` is uncalibrated.
	 *
	 * @remarks
	 * Prices the exact same formula the planner uses under `intersectFilters(agent.context.scope, scope)`:
	 * `prompt` is `(capacity - predict) * share.prompt`, `overhead`, `spared`, and `added` come from
	 * the calibrated definitions against the ceiling's advertised set (including `recall` when admitted),
	 * `holdback` is the `share.skills`-bounded reservation for an unshown skill plus one result reserve
	 * while `load` is advertised, and `total` is `Math.max(0, prompt - (overhead - spared + added) - holdback) / (1 + LEDGER_SCALE_DRIFT)`.
	 *
	 * @param scope - An optional scope narrowing `agent.context.scope` for this reading
	 * @returns The budget breakdown, or `undefined` when uncalibrated
	 * @throws {AgentError} Thrown when a request or calibration is active (code `'CONCURRENCY'`)
	 * @throws {LedgerError} Thrown after `destroy`, or after the host destroyed the emitter of `agent` or of `conversation` (code `'DESTROYED'`)
	 * @throws {ContractError} Thrown when `scope` is defined and does not implement `ScopeInterface` (code `'placement'`)
	 */
	budget(scope?: ScopeInterface): LedgerBudget | undefined
}

/**
 * Carries the ledger's filing of its conversation's messages, keyed by message id.
 *
 * @remarks
 * `quiet` holds the messages the projection leaves out. `categories` maps each decided message to
 * its category and `topics` to its desk topics. `amendments` and `supersessions` map an earlier message
 * to the later messages that replace part or all of it, in conversation order.
 */
export interface LedgerClassification {
	readonly quiet: ReadonlySet<string>
	readonly categories: ReadonlyMap<string, LedgerCategory>
	readonly topics: ReadonlyMap<string, readonly string[]>
	readonly amendments: ReadonlyMap<string, readonly string[]>
	readonly supersessions: ReadonlyMap<string, readonly string[]>
}

/**
 * Carries one record line: a sentence of a live message, verbatim except that a sentence that opens with a pronoun opens with its party and a colon.
 *
 * @remarks
 * `source` is the message id and `sentence` the zero-based index of the sentence in it. `party` is
 * the person a sentence that opens with a pronoun refers to, read from the sentence before it;
 * `text` then opens with `party` and a colon. `topics` are the source's desk topics and `role` its
 * role.
 */
export interface LedgerLine {
	readonly text: string
	readonly source: string
	readonly sentence: number
	readonly party?: string
	readonly topics: readonly string[]
	readonly role: MessageRole
}

/**
 * Carries one record: the live messages placed on one owner or on the rules, as lines.
 *
 * @remarks
 * `key` is `rules` for the rules record and `owner:` followed by the owner id for an owner record.
 * `title` is `Rules`, or the owner's first name with its id. `members` lists the placed message ids
 * in conversation order.
 */
export interface LedgerRecord {
	readonly key: string
	readonly title: string
	readonly members: readonly string[]
	readonly lines: readonly LedgerLine[]
}

/**
 * Carries one recall key: the value a `recall` call passes as its `key`, and what `recall` lists under it.
 *
 * @remarks
 * A recall key is neither a record key (`LedgerRecord.key`) nor a judgment key. `name` is an
 * exchange key, `previous` for the last replied exchange and `previous-N` for the one N exchanges
 * back, `rules`, an id, or a desk topic's name, as the `recall` tool reads it. `description` says
 * what the key lists: how far back the exchange is, the rules record, how many earlier messages
 * carry the id and the names of its owner, or the topic's criterion. The Earlier index of a request
 * copy lists these keys, an exchange key only for an exchange the recent window leaves out, and a
 * `recall` call that lists nothing names up to `LEDGER_MISS_LIMIT` of them back.
 */
export interface LedgerKey {
	readonly name: string
	readonly description: string
}

/**
 * Carries one exchange: a marked request and its final call-free reply.
 *
 * @remarks
 * The exchange keys of the `recall` tool resolve to these, `previous` to the newest and
 * `previous-N` to the one N exchanges back. A request with no such reply makes no exchange.
 */
export interface LedgerExchange {
	readonly request: Message
	readonly reply: Message
}

/**
 * Carries one earlier user message a request's opening can retrieve: its id, the messages it shows, what it matched on, and its word score.
 *
 * @remarks
 * `source` is a statement or a request turn the opening doesn't show, or the newest successor of a
 * superseded one. `members` is `source` with the amenders it brings, in the order
 * the `scanAmendments` helper visits them. `basis` is the strongest of {@link LEDGER_MATCH_BASES} the
 * source meets, and `score` sums the log inverse frequency of the words it shares with the request.
 */
export interface LedgerMatch {
	readonly source: string
	readonly members: readonly string[]
	readonly basis: LedgerMatchBasis
	readonly score: number
}

/**
 * Carries one exchange of a request's subject window in the form an opening shows it.
 *
 * @remarks
 * `depth` is 1 for the last exchange that has a reply and N for the one N exchanges back, as the
 * exchange key `previous-N` names it. `messages` is the form, in stored order: the whole exchange,
 * its request, the call groups whose every call has its result and whose results no shown later
 * lookup retired, and its reply; that form less the groups whose every call is `recall`; or the
 * pair, its request and its reply alone, the one form of a far member.
 */
export interface LedgerMember {
	readonly exchange: LedgerExchange
	readonly depth: number
	readonly messages: readonly Message[]
}

/**
 * Carries what a request's plan reads before it prices a layout: the request, its projection, the
 * statements, brief, and recurrence it can keep, the subjects, and the subject window's forms.
 *
 * @remarks
 * `before` holds the messages stored before the request, `current` its current statements, `brief`
 * the statements the `collectLedgerBrief` helper keeps that no current statement is, in conversation
 * order, and `recurrences` the newest member of each recurrence that no current statement is and
 * nothing supersedes, newest first. `built` is the head the first turn renders, `recallable` what `recall`
 * can list from before the request, and `lists` and `disclosure` the run scope and the shown skills
 * the plan prices. `subjects` is what the `collectLedgerSubjects` helper returns for the request, and
 * `depths` maps each exchange's request id to its depth. The subject window is the newest exchange,
 * then the newest exchanges whose subject the `matchesLedgerSubject` helper matches to the request's,
 * at most `LEDGER_RECENT_LIMIT` in all; its contiguous run is the members whose depths run unbroken
 * back from the newest, and every member past the first gap is far. `ladder` holds the newest
 * exchange's forms, fullest first: whole, less its all-`recall` groups, and the pair, each only
 * where it differs from the one before. `older` holds the forms of each member of the contiguous run
 * past the newest, newest first and each whole then less its all-`recall` groups, when the newest
 * exchange shows its lookups; `spared` holds them when it shows none, so no lookup of the newest
 * retires a group. `far` holds each far member as its pair, newest first.
 */
export interface LedgerSurvey {
	readonly request: Message
	readonly input: LedgerProjectionInput
	readonly projection: LedgerProjection
	readonly before: readonly Message[]
	readonly current: readonly Message[]
	readonly brief: readonly Message[]
	readonly recurrences: readonly Message[]
	readonly built: readonly Message[]
	readonly recallable: readonly Message[]
	readonly lists: ScopeFilter
	readonly disclosure: AgentDisclosure
	readonly subjects: ReadonlyMap<string, ReadonlySet<string>>
	readonly depths: ReadonlyMap<string, number>
	readonly ladder: readonly LedgerMember[]
	readonly older: ReadonlyArray<readonly LedgerMember[]>
	readonly spared: ReadonlyArray<readonly LedgerMember[]>
	readonly far: readonly LedgerMember[]
}

/**
 * Holds the drift-adjusted prompt budget and its pricing terms for one scope.
 *
 * @remarks
 * `prompt` is `(capacity - predict) * share.prompt`; `overhead`, `spared`, and `added` are the
 * calibrated definition prices against the scope's advertised tools; `holdback` is the reservation
 * kept for an unshown skill load and one tool result; and `total` is
 * `Math.max(0, prompt - (overhead - spared + added) - holdback) / (1 + LEDGER_SCALE_DRIFT)`.
 */
export interface LedgerBudget {
	readonly capacity: number
	readonly predict: number
	readonly prompt: number
	readonly overhead: number
	readonly spared: number
	readonly added: number
	readonly holdback: number
	readonly total: number
}

/**
 * Carries one plan of a request's opening at one advertised tool set: what it shows, its Earlier
 * index, and the readings that choose between the plan with `recall` and the plan without it.
 *
 * @remarks
 * `shown` holds the messages the opening sends before the request copy, and `keys` the copy's index
 * rows. `withheld` is true when the plan leaves behind something `recall` can list. `intact` is true
 * when it shows the newest exchange in the form the window's rung gave it, or there is no exchange.
 * `roomy` is true when its first turn leaves `recall` the close rule's room. `requests` counts the
 * request turns it shows, in the window or as copies, and `recent` those of the subject window's
 * members: the newest exchange's in its form or as a copy, each contiguous member's whole, less its
 * all-`recall` groups, or as a copy, and each far member's in its pair. A far member the shares cut
 * shows no copy, so it counts nothing.
 */
export interface LedgerPlanResult {
	readonly shown: readonly Message[]
	readonly keys: readonly LedgerKey[]
	readonly withheld: boolean
	readonly intact: boolean
	readonly roomy: boolean
	readonly requests: number
	readonly recent: number
}

/** Identifies an accepted direct message amendment whose sentence scope remains unresolved. */
export interface LedgerAmendment {
	readonly earlier: string
	readonly later: string
}

/**
 * Carries the records projected from a conversation, accepted amendments, and the live messages no
 * record placed.
 */
export interface LedgerProjection {
	readonly records: readonly LedgerRecord[]
	readonly amendments: readonly LedgerAmendment[]
	readonly orphans: readonly string[]
}

/**
 * Carries what a projection reads.
 *
 * @remarks
 * `system` is the system text, whose names never serve as a party. `exclusions` lists the message ids
 * no record places, such as requests and ledger notes. `owners` maps each owner id to its names.
 * `findings` lists the lookup results in conversation order, and `entities` maps a message id to
 * the registry ids its text names.
 */
export interface LedgerProjectionInput {
	readonly system: string
	readonly exclusions: readonly string[]
	readonly owners: ReadonlyMap<string, readonly string[]>
	readonly messages: readonly Message[]
	readonly findings: readonly LedgerLookupFinding[]
	readonly entities: ReadonlyMap<string, readonly string[]>
	readonly classification: LedgerClassification
}

/**
 * Reads a message's category from its shape, or returns undefined to leave it to the judge.
 *
 * @param message - The message to file
 * @returns The category the message's shape decides, or undefined
 */
export type LedgerCategoryHandler = (message: Message) => LedgerCategory | undefined

/**
 * Lists the registry ids and owner ids a text names.
 *
 * @param text - The text to read
 * @param partial - If `true`, a name word that only one owner name carries also names that owner; if `false`, only a whole name does
 * @returns The ids the text names
 */
export type LedgerEntityHandler = (text: string, partial: boolean) => ReadonlySet<string>

/**
 * Configures a classifier: the conversation it files, the judge and the wording it asks with, the
 * desk topics, the cutoffs, the ledger's handlers, and the optional pacer.
 *
 * @remarks
 * `assign` decides the category of a message the ledger wrote or a tool returned, without a
 * question. `entities` names the registry ids a text carries, which decide the pairs it asks about:
 * a correction pairs with an earlier message that isn't quiet or a request and shares a registry
 * id, an owner, or a desk topic with it, and a correction carrying an id that holds a letter, read
 * from its text or named by `entities`, pairs only with such a message that carries one of its ids.
 * While it pairs corrections, the `classify` method reads each message's quiet flag and near set at
 * most once per call and reuses them for every later correction, so a change to the conversation,
 * its judgments, or the judge's model made while the call waits on the judge or a host turn reaches
 * the next call. `pacer` paces the
 * filing: before a step, when the `LEDGER_SLICE` constant's milliseconds have run since the last host turn, the call awaits the pacer's `yield` method. With
 * no pacer, the call takes no host turn and reads no added clock.
 */
export interface ClassifierOptions {
	readonly conversation: ConversationInterface
	readonly judge: JudgeInterface
	readonly questions: LedgerQuestion
	readonly topics: readonly LedgerTopic[]
	readonly thresholds: LedgerThreshold
	readonly assign: LedgerCategoryHandler
	readonly entities: LedgerEntityHandler
	readonly pacer?: FlowPacerInterface
}

/** Names the filing question a classifier asked: a message's category, a message's topic, or an earlier and later message's amendment or supersession. */
export type ClassifierPhase = 'category' | 'topic' | 'amends' | 'supersedes'

/**
 * Names what became of one filing question.
 *
 * @remarks
 * `cached` means the conversation already held a matching judgment with an answer, so the classifier did not call the judgment manager.
 * `skipped` means the conversation held a matching judgment with a refusal, a held question or a
 * question a wire refused, or a message the question names left the conversation, and the
 * classifier did not call the judgment manager.
 * `resolved` means the judgment manager's resolve call fulfilled, with an answer or a refusal.
 * `failed` means it rejected while the caller's signal was live; the attempt that holds a question
 * the judge refused reads `failed` too.
 * `aborted` means it rejected with a `JudgeAbortError` or after the caller's signal aborted.
 */
export type ClassifierOutcome = 'cached' | 'skipped' | 'resolved' | 'failed' | 'aborted'

/**
 * Carries what became of one filing question: its judgment key, its phase, its outcome, and the time spent resolving it.
 *
 * @remarks
 * `key` is the judgment key the classifier asked or reused. `duration` is the monotonic milliseconds
 * the classifier waited on the judgment manager's resolve call, present for `resolved`, `failed`, and `aborted`
 * and absent for `cached` and `skipped`, which make no resolve call. An attempt counts one logical
 * question. It counts neither the physical wire calls a judge made nor a request that joined
 * another pending request, and a question the caller's signal aborted before its resolve call began
 * has no attempt.
 */
export interface ClassifierAttempt {
	readonly key: string
	readonly phase: ClassifierPhase
	readonly outcome: ClassifierOutcome
	readonly duration?: number
}

/**
 * Carries the judgment keys one classification rests on and the judge usage it spent.
 *
 * @remarks
 * `attempts` lists one {@link ClassifierAttempt} per logical question, in asking order, including
 * the attempt a caller abort interrupted. `holds` lists one `LedgerError` coded `'HOLD'` per
 * question this call held: its `cause` is the judge's rejection and its `context` holds the
 * question's `key`, `phase`, and `sources`. Each result owns its arrays.
 */
export interface ClassifierResult {
	readonly judgments: readonly string[]
	readonly usage?: TokenUsage
	readonly attempts: readonly ClassifierAttempt[]
	readonly holds: readonly LedgerError[]
	/** Holds the error when an assign or entities handler throw, a pacer rejection, or a caller abort interrupts classification; judgments and usage retain the partial result. A judge rejection under a live signal sets no fault. */
	readonly fault?: Error
	/** Holds the first transient judge rejection of this call under a live signal: that question stays undecided and the filing goes on, so the result is whole but for it. A held question sets none. */
	readonly failure?: Error
}

/**
 * Files a conversation's messages through a judge and reads the filing.
 *
 * @remarks
 * Every reading derives from the conversation's recorded judgments and the cutoffs; the classifier
 * keeps no filing state of its own. A judge rejection with a `JudgeError` coded `'QUESTION'` under a live
 * signal records a refused judgment under the question's key, whose `missing` list names every
 * candidate, and every later call reads it as held. Any other judge error leaves its item
 * undecided and records nothing.
 */
export interface ClassifierInterface {
	/**
	 * Asks every filing question the conversation's judgments lack a reading for.
	 *
	 * @param requests - The request ids, which skip category questions and receive only enabled request-topic questions
	 * @param signal - The signal that aborts the questions; completed judgments stay recorded
	 * @returns The judgment keys, usage spent, one attempt per logical question, and the holds this call recorded; a throw from the assign or entities handler, a pacer rejection, or a caller abort returns the partial result with `fault`; a transient judge rejection under a live signal leaves that question undecided and sets `failure`
	 */
	classify(requests: ReadonlySet<string>, signal: AbortSignal): Promise<ClassifierResult>
	/**
	 * Returns the assigned or recorded category, or undefined when no category reaches its cutoff or the user literal floor suppresses a quiet winner.
	 *
	 * @param id - The id of the message
	 * @returns The category, or undefined
	 */
	category(id: string): LedgerCategory | undefined
	/**
	 * Returns true for a quiet assignment or a recorded quiet weight at the cutoff, except for a user message carrying an id or number; false otherwise.
	 *
	 * @param id - The id of the message
	 * @returns True if the message is quiet; false otherwise.
	 */
	quiet(id: string): boolean
	/**
	 * Returns true if the message is filed as decisive; false otherwise.
	 *
	 * @param id - The id of the message
	 * @returns True if the message is decisive; false otherwise.
	 */
	decisive(id: string): boolean
	/**
	 * Returns the desk topics the message is filed under.
	 *
	 * @param id - The id of the message
	 * @returns The names of the message's desk topics
	 */
	topics(id: string): ReadonlySet<string>
	/**
	 * Returns the filing of every message in the conversation.
	 *
	 * @returns The classification of the conversation
	 */
	classification(): LedgerClassification
}

/**
 * Carries one agent call as the gauge reads it.
 *
 * @remarks
 * `estimate` is the `estimateMessages` estimate of the call's messages. `prompt` and `completion`
 * are the tokens the provider reported, absent when it reported none. `tools` is the count of tool
 * definitions the call advertised. `spared` is the tokens of definitions it did not advertise;
 * estimated use subtracts it from overhead, floored at 0. `added` is the tokens of definitions it
 * advertised beyond the calibrated set; estimated use adds it. Omission means 0 for both.
 * Observation rescales only with exact overhead: `spared` absent or zero retains all overhead, and
 * `spared` at or above overhead retains none. A partially spared first call, and a first call with
 * `added` above 0, keep the prior scale.
 * `thinking` estimates the completion tokens spent on thinking from its share of the generated
 * characters, rounded to the nearest integer and capped at `completion`. With replay `'none'`,
 * the measured call uses `prompt + completion - thinking`; other policies retain the whole
 * completion. The reply reserve reads `completion - (thinking ?? 0)` for every replay policy.
 */
export interface GaugeCall {
	readonly estimate: number
	/** Tokens spared by tool definitions this call did not advertise. Default: 0. */
	readonly spared?: number
	/** Tokens of definitions this call advertised beyond the calibrated set. Default: 0. */
	readonly added?: number
	readonly prompt?: number
	readonly completion?: number
	readonly thinking?: number
	readonly tools: number
}

/**
 * Configures a gauge: its starting price of a prompt and the context capacity it measures against.
 *
 * @remarks
 * `predict` is the generation cap in tokens, including thinking. It must be a positive safe
 * integer less than `capacity`; construction throws `LedgerError` with code `'CAPACITY'`
 * otherwise. `replay` names the thinking the next request carries. Default: `'none'`.
 * Measured use is `prompt + completion - (thinking ?? 0)` for `'none'`, and `prompt + completion`
 * otherwise; absent completion counts as 0. Without prompt usage, use is
 * `max(0, overhead - (spared ?? 0)) + (added ?? 0) + scale * estimate`.
 * Capacity left is `max(0, capacity - used)`. The reply reserve adds recall uniform at the marginal
 * rate to the largest observed reply's `completion - (thinking ?? 0)` for every policy.
 * Without a positive reply observation, it prices the longest reply text at that rate. The room formula
 * `max(0, (remainder - predict - reserve) / 2 / rate)` is the planning forecast. The ledger's runtime
 * recall instead fits results below `capacity - predict`, anchoring the prefix to reported usage
 * and pricing additions at the larger of the marginal rate and the request's measured rate, with
 * `LEDGER_SCALE_DRIFT` headroom. The measured rate subtracts overhead only where `observe` would
 * rescale; partially spared calls retain the marginal rate. Missing usage uses an estimate.
 */
export interface GaugeOptions extends LedgerGauge {
	readonly capacity: number
	readonly predict: number
	readonly replay?: ThinkingReplay
}

/**
 * Prices prompts in tokens and measures the room a request has left.
 *
 * @remarks
 * `scale` holds the price from the last observation; `overhead` holds the construction price.
 */
export interface GaugeInterface extends LedgerGauge {
	/**
	 * Returns the tokens one more estimate unit adds within a request, fitted over the observed calls.
	 *
	 * @param calls - The calls of the request so far
	 * @returns The tokens one estimate unit adds
	 */
	rate(calls: readonly GaugeCall[]): number
	/**
	 * Returns the tokens of the capacity the last call left.
	 *
	 * @remarks
	 * Applies the measured-use and fallback formulas in {@link GaugeOptions}.
	 *
	 * @param calls - The calls of the request so far
	 * @returns The tokens left
	 */
	remainder(calls: readonly GaugeCall[]): number
	/**
	 * Returns the tokens a reply turn needs after the calls, given the longest reply text written so far.
	 *
	 * @remarks
	 * Applies the reply reserve described in {@link GaugeOptions}.
	 *
	 * @param calls - The calls of the request so far
	 * @param longest - The longest reply text written so far
	 * @returns The tokens to reserve
	 */
	reserve(calls: readonly GaugeCall[], longest: string): number
	/**
	 * Returns the estimate units a recall result can take without taking the reply's room.
	 *
	 * @remarks
	 * Applies the recall-room formula in {@link GaugeOptions}; {@link LedgerOptions} describes
	 * the ledger's close rule.
	 *
	 * @param calls - The calls of the request so far
	 * @param longest - The longest reply text written so far
	 * @returns The estimate units available
	 */
	room(calls: readonly GaugeCall[], longest: string): number
	/**
	 * Rescales from a completed request's first call and keeps its calls and the final reply's completion.
	 *
	 * @param calls - The calls of the completed request
	 * @param reply - The call that delivered the final answer, absent when no final answer was delivered
	 */
	observe(calls: readonly GaugeCall[], reply?: GaugeCall): void
}

/** Names the machine-readable conditions a `LedgerError` error reports. */
export type LedgerErrorCode =
	/** Reports a selection whose request is neither an active `respond` call's request nor a ledger note. */
	| 'REQUEST'
	/** Reports a question the judge refused, which the ledger holds as a refused judgment and reports through the agent's `fault` event. */
	| 'HOLD'
	/** Reports a threshold that is not finite or lies outside the interval above 0 up to and including 1. */
	| 'THRESHOLD'
	/** Reports a share that is not finite or lies outside the interval above 0 up to and including 1. */
	| 'SHARE'
	/** Reports an invalid capacity or a generation cap that is not a positive safe integer less than capacity. */
	| 'CAPACITY'
	/** Reports an agent limit that is not a positive safe integer. */
	| 'LIMIT'
	/** Reports a topic with an empty name, a name another topic carries, or a name that, trimmed and lowercased, is `rules` or reads as an exchange key such as `previous` or `previous-2`. */
	| 'TOPIC'
	/** Reports a lookup tool named `recall` or a name another lookup tool carries. */
	| 'LOOKUP'
	/** Reports a supplied gauge outside its bounds, a calibration call that reports no prompt usage or a prompt usage of 0 or less, or a calibration call, with the tool definitions, without them, or with the workspace text, that prices a prompt over `capacity`, the head included. */
	| 'GAUGE'
	/** Reports a snapshot that is malformed or that marks an id its conversation does not hold. */
	| 'SNAPSHOT'
	/** Reports filing wording that `isLedgerQuestion` refuses. */
	| 'QUESTION'
	/** Reports a write without the `consequential` annotation, writes without `agent.authority`, or a write named `recall` or with a name a lookup or another write carries. */
	| 'WRITE'
	/** Reports a request no pass can carry, because the context the thread shows and the request price over `capacity - predict` with every cut made, or a host act after the answer pass's note grew its request past that limit. */
	| 'OVERFLOW'
	/** Reports a call to a ledger after its `destroy` method ran, or after its host destroyed the emitter of its agent or of its conversation. */
	| 'DESTROYED'

/**
 * Defines what one pass of a ledger request keeps: the selection its run adopted last, the
 * conversation boundary its calls count additions from, its summed usage, its gauge calls, and the
 * abort that ends its run.
 *
 * @remarks
 * A usage or thinking record joins the last call observed before it, and one recorded before the
 * first call joins none.
 */
export interface LedgerPassInterface {
	/** Holds the selection the pass's run adopted last, or undefined before one. */
	readonly selection: Selection | undefined
	/** Holds the conversation length at the pass's start or at its last adopted selection. */
	readonly boundary: number
	/** Holds the summed usage of the pass's selections and calls, or undefined while none reported usage. */
	readonly usage: TokenUsage | undefined
	/** Holds the signal `abort` aborts. */
	readonly signal: AbortSignal
	/** Reports whether `abort` ended the pass. */
	readonly aborted: boolean
	/** Holds the latest call the pass observed, or undefined before one. */
	readonly call: GaugeCall | undefined
	/** Holds the conversation length when the call in flight started, or undefined before a call. */
	readonly position: number | undefined
	/** Holds each observed call with the last usage and thinking recorded after it, before the next call. */
	readonly calls: readonly GaugeCall[]
	/**
	 * Records the selection the pass's run adopted and adds the usage it spent.
	 *
	 * @param selection - The selection the run built its prompt from
	 * @param boundary - The conversation length when the run adopted it
	 */
	adopt(selection: Selection, boundary: number): void
	/**
	 * Starts a call, appending its record to the log.
	 *
	 * @param call - The call's estimate and advertised tool count
	 * @param position - The conversation length when the call starts
	 */
	observe(call: GaugeCall, position: number): void
	/**
	 * Adds one call's reported usage to the pass's summed usage.
	 *
	 * @param usage - The usage the provider reported
	 */
	spend(usage: TokenUsage): void
	/**
	 * Appends a reported usage to the log, which joins the call observed last as its prompt and completion.
	 *
	 * @param usage - The usage the provider reported for the call
	 */
	bill(usage: TokenUsage): void
	/**
	 * Appends the thinking share to the log, which joins the call observed last.
	 *
	 * @param thinking - The completion tokens attributed to the call's thinking
	 */
	think(thinking: number): void
	/** Aborts the pass's run through `signal`, with the reason `'stray'`; a later call changes nothing. */
	abort(): void
}

/**
 * Carries what one read of a ledger's conversation yields to a scan: the messages, the lookup
 * findings of those messages, and the ids of the ledger's request messages.
 *
 * @remarks
 * The ledger reads the conversation and the lookups once and hands the values here. The scan
 * reads no lookup itself.
 */
export interface LedgerScanInput {
	/** Holds the conversation's messages as the read returned them. */
	readonly messages: readonly Message[]
	/** Holds the lookup findings of those messages, in conversation order. */
	readonly findings: readonly LedgerLookupFinding[]
	/** Holds the ids of the ledger's request messages. */
	readonly requests: ReadonlySet<string>
}

/**
 * Defines what one read of a ledger's conversation yields: the messages, the lookup findings, the
 * tool groups, the registry with its index, and each message's position.
 *
 * @remarks
 * The scan computes every value when it is built and never changes one.
 */
export interface LedgerScanInterface {
	/** Holds the conversation's messages in order. */
	readonly messages: readonly Message[]
	/** Holds one finding per successful lookup result, in conversation order. */
	readonly findings: readonly LedgerLookupFinding[]
	/** Holds the ids and owner names the findings named. */
	readonly registry: LedgerRegistry
	/** Holds the matching index built from the scan's registry. */
	readonly index: LedgerIndex
	/** Holds the position of the first request message, or undefined when no scanned message is a request. */
	readonly first: number | undefined
	/**
	 * Reads the lookup finding of a tool message.
	 *
	 * @param id - The tool message's id
	 * @returns The finding, or undefined when the message has no successful lookup finding
	 */
	finding(id: string): LedgerLookupFinding | undefined
	/**
	 * Reads the tool group that holds a message.
	 *
	 * @param id - The message's id
	 * @returns The group, or undefined when no tool group holds the message
	 */
	group(id: string): readonly Message[] | undefined
	/**
	 * Reads a message's position among the scanned messages.
	 *
	 * @param id - The message's id
	 * @returns The position, or undefined when the scan holds no message with that id
	 */
	position(id: string): number | undefined
}

/**
 * Configures per-question threshold half-widths around `LedgerThreshold` cutoffs where a stage
 * judge answer is marked `'unconfirmed'` instead of `'accept'`.
 */
export interface LedgerBandMargin {
	/** Sets the symmetric half-width around `thresholds.category` for categories, quiet weight, and decisive weight. Default: `0`. */
	readonly category?: number
	/** Sets the symmetric half-width around `thresholds.correction` on category answers. Default: `0`. */
	readonly correction?: number
	/** Sets the symmetric half-width around `thresholds.topic` on topic noul answers. Default: `0`. */
	readonly topic?: number
	/** Sets the symmetric half-width around `thresholds.amends` on amendment pair noul answers. Default: `0`. */
	readonly amends?: number
	/** Sets the symmetric half-width around `thresholds.supersedes` on supersession pair noul answers. Default: `0`. */
	readonly supersedes?: number
}

/** Configures the pure `FunnelBandHandler` built by `createLedgerBand`. */
export interface LedgerBandOptions {
	/** Supplies the probability cutoffs fitted for the composite judge's decisions. */
	readonly thresholds: LedgerThreshold
	/** Sets either one uniform half-width applied to all cutoffs or a per-question `LedgerBandMargin` record. */
	readonly margin: number | LedgerBandMargin
	/** Overrides the exact question wording set matched before band scoring. Default: `LEDGER_QUESTIONS`. */
	readonly questions?: LedgerQuestion
}
