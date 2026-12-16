import { describe, expect, it } from 'vitest'
import {
	isFraction,
	isLedgerBandMargin,
	isLedgerFinding,
	isLedgerQuestion,
	isLedgerSnapshot,
	isLedgerThreshold,
} from '../../../../src/core/ledgers/validators.js'
import { createLedger, isLedgerError, LEDGER_QUESTIONS, ledgerSnapshotContract } from '@src/core'
import { captureError } from '@orkestrel/test'
import {
	buildLedgerFinding,
	buildLedgerOptions,
	createScriptedProvider,
	LEDGER_SNAPSHOT_SEED,
	createInvalidLedgerSnapshotCases,
	serveLedgerHistory,
} from '../../../setup.js'

describe('isLedgerFinding', () => {
	const lookupArgs = { account: 'BW-20931' }
	const owner = { id: 'BW-20931', names: ['Brightwater Studio'] }

	it('accepts a finding with a result, with none, and with targets', () => {
		expect(
			isLedgerFinding(
				buildLedgerFinding('result', 'lookup', lookupArgs, 'text', {
					ids: ['BW-20931'],
					owners: [owner],
				}),
			),
		).toBe(true)
		expect(isLedgerFinding(buildLedgerFinding('result', 'lookup', lookupArgs, 'No record'))).toBe(
			true,
		)
		expect(
			isLedgerFinding({
				...buildLedgerFinding('result', 'lookup', lookupArgs, 'text'),
				targets: ['BW-20931'],
			}),
		).toBe(true)
	})

	it.each([
		['a missing id', { name: 'lookup', arguments: {}, text: 't', result: undefined }],
		['a non-string name', { id: 'r', name: 1, arguments: {}, text: 't', result: undefined }],
		['arguments that are not a record', { id: 'r', name: 'l', arguments: [], text: 't' }],
		[
			'targets that are not strings',
			{ id: 'r', name: 'l', arguments: {}, text: 't', targets: [1] },
		],
		[
			'a result that is not a record',
			{ id: 'r', name: 'l', arguments: {}, text: 't', result: 'x' },
		],
		[
			'ids that are not strings',
			{ id: 'r', name: 'l', arguments: {}, text: 't', result: { ids: [7], owners: [] } },
		],
		[
			'an owner without names',
			{ id: 'r', name: 'l', arguments: {}, text: 't', result: { ids: [], owners: [{ id: 'a' }] } },
		],
		['null', null],
	])('refuses %s', (_name, value) => {
		expect(isLedgerFinding(value)).toBe(false)
	})

	it('refuses a hole in an owner list and in an owner name list', () => {
		const owners: unknown[] = []
		owners[1] = owner
		const names: string[] = []
		names[1] = 'Brightwater Studio'
		expect(
			isLedgerFinding({
				id: 'r',
				name: 'l',
				arguments: {},
				text: 't',
				result: { ids: [], owners },
			}),
		).toBe(false)
		expect(
			isLedgerFinding({
				id: 'r',
				name: 'l',
				arguments: {},
				text: 't',
				result: { ids: [], owners: [{ id: 'a', names }] },
			}),
		).toBe(false)
	})
})

describe('isFraction', () => {
	it('accepts its finite positive interval and refuses off-shape values', () => {
		for (const value of [Number.MIN_VALUE, 0.5, 1]) expect(isFraction(value)).toBe(true)
		for (const value of [
			0,
			-0,
			-1,
			1.01,
			NaN,
			Infinity,
			-Infinity,
			'1',
			null,
			undefined,
			{},
			Symbol('fraction'),
		])
			expect(isFraction(value)).toBe(false)
	})
})

describe('isLedgerSnapshot', () => {
	it('accepts the snapshot a served ledger returns and its JSON round trip', async () => {
		const replay = await serveLedgerHistory()
		const snapshot = replay.ledger.snapshot()
		expect(isLedgerSnapshot(snapshot)).toBe(true)
		expect(isLedgerSnapshot(JSON.parse(JSON.stringify(snapshot)))).toBe(true)
	})

	it('accepts the seed snapshot with and without its gauge, and refuses an unknown member', () => {
		const { conversation, requests, notes, failures } = LEDGER_SNAPSHOT_SEED
		expect(isLedgerSnapshot(LEDGER_SNAPSHOT_SEED)).toBe(true)
		expect(isLedgerSnapshot({ conversation, requests, notes, failures })).toBe(true)
		expect(isLedgerSnapshot({ ...LEDGER_SNAPSHOT_SEED, version: 2 })).toBe(false)
		const free = { ...LEDGER_SNAPSHOT_SEED, gauge: { ...LEDGER_SNAPSHOT_SEED.gauge, overhead: 0 } }
		expect(isLedgerSnapshot(free)).toBe(true)
	})

	it('refuses a snapshot carrying the retired window member, at the guard, the contract, and a hydrate', () => {
		const windowed = {
			...LEDGER_SNAPSHOT_SEED,
			window: {
				digest: 'checksum',
				exchanges: [{ request: 'request', reply: 'reply', lines: [] }],
				amendments: [],
			},
		}
		expect(isLedgerSnapshot(windowed)).toBe(false)
		expect(ledgerSnapshotContract.is(windowed)).toBe(false)
		const refused = captureError(() =>
			createLedger(createScriptedProvider([]), buildLedgerOptions({ snapshot: windowed })),
		)
		expect(isLedgerError(refused) ? refused.code : refused).toBe('SNAPSHOT')
	})

	it('reads a dangling request as the guard refusing what its shape cannot state', () => {
		const dangling = { ...LEDGER_SNAPSHOT_SEED, requests: ['absent'] }
		expect(ledgerSnapshotContract.is(dangling)).toBe(true)
		expect(isLedgerSnapshot(dangling)).toBe(false)
	})

	it('refuses each malformed, mis-marked, or hostile value without throwing', () => {
		const cases = createInvalidLedgerSnapshotCases()
		expect(cases.map(([title, value]) => [title, isLedgerSnapshot(value)])).toEqual(
			cases.map(([title]) => [title, false]),
		)
	})
})

