import { AdvisorCallError, type CallAdvisorOptions } from "./model.ts";
import { isOkReply, truncate } from "./transcript.ts";
import type {
	AdvisorCallAttempt,
	AdvisorCallRecord,
	AdvisorConfig,
	AdvisorKind,
	AdvisorOutcome,
	AdvisorResult,
	AdvisorToolDetails,
	AdvisorUsageSummary,
} from "./types.ts";

export const KIND_LABELS: Record<AdvisorKind, string> = {
	tool: "ask_advisor",
	manual: "Manual",
	"auto-error": "Tool error guidance",
	"auto-final": "Final answer review",
	"auto-progress": "Progress review",
};

export function kindLabel(kind: AdvisorKind): string {
	return KIND_LABELS[kind];
}

export const MAX_CAPTURE_CHARS = 4000;

let callCounter = 0;

export function createCallId(): string {
	callCounter = (callCounter + 1) % 0xffff;
	const random = Math.floor(Math.random() * 0xffff).toString(36).padStart(3, "0");
	return `adv-${random}${callCounter.toString(36)}`;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function summarizeUsage(raw: unknown): AdvisorUsageSummary | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const usage = raw as Record<string, unknown>;
	const cost = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>) : undefined;
	const inputTokens = finiteNumber(usage.input);
	const outputTokens = finiteNumber(usage.output);
	const totalTokens = finiteNumber(usage.totalTokens);
	const costUsd = finiteNumber(cost?.total);
	const summary: AdvisorUsageSummary = {};
	if (inputTokens !== undefined) summary.inputTokens = inputTokens;
	if (outputTokens !== undefined) summary.outputTokens = outputTokens;
	if (totalTokens !== undefined) summary.totalTokens = totalTokens;
	if (costUsd !== undefined) summary.costUsd = costUsd;
	return Object.keys(summary).length > 0 ? summary : undefined;
}

export interface ClassifyOutcomeInput {
	text?: string;
	suppressOk?: boolean;
	error?: unknown;
	signalAborted?: boolean;
}

export function classifyOutcome(input: ClassifyOutcomeInput): AdvisorOutcome {
	const { text, suppressOk, error, signalAborted } = input;
	if (error !== undefined) {
		if (error instanceof AdvisorCallError) return error.outcome;
		if (signalAborted || (error instanceof Error && error.name === "AbortError")) return "aborted";
		return "error";
	}
	if (suppressOk && isOkReply(text ?? "")) return "ok-suppressed";
	return "ok";
}

