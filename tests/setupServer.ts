import type { LedgerBenchArm, LedgerBenchShape, LedgerTextSize } from './setup.js'
import type { JudgeInterface, LedgerSnapshot, Selection } from '@src/core'
import type { RouteInput } from '@orkestrel/router'
import type { ServerInterface } from '@orkestrel/server'
import type { RecorderInterface, TLACase } from '@orkestrel/test'
import type { FlowPacerInterface } from '@orkestrel/workflow'
import type { ToolResult } from '@orkestrel/tool'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLedger, isLedgerSnapshot } from '@src/core'
import { parseSync } from 'vite'
import { isRecord, isString, parseJSONAs } from '@orkestrel/contract'
import { createDispatcher } from '@orkestrel/router'
import { createServer } from '@orkestrel/server'
import { hashStudyBytes } from '@orkestrel/study/server'
import { createRecorder, requireValue, resolveRoot } from '@orkestrel/test'
import { createNodePacer } from '@orkestrel/workflow/server'
import {
	buildLedgerBenchOptions,
	createLedgerJudge,
	createRecordedPacer,
	createScriptedProvider,
	LEDGER_BENCH_MODEL,
	measureLedgerText,
	renderLedgerPositions,
	seedLedgerPrefix,
} from './setup.js'

/**
 * Creates a protocol fixture server bound to IPv4 loopback on an ephemeral port.
 *
 * @remarks
 * The caller owns start and stop. After start resolves, stop it in a finally block.
 * Each call creates its own dispatcher and listener; no process lifecycle hook is installed.
 *
 * @param routes - The real dispatcher routes served by this fixture
 * @returns An unstarted server whose caller owns cleanup
 * @example
 * ```ts
 * const server = createFixtureServer([{ method: 'POST', path: '/answer', handler: () => Response.json({ answer: 1 }) }])
 * const port = await server.start()
 * try { await fetch('http://127.0.0.1:' + port + '/answer', { method: 'POST' }) }
 * finally { await server.stop() }
 * ```
 */
export function createFixtureServer(routes: readonly RouteInput[]): ServerInterface<undefined> {
	return createServer({
		dispatcher: createDispatcher({ routes }),
		state: () => undefined,
		host: '127.0.0.1',
		port: 0,
	})
}

/**
 * Releases a parked scenario, stops a started fixture server, and times the stop.
 *
 * @remarks
 * The interval opens after `release` returns, so it measures what the server spends draining
 * the work the release unparked, never the release itself. The caller supplies the failure path:
 * stopping from a rejection handler runs the same cleanup before the error is rethrown.
 *
 * @param server - The started server to stop
 * @param release - Unparks the work the server is holding, such as a gate's `resolve`
 * @returns The milliseconds `server.stop()` took, read with `performance.now()`
 * @example
 * ```ts
 * const gate = Promise.withResolvers<void>()
 * const elapsed = await stopTimed(server, gate.resolve)
 * ```
 */
export async function stopTimed(
	server: ServerInterface<undefined>,
	release: () => void,
): Promise<number> {
	release()
	const start = performance.now()
	await server.stop()
	return performance.now() - start
}

/** Carries what a ledger bench heartbeat read: the largest gap, every gap in order, and its beats. */
export interface LedgerHeartbeat {
	readonly longest: number
	readonly gaps: readonly number[]
	readonly turns: number
}

/** Carries one real recall tool's result and its call interval. */
export interface LedgerRecall {
	readonly wall: number
	readonly cpu: number
	readonly result: ToolResult
}

/**
 * Carries a selection's first `start` to first `select` interval, or one direct recall's tool-call
 * interval during the first selection event. A paced cell also carries the selection's {@link LedgerHeartbeat}.
 */
export interface LedgerSample extends Partial<LedgerHeartbeat> {
	readonly wall: number
	readonly cpu: number
	readonly asked: number
	readonly starts: number
	readonly selects: number
	readonly faults: number
	readonly outcomes: Readonly<Record<string, number>>
	readonly digest: string
}

/** Carries the host's summed core times, its summed idle time, and this process's CPU, in milliseconds. */
export interface HostTimes {
	readonly total: number
	readonly idle: number
	readonly own: NodeJS.CpuUsage
}

/** Names what a ledger bench process does: seed, digest, time selections, or time direct recalls. */
export type LedgerCellTask = 'seed' | 'digest' | 'time' | 'recall'

/** Names the pacer a ledger bench sample passes: the host's Node backend, or a stub resolving with no macrotask. */
export type LedgerCellPace = 'node' | 'micro'

/**
 * Carries one ledger bench cell: the arm and size, the measured sample count, the task, and the
 * optional busy wait, fixed warmup count, seed file, record file, and pace. With no pace, a sample
 * passes no pacer and arms no heartbeat.
 */
export interface LedgerCell {
	readonly arm: LedgerBenchArm
	readonly size: number
	readonly count: number
	readonly task: LedgerCellTask
	readonly wait?: number
	readonly warmups?: number
	readonly seed?: string
	readonly record?: string
	readonly pace?: LedgerCellPace
	readonly shape?: LedgerBenchShape
}

/** Carries what a ledger bench run reports of its measurement: tinybench's latency mean and relative margin of error. */
export interface LedgerBenchResult {
	readonly latency: { readonly mean: number; readonly rme: number }
}

/** Carries the run options a ledger bench measurement passes to tinybench. */
export interface LedgerBenchRun {
	readonly time: number
	readonly iterations: number
	readonly warmup: boolean
	readonly throws: boolean
}

/** Registers one ledger bench measurement, as the Vitest `bench` test-context fixture does. */
export type LedgerBench = (
	name: string,
	options: Readonly<Record<never, never>>,
	fn: () => Promise<void>,
) => { run(options: LedgerBenchRun): Promise<LedgerBenchResult> }

/** Carries what one ledger bench process recorded: its cell, its worker, its samples, and its readings. */
export interface LedgerCellRecord {
	readonly text: LedgerTextSize
	readonly cell: LedgerCell
	readonly pid: number
	readonly version: string
	readonly v8: string
	readonly flags: readonly string[]
	readonly seed: string
	readonly warmups: readonly LedgerSample[]
	readonly samples: readonly LedgerSample[]
	readonly digests: readonly string[]
	readonly load: number
	readonly mean?: number
	readonly rme?: number
}

/** Names the environment variable that holds the path of a ledger bench cell file. */
export const LEDGER_CELL_VARIABLE = 'LEDGER_BENCH_CELL'

