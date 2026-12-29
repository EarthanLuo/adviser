import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { THINKING_DESCRIPTIONS, THINKING_LEVELS, type AdvisorConfigStore } from "./config.ts";
import { isMainAgentContext } from "./guard.ts";
import { safeText } from "./transcript.ts";
import type { AdvisorConfig } from "./types.ts";

export function configuredModel(cfg: AdvisorConfig, ctx: ExtensionCommandContext): string {
	if (cfg.model.includes("/")) return cfg.model;
	if (cfg.model) return `${cfg.provider || ctx.model?.provider || "session"}/${cfg.model}`;
	if (cfg.provider) return `${cfg.provider} (auto)`;
	return ctx.model ? `inherit ${ctx.model.provider}/${ctx.model.id}` : "inherit session model";
}

/** Each chooser edits one field group. Its snapshot is a precondition, not a replacement file. */
export async function openAdvisorConfig(ctx: ExtensionCommandContext, store: AdvisorConfigStore, signal: AbortSignal): Promise<void> {
	while (!signal.aborted && isMainAgentContext(ctx) && ctx.mode === "tui") {
		const { config, error } = store.get();
		if (!config) return ctx.ui.notify(error, "error");
		const modelLabel = safeText(configuredModel(config, ctx));
		const thinkingLabel = config.thinking || `inherit ${ctx.thinkingLevel ?? "session"}`;
		const fields = [`Model: ${modelLabel}`, `Thinking: ${thinkingLabel}`];
		const field = await ctx.ui.select("Advisor · Settings", fields, { signal });
		if (!field || signal.aborted) return;
		let patch: Pick<AdvisorConfig, "provider" | "model"> | Pick<AdvisorConfig, "thinking">;
		if (field === fields[0]) {
			const options = [
				{ label: "Inherit session model", provider: "", model: "" },
				...ctx.modelRegistry.getAvailable().map(({ provider, id, api, reasoning, contextWindow }) => ({
					label: `${provider}/${id}${api === "pi-virtual" ? " · Pi router" : ""}${reasoning ? " · reasoning" : ""}${contextWindow ? ` · ${Math.round(contextWindow / 1000)}k ctx` : ""}`,
					provider, model: id.includes("/") ? `${provider}/${id}` : id,
				})),
			];
			const labels = options.map(({ label, model, provider }) => {
				const current = !model ? !config.provider && !config.model : provider && (model.includes("/") ? model : `${provider}/${model}`) === modelLabel;
				return `${current ? "✓ " : ""}${safeText(label)}`;
			});
			const choice = await ctx.ui.select(`Model · ${modelLabel}`, labels, { signal });
			const item = choice && options[labels.indexOf(choice)];
			if (!item) continue;
			patch = { provider: item.provider, model: item.model };
		} else if (field === fields[1]) {
			const levels = ["", ...THINKING_LEVELS];
			const labels = levels.map((level) => {
				const title = level ? `${level} · ${THINKING_DESCRIPTIONS[level]}` : "Inherit session thinking";
				return `${level === config.thinking ? "✓ " : ""}${title}`;
			});
			const choice = await ctx.ui.select(`Thinking · ${thinkingLabel}`, labels, { signal });
			const thinking = choice ? levels[labels.indexOf(choice)] : undefined;
			if (thinking === undefined) continue;
			patch = { thinking };
		} else return;
		if (signal.aborted || !isMainAgentContext(ctx)) return;
		const failure = store.save(patch, config);
		if (failure) ctx.ui.notify(`Advisor settings unchanged: ${failure}`, "error");
	}
}
