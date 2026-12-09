import type { LedgerOwner, Message } from '@src/core'
import { isContractError } from '@orkestrel/contract'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import { LedgerScan } from '@src/core'
import { buildLedgerMessage, buildLedgerFinding } from '../../../setup.js'

describe('LedgerScan', () => {
	const messages: readonly Message[] = [
		buildLedgerMessage('statement', 'user', 'Order LH-81660 is late.'),
		{
			id: 'call',
			role: 'assistant',
			content: '',
			calls: [{ id: 'lookup-1', name: 'lookup_customer', arguments: { account: 'BW-20931' } }],
		},
		{
			id: 'result',
			role: 'tool',
			call: 'lookup-1',
			content: 'Account BW-20931: Brightwater Studio',
		},
		buildLedgerMessage('request', 'user', 'What is late for Brightwater?'),
		buildLedgerMessage('reply', 'assistant', 'Order LH-81660.'),
	]
	const finding = buildLedgerFinding(
		'result',
		'lookup_customer',
		{ account: 'BW-20931' },
		'Account BW-20931: Brightwater Studio',
		{ ids: ['BW-20931'], owners: [{ id: 'BW-20931', names: ['Brightwater Studio'] }] },
	)

	it('holds the messages and findings it was built from', () => {
		const findings = [finding]
		const scan = new LedgerScan({ messages, findings, requests: new Set(['request']) })
		expect(scan.messages).toBe(messages)
		expect(scan.findings).toBe(findings)
		expect(scan.finding('result')).toBe(finding)
		expect(scan.finding('statement')).toBeUndefined()
	})

	it('reads each message position and the first request position', () => {
		const scan = new LedgerScan({
			messages,
			findings: [finding],
			requests: new Set(['request', 'reply']),
		})
		expect(messages.map((message) => scan.position(message.id))).toEqual([0, 1, 2, 3, 4])
		expect(scan.position('missing')).toBeUndefined()
		expect(scan.first).toBe(3)
		expect(
			new LedgerScan({ messages, findings: [finding], requests: new Set() }).first,
		).toBeUndefined()
	})

	it('reads the tool group that holds a call or its result', () => {
		const scan = new LedgerScan({ messages, findings: [finding], requests: new Set() })
		expect(scan.group('call')?.map((message) => message.id)).toEqual(['call', 'result'])
		expect(scan.group('result')).toBe(scan.group('call'))
		expect(scan.group('statement')).toBeUndefined()
	})

	it('builds the registry and its index from the findings', () => {
		const scan = new LedgerScan({ messages, findings: [finding], requests: new Set() })
		expect([...scan.registry.ids]).toEqual(['BW-20931'])
		expect(Object.fromEntries(scan.registry.owners)).toEqual({
			'BW-20931': ['Brightwater Studio'],
		})
		expect(scan.index.ids).toBe(scan.registry.ids)
		expect(Object.fromEntries(scan.index.aliases)).toEqual({ 'Brightwater Studio': ['BW-20931'] })
	})

	it('refuses a finding whose owner list holds a hole with a contract error, not a TypeError', () => {
		const owners: LedgerOwner[] = []
		owners[1] = { id: 'BW-20931', names: ['Brightwater Studio'] }
		const sparse = buildLedgerFinding('result', 'lookup_customer', {}, 'text', {
			ids: ['BW-20931'],
			owners,
		})
		const error = captureError(
			() => new LedgerScan({ messages, findings: [sparse], requests: new Set() }),
		)
		expect(error).not.toBeInstanceOf(TypeError)
		expect(isContractError(error) && error.code).toBe('bound')
		expect(isContractError(error) && error.message).toContain('LedgerScan')
	})

	it('refuses an owner whose name list holds a hole', () => {
		const names: string[] = []
		names[1] = 'Brightwater Studio'
		const sparse = buildLedgerFinding('result', 'lookup_customer', {}, 'text', {
			ids: ['BW-20931'],
			owners: [{ id: 'BW-20931', names }],
		})
		const error = captureError(
			() => new LedgerScan({ messages, findings: [sparse], requests: new Set() }),
		)
		expect(isContractError(error) && error.code).toBe('bound')
	})

	it.each([
		['an input that is not a record', 7, 'structure'],
		['no messages', { findings: [], requests: new Set() }, 'structure'],
		['no findings', { messages, requests: new Set() }, 'structure'],
		['no requests', { messages, findings: [] }, 'structure'],
		[
			'an undeclared key',
			{ messages, findings: [], requests: new Set(), lookups: [] },
			'structure',
		],
		['messages that are not a list', { messages: 'm', findings: [], requests: new Set() }, 'bound'],
		[
			'a message that is not a message',
			{ messages: [{ id: 1 }], findings: [], requests: new Set() },
			'bound',
		],
		[
			'a sparse list of messages',
			{ messages: Array(2), findings: [], requests: new Set() },
			'bound',
		],
		['findings that are not a list', { messages, findings: {}, requests: new Set() }, 'bound'],
		['a finding that is not a finding', { messages, findings: [{}], requests: new Set() }, 'bound'],
		['requests that are not a set', { messages, findings: [], requests: ['request'] }, 'bound'],
		[
			'a request id that is not a string',
			{ messages, findings: [], requests: new Set([1]) },
			'bound',
		],
	])('refuses %s with a contract error before it builds anything', (_name, input, code) => {
		const error = captureError(() => Reflect.construct(LedgerScan, [input]))
		expect(isContractError(error) && error.code).toBe(code)
	})
})
