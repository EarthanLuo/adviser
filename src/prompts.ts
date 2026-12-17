import { contentText, truncate } from "./transcript.ts";
import type { FailedToolResult } from "./types.ts";

export const BASE_SYSTEM_PROMPT = `You are "Advisor", an independent senior software engineering advisor consulted by another AI coding agent.

You cannot inspect files, run commands, or edit code. Base your advice on the conversation excerpt and question given to you.

Guidelines:
- Lead with a clear recommendation or verdict.
- Be concrete and specific; mention files, functions, commands, or approaches when visible in the provided context.
- Call out risks, wrong assumptions, missing verification, or simpler alternatives.
- Do not repeat the question or pad with generic advice.
- Keep it short (usually under 200 words) unless the question demands detail.
- If asked to review something and nothing significant is wrong, reply with exactly: OK`;

export function buildAdvisorPrompt(question: string, transcript: string, extraContext?: string): string {
	const parts: string[] = [];
	if (transcript.trim()) parts.push(`<conversation_excerpt>\n${transcript}\n</conversation_excerpt>`);
	parts.push(`<question>\n${question}\n</question>`);
	if (extraContext?.trim()) parts.push(`<context>\n${extraContext.trim()}\n</context>`);
	return parts.join("\n\n");
}

export function buildFinalReviewQuestion(lastUserRequest: string, assistantAnswer: string): string {
	return [
		"Review the assistant's final response to the user's latest request below.",
		"If the response is correct, complete, and safe, reply with exactly: OK",
		"Otherwise, list only the concrete problems the assistant must fix (correctness, missing requirements, risky assumptions, verification gaps). Do not praise or restate what is fine. Keep it under 150 words.",
		"",
		"<latest_user_request>",
		lastUserRequest || "(unknown)",
		"</latest_user_request>",
		"",
		"<assistant_response>",
		assistantAnswer || "(empty)",
		"</assistant_response>",
	].join("\n");
}

export function buildErrorQuestion(failedResults: readonly FailedToolResult[]): string {
	const details = failedResults.length > 0
		? failedResults.map((result) => `[${result.toolName ?? "tool"} ERROR]\n${truncate(contentText(result.content), 1500)}`).join("\n\n")
		: "(see conversation excerpt for the failed tool results)";
	return [
		"The agent's tool calls are failing. Analyze the errors and give concrete advice to fix the problem or change approach.",
		"Reply with exactly OK if there is no useful advice.",
		"",
		"<failed_tool_results>",
		details,
		"</failed_tool_results>",
	].join("\n");
}

export function buildProgressQuestion(): string {
	return [
		"Review the agent's progress on the user's request so far.",
		"Identify concrete mistakes, missing considerations, or better next steps.",
		"Reply with exactly OK if progress looks fine.",
	].join("\n");
}
