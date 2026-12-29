import { join } from "node:path";
import { Type, type Static } from "typebox";
import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { AutoAdvisor } from "./src/auto.ts";
import { advisorMessage, detailsFor, executeAdvisorCall, prepareCall, type Ask } from "./src/calls.ts";
import { AdvisorConfigStore } from "./src/config.ts";
import { configuredModel, openAdvisorConfig } from "./src/config-ui.ts";
import { isChildProcess, isMainAgentContext } from "./src/guard.ts";
import { AdvisorCallError, callAdvisor, MAX_CONTEXT, MAX_QUESTION } from "./src/model.ts";
import { safeText } from "./src/transcript.ts";
import { preview, registerRenderers, showHistory, toolResult } from "./src/ui.ts";
import type { AdvisorToolDetails } from "./src/types.ts";

const AskAdvisorParams = Type.Object({
	question: Type.String({ minLength: 1, maxLength: MAX_QUESTION, description: "One focused question for the advisor" }),
	includeConversation: Type.Optional(Type.Boolean({ description: "Include a bounded conversation excerpt (default true)" })),
	context: Type.Optional(Type.String({ maxLength: MAX_CONTEXT, description: "Additional non-sensitive context" })),
	provider: Type.Optional(Type.String({ minLength: 1, maxLength: 128, description: "Explicit provider id for this call only" })),
}, { additionalProperties: false });
export type AskAdvisorInput = Static<typeof AskAdvisorParams>;

async function manualRequest(ctx: ExtensionCommandContext, store: AdvisorConfigStore, signal: AbortSignal) {
	while (!signal.aborted && isMainAgentContext(ctx)) {
		const { config, error } = store.get();
		if (!config) throw new AdvisorCallError("error", error);
		const standard = `Default · ${safeText(configuredModel(config, ctx))}`;
		const choice = await ctx.ui.select("Ask · include conversation excerpt", [standard, "Choose provider for this call"], { signal });
		if (!choice) return;
		const override = choice === "Choose provider for this call";
		if (!override && choice !== standard) return;
		do {
			let provider: string | undefined;
			if (override) {
				const providers = [...new Set(ctx.modelRegistry.getAvailable().map((model) => model.provider))]
					.filter((id) => safeText(id) === id && /^[^\s/]{1,128}$/.test(id));
				if (!providers.length) {
					ctx.ui.notify("No available advisor providers.", "warning");
					break;
				}
				provider = await ctx.ui.select("Provider · this call only", providers, { signal });
				if (!provider || !providers.includes(provider)) break;
			}
			const question = await ctx.ui.input("Ask Advisor", "Your question…", { signal });
			if (question?.trim()) {
				const latest = store.get();
				if (!latest.config || latest.config.provider !== config.provider || latest.config.model !== config.model) {
					throw new AdvisorCallError("error", "Advisor settings changed or invalid. Reopen /advisor before sending.");
				}
				return { question, provider, config: latest.config };
			}
		} while (override && !signal.aborted);
	}
}

function diagnostic(error: unknown): string {
	return error instanceof AdvisorCallError ? error.message : "Advisor unavailable. Check configuration and model access.";
}

