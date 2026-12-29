import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AdvisorCallError, MAX_CONTEXT, MAX_QUESTION, type CallAdvisorOptions } from "./model.ts";
import { buildTranscript, isOkReply, safeText, type Conversation } from "./transcript.ts";
import type {
	AdvisorCallAttempt, AdvisorCallRecord, AdvisorConfig, AdvisorDetails, AdvisorKind, AdvisorOutcome,
	AdvisorResult, AdvisorUsageSummary, AutoEvidence,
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

export function createCallId(): string {
	return `adv-${randomUUID().slice(0, 18)}`;
}

export function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function summarizeUsage(raw: unknown): AdvisorUsageSummary | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const usage = raw as Record<string, unknown>;
	const cost = usage.cost as { total?: unknown } | undefined;
	const summary: AdvisorUsageSummary = {};
	const input = finiteNumber(usage.input);
	const output = finiteNumber(usage.output);
	const total = finiteNumber(usage.totalTokens);
	const usd = finiteNumber(cost?.total);
	if (input !== undefined) summary.inputTokens = input;
	if (output !== undefined) summary.outputTokens = output;
	if (total !== undefined) summary.totalTokens = total;
	if (usd !== undefined) summary.costUsd = usd;
	return Object.keys(summary).length ? summary : undefined;
}

export function classifyOutcome(input: { text?: string; suppressOk?: boolean; error?: unknown; signalAborted?: boolean }): AdvisorOutcome {
	const { text, suppressOk, error, signalAborted } = input;
	if (signalAborted || (error instanceof Error && error.name === "AbortError")) return "aborted";
	if (error instanceof AdvisorCallError) return error.outcome;
	if (error !== undefined) return "error";
	if (!text?.trim()) return "empty";
	return suppressOk && isOkReply(text) ? "ok-suppressed" : "ok";
}

export function buildCallRecord(input: {
	id: string; timestamp: string; kind: AdvisorKind; outcome: AdvisorOutcome; question: string; answer?: string;
	durationMs: number; model?: string; usage?: unknown; toolCallId?: string; auto?: AutoEvidence; reason?: AdvisorCallRecord["reason"];
}): AdvisorCallRecord {
	const usage = summarizeUsage(input.usage);
	return {
		id: input.id,
		timestamp: input.timestamp,
		kind: input.kind,
		outcome: input.outcome,
		...(input.reason ? { reason: input.reason } : {}),
		questionChars: input.question.trim().length,
		answerChars: input.answer?.trim().length ?? 0,
		durationMs: Math.max(0, Math.round(input.durationMs)),
		...(input.toolCallId && input.toolCallId.length <= 512 ? { toolCallId: input.toolCallId } : {}),
		...(input.model ? { model: safeText(input.model).slice(0, 256) } : {}),
		...(usage ? { usage } : {}),
		...(input.auto ? { auto: input.auto } : {}),
	};
}

export function detailsFor({ id, auto: _auto, ...metadata }: AdvisorCallRecord): AdvisorDetails {
	return { callId: id, ...metadata };
}

export function advisorMessage(attempt: { record: AdvisorCallRecord; result: AdvisorResult }, intro: string, instruction?: string) {
	return {
		type: "custom_message" as const,
		customType: "advisor",
		content: [intro, attempt.result.text, instruction].filter(Boolean).join("\n\n"),
		display: true,
		details: detailsFor(attempt.record),
	};
}

interface AdvisorRequest extends Omit<CallAdvisorOptions, "transcript"> {
	includeConversation?: boolean;
	conversation?: Conversation;
}

export type Ask = (ctx: ExtensionContext, cfg: AdvisorConfig, request: AdvisorRequest) => Promise<AdvisorCallAttempt>;

/** Validate before reading the projection. Pi tool_call handlers may change already validated arguments. */
export function prepareCall(ctx: ExtensionContext, cfg: AdvisorConfig, request: AdvisorRequest, owner: AbortSignal): CallAdvisorOptions {
	const { conversation, includeConversation, signal, ...options } = request;
	const question = safeText(options.question).trim();
	if (!question || question.length > MAX_QUESTION) throw new AdvisorCallError("error", `Provide a question of 1–${MAX_QUESTION} characters.`);
	if (options.extraContext !== undefined && (typeof options.extraContext !== "string" || options.extraContext.length > MAX_CONTEXT)) {
		throw new AdvisorCallError("error", `Context must be text of at most ${MAX_CONTEXT} characters.`);
	}
	if (includeConversation !== undefined && typeof includeConversation !== "boolean") throw new AdvisorCallError("error", "Expected a boolean includeConversation.");
	if (options.provider !== undefined && (typeof options.provider !== "string" || !/^[^\s/\x00-\x1f\x7f]{1,128}$/.test(options.provider))) {
		throw new AdvisorCallError("error", "Expected a provider id.");
	}
	const signals = [owner, signal, ctx.signal].filter((value): value is AbortSignal => !!value);
	const combined = AbortSignal.any(signals);
	const transcript = includeConversation === false || combined.aborted ? ""
		: buildTranscript(conversation ?? ctx.sessionManager.buildSessionProjection().messages, cfg.maxTranscriptChars);
	return { ...options, question, transcript, signal: combined };
}

