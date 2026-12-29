import { DynamicBorder, getMarkdownTheme, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Key, Markdown, Text, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { formatCallSummary, kindLabel, shouldRenderEntry } from "./calls.ts";
import { readHistory, readReceipt, type Receipt } from "./history.ts";
import { contentText, safeText, truncate } from "./transcript.ts";

function title(r: Receipt, theme: Theme): string {
	const color = r.outcome === "ok" || r.outcome === "ok-suppressed" ? "success" : r.outcome === "error" ? "error" : "warning";
	const label = r.kind ? `Advisor · ${kindLabel(r.kind)}` : "Advisor";
	return `${theme.fg("accent", theme.bold(`◆ ${label}`))} ${theme.fg(color, formatCallSummary(r))}`;
}

function metadata(r: Receipt): string {
	const cost = r.usage?.costUsd;
	return `${r.id ?? "unknown"} · ${r.timestamp ?? "unknown time"} · question ${r.questionChars ?? "unknown"} chars` +
		(cost !== undefined ? ` · $${cost.toFixed(4)}` : "");
}

export function preview(text: unknown, max: number): string {
	return truncate(safeText(text).replace(/\s+/g, " "), max);
}

export function toolResult(details: unknown, content: unknown, expanded: boolean, isError: boolean, theme: Theme): Text {
	const record = readReceipt(details);
	if (isError && (record.outcome === "unknown" || record.outcome === "ok")) record.outcome = "error";
	// The call row already names ask_advisor.
	const lines = [title({ ...record, kind: undefined }, theme)];
	if (expanded && record.id) lines.push(theme.fg("dim", metadata(record)));
	// A legacy provider failure may contain request headers, paths or payload fragments.
	if (record.outcome === "ok" || record.reason === "rejected" || (record.outcome !== "unknown" && record.kind === "tool" && record.toolCallId)) {
		const text = safeText(contentText(content));
		lines.push(expanded ? text : preview(text, 140));
	}
	return new Text(lines.join("\n"), 0, 0);
}

export function registerRenderers(pi: ExtensionAPI): void {
	pi.registerMessageRenderer("advisor", (message, { expanded }, theme) => {
		const record = readReceipt(message.details);
		const card = new Container();
		const border = new DynamicBorder((line) => theme.fg("accent", line));
		card.addChild(border);
		card.addChild(new Text(title(record, theme), 0, 0));
		if (expanded) card.addChild(new Text(theme.fg("dim", metadata(record)), 0, 0));
		card.addChild(new Markdown(safeText(contentText(message.content)), 0, 0, getMarkdownTheme()));
		card.addChild(border);
		return card;
	});
	pi.registerEntryRenderer("advisor-call", (entry, { expanded }, theme) => {
		const record = readReceipt(entry.data);
		if (!record.kind || record.outcome === "unknown" || !shouldRenderEntry({ kind: record.kind, outcome: record.outcome })) return;
		const meta = expanded ? `\n${theme.fg("dim", metadata(record))}` : "";
		return new Text(title(record, theme) + meta, 0, 0);
	});
}

/** A read-only snapshot. No registry, provider or settings access. */
export async function showHistory(ctx: ExtensionCommandContext): Promise<void> {
	const rows = readHistory(ctx.sessionManager.getBranch());
	if (!rows.length) return ctx.ui.notify("No advisor calls on this branch.", "info");
	await ctx.ui.custom<void>((tui, theme, keys, done) => {
		let offset = 0;
		let cachedWidth = 0;
		let lines: string[] = [];
		const page = () => Math.max(1, Math.min(18, tui.terminal.rows - 8));
		return {
			render(width) {
				if (width !== cachedWidth) {
					cachedWidth = width;
					lines = rows.flatMap((row) => [
						...wrapTextWithAnsi(title(row, theme), width),
						...wrapTextWithAnsi(theme.fg("dim", `${metadata(row)} · Pi result: ${row.result}`), width), "",
					]);
				}
				offset = Math.min(offset, Math.max(0, lines.length - page()));
				const end = Math.min(lines.length, offset + page());
				return [
					theme.fg("accent", `Advisor · Call history (${rows.length}) · newest first`),
					...lines.slice(offset, end),
					theme.fg("dim", `↑ ${offset} · ↓ ${lines.length - end} lines · PgUp/PgDn · Esc back`),
				].map((line) => truncateToWidth(line, width));
			},
			invalidate() { cachedWidth = 0; },
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel") || data === "q") return done();
				if (keys.matches(data, "tui.select.up") || data === "k") offset--;
				else if (keys.matches(data, "tui.select.down") || data === "j") offset++;
				else if (matchesKey(data, Key.pageUp)) offset -= page();
				else if (matchesKey(data, Key.pageDown)) offset += page();
				else return;
				offset = Math.max(0, offset);
				tui.requestRender();
			},
		};
	});
}
