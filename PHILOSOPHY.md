# Design Philosophy

> **An independent second opinion that stays quiet until it matters: bounded context in, concrete advice out, and the main agent stays in control.**

## Core principles

### 1. Advice is exceptional, not routine

The advisor exists for decisions the active agent should not guess: repeated tool failures, risky plans, architecture trade-offs and an optional final-answer review.

- Conservative defaults: repeated errors are the main automatic trigger; final review and periodic review are opt-in.
- `ask_advisor` is for genuine uncertainty, not every turn.
- A reply of exactly `OK` means "nothing useful to add" and injects no noise into the conversation.
- Automatic calls are capped per user run; advisor failures warn and never block the main agent.

### 2. Bounded context, no hidden capabilities

The advisor is a focused read-only reviewer, not a second agent with tools.

- Send only a bounded transcript excerpt (`maxTranscriptChars`) plus the focused question and optional extra context.
- Never expose file/command/edit tools to the advisor.
- Keep the system prompt short and direct: clear recommendation first, concrete risks, no padding.
- Every prompt shape (`tool`, `manual`, `auto-error`, `auto-final`, `auto-progress`) is built by one pure helper.

### 3. One explicit configuration source

All persistent settings live in `~/.pi/agent/advisor.json`; model, thinking, context limit and automatic policy are explicit and validated.

- Missing or malformed config falls back to safe defaults with a warning, never a crash.
- Values are clamped to bounded ranges; provider/model conflicts fail with an actionable error.
- Config is cached and invalidated on save or file change instead of reading and parsing every turn.
- The interactive picker writes the same file the runtime reads; there is no second state store.

### 4. Deterministic automatic policy

Automatic advice is a small state machine reset per user run.

- Track turns, failed tool results, calls used, and which automatic checks already ran.
- Trigger only when the configured threshold is reached and the per-run call budget allows it.
- Reset counters on clean turns and new user runs; never fire twice for the same condition.
- Final-answer review and periodic review never both fire for the same turn.
- Advisor errors are caught, reported once at most, and leave the main flow intact.

### 5. Visible main session only

Advisor overhead and advice should be observable by the operator.

- Child/subagent processes (`PI_SUBAGENT_CHILD=1`) do not register the advisor extension.
- Runtime tool calls, commands, automatic triggers and config UI require the visible main session (`hasUI` in `tui`/`rpc` mode); child or headless contexts are rejected or skipped.
- Automatic and manual calls surface a status line carrying the call id (`adv-… · asking…` for tool and manual calls, `adv-… · reviewing…` for automatic ones) and always clear it.
- Every advisor output carries kind, label, question, answer and model in `details`; messages render as a distinct card with the original question when useful.
- Every advisor call persists an `advisor-call` record with outcome, duration and usage; receipts stay compact and expand to the full record.

### 6. UI is calm, readable and width-safe

- Configuration picker: clear Model / Thinking sections, current selection marker, scrolling window, compact descriptions and key hints.
- Advisor cards: accent border, compact title with kind and model, muted question, readable Markdown answer.
- Tool rows: concise call line and token-efficient result preview; expand for full advice.
- Cache rendered lines by state and width; truncate or wrap every line safely.
- No timers, daemons, background workers or external storage beyond the single JSON config file.
