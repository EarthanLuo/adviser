import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && (block as { type?: string }).type === "text" && typeof (block as { text?: unknown }).text === "string") {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

export function truncate(text: string, max: number): string {
	const clean = text.trim();
	return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

export function buildTranscript(entries: readonly SessionEntry[], maxChars: number): string {
	const chunks: string[] = [];
	for (const entry of entries) {
		if (entry.type === "compaction") {
			chunks.push(`[Earlier conversation summary]\n${entry.summary}`);
			continue;
		}
		if (entry.type === "branch_summary") {
			const summary = (entry as { summary?: string }).summary;
			if (summary) chunks.push(`[Branch summary]\n${summary}`);
			continue;
		}
		if (entry.type === "custom_message") {
			const text = contentText(entry.content).trim();
			if (text) chunks.push(`[${entry.customType || "note"}]\n${truncate(text, 2000)}`);
			continue;
		}
		if (entry.type !== "message") continue;
		const message = entry.message as { role?: string; content?: unknown; toolName?: string; isError?: boolean; customType?: string };
		const text = contentText(message.content).trim();
		if (message.role === "user") {
			if (text) chunks.push(`User: ${truncate(text, 4000)}`);
			continue;
		}
		if (message.role === "assistant") {
			const toolCalls: string[] = [];
			if (Array.isArray(message.content)) {
				for (const part of message.content) {
					const block = part as { type?: string; name?: string; arguments?: unknown };
					if (block?.type !== "toolCall" || typeof block.name !== "string") continue;
					let args = "{}";
					try {
						args = JSON.stringify(block.arguments ?? {});
					} catch {
						// Keep fallback empty args for circular values.
					}
					toolCalls.push(`-> ${block.name}(${truncate(args, 400)})`);
				}
			}
			const body = [text ? truncate(text, 4000) : "", toolCalls.length ? toolCalls.join("\n") : ""].filter(Boolean).join("\n");
			if (body) chunks.push(`Assistant: ${body}`);
			continue;
		}
		if (message.role === "toolResult") {
			const isError = message.isError === true;
			chunks.push(`Tool ${message.toolName ?? "tool"}${isError ? " ERROR" : ""}: ${truncate(text || "(no output)", isError ? 1500 : 500)}`);
			continue;
		}
		if (message.role === "custom" && text) chunks.push(`[${message.customType ?? "note"}]\n${truncate(text, 1500)}`);
	}
	const transcript = chunks.join("\n\n").trim();
	if (transcript.length <= maxChars) return transcript;
	return `...(earlier transcript truncated)...\n\n${transcript.slice(transcript.length - maxChars)}`;
}

export function getLastUserRequest(entries: readonly SessionEntry[]): string {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const message = entry.message as { role?: string; content?: unknown };
		if (message.role !== "user") continue;
		const text = contentText(message.content).trim();
		if (text) return text;
	}
	return "";
}

export function messageHasToolCalls(message: unknown): boolean {
	const content = (message as { content?: unknown })?.content;
	return Array.isArray(content) && content.some((part) => (part as { type?: string })?.type === "toolCall");
}

export function isOkReply(text: string): boolean {
	return text.trim().replace(/[.!。]+$/, "").toLowerCase() === "ok";
}