/** Holds what a ledger bench process does when no cell file is named: three timed samples, seeded in memory. */
export const LEDGER_CELL_DEFAULT = Object.freeze({ count: 3, task: 'time' } as const)

/** Holds the warmup rule of a ledger bench process: at least `wall` milliseconds of region wall and `least` samples, at most `most` samples. */
export const LEDGER_WARMUP = Object.freeze({ wall: 1000, least: 2, most: 30 })

/** Names the line prefix a ledger bench process logs before each sample's JSON. */
export const LEDGER_SAMPLE_LINE = 'ledger-sample'

/**
 * Registers a busy wait on an emitter's `start` event, spun on `performance.now()`, so the wait
 * holds the thread as a slower selection would.
 *
 * @param emitter - The emitter to register on, such as an agent's
 * @param milliseconds - The wait; undefined registers nothing
 * @example
 * ```ts
 * addBusyWait(ledger.agent.emitter, 20)
 * ```
 */
export function addBusyWait(
	emitter: { on(event: 'start', handler: () => void): void },
	milliseconds: number | undefined,
): void {
	if (milliseconds === undefined) return
	emitter.on('start', () => {
		const deadline = performance.now() + milliseconds
		while (performance.now() < deadline) {
			// Spins on the clock until the deadline passes.
		}
	})
}

/**
 * Creates the pacer a ledger bench sample passes.
 *
 * @param pace - The cell's pace; undefined passes no pacer
 * @returns The Node backend, a recording stub that resolves with no macrotask, or undefined
 */
export function createLedgerPace(pace: LedgerCellPace | undefined): FlowPacerInterface | undefined {
	if (pace === undefined) return undefined
	return pace === 'node' ? createNodePacer() : createRecordedPacer()
}

/**
 * Fires one beat of a ledger bench heartbeat: records the clock and arms the next `setImmediate`,
 * until the signal aborts. Each firing is a host turn the timed region gave up, which a recorder
 * around `yield` could not tell from a microtask.
 *
 * @param beats - The log each firing appends its clock reading to
 * @param signal - The signal that stops the chain
 */
export function fireLedgerHeartbeat(
	beats: RecorderInterface<readonly [at: number]>,
	signal: AbortSignal,
): void {
	if (signal.aborted) return
	beats.handler(performance.now())
	setImmediate(fireLedgerHeartbeat, beats, signal)
}

/**
 * Registers a heartbeat on an emitter: armed on `start`, stopped on `select`.
 *
 * @param emitter - The emitter to register on, such as an agent's
 * @param beats - The log the heartbeat appends to
 * @param heartbeat - The controller that stops the chain
 */
export function addLedgerHeartbeat(
	emitter: { on(event: 'start' | 'select', handler: () => void): void },
	beats: RecorderInterface<readonly [at: number]>,
	heartbeat: AbortController,
): void {
	emitter.on('start', () => {
		setImmediate(fireLedgerHeartbeat, beats, heartbeat.signal)
	})
	emitter.on('select', () => heartbeat.abort())
}

/**
 * Reads a heartbeat's pacing: the gaps across the region's start, each firing, and its end. With no
 * firing, the one gap and the longest are the wall.
 *
 * @param start - The clock at the `start` mark
 * @param beats - The clock at each firing, in order
 * @param end - The clock at the `select` mark
 * @returns The largest gap, every gap in order, and the firing count
 */
export function readLedgerHeartbeat(
	start: number,
	beats: readonly number[],
	end: number,
): LedgerHeartbeat {
	const points = [start, ...beats]
	const gaps = points.map((at, index) => (points[index + 1] ?? end) - at)
	return { longest: Math.max(...gaps), gaps, turns: beats.length }
}

/**
 * Takes one timed sample of a ledger bench request: a fresh ledger hydrated from `snapshot`, with
 * every topic skipping requests and a judge that rejects when a question reaches it.
 *
 * @param snapshot - The seeded snapshot to hydrate from
 * @param wait - The busy wait in milliseconds, registered after the `start` mark; undefined registers none
 * @param pace - The pacer to pass and the heartbeat to arm at the `start` mark; undefined does neither
 * @param task - The region to time: selection, or one direct recall during its first selection event
 * @param judge - The optional answering boundary a negative control uses; omitted rejects every ask
 * @returns The selected region's wall and CPU, judge calls, event tallies, attempt outcomes, the selection digest (including the recall result for recall), and optional selection heartbeat
 */
