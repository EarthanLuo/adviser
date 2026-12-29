import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { theme } from "./pi-stub.ts";

const hooks = registerHooks({ resolve(specifier, context, next) {
	if (["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"].includes(specifier)) {
		return { url: new URL("./pi-stub.ts", import.meta.url).href, shortCircuit: true };
	}
	return next(specifier, context);
} });
const { default: register } = await import("../index.ts");
hooks.deregister();

const success = (text: string) => ({ stopReason: "stop", content: [{ type: "text", text }], usage: { input: 12, output: 4, totalTokens: 16, cost: { total: 0 }, extra: "PRIVATE" } });
const event = (messageEntryId: string) => ({
	messageEntryId, message: { role: "assistant", stopReason: "toolUse", content: [] }, outcome: "completed",
	toolResults: [{ toolName: "bash", isError: true, content: "PRIVATE" }], entries: [], context: { contextMessages: [] },
});

type Choice = number | undefined | ((options: string[]) => number | undefined);
function fixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "adviser-entry-"));
	process.env.ADVISOR_TEST_DIR = dir;
	t.after(() => { delete process.env.ADVISOR_TEST_DIR; rmSync(dir, { recursive: true, force: true }); });
	const file = join(dir, "advisor.json");
	const commands = new Map<string, Function>();
	const events = new Map<string, Function>();
	const renderers = new Map<string, Function>();
	const tools: any[] = [];
	const messages: any[] = [], records: any[] = [], usage: any[] = [], calls: any[] = [], notices: string[] = [];
	const pi = {
		registerCommand: (name: string, item: any) => commands.set(name, item.handler),
		registerTool: (tool: any) => tools.push(tool),
		on: (name: string, fn: Function) => events.set(name, fn),
		registerEntryRenderer: (type: string, fn: Function) => renderers.set(type, fn),
		registerMessageRenderer: (type: string, fn: Function) => renderers.set(type, fn),
		appendEntry: (key: string, data: unknown) => { assert.equal(key, "advisor-call"); records.push(data); },
		appendUsage: (item: unknown) => usage.push(item),
		sendMessage: (message: unknown, options: unknown) => messages.push({ message, options }),
	};
	register(pi as never);
	const models = [{ provider: "local", id: "a" }, { provider: "remote", id: "org/b" }];
	const choices: Choice[] = [], inputs: (string | undefined)[] = [], screens: string[] = [], statuses: (string | undefined)[] = [];
	const branch: any[] = [];
	let projections = 0;
	const transport = { result: async (): Promise<unknown> => success("advice") };
	const ctx = {
		hasUI: true, mode: "tui", model: models[0],
		ui: {
			select: async (title: string, options: string[]) => {
				screens.push(title);
				assert.ok(choices.length, `Unexpected screen: ${title}`);
				const next = choices.shift();
				const index = typeof next === "function" ? next(options) : next;
				return index === undefined ? undefined : options[index];
			},
			input: async () => { screens.push("input"); return inputs.shift(); },
			setStatus: (key: string, value: string | undefined) => { assert.equal(key, "advisor"); statuses.push(value); },
			notify: (text: string) => notices.push(text),
			custom: async (_factory: Function): Promise<void> => { assert.fail("unexpected custom screen"); },
		},
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
			hasConfiguredAuth: () => true,
			streamSimple: (model: unknown, request: unknown, options: unknown) => { calls.push({ model, request, options }); return transport; },
		},
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => assert.fail("sibling branch read"),
			buildSessionProjection: () => { projections++; return { messages: [{ role: "user", content: "projected text" }] }; },
		},
	};
	return {
		file, pi, ctx, commands, tools, events, renderers, choices, inputs, screens, statuses, branch, calls, messages, records, usage, notices, transport,
		projectionCount: () => projections,
		menu: (args = "") => commands.get("advisor")!(args, ctx),
		tool: (params: unknown, signal?: AbortSignal) => tools[0].execute("pi-42", params, signal, undefined, ctx),
		emit: (name: string, value: unknown = {}) => events.get(name)!(value, ctx),
	};
}

test("only /advisor; args never bypass root, Esc steps back and discarded input leaves no trace", async (t) => {
	const f = fixture(t);
	assert.deepEqual([...f.commands.keys()], ["advisor"]);
	assert.deepEqual(f.tools.map((tool) => tool.name), ["ask_advisor"]);
	for (const args of ["--provider remote PRIVATE", "--config", "config", "PRIVATE"]) {
		f.choices.push(undefined);
		await f.menu(args);
	}
	assert.deepEqual(f.screens, Array(4).fill("Advisor"));
	f.choices.push(0, 1, 1, undefined, undefined, 1, 1, undefined, undefined, undefined);
	f.inputs.push(undefined);
	await f.menu();
	assert.deepEqual(f.screens.slice(4).map((title) => title.split(" ·")[0]), ["Advisor", "Ask", "Provider", "input", "Provider", "Ask", "Advisor", "Advisor", "Thinking", "Advisor", "Advisor"]);
	assert.equal(existsSync(f.file), false);
	assert.deepEqual([...f.records, ...f.calls, ...f.messages, ...f.notices, ...f.statuses], []);
	assert.equal(f.projectionCount(), 0);
});