export default function advisorExtension(pi: ExtensionAPI): void {
	if (isChildProcess()) return;
	const store = new AdvisorConfigStore(join(getAgentDir(), "advisor.json"));
	let scope = new AbortController();
	let busy = false;
	let configWarning: string | undefined;

	const ask: Ask = async (ctx, cfg, request) => {
		if (!isMainAgentContext(ctx) || scope.signal.aborted) throw new AdvisorCallError("error", "Advisor requires a visible main session.");
		if (busy) throw new AdvisorCallError("error", "Another advisor call is in progress.");
		const owner = scope.signal;
		const options = prepareCall(ctx, cfg, request, owner);
		busy = true;
		let transport: ReturnType<typeof callAdvisor> | undefined;
		const release = () => { busy = false; };
		try {
			return await executeAdvisorCall(ctx, cfg, options, {
				callAdvisor: (context, config, opts) => {
					transport = callAdvisor(context, config, opts, (usage) => pi.appendUsage(usage));
					return transport;
				},
				setStatus: (text) => { if (!owner.aborted) ctx.ui.setStatus("advisor", text); },
				appendRecord: (record) => {
					if (owner.aborted) return;
					try { pi.appendEntry("advisor-call", record); }
					catch { ctx.ui.notify("Advisor receipt could not be confirmed. The call was not retried.", "warning"); }
				},
			});
		} finally {
			// Cancellation bounds foreground waiting, not the lifetime of an uncooperative provider.
			if (transport) void transport.then(release, release);
			else release();
		}
	};
	const auto = new AutoAdvisor({ callAdvisor: ask });
	const reset = () => {
		scope.abort();
		auto.resetRun();
	};
	pi.on("session_shutdown", (_event, ctx) => {
		reset();
		if (isMainAgentContext(ctx)) ctx.ui.setStatus("advisor", undefined);
	});
	pi.on("session_tree", (_event, ctx) => {
		reset();
		scope = new AbortController();
		if (isMainAgentContext(ctx)) ctx.ui.setStatus("advisor", undefined);
	});
	pi.on("session_start", (_event, ctx) => {
		if (!isMainAgentContext(ctx)) return;
		configWarning = store.get().error;
		if (configWarning) ctx.ui.notify(configWarning, "warning");
	});
	pi.on("before_agent_start", (event, ctx) => {
		if (isMainAgentContext(ctx) && event.messageType === "user") auto.resetRun();
	});
	pi.on("turn_end", (event, ctx) => {
		if (!isMainAgentContext(ctx) || scope.signal.aborted || busy) return;
		const { config, error } = store.get();
		if (error && configWarning !== error) ctx.ui.notify(error, "warning");
		configWarning = error;
		if (config) return auto.onTurnEnd(event, ctx, config);
	});

	pi.registerCommand("advisor", {
		description: "Ask for advice, change settings or inspect calls on this branch",
		async handler(_args, ctx) {
			if (!isMainAgentContext(ctx)) return;
			const owner = scope.signal;
			const choices = ctx.mode === "tui" ? ["Ask", "Settings", "Call history"] : ["Ask"];
			while (!owner.aborted && isMainAgentContext(ctx)) {
				const choice = await ctx.ui.select("Advisor", choices, { signal: owner });
				if (owner.aborted || !choice || !choices.includes(choice)) return;
				if (choice === "Settings") await openAdvisorConfig(ctx, store, owner);
				else if (choice === "Call history") await showHistory(ctx);
				else {
					try {
						const request = await manualRequest(ctx, store, owner);
						if (owner.aborted) return;
						if (!request) continue;
						const { config, question, provider } = request;
						const attempt = await ask(ctx, config, { kind: "manual", question, provider });
						if (owner.aborted) return;
						if (attempt.error) throw attempt.error;
						try { pi.sendMessage(advisorMessage(attempt, `Advisor response to: ${safeText(question).trim()}`), { triggerTurn: false }); }
						catch { ctx.ui.notify("Advisor answered, but message delivery is unknown. Not retried.", "warning"); }
					} catch (error) {
						if (!owner.aborted) ctx.ui.notify(diagnostic(error), "error");
					}
					return;
				}
			}
		},
	});

	pi.registerTool({
		name: "ask_advisor",
		label: "Ask Advisor",
		description: "Ask a tool-free advisor for a second opinion. Sends a conversation excerpt by default. Never include secrets. Reply limited to 12,000 characters.",
		promptSnippet: "Ask an independent advisor model for a second opinion on a decision, bug, or plan",
		promptGuidelines: ["Use ask_advisor sparingly for repeated failures, genuine uncertainty or risky decisions. Ask one focused question. Override provider only when explicitly requested or the default is unsuitable."],
		executionMode: "sequential",
		parameters: AskAdvisorParams,
		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			const reject = (error: unknown, details: AdvisorToolDetails = { outcome: "error", reason: "rejected" }) => ({
				content: [{ type: "text" as const, text: `Advisor error: ${diagnostic(error)}` }], details, isError: true,
			});
			if (!isMainAgentContext(ctx)) return reject(new AdvisorCallError("error", "ask_advisor is available only in the main session."));
			const { config, error } = store.get();
			if (!config) return reject(new AdvisorCallError("error", error));
			try {
				const attempt = await ask(ctx, config, {
					kind: "tool", toolCallId, signal, question: params.question, provider: params.provider,
					includeConversation: params.includeConversation, extraContext: params.context,
				});
				const details = detailsFor(attempt.record);
				if (attempt.error) return reject(attempt.error, details);
				return { content: [{ type: "text", text: attempt.result.text }], details };
			} catch (error) { return reject(error); }
		},
		renderCall(args, theme, { expanded }) {
			const question = expanded ? safeText(args.question) : preview(args.question, 100);
			const provider = args.provider ? ` [${preview(args.provider, 128)}]` : "";
			return new Text(`${theme.fg("toolTitle", theme.bold("◆ ask_advisor"))}${provider} ${theme.fg("muted", question || "…")}`, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) return new Text(theme.fg("muted", "Asking advisor…"), 0, 0);
			return toolResult(result.details, result.content, expanded, context.isError, theme);
		},
	});
	registerRenderers(pi);
}
