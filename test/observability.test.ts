import assert from "node:assert/strict";
import { test } from "node:test";
import { AutoAdvisor, decideAuto, newRun } from "../src/auto.ts";
import {
	buildCallRecord, classifyOutcome, createCallId, detailsFor, executeAdvisorCall,
	formatCallSummary, formatDuration, formatTokens, kindLabel, shouldRenderEntry, summarizeUsage,
} from "../src/calls.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { readHistory } from "../src/history.ts";
import { AdvisorCallError, callAdvisor } from "../src/model.ts";
import type { AdvisorCallRecord, AdvisorKind, AutoEvidence } from "../src/types.ts";

const ctx = { hasUI: false } as never;
const tool = { kind: "tool", question: "private question", transcript: "private transcript", toolCallId: "pi-1" } as const;
const usage = { input: 1240, output: 412, totalTokens: 1652, cost: { total: 0.0123 } };
const answer = { text: "private answer", provider: "p", modelId: "m", modelLabel: "p/m", usage };
const timestamp = "2025-01-01T00:00:00.000Z";
const cfg = { ...DEFAULT_CONFIG, auto: { ...DEFAULT_CONFIG.auto, toolErrorThreshold: 1, everyNTurns: 1, maxCallsPerRun: 2 } };

function failedTurn(messageEntryId = "turn-1") {
	return {
		messageEntryId, message: { role: "assistant", stopReason: "toolUse", content: [] }, context: { contextMessages: [] },
		toolResults: [{ toolName: "bash", isError: true, content: "private diagnostic" }], outcome: "completed", entries: [],
	} as never;
}

test("classifyOutcome covers model, abort, empty and OK suppression outcomes", () => {
	assert.equal(classifyOutcome({ text: "advice" }), "ok");
	assert.equal(classifyOutcome({ text: "OK", suppressOk: true }), "ok-suppressed");
	assert.equal(classifyOutcome({ text: "OK", suppressOk: false }), "ok");
	assert.equal(classifyOutcome({ text: "OK.", suppressOk: true }), "ok-suppressed");
	assert.equal(classifyOutcome({ text: "   " }), "empty");
	assert.equal(classifyOutcome({}), "empty");
	for (const outcome of ["error", "aborted", "empty"] as const) {
		assert.equal(classifyOutcome({ error: new AdvisorCallError(outcome, "failed"), text: "OK", suppressOk: true }), outcome);
	}
	assert.equal(classifyOutcome({ error: Object.assign(new Error(), { name: "AbortError" }) }), "aborted");
	assert.equal(classifyOutcome({ error: new Error(), signalAborted: true }), "aborted");
	assert.equal(classifyOutcome({ error: new Error() }), "error");
	assert.equal(classifyOutcome({ error: "plain" }), "error");
});

test("usage, ids and record capture stay bounded without persisting free text", () => {
	assert.equal(summarizeUsage(undefined), undefined);
	assert.equal(summarizeUsage({}), undefined);
	assert.equal(summarizeUsage({ input: "x", output: null, cost: {}, totalTokens: -1 }), undefined);
	assert.deepEqual(summarizeUsage(usage), { inputTokens: 1240, outputTokens: 412, totalTokens: 1652, costUsd: 0.0123 });
	assert.deepEqual(summarizeUsage({ input: 0 }), { inputTokens: 0 });
	const id = createCallId();
	assert.match(id, /^adv-/);
	assert.notEqual(id, createCallId());
	const record = buildCallRecord({
		id, timestamp, kind: "tool", outcome: "ok", question: ` ${"q".repeat(4050)} `, answer: ` ${"a".repeat(4080)} `,
		durationMs: 12.6, model: "p/m", usage: { ...usage, unknown: "private" },
	});
	assert.equal(record.questionChars, 4050);
	assert.equal(record.answerChars, 4080);
	assert.equal(record.durationMs, 13);
	assert.equal(record.timestamp, timestamp);
	assert.equal(kindLabel(record.kind), "ask_advisor");
	assert.doesNotMatch(JSON.stringify(record), /qqq|aaa|private|injected/);
});

