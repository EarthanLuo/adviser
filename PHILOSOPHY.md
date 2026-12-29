# Design philosophy

> An advisor offers a second opinion. It never takes over the task, silently retries a question, or needs an inspector to work.

## 1. Keep the capability small

The valuable operation is one bounded, tool-free consultation. The operator or main agent decides how to act on the answer. No worker, tool delegation, second transcript, background service, generic debugger or companion extension is required.

## 2. One owner per lifetime

- The operator owns `advisor.json` in Pi's agent directory. Model selection is a pair, thinking is independent. A picker snapshot is a precondition, never a replacement document.
- Pi owns history. Read only the current branch for receipts; use the model-visible projection for new excerpts. A tree change, resume or reload must not repeat advice or restore settings from messages.
- Drafts live in a dialog. Automatic counters and seen turn IDs live in one run. A request belongs to one runtime and branch. None of these is reconstructed from the log.

## 3. One operation, different delivery

Manual, tool and automatic requests share validation, transcript construction, cancellation, provider resolution, accounting, result classification and the receipt builder. Only delivery differs: a non-triggering message, a tool result, or a turn-boundary proposal. A pure policy decides whether to spend an automatic attempt **before** doing I/O.

## 4. Check authority where it matters

Skip registration in child processes. Check the live session at the command, tool and hook boundaries. TUI-only controls do not run in RPC. Pi's registry owns authentication and virtual routing; an unavailable provider is not permission to call another one. A per-call override is explicit and must not turn into an implicit router. Never send credentials, tool payloads or private reasoning as transcript metadata. Explicit questions and conversational text are not intrinsically safe: document what leaves Pi.

## 5. Menu first

Only `/advisor` is a human command. Command text is not an execution path. Browsing, returning with Esc and cancelling drafts make no calls and commit no changes. Each settings selection commits one field group. The model tool does not drive the menu.

## 6. Inspection is not execution

An `advisor-call` entry says what the advisor returned, not that Pi delivered it. Match it to Pi's tool result or custom message by ID, not proximity. Treat missing evidence as unknown. Use bounded, allowlisted metadata; keep original text in its original Pi surface. Never copy old free text or error bodies into the history view.

`decideAuto` can reproduce a **policy choice** from a copy of the recorded inputs. It does not reproduce a model answer, network call, permission check, token charge or message delivery. Inspection must never call a live handler to recover missing data.

## 7. One result for the human and the model

An empty, partial, cancelled or failed response cannot masquerade as success. Failed tools return `isError: true`. An automatic `OK` is a successful review with no message, not a reason to try again. Summaries, expanded rows and history use the same metadata. Sanitize terminal text and keep every history row reachable on a narrow screen.

## 8. Bound cost and own cancellation

Only completed, eligible turns may trigger review. Error guidance wins over periodic review; a final turn never also gets progress review. One turn gets at most one attempt, even on failure. Never review an `ask_advisor` tool turn recursively. Reserve budget before awaiting the provider. Abort on tree navigation or shutdown, clear UI, discard late side effects and do not overlap a still-running transport. Timeout bounds waiting, not remote execution.

## 9. Prove the contract at the boundary

Exercise the registered extension, not just helpers. Pair successes with cancellation, conflicting saves, incomplete evidence, provider failures and child sessions. Verify the actual Pi CLI with synthetic input and no real credentials. Keep [user behavior](README.md), [developer invariants](DEVELOPMENT.md) and [compatibility notes](CHANGELOG.md) together with the source.