test("Settings commits only the selected group, re-reads on conflict and never applies a failed save", async (t) => {
	const f = fixture(t);
	writeFileSync(f.file, JSON.stringify({ provider: "local", model: "a", auto: false, unrelated: 12 }));
	f.choices.push(1, 1, (options) => {
		writeFileSync(f.file, JSON.stringify({ provider: "remote", model: "remote/org/b", auto: false, unrelated: 13 }));
		return options.findIndex((v) => v.startsWith("high "));
	}, 1, () => {
		writeFileSync(f.file, JSON.stringify({ ...JSON.parse(readFileSync(f.file, "utf8")), thinking: "low" }));
		return 1;
	}, (options) => { assert.ok(options.includes("Thinking: low")); return undefined; }, undefined);
	await f.menu();
	assert.match(f.notices[0]!, /changed on disk/);
	assert.deepEqual(JSON.parse(readFileSync(f.file, "utf8")), { provider: "remote", model: "remote/org/b", auto: false, unrelated: 13, thinking: "low" });
	assert.equal(f.calls.length, 0);
	await f.tool({ question: "check" });
	assert.equal(f.calls[0].model.id, "org/b");
	assert.equal(f.calls[0].options.reasoning, "low");
});

test("manual provider choice is local to one call; same accounting and trace as the tool", async (t) => {
	const f = fixture(t);
	f.choices.push(0, 1, 1);
	f.inputs.push("Manual question");
	await f.menu();
	assert.equal(f.messages[0].options.triggerTurn, false);
	assert.equal(f.messages[0].message.details.callId, f.records[0].id);
	assert.match(f.messages[0].message.content, /Manual question/);
	assert.match(JSON.stringify(f.calls[0].request), /projected text/);
	assert.equal(f.calls[0].model.provider, "remote");
	assert.equal(existsSync(f.file), false);
	const result = await f.tool({ question: "Tool question", context: "PRIVATE", includeConversation: false });
	assert.equal(f.calls[1].model.provider, "local");
	assert.equal(f.calls[1].options.maxRetries, 0);
	assert.equal(f.calls[1].request.tools, undefined);
	assert.match(JSON.stringify(f.calls[1].request), /PRIVATE/);
	assert.equal(f.projectionCount(), 1);
	assert.equal(result.details.callId, f.records[1].id);
	assert.equal(result.details.toolCallId, "pi-42");
	assert.deepEqual(result.content, [{ type: "text", text: "advice" }]);
	assert.equal(f.usage.length, 2);
	assert.doesNotMatch(JSON.stringify([result.details, f.messages[0].message.details, f.usage, f.records]), /PRIVATE|question"|advice|projected text/);
	assert.equal(f.statuses.length, 4);
	assert.equal(f.statuses.at(-1), undefined);
});

test("invalid inputs and damaged config fail closed before model access", async (t) => {
	const f = fixture(t);
	for (const params of [{ question: " " }, { question: "q", context: "a".repeat(20001) }, { question: "q", provider: " " }, { question: "q", includeConversation: "false" }]) {
		assert.equal((await f.tool(params)).isError, true);
	}
	writeFileSync(f.file, "{PRIVATE");
	await f.emit("session_start");
	assert.equal((await f.tool({ question: "q" })).isError, true);
	await f.emit("turn_end", event("a"));
	f.choices.push(1, undefined);
	await f.menu();
	assert.equal(readFileSync(f.file, "utf8"), "{PRIVATE");
	assert.doesNotMatch(JSON.stringify(f.notices), /PRIVATE/);
	assert.equal(f.projectionCount(), 0);
	assert.equal(f.calls.length + f.records.length, 0);
});

test("tool and manual failures keep a safe receipt without a false success or raw diagnostics", async (t) => {
	const f = fixture(t);
	for (const outcome of ["empty", "aborted", "error"]) {
		f.transport.result = async () => ({ ...success("  "), stopReason: outcome === "empty" ? "stop" : outcome, errorMessage: "PRIVATE" });
		const result = await f.tool({ question: "q" });
		assert.equal(result.isError, true);
		assert.equal(result.details.outcome, outcome);
		assert.equal(f.records.at(-1).outcome, outcome);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
	}
	f.transport.result = async () => { throw new Error("PRIVATE"); };
	f.choices.push(0, 0);
	f.inputs.push("PRIVATE");
	await f.menu();
	assert.equal(f.records.length, 4);
	assert.equal(f.messages.length, 0);
	assert.equal(f.statuses.at(-1), undefined);
	assert.doesNotMatch(JSON.stringify([f.records, f.notices]), /PRIVATE/);
});

test("partial Pi writes never retry advice or imply a delivered result", async (t) => {
	const f = fixture(t);
	const { readHistory } = await import("../src/history.ts");
	f.pi.sendMessage = () => { throw new Error("PRIVATE"); };
	f.choices.push(0, 0);
	f.inputs.push("question");
	await f.menu();
	assert.equal(f.calls.length, 1);
	assert.match(f.notices[0]!, /delivery is unknown/);
	f.branch.push({ type: "custom", customType: "advisor-call", data: f.records[0] });
	assert.equal(readHistory(f.branch)[0]?.result, "unknown");
	f.pi.appendEntry = () => { throw new Error("PRIVATE"); };
	const result = await f.tool({ question: "next" });
	assert.equal(f.calls.length, 2);
	assert.equal(result.details.outcome, "ok");
	assert.match(f.notices[1]!, /receipt could not be confirmed/);
	f.branch.push({ type: "message", message: { role: "toolResult", toolName: "ask_advisor", toolCallId: "pi-42", details: result.details } });
	assert.deepEqual(readHistory(f.branch).map((row) => [row.kind, row.result]), [["tool", "recorded"], ["manual", "unknown"]]);
	assert.doesNotMatch(JSON.stringify(f.notices), /PRIVATE/);
	assert.equal(f.calls.length, 2);
});

test("automatic actions deduplicate on Pi message id and reset only at a new user run or branch", async (t) => {
	const f = fixture(t);
	writeFileSync(f.file, JSON.stringify({ auto: { toolErrorThreshold: 1, everyNTurns: 1, maxCallsPerRun: 1 } }));
	await f.emit("turn_end", { ...event("aborted"), outcome: "aborted" });
	await f.emit("turn_end", { ...event("recursive"), toolResults: [{ toolName: "ask_advisor", isError: true }] });
	assert.equal(f.calls.length, 0);
	const value = await f.emit("turn_end", { ...event("a"), entries: [{ type: "custom", customType: "prior" }] });
	assert.deepEqual(value.entries.map((entry: any) => entry.customType), ["prior", "advisor"]);
	assert.equal(value.continue, undefined);
	await f.emit("turn_end", event("a"));
	await f.emit("before_agent_start", { messageType: "custom" });
	await f.emit("turn_end", event("b"));
	assert.equal(f.calls.length, 1);
	await f.emit("before_agent_start", { messageType: "user" });
	await f.emit("turn_end", event("c"));
	assert.equal(f.calls.length, 2);
	await f.emit("session_tree");
	assert.equal(f.calls.length, 2);
	await f.emit("turn_end", event("d"));
	assert.equal(f.calls.length, 3);
	assert.doesNotMatch(JSON.stringify([f.calls, f.records]), /PRIVATE/);
});

test("final review honors prior context edits, continues once, and never leaks omitted content", async (t) => {
	const f = fixture(t);
	writeFileSync(f.file, JSON.stringify({ auto: { reviewFinalAnswer: true, everyNTurns: 1, maxCallsPerRun: 3 } }));
	const turn = (id: string, messages: unknown[]) => ({
		...event(id), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "PRIVATE" }] }, toolResults: [],
		context: { contextEntries: [{ sourceEntry: { id }, messages }], contextMessages: [{ role: "user", content: "request" }, ...messages] },
	});
	assert.equal(await f.emit("turn_end", turn("omitted", [])), undefined);
	const response = [{ role: "assistant", content: [{ type: "text", text: "replacement" }] }];
	const decision = await f.emit("turn_end", turn("final", response));
	assert.equal(decision.continue, true);
	assert.equal(decision.entries[0].details.kind, "auto-final");
	assert.equal(await f.emit("turn_end", turn("revised", response)), undefined);
	assert.equal(f.calls.length, 1);
	assert.match(JSON.stringify(f.calls), /replacement/);
	assert.doesNotMatch(JSON.stringify(f.calls), /PRIVATE/);
});

