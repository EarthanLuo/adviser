import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { KIND_LABELS, finiteNumber, summarizeUsage, type CallSummary } from "./calls.ts";
import { FAILURE_REASONS, type AdvisorKind, type AdvisorOutcome } from "./types.ts";

export interface Receipt extends CallSummary {
	id?: string;
	kind?: AdvisorKind;
	toolCallId?: string;
	timestamp?: string;
	questionChars?: number;
}

const outcomes: readonly AdvisorOutcome[] = ["ok", "ok-suppressed", "aborted", "error", "empty"];

/** Whitelist metadata from both current receipts and legacy records. Never spread historical data. */
export function readReceipt(value: unknown): Receipt {
	const raw = value && typeof value === "object" ? value as Record<string, unknown> : {};
	const usage = raw.usage as Record<string, unknown> | undefined;
	const id = raw.callId ?? raw.id;
	return {
		id: typeof id === "string" && /^adv-[\w-]{1,64}$/.test(id) ? id : undefined,
		kind: typeof raw.kind === "string" && Object.hasOwn(KIND_LABELS, raw.kind) ? raw.kind as AdvisorKind : undefined,
		outcome: outcomes.find((outcome) => raw.outcome === outcome) ?? "unknown",
		reason: FAILURE_REASONS.find((reason) => raw.reason === reason),
		timestamp: typeof raw.timestamp === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw.timestamp) ? raw.timestamp : undefined,
		model: typeof raw.model === "string" && /^[\w.:@+/-]{1,256}$/.test(raw.model) ? raw.model : undefined,
		toolCallId: typeof raw.toolCallId === "string" && raw.toolCallId.length <= 512 ? raw.toolCallId : undefined,
		durationMs: finiteNumber(raw.durationMs),
		questionChars: finiteNumber(raw.questionChars),
		answerChars: finiteNumber(raw.answerChars),
		usage: summarizeUsage({ input: usage?.inputTokens, output: usage?.outputTokens, totalTokens: usage?.totalTokens, cost: { total: usage?.costUsd } }),
	};
}

export interface HistoryRow extends Receipt {
	result: "recorded" | "unknown" | "not expected";
}

/** Join Pi's original results to receipts on this branch. No inference from proximity or legacy injected flags. */
export function readHistory(branch: readonly SessionEntry[]): HistoryRow[] {
	const rows: HistoryRow[] = [];
	const records = new Map<string, HistoryRow>();
	const results: { position: number; receipt: Receipt }[] = [];
	for (const entry of branch) {
		if (entry.type === "custom" && entry.customType === "advisor-call") {
			const receipt = readReceipt(entry.data);
			const silent = receipt.kind && receipt.kind !== "tool" && receipt.outcome !== "ok" && receipt.outcome !== "unknown";
			const row: HistoryRow = { ...receipt, result: silent ? "not expected" : "unknown" };
			rows.push(row);
			if (receipt.id) records.set(receipt.id, row);
			continue;
		}
		let result: Receipt;
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "ask_advisor") {
			result = readReceipt(entry.message.details);
			if (result.toolCallId && result.toolCallId !== entry.message.toolCallId) continue;
			result.kind = "tool";
			result.toolCallId = entry.message.toolCallId;
			if (entry.message.isError && result.outcome === "ok") result.outcome = "error";
		} else if (entry.type === "custom_message" && entry.customType === "advisor") {
			result = readReceipt(entry.details);
			if (!result.kind || result.kind === "tool") continue;
		} else continue;
		if (result.id) results.push({ position: rows.length, receipt: result });
	}
	// A failed appendEntry must not hide a surviving Pi result or move it to the newest position.
	for (const { position, receipt } of results.reverse()) {
		const row = records.get(receipt.id!);
		if (!row) rows.splice(position, 0, { ...receipt, result: "recorded" });
		else if (row.kind === receipt.kind && (!row.toolCallId || row.toolCallId === receipt.toolCallId)) {
			row.result = "recorded";
			if (receipt.outcome !== "unknown" && row.outcome !== receipt.outcome) row.outcome = "unknown";
		}
	}
	return rows.reverse();
}
