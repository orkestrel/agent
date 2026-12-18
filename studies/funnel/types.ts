import type {
	FunnelCause,
	FunnelOutcome,
	JudgeInterface,
	ProviderInterface,
} from '@orkestrel/agent'
import type { JSONRecord } from '@orkestrel/contract'
import type { StudyJudgment } from '@orkestrel/study'

/** Encodes text into integer token identifiers on an in-process CPU backbone. */
export interface FunnelStudyTokenizer {
	encode(text: string): readonly number[]
}

/** Exposes metadata, tokenizer access, and resource release for a loaded CPU backbone. */
export interface FunnelStudyBackbone {
	readonly architecture: Readonly<{ readonly family: string; readonly layers: number }>
	readonly digest: string
	readonly limit: number
	readonly tokenizer: FunnelStudyTokenizer
	destroy(): Promise<void>
}

/** Executes backbone matrix kernels on a single thread without GPU allocation. */
export interface FunnelStudyExecutor {
	readonly shared: boolean
	destroy(): Promise<void>
}

/** Streams local GGUF bytes for backbone construction. */
export interface FunnelStudyByteSource {
	readonly size: number
}

/** Renders and parses chat templates for format-specific CPU providers. */
export interface FunnelStudyChatFormat {
	render(messages: readonly unknown[], options?: unknown): string
	parse(messages: readonly unknown[], options?: unknown): unknown
}

/** Enforces a compiled JSON Schema grammar across stateless `clear()` resets. */
export interface FunnelStudySchemaMask {
	clear(): unknown
	accepts(state: unknown): boolean
}

/** Represents a parsed closed order record conforming to `FUNNEL_STUDY_ORDER_SCHEMA`. */
export interface FunnelStudyOrderRecord {
	readonly orderId: string
	readonly verified: boolean
}

/** Declares the subset of dynamic infer core factories consumed by the CPU funnel study. */
export interface FunnelStudyInferCore {
	createSerialExecutor(): FunnelStudyExecutor
	createBackbone(
		source: FunnelStudyByteSource,
		input: Readonly<{
			readonly executor: FunnelStudyExecutor
			readonly limit?: number
			readonly signal?: AbortSignal
		}>,
	): Promise<FunnelStudyBackbone>
	createInferProvider(
		options: Readonly<{
			readonly backbone: FunnelStudyBackbone
			readonly format?: FunnelStudyChatFormat
			readonly think?: boolean
			readonly sampler?: Readonly<{ readonly temperature?: number; readonly seed?: number }>
			readonly limit?: number
		}>,
	): ProviderInterface
	createInferJudge(
		options: Readonly<{
			readonly backbone: FunnelStudyBackbone
			readonly readout?: boolean
		}>,
	): JudgeInterface
	createQwen35Format(): FunnelStudyChatFormat
	compileSchemaGrammar(schema: unknown): unknown
	createSchemaMask(
		options: Readonly<{
			readonly grammar: unknown
			readonly tokenizer: FunnelStudyTokenizer
		}>,
	): FunnelStudySchemaMask
}

/** Declares the subset of dynamic infer server factories consumed by the CPU funnel study. */
export interface FunnelStudyInferServer {
	createFileSource(
		path: string,
		input?: Readonly<{ readonly signal?: AbortSignal }>,
	): Promise<FunnelStudyByteSource>
}

/** Bundles validated dynamic infer namespaces without introducing a package dependency. */
export interface FunnelStudyInferRuntime {
	readonly core: FunnelStudyInferCore
	readonly server: FunnelStudyInferServer
}

/** Names local GGUF paths assigned to the four CPU study roles. */
export interface FunnelStudyModels {
	readonly tiny: string
	readonly small: string
	readonly medium: string
	readonly agent: string
}

/** Configures one live CPU execution of the funnel study. */
export interface FunnelStudyOptions {
	readonly infer: string
	readonly models: FunnelStudyModels
	readonly out: string
	readonly timeout: number
}

/** Records one funnel stage transition observed during a real CPU scenario. */
export type FunnelStudyStageTrace = Readonly<{
	readonly index: number
	readonly model: string
	readonly action: string
	readonly outcome?: FunnelOutcome
	readonly cause?: FunnelCause
	readonly duration: number
}>

/** Records one retained scenario proof result before and inside custody. */
export interface FunnelStudyScenarioOutcome {
	readonly id: string
	readonly passed: boolean
	readonly durationMs: number
	readonly details: JSONRecord
}

/** Summarizes loaded CPU model identities alongside all sealed scenario and grading outcomes. */
export interface FunnelStudyReport {
	readonly study: string
	readonly status: string
	readonly sealId: string
	readonly out: string
	readonly models: Readonly<{
		readonly tiny: Readonly<{
			readonly digest: string
			readonly family: string
			readonly layers: number
		}>
		readonly small: Readonly<{
			readonly digest: string
			readonly family: string
			readonly layers: number
		}>
		readonly medium: Readonly<{
			readonly digest: string
			readonly family: string
			readonly layers: number
		}>
		readonly agent: Readonly<{
			readonly digest: string
			readonly family: string
			readonly layers: number
		}>
	}>
	readonly scenarios: readonly FunnelStudyScenarioOutcome[]
	readonly judgments: readonly StudyJudgment[]
	readonly achieved: number
	readonly total: number
	readonly durationMs: number
}
