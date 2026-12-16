import { FunnelError, isFunnelError } from '@src/core'
import { captureError } from '@orkestrel/test'
import { describe, expect, it } from 'vitest'

describe('FunnelError', () => {
	it('preserves code, message, cause, context, and non-enumerable identity brand', () => {
		const root = new Error('underlying')
		const error = new FunnelError('TABLE', 'table invalid', {
			cause: root,
			context: { phase: 'before', rule: 'skip-long' },
		})
		expect(error).toBeInstanceOf(Error)
		expect(error).toBeInstanceOf(FunnelError)
		expect(error.name).toBe('FunnelError')
		expect(error.code).toBe('TABLE')
		expect(error.message).toBe('table invalid')
		expect(error.cause).toBe(root)
		expect(error.context).toEqual({ phase: 'before', rule: 'skip-long' })

		const brand = Symbol.for('@orkestrel/agent.FunnelError')
		const descriptor = Object.getOwnPropertyDescriptor(error, brand)
		expect(descriptor?.value).toBe(error)
		expect(descriptor?.enumerable).toBe(false)
		expect(descriptor?.writable).toBe(false)
		expect(isFunnelError(error)).toBe(true)
	})

	it('narrows valid FunnelError instances and subclasses across codes while refusing spoofs', () => {
		for (const code of ['STAGES', 'TABLE', 'EXHAUSTED', 'TOOLS', 'FAULT'] as const) {
			const err = new FunnelError(code, `failed with ${code}`)
			expect(isFunnelError(err)).toBe(true)
			const sub = new (class extends FunnelError {
				constructor() {
					super(code, 'subclass')
					this.name = 'CustomFunnelFailure'
				}
			})()
			expect(isFunnelError(sub)).toBe(true)
		}

		expect(isFunnelError(undefined)).toBe(false)
		expect(isFunnelError(new Error('plain'))).toBe(false)
		expect(isFunnelError(Object.assign(new Error('spoof'), { code: 'TABLE' }))).toBe(false)

		const proxied = new Proxy(new FunnelError('STAGES', 'real'), {})
		expect(isFunnelError(proxied)).toBe(false)

		const forged: Record<string, unknown> = {}
		Object.defineProperty(forged, Symbol.for('@orkestrel/agent.FunnelError'), { value: forged })
		expect(isFunnelError(forged)).toBe(false)

		const badCode = new FunnelError('STAGES', 'mutated')
		Object.defineProperty(badCode, 'code', { value: 'UNKNOWN' })
		expect(isFunnelError(badCode)).toBe(false)

		const badContext = new FunnelError('FAULT', 'mutated context')
		Object.defineProperty(badContext, 'context', { value: 'invalid' })
		expect(isFunnelError(badContext)).toBe(false)

		const captured = captureError(() => {
			throw new FunnelError('TOOLS', 'no tools')
		})
		expect(isFunnelError(captured) && captured.code).toBe('TOOLS')
	})
})
