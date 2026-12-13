import type { ProviderInterface } from '../providers/index.js'
import type {
	AgentBuiltin,
	AgentInterface,
	AgentJobInput,
	AgentOptions,
	AgentQueueOptions,
	AgentRegistryInterface,
	AgentRegistryOptions,
	AgentResult,
	AgentRunnerOptions,
	ApproverInterface,
	ApproverOptions,
	AuthorityInterface,
	AuthorityOptions,
	AuthorityTableOptions,
	ChannelInterface,
} from './types.js'
import type { QueueInterface } from '@orkestrel/queue'
import type { FlowRunnerInterface } from '@orkestrel/workflow'
import type { ToolInterface, ToolOptions } from '@orkestrel/tool'
import { refuseOptionKeys } from '@orkestrel/contract'
import { createQueue } from '@orkestrel/queue'
import { createFlowRunner } from '@orkestrel/workflow'
import { createTool } from '@orkestrel/tool'
import { Agent } from './Agent.js'
import { AgentFanout } from './AgentFanout.js'
import { Channel } from './Channel.js'
import { Authority } from './authorities/Authority.js'
import { AuthorityTable } from './authorities/AuthorityTable.js'
import { Approver } from './Approver.js'
import { AgentRegistry } from './AgentRegistry.js'
import { BUILTIN_TOOLS, QUEUE_OPTION_KEYS, RUNNER_OPTION_KEYS } from './constants.js'
import { extractQueueOptions, handleAgentQueueJob } from './helpers.js'
import { builtinToolContracts } from './contracts.js'

/**
 * Creates an agent loop — an {@link AgentInterface} composing a
 * {@link ProviderInterface}, its {@link AgentContextInterface}, and a tool registry
 * into a bounded context → provider → tools → repeat turn, exposed as a one-shot
 * `generate` and a live `stream`.
 *
 * @remarks
 * One private loop drives the turn; `generate` awaits the settled result of the same run
 * `stream` exposes and leaves its live chunks undrained, so they can never diverge. Each turn is bounded by one cancel folded from
 * `signal` + `timeout` + `budget` + `allowance` (through `AbortSignal.any`) — any trip (or `abort()`)
 * commits a partial result (the stream's `result` resolves on a cancel, rejects only
 * on a genuine provider / tool error). The `pacer` paces between turns; tool
 * iteration is capped at `limit`. Default: `DEFAULT_AGENT_LIMIT`. Tools are advertised
 * structurally through `context.tools.definitions()`. Two observation surfaces: the
 * {@link AgentChunk} stream (pull — per-token content, usage, `ask`, and `tool` chunks) and a typed `emitter` (push —
 * lifecycle + `usage` / `tool` / `deny` for fire-and-forget observers).
 *
 * @param provider - The {@link ProviderInterface} the loop drives each turn
 * @param options - Optional `system` / `tools` / `limit` / `timeout` / `budget` /
 *   `pacer` / `signal` (see {@link AgentOptions})
 * @returns A working {@link AgentInterface}
 * @throws {ContractError} Thrown when the provider's `model` is missing, not a string, or empty (code `'placement'`)
 *
 * @example
 * ```ts
 * import type { ProviderInterface } from '@orkestrel/agent'
 * import { createAgent } from '@orkestrel/agent'
 * import { createTokenBudget } from '@orkestrel/budget'
 *
 * declare const provider: ProviderInterface // any concrete implementation supplied by the host app
 * const agent = createAgent(provider, {
 * 	system: 'You are concise.',
 * 	budget: createTokenBudget({ max: 50_000, scope: 'total' }),
 * })
 * agent.context.messages.add({ role: 'user', content: 'Say hi.' })
 *
 * const stream = agent.stream()
 * for await (const chunk of stream.events) {
 * 	if (chunk.category === 'token') process.stdout.write(chunk.content)
 * }
 * const result = await stream.result // { content, usage?, partial }
 * ```
 */
export function createAgent(provider: ProviderInterface, options?: AgentOptions): AgentInterface {
	return new Agent(provider, options)
}

/**
 * Creates an empty unbounded async channel — a {@link ChannelInterface} a producer writes
 * values into (`push`) and ends (`close` / `fail`) regardless of consumption, while a
 * consumer reads them back live through `drain`.
 *
 * @remarks
 * Write and read are decoupled, so the producer never waits for a consumer: an agent's eager
 * pump writes each chunk into one, which is why a run's `result` settles whether or not the
 * live events are drained. A value pushed at an already-parked consumer is delivered, buffered
 * values are yielded before the end is reported, and the first failure wins.
 *
 * @typeParam T - The value type the channel carries
 * @returns A fresh, empty {@link ChannelInterface}
 *
 * @example
 * ```ts
 * import { createChannel } from '@orkestrel/agent'
 *
 * const channel = createChannel<number>()
 * channel.push(1)
 * channel.close()
 * for await (const value of channel.drain()) {
 * 	value // 1
 * }
 * ```
 */
