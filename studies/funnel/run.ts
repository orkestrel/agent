import { realpathSync } from 'node:fs'
import {
	executeFunnelStudyScenarios,
	loadFunnelStudyInfer,
	resolveFunnelStudyOptions,
} from './helpers.ts'

async function main(): Promise<void> {
	const options = resolveFunnelStudyOptions(process.argv.slice(2), process.env)
	const runtime = await loadFunnelStudyInfer(options.infer)
	const report = await executeFunnelStudyScenarios(
		runtime,
		options,
		AbortSignal.timeout(options.timeout),
	)
	process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
	if (report.status !== 'sealed' || report.achieved !== report.total) {
		process.exitCode = 1
	}
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
	await main()
}
