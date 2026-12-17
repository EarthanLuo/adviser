export type AdvisorKind = "manual" | "tool" | "auto-final" | "auto-error" | "auto-progress";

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
}

export interface AdvisorMessageDetails {
	kind: AdvisorKind;
	label?: string;
	question?: string;
	answer?: string;
	model?: string;
}

export interface AdvisorToolDetails {
	question: string;
	advice?: string;
	model?: string;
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
