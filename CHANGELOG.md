# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/).

Add user-visible changes under `Unreleased` in each pull request. Move the entries under a version heading when you publish a release.

## [Unreleased]

### Added

- `FailedToolResult.isError` type field used by automatic trigger handling.
- `advisor-call` session records with call id, kind, outcome, question and answer (captured up to 4000 characters each), model, duration, and token usage. ([#1](https://github.com/EarthanLuo/adviser/pull/1))
- `/advisor-log [count]` command that shows a scrollable list of recent advisor calls, including tool calls and suppressed `OK` replies. ([#1](https://github.com/EarthanLuo/adviser/pull/1))
- Expandable receipts for silent `OK` replies and automatic advisor failures. ([#1](https://github.com/EarthanLuo/adviser/pull/1))

### Changed

- Tool results and advisor cards show the outcome, model, duration, token usage, and answer length. ([#1](https://github.com/EarthanLuo/adviser/pull/1))
- Every advisor call runs through `executeAdvisorCall`, sets a status line with the call id (`adv-… · asking…` or `adv-… · reviewing…`), and clears it on completion. ([#1](https://github.com/EarthanLuo/adviser/pull/1))