test("tool success wrapper records outcome, metadata and calling details", async () => {
	const statuses: (string | undefined)[] = [];
	const appended: AdvisorCallRecord[] = [];
	let clock = 1000;
	const attempt = await executeAdvisorCall(ctx, DEFAULT_CONFIG, tool, {
		callAdvisor: async (_, __, opts) => { assert.equal(opts.kind, "tool"); return answer; },
		setStatus: (text) => statuses.push(text), appendRecord: (record) => appended.push(record),
		now: () => clock += 25, nextId: () => "adv-tool1",
	});
	assert.equal(attempt.error, undefined);
	assert.equal(attempt.result?.text, answer.text);
	assert.deepEqual(appended, [attempt.record]);
	assert.deepEqual(statuses, ["adv-tool1 · asking…", undefined]);
	assert.deepEqual(detailsFor(attempt.record), {
		callId: "adv-tool1", toolCallId: "pi-1", timestamp: new Date(1025).toISOString(), kind: "tool", outcome: "ok",
		questionChars: 16, answerChars: 14, durationMs: 25, model: "p/m",
		usage: { inputTokens: 1240, outputTokens: 412, totalTokens: 1652, costUsd: 0.0123 },
	});
	assert.doesNotMatch(JSON.stringify(appended), /private/);
});

test("tool failure wrapper maps all outcomes, clears status and attaches safe error details", async () => {
	for (const [error, outcome] of [
		[new AdvisorCallError("error", "provider down"), "error"], [new AdvisorCallError("aborted", "stopped"), "aborted"],
		[new AdvisorCallError("empty", "nothing"), "empty"], [Object.assign(new Error(), { name: "AbortError" }), "aborted"],
		[new Error("private diagnostic"), "error"], ["private", "error"], [undefined, "error"],
	] as const) {
		const statuses: (string | undefined)[] = [];
		const appended: AdvisorCallRecord[] = [];
		let clock = 0;
		const attempt = await executeAdvisorCall(ctx, DEFAULT_CONFIG, tool, {
			callAdvisor: async () => { throw error; }, setStatus: (text) => statuses.push(text),
			appendRecord: (record) => appended.push(record), now: () => clock += 40, nextId: () => "adv-err",
		});
		assert.ok(attempt.error instanceof Error);
		assert.equal(attempt.result, undefined);
		const details = detailsFor(attempt.record);
		assert.equal(details.outcome, outcome);
		assert.equal(details.answerChars, 0);
		assert.equal(details.questionChars, 16);
		assert.equal(details.callId, "adv-err");
		assert.equal(details.durationMs, 40);
		assert.doesNotMatch(JSON.stringify([details, appended, attempt.error.message]), /private/);
		assert.deepEqual(statuses, ["adv-err · asking…", undefined]);
		assert.deepEqual(appended, [attempt.record]);
	}
});

test("wrapper status and append failures stay best-effort, never retry the provider", async () => {
	const statuses: (string | undefined)[] = [];
	let calls = 0;
	const attempt = await executeAdvisorCall(ctx, DEFAULT_CONFIG, tool, {
		callAdvisor: async () => { calls++; return answer; },
		setStatus: (text) => { statuses.push(text); throw new Error("ui failure"); },
		appendRecord: () => { throw new Error("disk failure"); },
	});
	assert.equal(calls, 1);
	assert.equal(attempt.record.outcome, "ok");
	assert.equal(statuses.length, 2);
	assert.equal(statuses[1], undefined);
});

test("manual calls share the wrapper and command-facing labels", async () => {
	const records: AdvisorCallRecord[] = [];
	const statuses: (string | undefined)[] = [];
	const request = { kind: "manual", question: "manual q", transcript: "" } as const;
	for (const success of [true, false]) {
		const attempt = await executeAdvisorCall(ctx, DEFAULT_CONFIG, request, {
			callAdvisor: async () => { if (success) return answer; throw new AdvisorCallError("error", "provider down"); },
			setStatus: (text) => statuses.push(text), appendRecord: (record) => records.push(record), nextId: () => `adv-${success}`,
		});
		assert.equal(kindLabel(attempt.record.kind), "Manual");
		assert.equal(attempt.record.outcome, success ? "ok" : "error");
		assert.equal(attempt.result?.text, success ? answer.text : undefined);
		assert.equal(attempt.error?.message, success ? undefined : "provider down");
	}
	assert.deepEqual(records[0]!.usage, summarizeUsage(usage));
	assert.equal(records.length, 2);
	assert.deepEqual(statuses, ["adv-true · asking…", undefined, "adv-false · asking…", undefined]);
});

