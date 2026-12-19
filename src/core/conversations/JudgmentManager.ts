import type { JudgmentManagerInterface } from './types.js'
import type { JudgeInterface, JudgeRequest, Judgment, JudgmentInput } from '../types.js'
import { describeFaults, isArray, isRecord } from '@orkestrel/contract'
import { ConversationError } from './errors.js'
import { buildJudgments, requireJudgeResult, requireJudgment } from './helpers.js'
import { copyJSON, freezeJSON } from '../cloners.js'
import { judgeAnswerContract, judgeQuestionContract } from '../contracts.js'
import { JudgeAbortError, isJudgeAbortError } from '../errors.js'
import {
	describeQuestionRefusal,
	matchesJudgment,
	removeEntries,
	scanJudgmentTies,
} from '../helpers.js'
import { isJudgeEntry, isJudgeQuestion } from '../validators.js'

/**
 * Stores judgments in insertion order and asks a judge only for unmatched question identities.
 *
 * @remarks
 * Adding an existing key replaces it without changing its insertion position. Construction
 * restores recorded times; adding stamps the current epoch milliseconds. Caller input is owned
 * through JSON on arrival, so a proxied record or request is accepted where a structured clone
 * refuses it. Each record is stored deep-frozen, and every read returns that frozen record, so a
 * write to one throws in strict-mode code and a caller that edits a record copies it first.
 *
 * @example
 * ```ts
 * const judgments = new JudgmentManager()
 * const records = await judgments.resolve(judge, request, ['message-a'], signal)
 * ```
 */
export class JudgmentManager implements JudgmentManagerInterface {
	readonly #judgments: Map<string, Judgment>
	readonly #versions = new Map<string, number>()
	readonly #pending = new Map<string, number>()
	#clearVersion = 0

