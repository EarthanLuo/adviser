import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "./config.ts";
import { BASE_SYSTEM_PROMPT, buildAdvisorPrompt } from "./prompts.ts";
import { contentText, safeText } from "./transcript.ts";
import type { AdvisorConfig, AdvisorContextLike, AdvisorKind, AdvisorResult, AutoEvidence, FailureReason } from "./types.ts";

export const MAX_QUESTION = 12_000;
export const MAX_CONTEXT = 20_000;
export const MAX_ANSWER = 12_000;

/** Only extension-authored diagnostics may cross the provider boundary. */
export class AdvisorCallError extends Error {
	readonly outcome: "error" | "aborted" | "empty";
	readonly reason?: FailureReason;
	readonly model?: string;
	readonly usage?: unknown;

	constructor(outcome: AdvisorCallError["outcome"], message: string, reason?: FailureReason, model?: string, usage?: unknown) {
		super(message);
		this.name = "AdvisorCallError";
		this.outcome = outcome;
		this.reason = reason;
		this.model = model;
		this.usage = usage;
	}
}

export function resolveAdvisorModel(ctx: AdvisorContextLike, cfg: AdvisorConfig, providerOverride?: string) {
	const spec = cfg.model.trim();
	const slash = spec.indexOf("/");
	if (spec && (slash === 0 || slash === spec.length - 1)) {
		throw new AdvisorCallError("error", "Invalid advisor model. Expected model-id or provider/model-id.");
	}
	const prefix = slash > 0 ? spec.slice(0, slash) : "";
	const id = slash > 0 ? spec.slice(slash + 1) : spec;
	if (cfg.provider && prefix && cfg.provider !== prefix) {
		throw new AdvisorCallError("error", "Advisor config conflict: provider and model prefix must agree.");
	}
	const override = providerOverride?.trim();
	const provider = override || cfg.provider || prefix || ctx.model?.provider;
	if (!provider) throw new AdvisorCallError("error", "Select an advisor or session model first.", "model");
	const registry = ctx.modelRegistry;
	let model = id ? registry.find(provider, id) : ctx.model?.provider === provider ? ctx.model : undefined;
	// An explicit per-call provider may use a different catalog, never another provider.
	if (!model && override && ctx.model) model = registry.find(override, ctx.model.id);
	if (!model && (override || !id)) model = registry.getAvailable().find((item) => item.provider === provider && item.api !== "pi-virtual");
	if (!model || model.provider !== provider) throw new AdvisorCallError("error", "Advisor model unavailable. Check provider and model in /advisor.", "model");
	// A provider-only choice must not silently turn into a cross-provider route.
	if (model.api === "pi-virtual" && (override || (!id && cfg.provider))) {
		throw new AdvisorCallError("error", "Select a physical model for a provider override, or explicitly configure a router model.", "model");
	}
	if (!registry.hasConfiguredAuth(model)) throw new AdvisorCallError("error", "No configured authentication for the advisor model.", "authentication");
	return model;
}

export interface CallAdvisorOptions {
	question: string;
	transcript: string;
	extraContext?: string;
	kind: AdvisorKind;
	signal?: AbortSignal;
	provider?: string;
	toolCallId?: string;
	auto?: AutoEvidence;
}

export function advisorSystemPrompt(cfg: AdvisorConfig): string {
	return cfg.systemPromptAppend ? `${BASE_SYSTEM_PROMPT}\n\nAdditional instructions:\n${cfg.systemPromptAppend}` : BASE_SYSTEM_PROMPT;
}

type UsageRecord = Parameters<ExtensionAPI["appendUsage"]>[0];

/** Copy only Pi accounting fields; provider extras and diagnostics are not session data. */
function accounting(usage: UsageRecord["usage"]): UsageRecord["usage"] {
	const { input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, totalTokens, cost } = usage;
	return {
		input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, totalTokens,
		cost: { input: cost.input, output: cost.output, cacheRead: cost.cacheRead, cacheWrite: cost.cacheWrite, total: cost.total },
	};
}

/** One tool-free provider request. No retries and no provider error bodies in results. */
export async function callAdvisor(
	ctx: AdvisorContextLike & { ui?: { notify(text: string, level: "warning"): void } },
	cfg: AdvisorConfig,
	opts: CallAdvisorOptions,
	recordUsage?: (record: UsageRecord) => void,
): Promise<AdvisorResult> {
	const model = resolveAdvisorModel(ctx, cfg, opts.provider);
	if (model.api === "pi-virtual") ctx.ui?.notify("Advisor is using the selected Pi router. It may dispatch to a different provider.", "warning");
	const level = THINKING_LEVELS.find((value) => value === (cfg.thinking || ctx.thinkingLevel));
	const content = buildAdvisorPrompt(opts.question, opts.transcript, opts.extraContext);
	const response = await ctx.modelRegistry.streamSimple(model, {
		systemPrompt: advisorSystemPrompt(cfg),
		messages: [{ role: "user", content: [{ type: "text", text: content }], timestamp: Date.now() }],
	}, {
		reasoning: level === "off" ? undefined : level,
		signal: opts.signal,
		maxRetries: 0,
		maxTokens: Math.min(model.maxTokens || 8192, 8192),
	}).result();
	opts.signal?.throwIfAborted();
	const provider = response.provider || model.provider;
	const modelId = response.model || model.id;
	const label = `${provider}/${modelId}`;
	const usage = response.usage;
	if (usage) {
		try {
			recordUsage?.({ kind: "advisor", provider, model: modelId, usage: accounting(usage), note: opts.kind });
		} catch {
			// A usage write must not cause a second provider request.
		}
	}
	if (response.stopReason === "aborted") throw new AdvisorCallError("aborted", "Advisor call was aborted.", undefined, label, usage);
	if (response.stopReason !== "stop") {
		const reason = response.stopReason === "length" ? "Advisor hit the output limit." : "Advisor did not return a completed response.";
		throw new AdvisorCallError("error", reason, response.stopReason === "length" ? "limit" : "provider", label, usage);
	}
	const text = safeText(contentText(response.content)).trim();
	if (!text) throw new AdvisorCallError("empty", "Advisor returned an empty response.", undefined, label, usage);
	if (text.length > MAX_ANSWER) throw new AdvisorCallError("error", "Advisor response exceeded the character limit.", "limit", label, usage);
	return { text, modelLabel: label, provider, modelId, usage };
}