function automatic(text: string | Error) {
	const records: AdvisorCallRecord[] = [];
	const statuses: (string | undefined)[] = [];
	const questions: string[] = [];
	const auto = new AutoAdvisor({ callAdvisor: (context, config, request) => {
		questions.push(request.question);
		let clock = 0;
		return executeAdvisorCall(context, config, { ...request, transcript: "" }, {
			callAdvisor: async () => { if (text instanceof Error) throw text; return { ...answer, text }; },
			setStatus: (value) => statuses.push(value), appendRecord: (record) => records.push(record),
			now: () => clock += 3400, nextId: () => `adv-auto${questions.length}`,
		});
	} });
	return { auto, records, statuses, questions };
}

test("auto advice carries the matching call id and a reproducible decision without diagnostic copies", async () => {
	const { auto, records, statuses, questions } = automatic("fix the failing command");
	const result = await auto.onTurnEnd(failedTurn(), ctx, cfg);
	assert.equal(records.length, 1);
	const record = records[0]!;
	assert.equal(record.kind, "auto-error");
	assert.equal(record.outcome, "ok");
	assert.equal(record.durationMs, 3400);
	assert.deepEqual(statuses, ["adv-auto1 · reviewing…", undefined]);
	assert.match(questions[0]!, /tool calls are failing/i);
	assert.doesNotMatch(questions[0]!, /private diagnostic/);
	assert.equal(result?.entries?.length, 1);
	const message = result?.entries?.[0];
	assert.equal(message?.type, "custom_message");
	assert.equal(message.customType, "advisor");
	assert.match(String(message.content), /fix the failing command/);
	assert.deepEqual(message.details, detailsFor(record));
	assert.equal(record.questionChars, questions[0]!.length);
	assert.doesNotMatch(JSON.stringify([record, message.details]), /private|tool calls are failing|fix the failing command/);
	const copy = structuredClone(record.auto!);
	assert.equal(decideAuto(copy).kind, "auto-error");
	assert.deepEqual(copy, record.auto);
	assert.equal(questions.length, 1, "simulation never runs the advisor");
});

test("auto OK reply records ok-suppressed, injects nothing and never falls through to progress", async () => {
	const { auto, records } = automatic("OK");
	assert.equal(await auto.onTurnEnd(failedTurn(), ctx, cfg), undefined);
	assert.equal(await auto.onTurnEnd(failedTurn(), ctx, cfg), undefined);
	assert.equal(records.length, 1);
	assert.equal(records[0]?.outcome, "ok-suppressed");
	assert.equal(records[0]?.answerChars, 2);
});

test("auto errors notify at most once, never throw and inject no message", async () => {
	const notifications: string[] = [];
	const ui = { hasUI: true, ui: { notify: (text: string) => notifications.push(text) } } as never;
	const { auto, records } = automatic(new AdvisorCallError("error", "private diagnostic"));
	assert.equal(await auto.onTurnEnd(failedTurn(), ui, cfg), undefined);
	assert.equal(records.length, 1, "the previous implementation spent both attempts in one turn");
	await auto.onTurnEnd(failedTurn("turn-2"), ui, cfg);
	await auto.onTurnEnd(failedTurn("turn-3"), ui, cfg);
	assert.deepEqual(records.map((r) => [r.kind, r.outcome]), [["auto-error", "error"], ["auto-progress", "error"]]);
	assert.equal(notifications.length, 1);
	const throwing = new AutoAdvisor({ callAdvisor: async () => { throw new Error("private wrapper bug"); } });
	assert.equal(await throwing.onTurnEnd(failedTurn(), ui, cfg), undefined);
	assert.equal(notifications.length, 2);
	for (const message of notifications) {
		assert.match(message, /Auto advisor skipped/);
		assert.doesNotMatch(message, /private/);
	}
});

test("formatting helpers and entry visibility rules", () => {
	const kinds: AdvisorKind[] = ["tool", "manual", "auto-error", "auto-final", "auto-progress"];
	assert.deepEqual(kinds.map(kindLabel), ["ask_advisor", "Manual", "Tool error guidance", "Final answer review", "Progress review"]);
	assert.deepEqual([840, 3400, 65000, 120000].map(formatDuration), ["840ms", "3.4s", "1m 5s", "2m"]);
	assert.equal(formatTokens(1240), "1,240");
	assert.equal(formatTokens(412), "412");
	assert.equal(formatCallSummary({ outcome: "ok", model: "p/m", durationMs: 3400, usage: summarizeUsage(usage), answerChars: 186 }), "ok · p/m · 3.4s · in 1,240 / out 412 tok · 186 chars");
	assert.equal(formatCallSummary({ outcome: "ok-suppressed", model: "p/m", durationMs: 840, answerChars: 2 }), "ok-suppressed · p/m · 840ms · 2 chars");
	assert.equal(formatCallSummary({ outcome: "error", durationMs: 1200 }), "error · 1.2s");
	assert.equal(formatCallSummary({ outcome: "ok", usage: { totalTokens: 42 } }), "ok · total 42 tok");
	for (const kind of kinds) {
		assert.equal(shouldRenderEntry({ kind, outcome: "ok" }), false);
		for (const outcome of ["error", "ok-suppressed", "aborted", "empty"] as const) {
			assert.equal(shouldRenderEntry({ kind, outcome }), kind !== "tool");
		}
	}
});

