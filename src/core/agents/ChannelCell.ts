import type { ChannelCellInterface } from './types.js'

/**
 * Holds one value a `Channel` buffers and the cell pushed after it.
 *
 * @remarks
 * A `Channel` keeps its unread values as a chain of these cells, from its `#head` cell to its
 * `#tail` cell. The `#next` field is a latch: the `link` method sets it once, and a later call
 * keeps the first cell. A cell takes any {@link ChannelCellInterface} as its next cell.
 *
 * @example
 * ```ts
 * import { ChannelCell } from '@orkestrel/agent'
 *
 * const first = new ChannelCell(1)
 * first.link(new ChannelCell(2))
 * first.link(new ChannelCell(3)) // the latch keeps the first linked cell
 * first.next?.value // 2
 * ```
 */
export class ChannelCell<T> implements ChannelCellInterface<T> {
	readonly #value: T
	#next: ChannelCellInterface<T> | undefined

	/**
	 * Holds a value with no next cell.
	 *
	 * @param value - The value the cell holds
	 */
	constructor(value: T) {
		this.#value = value
	}

	/**
	 * Returns the value the cell holds.
	 *
	 * @returns The value
	 */
	get value(): T {
		return this.#value
	}

	/**
	 * Returns the cell pushed after this one.
	 *
	 * @returns The next cell, or undefined before one is linked
	 */
	get next(): ChannelCellInterface<T> | undefined {
		return this.#next
	}

	/**
	 * Links the cell pushed after this one, once.
	 *
	 * @param cell - The cell pushed after this one
	 */
	link(cell: ChannelCellInterface<T>): void {
		this.#next ??= cell
	}
}
