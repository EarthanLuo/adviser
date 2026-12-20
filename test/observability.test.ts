import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoAdvisor } from "../src/auto.ts";
import {
	MAX_CAPTURE_CHARS,
	buildCallRecord,
	buildToolErrorDetails,
	buildToolSuccessDetails,
	classifyOutcome,
	createCallId,
	executeAdvisorCall,
	formatCallSummary,
	formatDuration,
	formatTokens,
	kindLabel,
	shouldRenderEntry,
	summarizeUsage,
} from "../src/calls.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { AdvisorCallError, callAdvisor } from "../src/model.ts";
import type { AdvisorCallRecord } from "../src/types.ts";

test("classifyOutcome covers model, abort and OK suppression outcomes", () => {
	assert.equal(classifyOutcome({ text: "advice" }), "ok");
	assert.equal(classifyOutcome({ text: "OK", suppressOk: true }), "ok-suppressed");
	assert.equal(classifyOutcome({ text: "OK", suppressOk: false }), "ok");
	assert.equal(classifyOutcome({ text: "OK." , suppressOk: true }), "ok-suppressed");
	assert.equal(classifyOutcome({ text: "OK", suppressOk: true, error: new AdvisorCallError("error", "boom") }), "error");
	assert.equal(classifyOutcome({ error: new AdvisorCallError("aborted", "stopped") }), "aborted");
	assert.equal(classifyOutcome({ error: new AdvisorCallError("empty", "blank") }), "empty");
	assert.equal(classifyOutcome({ error: Object.assign(new Error("stop"), { name: "AbortError" }) }), "aborted");
	assert.equal(classifyOutcome({ error: new Error("generic"), signalAborted: true }), "aborted");
	assert.equal(classifyOutcome({ error: new Error("generic") }), "error");
	assert.equal(classifyOutcome({ error: "plain" }), "error");
});

test("usage summary, call ids and record capture stay bounded", () => {
	assert.equal(summarizeUsage(undefined), undefined);
	assert.equal(summarizeUsage({}), undefined);
	assert.equal(summarizeUsage({ input: "x", output: null, cost: {} }), undefined);
	assert.deepEqual(summarizeUsage({ input: 1, output: 2, totalTokens: 3, cost: { total: 0.5 } }), {
		inputTokens: 1,
		outputTokens: 2,
		totalTokens: 3,
		costUsd: 0.5,
	});
	assert.deepEqual(summarizeUsage({ input: 0 }), { inputTokens: 0 });
	assert.equal(MAX_CAPTURE_CHARS, 4000);
	const id1 = createCallId();
	const id2 = createCallId();
	assert.match(id1, /^adv-/);
	assert.notEqual(id1, id2);
	const question = "q".repeat(MAX_CAPTURE_CHARS + 50);
	const answer = "a".repeat(MAX_CAPTURE_CHARS + 80);
	const record = buildCallRecord({
		id: "adv-record",
		kind: "tool",
		question: `  ${question}  `,
		outcome: "ok",
		answer: `  ${answer}  `,
		durationMs: 12.6,
		model: "p/m",
		provider: "p",
		modelId: "m",
		usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.01 } },
		error: new Error("x".repeat(MAX_CAPTURE_CHARS + 10)),
		timestamp: "2025-01-01T00:00:00.000Z",
	});
	assert.equal(record.questionChars, question.length);
	assert.equal(record.question.length, MAX_CAPTURE_CHARS + 1);
	assert.ok(record.question.endsWith("…"));
	assert.equal(record.answerChars, answer.length);
	assert.equal(record.answer.length, MAX_CAPTURE_CHARS + 1);
	assert.equal(record.error?.length, MAX_CAPTURE_CHARS + 1);
	assert.equal(record.durationMs, 13);
	assert.equal(record.injected, true);
	assert.equal(record.label, "ask_advisor");
	assert.equal(record.timestamp, "2025-01-01T00:00:00.000Z");
});

