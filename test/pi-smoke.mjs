// Drive the installed Pi CLI's real interactive mode through pipes, using only synthetic loopback responses.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

const cli = process.argv[2];
assert.ok(cli, "Pass the installed pi-coding-agent/dist/bundle/cli.js path");
const dir = mkdtempSync(join(tmpdir(), "adviser-pi-"));
const calls = [];
let mainTurns = 0;
const server = createServer(async (req, res) => {
	let body = "";
	for await (const chunk of req) body += chunk;
	const { model, tools, messages } = JSON.parse(body);
	calls.push(model);
	const advisor = model === "reviewer";
	if (advisor) assert.equal(tools?.length ?? 0, 0);
	if (!advisor) {
		mainTurns++;
		assert.equal(tools.filter((item) => item.function.name === "ask_advisor").length, 1);
	}
	const tool = !advisor && (mainTurns === 1 || mainTurns === 3);
	const question = JSON.stringify(messages.at(-1));
	const text = !advisor ? "MAIN_DONE" : question.includes("final response") ? "OK" : question.includes("FAIL_Q") ? "  "
		: question.includes("TOOL_Q") ? "TOOL_ADVICE" : "MANUAL_ADVICE";
	const delta = tool ? { tool_calls: [{ index: 0, id: `check_${mainTurns}`, type: "function", function: {
		name: "ask_advisor", arguments: JSON.stringify({ question: mainTurns === 1 ? "TOOL_Q" : "FAIL_Q", includeConversation: false }),
	} }] } : { content: text };
	res.writeHead(200, { "Content-Type": "text/event-stream" });
	for (const [part, finish_reason] of [[{ role: "assistant" }, null], [delta, null], [{}, tool ? "tool_calls" : "stop"]]) {
		const data = { id: "fixture", object: "chat.completion.chunk", model, created: 1, choices: [{ index: 0, delta: part, finish_reason }] };
		res.write(`data: ${JSON.stringify(data)}\n\n`);
	}
	res.end("data: [DONE]\n\n");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const write = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
write("settings.json", { packages: [fileURLToPath(new URL("../", import.meta.url))], retry: { enabled: false }, theme: "dark" });
write("models.json", { providers: { smoke: {
	baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic",
	models: [{ id: "main" }, { id: "reviewer" }],
} } });
write("advisor.json", { provider: "smoke", model: "reviewer", auto: { reviewFinalAnswer: true } });
const env = { HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", TERM: "xterm-256color" };
for (const key of ["PATH", "SystemRoot", "COMSPEC", "TEMP", "TMP"]) if (process.env[key]) env[key] = process.env[key];
const terminal = `
	import { pathToFileURL } from 'node:url';
	process.stdin.isTTY = process.stdout.isTTY = true;
	process.stdout.columns = 66;
	process.stdout.rows = 32;
	await import(pathToFileURL(process.argv[1]));
`;
const child = spawn(process.execPath, ["--input-type=module", "-e", terminal, resolve(cli), "--offline", "--no-approve", "--no-context-files", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-builtin-tools", "--model", "smoke/main"], { env, cwd: dir });
let output = "";
for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (data) => { output += data; });
const plain = () => stripVTControlCharacters(output).replace(/\s+/g, " ");
async function expect(text) {
	for (let i = 0; i < 300 && child.exitCode === null; i++) {
		const frame = plain();
		const index = frame.indexOf(text);
		if (index >= 0) {
			console.log(`Pi TUI: ${text}`);
			output = frame.slice(index + text.length);
			return;
		}
		await wait(50);
	}
	throw new Error(`Missing ${text} (exit ${child.exitCode}, requests ${calls}): ${plain().slice(-900)}`);
}
async function keys(...parts) {
	for (const part of parts) {
		await wait(110);
		child.stdin.write(part);
	}
}
const enter = "\r", esc = "\x1b", down = "\x1b[B";
try {
	await expect("main");
	await keys("/advisor --config", enter);
	await expect("Call history");
	await keys(down, enter);
	await expect("Thinking:");
	await keys(enter);
	await expect("Inherit session model");
	await keys(esc, down, enter);
	await expect("Inherit session thinking");
	await keys(down, enter);
	await expect("Thinking: off");
	assert.deepEqual(JSON.parse(readFileSync(join(dir, "advisor.json"))), { provider: "smoke", model: "reviewer", auto: { reviewFinalAnswer: true }, thinking: "off" });
	await keys(esc);
	await expect("Call history");
	assert.deepEqual(calls, []);
	await keys(enter, enter);
	await expect("Ask Advisor");
	await keys("MANUAL_Q", enter);
	await expect("MANUAL_ADVICE");
	await keys("run fixture", enter);
	await expect("TOOL_ADVICE");
	await expect("ok-suppressed");
	output = "";
	await keys("\x0f");
	await expect("question");
	await keys("/reload", enter);
	await expect("Reloaded");
	await keys("/advisor", enter, down, down, enter);
	await expect("Call history (3)");
	await keys(esc, esc);
	assert.deepEqual(calls, ["reviewer", "main", "reviewer", "main", "reviewer"]);
	output = "";
	await keys("failure fixture", enter);
	await expect("empty response");
	await expect("ok-suppressed");
	assert.deepEqual(calls.slice(5), ["main", "reviewer", "main", "reviewer"]);
	const session = readdirSync(join(dir, "sessions"), { recursive: true }).find((file) => file.endsWith(".jsonl"));
	const entries = readFileSync(join(dir, "sessions", session), "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const receipts = entries.filter((entry) => entry.customType === "advisor-call").map((entry) => entry.data);
	assert.deepEqual(receipts.map((r) => [r.kind, r.outcome]), [
		["manual", "ok"], ["tool", "ok"], ["auto-final", "ok-suppressed"], ["tool", "empty"], ["auto-final", "ok-suppressed"],
	]);
	const results = entries.filter((entry) => entry.message?.toolName === "ask_advisor").map((entry) => entry.message);
	assert.deepEqual(results.map((result) => result.isError), [false, true]);
	for (const [index, result] of results.entries()) {
		const receipt = receipts[1 + index * 2];
		assert.equal(result.details.callId, receipt.id);
		assert.equal(result.toolCallId, receipt.toolCallId);
		assert.doesNotMatch(JSON.stringify([receipts, result.details]), /TOOL_Q|MANUAL_Q|FAIL_Q|ADVICE/);
	}
	console.log("Verified five receipts, tool success and failure, and nine loopback requests across reload.");
} finally {
	if (child.exitCode === null) {
		child.kill();
		await once(child, "exit");
	}
	server.close();
	rmSync(dir, { recursive: true, force: true });
}