export function createChannel<T>(): ChannelInterface<T> {
	return new Channel<T>()
}

/**
 * Creates a policy gate — an {@link AuthorityInterface} the agent loop consults before
 * each tool call runs, evaluating the ordered rules first-match-wins and falling back
 * to the required `fallback` when none match.
 *
 * @remarks
 * `rules` are evaluated in order — the first whose `match` is true decides, and each rule names its
 * `verdict`. When no rule matches, the `fallback` decides: a `verdict: 'deny'` fallback makes an
 * allowlist, and a `verdict: 'allow'` fallback makes a denylist. `ask` answers each `ask` verdict;
 * with none, every ask is refused as unanswered. Wire the result into `createAgent` through
 * `AgentOptions.authority`: a denied call is fed back to the model as a denial `ToolResult` (not
 * executed), so the model can react. Synchronous — `evaluate` returns the verdict directly; only
 * `ask` is async.
 *
 * @param options - The `fallback`, and optional `rules` (ordered) and `ask` (see {@link AuthorityOptions})
 * @returns A working {@link AuthorityInterface}
 * @throws {AgentError} Thrown when the `fallback` is missing or malformed, or a rule has no valid `verdict` (code `'AUTHORITY'`)
 *
 * @example
 * ```ts
 * import { createAgent, createAuthority } from '@orkestrel/agent'
 *
 * // Deny the `delete` tool, allow everything else.
 * const authority = createAuthority({
 * 	rules: [{ match: (c) => c.call.name === 'delete', zone: 'restricted', verdict: 'deny' }],
 * 	fallback: { zone: 'default', verdict: 'allow' },
 * })
 * const agent = createAgent(provider, { tools, authority })
 * ```
 */
export function createAuthority(options: AuthorityOptions): AuthorityInterface {
	return new Authority(options)
}

/**
 * Creates a table-backed authority — an {@link AuthorityInterface} instance constructed from a
 * validated exclusive `LogicalDefinition` value and answered per call by indexed lookup without
 * calling the `@orkestrel/reason` package at dispatch time.
 *
 * @param options - The {@link AuthorityTableOptions} object holding the definition and optional ask handler
 * @returns An initialized {@link AuthorityInterface} instance backed by an {@link AuthorityTable} object
 *
 * @example
 * ```ts
 * import { compileAuthority, createAuthorityTable } from '@orkestrel/agent'
 *
 * const definition = compileAuthority(
 * 	[{ id: 'reads', name: 'read', zone: 'files', verdict: 'allow' }],
 * 	{ zone: 'default', verdict: 'deny' },
 * )
 * const authority = createAuthorityTable({ definition })
 * authority.evaluate({ call: { id: '1', name: 'read', arguments: {} }, tool: { name: 'read' } }).verdict // 'allow'
 * ```
 */
export function createAuthorityTable(options: AuthorityTableOptions): AuthorityInterface {
	return new AuthorityTable(options)
}

/**
 * Creates an approver — an {@link ApproverInterface} that holds a server's waiting asks between
 * the run that asked them and the page that answers them.
 *
 * @remarks
 * Wire its bound `ask` as the authority's handler, project the run through
 * `agentStreamToFrames(stream, approver)`, and settle each `ask` frame with `answer`. One approver
 * serves one principal: an answer settles only an ask this approver holds.
 *
 * @param options - Optional per-ask deadline configuration (see {@link ApproverOptions})
 * @returns A working {@link ApproverInterface} with no waiting ask
 *
 * @example
 * ```ts
 * const approver = createApprover()
 * const authority = createAuthority({
 * 	rules,
 * 	fallback: { zone: 'default', verdict: 'deny' },
 * 	ask: approver.ask,
 * })
 * const agent = createAgent(provider, { tools, authority })
 * const stream = agent.stream({ prompt: { content: 'Tidy the notes.' } })
 * for await (const frame of agentStreamToFrames(stream, approver)) {
 * 	if (frame.category === 'ask') approver.answer({ id: frame.id, approved: true })
 * }
 * ```
 */
export function createApprover(options?: ApproverOptions): ApproverInterface {
	return new Approver(options)
}