test("tool success wrapper records outcome, metadata and calling details", async () => {
	const statuses: (string | undefined)[] = [];
	const appended: AdvisorCallRecord[] = [];
	const longQuestion = "q".repeat(MAX_CAPTURE_CHARS + 250);
	const longAnswer = "a".repeat(MAX_CAPTURE_CHARS + 120);
	const rawUsage = { input: 1240, output: 412, totalTokens: 1652, cost: { total: 0.0123 } };
	let seenOpts: any;
	let clock = 1000;
	const attempt = await executeAdvisorCall({}, DEFAULT_CONFIG, {
		question: ` ${longQuestion} `,
		transcript: "",
		kind: "tool",
	}, {
		callAdvisor: async (_ctx, _cfg, opts) => {
			seenOpts = opts;
			return { text: ` ${longAnswer} `, modelLabel: "p/m", provider: "p", modelId: "m", usage: rawUsage };
		},
		setStatus: (text) => statuses.push(text),
		appendRecord: (record) => appended.push(record),
		now: () => {
			clock += 25;
			return clock;
		},
		nextId: () => "adv-tool1",
	});
	assert.equal(seenOpts.kind, "tool");
	assert.equal(attempt.error, undefined);
	assert.ok(attempt.result);
	assert.equal(attempt.result.text, ` ${longAnswer} `);
	const record = attempt.record;
	assert.equal(record.id, "adv-tool1");
	assert.equal(record.kind, "tool");
	assert.equal(record.label, "ask_advisor");
	assert.equal(record.outcome, "ok");
	assert.equal(record.injected, true);
	assert.equal(record.questionChars, longQuestion.length);
	assert.equal(record.question.length, MAX_CAPTURE_CHARS + 1);
	assert.ok(record.question.endsWith("…"));
	assert.equal(record.answerChars, longAnswer.length);
	assert.equal(record.answer.length, MAX_CAPTURE_CHARS + 1);
	assert.deepEqual(record.usage, { inputTokens: 1240, outputTokens: 412, totalTokens: 1652, costUsd: 0.0123 });
	assert.equal(record.provider, "p");
	assert.equal(record.modelId, "m");
	assert.equal(record.model, "p/m");
	assert.equal(record.durationMs, 25);
	assert.match(record.timestamp, /^\d{4}-\d{2}-\d{2}T/);
	assert.deepEqual(statuses, ["adv-tool1 · asking…", undefined]);
	assert.equal(appended.length, 1);
	assert.deepEqual(appended[0], record);
	const details = buildToolSuccessDetails("full question", attempt as any);
	assert.equal(details.question, "full question");
	assert.equal(details.advice, ` ${longAnswer} `);
	assert.equal(details.model, "p/m");
	assert.equal(details.callId, "adv-tool1");
	assert.equal(details.outcome, "ok");
	assert.equal(details.durationMs, 25);
	assert.equal(details.answerChars, longAnswer.length);
	assert.deepEqual(details.usage, record.usage);
});

test("tool failure wrapper maps all outcomes, clears status and attaches error details", async () => {
	const cases: Array<{ error: unknown; signalAborted?: boolean; outcome: string }> = [
		{ error: new AdvisorCallError("error", "boom"), outcome: "error" },
		{ error: new AdvisorCallError("aborted", "stopped"), outcome: "aborted" },
		{ error: new AdvisorCallError("empty", "nothing"), outcome: "empty" },
		{ error: Object.assign(new Error("aborted"), { name: "AbortError" }), outcome: "aborted" },
		{ error: new Error("generic"), signalAborted: true, outcome: "aborted" },
		{ error: new Error("generic"), outcome: "error" },
		{ error: "plain", outcome: "error" },
	];
	for (const item of cases) {
		const statuses: (string | undefined)[] = [];
		const appended: AdvisorCallRecord[] = [];
		const controller = new AbortController();
		if (item.signalAborted) controller.abort();
		const attempt = await executeAdvisorCall({}, DEFAULT_CONFIG, {
			question: "q",
			transcript: "",
			kind: "tool",
			signal: controller.signal,
		}, {
			callAdvisor: async () => {
				throw item.error;
			},
			setStatus: (text) => statuses.push(text),
			appendRecord: (record) => appended.push(record),
		});
		assert.ok(attempt.error instanceof Error);
		assert.equal(attempt.result, undefined);
		assert.equal(attempt.record.outcome, item.outcome);
		assert.equal(attempt.record.injected, false);
		assert.equal(attempt.record.answer, "");
		assert.equal(attempt.record.answerChars, 0);
		assert.equal(attempt.record.question, "q");
		assert.equal(attempt.record.questionChars, 1);
		assert.equal(statuses.length, 2);
		assert.match(statuses[0]!, / · asking…$/);
		assert.equal(statuses[1], undefined);
		assert.equal(appended.length, 1);
	}
	let clock = 500;
	const failure = await executeAdvisorCall({}, DEFAULT_CONFIG, {
		question: "question",
		transcript: "",
		kind: "tool",
	}, {
		callAdvisor: async () => {
			throw new AdvisorCallError("error", "provider down");
		},
		nextId: () => "adv-err",
		now: () => {
			clock += 40;
			return clock;
		},
	});
	const details = buildToolErrorDetails("question", failure as any);
	assert.equal(details.question, "question");
	assert.equal(details.error, "provider down");
	assert.equal(details.callId, "adv-err");
	assert.equal(details.outcome, "error");
	assert.equal(details.durationMs, 40);
	assert.equal(details.answerChars, 0);
});