export async function takeLedgerSample(
	snapshot: LedgerSnapshot,
	wait?: number,
	pace?: LedgerCellPace,
	task: LedgerCellTask = 'time',
	judge?: JudgeInterface,
): Promise<LedgerSample> {
	const asked = createRecorder<readonly [key: string]>()
	const ledger = createLedger(
		createScriptedProvider([{ content: 'Noted.' }]),
		buildLedgerBenchOptions(
			createLedgerJudge(
				asked,
				(request) =>
					judge === undefined
						? Promise.reject(new Error('the timed ledger judge was reached'))
						: judge.ask(request, new AbortController().signal),
				LEDGER_BENCH_MODEL,
			),
			false,
			snapshot,
			createLedgerPace(pace),
		),
	)
	const marks =
		createRecorder<
			readonly [name: 'start' | 'select' | 'fault', usage: NodeJS.CpuUsage, at: number]
		>()
	const selections = createRecorder<readonly [selection: Selection]>()
	const recalls = createRecorder<readonly [sample: Promise<LedgerRecall>]>()
	ledger.agent.emitter.on('start', () =>
		marks.handler('start', process.cpuUsage(), performance.now()),
	)
	addBusyWait(ledger.agent.emitter, wait)
	ledger.agent.emitter.on('select', (selection) => {
		marks.handler('select', process.cpuUsage(), performance.now())
		selections.handler(selection)
		if (task === 'recall' && recalls.count === 0) {
			const usage = process.cpuUsage()
			const start = performance.now()
			recalls.handler(
				ledger.agent.context.tools
					.execute({ id: 'bench-recall', name: 'recall', arguments: { key: 'orders' } })
					.then((result) => {
						const wall = performance.now() - start
						const cpu = process.cpuUsage(usage)
						return { wall, cpu: (cpu.user + cpu.system) / 1000, result }
					}),
			)
		}
	})
	ledger.agent.emitter.on('fault', () =>
		marks.handler('fault', process.cpuUsage(), performance.now()),
	)
	const beats = createRecorder<readonly [at: number]>()
	const heartbeat = new AbortController()
	if (pace !== undefined) addLedgerHeartbeat(ledger.agent.emitter, beats, heartbeat)
	const result = await ledger
		.respond('What is the status of OR-1000?')
		.finally(() => heartbeat.abort())
	const [, startUsage, startAt] = requireValue(marks.calls.find(([name]) => name === 'start'))
	const [, selectUsage, selectAt] = requireValue(marks.calls.find(([name]) => name === 'select'))
	const [selection] = requireValue(selections.calls.at(0))
	const recall = task === 'recall' ? await requireValue(recalls.calls.at(0))[0] : undefined
	const recalled = recall?.result
	if (recalled !== undefined && !recalled.success)
		throw new Error(`the ledger bench recall failed: ${JSON.stringify(recalled)}`)
	if (
		recalled !== undefined &&
		(!isString(recalled.value) || new Set(recalled.value.match(/OR-\d+/g)).size < 2)
	)
		throw new Error('the ledger bench recall matched fewer than two orders')
	return {
		wall: recall?.wall ?? selectAt - startAt,
		cpu:
			recall?.cpu ??
			(selectUsage.user - startUsage.user + (selectUsage.system - startUsage.system)) / 1000,
		asked: asked.count,
		starts: marks.calls.filter(([name]) => name === 'start').length,
		selects: marks.calls.filter(([name]) => name === 'select').length,
		faults: marks.calls.filter(([name]) => name === 'fault').length,
		outcomes: Object.fromEntries(
			[...Map.groupBy(result.attempts, (attempt) => attempt.outcome)].map(
				([outcome, group]) => [outcome, group.length] as const,
			),
		),
		digest: hashStudyBytes(
			renderLedgerPositions(
				recalled === undefined ? selection.messages : { messages: selection.messages, recalled },
				ledger.conversation.messages(),
			),
		),
		...(pace === undefined
			? {}
			: readLedgerHeartbeat(
					startAt,
					beats.calls.map(([at]) => at),
					selectAt,
				)),
	}
}

/**
 * Reads the host's summed core times, its summed idle time, and this process's CPU.
 *
 * @returns The host reading
 */
export function readHostTimes(): HostTimes {
	const times = cpus().map((core) => core.times)
	return {
		total: times.reduce((sum, one) => sum + one.user + one.nice + one.sys + one.idle + one.irq, 0),
		idle: times.reduce((sum, one) => sum + one.idle, 0),
		own: process.cpuUsage(),
	}
}

/**
 * Measures the host's other load while a run is in flight: the busy share of the host's capacity
 * less this process's own CPU.
 *
 * @param run - The run to wait for
 * @returns The run's value and the other load, from 0 to 1
 */
export async function measureOtherLoad<T>(
	run: () => Promise<T>,
): Promise<{ readonly value: T; readonly load: number }> {
	const before = readHostTimes()
	const value = await run()
	const after = readHostTimes()
	const total = after.total - before.total
	const own = (after.own.user - before.own.user + (after.own.system - before.own.system)) / 1000
	return {
		value,
		load: total <= 0 ? 0 : Math.max(0, total - (after.idle - before.idle) - own) / total,
	}
}

/**
 * Checks whether a value is a ledger bench cell.
 *
 * @param value - The value to check
 * @returns True if the value carries a known arm and task, a positive size and count, and well-typed optional members; false otherwise.
 */
export function isLedgerCell(value: unknown): value is LedgerCell {
	return (
		isRecord(value) &&
		(value.arm === 'correction' || value.arm === 'control') &&
		(value.task === 'seed' ||
			value.task === 'digest' ||
			value.task === 'time' ||
			value.task === 'recall') &&
		(value.shape === undefined ||
			value.shape === 'uniform' ||
			value.shape === 'real' ||
			value.shape === 'paste') &&
		Number.isSafeInteger(value.size) &&
		Number(value.size) > 0 &&
		Number.isSafeInteger(value.count) &&
		Number(value.count) > 0 &&
		(value.wait === undefined || (Number.isFinite(value.wait) && Number(value.wait) >= 0)) &&
		(value.warmups === undefined ||
			(Number.isSafeInteger(value.warmups) && Number(value.warmups) >= 0)) &&
		(value.seed === undefined || isString(value.seed)) &&
		(value.record === undefined || isString(value.record)) &&
		(value.pace === undefined || value.pace === 'node' || value.pace === 'micro')
	)
}

/**
 * Reads the ledger bench cell the environment names for one arm and size.
 *
 * @param arm - The arm the calling bench case measures
 * @param size - The conversation length the calling bench case measures
 * @param env - The environment to read {@link LEDGER_CELL_VARIABLE} from. Default: `process.env`
 * @param shape - The calling case's text shape, when specified
 * @param task - The calling case's task, when specified
 * @returns The cell the named file holds, or the arm and size with {@link LEDGER_CELL_DEFAULT} when the variable is unset
 * @throws {Error} Thrown when the named file holds no ledger bench cell, or a cell for another arm or size
 */
export function readLedgerCell(
	arm: LedgerBenchArm,
	size: number,
	env: Readonly<Record<string, string | undefined>> = process.env,
	shape?: LedgerBenchShape,
	task?: LedgerCellTask,
): LedgerCell {
	const path = env[LEDGER_CELL_VARIABLE]
	if (path === undefined)
		return {
			arm,
			size,
			...LEDGER_CELL_DEFAULT,
			...(shape === undefined ? {} : { shape }),
			...(task === undefined ? {} : { task }),
		}
	const cell = parseJSONAs(readFileSync(path, 'utf8'), isLedgerCell)
	if (cell === undefined) throw new Error(`${path} holds no ledger bench cell`)
	if (cell.arm !== arm || cell.size !== size)
		throw new Error(`${path} names the ${cell.arm} arm at ${cell.size}, not ${arm} at ${size}`)
	if (shape !== undefined && (cell.shape ?? 'uniform') !== shape)
		throw new Error(`${path} names another text shape`)
	if (task !== undefined && cell.task !== task) throw new Error(`${path} names another task`)
	return cell
}

/**
 * Checks that a ledger bench sample kept the bench's invariants: the judge never asked, one
 * `start`, one `select`, no `fault`, and every attempt filed from cache.
 *
 * @param sample - The sample to check
 * @returns The same sample
 * @throws {Error} Thrown when the sample breaks an invariant
 */