test("a provider-only override cannot select an implicit cross-provider router", async (t) => {
	const f = fixture(t);
	Object.assign(f.ctx.modelRegistry.getAvailable()[1]!, { api: "pi-virtual" });
	assert.equal((await f.tool({ question: "q", provider: "remote" })).isError, true);
	assert.equal(f.calls.length, 0);
});

test("history and legacy renderers are passive, metadata-only, narrow and safe", async (t) => {
	const f = fixture(t);
	const data = { id: "adv-sample", kind: "auto-final", outcome: "error", error: "PRIVATE", model: "\x1b[2JPRIVATE", label: "PRIVATE" };
	f.branch.push({ type: "custom", customType: "advisor-call", data });
	const before = structuredClone(f.branch);
	f.ctx.ui.custom = async (factory) => {
		const view = factory({ terminal: { rows: 30 }, requestRender() {} }, theme, { matches: () => false }, () => {});
		assert.match(view.render(90).join("\n"), /Final answer review.*error/);
		for (const key of ["j", "pageDown", "pageUp", "k", "q"]) {
			view.handleInput(key);
			const lines: string[] = view.render(12);
			assert.ok(lines.every((line) => line.length <= 12));
			assert.doesNotMatch(lines.join(""), /PRIVATE|\x1b/);
		}
	};
	f.choices.push(2, undefined);
	await f.menu();
	for (const expanded of [false, true]) {
		const receipt = f.renderers.get("advisor-call")!({ data }, { expanded }, theme);
		assert.doesNotMatch(receipt.render().join(""), /PRIVATE|\x1b/);
		const tool = f.tools[0];
		const row = tool.renderResult({ content: [{ type: "text", text: "PRIVATE" }] }, { expanded }, theme, { isError: true });
		assert.match(row.render().join(""), /error/);
		assert.doesNotMatch(row.render().join(""), /PRIVATE|ok/);
		const message = f.renderers.get("advisor")!({ content: "\x1b[2Jvalid", details: { kind: "manual" } }, { expanded }, theme);
		assert.doesNotMatch(message.render().join(""), /\x1b/);
	}
	assert.deepEqual(f.branch, before);
	assert.equal(f.projectionCount() + f.calls.length + f.records.length + f.usage.length + f.messages.length, 0);
	assert.equal(existsSync(f.file), false);
});

