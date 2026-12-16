import { cpSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
	buildDistributionCases,
	createDistributionSuite,
	readDistributionOutput,
	runDistributionNode,
	writeDistributionFile,
} from './setupDistribution.js'

const DISTRIBUTION_SUITE = createDistributionSuite()

describe('installed package consumer', () => {
	const cases = buildDistributionCases(DISTRIBUTION_SUITE).map((row) => [row.label, row] as const)

	beforeAll(() => DISTRIBUTION_SUITE.start())

	afterAll(() => DISTRIBUTION_SUITE.destroy())

	it.for(cases)('proves the package %s', async ([, row], context) => {
		const observation = await row.observe(context)
		expect(observation.actual).toStrictEqual(observation.expected)
	})

	it('publishes no browser face this proof cannot drive [requires the registry]', (context) => {
		const faces = DISTRIBUTION_SUITE.read(context).entries.filter((entry) => entry.browsable)
		expect(faces.map((entry) => entry.subpath)).toStrictEqual([])
	})

	it('recognizes branded errors across distinct installed copies and module formats [requires the registry]', (context) => {
		const stage = DISTRIBUTION_SUITE.read(context)
		const copy = join(stage.consumer, 'node_modules/@orkestrel/agent-copy')
		cpSync(stage.installed, copy, { recursive: true })
		const driver = join(stage.consumer, 'error-guards.mjs')
		writeDistributionFile(
			driver,
			`import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
const require = createRequire(import.meta.url)
const roots = process.argv.slice(2)
const copies = await Promise.all(roots.flatMap((root) => [
	import(pathToFileURL(join(root, 'dist/src/core/index.js')).href),
	Promise.resolve(require(join(root, 'dist/src/core/index.cjs'))),
]))
const cases = [
	['JudgeAbortError', [{ model: 'judge', answers: {} }]],
	['ProviderAbortError', [{ content: '' }]],
	['ProviderError', ['HTTP', 'failure', { status: 503 }]],
	['JudgeError', ['QUESTION', 'failure']],
	['ConversationError', ['LABEL', 'failure', { context: {} }]],
	['ContextError', ['SNAPSHOT', 'failure', { context: {} }]],
	['AgentJobError', ['failure', { content: '', partial: true }]],
	['AgentError', ['LIMIT', 'failure', { context: {} }]],
	['LedgerError', ['GAUGE', 'failure']],
	['FunnelError', ['STAGES', 'failure', { context: {} }]],
]
for (const [name, args] of cases) {
	assert.equal(new Set(copies.map((copy) => copy[name])).size, copies.length)
	for (const source of copies) {
		const Constructor = source[name]
		const error = new Constructor(...args)
		const brand = Symbol.for('@orkestrel/agent.' + name)
		const descriptor = Object.getOwnPropertyDescriptor(error, brand)
		assert.equal(descriptor.value, error)
		assert.equal(descriptor.enumerable, false)
		assert.equal(descriptor.writable, false)
		const child = new (class extends Constructor {
			constructor() { super(...args); this.name = 'ChildFailure' }
		})()
		for (const target of copies) {
			const guard = target['is' + name]
			assert.equal(guard(error), true)
			assert.equal(guard(child), true)
			assert.equal(guard(Object.assign(new Error('look-alike'), { code: error.code })), false)
			assert.equal(guard(new Proxy(error, {})), false)
			const plain = {}
			Object.defineProperty(plain, brand, { value: plain })
			assert.equal(guard(plain), false)
			const invalid = new Constructor(...args)
			Object.defineProperty(invalid, 'code', { value: 'INVALID' })
			assert.equal(guard(invalid), false)
			if ('context' in error) {
				for (const context of [new (class {})(), () => undefined]) {
					assert.equal(guard(new Constructor(args[0], args[1], { context })), true)
				}
			}
		}
	}
}
`,
		)
		const result = runDistributionNode([driver, stage.installed, copy], stage.consumer)
		expect(readDistributionOutput(result)).toBe('')
		expect(result.status).toBe(0)
	})
})
