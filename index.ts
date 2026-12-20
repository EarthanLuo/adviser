import * as path from "node:path";
import { Type } from "typebox";
import { DynamicBorder, getAgentDir, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Key, Markdown, Text, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { AutoAdvisor } from "./src/auto.ts";
import {
	buildToolErrorDetails,
	buildToolSuccessDetails,
	executeAdvisorCall,
	formatCallSummary,
	formatDuration,
	formatTokens,
	kindLabel,
	shouldRenderEntry,
} from "./src/calls.ts";
import { AdvisorConfigStore, clampInt } from "./src/config.ts";
import { openAdvisorConfig } from "./src/config-ui.ts";
import { isChildProcess, isMainAgentContext } from "./src/guard.ts";
import { callAdvisor, type CallAdvisorOptions } from "./src/model.ts";
import { buildTranscript, contentText, truncate } from "./src/transcript.ts";
import type {
	AdvisorCallAttempt,
	AdvisorCallRecord,
	AdvisorConfig,
	AdvisorMessageDetails,
	AdvisorOutcome,
	AdvisorToolDetails,
} from "./src/types.ts";

const AskAdvisorParams = Type.Object({
	question: Type.String({ description: "A focused question for the advisor (decision, bug, architecture, plan review, etc)" }),
	includeConversation: Type.Optional(Type.Boolean({ description: "Include the current conversation transcript as context (default: true)" })),
	context: Type.Optional(Type.String({ description: "Extra context to include, such as code snippets, error messages, or options" })),
	provider: Type.Optional(Type.String({ description: "Provider id override for this call. Defaults to configured provider or active session provider." })),
}, { additionalProperties: false });

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function outcomeGlyph(outcome: AdvisorOutcome): string {
	switch (outcome) {
		case "ok":
		case "ok-suppressed":
			return "✓";
		case "aborted":
			return "◼";
		case "empty":
			return "∅";
		case "error":
			return "✗";
	}
}

function outcomeColor(outcome: AdvisorOutcome): "success" | "error" | "warning" {
	if (outcome === "error") return "error";
	if (outcome === "aborted" || outcome === "empty") return "warning";
	return "success";
}

function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export default function advisorExtension(pi: ExtensionAPI): void {
	// Child/subagent processes must not silently run or expose the advisor.
	if (isChildProcess()) return;

	const store = new AdvisorConfigStore(path.join(getAgentDir(), "advisor.json"));
	let configErrorNotified = false;
	const recordUsage = (record: { kind: string; provider: string; model: string; usage: unknown; note: string }): void => {
		try {
			pi.appendUsage(record as never);
		} catch {
			// Usage accounting is best-effort.
		}
	};
	const callAdvisorTracked = (ctx: any, cfg: AdvisorConfig, opts: CallAdvisorOptions): Promise<AdvisorCallAttempt> =>
		executeAdvisorCall(ctx, cfg, opts, {
			callAdvisor: (callCtx, callCfg, callOpts) => callAdvisor(callCtx, callCfg, callOpts, recordUsage),
			setStatus: ctx.hasUI ? (text) => ctx.ui.setStatus("advisor", text) : undefined,
			appendRecord: (record) => pi.appendEntry("advisor-call", record),
		});
	const auto = new AutoAdvisor({
		callAdvisor: (ctx, cfg, opts) => callAdvisorTracked(ctx, cfg, opts),
	});

	pi.on("session_start", async (_event, ctx) => {
		if (!isMainAgentContext(ctx)) return;
		auto.resetRun();
		const loaded = store.get();
		if (loaded.error && ctx.hasUI && !configErrorNotified) {
			configErrorNotified = true;
			ctx.ui.notify(`Advisor config: ${loaded.error}`, "warning");
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (!isMainAgentContext(ctx)) return;
		if (event.messageType === "user") auto.resetRun();
	});

	pi.on("turn_end", async (event, ctx) => {
		if (!isMainAgentContext(ctx)) return undefined;
		const { config } = store.get();
		return auto.onTurnEnd(event as never, ctx as never, config);
	});

	pi.registerCommand("advisor-config", {
		description: "Pick the advisor model and thinking level in an interactive TUI selector",
		handler: async (_args, ctx) => {
			if (!isMainAgentContext(ctx)) {
				if (ctx.hasUI) ctx.ui.notify("/advisor-config is available only in the main session", "error");
				return;
			}
			await openAdvisorConfig(ctx, store);
		},
	});

	pi.registerTool({
		name: "ask_advisor",
		label: "Ask Advisor",
		description: [
			"Ask an independent advisor model for a second opinion on a decision, architecture question, tricky bug, or plan.",
			"The advisor sees the current conversation transcript (unless includeConversation is false) and cannot use tools.",
			"Set the optional provider parameter to use a specific provider for this call; otherwise the configured or session provider is used.",
			"Use when you are unsure about an approach, stuck, or want a critical review before committing to work.",
		].join(" "),
		promptSnippet: "Ask an independent advisor model for a second opinion on a decision, bug, or plan",
		promptGuidelines: [
			"Use ask_advisor sparingly: only after repeated failures/stuck attempts or when a genuine second opinion is needed on architecture, a tricky bug, or a risky plan before committing; do not call it routinely. Ask one focused question. Pass its optional provider parameter only when the user asks for a specific provider or the default is unsuitable.",
		],
		executionMode: "sequential",
		parameters: AskAdvisorParams,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (!isMainAgentContext(ctx)) {
				return {
					content: [{ type: "text", text: "Advisor error: ask_advisor is available only to the main agent session." }],
					details: { question: params.question ?? "", error: "main agent only" } satisfies AdvisorToolDetails,
					isError: true,
				};
			}
			const question = params.question?.trim();
			if (!question) {
				return {
					content: [{ type: "text", text: "Advisor error: question is required." }],
					details: { question: "", error: "question is required" } satisfies AdvisorToolDetails,
					isError: true,
				};
			}
			const { config: cfg } = store.get();
			const transcript = params.includeConversation === false ? "" : buildTranscript(ctx.sessionManager.getBranch(), cfg.maxTranscriptChars);
			const attempt = await callAdvisorTracked(ctx, cfg, {
				question,
				transcript,
				extraContext: params.context,
				kind: "tool",
				signal: signal ?? ctx.signal,
				provider: params.provider,
			});
			if (attempt.error !== undefined) {
				return {
					content: [{ type: "text", text: `Advisor error: ${errorText(attempt.error)}` }],
					details: buildToolErrorDetails(question, attempt),
					isError: true,
				};
			}
			return {
				content: [{ type: "text", text: attempt.result.text }],
				details: buildToolSuccessDetails(question, attempt),
			};
		},

		renderCall(args, theme) {
			const question = args.question ? truncate(args.question, 100) : "…";
			const provider = args.provider ? theme.fg("dim", ` [${args.provider}]`) : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("◆ ask_advisor "))}${provider}${theme.fg("muted", question)}`, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as AdvisorToolDetails | undefined;
			const summary = formatCallSummary({
				outcome: details?.outcome ?? (details?.error ? "error" : "ok"),
				model: details?.model,
				durationMs: details?.durationMs,
				answerChars: details?.answerChars,
				usage: details?.usage,
			});
			if (details?.error) {
				const outcome = details.outcome ?? "error";
				const header = `${theme.fg(outcomeColor(outcome), `${outcomeGlyph(outcome)} `)}${theme.fg("accent", "Advisor")}${theme.fg("dim", ` · ${summary}`)}`;
				if (!expanded) return new Text(`${header} ${theme.fg("error", truncate(oneLine(details.error), 140))}`, 0, 0);
				const question = details.question ? `\n${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(details.question, 4000))}` : "";
				return new Text(`${header}${question}\n${theme.fg("error", `Advisor error: ${details.error}`)}`, 0, 0);
			}
			const advice = details?.advice ?? (result.content[0]?.type === "text" ? result.content[0].text : "");
			const header = `${theme.fg("success", "✓ ")}${theme.fg("accent", "Advisor")}${theme.fg("dim", ` · ${summary}`)}`;
			if (!expanded) return new Text(`${header} ${theme.fg("muted", truncate(oneLine(advice), 140))}`, 0, 0);
			const question = details?.question ? `\n${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(details.question, 4000))}` : "";
			return new Text(`${header}${question}\n${advice}`, 0, 0);
		},
	});

	pi.registerCommand("advisor", {
		description: "Ask the advisor for a second opinion using the current conversation context (options: --provider <id>, --config)",
		handler: async (args, ctx) => {
			if (!isMainAgentContext(ctx)) {
				if (ctx.hasUI) ctx.ui.notify("/advisor is available only in the main session", "error");
				return;
			}
			const { config: cfg } = store.get();
			let rawArgs = args.trim();
			if (rawArgs === "config" || rawArgs === "--config") {
				await openAdvisorConfig(ctx, store);
				return;
			}
			let providerOverride: string | undefined;
			const match = rawArgs.match(/^--provider(?:=|\s+)(\S+)(?:\s+([\s\S]*))?$/);
			if (match) {
				providerOverride = match[1];
				rawArgs = (match[2] ?? "").trim();
			}
			let question = rawArgs;
			if (!question) {
				if (!ctx.hasUI) throw new Error("Usage: /advisor [--provider <id>] <question>");
				const input = await ctx.ui.input("Ask Advisor", "Your question for the advisor...");
				if (!input?.trim()) return;
				question = input.trim();
			}
			const transcript = buildTranscript(ctx.sessionManager.getBranch(), cfg.maxTranscriptChars);
			const attempt = await callAdvisorTracked(ctx, cfg, { question, transcript, kind: "manual", provider: providerOverride });
			if (attempt.error !== undefined) {
				const message = errorText(attempt.error);
				if (ctx.hasUI) ctx.ui.notify(`Advisor error: ${message}`, "error");
				else throw new Error(`Advisor error: ${message}`);
				return;
			}
			const record = attempt.record;
			pi.sendMessage({
				customType: "advisor",
				content: `Advisor response to the question "${question}":\n\n${attempt.result.text}`,
				display: true,
				details: {
					kind: "manual",
					label: kindLabel("manual"),
					callId: record.id,
					outcome: record.outcome,
					question,
					answer: attempt.result.text,
					model: attempt.result.modelLabel,
					durationMs: record.durationMs,
					answerChars: record.answerChars,
					...(record.usage ? { usage: record.usage } : {}),
				} satisfies AdvisorMessageDetails,
			}, { triggerTurn: false });
		},
	});

	pi.registerMessageRenderer<AdvisorMessageDetails>("advisor", (message, { expanded }, theme) => {
		const details = message.details;
		const label = details?.label ?? (details?.kind === "manual" ? "Manual" : undefined);
		const title = label ? `Advisor · ${label}` : "Advisor";
		const answer = details?.answer ?? (typeof message.content === "string" ? message.content : contentText(message.content));
		const summary = details
			? formatCallSummary({
				outcome: details.outcome ?? "ok",
				model: details.model,
				durationMs: details.durationMs,
				answerChars: details.answerChars,
				usage: details.usage,
			})
			: undefined;
		const container = new Container();
		const border = new DynamicBorder((line: string) => theme.fg("accent", line));
		container.addChild(border);
		container.addChild(new Text(`${theme.fg("accent", theme.bold(`◆ ${title}`))}${summary ? theme.fg("dim", `  ${summary}`) : ""}`, 1, 0));
		if (details?.question) {
			container.addChild(new Text(`${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(details.question, expanded ? 4000 : 160))}`, 1, 0));
		}
		container.addChild(new Markdown(answer, 1, 1, getMarkdownTheme()));
		container.addChild(border);
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
		};
	});

	pi.registerEntryRenderer<AdvisorCallRecord>("advisor-call", (entry, { expanded }, theme) => {
		const record = entry.data;
		if (!record || !shouldRenderEntry(record)) return undefined;
		const glyph = outcomeGlyph(record.outcome);
		const color = outcomeColor(record.outcome);
		const summary = formatCallSummary(record);
		const title = `${theme.fg("accent", theme.bold(`◆ ${record.label}`))} ${theme.fg("dim", record.id)} ${theme.fg(color, `${glyph} ${summary}`)}`;
		if (!expanded) {
			const lines: string[] = [title];
			if (record.question) lines.push(`${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(oneLine(record.question), 120))}`);
			if (record.error) lines.push(theme.fg("error", `Error: ${truncate(oneLine(record.error), 160)}`));
			else if (record.answer) lines.push(`${theme.fg("dim", "A: ")}${theme.fg("muted", truncate(oneLine(record.answer), 160))}`);
			return new Text(lines.join("\n"), 0, 0);
		}
		const container = new Container();
		const border = new DynamicBorder((line: string) => theme.fg("accent", line));
		container.addChild(border);
		container.addChild(new Text(title, 1, 0));
		const meta: string[] = [
			`Kind: ${kindLabel(record.kind)}`,
			`Outcome: ${record.outcome}`,
			`Model: ${record.provider && record.modelId ? `${record.provider}/${record.modelId}` : record.model ?? "unknown"}`,
			`Duration: ${formatDuration(record.durationMs)}`,
			`Question: ${record.questionChars} chars`,
			`Answer: ${record.answerChars} chars`,
			`Injected: ${record.injected ? "yes" : "no"}`,
			`Call: ${record.id}`,
			`Time: ${record.timestamp}`,
		];
		if (record.usage) {
			const usageParts: string[] = [];
			if (record.usage.inputTokens !== undefined) usageParts.push(`in ${formatTokens(record.usage.inputTokens)}`);
			if (record.usage.outputTokens !== undefined) usageParts.push(`out ${formatTokens(record.usage.outputTokens)}`);
			if (record.usage.totalTokens !== undefined) usageParts.push(`total ${formatTokens(record.usage.totalTokens)}`);
			if (record.usage.costUsd !== undefined) usageParts.push(`$${record.usage.costUsd.toFixed(4)}`);
			if (usageParts.length > 0) meta.push(`Usage: ${usageParts.join(" / ")}`);
		}
		container.addChild(new Text(theme.fg("dim", meta.join(" · ")), 1, 0));
		if (record.question) {
			container.addChild(new Text(theme.fg("dim", "Q:"), 1, 0));
			container.addChild(new Text(theme.fg("muted", record.question), 1, 0));
		}
		if (record.error) container.addChild(new Text(theme.fg("error", `Error: ${record.error}`), 1, 0));
		if (record.answer) {
			container.addChild(new Text(theme.fg("dim", "A:"), 1, 0));
			container.addChild(new Markdown(record.answer, 1, 1, getMarkdownTheme()));
		}
		container.addChild(border);
		return container;
	});

	pi.registerCommand("advisor-log", {
		description: "Show recent advisor call records (default 10, max 50)",
		handler: async (args, ctx) => {
			if (!isMainAgentContext(ctx) || ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("/advisor-log is available only in the main interactive session", "error");
				return;
			}
			const count = clampInt(args.trim(), 1, 50, 10);
			const records: AdvisorCallRecord[] = [];
			for (const entry of ctx.sessionManager.getBranch()) {
				const custom = entry as { type?: string; customType?: string; data?: unknown };
				if (custom.type !== "custom" || custom.customType !== "advisor-call" || !custom.data || typeof custom.data !== "object") continue;
				records.push(custom.data as AdvisorCallRecord);
			}
			const recent = records.slice(-count);
			if (recent.length === 0) {
				ctx.ui.notify("No advisor calls recorded in this session yet.", "info");
				return;
			}
			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				let scroll = 0;
				let cachedWidth: number | undefined;
				let cachedLines: string[] | undefined;
				let contentCount = 0;
				const resetCache = (): void => {
					cachedWidth = undefined;
					cachedLines = undefined;
				};
				const refresh = (): void => {
					resetCache();
					tui.requestRender();
				};
				const visibleRows = (): number => {
					const rows = typeof tui.terminal?.rows === "number" && tui.terminal.rows > 0 ? tui.terminal.rows : 32;
					return Math.max(4, Math.min(18, Math.floor(rows * 0.7) - 4));
				};
				const contentForWidth = (width: number): string[] => {
					const lines: string[] = [];
					for (const record of recent) {
						const glyph = outcomeGlyph(record.outcome);
						const color = outcomeColor(record.outcome);
						lines.push(` ${theme.fg("accent", theme.bold(`${glyph} ${record.label}`))} ${theme.fg("dim", record.id)} ${theme.fg(color, formatCallSummary(record))}`);
						if (record.question) lines.push(`   ${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(oneLine(record.question), 160))}`);
						if (record.error) lines.push(`   ${theme.fg("error", `Error: ${truncate(oneLine(record.error), 180)}`)}`);
						else if (record.answer) lines.push(`   ${theme.fg("dim", "A: ")}${theme.fg("muted", truncate(oneLine(record.answer), 180))}`);
						lines.push("");
					}
					return lines.map((line) => truncateToWidth(line, width, "…"));
				};
				function render(width: number): string[] {
					const renderWidth = Math.max(1, width);
					if (cachedLines && cachedWidth === renderWidth) return cachedLines;
					const content = contentForWidth(renderWidth);
					contentCount = content.length;
					const visible = visibleRows();
					const maxScroll = Math.max(0, contentCount - visible);
					if (scroll > maxScroll) scroll = maxScroll;
					const rule = theme.fg("borderMuted", "─".repeat(renderWidth));
					const lines: string[] = [rule, truncateToWidth(` ${theme.fg("accent", theme.bold(`◆ Advisor Call Log (${recent.length})`))}`, renderWidth, "…")];
					lines.push(truncateToWidth(theme.fg("dim", " Newest at the bottom · all calls including hidden tool/ok records"), renderWidth, "…"));
					lines.push("");
					if (scroll > 0) lines.push(truncateToWidth(theme.fg("dim", ` ↑ ${scroll} more`), renderWidth, "…"));
					for (let index = scroll; index < Math.min(contentCount, scroll + visible); index++) lines.push(content[index]!);
					if (scroll + visible < contentCount) lines.push(truncateToWidth(theme.fg("dim", ` ↓ ${contentCount - scroll - visible} more`), renderWidth, "…"));
					lines.push("");
					lines.push(truncateToWidth(theme.fg("dim", " ↑↓/jk scroll · PgUp/PgDn page · Esc close"), renderWidth, "…"));
					lines.push(rule);
					cachedWidth = renderWidth;
					cachedLines = lines;
					return cachedLines;
				}
				function handleInput(data: string): void {
					const page = 10;
					if (matchesKey(data, Key.escape) || data === "q") {
						done(undefined);
						return;
					}
					if (matchesKey(data, Key.up) || data === "k") {
						scroll = Math.max(0, scroll - 1);
						refresh();
						return;
					}
					if (matchesKey(data, Key.down) || data === "j") {
						scroll = Math.min(Math.max(0, contentCount - visibleRows()), scroll + 1);
						refresh();
						return;
					}
					if (matchesKey(data, Key.pageUp)) {
						scroll = Math.max(0, scroll - page);
						refresh();
						return;
					}
					if (matchesKey(data, Key.pageDown)) {
						scroll = Math.min(Math.max(0, contentCount - visibleRows()), scroll + page);
						refresh();
					}
				}
				return { render, invalidate: resetCache, handleInput };
			}, { overlay: true, overlayOptions: { width: "85%", maxHeight: "80%", anchor: "center", margin: 1 } });
		},
	});
}