test("an ignored cancellation keeps the transport slot until settlement, without late writes", async (t) => {
	const f = fixture(t);
	const pending = Promise.withResolvers<unknown>();
	f.transport.result = () => pending.promise;
	const controller = new AbortController();
	const call = f.tool({ question: "first" }, controller.signal);
	controller.abort();
	const result = await call;
	assert.equal(result.details.outcome, "aborted");
	assert.equal(result.isError, true);
	assert.equal((await f.tool({ question: "second" })).isError, true);
	assert.equal(f.calls.length, 1);
	pending.resolve(success("late"));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(f.usage.length, 0);
	assert.equal(f.records.length, 1);
	f.transport.result = async () => success("ready");
	assert.equal((await f.tool({ question: "third" })).details.outcome, "ok");
});

test("shutdown aborts in-flight advice, discards late usage/results, and prevents overlapping work", async (t) => {
	const f = fixture(t);
	const pending = Promise.withResolvers<unknown>();
	f.transport.result = () => pending.promise;
	f.choices.push(0, 0);
	f.inputs.push("manual");
	const command = f.menu();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(f.calls.length, 1);
	assert.equal((await f.tool({ question: "overlap" })).isError, true);
	await f.emit("session_shutdown");
	assert.equal(f.calls[0].options.signal.aborted, true);
	await command;
	pending.resolve(success("late"));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(f.calls.length, 1);
	assert.equal(f.statuses.at(-1), undefined);
	assert.deepEqual([...f.records, ...f.messages, ...f.usage, ...f.notices], []);
});

test("child registration and dynamic access are denied; print/json cannot trigger work; visible RPC can ask", async (t) => {
	const f = fixture(t);
	process.env.PI_SUBAGENT_CHILD = "1";
	try {
		register(new Proxy({}, { get() { assert.fail("child touched Pi"); } }) as never);
		await f.menu();
		assert.equal((await f.tool({ question: "PRIVATE" })).isError, true);
		await f.emit("turn_end", event("child"));
	} finally { delete process.env.PI_SUBAGENT_CHILD; }
	for (const mode of ["print", "json", "tui"]) {
		Object.assign(f.ctx, { mode, hasUI: false });
		await f.menu();
		assert.equal((await f.tool({ question: "PRIVATE" })).isError, true);
		await f.emit("turn_end", event(mode));
	}
	assert.deepEqual([...f.screens, ...f.records, ...f.calls, ...f.messages, ...f.notices], []);
	Object.assign(f.ctx, { mode: "rpc", hasUI: true });
	f.choices.push((options) => { assert.deepEqual(options, ["Ask"]); return undefined; });
	await f.menu();
	assert.equal((await f.tool({ question: "visible" })).details.outcome, "ok");
});
