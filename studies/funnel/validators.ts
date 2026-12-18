import type {
	FunnelStudyBackbone,
	FunnelStudyInferCore,
	FunnelStudyInferServer,
	FunnelStudyOptions,
	FunnelStudyOrderRecord,
} from './types.ts'
import {
	isBoolean,
	isFiniteNumber,
	isFunction,
	isObject,
	isRecord,
	isString,
} from '@orkestrel/contract'

/** Verifies that an imported infer core namespace exposes the CPU factories required by the study. */
export function isFunnelStudyInferCore(value: unknown): value is FunnelStudyInferCore {
	return (
		(isObject(value) || isRecord(value)) &&
		isFunction(Reflect.get(value, 'createSerialExecutor')) &&
		isFunction(Reflect.get(value, 'createBackbone')) &&
		isFunction(Reflect.get(value, 'createInferProvider')) &&
		isFunction(Reflect.get(value, 'createInferJudge')) &&
		isFunction(Reflect.get(value, 'createQwen35Format')) &&
		isFunction(Reflect.get(value, 'compileSchemaGrammar')) &&
		isFunction(Reflect.get(value, 'createSchemaMask'))
	)
}

/** Verifies that an imported infer server namespace exposes local file byte sources. */
export function isFunnelStudyInferServer(value: unknown): value is FunnelStudyInferServer {
	return (isObject(value) || isRecord(value)) && isFunction(Reflect.get(value, 'createFileSource'))
}

/** Verifies that a loaded value implements the backbone contract consumed by study providers and judges. */
export function isFunnelStudyBackbone(value: unknown): value is FunnelStudyBackbone {
	if (!isObject(value)) return false
	const tokenizer = Reflect.get(value, 'tokenizer')
	const architecture = Reflect.get(value, 'architecture')
	return (
		isRecord(architecture) &&
		isString(architecture.family) &&
		isFiniteNumber(architecture.layers) &&
		isString(Reflect.get(value, 'digest')) &&
		isFiniteNumber(Reflect.get(value, 'limit')) &&
		isObject(tokenizer) &&
		isFunction(Reflect.get(tokenizer, 'encode')) &&
		isFunction(Reflect.get(value, 'destroy'))
	)
}

/** Verifies that a candidate value carries complete non-empty CPU funnel study paths and timeout. */
export function isFunnelStudyOptions(value: unknown): value is FunnelStudyOptions {
	if (!isRecord(value) || !isString(value.infer) || value.infer.length === 0) return false
	if (!isString(value.out) || value.out.length === 0) return false
	if (!isFiniteNumber(value.timeout) || value.timeout <= 0) return false
	const models = value.models
	return (
		isRecord(models) &&
		isString(models.tiny) &&
		models.tiny.length > 0 &&
		isString(models.small) &&
		models.small.length > 0 &&
		isString(models.medium) &&
		models.medium.length > 0 &&
		isString(models.agent) &&
		models.agent.length > 0
	)
}

/** Verifies a rubric assertion record selecting a scenario identifier and expected boolean status. */
export function isFunnelStudyScenarioAssertion(
	value: unknown,
): value is Readonly<{ readonly scenario: string; readonly passed: boolean }> {
	return (
		isRecord(value) &&
		isString(value.scenario) &&
		value.scenario.length > 0 &&
		isBoolean(value.passed)
	)
}

/** Verifies a parsed closed order record against `FUNNEL_STUDY_ORDER_SCHEMA`. */
export function isFunnelStudyOrderRecord(value: unknown): value is FunnelStudyOrderRecord {
	return (
		isRecord(value) &&
		Object.keys(value).length === 2 &&
		isString(value.orderId) &&
		value.orderId.length > 0 &&
		value.orderId.length <= 16 &&
		isBoolean(value.verified)
	)
}
