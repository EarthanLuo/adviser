# adviser

A second opinion for Pi. Ask a focused question, let the model call `ask_advisor`, or get help after repeated tool errors. The advisor receives text, not tools. It cannot inspect the workspace or execute a plan.

**Before enabling:** the default automatic policy may send a conversation excerpt to a model after three tool failures. Calls may cost money. To use explicit calls only, set `"auto": false` in `advisor.json` before starting Pi. See [Data and limits](#data-and-limits).

## Install and check

Tested with Pi **1.12.0** and Node.js **22.24.0** on Windows. Pi supplies the runtime packages; no separate install of dependencies is needed. From this checkout, choose one:

```sh
pi -e .        # try once
pi install .   # register this local checkout persistently
```

If the checkout is already registered, run `/reload` instead of installing it again. Enter `/advisor`, open **Settings**, press Esc twice, and verify that you are back in the editor. No provider call or settings write is needed for this check. For an offline test of actual calls and reload, see [Development](DEVELOPMENT.md).

## One command: `/advisor`

| Action | What happens |
|---|---|
| **Ask** | Use the default model or choose another provider for this call. Enter a question to send it with the conversation excerpt. The reply appears in the conversation without starting another turn. |
| **Settings → Model** | Select a provider/model pair or inherit the session model. This never switches the main agent's model. |
| **Settings → Thinking** | Choose a reasoning level or inherit the session level. The provider determines supported levels. |
| **Call history** | Read metadata on the current branch, newest first. Scroll with ↑/↓, j/k or PgUp/PgDn. No model, configuration refresh or replay. |

Use ↑/↓ and Enter to choose. Esc goes back one level; at the root it exits. Selecting a new value in a settings picker saves that field group immediately. Leaving the menu does not undo a completed save. Concurrent changes to other fields are preserved. If another window changed the same group, reopen the picker and choose again.

**Upgrading from 0.1.x:** `/advisor-config` and `/advisor-log` are retired. Use **Settings** and **Call history**. `/advisor` always opens the menu; arguments such as `--config`, `--provider`, a question or a count do not execute actions or prefill a draft. The `ask_advisor` tool still accepts `question`, `includeConversation`, `context` and `provider`. See the [changelog](CHANGELOG.md) for the record changes.

The visible main TUI supports every action. A visible RPC client can use **Ask**, the tool and automatic reviews. Print/JSON and child sessions cannot run advice. The extension needs neither `todos` nor an inspector.

## Configuration

The optional `advisor.json` lives in Pi's **agent directory** (normally `~/.pi/agent/`, also selected by `--agent-dir` or `PI_CODING_AGENT_DIR`). Missing file or fields use these defaults:

```json
{
  "provider": "",
  "model": "",
  "thinking": "",
  "maxTranscriptChars": 60000,
  "systemPromptAppend": "",
  "auto": {
    "enabled": true,
    "reviewFinalAnswer": false,
    "toolErrorThreshold": 3,
    "everyNTurns": 0,
    "maxCallsPerRun": 1
  }
}
```

- Empty model and provider inherit the session. Set a bare model ID under a provider or use `provider/model-id`. For an ID containing `/`, use the full form, e.g. `local/team/model`. Conflicting providers are invalid. A provider alone uses the session model if it belongs to that provider, otherwise an available physical model there.
- A per-call `provider` is a routing instruction, not a persistent setting. The tool can request it too. Pi must have configured access. Resolution stays within that provider: try the configured ID, then the session ID, then an available physical model. An explicitly selected or inherited Pi **virtual model** delegates routing to Pi and may send data to a different provider. Choose a physical model if the destination matters.
- `thinking`: empty, `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Edit automatic policy, excerpt size and optional extra system instructions in the file. Invalid JSON or invalid known fields block calls and saves; repair the file rather than relying on a fallback.
- Automatic thresholds count failed tool results across consecutive failing turns (0–50). A clean turn resets the streak. Periodic review is every 1–1,000 enabled turns. Zero disables that trigger. Final review is opt-in and runs at most once per user run. The automatic budget is 0–20 attempts, including errors and suppressed replies. Manual and tool calls do not spend it.
- An automatic `OK` produces a receipt but no advice message. A useful final review requests a continuation. Provider failures never trigger a second review in the same turn.

## Data and limits

Pi resolves credentials. The advisor receives the advisor system prompt, up to 20,000 characters of appended instructions, a focused question (up to 12,000 characters), and optional tool-supplied `context` (up to 20,000). The conversation excerpt uses Pi's current edited, compacted projection. It includes recent user/assistant text and tool names/statuses, not raw tool arguments, tool output, summaries, hidden reasoning, extension notes or attachments. `maxTranscriptChars` is clamped to 2,000–500,000. The tool can opt out with `includeConversation: false`. Final review also includes bounded portions of the latest visible request and answer.

**This is not secret detection.** The question, supplied context and ordinary chat text can themselves contain sensitive information. Do not include secrets. Provider retention depends on your provider. Pi stores original tool arguments, results and submitted advice messages according to its normal session settings. New receipts and `details` contain metadata, not copies of those texts or raw provider diagnostics. Existing session files are **not** scrubbed.

One request at a time, a 90-second foreground deadline, no extension retries, at most 8,192 requested output tokens or the model limit, and a 12,000-character reply limit. An empty, aborted, partial or oversized answer is not advice. A timeout cannot prove the provider stopped or that there was no charge. If a provider ignores cancellation, another request is blocked until the transport settles.

Expand a tool row or receipt with Pi's expand shortcut (normally Ctrl+O). History distinguishes the advisor outcome from evidence of a Pi result: **recorded**, **not expected** (e.g. a silent automatic `OK`), or **unknown**. Missing evidence is never filled by calling the model again.

[Design principles](PHILOSOPHY.md) · [Development and verification](DEVELOPMENT.md) · [Changelog](CHANGELOG.md)
