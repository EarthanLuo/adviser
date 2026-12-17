import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { THINKING_DESCRIPTIONS, THINKING_LEVELS, type AdvisorConfigStore } from "./config.ts";
import { isMainAgentContext } from "./guard.ts";
import type { AdvisorSelection } from "./types.ts";

interface ModelOption {
	provider: string;
	id: string;
	inherit: boolean;
	label: string;
	description: string;
}

interface ThinkingOption {
	value: string;
	label: string;
	description: string;
}

function buildModelOptions(ctx: ExtensionCommandContext, available: ReturnType<ExtensionCommandContext["modelRegistry"]["getAvailable"]>): ModelOption[] {
	return [
		{
			provider: "",
			id: "",
			inherit: true,
			label: "Inherit session model",
			description: ctx.model ? `Use ${ctx.model.provider}/${ctx.model.id} (follows the active session)` : "Use whatever model the session uses",
		},
		...available.map((model) => {
			const parts: string[] = [];
			if (model.name && model.name.toLowerCase() !== model.id.toLowerCase()) parts.push(model.name);
			if (model.reasoning) parts.push("reasoning");
			if (typeof model.contextWindow === "number" && model.contextWindow > 0) parts.push(`${Math.round(model.contextWindow / 1000)}k ctx`);
			if (ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id) parts.push("session model");
			return {
				provider: model.provider,
				id: model.id,
				inherit: false,
				label: `${model.provider}/${model.id}`,
				description: parts.join(" · "),
			};
		}),
	];
}