export function checkLedgerSample(sample: LedgerSample): LedgerSample {
	const outcomes = Object.keys(sample.outcomes)
	if (
		sample.asked !== 0 ||
		sample.starts !== 1 ||
		sample.selects !== 1 ||
		sample.faults !== 0 ||
		outcomes.length !== 1 ||
		outcomes[0] !== 'cached'
	)
		throw new Error(`the ledger bench sample broke an invariant: ${JSON.stringify(sample)}`)
	return sample
}

/**
 * Takes the warmup samples of a ledger bench process through the timed sample: `count` samples
 * when given, or else samples until {@link LEDGER_WARMUP} is met.
 *
 * @param snapshot - The seeded snapshot each sample hydrates from
 * @param wait - The busy wait each sample registers; undefined registers none
 * @param count - The fixed warmup count; undefined applies {@link LEDGER_WARMUP}
 * @param pace - The pace each sample takes; undefined takes none
 * @param taken - The warmup samples taken so far
 * @param task - The region every warmup times
 * @returns Every warmup sample in the order taken
 */
export async function warmLedgerSamples(
	snapshot: LedgerSnapshot,
	wait: number | undefined,
	count: number | undefined,
	pace?: LedgerCellPace,
	taken: readonly LedgerSample[] = [],
	task: LedgerCellTask = 'time',
): Promise<readonly LedgerSample[]> {
	const wall = taken.reduce((sum, sample) => sum + sample.wall, 0)
	const warm =
		count === undefined
			? taken.length >= LEDGER_WARMUP.most ||
				(taken.length >= LEDGER_WARMUP.least && wall >= LEDGER_WARMUP.wall)
			: taken.length >= count
	if (warm) return taken
	const sample = logLedgerSample(
		'warmup',
		checkLedgerSample(await takeLedgerSample(snapshot, wait, pace, task)),
	)
	return warmLedgerSamples(snapshot, wait, count, pace, [...taken, sample], task)
}

/**
 * Logs one ledger bench sample as a {@link LEDGER_SAMPLE_LINE} line of JSON, which the slot
 * runner compares with the cell record.
 *
 * @param phase - Whether the sample warmed the process or was measured
 * @param sample - The sample to log
 * @returns The same sample
 */
export function logLedgerSample(phase: 'warmup' | 'measured', sample: LedgerSample): LedgerSample {
	console.log(`${LEDGER_SAMPLE_LINE} ${JSON.stringify({ phase, ...sample })}`)
	return sample
}

/**
 * Runs the ledger bench cell the environment names for one arm and size: seeds its prefix, logs one
 * digest, or warms and times its samples through `bench`, then writes its record.
 *
 * @remarks
 * A seed task loads or writes the seed file and takes no sample. A digest task takes one sample
 * and no warmup. A time task takes the warmups, then `count` measured samples through one
 * `bench(name, {}, fn).run({ time: 0, iterations: count, warmup: false, throws: true })` call,
 * whose own timing serves only the reported `mean` and `rme`. Every sample is checked and logged,
 * and the record lists the distinct selection digests of the warmups and the measured samples. A
 * recall task follows the same warmup and sample rules, timing one direct tool call during the
 * first cached selection event while its request is active. A cell's pace applies to every selection.
 *
 * @param bench - The `bench` test-context fixture
 * @param arm - The arm the calling bench case measures
 * @param size - The conversation length the calling bench case measures
 * @param env - The environment to read the cell from. Default: `process.env`
 * @param shape - The calling case's text shape, when specified
 * @param task - The calling case's task, when specified
 * @returns The cell record, also written to the cell's record file when it names one
 * @throws {Error} Thrown when the cell cannot be read or a sample breaks an invariant
 */
export async function runLedgerCell(
	bench: LedgerBench,
	arm: LedgerBenchArm,
	size: number,
	env: Readonly<Record<string, string | undefined>> = process.env,
	shape?: LedgerBenchShape,
	task?: LedgerCellTask,
): Promise<LedgerCellRecord> {
	const cell = readLedgerCell(arm, size, env, shape, task)
	const snapshot = await loadLedgerSeed(cell.seed, arm, size, cell.shape)
	const seed = hashStudyBytes(JSON.stringify(snapshot))
	const warmups =
		cell.task === 'time' || cell.task === 'recall'
			? await warmLedgerSamples(snapshot, cell.wait, cell.warmups, cell.pace, [], cell.task)
			: []
	const samples = createRecorder<readonly [sample: LedgerSample]>()
	const measured = await measureOtherLoad(async () => {
		if (cell.task === 'time' || cell.task === 'recall')
			return bench(`${arm} ${size}`, {}, async () =>
				samples.handler(
					logLedgerSample(
						'measured',
						checkLedgerSample(await takeLedgerSample(snapshot, cell.wait, cell.pace, cell.task)),
					),
				),
			).run({ time: 0, iterations: cell.count, warmup: false, throws: true })
		if (cell.task === 'digest')
			samples.handler(
				logLedgerSample(
					'measured',
					checkLedgerSample(await takeLedgerSample(snapshot, undefined, cell.pace)),
				),
			)
		return undefined
	})
	const taken = samples.calls.map(([sample]) => sample)
	const record: LedgerCellRecord = {
		text: measureLedgerText(snapshot.conversation.messages),
		cell,
		pid: process.pid,
		version: process.version,
		v8: process.versions.v8,
		flags: process.execArgv,
		seed,
		warmups,
		samples: taken,
		digests: [...new Set([...warmups, ...taken].map((sample) => sample.digest))],
		load: measured.load,
		...(measured.value === undefined
			? {}
			: { mean: measured.value.latency.mean, rme: measured.value.latency.rme }),
	}
	if (record.digests.length > 1) throw new Error('the ledger bench selection digest changed')
	if (cell.record !== undefined) writeLedgerRecord(cell.record, record)
	return record
}

/**
 * Loads a ledger bench seed: reads the snapshot a seed file holds, or seeds the prefix and writes
 * it there when the file is absent.
 *
 * @param path - The seed file; undefined seeds in memory and writes nothing
 * @param arm - The history the prefix serves
 * @param size - The conversation length the seeded snapshot holds
 * @param shape - The deterministic text distribution to seed
 * @returns The seeded snapshot
 * @throws {Error} Thrown when the file holds no ledger snapshot
 */
