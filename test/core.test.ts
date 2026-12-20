import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { AutoAdvisor } from "../src/auto.ts";
import { buildCallRecord } from "../src/calls.ts";
import { AdvisorConfigStore, DEFAULT_CONFIG, loadConfig, saveAdvisorSettings } from "../src/config.ts";
import { isChildProcess, isMainAgentContext } from "../src/guard.ts";
import { resolveAdvisorModel } from "../src/model.ts";
import { buildAdvisorPrompt, buildErrorQuestion, buildFinalReviewQuestion } from "../src/prompts.ts";
import { buildTranscript, getLastUserRequest, isOkReply, messageHasToolCalls } from "../src/transcript.ts";

function tempFile(): string {
	return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "advisor-test-")), "advisor.json");
}

test("config defaults, validation, clamping and cached store", () => {
	const missing = loadConfig(path.join(os.tmpdir(), "does-not-exist-advisor.json"));
	assert.deepEqual(missing.config, DEFAULT_CONFIG);
	const file = tempFile();
	fs.writeFileSync(file, "{bad json");
	const bad = loadConfig(file);
	assert.match(bad.error!, /Failed to read/);
	assert.equal(bad.config.auto.toolErrorThreshold, 3);
	fs.writeFileSync(file, JSON.stringify({ model: " provider/model ", thinking: "high", maxTranscriptChars: 10, auto: { toolErrorThreshold: 99, maxCallsPerRun: 50 } }));
	const loaded = loadConfig(file);
	assert.equal(loaded.config.model, "provider/model");
	assert.equal(loaded.config.maxTranscriptChars, 2000);
	assert.equal(loaded.config.auto.toolErrorThreshold, 50);
	assert.equal(loaded.config.auto.maxCallsPerRun, 20);
	const store = new AdvisorConfigStore(file);
	const first = store.get();
	assert.equal(store.get().config.model, "provider/model");
	assert.equal(store.save({ thinking: "low" }), undefined);
	assert.equal(first.config.thinking, "high");
	assert.equal(store.get().config.thinking, "low");
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(raw.model, "provider/model");
	assert.equal(raw.thinking, "low");
	assert.equal(saveAdvisorSettings(file, {}), undefined);
});

test("transcript is bounded and includes conversation roles", () => {
	const entries = [
		{ type: "message", message: { role: "user", content: "do the task" } },
		{ type: "compaction", summary: "summary text" },
		{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "thinking" }, { type: "toolCall", name: "read", arguments: { path: "a.ts" } }] } },
		{ type: "message", message: { role: "toolResult", toolName: "bash", isError: true, content: "boom" } },
	];
	const transcript = buildTranscript(entries as never, 1000);
	assert.match(transcript, /User: do the task/);
	assert.match(transcript, /\[Earlier conversation summary\]/);
	assert.match(transcript, /Assistant: thinking/);
	assert.match(transcript, /-> read/);
	assert.match(transcript, /Tool bash ERROR: boom/);
	const truncated = buildTranscript(entries as never, 20);
	assert.match(truncated, /earlier transcript truncated/);
	assert.equal(getLastUserRequest(entries as never), "do the task");
	assert.equal(messageHasToolCalls(entries[2]!.message), true);
	assert.equal(isOkReply(" OK. "), true);
	assert.equal(isOkReply("No"), false);
});

test("prompt builders include focused context and OK sentinel", () => {
	const prompt = buildAdvisorPrompt("What now?", "User: hi", "extra");
	assert.match(prompt, /<conversation_excerpt>/);
	assert.match(prompt, /<question>\nWhat now\?/);
	assert.match(prompt, /<context>\nextra/);
	assert.match(buildFinalReviewQuestion("req", "answer"), /reply with exactly: OK/);
	assert.match(buildErrorQuestion([{ toolName: "bash", content: "failed" }]), /Tool bash|\[bash ERROR\]/);
});

test("model resolution inherits, honors overrides and rejects conflicts", () => {
	const model = { provider: "p", id: "m" };
	const registry = {
		find: (provider: string, id: string) => provider === "p" && id === "m" ? model : provider === "q" && id === "other" ? { provider: "q", id: "other" } : undefined,
		getAvailable: () => [model, { provider: "q", id: "other" }],
		hasConfiguredAuth: () => true,
	};
	const ctx = { model, modelRegistry: registry };
	assert.equal(resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG }), model);
	assert.equal(resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG, model: "p/m" }).id, "m");
	const override = resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG, model: "p/m" }, "q");
	assert.equal(override.provider, "q");
	assert.throws(() => resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG, provider: "p", model: "q/m" }), /config conflict/);
	const noAuthCtx = { model, modelRegistry: { ...registry, hasConfiguredAuth: () => false } };
	assert.throws(() => resolveAdvisorModel(noAuthCtx, { ...DEFAULT_CONFIG }), /authentication/);
});

test("automatic trigger state machine fires once, respects budget and resets", async () => {
	const calls: any[] = [];
	const attemptFor = (kind: any, question: string, text: string, outcome: "ok" | "ok-suppressed" = "ok") => ({
		record: buildCallRecord({ id: "adv-test", kind, question, outcome, answer: text, durationMs: 5, model: "p/m" }),
		result: { text, modelLabel: "p/m" },
	});
	const auto = new AutoAdvisor({ callAdvisor: async (_ctx, _cfg, opts) => { calls.push(opts); return attemptFor(opts.kind, opts.question, "fix the command"); } });
	const cfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, maxCallsPerRun: 2 } };
	const ctx = { hasUI: false, sessionManager: { getBranch: () => [] } };
	const event = { toolResults: [{ toolName: "bash", isError: true, content: "boom" }], outcome: "completed", entries: [] };
	assert.equal(await auto.onTurnEnd(event as never, ctx as never, cfg), undefined);
	assert.equal(await auto.onTurnEnd(event as never, ctx as never, cfg), undefined);
	const result = await auto.onTurnEnd(event as never, ctx as never, cfg);
	assert.equal(calls.length, 1);
	assert.equal(result.entries.length, 1);
	assert.equal(result.entries[0].customType, "advisor");
	assert.match(result.entries[0].content, /fix the command/);
	// Already gave error advice and budget is spent: no duplicate.
	assert.equal(await auto.onTurnEnd(event as never, ctx as never, cfg), undefined);
	assert.equal(calls.length, 1);
	// OK replies are suppressed.
	const okAuto = new AutoAdvisor({ callAdvisor: async (_ctx, _cfg, opts) => attemptFor(opts.kind, opts.question, "OK", "ok-suppressed") });
	const okCfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1 } };
	assert.equal(await okAuto.onTurnEnd(event as never, ctx as never, okCfg), undefined);
	// Clean turn resets the error streak.
	auto.resetRun();
	assert.equal(isChildProcess({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(isChildProcess({}), false);
	assert.equal(isMainAgentContext({ mode: "tui", hasUI: true }), true);
	assert.equal(isMainAgentContext({ mode: "rpc", hasUI: true }), true);
	assert.equal(isMainAgentContext({ mode: "print", hasUI: false }), false);
	assert.equal(isMainAgentContext({ mode: "tui", hasUI: false }), false);
});
