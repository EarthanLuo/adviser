# adviser

Independent advisor model extension for Pi. See [PHILOSOPHY.md](PHILOSOPHY.md) for the design principles and [CHANGELOG.md](CHANGELOG.md) for release history.

## Features

- `ask_advisor` tool for a focused second opinion with optional transcript and extra context
- `/advisor [--provider <id>] <question>` manual command
- `/advisor-config` interactive selector for model and thinking level
- `/advisor-log [count]` scrollable audit trail of recent advisor calls
- every advisor call persists an `advisor-call` record with outcome, question/answer size, duration and usage
- automatic triggers: repeated tool errors, optional final-answer review, optional periodic progress review
- bounded per-run automatic call budget and deterministic per-run state
- cached config read from `~/.pi/agent/advisor.json`
- advisor output rendered as a distinct bordered card with model and question metadata
- main visible session only: child processes do not register; child/headless runtime contexts are rejected or skipped

## Config

`~/.pi/agent/advisor.json`:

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

## Files

| File | Responsibility |
|---|---|
| `index.ts` | extension registration, tool, commands, renderers |
| `src/config.ts` | config load/save/clamp and cached store |
| `src/calls.ts` | advisor call wrapper, outcome classification, usage summary, call records and receipt formatting |
| `src/transcript.ts` | bounded transcript builder and text helpers |
| `src/prompts.ts` | advisor system/user prompt builders |
| `src/model.ts` | model resolution and streaming call |
| `src/auto.ts` | deterministic automatic trigger state machine |
| `src/config-ui.ts` | interactive model/thinking picker |
| `src/guard.ts` | child-process guard |
| `src/types.ts` | shared types |
| `PHILOSOPHY.md` | design principles |

## Test

```bash
node --experimental-strip-types --test test/*.test.ts
```