export async function loadLedgerSeed(
	path: string | undefined,
	arm: LedgerBenchArm,
	size: number,
	shape: LedgerBenchShape = 'uniform',
): Promise<LedgerSnapshot> {
	if (path !== undefined && existsSync(path)) {
		const snapshot = parseJSONAs(readFileSync(path, 'utf8'), isLedgerSnapshot)
		if (snapshot === undefined) throw new Error(`${path} holds no ledger snapshot`)
		return snapshot
	}
	const seed = await seedLedgerPrefix(size, arm, shape)
	if (path !== undefined) {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, JSON.stringify(seed.snapshot))
	}
	return seed.snapshot
}

/**
 * Writes a ledger bench cell record as JSON, creating its directory.
 *
 * @param path - The record file
 * @param record - The record: the samples, digests, tallies, other load, and the worker's process id
 */
export function writeLedgerRecord(path: string, record: unknown): void {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, `${JSON.stringify(record, null, '\t')}\n`)
}

/** Resolves the tracked directory holding Markdown decision and transition matrices. */
export function resolveAgentMatrixDirectory(): string {
	return join(fileURLToPath(resolveRoot(import.meta)), 'tests', 'fixtures', 'matrices')
}

/**
 * Lists higher-layer and domain `@orkestrel/*` packages that `@orkestrel/agent` must never declare
 * in its runtime `dependencies` (keeping the dependency graph acyclic and domain-free).
 */
export const AGENT_FORBIDDEN_DEPENDENCIES = Object.freeze([
	'@orkestrel/infer',
	'@orkestrel/ollama',
	'@orkestrel/intake',
	'@orkestrel/interpret',
	'@orkestrel/qualifier',
	'@orkestrel/rater',
	'@orkestrel/program',
	'@orkestrel/brief',
] as const)

/**
 * Reads the runtime `dependencies` package names declared in a manifest (`package.json`).
 *
 * @param manifestPath - Path to the manifest JSON; defaults to the repository root `package.json`
 * @returns Sorted runtime dependency package names
 */
export function readAgentRuntimeDependencies(manifestPath?: string): readonly string[] {
	const target = manifestPath ?? join(fileURLToPath(resolveRoot(import.meta)), 'package.json')
	const parsed = parseJSONAs(readFileSync(target, 'utf8'), isRecord)
	if (parsed === undefined) throw new Error(`${target} is not a JSON object`)
	const deps = parsed.dependencies
	if (deps === undefined) return []
	if (!isRecord(deps)) throw new Error(`${target} dependencies is not an object`)
	return Object.keys(deps).sort()
}

/**
 * Collects any runtime dependency names that belong to the forbidden higher-layer or domain set.
 *
 * @param dependencies - Runtime dependency names read from a manifest
 * @param forbidden - Forbidden package names; defaults to {@link AGENT_FORBIDDEN_DEPENDENCIES}
 * @returns Every forbidden package present in `dependencies`, in input order
 */
export function collectForbiddenDependencies(
	dependencies: readonly string[],
	forbidden: readonly string[] = AGENT_FORBIDDEN_DEPENDENCIES,
): readonly string[] {
	return dependencies.filter((name) => forbidden.includes(name))
}

/** Lists the only `src/` files permitted to import `@orkestrel/reason`, frozen. */
export const AGENT_REASON_ALLOWED_FILES = Object.freeze([
	'src/core/agents/authorities/AuthorityTable.ts',
	'src/core/agents/helpers.ts',
	'src/core/agents/compilers.ts',
	'src/core/agents/types.ts',
	'src/core/funnels/FunnelTable.ts',
	'src/core/funnels/helpers.ts',
	'src/core/funnels/compilers.ts',
	'src/core/funnels/types.ts',
] as const)

/** Lists the allowed files restricted strictly to type-only `@orkestrel/reason` imports, frozen. */
export const AGENT_REASON_TYPE_ONLY_FILES = Object.freeze([
	'src/core/agents/compilers.ts',
	'src/core/agents/types.ts',
	'src/core/funnels/compilers.ts',
	'src/core/funnels/types.ts',
] as const)

/** Lists the sole `@orkestrel/reason` runtime values permitted in `src/`, frozen. */
export const AGENT_REASON_ALLOWED_VALUES = Object.freeze([
	'createReason',
	'createLogicalReasoner',
	'extractConclusions',
	'isLogicalDefinition',
] as const)

/** Lists the sole `@orkestrel/reason` types permitted in `src/`, frozen. */
export const AGENT_REASON_ALLOWED_TYPES = Object.freeze([
	'LogicalDefinition',
	'Rule',
	'Expression',
] as const)

/** Reads every `.ts`, `.mts`, `.cts`, and `.tsx` file beneath `src/` with forward-slash paths relative to the package root. */
export function readAgentSourceFiles(
	rootDir?: string,
): ReadonlyArray<Readonly<{ path: string; content: string }>> {
	const root = rootDir ?? fileURLToPath(resolveRoot(import.meta))
	const files: Array<Readonly<{ path: string; content: string }>> = []
	const pending = [join(root, 'src')]
	while (pending.length > 0) {
		const directory = pending.pop()
		if (directory === undefined || !existsSync(directory)) continue
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const fullPath = join(directory, entry.name)
			if (entry.isDirectory()) pending.push(fullPath)
			else if (entry.isFile() && /\.(?:c|m)?tsx?$/u.test(entry.name)) {
				files.push({
					path: relative(root, fullPath).replace(/\\/gu, '/'),
					content: readFileSync(fullPath, 'utf8'),
				})
			}
		}
	}
	return files.toSorted((left, right) => left.path.localeCompare(right.path))
}

/** Reads a static string specifier from an AST `Literal` or zero-expression `TemplateLiteral`. */
export function readReasonSpecifier(node: unknown): string | undefined {
	if (!isRecord(node)) return undefined
	const nodeType = Reflect.get(node, 'type')
	if (nodeType === 'Literal') {
		const value = Reflect.get(node, 'value')
		return isString(value) ? value : undefined
	}
	if (nodeType !== 'TemplateLiteral') return undefined
	const expressions = Reflect.get(node, 'expressions')
	const quasis = Reflect.get(node, 'quasis')
	if (!Array.isArray(expressions) || expressions.length !== 0) return undefined
	if (!Array.isArray(quasis) || quasis.length !== 1) return undefined
	const element = quasis[0]
	const elementValue = isRecord(element) ? Reflect.get(element, 'value') : undefined
	const cooked = isRecord(elementValue) ? Reflect.get(elementValue, 'cooked') : undefined
	return isString(cooked) ? cooked : undefined
}

