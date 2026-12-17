import * as path from "node:path";
import { Type } from "typebox";
import { DynamicBorder, getAgentDir, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { AutoAdvisor } from "./src/auto.ts";
import { AdvisorConfigStore } from "./src/config.ts";
import { openAdvisorConfig } from "./src/config-ui.ts";
import { isChildProcess, isMainAgentContext } from "./src/guard.ts";
import { callAdvisor } from "./src/model.ts";
import { buildTranscript, contentText, truncate } from "./src/transcript.ts";
import type { AdvisorMessageDetails, AdvisorToolDetails } from "./src/types.ts";

const AskAdvisorParams = Type.Object({
	question: Type.String({ description: "A focused question for the advisor (decision, bug, architecture, plan review, etc)" }),
	includeConversation: Type.Optional(Type.Boolean({ description: "Include the current conversation transcript as context (default: true)" })),
	context: Type.Optional(Type.String({ description: "Extra context to include, such as code snippets, error messages, or options" })),
	provider: Type.Optional(Type.String({ description: "Provider id override for this call. Defaults to configured provider or active session provider." })),
}, { additionalProperties: false });

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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
	const auto = new AutoAdvisor({
		callAdvisor: (ctx, cfg, opts) => callAdvisor(ctx, cfg, opts, recordUsage),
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
			try {
				if (ctx.hasUI) ctx.ui.setStatus("advisor", "Asking advisor…");
				const result = await callAdvisor(ctx, cfg, {
					question,
					transcript,
					extraContext: params.context,
					kind: "tool",
					signal: signal ?? ctx.signal,
					provider: params.provider,
				}, recordUsage);
				return {
					content: [{ type: "text", text: result.text }],
					details: { question, advice: result.text, model: result.modelLabel } satisfies AdvisorToolDetails,
				};
			} catch (error) {
				const message = errorText(error);
				return {
					content: [{ type: "text", text: `Advisor error: ${message}` }],
					details: { question, error: message } satisfies AdvisorToolDetails,
					isError: true,
				};
			} finally {
				if (ctx.hasUI) ctx.ui.setStatus("advisor", undefined);
			}
		},

		renderCall(args, theme) {
			const question = args.question ? truncate(args.question, 100) : "…";
			const provider = args.provider ? theme.fg("dim", ` [${args.provider}]`) : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("◆ ask_advisor "))}${provider}${theme.fg("muted", question)}`, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as AdvisorToolDetails | undefined;
			if (details?.error) return new Text(theme.fg("error", `Advisor error: ${details.error}`), 0, 0);
			const advice = details?.advice ?? (result.content[0]?.type === "text" ? result.content[0].text : "");
			const header = `${theme.fg("success", "✓ ")}${theme.fg("accent", "Advisor")}${details?.model ? theme.fg("dim", ` (${details.model})`) : ""}`;
			if (!expanded) return new Text(`${header} ${theme.fg("muted", truncate(advice.replace(/\s+/g, " "), 140))}`, 0, 0);
			const question = details?.question ? `\n${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(details.question, 300))}` : "";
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
			try {
				if (ctx.hasUI) ctx.ui.setStatus("advisor", "Asking advisor…");
				const result = await callAdvisor(ctx, cfg, { question, transcript, kind: "manual", provider: providerOverride }, recordUsage);
				pi.sendMessage({
					customType: "advisor",
					content: `Advisor response to the question "${question}":\n\n${result.text}`,
					display: true,
					details: {
						kind: "manual",
						label: "Manual",
						question,
						answer: result.text,
						model: result.modelLabel,
					} satisfies AdvisorMessageDetails,
				}, { triggerTurn: false });
			} catch (error) {
				const message = errorText(error);
				if (ctx.hasUI) ctx.ui.notify(`Advisor error: ${message}`, "error");
				else throw new Error(`Advisor error: ${message}`);
			} finally {
				if (ctx.hasUI) ctx.ui.setStatus("advisor", undefined);
			}
		},
	});

	pi.registerMessageRenderer<AdvisorMessageDetails>("advisor", (message, { expanded }, theme) => {
		const details = message.details;
		const label = details?.label ?? (details?.kind === "manual" ? "Manual" : undefined);
		const title = label ? `Advisor · ${label}` : "Advisor";
		const answer = details?.answer ?? (typeof message.content === "string" ? message.content : contentText(message.content));
		const container = new Container();
		const border = new DynamicBorder((line: string) => theme.fg("accent", line));
		container.addChild(border);
		container.addChild(new Text(`${theme.fg("accent", theme.bold(`◆ ${title}`))}${details?.model ? theme.fg("dim", `  (${details.model})`) : ""}`, 1, 0));
		if (details?.question) {
			container.addChild(new Text(`${theme.fg("dim", "Q: ")}${theme.fg("muted", truncate(details.question, expanded ? 500 : 160))}`, 1, 0));
		}
		container.addChild(new Markdown(answer, 1, 1, getMarkdownTheme()));
		container.addChild(border);
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
		};
	});
}
