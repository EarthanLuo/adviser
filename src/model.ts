import { BASE_SYSTEM_PROMPT, buildAdvisorPrompt } from "./prompts.ts";
import type { AdvisorConfig, AdvisorContextLike, AdvisorKind, AdvisorResult, ModelLike } from "./types.ts";

export function resolveAdvisorModel(ctx: AdvisorContextLike, cfg: AdvisorConfig, providerOverride?: string): ModelLike {
	const spec = cfg.model.trim();
	const slash = spec.indexOf("/");
	if (spec.length > 0 && (slash === 0 || slash === spec.length - 1)) {
		throw new Error(`Invalid advisor model "${spec}". Expected "model-id" or "provider/model-id".`);
	}
	const specProvider = slash > 0 ? spec.slice(0, slash) : undefined;
	const modelId = slash > 0 ? spec.slice(slash + 1) : spec;
	const callProvider = providerOverride?.trim();
	const cfgProvider = cfg.provider.trim();
	if (cfgProvider && specProvider && cfgProvider !== specProvider) {
		throw new Error(
			`Advisor config conflict: "provider" is "${cfgProvider}" but "model" is "${spec}" (provider "${specProvider}"). Keep only one provider: use model "${modelId}" with provider "${cfgProvider}", or clear "provider" in ~/.pi/agent/advisor.json.`,
		);
	}
	const effectiveProvider = callProvider || cfgProvider || specProvider;
	const available = () => typeof ctx.modelRegistry.getAvailable === "function" ? ctx.modelRegistry.getAvailable() : [];
	let model: ModelLike | undefined = ctx.model;
	if (effectiveProvider) {
		if (modelId) {
			model = ctx.modelRegistry.find(effectiveProvider, modelId);
			if (!model && callProvider) {
				if (ctx.model) model = ctx.modelRegistry.find(callProvider, ctx.model.id);
				if (!model) model = available().find((candidate) => candidate.provider === callProvider);
			}
			if (!model) {
				throw new Error(`Advisor model "${effectiveProvider}/${modelId}" was not found. Check "provider"/"model" in ~/.pi/agent/advisor.json.`);
			}
		} else if (ctx.model && ctx.model.provider === effectiveProvider) {
			model = ctx.model;
		} else {
			model = available().find((candidate) => candidate.provider === effectiveProvider);
			if (!model) throw new Error(`No available model found for provider "${effectiveProvider}". Set "model" in ~/.pi/agent/advisor.json.`);
		}
	} else if (modelId && ctx.model) {
		model = ctx.modelRegistry.find(ctx.model.provider, modelId);
		if (!model) {
			throw new Error(`Advisor model "${ctx.model.provider}/${modelId}" was not found. Set "provider" and "model" in ~/.pi/agent/advisor.json.`);
		}
	}
	if (!model) throw new Error("No advisor model configured and no active session model is available.");
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
		throw new Error(`No configured authentication for advisor model ${model.provider}/${model.id}.`);
	}
	return model;
}

export class AdvisorCallError extends Error {
	readonly outcome: "error" | "aborted" | "empty";

	constructor(outcome: "error" | "aborted" | "empty", message: string) {
		super(message);
		this.name = "AdvisorCallError";
		this.outcome = outcome;
	}
}

export interface CallAdvisorOptions {
	question: string;
	transcript: string;
	extraContext?: string;
	kind: AdvisorKind;
	signal?: AbortSignal;
	provider?: string;
	suppressOk?: boolean;
}

export function advisorSystemPrompt(cfg: AdvisorConfig): string {
	return cfg.systemPromptAppend ? `${BASE_SYSTEM_PROMPT}\n\nAdditional instructions:\n${cfg.systemPromptAppend}` : BASE_SYSTEM_PROMPT;
}

/** Stream one advisor response; never exposes tools to the advisor model. */
export async function callAdvisor(
	ctx: AdvisorContextLike & {
		thinkingLevel?: string;
		modelRegistry: AdvisorContextLike["modelRegistry"] & {
			streamSimple(model: ModelLike, context: unknown, options: unknown): { result(): Promise<any> };
		};
	},
	cfg: AdvisorConfig,
	opts: CallAdvisorOptions,
	recordUsage?: (record: { kind: string; provider: string; model: string; usage: unknown; note: string }) => void,
): Promise<AdvisorResult> {
	const model = resolveAdvisorModel(ctx, cfg, opts.provider);
	const thinking = cfg.thinking || ctx.thinkingLevel;
	const userMessage = {
		role: "user" as const,
		content: [{ type: "text" as const, text: buildAdvisorPrompt(opts.question, opts.transcript, opts.extraContext) }],
		timestamp: Date.now(),
	};
	const streamOptions: Record<string, unknown> = {};
	if (thinking) streamOptions.reasoning = thinking;
	if (opts.signal) streamOptions.signal = opts.signal;
	const response = await ctx.modelRegistry.streamSimple(
		model,
		{ systemPrompt: advisorSystemPrompt(cfg), messages: [userMessage] },
		streamOptions,
	).result();
	if (response.stopReason === "error") throw new AdvisorCallError("error", response.errorMessage || "Advisor model returned an error.");
	if (response.stopReason === "aborted") throw new AdvisorCallError("aborted", "Advisor call was aborted.");
	const text = response.content
		.filter((part: { type?: string; text?: string }) => part.type === "text")
		.map((part: { text: string }) => part.text)
		.join("\n")
		.trim();
	if (!text) throw new AdvisorCallError("empty", "Advisor returned an empty response.");
	const provider = response.provider ?? model.provider;
	const modelId = response.model ?? model.id;
	try {
		recordUsage?.({
			kind: "advisor",
			provider,
			model: modelId,
			usage: response.usage,
			note: opts.kind,
		});
	} catch {
		// Usage accounting is best-effort.
	}
	return { text, modelLabel: `${model.provider}/${model.id}`, provider, modelId, usage: response.usage };
}