/**
 * Creates a registry of live providers, tools, authorities, and pacers whose `build` method returns a seeded, signal-wired {@link AgentInterface} from a serializable job.
 *
 * @remarks
 * `providers` is required; `tools` / `authorities` / `pacers` are optional pools.
 * The accessors (`provider` / `tool` / `authority` / `pacer`) throw an
 * {@link import('./errors.js').AgentError} carrying `code: 'REGISTRY'` and the message
 * `unknown <category>: <name>` on an unregistered name — a misconfigured or crash-restored
 * job fails loudly rather than running with a missing dependency. `build(input, signal)`
 * resolves the names, rebuilds the token budget from its ceiling, seeds the agent's
 * context with the job's messages, and threads `signal` so a queue / runner abort
 * propagates. This is the bridge that makes durable, serializable agent jobs runnable.
 *
 * @param options - The named pools (see {@link AgentRegistryOptions})
 * @returns A working {@link AgentRegistryInterface}
 *
 * @example
 * ```ts
 * import { createAgentRegistry, createAuthority } from '@orkestrel/agent'
 * import type { ProviderInterface } from '@orkestrel/agent'
 * import { numberShape, objectShape } from '@orkestrel/contract'
 * import { createTool } from '@orkestrel/tool'
 *
 * declare const provider: ProviderInterface // any concrete implementation supplied by the host app
 * const registry = createAgentRegistry({
 * 	providers: { main: provider },
 * 	tools: {
 * 		add: createTool({
 * 			name: 'add',
 * 			contract: objectShape({ x: numberShape(), y: numberShape() }),
 * 			execute: (a) => Number(a.x) + Number(a.y),
 * 		}),
 * 	},
 * 	authorities: { open: createAuthority({ fallback: { zone: 'default', verdict: 'allow' } }) },
 * })
 * const agent = registry.build({
 * 	provider: 'main',
 * 	messages: [{ role: 'user', content: 'Hi.' }],
 * 	tools: ['add'],
 * 	authority: 'open',
 * })
 * ```
 */
export function createAgentRegistry(options: AgentRegistryOptions): AgentRegistryInterface {
	return new AgentRegistry(options)
}

/**
 * Creates a durable, bounded-concurrency agent-job queue — a {@link QueueInterface} over
 * serializable values of {@link AgentJobInput} that composes `createQueue`: each job is rehydrated
 * through the `registry` into a live {@link AgentInterface}, run to its {@link AgentResult},
 * and subjected to the partial-as-configurable-failure policy.
 *
 * @remarks
 * - **Composes the substrate (no new engine).** The handler is the only new logic;
 *   bounded `concurrency`, `retries`, the per-attempt `timeout`, and durable persistence
 *   through `store` (+ `restore()` after a crash) are all the backing Queue's. `enqueue`
 *   returns a per-job promise.
 * - **Durable + serializable.** Because `AgentJobInput` is JSON-serializable, a `store`
 *   persists outstanding jobs; `restore()` re-enqueues them and the `registry` rehydrates the
 *   live pieces from the names. A job survives a crash only through a store whose rows outlive
 *   the process (for example `createDatabaseQueueStore`); a `createInMemoryQueueStore` row is
 *   gone when the process exits.
 * - **Partial policy.** A partial result throws an
 *   {@link import('./errors.js').AgentJobError} by default, so a job cancelled by its
 *   attempt deadline / a queue abort retries while attempts remain; `partial: true`
 *   resolves the partial as success instead.
 * - **Cancellation threads through.** The handler passes `context.signal` into
 *   `registry.build`, so a queue `abort()` or a per-attempt timeout cancels the in-flight
 *   agent (which commits a partial → throws → retries / fails per policy).
 *
 * @param options - The `registry`, the `partial` policy, and the substrate knobs
 *   (`concurrency` / `retries` / `timeout` / `store`) (see {@link AgentQueueOptions})
 * @returns A {@link QueueInterface} of {@link AgentJobInput} → {@link AgentResult}
 *
 * @example
 * ```ts
 * import type { AgentJobInput, ProviderInterface } from '@orkestrel/agent'
 * import type { QueueStoreInterface } from '@orkestrel/queue'
 * import { createAgentQueue, createAgentRegistry } from '@orkestrel/agent'
 *
 * declare const provider: ProviderInterface // any concrete implementation supplied by the host app
 * declare const store: QueueStoreInterface<AgentJobInput> // a durable store the host supplies
 * const registry = createAgentRegistry({ providers: { main: provider } })
 * const queue = createAgentQueue({ registry, concurrency: 2, retries: 1, store })
 * const result = await queue.enqueue({ provider: 'main', messages: [{ role: 'user', content: 'ok?' }] })
 * ```
 */
