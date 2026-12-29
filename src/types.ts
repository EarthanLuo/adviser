import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type AutoKind = "auto-final" | "auto-error" | "auto-progress";
export type AdvisorKind = "manual" | "tool" | AutoKind;
export type AdvisorOutcome = "ok" | "ok-suppressed" | "error" | "aborted" | "empty";

export interface AdvisorConfig {
	provider: string;
	model: string;
	thinking: string;
	maxTranscriptChars: number;
	systemPromptAppend: string;
	auto: {
		enabled: boolean;
		reviewFinalAnswer: boolean;
		toolErrorThreshold: number;
		everyNTurns: number;
		maxCallsPerRun: number;
	};
}

export type LoadedConfig = { config: AdvisorConfig; error?: undefined } | { config?: undefined; error: string };

export interface AutoState {
	turns: number;
	calls: number;
	errors: number;
	errorReviewed: boolean;
	finalReviewed: boolean;
}

/** Sufficient to reproduce the policy decision, never the model response. */
export interface AutoEvidence {
	before: AutoState;
	turn: { failures: number; final: boolean; advisorUsed: boolean };
	policy: AdvisorConfig["auto"];
}

export const FAILURE_REASONS = ["rejected", "model", "authentication", "provider", "limit", "timeout"] as const;
export type FailureReason = typeof FAILURE_REASONS[number];

export interface AdvisorUsageSummary {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	costUsd?: number;
}

/** Durable evidence. Text belongs in the original Pi message, not in this receipt. */
export interface AdvisorCallRecord {
	id: string;
	toolCallId?: string;
	timestamp: string;
	kind: AdvisorKind;
	outcome: AdvisorOutcome;
	reason?: FailureReason;
	questionChars: number;
	answerChars: number;
	model?: string;
	durationMs: number;
	usage?: AdvisorUsageSummary;
	auto?: AutoEvidence;
}

export type AdvisorDetails = Omit<AdvisorCallRecord, "id" | "auto"> & { callId: string };
export type AdvisorToolDetails = AdvisorDetails | { outcome: "error"; reason: "rejected" };

export type AdvisorCallAttempt =
	| { record: AdvisorCallRecord; result: AdvisorResult; error?: undefined }
	| { record: AdvisorCallRecord; result?: undefined; error: Error };

export interface AdvisorResult {
	text: string;
	modelLabel: string;
	provider: string;
	modelId: string;
	usage?: unknown;
}

export type AdvisorContextLike = Pick<ExtensionContext, "model" | "modelRegistry" | "thinkingLevel">;
export type FailedToolResult = { toolName?: string; isError?: boolean };