/**
 * Scans `src/` modules for violations of the restrained `@orkestrel/reason` import boundary
 * (permitted files, type-only files, allowed value and type names, subpath blocks, and inline,
 * dynamic, CommonJS, and module-augmentation forms).
 *
 * @param files - Optional source entries; defaults to {@link readAgentSourceFiles}
 * @returns Finding lines naming every violating file and import; empty when clean
 */
export function scanAgentReasonImports(
	files?: ReadonlyArray<Readonly<{ path: string; content: string }>>,
): readonly string[] {
	const entries = files ?? readAgentSourceFiles()
	const allowedFiles = new Set<string>(AGENT_REASON_ALLOWED_FILES)
	const typeOnlyFiles = new Set<string>(AGENT_REASON_TYPE_ONLY_FILES)
	const allowedValues = new Set<string>(AGENT_REASON_ALLOWED_VALUES)
	const allowedTypes = new Set<string>(AGENT_REASON_ALLOWED_TYPES)
	const findings: string[] = []
	for (const entry of entries) {
		const normalizedPath = entry.path.replace(/\\/gu, '/')
		const parsed = parseSync(normalizedPath, entry.content)
		if (parsed.errors.length > 0) {
			findings.push(`${normalizedPath}: failed to parse AST (${parsed.errors.length} error(s))`)
			continue
		}
		const stack: unknown[] = [parsed.program]
		while (stack.length > 0) {
			const node = stack.pop()
			if (Array.isArray(node)) {
				for (const child of node) stack.push(child)
				continue
			}
			if (!isRecord(node)) continue
			const type = Reflect.get(node, 'type')
			if (
				type === 'ImportDeclaration' ||
				type === 'ExportAllDeclaration' ||
				type === 'ExportNamedDeclaration' ||
				type === 'ImportExpression' ||
				type === 'TSImportType'
			) {
				const specifier = readReasonSpecifier(Reflect.get(node, 'source'))
				if (
					specifier === '@orkestrel/reason' ||
					(specifier !== undefined && specifier.startsWith('@orkestrel/reason/'))
				) {
					if (specifier !== '@orkestrel/reason') {
						findings.push(`${normalizedPath}: subpath reference "${specifier}" is forbidden`)
					} else if (!allowedFiles.has(normalizedPath)) {
						findings.push(`${normalizedPath}: forbidden @orkestrel/reason reference`)
					} else if (type === 'ImportExpression') {
						findings.push(`${normalizedPath}: forbidden dynamic import('@orkestrel/reason')`)
					} else if (type === 'TSImportType') {
						findings.push(`${normalizedPath}: forbidden inline import('@orkestrel/reason') type`)
					} else if (type !== 'ImportDeclaration') {
						findings.push(`${normalizedPath}: forbidden re-export from '@orkestrel/reason'`)
					} else {
						const declarationKind = Reflect.get(node, 'importKind') === 'type' ? 'type' : 'value'
						const specifiers = Reflect.get(node, 'specifiers')
						if (!Array.isArray(specifiers) || specifiers.length === 0) {
							findings.push(
								`${normalizedPath}: side-effect import of '@orkestrel/reason' is forbidden`,
							)
						} else {
							for (const specifierItem of specifiers) {
								if (
									!isRecord(specifierItem) ||
									Reflect.get(specifierItem, 'type') !== 'ImportSpecifier'
								) {
									findings.push(
										`${normalizedPath}: default or namespace import from '@orkestrel/reason' is forbidden`,
									)
									continue
								}
								const imported = Reflect.get(specifierItem, 'imported')
								const importedName = isRecord(imported) ? Reflect.get(imported, 'name') : undefined
								const local = Reflect.get(specifierItem, 'local')
								const localName = isRecord(local) ? Reflect.get(local, 'name') : undefined
								if (!isString(importedName) || !isString(localName)) {
									findings.push(
										`${normalizedPath}: unreadable specifier importing from '@orkestrel/reason'`,
									)
									continue
								}
								if (localName !== importedName) {
									findings.push(
										`${normalizedPath}: aliased import "${importedName} as ${localName}" from '@orkestrel/reason' is forbidden`,
									)
									continue
								}
								const kind =
									declarationKind === 'type' || Reflect.get(specifierItem, 'importKind') === 'type'
										? 'type'
										: 'value'
								if (kind === 'value') {
									if (typeOnlyFiles.has(normalizedPath)) {
										findings.push(
											`${normalizedPath}: value import "${importedName}" from '@orkestrel/reason' is forbidden (type-only file)`,
										)
									} else if (!allowedValues.has(importedName)) {
										findings.push(
											`${normalizedPath}: unlisted value import "${importedName}" from '@orkestrel/reason'`,
										)
									}
								} else if (!allowedTypes.has(importedName)) {
									findings.push(
										`${normalizedPath}: unlisted type import "${importedName}" from '@orkestrel/reason'`,
									)
								}
							}
						}
					}
				}
			} else if (type === 'TSExternalModuleReference') {
				const specifier = readReasonSpecifier(Reflect.get(node, 'expression'))
				if (
					specifier === '@orkestrel/reason' ||
					(specifier !== undefined && specifier.startsWith('@orkestrel/reason/'))
				) {
					findings.push(`${normalizedPath}: forbidden require('${specifier}') module reference`)
				}
			} else if (type === 'TSModuleDeclaration') {
				const specifier = readReasonSpecifier(Reflect.get(node, 'id'))
				if (
					specifier === '@orkestrel/reason' ||
					(specifier !== undefined && specifier.startsWith('@orkestrel/reason/'))
				) {
					findings.push(`${normalizedPath}: forbidden module augmentation for "${specifier}"`)
				}
			} else if (type === 'CallExpression') {
				const callee = Reflect.get(node, 'callee')
				const isRequireIdentifier =
					isRecord(callee) &&
					Reflect.get(callee, 'type') === 'Identifier' &&
					Reflect.get(callee, 'name') === 'require'
				const calleeProperty = isRecord(callee) ? Reflect.get(callee, 'property') : undefined
				const isRequireMember =
					isRecord(callee) &&
					Reflect.get(callee, 'type') === 'MemberExpression' &&
					isRecord(calleeProperty) &&
					Reflect.get(calleeProperty, 'type') === 'Identifier' &&
					Reflect.get(calleeProperty, 'name') === 'require'
				if (isRequireIdentifier || isRequireMember) {
					const args = Reflect.get(node, 'arguments')
					const first = Array.isArray(args) ? args[0] : undefined
					const specifier = readReasonSpecifier(first)
					if (
						specifier === '@orkestrel/reason' ||
						(specifier !== undefined && specifier.startsWith('@orkestrel/reason/'))
					) {
						findings.push(`${normalizedPath}: forbidden require('${specifier}') call`)
					}
				}
			}
			for (const child of Object.values(node)) stack.push(child)
		}
	}
	return findings
}