export function createAgentQueue(
	options: AgentQueueOptions,
): QueueInterface<AgentJobInput, AgentResult> {
	refuseOptionKeys(options, QUEUE_OPTION_KEYS, 'createAgentQueue', 'AgentQueueOptions')
	const { registry, partial = false, store } = options
	return createQueue<AgentJobInput, AgentResult>({
		...extractQueueOptions(options),
		...(store === undefined ? {} : { store }),
		handler: handleAgentQueueJob.bind(undefined, registry, partial),
	})
}

/**
 * Creates an agent-job runner — a {@link FlowRunnerInterface} over serializable
 * values of {@link AgentJobInput} that composes `createFlowRunner` (one-shot, ordered, fail-fast), each unit
 * rehydrated through the `registry` and subjected to the partial policy. The runner also carries
 * sub-agent fan-out: a parent job's handler can call `controller.spawn` with a child job.
 *
 * @remarks
 * - **Composes the substrate (no new engine).** Bounded `concurrency`, `retries`, the
 *   per-attempt `timeout`, ordered results, and fail-fast all come from the backing `FlowRunner` instance;
 *   the handler adds only rehydration + the partial policy.
 * - **Sub-agent fan-out.** Each unit's handler receives a `FlowControllerInterface` whose
 *   `spawn(childJob)` launches a child agent job through the same bounded queue (the
 *   child's result joins the run after the declared units, in spawn order). A unit spawns its
 *   declared `children` on its first attempt only, so a retried parent never runs a child
 *   twice. On a bounded
 *   runner, fan out and return — do not await a spawn inline from within the handler (a
 *   slot-holding handler awaiting its own spawn can deadlock; see `FlowControllerInterface`).
 * - **Partial policy + cancellation.** Same as `createAgentQueue`: a partial result
 *   throws by default (the run's fail-fast engages), `partial: true` resolves it; the
 *   handler threads `controller.signal` into `registry.build`, so a runner abort / a
 *   per-attempt timeout cancels the agent.
 *
 * @param options - The `registry`, the `partial` policy, and the substrate knobs
 *   (`concurrency` / `retries` / `timeout`) (see {@link AgentRunnerOptions})
 * @returns A {@link FlowRunnerInterface} of {@link AgentJobInput} → {@link AgentResult}
 *
 * @example
 * ```ts
 * import { createAgentRunner, createAgentRegistry } from '@orkestrel/agent'
 *
 * const registry = createAgentRegistry({ providers: { main: provider } })
 * const runner = createAgentRunner({ registry, concurrency: 2 })
 * // Run one job that fans out a child; results hold the parent, then the spawn.
 * const child = { provider: 'main', messages: [{ role: 'user', content: 'child' }] }
 * const parent = { provider: 'main', messages: [{ role: 'user', content: 'parent' }], children: [child] }
 * const results = await runner.execute([parent]) // declared first, then any spawns
 * ```
 */
export function createAgentRunner(
	options: AgentRunnerOptions,
): FlowRunnerInterface<AgentJobInput, AgentResult> {
	refuseOptionKeys(options, RUNNER_OPTION_KEYS, 'createAgentRunner', 'AgentRunnerOptions')
	const { registry, partial = false } = options
	const fanout = new AgentFanout(registry, { partial })
	return createFlowRunner<AgentJobInput, AgentResult>({
		...extractQueueOptions(options),
		handler: fanout.execute.bind(fanout),
	})
}

/**
 * Creates the tool a run serves for one built-in: its description and annotations from
 * `BUILTIN_TOOLS`, its argument shape from `builtinToolContracts`, and the given handler.
 *
 * @remarks
 * The tool's door refuses a missing, empty, over-long, or extra argument before the handler runs,
 * and repairs a value that converts to a string without loss, such as a number, so the handler
 * reads only arguments the shape admits. Its definition equals the one `collectBuiltinDefinitions`
 * returns for the same name.
 *
 * @param name - The built-in to create
 * @param execute - The handler the door hands admitted arguments to
 * @returns The tool
 *
 * @example
 * ```ts
 * import { createBuiltinTool } from '@orkestrel/agent'
 *
 * const memo = createBuiltinTool('memo', (args) => `read ${String(args.name)}`)
 * memo.annotations // { pure: true, untrusted: true }
 * ```
 */
export function createBuiltinTool(
	name: AgentBuiltin,
	execute: ToolOptions['execute'],
): ToolInterface {
	const declared = BUILTIN_TOOLS[name]
	return createTool({
		name,
		description: declared.description,
		...(declared.annotations === undefined ? {} : { annotations: declared.annotations }),
		contract: builtinToolContracts[name].shape,
		execute,
	})
}