test("wrapper status and append failures stay best-effort", async () => {
	const statuses: (string | undefined)[] = [];
	const attempt = await executeAdvisorCall({}, DEFAULT_CONFIG, { question: "q", transcript: "", kind: "manual" }, {
		callAdvisor: async () => ({ text: "ok", modelLabel: "p/m" }),
		setStatus: (text) => {
			statuses.push(text);
			throw new Error("ui failure");
		},
		appendRecord: () => {
			throw new Error("disk failure");
		},
	});
	assert.equal(attempt.record.outcome, "ok");
	assert.equal(statuses.length, 2);
	assert.equal(statuses[1], undefined);
});

test("manual calls share the wrapper and command-facing labels", async () => {
	const records: AdvisorCallRecord[] = [];
	const statuses: (string | undefined)[] = [];
	const success = await executeAdvisorCall({}, DEFAULT_CONFIG, { question: "manual q", transcript: "", kind: "manual" }, {
		callAdvisor: async () => ({
			text: "manual advice",
			modelLabel: "p/m",
			provider: "p",
			modelId: "m",
			usage: { input: 10, output: 20, totalTokens: 30 },
		}),
		setStatus: (text) => statuses.push(text),
		appendRecord: (record) => records.push(record),
		nextId: () => "adv-manual1",
		now: () => 0,
	});
	assert.equal(success.error, undefined);
	assert.equal(success.result?.text, "manual advice");
	assert.equal(success.record.kind, "manual");
	assert.equal(success.record.label, "Manual");
	assert.equal(success.record.outcome, "ok");
	assert.equal(success.record.injected, true);
	assert.deepEqual(success.record.usage, { inputTokens: 10, outputTokens: 20, totalTokens: 30 });
	assert.deepEqual(statuses, ["adv-manual1 · asking…", undefined]);
	assert.equal(records.length, 1);
	const failed = await executeAdvisorCall({}, DEFAULT_CONFIG, { question: "manual q", transcript: "", kind: "manual" }, {
		callAdvisor: async () => {
			throw new AdvisorCallError("error", "provider down");
		},
		appendRecord: (record) => records.push(record),
		nextId: () => "adv-manual2",
	});
	assert.equal(failed.record.kind, "manual");
	assert.equal(failed.record.label, "Manual");
	assert.equal(failed.record.outcome, "error");
	assert.equal(failed.record.error, "provider down");
	assert.equal(failed.record.injected, false);
	assert.equal(failed.result, undefined);
	assert.equal(failed.error?.message, "provider down");
	assert.equal(records.length, 2);
});

test("auto advice uses the record question and enriched message details", async () => {
	const calls: any[] = [];
	const records: AdvisorCallRecord[] = [];
	const statuses: (string | undefined)[] = [];
	const auto = new AutoAdvisor({
		callAdvisor: async (ctx, cfg, opts) => {
			calls.push(opts);
			let clock = 500;
			return executeAdvisorCall(ctx, cfg, opts, {
				callAdvisor: async () => ({
					text: "fix the failing command",
					modelLabel: "p/m",
					provider: "p",
					modelId: "m",
					usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0.002 } },
				}),
				setStatus: (text) => statuses.push(text),
				appendRecord: (record) => records.push(record),
				now: () => {
					clock += 3400;
					return clock;
				},
				nextId: () => "adv-auto1",
			});
		},
	});
	const cfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1, maxCallsPerRun: 1 } };
	const ctx = { hasUI: false, sessionManager: { getBranch: () => [] } };
	const event = { toolResults: [{ toolName: "bash", isError: true, content: "boom" }], outcome: "completed", entries: [] };
	const result = await auto.onTurnEnd(event as never, ctx as never, cfg);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].kind, "auto-error");
	assert.equal(calls[0].suppressOk, true);
	assert.equal(records.length, 1);
	const record = records[0]!;
	assert.equal(record.kind, "auto-error");
	assert.equal(record.label, "Tool error guidance");
	assert.equal(record.outcome, "ok");
	assert.equal(record.answer, "fix the failing command");
	assert.equal(record.durationMs, 3400);
	assert.deepEqual(statuses, ["adv-auto1 · reviewing…", undefined]);
	assert.ok(result);
	assert.equal(result.entries.length, 1);
	const message = result.entries[0];
	assert.equal(message.customType, "advisor");
	assert.equal(message.details.kind, "auto-error");
	assert.equal(message.details.label, "Tool error guidance");
	assert.equal(message.details.callId, "adv-auto1");
	assert.equal(message.details.outcome, "ok");
	assert.equal(message.details.durationMs, 3400);
	assert.equal(message.details.answerChars, "fix the failing command".length);
	assert.deepEqual(message.details.usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.002 });
	assert.equal(message.details.question, record.question);
	assert.match(record.question, /tool calls are failing/i);
	assert.notEqual(message.details.question, "Tool calls are failing repeatedly");
});