export interface AdvisorCallExecutionDeps {
	callAdvisor: (ctx: ExtensionContext, cfg: AdvisorConfig, opts: CallAdvisorOptions) => Promise<AdvisorResult>;
	setStatus?: (text: string | undefined) => void;
	appendRecord?: (record: AdvisorCallRecord) => void;
	now?: () => number;
	nextId?: () => string;
	timeoutMs?: number;
}

/** Stop waiting even when a provider ignores cancellation. The transport also checks the signal before accounting. */
async function request(
	ctx: ExtensionContext, cfg: AdvisorConfig, opts: CallAdvisorOptions, deps: AdvisorCallExecutionDeps,
): Promise<AdvisorResult> {
	const deadline = new AbortController();
	const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
	const timeout = setTimeout(() => deadline.abort(), deps.timeoutMs ?? 90_000);
	let cancel!: () => void;
	try {
		signal.throwIfAborted();
		const cancelled = new Promise<never>((_, reject) => {
			cancel = () => reject(deadline.signal.aborted
				? new AdvisorCallError("error", "Advisor timed out; provider completion is unknown.", "timeout")
				: new AdvisorCallError("aborted", "Advisor call was aborted."));
			signal.addEventListener("abort", cancel, { once: true });
		});
		return await Promise.race([deps.callAdvisor(ctx, cfg, { ...opts, signal }), cancelled]);
	} finally {
		clearTimeout(timeout);
		if (cancel) signal.removeEventListener("abort", cancel);
	}
}

/** All entry points produce exactly one outcome. A receipt is not proof of delivery. */
export async function executeAdvisorCall(
	ctx: ExtensionContext, cfg: AdvisorConfig, opts: CallAdvisorOptions, deps: AdvisorCallExecutionDeps,
): Promise<AdvisorCallAttempt> {
	const id = (deps.nextId ?? createCallId)();
	const now = deps.now ?? Date.now;
	const startedAt = now();
	const status = (text: string | undefined): void => {
		try { deps.setStatus?.(text); } catch { /* Optional UI. */ }
	};
	const automatic = opts.kind.startsWith("auto-");
	status(`${id} · ${automatic ? "reviewing" : "asking"}…`);
	let result: AdvisorResult | undefined;
	let failure: AdvisorCallError | undefined;
	try {
		result = await request(ctx, cfg, opts, deps);
		if (!result.text.trim()) throw new AdvisorCallError("empty", "Advisor returned an empty response.");
	} catch (error) {
		if (opts.signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
			failure = new AdvisorCallError("aborted", "Advisor call was aborted.");
		} else {
			failure = error instanceof AdvisorCallError ? error : new AdvisorCallError("error", "Advisor request failed. Check model and authentication.", "provider");
		}
	} finally {
		status(undefined);
	}
	const outcome = classifyOutcome({ text: result?.text, suppressOk: automatic, error: failure });
	const record = buildCallRecord({
		id, timestamp: new Date(startedAt).toISOString(), kind: opts.kind, toolCallId: opts.toolCallId, auto: opts.auto,
		question: opts.question, outcome, answer: result?.text, durationMs: now() - startedAt,
		model: result?.modelLabel ?? failure?.model, usage: result?.usage ?? failure?.usage, reason: failure?.reason,
	});
	try { deps.appendRecord?.(record); } catch { /* Pi may already have accepted the write. Never retry. */ }
	if (failure || !result) return { record, error: failure ?? new Error("Advisor call failed.") };
	return { record, result };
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

export type CallSummary = { outcome: AdvisorOutcome | "unknown" } & Partial<Pick<AdvisorCallRecord, "model" | "durationMs" | "answerChars" | "usage" | "reason">>;

export function formatCallSummary(input: CallSummary): string {
	const parts: string[] = [input.outcome];
	if (input.reason) parts.push(input.reason);
	if (input.model) parts.push(input.model);
	if (input.durationMs !== undefined) parts.push(formatDuration(input.durationMs));
	if (input.usage) {
		const tokens: string[] = [];
		if (input.usage.inputTokens !== undefined) tokens.push(`in ${formatTokens(input.usage.inputTokens)}`);
		if (input.usage.outputTokens !== undefined) tokens.push(`out ${formatTokens(input.usage.outputTokens)}`);
		if (tokens.length > 0) parts.push(`${tokens.join(" / ")} tok`);
		else if (input.usage.totalTokens !== undefined) parts.push(`total ${formatTokens(input.usage.totalTokens)} tok`);
	}
	if (input.answerChars !== undefined) parts.push(`${input.answerChars} chars`);
	return parts.join(" · ");
}

export function shouldRenderEntry(record: Pick<AdvisorCallRecord, "kind" | "outcome">): boolean {
	return record.kind !== "tool" && record.outcome !== "ok";
}