export async function openAdvisorConfig(ctx: ExtensionCommandContext, store: AdvisorConfigStore): Promise<void> {
	if (!isMainAgentContext(ctx) || ctx.mode !== "tui") {
		ctx.ui.notify("/advisor-config is available only in the main interactive session", "error");
		return;
	}
	const cfg = store.get().config;
	const available = ctx.modelRegistry.getAvailable();
	const modelOptions = buildModelOptions(ctx, available);
	const thinkingOptions: ThinkingOption[] = [
		{ value: "", label: "Inherit session thinking level", description: `Follow the session (${ctx.thinkingLevel ?? "default"})` },
		...THINKING_LEVELS.map((level) => ({ value: level, label: level, description: THINKING_DESCRIPTIONS[level] ?? "" })),
	];
	const slash = cfg.model.indexOf("/");
	const cfgModelId = slash > 0 ? cfg.model.slice(slash + 1) : cfg.model;
	const cfgProvider = cfg.provider.trim() || (slash > 0 ? cfg.model.slice(0, slash) : "");
	let currentModelIndex = 0;
	if (cfgProvider || cfgModelId) {
		const found = modelOptions.findIndex((option) => !option.inherit && option.provider === cfgProvider && (!cfgModelId || option.id === cfgModelId));
		if (found >= 0) currentModelIndex = found;
	}
	let currentThinkingIndex = cfg.thinking ? thinkingOptions.findIndex((option) => option.value === cfg.thinking) : 0;
	if (currentThinkingIndex < 0) currentThinkingIndex = 0;
	const currentModelLabel = cfgModelId
		? `${cfgProvider ? `${cfgProvider}/` : ""}${cfgModelId}`
		: cfgProvider ? `auto (${cfgProvider})` : `inherit (${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "none"})`;
	const currentThinkingLabel = cfg.thinking || `inherit (${ctx.thinkingLevel ?? "default"})`;

	const selection = await ctx.ui.custom<AdvisorSelection | null>((tui, theme, _kb, done) => {
		let section: 0 | 1 = 0;
		let modelIndex = currentModelIndex;
		let thinkingIndex = currentThinkingIndex;
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;
		const refresh = (): void => {
			cachedWidth = undefined;
			cachedLines = undefined;
			tui.requestRender();
		};

		function handleInput(data: string): void {
			const listLength = section === 0 ? modelOptions.length : thinkingOptions.length;
			const index = section === 0 ? modelIndex : thinkingIndex;
			const setIndex = (next: number): void => {
				if (section === 0) modelIndex = next;
				else thinkingIndex = next;
			};
			if (matchesKey(data, Key.up) || data === "k") {
				setIndex(Math.max(0, index - 1));
				refresh();
				return;
			}
			if (matchesKey(data, Key.down) || data === "j") {
				setIndex(Math.min(listLength - 1, index + 1));
				refresh();
				return;
			}
			if (matchesKey(data, Key.pageUp)) {
				setIndex(Math.max(0, index - 10));
				refresh();
				return;
			}
			if (matchesKey(data, Key.pageDown)) {
				setIndex(Math.min(listLength - 1, index + 10));
				refresh();
				return;
			}
			if (matchesKey(data, Key.tab) || matchesKey(data, Key.right) || matchesKey(data, Key.left)) {
				section = section === 0 ? 1 : 0;
				refresh();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				const model = modelOptions[modelIndex]!;
				const thinking = thinkingOptions[thinkingIndex]!;
				done({
					provider: model.inherit ? "" : model.provider,
					model: model.inherit ? "" : model.id,
					thinking: thinking.value,
				});
				return;
			}
			if (matchesKey(data, Key.escape)) done(null);
		}

		function render(width: number): string[] {
			const renderWidth = Math.max(1, width);
			if (cachedLines && cachedWidth === renderWidth) return cachedLines;
			const lines: string[] = [];
			const rule = (): string => theme.fg("borderMuted", "─".repeat(renderWidth));
			const addWrapped = (text: string): void => {
				lines.push(...wrapTextWithAnsi(text, renderWidth));
			};
			const addWrappedWithPrefix = (prefix: string, text: string): void => {
				const prefixWidth = visibleWidth(prefix);
				if (prefixWidth >= renderWidth) {
					addWrapped(prefix + text);
					return;
				}
				const wrapped = wrapTextWithAnsi(text, Math.max(1, renderWidth - prefixWidth));
				const continuation = " ".repeat(prefixWidth);
				for (let index = 0; index < wrapped.length; index++) {
					lines.push(`${index === 0 ? prefix : continuation}${wrapped[index]}`);
				}
			};

			lines.push(rule());
			addWrapped(` ${theme.fg("accent", theme.bold("◆ Advisor Configuration"))}`);
			addWrappedWithPrefix(" ", `${theme.fg("muted", "Current: ")}${theme.fg("text", `${currentModelLabel} · ${currentThinkingLabel}`)}`);
			lines.push("");
			const tab = (label: string, active: boolean): string =>
				active ? theme.bg("selectedBg", theme.fg("text", ` ${label} `)) : theme.fg("muted", ` ${label} `);
			addWrappedWithPrefix(" ", `${tab(`Model (${modelOptions.length})`, section === 0)}  ${tab("Thinking", section === 1)}`);
			lines.push("");

			const listLength = section === 0 ? modelOptions.length : thinkingOptions.length;
			const index = section === 0 ? modelIndex : thinkingIndex;
			const rows = typeof tui.terminal?.rows === "number" && tui.terminal.rows > 0 ? tui.terminal.rows : 32;
			const visibleCount = Math.max(4, Math.min(10, rows - 17));
			const start = Math.max(0, Math.min(index - Math.floor(visibleCount / 2), Math.max(0, listLength - visibleCount)));
			const end = Math.min(listLength, start + visibleCount);
			if (start > 0) addWrappedWithPrefix(" ", theme.fg("dim", `↑ ${start} more`));
			for (let row = start; row < end; row++) {
				const isCursor = row === index;
				const isCurrent = section === 0 ? row === currentModelIndex : row === currentThinkingIndex;
				const cursor = isCursor ? theme.fg("accent", "› ") : "  ";
				const mark = isCurrent ? theme.fg("success", "✓ ") : "  ";
				const label = section === 0 ? modelOptions[row]!.label : thinkingOptions[row]!.label;
				const description = section === 0 ? modelOptions[row]!.description : thinkingOptions[row]!.description;
				addWrappedWithPrefix(`${cursor}${mark}`, theme.fg(isCursor ? "accent" : "text", label));
				if (description) addWrappedWithPrefix("    ", theme.fg("muted", description));
			}
			if (end < listLength) addWrappedWithPrefix(" ", theme.fg("dim", `↓ ${listLength - end} more`));
			lines.push("");
			addWrappedWithPrefix(" ", theme.fg("dim", "↑↓/jk move · PgUp/PgDn page · Tab switch · Enter save · Esc cancel"));
			lines.push(rule());
			cachedWidth = renderWidth;
			cachedLines = lines.map((line) => truncateToWidth(line, renderWidth, "…"));
			return cachedLines;
		}

		return {
			render,
			invalidate: () => {
				cachedWidth = undefined;
				cachedLines = undefined;
			},
			handleInput,
		};
	});

	if (!selection) return;
	const saveError = store.save(selection);
	if (saveError) {
		ctx.ui.notify(`Advisor config error: ${saveError}`, "error");
		return;
	}
	const modelText = selection.model ? `${selection.provider}/${selection.model}` : "inherit session model";
	const thinkingText = selection.thinking || "inherit session thinking";
	ctx.ui.notify(`Advisor configured — model: ${modelText} · thinking: ${thinkingText}`, "info");
}
