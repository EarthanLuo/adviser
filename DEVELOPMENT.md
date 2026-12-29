# Developing adviser

## Run locally

The extension entry point is `index.ts` in `package.json` → `pi.extensions`. Pi provides `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox`. Keep them as peer dependencies; do not install a second runtime. No build, third-party runtime dependency or generated artifact is needed. The baseline is Windows, Node.js 22.24.0 and Pi 1.12.0.

```sh
npm test
npm run test:pi -- "<pi-coding-agent package>/dist/bundle/cli.js"
```

`npm test` uses Node's test runner, TypeScript stripping and `node:module` hooks. The host smoke is separate because it needs an installed Pi CLI. Pass the JavaScript `bin.pi` entry from that installation, **not** a launcher shell script. To check types with a TypeScript 5.9 compiler and an installed Pi's dependencies, point `PI_MODULES` at the installation's `node_modules` directory:

```sh
tsc --noEmit --moduleResolution bundler --module esnext --baseUrl "$PI_MODULES" --typeRoots "$PI_MODULES/@types"
```

### Verification layers

| Test | What it proves |
|---|---|
| `test/core.test.ts` | Config compatibility, transcript bounds, prompt shape, resolution and run budgets. |
| `test/config.test.ts` | Two windows, a second Node process attempting a save inside the transaction, same-size replacement, malformed input, failed rename and unchanged on-disk state. |
| `test/observability.test.ts` | Outcomes, status lifetime, safe accounting, deadlines, inspection, policy replay and automatic deduplication. |
| `test/extension.test.ts` | Registered handlers with injected host modules (`test/pi-stub.ts`), menu backtracking, history, rejection, cancellation and no late effects. |
| `test/pi-smoke.mjs` | Real Pi interactive CLI and TUI components with pipe-backed terminal input/output, a temporary agent directory and a synthetic OpenAI-compatible SSE endpoint bound to loopback. No inherited account settings or real provider credentials. |

The smoke checks a command with arguments, Esc navigation, a saved thinking choice, a manual answer, a model-issued tool call, suppressed final review, expansion, `/reload`, branch history, an empty tool response and the persisted JSONL IDs. It checks exact request counts, not just screenshots. It does not test a physical console, third-party routing, provider billing or credential refresh. Never point a test at a user's session, settings or provider.

## Code map and ownership

- `index.ts` is the Pi adapter. It registers one command, one tool, the renderers and lifecycle hooks. The closure owns the current branch signal, active transport slot and configuration-warning deduplication. The guard in `src/guard.ts` is checked at registration and use. The parent process flag is `PI_SUBAGENT_CHILD=1`; an in-process child bound as `print` is denied at runtime.
- `src/config.ts` owns the file boundary. `src/config-ui.ts` produces either a `{provider, model}` or a `{thinking}` patch. `src/types.ts` defines shared data. Successful loads have a config; invalid loads have an error **instead** of a fallback target.
- `src/calls.ts` prepares a request, runs one deadline-bound attempt and projects its receipt into `details`, summaries or messages. `src/model.ts` is the transport: Pi registry, no tools, no arbitrary URLs, no provider payload logging. `src/prompts.ts` and `src/transcript.ts` build bounded text.
- `src/auto.ts` owns `decideAuto` and the per-run event adapter. `src/history.ts` projects stored evidence only. `src/ui.ts` renders that projection, messages, tool results and receipts. Rendering does not run business logic.

### Saving without lost updates

1. The settings view reads `store.get()`. Initial absence means defaults; bad data never starts a call or a repair-by-overwrite. Validation accepts `auto: false` and numeric strings, clamps supported numbers, and preserves unknown fields on save.
2. The UI passes `store.save(patch, snapshot)`. Acquire the adjacent `advisor.json.lock` directory exclusively **only during the synchronous transaction**. A second writer gets a busy error. Never hold the lock while a dialog is open.
3. Re-read and validate the raw document. Compare the selected group to the snapshot and reject stale edits. Apply only changed keys; leave unrelated values, including unknown nested objects, intact. Validate the merged document as a whole.
4. Write and flush a unique, private sibling file, check the target identity again and rename into place. Cache only reads, never speculative UI edits. Remove only this transaction's temporary file and lock on normal exit or error.

The lock coordinates adviser windows, not arbitrary editors. The last identity check reduces but cannot eliminate races with non-cooperating writers. A process killed outside `finally` can leave an orphan lock. If saving stays busy, close all Pi windows sharing that agent directory and verify no writer remains. Inspect the exact lock directory; only after verifying it is abandoned and empty should its owner remove it. Never automatically steal a lock by age. Atomic replacement is not a promise of recovery from media failure.

### From entry point to receipt

- Pi can mutate arguments after schema validation. Reject invalid or oversized requests at use; `includeConversation: false` skips projection access. Manual and tool requests use `buildSessionProjection().messages`; `turn_end` uses Pi's proposed context, including earlier handlers' edits. A final answer omitted by a context edit must not be resurrected from raw history.
- The model request has an abort signal combining Pi, caller, branch and deadline. A timeout stops waiting; the transport slot remains reserved until the underlying request settles. The transport checks cancellation before recording usage. A branch change or shutdown invalidates callbacks before a new context can receive output. Pi accounting uses `appendUsage` once, not a second tool-result usage charge.
- A rejected request before dispatch has no provider receipt. For an accepted attempt, `advisor-call` is a Pi custom entry outside model context. It carries `id`, `kind`, `timestamp`, `outcome`, lengths and duration, plus applicable `reason`, `model`, `usage`, `toolCallId` and automatic policy evidence. `details.callId` links the original Pi tool result or `advisor` message to it. The Pi tool call ID is distinct from the advisor ID. Do not infer delivery from `outcome: "ok"`.
- Current receipts omit questions, answers, prompts, credentials and raw error bodies. Historical `question`, `answer`, `error`, `label` and `injected` fields are ignored by the history reader. An original result can survive a failed receipt append. A surviving receipt can lack its result. Do not retry a write or a paid call to reconstruct evidence.

### Automatic policy and reproduction

`before_agent_start` with `messageType: "user"` resets run state. A continuation is not a new user run. Deduplicate Pi's `messageEntryId` before advancing counters; `turnIndex` alone can repeat. An error streak counts failed non-advisor tool results; the first clean turn re-arms it. Trigger priority, budget and sentinel handling are tested separately. Tree navigation discards run state; compaction alone is not a new budget.

For an automatic receipt with known, validated `auto` inputs, the following is a **simulation** of today's policy, not a historical result:

```ts
import { decideAuto } from "./src/auto.ts";

const simulated = decideAuto(structuredClone(record.auto));
// Compare simulated.kind with record.kind; never apply simulated.state to the live run.
```

`auto` contains only `before` counters/flags, normalized `turn` facts and the numeric/boolean `policy`. Missing evidence, including old receipts, means unsupported reproduction. Neither `ask_advisor` nor a model answer is replayable. There is no inspector dependency, adapter, live replay command or second log.

## Before changing the contract

Check callers and existing branch fixtures. Add an entry-point regression that fails on the old behavior and asserts what must not happen. Run both verification layers, inspect the real persisted results, review the diff for data leaks, and update the README, philosophy and changelog. Version changes do not authorize publishing, changing an external caller or editing local Pi settings.
