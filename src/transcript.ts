import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type Conversation = Readonly<ReturnType<ExtensionContext["sessionManager"]["buildSessionProjection"]>["messages"]>;

/** Strip terminal commands, non-printing controls and directional overrides before display. */
export function safeText(text: unknown): string {
	if (typeof text !== "string") return "";
	return stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n");
}

export function truncate(text: string, max: number): string {
	const clean = text.trim();
	return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

function excerpt(message: Conversation[number]): string {
	switch (message.role) {
		// Summaries can quote tool output or conversations from an abandoned branch.
		case "compactionSummary": return "[Earlier conversation summary withheld]";
		case "branchSummary": return "[Branch summary withheld]";
		case "user": return `User: ${truncate(contentText(message.content), 4000)}`;
		case "assistant": {
			const tools = message.content.filter((part) => part.type === "toolCall").map((part) => `-> ${part.name}`);
			return `Assistant: ${[truncate(contentText(message.content), 4000), ...tools].filter(Boolean).join("\n")}`;
		}
		case "toolResult": return `Tool ${message.toolName}: ${message.isError ? "ERROR" : "completed"}`;
		default: return "";
	}
}

/** Use Pi's edited/compacted projection. Never forward raw tool arguments, output, or extension notes. */
export function buildTranscript(messages: Conversation, maxChars: number): string {
	if (maxChars <= 0) return "";
	const chunks: string[] = [];
	let size = 0;
	for (let i = messages.length - 1; i >= 0 && size <= maxChars; i--) {
		const text = safeText(excerpt(messages[i]!)).trim();
		if (!text) continue;
		size += text.length + (chunks.length ? 2 : 0);
		chunks.push(text);
	}
	const transcript = chunks.reverse().join("\n\n");
	if (size <= maxChars) return transcript;
	const marker = "...(earlier transcript truncated)...\n\n";
	return maxChars <= marker.length ? transcript.slice(-maxChars) : marker + transcript.slice(marker.length - maxChars);
}

export function getLastUserRequest(messages: Conversation): string {
	const request = messages.findLast((message) => message.role === "user");
	return request ? contentText(request.content).trim() : "";
}

export function isOkReply(text: string): boolean {
	return text.trim().replace(/[.!。]+$/, "").toLowerCase() === "ok";
}
