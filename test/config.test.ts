import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { AdvisorConfigStore, DEFAULT_CONFIG, loadConfig, saveAdvisorSettings } from "../src/config.ts";
import { resolveAdvisorModel } from "../src/model.ts";

type ModelContext = Parameters<typeof resolveAdvisorModel>[0];

function fixture(t: TestContext): { dir: string; file: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advisor-config-test-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return { dir, file: path.join(dir, "advisor.json") };
}

function otherWindow(file: string, code: string): void {
	const source = `
		import assert from "node:assert/strict";
		import { AdvisorConfigStore } from ${JSON.stringify(new URL("../src/config.ts", import.meta.url).href)};
		const store = new AdvisorConfigStore(process.argv[1]);
		${code}
	`;
	const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", source, file], {
		encoding: "utf8",
		timeout: 10_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
}

function assertSafeError(error: string | undefined, file: string): string {
	assert.ok(error);
	assert.ok(!error.includes(path.dirname(file)));
	assert.ok(!error.includes("SENSITIVE_INPUT"));
	return error;
}

test("two windows merge distinct groups while preserving legacy and unknown settings", (t) => {
	const { dir, file } = fixture(t);
	const original = {
		provider: " original ", model: " old ", thinking: "low", auto: false,
		maxTranscriptChars: " 900000 ", systemPromptAppend: "  leave this alone  ", extra: { configured: true },
	};
	fs.writeFileSync(file, JSON.stringify(original));
	const first = new AdvisorConfigStore(file);
	const snapshot = first.get().config;
	otherWindow(file, `assert.equal(store.save({ provider: "new", model: "new/team/model" }, store.get().config), undefined);`);
	assert.equal(first.save({ thinking: "high" }, snapshot), undefined);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
		...original, provider: "new", model: "new/team/model", thinking: "high",
	});
	assert.ok(snapshot);
	assert.equal(snapshot.provider, "original");
	assert.equal(snapshot.thinking, "low");
	const current = first.get().config;
	assert.ok(current);
	assert.equal(current.auto.enabled, false);
	assert.equal(current.maxTranscriptChars, 500_000);
	const model = { provider: "new", id: "team/model" };
	assert.equal(resolveAdvisorModel({ modelRegistry: {
		find: (provider: string, id: string) => provider === model.provider && id === model.id ? model : undefined,
		getAvailable: () => [model],
		hasConfiguredAuth: () => true,
	} } as unknown as ModelContext, current), model);
	assert.deepEqual(fs.readdirSync(dir), ["advisor.json"]);
});

test("same-group stale edits are rejected and a current same-value edit is a no-op", (t) => {
	const { dir, file } = fixture(t);
	const initial = '{"provider":"p","model":"one","thinking":"low"}';
	fs.writeFileSync(file, initial);
	const first = new AdvisorConfigStore(file);
	const second = new AdvisorConfigStore(file);
	const snapshot = first.get().config;
	assert.equal(second.save({ thinking: " low " }, second.get().config), undefined);
	assert.equal(fs.readFileSync(file, "utf8"), initial);
	assert.equal(second.save({ provider: "p", model: "two", thinking: "high" }), undefined);
	const updated = fs.readFileSync(file, "utf8");
	const current = first.get();
	assert.match(assertSafeError(first.save({ provider: "p", model: "three" }, snapshot), file), /model settings changed/);
	assert.match(assertSafeError(first.save({ thinking: "medium" }, snapshot), file), /thinking setting changed/);
	assert.equal(first.get(), current);
	assert.equal(fs.readFileSync(file, "utf8"), updated);
	assert.deepEqual(fs.readdirSync(dir), ["advisor.json"]);
});

