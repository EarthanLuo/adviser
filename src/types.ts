export type AdvisorKind = "manual" | "tool" | "auto-final" | "auto-error" | "auto-progress";

export type AdvisorOutcome = "ok" | "ok-suppressed" | "error" | "aborted" | "empty";

export interface AdvisorUsageSummary {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	costUsd?: number;
}

export interface AdvisorCallRecord {
	id: string;
	timestamp: string;
	kind: AdvisorKind;
	label: string;
	outcome: AdvisorOutcome;
	question: string;
	questionChars: number;
	answer: string;
	answerChars: number;
	model?: string;
	provider?: string;
	modelId?: string;
	durationMs: number;
	usage?: AdvisorUsageSummary;
	error?: string;
	injected: boolean;
}

export type AdvisorCallAttempt =
	| { record: AdvisorCallRecord; result: AdvisorResult; error?: undefined }
	| { record: AdvisorCallRecord; result?: undefined; error: Error };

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

export interface LoadedConfig {
	config: AdvisorConfig;
	error?: string;
}

export interface AdvisorResult {
	text: string;
	modelLabel: string;
	provider?: string;
	modelId?: string;
	usage?: unknown;
}

export interface AdvisorMessageDetails {
	kind: AdvisorKind;
	label?: string;
	callId?: string;
	outcome?: AdvisorOutcome;
	question?: string;
	answer?: string;
	model?: string;
	durationMs?: number;
	answerChars?: number;
	usage?: AdvisorUsageSummary;
}

export interface AdvisorToolDetails {
	question: string;
	advice?: string;
	model?: string;
	callId?: string;
	outcome?: AdvisorOutcome;
	durationMs?: number;
	answerChars?: number;
	usage?: AdvisorUsageSummary;
	error?: string;
}

export interface AdvisorSelection {
	provider: string;
	model: string;
	thinking: string;
}

export interface ModelLike {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	contextWindow?: number;
}

export interface AdvisorContextLike {
	model?: ModelLike;
	thinkingLevel?: string;
	modelRegistry: {
		find(provider: string, modelId: string): ModelLike | undefined;
		getAvailable(): ModelLike[];
		hasConfiguredAuth(model: ModelLike): boolean;
	};
}

export interface FailedToolResult {
	toolName?: string;
	content?: unknown;
	isError?: boolean;
}

export interface TurnEventLike {
	toolResults: FailedToolResult[];
	outcome?: string;
	message?: {
		role?: string;
		content?: unknown;
		stopReason?: string;
	};
	entries: unknown[];
}
