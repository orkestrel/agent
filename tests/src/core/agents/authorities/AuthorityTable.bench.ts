import { AUTHORITY_TABLE_BENCH_CELLS, buildAuthorityTableBenchRunner } from '../../../../setup.js'
import { measureOtherLoad } from '../../../../setupServer.js'
import { expect, it } from 'vitest'
import { createRecorder } from '@orkestrel/test'

// Each case runs one authority-table bench cell, selected with the `-t` flag by its title. The
// cell constructs its adapter before timing, runs discarded warmups first, then collects `samples`
// readings through one `bench(...).run(...)` call while measuring background CPU load, and prints
// one JSON sample line for analysis.

it.for(AUTHORITY_TABLE_BENCH_CELLS)('$title', { timeout: 120_000 }, async (cell, { bench }) => {
	const runSample = buildAuthorityTableBenchRunner(cell)
	Array.from({ length: cell.warmups }, () => runSample())
	const samples = createRecorder<readonly [wall: number, cpu: number]>()
	const measured = await measureOtherLoad(async () =>
		bench(cell.title, {}, async () => {
			const before = process.cpuUsage()
			const wall = runSample()
			const used = process.cpuUsage(before)
			samples.handler(wall, (used.user + used.system) / 1000)
		}).run({ time: 0, iterations: cell.samples, warmup: false, throws: true }),
	)
	const retained = samples.calls.slice(-cell.samples)
	console.log(
		JSON.stringify({
			title: cell.title,
			pid: process.pid,
			version: process.version,
			v8: process.versions.v8,
			flags: process.execArgv,
			calls: cell.calls,
			warmups: cell.warmups,
			readings: retained.map(([wall, cpu]) => ({ wall, cpu })),
			load: measured.load,
			mean: measured.value.latency.mean,
			rme: measured.value.latency.rme,
		}),
	)
	expect(retained).toHaveLength(cell.samples)
})