test("a competing process sees busy while the lock is owned; failed rename changes no state", (t) => {
	const { dir, file } = fixture(t);
	const original = '{"thinking":"low","auto":false}';
	fs.writeFileSync(file, original);
	const store = new AdvisorConfigStore(file);
	const before = store.get();
	const rename = t.mock.method(fs, "renameSync", () => {
		// This runs after the temp has been written but before the transaction publishes it.
		otherWindow(file, `assert.match(store.save({ thinking: "medium" }, store.get().config), /busy/);`);
		assert.equal(fs.readFileSync(file, "utf8"), original);
		assert.ok(fs.statSync(`${file}.lock`).isDirectory());
		throw new Error(`SENSITIVE_INPUT ${file}`);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(assertSafeError(store.save({ thinking: "high" }, before.config), file), "Cannot save advisor.json");
		assert.equal(rename.mock.callCount(), 1);
		// The save catches filesystem errors; verify the assertions in the mock actually reached the injected error.
		const cause = rename.mock.calls[0]?.error;
		assert.ok(cause instanceof Error);
		assert.equal(cause.message, `SENSITIVE_INPUT ${file}`);
	} finally {
		rename.mock.restore();
		syncBuiltinESMExports();
	}
	assert.equal(store.get(), before);
	assert.equal(fs.readFileSync(file, "utf8"), original);
	assert.deepEqual(fs.readdirSync(dir), ["advisor.json"]);
	assert.equal(store.save({ thinking: "high" }, before.config), undefined);
	assert.equal(store.get().config?.thinking, "high");
});

test("malformed or invalid config is not rewritten and cannot inherit a model", (t) => {
	const { dir, file } = fixture(t);
	const invalid = [
		'{"SENSITIVE_INPUT":', "[]", "null", '{"provider":42}', '{"model":false}',
		'{"model":"/bad"}', '{"model":"p/"}', '{"provider":"p","model":"q/m"}',
		'{"thinking":"SENSITIVE_INPUT"}', '{"thinking":null}', '{"auto":[]}',
		'{"auto":{"enabled":"false"}}', '{"auto":{"everyNTurns":"invalid"}}',
		'{"maxTranscriptChars":false}', '{"systemPromptAppend":[]}',
	];
	for (const text of invalid) {
		fs.writeFileSync(file, text);
		const loaded = loadConfig(file);
		assertSafeError(loaded.error, file);
		assert.equal(loaded.config, undefined, "no fallback configuration may reach a caller");
		assertSafeError(saveAdvisorSettings(file, { thinking: "high" }), file);
		assert.equal(fs.readFileSync(file, "utf8"), text);
		assert.deepEqual(fs.readdirSync(dir), ["advisor.json"]);
	}
});

test("missing config uses defaults; only valid and changed settings create a file", (t) => {
	const { dir, file } = fixture(t);
	const store = new AdvisorConfigStore(file);
	const initial = store.get().config;
	assert.deepEqual(initial, DEFAULT_CONFIG);
	assert.equal(store.save({ thinking: "" }, initial), undefined);
	assertSafeError(store.save({ thinking: "SENSITIVE_INPUT" }, initial), file);
	assertSafeError(store.save({ provider: "p", model: "q/m" }, initial), file);
	assert.deepEqual(fs.readdirSync(dir), []);
	assert.equal(store.save({ provider: " p ", model: " m " }, initial), undefined);
	assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { provider: "p", model: "m" });
});

test("cache notices same-size external replacement even with identical mtime", (t) => {
	const { dir, file } = fixture(t);
	const time = new Date("2024-01-01T00:00:00.000Z");
	fs.writeFileSync(file, '{"model":"p/one"}');
	fs.utimesSync(file, time, time);
	const firstStat = fs.statSync(file);
	const store = new AdvisorConfigStore(file);
	const before = store.get();
	assert.equal(store.get(), before);
	const replacement = path.join(dir, "replacement.json");
	fs.writeFileSync(replacement, '{"model":"p/two"}');
	fs.utimesSync(replacement, time, time);
	fs.renameSync(replacement, file);
	const nextStat = fs.statSync(file);
	assert.equal(firstStat.size, nextStat.size);
	assert.equal(firstStat.mtimeMs, nextStat.mtimeMs);
	assert.equal(store.get().config?.model, "p/two");
	assert.equal(before.config?.model, "p/one");
});
