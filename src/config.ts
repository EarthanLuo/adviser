import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AdvisorConfig, LoadedConfig } from "./types.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const THINKING_DESCRIPTIONS: Record<string, string> = {
	off: "No reasoning",
	minimal: "Very brief reasoning",
	low: "Light reasoning",
	medium: "Moderate reasoning",
	high: "Deep reasoning",
	xhigh: "Extra-high reasoning",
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

function configNumber(value: unknown): number {
	return typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
	const number = configNumber(value);
	if (!Number.isFinite(number)) return fallback;
	return Math.min(max, Math.max(min, Math.floor(number)));
}

type RawConfig = Record<string, unknown>;
type SettingsPatch = Partial<Pick<AdvisorConfig, "provider" | "model" | "thinking">>;

function isRecord(value: unknown): value is RawConfig {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidConfig(error: string): LoadedConfig {
	return { error };
}

function decodeConfig(raw: unknown): LoadedConfig {
	if (!isRecord(raw)) return invalidConfig("advisor.json must contain a JSON object");
	const { provider = "", model = "", thinking = "", systemPromptAppend = "", auto: autoInput } = raw;
	if (typeof provider !== "string" || /[\x00-\x1f\x7f]/.test(provider.trim())) return invalidConfig('Invalid "provider" in advisor.json');
	if (typeof model !== "string" || /[\x00-\x1f\x7f]/.test(model.trim())) return invalidConfig('Invalid "model" in advisor.json');
	const modelSpec = model.trim();
	const slash = modelSpec.indexOf("/");
	if (slash >= 0) {
		const prefix = modelSpec.slice(0, slash);
		const id = modelSpec.slice(slash + 1);
		if (!prefix || prefix !== prefix.trim() || !id || id !== id.trimStart()) {
			return invalidConfig('Invalid "model" in advisor.json; use model-id or provider/model-id');
		}
		if (provider.trim() && prefix !== provider.trim()) {
			return invalidConfig('Conflicting "provider" and "model" in advisor.json; the providers must match');
		}
	}
	if (typeof thinking !== "string" || (thinking.trim() && !THINKING_LEVELS.some((level) => level === thinking.trim()))) {
		return invalidConfig('Invalid "thinking" in advisor.json');
	}
	if (typeof systemPromptAppend !== "string") return invalidConfig('Invalid "systemPromptAppend" in advisor.json');
	if (raw.maxTranscriptChars !== undefined && !Number.isFinite(configNumber(raw.maxTranscriptChars))) {
		return invalidConfig('Invalid "maxTranscriptChars" in advisor.json');
	}
	if (autoInput !== undefined && typeof autoInput !== "boolean" && !isRecord(autoInput)) return invalidConfig('Invalid "auto" in advisor.json');
	const autoRaw: RawConfig = isRecord(autoInput) ? autoInput : {};
	for (const key of ["enabled", "reviewFinalAnswer"] as const) {
		if (autoRaw[key] !== undefined && typeof autoRaw[key] !== "boolean") return invalidConfig(`Invalid "auto.${key}" in advisor.json`);
	}
	for (const key of ["toolErrorThreshold", "everyNTurns", "maxCallsPerRun"] as const) {
		if (autoRaw[key] !== undefined && !Number.isFinite(configNumber(autoRaw[key]))) return invalidConfig(`Invalid "auto.${key}" in advisor.json`);
	}
	return {
		config: {
			provider: provider.trim(),
			model: modelSpec,
			thinking: thinking.trim(),
			maxTranscriptChars: clampInt(raw.maxTranscriptChars, 2000, 500_000, DEFAULT_CONFIG.maxTranscriptChars),
			systemPromptAppend: systemPromptAppend.trim().slice(0, 20_000),
			auto: {
				enabled: autoInput !== false && autoRaw.enabled !== false,
				reviewFinalAnswer: autoRaw.reviewFinalAnswer === true,
				toolErrorThreshold: clampInt(autoRaw.toolErrorThreshold, 0, 50, DEFAULT_CONFIG.auto.toolErrorThreshold),
				everyNTurns: clampInt(autoRaw.everyNTurns, 0, 1000, DEFAULT_CONFIG.auto.everyNTurns),
				maxCallsPerRun: clampInt(autoRaw.maxCallsPerRun, 0, 20, DEFAULT_CONFIG.auto.maxCallsPerRun),
			},
		},
	};
}

function fileStamp(stat: fs.BigIntStats): string {
	return `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function readSnapshot(file: string): { loaded: LoadedConfig; raw?: RawConfig; stamp?: string } {
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
		try {
			const before = fs.fstatSync(fd, { bigint: true });
			if (!before.isFile()) return { loaded: invalidConfig("advisor.json must be a regular file") };
			const text = fs.readFileSync(fd, "utf8");
			const stamp = fileStamp(before);
			if (stamp !== fileStamp(fs.fstatSync(fd, { bigint: true }))) {
				return { loaded: invalidConfig("advisor.json changed while reading; retry") };
			}
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				return { loaded: invalidConfig("Failed to read advisor.json: invalid JSON"), stamp };
			}
			return { loaded: decodeConfig(parsed), raw: isRecord(parsed) ? parsed : undefined, stamp };
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		if (fd === undefined && hasCode(error, "ENOENT")) return { loaded: decodeConfig({}), raw: {} };
		return { loaded: invalidConfig("Failed to read advisor.json") };
	}
}

export function loadConfig(file: string): LoadedConfig {
	return readSnapshot(file).loaded;
}

function updateAdvisorSettings(file: string, patch: SettingsPatch, expected?: AdvisorConfig): string | undefined {
	const lock = `${file}.lock`;
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
	} catch {
		return "Cannot prepare to save advisor.json";
	}
	try {
		fs.mkdirSync(lock, { mode: 0o700 });
	} catch (error) {
		return hasCode(error, "EEXIST") ? "advisor.json is busy; retry or check for an abandoned advisor.json.lock after closing Pi windows" : "Cannot lock advisor.json";
	}

	let temp: string | undefined;
	try {
		// Renaming over a link would replace the link rather than update its target.
		const existing = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
		if (existing && !existing.isFile()) return "Cannot save advisor.json: not a regular file";
		const { raw, loaded, stamp } = readSnapshot(file);
		if (!raw || !loaded.config) return loaded.error ?? "Failed to read advisor.json";
		if (stamp !== (existing && fileStamp(existing))) return "advisor.json changed while reading; retry the save";

		const current = loaded.config;
		if (expected && (patch.provider !== undefined || patch.model !== undefined)
			&& (expected.provider !== current.provider || expected.model !== current.model)) {
			return "Advisor model settings changed on disk; reopen the picker";
		}
		if (expected && patch.thinking !== undefined && expected.thinking !== current.thinking) {
			return "Advisor thinking setting changed on disk; reopen the picker";
		}

		let changed = false;
		for (const key of ["provider", "model", "thinking"] as const) {
			const value = patch[key];
			if (value === undefined) continue;
			if (typeof value !== "string") return `Invalid "${key}" in advisor.json settings`;
			const trimmed = value.trim();
			if (trimmed === current[key]) continue;
			raw[key] = trimmed;
			changed = true;
		}
		if (!changed) return undefined;
		const validation = decodeConfig(raw);
		if (validation.error) return validation.error;

		const candidate = `${file}.${randomUUID()}.tmp`;
		const fd = fs.openSync(candidate, "wx", 0o600);
		temp = candidate;
		try {
			fs.writeFileSync(fd, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// Detect ordinary external edits before publishing. Only writers using the lock
		// are excluded from the remaining check-to-rename window.
		const latest = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
		if (stamp !== (latest && fileStamp(latest))) return "advisor.json changed before saving; retry the save";
		fs.renameSync(temp, file);
		temp = undefined;
		return undefined;
	} catch {
		return "Cannot save advisor.json";
	} finally {
		try { if (temp) fs.unlinkSync(temp); } catch { /* Best effort; only remove our own temp. */ }
		try { fs.rmdirSync(lock); } catch { /* Never take over or recursively remove a lock. */ }
	}
}

/** Update provider/model/thinking while preserving all other config fields. */
export function saveAdvisorSettings(file: string, patch: SettingsPatch): string | undefined {
	return updateAdvisorSettings(file, patch);
}

/** Caches parsed config by file stamp so turn_end does not re-read/parse every turn. */
export class AdvisorConfigStore {
	private cached?: { stamp: string; loaded: LoadedConfig };

	readonly file: string;

	constructor(file: string) {
		this.file = file;
	}

	get(): LoadedConfig {
		try {
			const stat = fs.statSync(this.file, { bigint: true });
			if (this.cached?.stamp === fileStamp(stat)) return this.cached.loaded;
		} catch {
			// Check missing and unreadable files without assuming they are equivalent.
		}
		const { loaded, stamp } = readSnapshot(this.file);
		this.cached = stamp === undefined ? undefined : { stamp, loaded };
		return loaded;
	}

	save(patch: SettingsPatch, expected?: AdvisorConfig): string | undefined {
		const error = updateAdvisorSettings(this.file, patch, expected);
		if (!error) this.cached = undefined;
		return error;
	}
}
