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
import { buildTranscript, getLastUserRequest, isOkReply } from "../src/transcript.ts";

import type { AdvisorContextLike, AdvisorKind } from "../src/types.ts";

test("config defaults, validation, clamping and cached store", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "advisor.json");
	assert.deepEqual(loadConfig(file).config, DEFAULT_CONFIG);
	fs.writeFileSync(file, "{bad json");
	const bad = loadConfig(file);
	assert.match(bad.error!, /Failed to read/);
	assert.equal(bad.config, undefined);
	fs.writeFileSync(file, JSON.stringify({ model: " provider/model ", thinking: "high", maxTranscriptChars: 10, auto: { toolErrorThreshold: 99, maxCallsPerRun: 50 } }));
	const loaded = loadConfig(file);
	assert.ok(loaded.config);
	assert.equal(loaded.config.model, "provider/model");
	assert.equal(loaded.config.maxTranscriptChars, 2000);
	assert.equal(loaded.config.auto.toolErrorThreshold, 50);
	assert.equal(loaded.config.auto.maxCallsPerRun, 20);
	const store = new AdvisorConfigStore(file);
	const first = store.get();
	assert.equal(store.get().config?.model, "provider/model");
	assert.equal(store.save({ thinking: "low" }), undefined);
	assert.equal(first.config?.thinking, "high");
	assert.equal(store.get().config?.thinking, "low");
	const raw = JSON.parse(fs.readFileSync(file, "utf8"));
	assert.equal(raw.model, " provider/model ", "unselected fields stay untouched");
	assert.equal(raw.thinking, "low");
	assert.equal(saveAdvisorSettings(file, {}), undefined);
});

test("transcript is bounded and includes conversation roles", () => {
	const entries = [
		{ role: "user", content: "do the task" },
		{ role: "compactionSummary", summary: "PRIVATE tool result" },
		{ role: "branchSummary", summary: "PRIVATE prior conversation" },
		{ role: "assistant", content: [{ type: "text", text: "thinking" }, { type: "toolCall", name: "read", arguments: { path: "a.ts" } }] },
		{ role: "toolResult", toolName: "bash", isError: true, content: "boom" },
	];
	const transcript = buildTranscript(entries as never, 1000);
	assert.match(transcript, /User: do the task/);
	assert.match(transcript, /\[Earlier conversation summary withheld\]/);
	assert.match(transcript, /Assistant: thinking/);
	assert.match(transcript, /-> read/);
	assert.match(transcript, /Tool bash: ERROR/);
	assert.doesNotMatch(transcript, /a\.ts|boom|PRIVATE/);
	const truncated = buildTranscript(entries as never, 60);
	assert.match(truncated, /earlier transcript truncated/);
	assert.equal(truncated.length, 60);
	assert.equal(buildTranscript(entries as never, 20).length, 20);
	assert.equal(getLastUserRequest(entries as never), "do the task");
	assert.equal(isOkReply(" OK. "), true);
	assert.equal(isOkReply("No"), false);
});

test("prompt builders include focused context and OK sentinel", () => {
	const prompt = buildAdvisorPrompt("What now?", "User: hi", "extra");
	assert.match(prompt, /<conversation_excerpt>/);
	assert.match(prompt, /<question>\nWhat now\?/);
	assert.match(prompt, /<context>\nextra/);
	assert.match(buildFinalReviewQuestion("req", "answer"), /reply with exactly: OK/);
	assert.match(buildErrorQuestion([{ toolName: "bash" }]), /Tool bash|\[bash ERROR\]/);
});

test("model resolution inherits, honors overrides and rejects conflicts", () => {
	const model = { provider: "p", id: "m" };
	const registry = {
		find: (provider: string, id: string) => provider === "p" && id === "m" ? model : provider === "q" && id === "other" ? { provider: "q", id: "other" } : undefined,
		getAvailable: () => [model, { provider: "q", id: "other" }],
		hasConfiguredAuth: () => true,
	};
	const ctx = { model, modelRegistry: registry } as unknown as AdvisorContextLike;
	assert.equal(resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG }), model);
	assert.equal(resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG, model: "p/m" }).id, "m");
	const override = resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG, model: "p/m" }, "q");
	assert.equal(override.provider, "q");
	assert.throws(() => resolveAdvisorModel(ctx, { ...DEFAULT_CONFIG, provider: "p", model: "q/m" }), /config conflict/);
	const noAuthCtx = { model, modelRegistry: { ...registry, hasConfiguredAuth: () => false } } as unknown as AdvisorContextLike;
	assert.throws(() => resolveAdvisorModel(noAuthCtx, { ...DEFAULT_CONFIG }), /authentication/);
});

