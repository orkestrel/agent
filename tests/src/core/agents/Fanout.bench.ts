import type { AgentJobInput, AgentResult } from '@src/core'
import { AgentFanout, createAgentRegistry } from '@src/core'
import { createRecorder } from '@orkestrel/test'
import { createFlowRunner } from '@orkestrel/workflow'
import manifest from '@orkestrel/workflow/package.json' with { type: 'json' }
import { expect, it } from 'vitest'
import { createAgentJob, createEchoProvider } from '../../../setup.js'

// Each case is one measured load through the real runner; the paired clone runs the same cases on
// the other workflow build, differing only by the names the rename map changes. Every iteration asserts
// its unit counts and results, so a behavior difference between the builds fails the run instead
// of skewing a number. The case logs one JSON line naming the workflow build, the units an
// iteration runs, the mean milliseconds per iteration, the units per second, and the mean
// milliseconds per unit. A unit count is sized so one iteration of the fastest load lasts several
// milliseconds on the host, which keeps timer resolution and the bench's own per-iteration cost
// small beside it. Unbounded concurrency is the largest safe integer the queue admits.

it.for([
	{ name: 'concurrency 1', units: 200, concurrency: 1 },
	{ name: 'bounded concurrency', units: 200, concurrency: 8 },
	{ name: 'unbounded concurrency', units: 200, concurrency: Number.MAX_SAFE_INTEGER },
])('measures the substrate cost at $name', { timeout: 120_000 }, async (cell, { bench }) => {
	const inputs = Array.from({ length: cell.units }, (_, index) => index)
	const result = await bench(cell.name, {}, async () => {
		const launches = createRecorder<[id: string]>()
		const completions = createRecorder<[id: string]>()
		const runner = createFlowRunner<number, number>({
			concurrency: cell.concurrency,
			handler: (controller) => controller.input,
			on: { launch: launches.handler, complete: completions.handler },
		})
		const results = await runner.execute(inputs)
		await runner.destroy()
		expect(launches.calls).toHaveLength(cell.units)
		expect(completions.calls).toHaveLength(cell.units)
		expect(results).toHaveLength(cell.units)
		expect(results.every((value, index) => value === index)).toBe(true)
	}).run({ throws: true })
	console.log(
		JSON.stringify({
			bench: 'B1',
			name: cell.name,
			workflow: manifest.version,
			units: cell.units,
			concurrency: cell.concurrency,
			mean: result.latency.mean,
			rme: result.latency.rme,
			samples: result.latency.samplesCount,
			rate: cell.units / (result.latency.mean / 1000),
			unit: result.latency.mean / cell.units,
		}),
	)
})

it.for([
	{ name: 'with no children at concurrency 1', children: 0, depth: 0, concurrency: 1 },
	{ name: 'with children at concurrency 1', children: 4, depth: 1, concurrency: 1 },
	{ name: 'with one nested level at concurrency 1', children: 2, depth: 2, concurrency: 1 },
	{ name: 'with no children at bounded concurrency', children: 0, depth: 0, concurrency: 8 },
	{ name: 'with children at bounded concurrency', children: 4, depth: 1, concurrency: 8 },
	{ name: 'with one nested level at bounded concurrency', children: 2, depth: 2, concurrency: 8 },
])('measures the agent fan-out $name', { timeout: 120_000 }, async (cell, { bench }) => {
	const registry = createAgentRegistry({ providers: { main: createEchoProvider() } })
	const labels = Array.from({ length: cell.depth === 0 ? 0 : cell.children }, (_, index) => ({
		label: `child-${index}`,
		nested: Array.from(
			{ length: cell.depth === 2 ? cell.children : 0 },
			(_slot, inner) => `child-${index}-${inner}`,
		),
	}))
	const parent = createAgentJob({
		messages: [{ role: 'user', content: 'parent' }],
		children: labels.map(({ label, nested }) =>
			createAgentJob({
				messages: [{ role: 'user', content: label }],
				children: nested.map((grandchild) =>
					createAgentJob({ messages: [{ role: 'user', content: grandchild }] }),
				),
			}),
		),
	})
	const expected = [
		'ok:parent',
		...labels.map(({ label }) => `ok:${label}`),
		...labels.flatMap(({ nested }) => nested.map((grandchild) => `ok:${grandchild}`)),
	]
	const result = await bench(cell.name, {}, async () => {
		const launches = createRecorder<[id: string]>()
		const completions = createRecorder<[id: string]>()
		const fanout = new AgentFanout(registry, { partial: false })
		const runner = createFlowRunner<AgentJobInput, AgentResult>({
			concurrency: cell.concurrency,
			handler: fanout.execute.bind(fanout),
			on: { launch: launches.handler, complete: completions.handler },
		})
		const results = await runner.execute([parent])
		await runner.destroy()
		expect(launches.calls).toHaveLength(expected.length)
		expect(completions.calls).toHaveLength(expected.length)
		expect(results.map((settled) => settled.content)).toEqual(expected)
	}).run({ throws: true })
	console.log(
		JSON.stringify({
			bench: 'B2',
			name: cell.name,
			workflow: manifest.version,
			units: expected.length,
			concurrency: cell.concurrency,
			mean: result.latency.mean,
			rme: result.latency.rme,
			samples: result.latency.samplesCount,
			rate: expected.length / (result.latency.mean / 1000),
			unit: result.latency.mean / expected.length,
		}),
	)
})

it.for([
	{ name: 'concurrency 1', units: 200, concurrency: 1 },
	{ name: 'bounded concurrency', units: 200, concurrency: 8 },
	{ name: 'unbounded concurrency', units: 200, concurrency: Number.MAX_SAFE_INTEGER },
])('measures the retry path at $name', { timeout: 120_000 }, async (cell, { bench }) => {
	const inputs = Array.from({ length: cell.units }, (_, index) => index)
	const result = await bench(cell.name, {}, async () => {
		const launches = createRecorder<[id: string]>()
		const completions = createRecorder<[id: string]>()
		const failures = createRecorder<[id: string, error: unknown]>()
		// The ids whose first attempt already failed; a unit keeps its id across attempts.
		const failed = new Set<string>()
		const runner = createFlowRunner<number, number>({
			concurrency: cell.concurrency,
			retries: 1,
			handler: (controller) => {
				if (failed.has(controller.id)) return controller.input
				failed.add(controller.id)
				throw new Error('first attempt')
			},
			on: { launch: launches.handler, complete: completions.handler, fail: failures.handler },
		})
		const results = await runner.execute(inputs)
		await runner.destroy()
		expect(launches.calls).toHaveLength(2 * cell.units)
		expect(completions.calls).toHaveLength(cell.units)
		expect(failures.calls).toHaveLength(0)
		expect(failed.size).toBe(cell.units)
		expect(results).toHaveLength(cell.units)
		expect(results.every((value, index) => value === index)).toBe(true)
	}).run({ throws: true })
	console.log(
		JSON.stringify({
			bench: 'B3',
			name: cell.name,
			workflow: manifest.version,
			units: cell.units,
			concurrency: cell.concurrency,
			mean: result.latency.mean,
			rme: result.latency.rme,
			samples: result.latency.samplesCount,
			rate: cell.units / (result.latency.mean / 1000),
			unit: result.latency.mean / cell.units,
		}),
	)
})