test("auto OK reply records ok-suppressed and injects no message", async () => {
	const calls: any[] = [];
	const records: AdvisorCallRecord[] = [];
	const auto = new AutoAdvisor({
		callAdvisor: async (ctx, cfg, opts) => {
			calls.push(opts);
			return executeAdvisorCall(ctx, cfg, opts, {
				callAdvisor: async () => ({ text: "OK", modelLabel: "p/m" }),
				appendRecord: (record) => records.push(record),
				nextId: () => "adv-ok",
			});
		},
	});
	const cfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1 } };
	const ctx = { hasUI: false, sessionManager: { getBranch: () => [] } };
	const event = { toolResults: [{ toolName: "bash", isError: true, content: "boom" }], outcome: "completed", entries: [] };
	const result = await auto.onTurnEnd(event as never, ctx as never, cfg);
	assert.equal(result, undefined);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].suppressOk, true);
	assert.equal(records.length, 1);
	const record = records[0]!;
	assert.equal(record.outcome, "ok-suppressed");
	assert.equal(record.answer, "OK");
	assert.equal(record.answerChars, 2);
	assert.equal(record.injected, false);
});

test("auto errors notify at most once, never throw and inject no message", async () => {
	const notifications: string[] = [];
	const records: AdvisorCallRecord[] = [];
	let calls = 0;
	const auto = new AutoAdvisor({
		callAdvisor: async (ctx, cfg, opts) => {
			calls++;
			return executeAdvisorCall(ctx, cfg, opts, {
				callAdvisor: async () => {
					throw new AdvisorCallError("error", "provider down");
				},
				appendRecord: (record) => records.push(record),
			});
		},
	});
	const cfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1, everyNTurns: 1, maxCallsPerRun: 2 } };
	const ctx = {
		hasUI: true,
		ui: { notify: (message: string) => notifications.push(message) },
		sessionManager: { getBranch: () => [] },
	};
	const event = { toolResults: [{ toolName: "bash", isError: true, content: "boom" }], outcome: "completed", entries: [] };
	const result = await auto.onTurnEnd(event as never, ctx as never, cfg);
	assert.equal(result, undefined);
	assert.equal(calls, 2);
	assert.equal(records.length, 2);
	assert.ok(records.every((record) => record.outcome === "error"));
	assert.equal(notifications.length, 1);
	assert.match(notifications[0]!, /Auto advisor skipped: provider down/);
	await auto.onTurnEnd(event as never, ctx as never, cfg);
	assert.equal(notifications.length, 1);
	const thrownNotifications: string[] = [];
	const throwingAuto = new AutoAdvisor({
		callAdvisor: async () => {
			throw new Error("wrapper bug");
		},
	});
	const thrownCtx = {
		hasUI: true,
		ui: { notify: (message: string) => thrownNotifications.push(message) },
		sessionManager: { getBranch: () => [] },
	};
	const thrownResult = await throwingAuto.onTurnEnd(event as never, thrownCtx as never, { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1 } });
	assert.equal(thrownResult, undefined);
	assert.equal(thrownNotifications.length, 1);
	assert.match(thrownNotifications[0]!, /Auto advisor skipped: wrapper bug/);
});