describe('isLedgerQuestion', () => {
	it('accepts the measured wording', () => {
		expect(isLedgerQuestion(LEDGER_QUESTIONS)).toBe(true)
	})

	it.each([
		[{}],
		[{ ...LEDGER_QUESTIONS, topic: '  ' }],
		[{ ...LEDGER_QUESTIONS, category: { form: 'noul' } }],
		[
			{
				...LEDGER_QUESTIONS,
				amends: { form: 'choice', criteria: { a: null, b: null } },
			},
		],
		[
			{
				...LEDGER_QUESTIONS,
				category: {
					form: 'choice',
					criteria: { fact: 'A fact', rule: 'A rule' },
				},
			},
		],
	])('refuses %j', (value) => {
		expect(isLedgerQuestion(value)).toBe(false)
	})
})

describe('isLedgerSnapshot is exact, in lockstep with its shape', () => {
	const conversation = { id: 'c1', messages: [] }

	it('holds both ways on an owned snapshot', () => {
		const snapshot = {
			conversation,
			requests: [],
			notes: [],
			failures: [],
			gauge: { scale: 1, overhead: 0, digest: 'checksum', model: 'qwen3:4b' },
		}
		expect(isLedgerSnapshot(snapshot)).toBe(true)
		expect(ledgerSnapshotContract.is(snapshot)).toBe(true)
	})

	it.each([
		['an unknown key', { conversation, requests: [], notes: [], failures: [], extra: 1 }],
		[
			'an own undefined gauge',
			{
				conversation,
				requests: [],
				notes: [],
				failures: [],
				gauge: undefined,
			},
		],
		[
			'an unknown gauge key',
			{
				conversation,
				requests: [],
				notes: [],
				failures: [],
				gauge: { scale: 1, overhead: 0, digest: 'checksum', model: 'qwen3:4b', at: 1 },
			},
		],
		[
			'a gauge with no digest',
			{
				conversation,
				requests: [],
				notes: [],
				failures: [],
				gauge: { scale: 1, overhead: 0, model: 'qwen3:4b' },
			},
		],
		[
			'a gauge with no model',
			{
				conversation,
				requests: [],
				notes: [],
				failures: [],
				gauge: { scale: 1, overhead: 0, digest: 'checksum' },
			},
		],
		[
			'a gauge with an empty model',
			{
				conversation,
				requests: [],
				notes: [],
				failures: [],
				gauge: { scale: 1, overhead: 0, digest: 'checksum', model: '' },
			},
		],
	])('refuses %s', (_title, snapshot) => {
		expect(isLedgerSnapshot(snapshot)).toBe(false)
		expect(ledgerSnapshotContract.is(snapshot)).toBe(false)
	})

	it('names the extra key in the faults of a refused hydrate', () => {
		const error = captureError(() =>
			createLedger(createScriptedProvider([]), {
				...buildLedgerOptions(),
				snapshot: Reflect.apply(Object, undefined, [
					{
						conversation,
						requests: [],
						notes: [],
						failures: [],
						extra: 1,
					},
				]),
			}),
		)
		expect(isLedgerError(error) && error.context?.faults).toEqual([
			{ reason: 'extra', path: ['extra'] },
		])
	})
})

describe('isLedgerBandMargin and isLedgerThreshold', () => {
	it('accepts valid threshold fractions and non-negative band margins while refusing invalid keys', () => {
		expect(
			isLedgerThreshold({
				category: 0.7,
				topic: 0.7,
				amends: 0.8,
				supersedes: 0.85,
				correction: 0.6,
			}),
		).toBe(true)
		expect(
			isLedgerThreshold({
				category: 0,
				topic: 0.7,
				amends: 0.8,
				supersedes: 0.85,
				correction: 0.6,
			}),
		).toBe(false)
		expect(isLedgerBandMargin({})).toBe(true)
		expect(isLedgerBandMargin({ category: 0.1, correction: 0 })).toBe(true)
		expect(isLedgerBandMargin({ category: -0.01 })).toBe(false)
		expect(isLedgerBandMargin({ extra: 0.1 })).toBe(false)
	})
})