	/**
	 * Restores records without replacing their storage times.
	 * @param judgments - The previously stored judgments to restore. Default: an empty list
	 */
	constructor(judgments: readonly Judgment[] = []) {
		// `Array.from` visits a hole in `judgments` as an undefined record, which `requireJudgment` refuses; `map` skips it.
		this.#judgments = new Map(
			Array.from(judgments, (judgment) => requireJudgment(freezeJSON(judgment))).map((owned) => [
				owned.id,
				owned,
			]),
		)
	}

	get count(): number {
		return this.#judgments.size
	}

	add(input: JudgmentInput): Judgment
	add(inputs: readonly JudgmentInput[]): readonly Judgment[]
	add(input: JudgmentInput | readonly JudgmentInput[]): Judgment | readonly Judgment[] {
		if (isArray(input)) return input.map((one) => this.#store(one))
		return this.#store(input)
	}

	judgment(id: string): Judgment | undefined {
		return this.#judgments.get(id)
	}

	judgments(): readonly Judgment[] {
		return [...this.#judgments.values()]
	}

	remove(id: string): boolean
	remove(ids: readonly string[]): boolean
	remove(ids: string | readonly string[]): boolean {
		if (isArray(ids)) return removeEntries(ids, (id) => this.#removeOne(id))
		return this.#removeOne(ids)
	}

	clear(): void {
		this.#clearVersion += 1
		this.#versions.clear()
		this.#judgments.clear()
	}

	async resolve(
		judge: JudgeInterface,
		request: JudgeRequest,
		sources: readonly string[],
		signal: AbortSignal,
	): Promise<readonly Judgment[]> {
		// The request is owned through JSON before it is compared or sent, as the judge engine owns
		// it, so a proxied request is accepted and a caller mutating it mid-flight changes nothing.
		const state = copyJSON(request.state)
		if (!isJudgeEntry(state)) {
			throw new ConversationError(
				'JUDGMENT',
				'conversation error: the judge state is not a judge entry',
			)
		}
		const rendered = typeof state === 'string' ? state : JSON.stringify(state)
		const origins = [...sources]
		const entries = isRecord(request.questions) ? Object.entries(request.questions) : []
		if (entries.length === 0) {
			throw new ConversationError(
				'JUDGMENT',
				'conversation error: a judge request needs at least one question, keyed by id',
			)
		}
		const checked = entries.map(([id, raw]) => {
			const question = copyJSON(raw)
			if (!isJudgeQuestion(question)) {
				const faults = judgeQuestionContract.audit(question)
				throw new ConversationError(
					'JUDGMENT',
					`conversation error: ${describeQuestionRefusal(id, faults, judgeQuestionContract.schema)}`,
					{ context: { question: id, faults } },
				)
			}
			return [id, question] as const
		})
		const matched = new Map(
			checked.flatMap(([id, question]) => {
				const judgment = this.#judgments.get(id)
				return judgment !== undefined &&
					matchesJudgment(judgment, question, origins, rendered, judge.model)
					? [[id, judgment] as const]
					: []
			}),
		)
		const pending = checked.filter(([id]) => !matched.has(id))
		const added =
			pending.length === 0
				? []
				: await this.#ask(
						judge,
						{ state, questions: Object.fromEntries(pending) },
						origins,
						rendered,
						signal,
					)
		const resolved = new Map([
			...matched,
			...added.map((judgment) => [judgment.id, judgment] as const),
		])
		return entries.flatMap(([id]) => {
			const judgment = resolved.get(id)
			return judgment === undefined ? [] : [judgment]
		})
	}

	// Asks the judge for the unmatched questions and stores what it answered. An aborted ask stores
	// its partial answers before it rethrows, so finished work survives the cancellation.
	async #ask(
		judge: JudgeInterface,
		unmatched: JudgeRequest,
		origins: readonly string[],
		rendered: string,
		signal: AbortSignal,
	): Promise<readonly Judgment[]> {
		if (signal.aborted) throw new JudgeAbortError({ model: judge.model, answers: {} })
		const clearVersion = this.#clearVersion
		const keys = Object.keys(unmatched.questions)
		const idVersions = new Map(keys.map((id) => [id, this.#versions.get(id) ?? 0]))
		for (const id of keys) this.#pending.set(id, (this.#pending.get(id) ?? 0) + 1)
		try {
			const result = await judge.ask(unmatched, signal)
			requireJudgeResult(unmatched, result)
			const retained = buildJudgments(unmatched, result, origins, rendered, judge.model).filter(
				(entry) =>
					this.#clearVersion === clearVersion &&
					(this.#versions.get(entry.id) ?? 0) === idVersions.get(entry.id),
			)
			return retained.length === 0 ? [] : this.add(retained)
		} catch (error) {
			if (isJudgeAbortError(error)) {
				const retained = buildJudgments(
					unmatched,
					error.partial,
					origins,
					rendered,
					judge.model,
				).filter(
					(entry) =>
						this.#clearVersion === clearVersion &&
						(this.#versions.get(entry.id) ?? 0) === idVersions.get(entry.id),
				)
				if (retained.length > 0) this.add(retained)
			}
			throw error
		} finally {
			for (const id of keys) {
				const remaining = (this.#pending.get(id) ?? 1) - 1
				if (remaining > 0) this.#pending.set(id, remaining)
				else {
					this.#pending.delete(id)
					if (!this.#judgments.has(id)) this.#versions.delete(id)
				}
			}
		}
	}

	#removeOne(id: string): boolean {
		const existed = this.#judgments.delete(id)
		if (this.#pending.has(id)) {
			this.#versions.set(id, (this.#versions.get(id) ?? 0) + 1)
		} else {
			this.#versions.delete(id)
		}
		return existed
	}

	#store(input: JudgmentInput): Judgment {
		const copy = copyJSON(input)
		if (isRecord(copy) && copy.answer !== undefined && !judgeAnswerContract.is(copy.answer)) {
			const faults = judgeAnswerContract.audit(copy.answer)
			throw new ConversationError(
				'JUDGMENT',
				`conversation error: a judgment answer must satisfy its shape\n${describeFaults(faults, judgeAnswerContract.schema)}`,
				{ context: { faults } },
			)
		}
		const judgment = requireJudgment(
			freezeJSON(isRecord(copy) ? { ...copy, time: Date.now() } : copy),
		)
		// The ties run on a write alone, because a record written before them can miss them.
		const faults =
			judgment.answer === undefined ? [] : scanJudgmentTies(judgment.question, judgment.answer)
		if (faults.length > 0) {
			throw new ConversationError(
				'JUDGMENT',
				`conversation error: judgment ${judgment.id} answers its question wrongly\n${describeFaults(faults, judgeAnswerContract.schema)}`,
				{ context: { question: judgment.id, faults } },
			)
		}
		this.#versions.set(judgment.id, (this.#versions.get(judgment.id) ?? 0) + 1)
		this.#judgments.set(judgment.id, judgment)
		return judgment
	}
}