test("formatting helpers and entry visibility rules", () => {
	assert.equal(kindLabel("tool"), "ask_advisor");
	assert.equal(kindLabel("manual"), "Manual");
	assert.equal(kindLabel("auto-error"), "Tool error guidance");
	assert.equal(kindLabel("auto-final"), "Final answer review");
	assert.equal(kindLabel("auto-progress"), "Progress review");
	assert.equal(formatDuration(840), "840ms");
	assert.equal(formatDuration(3400), "3.4s");
	assert.equal(formatDuration(65_000), "1m 5s");
	assert.equal(formatDuration(120_000), "2m");
	assert.equal(formatTokens(1240), "1,240");
	assert.equal(formatTokens(412), "412");
	const summaryRecord = buildCallRecord({
		id: "adv-summary",
		kind: "manual",
		question: "q",
		outcome: "ok",
		answer: "x".repeat(186),
		durationMs: 3400,
		model: "p/m",
		provider: "p",
		modelId: "m",
		usage: { input: 1240, output: 412, totalTokens: 1652 },
	});
	assert.equal(formatCallSummary(summaryRecord), "ok · p/m · 3.4s · in 1,240 / out 412 tok · 186 chars");
	const noUsage = buildCallRecord({
		id: "adv-no-usage",
		kind: "manual",
		question: "q",
		outcome: "ok-suppressed",
		answer: "OK",
		durationMs: 840,
		model: "p/m",
	});
	assert.equal(formatCallSummary(noUsage), "ok-suppressed · p/m · 840ms · 2 chars");
	assert.equal(formatCallSummary({ outcome: "error", durationMs: 1200 }), "error · 1.2s");
	assert.equal(formatCallSummary({ outcome: "ok", usage: { totalTokens: 42 } }), "ok · total 42 tok");
	const visible = (kind: any, outcome: any) => shouldRenderEntry({ kind, outcome });
	assert.equal(visible("tool", "ok"), false);
	assert.equal(visible("tool", "error"), false);
	assert.equal(visible("manual", "ok"), false);
	assert.equal(visible("manual", "error"), true);
	assert.equal(visible("manual", "ok-suppressed"), true);
	assert.equal(visible("auto-final", "ok"), false);
	assert.equal(visible("auto-final", "ok-suppressed"), true);
	assert.equal(visible("auto-error", "error"), true);
	assert.equal(visible("auto-progress", "empty"), true);
});

test("callAdvisor classifies response failures and returns provider metadata", async () => {
	const model = { provider: "p", id: "m" };
	const ctxFor = (response: any, authenticated = true) => ({
		model,
		modelRegistry: {
			find: () => model,
			getAvailable: () => [model],
			hasConfiguredAuth: () => authenticated,
			streamSimple: () => ({ result: async () => response }),
		},
	});
	const cfg = { ...DEFAULT_CONFIG, model: "p/m" };
	const usage = { input: 10, output: 5, totalTokens: 15, cost: { total: 0.1 } };
	const recorded: any[] = [];
	const result = await callAdvisor(
		ctxFor({ stopReason: "stop", content: [{ type: "text", text: " advice " }], provider: "p2", model: "m2", usage }) as any,
		cfg,
		{ question: "q", transcript: "", kind: "tool", suppressOk: true },
		(record) => recorded.push(record),
	);
	assert.equal(result.text, "advice");
	assert.equal(result.modelLabel, "p/m");
	assert.equal(result.provider, "p2");
	assert.equal(result.modelId, "m2");
	assert.deepEqual(result.usage, usage);
	assert.equal(recorded.length, 1);
	assert.equal(recorded[0].provider, "p2");
	assert.equal(recorded[0].model, "m2");
	assert.deepEqual(recorded[0].usage, usage);
	await assert.rejects(
		() => callAdvisor(ctxFor({ stopReason: "error", errorMessage: "upstream", content: [] }) as any, cfg, { question: "q", transcript: "", kind: "tool" }),
		(error: any) => error instanceof AdvisorCallError && error.outcome === "error" && error.message === "upstream",
	);
	await assert.rejects(
		() => callAdvisor(ctxFor({ stopReason: "aborted", content: [] }) as any, cfg, { question: "q", transcript: "", kind: "tool" }),
		(error: any) => error instanceof AdvisorCallError && error.outcome === "aborted",
	);
	await assert.rejects(
		() => callAdvisor(ctxFor({ stopReason: "stop", content: [{ type: "text", text: "   " }] }) as any, cfg, { question: "q", transcript: "", kind: "tool" }),
		(error: any) => error instanceof AdvisorCallError && error.outcome === "empty",
	);
	await assert.rejects(
		() => callAdvisor(ctxFor({ stopReason: "stop", content: [] }, false) as any, cfg, { question: "q", transcript: "", kind: "tool" }),
		(error: any) => error instanceof Error && !(error instanceof AdvisorCallError) && /authentication/.test(error.message),
	);
});