test("callAdvisor classifies response failures and returns actual provider metadata", async () => {
	const model = { provider: "p", id: "m" };
	const ctxFor = (response: unknown, authenticated = true) => ({
		model, modelRegistry: { find: () => model, getAvailable: () => [model], hasConfiguredAuth: () => authenticated,
			streamSimple: () => ({ result: async () => response }) },
	} as never);
	const response = { stopReason: "stop", content: [{ type: "text", text: " advice " }], provider: "p2", model: "m2", usage };
	const recorded: unknown[] = [];
	const result = await callAdvisor(ctxFor(response), DEFAULT_CONFIG, tool, (record) => recorded.push(record));
	assert.deepEqual(result, { text: "advice", modelLabel: "p2/m2", provider: "p2", modelId: "m2", usage });
	assert.deepEqual(JSON.parse(JSON.stringify(recorded)), [{ kind: "advisor", provider: "p2", model: "m2", note: "tool", usage }]);
	for (const [stopReason, outcome] of [["error", "error"], ["aborted", "aborted"], ["stop", "empty"], ["length", "error"], ["pending", "error"]]) {
		await assert.rejects(() => callAdvisor(ctxFor({ ...response, stopReason, errorMessage: "private", content: [{ type: "text", text: "   " }] }), DEFAULT_CONFIG, tool),
			(error) => error instanceof AdvisorCallError && error.outcome === outcome && !error.message.includes("private"));
	}
	await assert.rejects(() => callAdvisor(ctxFor(response, false), DEFAULT_CONFIG, tool), /authentication/);
});

test("a timeout bounds an uncooperative provider; pre-cancelled calls never start", async () => {
	let calls = 0;
	for (const signal of [AbortSignal.abort(), undefined]) {
		const attempt = await executeAdvisorCall(ctx, cfg, { ...tool, signal }, {
			timeoutMs: 10, callAdvisor: () => { calls++; return new Promise(() => {}); },
		});
		assert.equal(attempt.record.outcome, signal ? "aborted" : "error");
		assert.match(attempt.error!.message, signal ? /aborted/ : /timed out/);
		assert.equal(calls, signal ? 0 : 1);
	}
});

test("pure final review excludes progress, respects budget, and does not mutate its inputs", () => {
	const evidence: AutoEvidence = { before: newRun(), policy: { ...cfg.auto, reviewFinalAnswer: true }, turn: { final: true, failures: 0, advisorUsed: false } };
	const result = decideAuto(evidence);
	assert.equal(result.kind, "auto-final");
	assert.equal(result.state.calls, 1);
	assert.equal(decideAuto({ ...evidence, before: result.state }).kind, undefined);
	assert.equal(decideAuto({ ...evidence, policy: { ...evidence.policy, maxCallsPerRun: 0 } }).kind, undefined);
	assert.deepEqual(evidence.before, newRun());
});

test("history joins out-of-order records by id, never trusts old injected flags or renders arbitrary historical data", () => {
	const entry = (id: string) => ({ type: "custom", customType: "advisor-call", data: { kind: "tool", id, outcome: "ok", injected: true, question: "private", error: "private" } });
	const branch = [entry("adv-one"), entry("adv-two"), { type: "message", message: { role: "toolResult", toolName: "ask_advisor", toolCallId: "tool-1", details: { callId: "adv-one" } } },
		{ type: "custom", customType: "advisor-call", data: { label: "private", kind: "toString", outcome: "private", model: "\u001b[2Jprivate", usage: { costUsd: "private" } } }];
	const rows = readHistory(branch as never);
	assert.deepEqual(rows.map((r) => [r.id, r.outcome, r.result]), [[undefined, "unknown", "unknown"], ["adv-two", "ok", "unknown"], ["adv-one", "ok", "recorded"]]);
	assert.doesNotMatch(JSON.stringify(rows), /private/);
});
