import type { AuthorityRow } from '@src/core'
import { compileAuthority, isAgentError, scanAuthorityTable } from '@src/core'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'
import { evaluateWithReason } from '../../../setup.js'

describe('compileAuthority', () => {
	it('compiles empty rows into a deep-frozen fallback definition using name not null', () => {
		const definition = compileAuthority([], { zone: 'default', verdict: 'deny' })
		expect(Object.isFrozen(definition)).toBe(true)
		expect(Object.isFrozen(definition.rules)).toBe(true)
		expect(Object.isFrozen(definition.rules[0]?.premises)).toBe(true)
		expect(definition.rules).toHaveLength(1)
		expect(definition.rules[0]?.id).toBe('fallback')
		expect(definition.rules[0]?.premises).toEqual([
			{ form: 'atom', check: { field: 'name', operator: 'not', value: null } },
		])
		expect(scanAuthorityTable(definition)).toEqual([])
	})

	it('deduplicates row tool names, avoids id collision with fallback, and folds pure-name and flagged-name negations', () => {
		const rows: readonly AuthorityRow[] = [
			{ id: 'fallback', name: ['read', 'read'], zone: 'reads', verdict: 'allow' },
			{ id: 'pure-write', name: 'write', pure: true, zone: 'pure-writes', verdict: 'allow' },
			{ id: 'writes', name: ['read', 'write', 'edit'], zone: 'writes', verdict: 'ask' },
			{ id: 'effects', consequential: true, zone: 'effects', verdict: 'ask' },
		]
		const definition = compileAuthority(rows, {
			zone: 'default',
			verdict: 'deny',
			reason: 'Blocked by default.',
		})
		expect(definition.rules.map((rule) => rule.id)).toEqual([
			'fallback',
			'pure-write',
			'writes',
			'effects',
			'fallback-1',
		])
		expect(scanAuthorityTable(definition)).toEqual([])

		const ids = evaluateWithReason(
			rows,
			{ zone: 'default', verdict: 'deny', reason: 'Blocked by default.' },
			[
				{ name: 'read', pure: false, untrusted: false, consequential: true },
				{ name: 'write', pure: true, untrusted: false, consequential: true },
				{ name: 'write', pure: false, untrusted: false, consequential: true },
				{ name: 'edit', pure: false, untrusted: false, consequential: true },
				{ name: 'delete', pure: false, untrusted: false, consequential: true },
				{ name: 'other', pure: false, untrusted: false, consequential: false },
			],
		)
		expect(ids).toEqual(['fallback', 'pure-write', 'writes', 'writes', 'effects', 'fallback-1'])
	})

	it('refuses sparse arrays, malformed rows, duplicate ids, and invalid fallback decisions', () => {
		const sparse: AuthorityRow[] = []
		sparse[1] = { id: 'r1', name: 'read', zone: 'files', verdict: 'allow' }
		const sparseErr = captureError(() =>
			compileAuthority(sparse, { zone: 'default', verdict: 'deny' }),
		)
		expect(isAgentError(sparseErr) && sparseErr.code).toBe('AUTHORITY')

		const dupErr = captureError(() =>
			compileAuthority(
				[
					{ id: 'r1', name: 'read', zone: 'files', verdict: 'allow' },
					{ id: 'r1', name: 'write', zone: 'files', verdict: 'ask' },
				],
				{ zone: 'default', verdict: 'deny' },
			),
		)
		expect(isAgentError(dupErr) && dupErr.code).toBe('AUTHORITY')

		const badRow = captureError(() =>
			compileAuthority([{ id: ' r1', name: 'read', zone: 'files', verdict: 'allow' }], {
				zone: 'default',
				verdict: 'deny',
			}),
		)
		expect(isAgentError(badRow) && badRow.code).toBe('AUTHORITY')

		const badFallback = captureError(() => compileAuthority([], { zone: '', verdict: 'deny' }))
		expect(isAgentError(badFallback) && badFallback.code).toBe('AUTHORITY')
	})
})