test("automatic trigger state machine fires once, respects budget and resets", async () => {
	const calls: unknown[] = [];
	const attemptFor = (kind: AdvisorKind, question: string, text: string, outcome: "ok" | "ok-suppressed" = "ok") => ({
		record: buildCallRecord({ id: "adv-test", timestamp: new Date(0).toISOString(), kind, question, outcome, answer: text, durationMs: 5, model: "p/m" }),
		result: { text, modelLabel: "p/m", provider: "p", modelId: "m" },
	});
	const auto = new AutoAdvisor({ callAdvisor: async (_ctx, _cfg, opts) => { calls.push(opts); return attemptFor(opts.kind, opts.question, "fix the command"); } });
	const cfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, maxCallsPerRun: 2 } };
	const ctx = { hasUI: false, sessionManager: { getBranch: () => [] } };
	const event = { messageEntryId: "1", message: { role: "assistant", stopReason: "toolUse" }, context: { contextMessages: [] }, toolResults: [{ toolName: "bash", isError: true, content: "boom" }], outcome: "completed", entries: [] };
	assert.equal(await auto.onTurnEnd(event as never, ctx as never, cfg), undefined);
	event.messageEntryId = "2";
	assert.equal(await auto.onTurnEnd(event as never, ctx as never, cfg), undefined);
	event.messageEntryId = "3";
	const result = await auto.onTurnEnd(event as never, ctx as never, cfg);
	assert.equal(calls.length, 1);
	assert.equal(result?.entries?.length, 1);
	const message = result.entries[0];
	assert.equal(message?.type, "custom_message");
	assert.equal(message.customType, "advisor");
	assert.match(String(message.content), /fix the command/);
	// Already gave error advice: no duplicate even with budget remaining.
	event.messageEntryId = "4";
	assert.equal(await auto.onTurnEnd(event as never, ctx as never, cfg), undefined);
	assert.equal(calls.length, 1);
	// OK replies are suppressed.
	const okAuto = new AutoAdvisor({ callAdvisor: async (_ctx, _cfg, opts) => attemptFor(opts.kind, opts.question, "OK", "ok-suppressed") });
	const okCfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1 } };
	assert.equal(await okAuto.onTurnEnd(event as never, ctx as never, okCfg), undefined);
	// A clean turn re-arms the streak, but the budget still applies.
	const clean = { ...event, messageEntryId: "5", toolResults: [] };
	await auto.onTurnEnd(clean as never, ctx as never, cfg);
	for (const id of ["6", "7", "8"]) await auto.onTurnEnd({ ...event, messageEntryId: id } as never, ctx as never, cfg);
	assert.equal(calls.length, 2);
	await auto.onTurnEnd({ ...clean, messageEntryId: "9" } as never, ctx as never, cfg);
	await auto.onTurnEnd({ ...event, messageEntryId: "10" } as never, ctx as never, okCfg);
	assert.equal(calls.length, 2);
	auto.resetRun();
	await auto.onTurnEnd(event as never, ctx as never, okCfg);
	assert.equal(calls.length, 3);
	assert.equal(isChildProcess({ PI_SUBAGENT_CHILD: "1" }), true);
	assert.equal(isChildProcess({}), false);
	assert.equal(isMainAgentContext({ mode: "tui", hasUI: true }), true);
	assert.equal(isMainAgentContext({ mode: "rpc", hasUI: true }), true);
	assert.equal(isMainAgentContext({ mode: "print", hasUI: false }), false);
	assert.equal(isMainAgentContext({ mode: "tui", hasUI: false }), false);
});
