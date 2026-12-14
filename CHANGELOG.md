# Changelog

## Unreleased

- Changed: `/compactor settings` shows the settings as one list (pi-tui `SettingsList`) instead of chained dialogs, following the menu standard shared with pi-claude-relay: ↑↓ move · Space previews a value without saving · Enter saves it · a value not yet saved is marked "(Enter to save)" · moving to another row or Esc discards it. Numbers, the summary model and the template open their dialog with Enter and the list reopens with the new value; `inherit` resets a setting in the scope. The scope choice, untrusted-project refusal, validation and `saved …` / `reset …` messages are unchanged. Without an interactive TUI list (or if pi-tui cannot load) the previous dialog editor is used.
- Added: `src/menu-standard.ts`, the menu standard as one importless file (copied verbatim from pi-claude-relay).

## 0.2.1

- Fixed: a message larger than the summary model's context window (for example, a very large pasted file) no longer makes the compaction summary fail with "Prompt is too long". The largest messages are cut in the summary input only, keeping their beginning and end with a `[…truncated by the compactor: ~N tokens omitted, too large to summarize]` marker; smaller messages stay whole and the session is never changed.

## 0.2.0

Compaction count and fresh-start advice in the footer, plus the fixes of a full audit: project trust, the compaction cycle, config writes, pins, pruning, commands, and a type-checked release.

Breaking: `/compactor unpin` is removed (it could only refuse); count and token settings reject fractions; a project file is ignored in a project Pi does not trust.

- Footer counts the session's compactions (`🗜️ 3× · 88k to compact`) and advises `start fresh` when the last compaction carries over at least `freshStartCarryover` (default 25%) of a fresh session's room. Derived from the session entries; nothing new is stored.
- `/compactor status` reports the session's compactions and carry-over.
- The project file `.pi/compactor.json` is ignored, with a warning, when Pi does not trust the project.
- Fixed: in TUI/RPC the agent is resumed after a mid-task compaction (Pi's own abort no longer clears the resume).
- Fixed: Pi's threshold compaction landing after `compaction_ready` now keeps the handoff, emits `compactor:done` and resumes.
- Fixed: Escape after `compaction_ready` resets the cycle instead of leaving it stuck in `compacting`.
- Fixed: `/compactor off` stops an armed automatic cycle; `/compactor now` applies the configured strategy in every mode.
- Fixed: `/compactor now` with unknown usage no longer uses 0 as its baseline (footer showed `preflight 0%`).
- Fixed: after a failed compaction Pi's threshold compaction is allowed; `tokensBefore` comes from Pi's result.
- Fixed: `/compactor on|off` says which model override wins when it cannot change the effective setting.
- Fixed: `/compactor status` derives the last compaction from the session branch, so it survives `/reload`.
- Fixed: carry-over reports 100% and advises starting fresh when the first turn's context is already above the soft threshold.
- Fixed: `plan` and `now` no longer contradict themselves when automatic compaction is off or the agent is busy.
- Added: `/compactor pin` warns when a pin exceeds `pins.maxTokens`.
- Removed: the `/compactor unpin` subcommand, which could only refuse.
- Fixed: the original request and manual pins are truncated to `pins.maxTokens` with an elision marker instead of ignoring the budget.
- Fixed: tool results the model has not seen yet are never pruned, even with `pruning.keepRecentTurns: 0`.
- Fixed: a `read` is superseded only by a later read of the same path that covers it.
- Fixed: flat dotted keys (`"preflight.maxTurns"`) warn "use nested objects" instead of being silently ignored.
- Fixed: config writes use a random exclusive temp file, fsync, keep symlinks and file mode (0600 for new files), and never follow a project symlink outside the project.
- Fixed: config warnings quote unknown keys and model names; a UTF-8 BOM is accepted; a non-object `models` is rejected instead of mangled.
- Fixed: model ids with spaces are valid; resetting an unset setting writes nothing; a whitespace-only `preflight.template` means the built-in one.
- Added: type check (`tsc --noEmit` against the pinned Pi 1.6.1) run by `npm test` and by a separate `check` job of the release workflow (`npm ci --ignore-scripts`, no OIDC token), which the staging job waits on; a smoke test loads `extensions/compactor.ts`.
- Changed: the test double follows Pi's compaction sequence and defaults to the `tui` mode; test temp dirs are removed after each test file.
- Removed: the unused `@earendil-works/pi-tui` peer dependency.
- Fixed (docs): the global config path is `<Pi agent dir>/extensions/pi-compactor/config.json` (default `~/.pi/agent`).
- Changed: count and token settings must be whole decimal numbers (`2.5`, `0x20`, `0b11` are rejected); percent settings still accept fractions.

## 0.1.5

First npm release. Phased context compaction for Pi: the agent hands off first, then the press comes down.

- Preflight handoff: past `softThreshold` the agent gets hidden instructions and calls `compaction_ready({ handoff })` before anything is compacted.
- Safe points (`settle`, `turn`, `any`): compaction never interrupts a running task. Critical sections defer it within a bounded headroom (`hardThreshold`, `maxDeferTokens`).
- Strategies: `hybrid` (default), `summary`, `handoff-only`. Pins keep the original request, user corrections and `/compactor pin` text verbatim. Read/modified file lists carry across compactions.
- Pruning of old large tool outputs before compacting.
- Per-model thresholds, global or per project, edited from `/compactor settings`.
- Agnostic `pi.events` protocol: `compactor:collect`, `compactor:defer`, `compactor:done`.
- Footer status: `🗜️ 88k to compact`, `🗜️ preflight 21%`, `🗜️ compacted from 208k`, `🗜️ off`.
- TUI/RPC compact through Pi, so `session_compact` listeners such as memory extensions see it. Print/JSON write the compaction as a boundary entry and resume in the same run (earendil-works/pi#12598).
- Release workflow: tags stage the release on npm through trusted publishing, with provenance.

Versions 0.1.0 to 0.1.4 were tagged on GitHub only.