export interface CallRecordInput {
	id: string;
	kind: AdvisorKind;
	label?: string;
	question: string;
	outcome: AdvisorOutcome;
	answer?: string;
	durationMs: number;
	model?: string;
	provider?: string;
	modelId?: string;
	usage?: unknown;
	error?: unknown;
	timestamp?: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function buildCallRecord(input: CallRecordInput): AdvisorCallRecord {
	const trimmedQuestion = input.question.trim();
	const trimmedAnswer = (input.answer ?? "").trim();
	const usage = summarizeUsage(input.usage);
	const error = input.error === undefined ? undefined : truncate(errorMessage(input.error), MAX_CAPTURE_CHARS);
	return {
		id: input.id,
		timestamp: input.timestamp ?? new Date().toISOString(),
		kind: input.kind,
		label: input.label ?? kindLabel(input.kind),
		outcome: input.outcome,
		question: truncate(trimmedQuestion, MAX_CAPTURE_CHARS),
		questionChars: trimmedQuestion.length,
		answer: truncate(trimmedAnswer, MAX_CAPTURE_CHARS),
		answerChars: trimmedAnswer.length,
		...(input.model ? { model: input.model } : {}),
		...(input.provider ? { provider: input.provider } : {}),
		...(input.modelId ? { modelId: input.modelId } : {}),
		durationMs: Math.max(0, Math.round(input.durationMs)),
		...(usage ? { usage } : {}),
		...(error !== undefined ? { error } : {}),
		injected: input.outcome === "ok",
	};
}

export interface AdvisorCallExecutionDeps {
	callAdvisor: (ctx: any, cfg: AdvisorConfig, opts: CallAdvisorOptions) => Promise<AdvisorResult>;
	setStatus?: (text: string | undefined) => void;
	appendRecord?: (record: AdvisorCallRecord) => void;
	now?: () => number;
	nextId?: () => string;
}

function isAutoKind(kind: AdvisorKind): boolean {
	return kind.startsWith("auto");
}

/** Run one advisor call, record its outcome and never throw from the model call. */
export async function executeAdvisorCall(
	ctx: any,
	cfg: AdvisorConfig,
	opts: CallAdvisorOptions,
	deps: AdvisorCallExecutionDeps,
): Promise<AdvisorCallAttempt> {
	const id = (deps.nextId ?? createCallId)();
	const now = deps.now ?? Date.now;
	const startedAt = now();
	const setStatus = (text: string | undefined): void => {
		try {
			deps.setStatus?.(text);
		} catch {
			// Status is best-effort UI state.
		}
	};
	setStatus(`${id} · ${isAutoKind(opts.kind) ? "reviewing" : "asking"}…`);
	let result: AdvisorResult | undefined;
	let failure: unknown;
	let failed = false;
	try {
		result = await deps.callAdvisor(ctx, cfg, opts);
	} catch (error) {
		failed = true;
		failure = error;
	} finally {
		setStatus(undefined);
	}
	const error = failed ? (failure instanceof Error ? failure : new Error(String(failure))) : undefined;
	const outcome = classifyOutcome({
		text: result?.text,
		suppressOk: opts.suppressOk,
		error,
		signalAborted: opts.signal?.aborted === true,
	});
	const record = buildCallRecord({
		id,
		kind: opts.kind,
		question: opts.question,
		outcome,
		answer: result?.text,
		durationMs: Math.max(0, now() - startedAt),
		model: result?.modelLabel,
		provider: result?.provider,
		modelId: result?.modelId,
		usage: result?.usage,
		error,
	});
	try {
		deps.appendRecord?.(record);
	} catch {
		// Audit persistence is best-effort.
	}
	if (error === undefined && result !== undefined) return { record, result };
	return { record, error: error ?? new Error("Advisor call failed.") };
}

export function buildToolSuccessDetails(question: string, attempt: { record: AdvisorCallRecord; result: AdvisorResult }): AdvisorToolDetails {
	const { record, result } = attempt;
	return {
		question,
		advice: result.text,
		model: result.modelLabel,
		callId: record.id,
		outcome: record.outcome,
		durationMs: record.durationMs,
		answerChars: record.answerChars,
		...(record.usage ? { usage: record.usage } : {}),
	};
}

export function buildToolErrorDetails(question: string, attempt: { record: AdvisorCallRecord; error: Error }): AdvisorToolDetails {
	const { record, error } = attempt;
	return {
		question,
		error: error.message,
		callId: record.id,
		outcome: record.outcome,
		durationMs: record.durationMs,
		...(record.model ? { model: record.model } : {}),
		answerChars: record.answerChars,
		...(record.usage ? { usage: record.usage } : {}),
	};
}

export function formatDuration(ms: number): string {
	const value = Math.max(0, ms);
	if (value < 1000) return `${Math.round(value)}ms`;
	if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
	const totalSeconds = Math.round(value / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

export function formatTokens(n: number): string {
	return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export interface CallSummaryInput {
	outcome: AdvisorOutcome;
	model?: string;
	provider?: string;
	modelId?: string;
	durationMs?: number;
	answerChars?: number;
	usage?: AdvisorUsageSummary;
}

export function formatCallSummary(input: CallSummaryInput | AdvisorCallRecord): string {
	const parts: string[] = [input.outcome];
	const model = input.provider && input.modelId ? `${input.provider}/${input.modelId}` : input.model;
	if (model) parts.push(model);
	if (typeof input.durationMs === "number") parts.push(formatDuration(input.durationMs));
	if (input.usage) {
		const tokens: string[] = [];
		if (typeof input.usage.inputTokens === "number") tokens.push(`in ${formatTokens(input.usage.inputTokens)}`);
		if (typeof input.usage.outputTokens === "number") tokens.push(`out ${formatTokens(input.usage.outputTokens)}`);
		if (tokens.length > 0) parts.push(`${tokens.join(" / ")} tok`);
		else if (typeof input.usage.totalTokens === "number") parts.push(`total ${formatTokens(input.usage.totalTokens)} tok`);
	}
	if (typeof input.answerChars === "number") parts.push(`${input.answerChars} chars`);
	return parts.join(" · ");
}

export function shouldRenderEntry(record: Pick<AdvisorCallRecord, "kind" | "outcome">): boolean {
	return record.kind !== "tool" && record.outcome !== "ok";
}
