import * as fs from "node:fs";
import * as path from "node:path";
import type { AdvisorConfig, LoadedConfig } from "./types.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const THINKING_DESCRIPTIONS: Record<string, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning (~1k tokens)",
	low: "Light reasoning (~2k tokens)",
	medium: "Moderate reasoning (~8k tokens)",
	high: "Deep reasoning (~16k tokens)",
	xhigh: "Extra-high reasoning (~32k tokens)",
	max: "Maximum reasoning",
};

export const DEFAULT_CONFIG: AdvisorConfig = {
	provider: "",
	model: "",
	thinking: "",
	maxTranscriptChars: 60_000,
	systemPromptAppend: "",
	auto: {
		enabled: true,
		reviewFinalAnswer: false,
		toolErrorThreshold: 3,
		everyNTurns: 0,
		maxCallsPerRun: 1,
	},
};

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(number)));
}

export function loadConfig(file: string): LoadedConfig {
	let raw: Record<string, unknown> = {};
	let error: string | undefined;
	try {
		if (fs.existsSync(file)) {
			const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
			else error = "advisor.json must contain a JSON object; using defaults";
		}
	} catch (err) {
		error = `Failed to read ${file}: ${err instanceof Error ? err.message : String(err)}; using defaults`;
	}
	const autoInput = raw.auto;
	const autoOff = autoInput === false;
	const autoRaw = autoInput && typeof autoInput === "object" && !Array.isArray(autoInput) ? autoInput as Record<string, unknown> : {};
	const config: AdvisorConfig = {
		provider: typeof raw.provider === "string" ? raw.provider.trim() : "",
		model: typeof raw.model === "string" ? raw.model.trim() : "",
		thinking: typeof raw.thinking === "string" ? raw.thinking.trim() : "",
		maxTranscriptChars: clampInt(raw.maxTranscriptChars, 2000, 500_000, DEFAULT_CONFIG.maxTranscriptChars),
		systemPromptAppend: typeof raw.systemPromptAppend === "string" ? raw.systemPromptAppend.trim().slice(0, 20_000) : "",
		auto: {
			enabled: !autoOff && autoRaw.enabled !== false,
			reviewFinalAnswer: autoRaw.reviewFinalAnswer === true,
			toolErrorThreshold: clampInt(autoRaw.toolErrorThreshold, 0, 50, DEFAULT_CONFIG.auto.toolErrorThreshold),
			everyNTurns: clampInt(autoRaw.everyNTurns, 0, 1000, DEFAULT_CONFIG.auto.everyNTurns),
			maxCallsPerRun: clampInt(autoRaw.maxCallsPerRun, 0, 20, DEFAULT_CONFIG.auto.maxCallsPerRun),
		},
	};
	return { config, ...(error ? { error } : {}) };
}

/** Update provider/model/thinking while preserving all other config fields. */
export function saveAdvisorSettings(file: string, patch: Partial<Pick<AdvisorConfig, "provider" | "model" | "thinking">>): string | undefined {
	const base: Record<string, unknown> = {
		provider: "",
		model: "",
		thinking: "",
		maxTranscriptChars: DEFAULT_CONFIG.maxTranscriptChars,
		systemPromptAppend: "",
		auto: { ...DEFAULT_CONFIG.auto },
	};
	let raw: Record<string, unknown> = base;
	try {
		if (fs.existsSync(file)) {
			const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return `${file} must contain a JSON object`;
			raw = { ...base, ...(parsed as Record<string, unknown>) };
		}
	} catch (err) {
		return `Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`;
	}
	if (patch.provider !== undefined) raw.provider = patch.provider;
	if (patch.model !== undefined) raw.model = patch.model;
	if (patch.thinking !== undefined) raw.thinking = patch.thinking;
	for (const key of ["provider", "model", "thinking"] as const) {
		if (typeof raw[key] === "string") raw[key] = raw[key].trim();
	}
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
		return undefined;
	} catch (err) {
		return `Cannot write ${file}: ${err instanceof Error ? err.message : String(err)}`;
	}
}

/** Caches parsed config by file stamp so turn_end does not re-read/parse every turn. */
export class AdvisorConfigStore {
	private cached?: { stamp: string; loaded: LoadedConfig };

	readonly file: string;

	constructor(file: string) {
		this.file = file;
	}

	get(): LoadedConfig {
		let stamp = "missing";
		try {
			const stat = fs.statSync(this.file);
			stamp = `${stat.mtimeMs}:${stat.size}`;
		} catch {
			// Missing file uses defaults; keep the cache key stable.
		}
		if (this.cached?.stamp === stamp) return this.cached.loaded;
		const loaded = loadConfig(this.file);
		this.cached = { stamp, loaded };
		return loaded;
	}

	save(patch: Partial<Pick<AdvisorConfig, "provider" | "model" | "thinking">>): string | undefined {
		const error = saveAdvisorSettings(this.file, patch);
		if (!error) this.cached = undefined;
		return error;
	}

	invalidate(): void {
		this.cached = undefined;
	}
}