/** Holds the absolute path to this checkout root. */
export const PACKAGE_ROOT = fileURLToPath(resolveRoot(import.meta))

/** Holds the absolute path to the tracked TLA-ts concurrency specifications. */
export const TLA_DIRECTORY = join(PACKAGE_ROOT, 'tests', 'fixtures', 'tla')

/** Holds the tracked TLA-ts specifications, tight state budgets, and planted pure-deletion controls. */
export const TLA_CASES: readonly TLACase[] = Object.freeze([
	Object.freeze({
		name: 'agentDelegateFailure',
		subjects: Object.freeze(['src/core/agents/Agent.ts']),
		deadlock: false,
		states: 16,
		invariants: Object.freeze(['failedParentAbortsDelegate']),
		controls: Object.freeze([
			Object.freeze({
				target: 'failedParentAbortsDelegate',
				from: "\tstate.parentAborted = true\n\tstate.slotHeld = false\n\tstate.parentPhase = 'failed'",
				to: "\tstate.slotHeld = false\n\tstate.parentPhase = 'failed'",
			}),
		]),
	}),
	Object.freeze({
		name: 'agentRunLease',
		subjects: Object.freeze(['src/core/agents/Agent.ts', 'src/core/agents/Channel.ts']),
		contract: 'src/core/agents/Channel.ts:22-23',
		deadlock: false,
		states: 1600,
		invariants: Object.freeze([
			'conversationAndBudgetExclusive',
			'activeCountMatchesLiveSlots',
			'timeoutClearedWhenSettled',
			'channelConservationAndNoLostWakeup',
			'earlyBreakAbortsExecution',
		]),
		controls: Object.freeze([
			Object.freeze({
				target: 'conversationAndBudgetExclusive',
				from: "export function startSecond(conversation: 'first' | 'second', budget: 'first' | 'second'): void {\n\tif (state.secondPhase !== 'idle') return\n\tif (\n\t\tconflictsWith(\n\t\t\tstate.firstPhase,\n\t\t\tstate.firstConversation,\n\t\t\tstate.firstBudget,\n\t\t\tconversation,\n\t\t\tbudget,\n\t\t)\n\t) {\n\t\treturn\n\t}",
				to: "export function startSecond(conversation: 'first' | 'second', budget: 'first' | 'second'): void {\n\tif (state.secondPhase !== 'idle') return",
			}),
			Object.freeze({
				target: 'activeCountMatchesLiveSlots',
				from: '\tstate.firstTimeoutArmed = false\n\tstate.activeCount -= 1',
				to: '\tstate.firstTimeoutArmed = false',
			}),
			Object.freeze({
				target: 'timeoutClearedWhenSettled',
				from: '\tstate.secondTimeoutArmed = false\n\tstate.activeCount -= 1',
				to: '\tstate.activeCount -= 1',
			}),
			Object.freeze({
				target: 'channelConservationAndNoLostWakeup',
				from: '\tstate.channelBuffered += 1\n\tstate.channelParked = false',
				to: '\tstate.channelBuffered += 1',
			}),
			Object.freeze({
				target: 'earlyBreakAbortsExecution',
				from: "\tstate.channelConsumer = 'broken'\n\tstate.firstAborted = true",
				to: "\tstate.channelConsumer = 'broken'",
			}),
		]),
	}),
	Object.freeze({
		name: 'approverGate',
		subjects: Object.freeze(['src/core/agents/Approver.ts', 'src/core/agents/Agent.ts']),
		deadlock: false,
		states: 64,
		invariants: Object.freeze([
			'noLeakedListenerOrTimerWhenSettled',
			'noWaitingWhenSignalAborted',
			'noAnswerWhileGating',
			'deferredFrameResolvesOnExit',
			'missedNeverWaits',
		]),
		controls: Object.freeze([
			Object.freeze({
				target: 'noLeakedListenerOrTimerWhenSettled',
				from: "\tstate.timeoutArmed = false\n\tstate.terminalReason = 'expired'",
				to: "\tstate.terminalReason = 'expired'",
			}),
			Object.freeze({
				target: 'noWaitingWhenSignalAborted',
				from: "\tif (state.signalAborted) {\n\t\tstate.phase = 'settled'\n\t\tstate.terminalReason = 'aborted'\n\t\tif (state.deferredFrameState === 'pending') state.deferredFrameState = 'resolvedUndefined'\n\t\treturn\n\t}\n",
				to: '',
			}),
			Object.freeze({
				target: 'noAnswerWhileGating',
				from: "\tif (state.phase === 'gating') return\n",
				to: '',
			}),
			Object.freeze({
				target: 'deferredFrameResolvesOnExit',
				from: "\t\tstate.terminalReason = 'allow'\n\t\tstate.deferredFrameState = 'resolvedUndefined'",
				to: "\t\tstate.terminalReason = 'allow'",
			}),
			Object.freeze({
				target: 'missedNeverWaits',
				from: "\tif (state.missed) {\n\t\tstate.phase = 'settled'\n\t\tstate.terminalReason = 'missed'\n\t\treturn\n\t}\n\tif (state.signalAborted) {\n\t\tstate.phase = 'settled'\n\t\tstate.terminalReason = 'aborted'\n\t\treturn\n\t}\n\tstate.hasTimeout = hasTimeout\n\tif (abortInPrepare)",
				to: "\tif (state.signalAborted) {\n\t\tstate.phase = 'settled'\n\t\tstate.terminalReason = 'aborted'\n\t\treturn\n\t}\n\tstate.hasTimeout = hasTimeout\n\tif (abortInPrepare)",
			}),
		]),
	}),
	Object.freeze({
		name: 'conversationStoreSync',
		subjects: Object.freeze(['src/core/conversations/ConversationManager.ts']),
		deadlock: false,
		states: 210,
		invariants: Object.freeze(['latestSaveNeverReverted', 'staleOpenNeverHydrates']),
		controls: Object.freeze([
			Object.freeze({
				target: 'latestSaveNeverReverted',
				from: "\tif (state.saveFirstPhase === 'writing') return\n",
				to: '',
			}),
			Object.freeze({
				target: 'staleOpenNeverHydrates',
				from: "\tif (state.clearEpoch !== state.openClearEpoch || state.dropEpoch !== state.openDropEpoch) {\n\t\tstate.openPhase = 'discarded'\n\t\treturn\n\t}\n",
				to: '',
			}),
		]),
	}),
	Object.freeze({
		name: 'funnelLiveTeardown',
		subjects: Object.freeze(['src/core/funnels/Funnel.ts']),
		deadlock: false,
		states: 14,
		invariants: Object.freeze([
			'startThrowCapturesStageFailure',
			'consumerReturnNeverEmitsStageFault',
		]),
		controls: Object.freeze([
			Object.freeze({
				target: 'startThrowCapturesStageFailure',
				from: "\tstate.errorOrigin = 'start'\n\tstate.stageFailureCaught = true\n",
				to: "\tstate.errorOrigin = 'start'\n",
			}),
			Object.freeze({
				target: 'consumerReturnNeverEmitsStageFault',
				from: '\tif (!state.stageFailureCaught) return\n',
				to: '',
			}),
		]),
	}),
	Object.freeze({
		name: 'judgmentRetention',
		subjects: Object.freeze([
			'src/core/conversations/JudgmentManager.ts',
			'src/core/conversations/Conversation.ts',
			'src/core/ledgers/Classifier.ts',
		]),
		deadlock: false,
		states: 64,
		invariants: Object.freeze(['staleAskNeverStored', 'refusalRequiresPresentSource']),
		controls: Object.freeze([
			Object.freeze({
				target: 'staleAskNeverStored',
				from: "\tif (state.clearVersion !== state.askClearVersion || state.idVersion !== state.askIdVersion) {\n\t\tstate.askPhase = 'answered'\n\t\treturn\n\t}\n",
				to: '',
			}),
			Object.freeze({
				target: 'refusalRequiresPresentSource',
				from: "\tif (state.sourceState !== 'present') {\n\t\tstate.askPhase = 'refused'\n\t\treturn\n\t}\n",
				to: '',
			}),
		]),
	}),
	Object.freeze({
		name: 'ledgerScopeLease',
		subjects: Object.freeze(['src/core/ledgers/Ledger.ts']),
		deadlock: false,
		states: 16,
		invariants: Object.freeze(['settlePreservesPrePlanNarrowing']),
		controls: Object.freeze([
			Object.freeze({
				target: 'settlePreservesPrePlanNarrowing',
				from: "\t\tif (state.savedReplacedScope !== 'none') {\n\t\t\tstate.contextScope = state.savedReplacedScope\n\t\t\tstate.requestPhase = 'settled'\n\t\t\treturn\n\t\t}\n",
				to: '',
			}),
		]),
	}),
	Object.freeze({
		name: 'providerStreamLease',
		subjects: Object.freeze([
			'src/core/providers/AgentProvider.ts',
			'src/core/providers/helpers.ts',
		]),
		contract: 'src/core/agents/Agent.ts:1497-1538',
		deadlock: false,
		states: 72,
		invariants: Object.freeze([
			'resourcesReleasedOnExit',
			'resourceBoundsRespected',
			'noSuccessAfterAbort',
		]),
		controls: Object.freeze([
			Object.freeze({
				target: 'resourcesReleasedOnExit',
				from: '\tstate.parserActive = false\n\tstate.timeoutActive = false',
				to: '\tstate.timeoutActive = false',
			}),
			Object.freeze({
				target: 'resourceBoundsRespected',
				from: '\tif (state.readerLocks > 0) return\n',
				to: '',
			}),
			Object.freeze({
				target: 'noSuccessAfterAbort',
				from: "export function settleEnd(): void {\n\tif (state.phase !== 'reading') return\n\tif (state.combinedAborted) {\n\t\tfinishCleanup('aborted')\n\t\treturn\n\t}",
				to: "export function settleEnd(): void {\n\tif (state.phase !== 'reading') return",
			}),
		]),
	}),
	Object.freeze({
		name: 'relayStreamTeardown',
		subjects: Object.freeze(['src/core/providers/RelayStream.ts']),
		contract: 'src/core/providers/RelayStream.ts:21-23',
		deadlock: false,
		states: 84,
		invariants: Object.freeze([
			'noEnqueueAfterSettled',
			'singleClose',
			'listenerReleasedWhenSettled',
			'upstreamReturnedAtMostOnce',
			'upstreamReturnedOnAbortOrError',
		]),
		controls: Object.freeze([
			Object.freeze({
				target: 'noEnqueueAfterSettled',
				from: "export function pullYieldDelta(): void {\n\tif (state.pullState !== 'inNext' || state.framesEmitted >= MAX_FRAMES) return\n\tif (state.settled) {\n\t\tstate.pullState = 'idle'\n\t\treturn\n\t}",
				to: "export function pullYieldDelta(): void {\n\tif (state.pullState !== 'inNext' || state.framesEmitted >= MAX_FRAMES) return",
			}),
			Object.freeze({
				target: 'singleClose',
				from: "export function pullFinishDone(): void {\n\tif (state.pullState !== 'inNext') return\n\tif (state.settled) {\n\t\tstate.pullState = 'idle'\n\t\treturn\n\t}",
				to: "export function pullFinishDone(): void {\n\tif (state.pullState !== 'inNext') return",
			}),
			Object.freeze({
				target: 'listenerReleasedWhenSettled',
				from: "\tstate.framesAtSettle = state.framesEmitted\n\tstate.listenerAttached = false\n\tstate.closedCount += 1\n\tstate.pullState = 'idle'\n}",
				to: "\tstate.framesAtSettle = state.framesEmitted\n\tstate.closedCount += 1\n\tstate.pullState = 'idle'\n}",
			}),
			Object.freeze({
				target: 'upstreamReturnedAtMostOnce',
				from: "export function abortBody(): void {\n\tif (!state.constructed || state.settled || state.abortState !== 'idle') return",
				to: "export function abortBody(): void {\n\tif (!state.constructed || state.abortState !== 'idle') return",
			}),
			Object.freeze({
				target: 'upstreamReturnedOnAbortOrError',
				from: "export function abortFinishReturn(): void {\n\tif (state.abortState !== 'returning') return\n\tstate.upstreamReturns += 1",
				to: "export function abortFinishReturn(): void {\n\tif (state.abortState !== 'returning') return",
			}),
		]),
	}),
])
