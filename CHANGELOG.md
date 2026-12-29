# Changelog

User-visible changes follow [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Version headings match `package.json`; a local version bump does not publish a release.

## [Unreleased]

## [0.2.0]

### Changed

- **Breaking command change:** `/advisor` always opens a menu, even with arguments. Use **Ask** for a question or one-off provider, **Settings** for model or thinking, and **Call history** for the active branch. Esc returns one level. Visible RPC retains manual questions; settings and history require the TUI.
- **Record compatibility:** `ask_advisor` keeps its input names, but tool/message `details` and `advisor-call` entries now contain bounded metadata instead of duplicated questions, advice, raw diagnostics or inferred `injected` flags. Read text from the original Pi message. Legacy receipts remain readable; existing files are not rewritten.
- All entry points share request validation, edited-context handling, outcome classification, deadline, usage accounting and receipts. Excerpts exclude tool payloads, summaries and extension notes. Explicit questions and extra context have limits. Empty, partial or oversize responses are not accepted as advice.
- Malformed configuration blocks calls and writes rather than silently falling back to the session provider. Numeric limits are still clamped. A provider-only override cannot silently select a virtual router.

### Fixed

- Settings no longer replace another window's model while saving thinking, or vice versa. Saves serialize read/merge/atomic replacement, reject conflicting edits and leave prior settings intact on failure.
- Automatic reviews reserve at most one attempt per completed turn, including on error or silent `OK`. Duplicate turn events and the advisor's own tool turns do not trigger extra consultations.
- Branch changes and shutdown cancel active work. Late responses cannot inject messages, append receipts or charge usage to another branch. Child and non-interactive sessions are checked at the point of use.

### Added

- Call outcomes, duration, usage and expandable silent receipts from the [observability work](https://github.com/EarthanLuo/adviser/pull/1), with ID-based evidence of Pi results, a scrollable history, and reproducible automatic policy decisions. No replay of real calls.
- Dependency-free behavior tests and a separate real Pi CLI smoke using only synthetic loopback responses. See [Development](DEVELOPMENT.md).

## [0.1.0]

- Initial extension: `ask_advisor`, manual consultation, a model/thinking picker, automatic advice and main-session guards.
