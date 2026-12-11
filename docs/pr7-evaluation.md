# PR #7 evaluation: Effect rewrite vs current main

Live log of testing PR #7 (Effect 4.2 rewrite) against current `main`, to decide whether to switch.
The bar: the rewrite goes in only if it is as good or better everywhere that matters.

- **Candidate:** branch `pr7-eval` = PR #7 + main merged in (updates, separate replies, text editor, link icons, formatting keys ported to its modules) + a staged installer swap.
- **Baseline:** `main` at `57e90d1`.
- **Where:** Rex on macOS, background windows only, same agent panes for both builds, run one after the other.
- **Status:** in progress

## Verdict

_Pending._

## 1. Build and static checks

| Check | main | PR #7 (ported) |
|---|---|---|
| Typecheck | none | `tsc --noEmit` clean |
| Unit tests | 0 | 26 pass (16 from PR #7, 10 for the ported features) |
| Viewer code | 3,176 lines, 1 file | 1,968 lines in 9 files (denser lines) |
| JS bundle (unminified / minified) | 233 KB / 138 KB | 959 KB / 509 KB (4.1x / 3.7x) |
| Runtime dependencies | `@napi-rs/canvas` (optional) | `effect`, `@effect/platform-bun`, `@effect/sql-sqlite-bun` (required) + canvas |
| `node_modules` on disk | 28.8 MB | 164.8 MB (5.7x) |

## 2. Speed and resources

Same machine, same panes, builds alternated, look-only views in background windows. "Big" is a long real Claude session (about 600 messages); "small" is a fresh Claude session.

| Measure | main | PR #7 | Change |
|---|---|---|---|
| Open to first full screen, big session (median of 6) | 485 ms | 600 ms | 24% slower |
| Open to first full screen, small session (median) | 263 ms | 356 ms | 35% slower |
| Memory after 10 s, big session | 205 to 236 MB | 292 to 317 MB | about +80 MB (+37%) |
| Memory after 10 s, small session | 47 to 54 MB | 116 to 117 MB | about 2.3x |
| CPU over 30 s, small session at rest | 0.14 to 0.17 s | 0.47 to 0.50 s | about 3x |
| CPU over 30 s, big session (agent working) | 0.37 to 0.39 s | 0.82 to 0.85 s | about 2.2x |
| Keypress to screen (median of 16) | 48 ms | 46 ms | same (mostly the measuring tool) |

Notes: three PR runs on the small session first looked like timeouts. They were the measuring script waiting for a footer that a placeholder suggestion had replaced; main does the same (bug 4), so those runs are left out of the PR median.

## 3. Accuracy (what each build reads from the same agent panes)

Pending.

## 4. Features, one by one

Result per build: ✅ works, ⚠️ works with a problem, ❌ broken, – not tested (reason given).

| Feature | main | PR #7 | Notes |
|---|---|---|---|
| Open chat mode (Ctrl+A then C / palette) and leave it (Esc), agent pane restored | pending | pending | |
| Send a message; it shows as yours, then the reply | pending | pending | |
| Each reply its own message (several in one turn) | pending | pending | |
| Working status: elapsed, step count, latest step | pending | pending | |
| Stop the agent (Ctrl+C / stop button), message back in the field | pending | pending | |
| Questions and permission prompts as option cards, answered from chat | pending | pending | |
| Claude folder-trust menu (bug 1) | pending | pending | |
| Codex trust menus (bug 2) | pending | pending | |
| Antigravity trust menu | pending | pending | |
| Drafts move into chat on open and back on leave/close (bug 3) | pending | pending | |
| Text editor field: cursor, selection, undo, Cmd+A, formatting keys | pending | pending | |
| Shift+Enter new line; Up recalls last message | pending | pending | |
| Slash menu: agent commands, skills, chat commands | pending | pending | |
| Search (Ctrl+F) | pending | pending | |
| Thinking/steps toggle (Ctrl+T), synced across open views | pending | pending | |
| Looks: iMessage and plain, no leftovers on switch | pending | pending | |
| Themes: light, dark, auto | pending | pending | |
| Modes: shown, Shift+Tab and /mode switch (Claude, Antigravity) | pending | pending | |
| Task list | pending | pending | |
| Plans (plan mode approval) | pending | pending | |
| Rewind | pending | pending | |
| Photos and files: attach, thumbnails, open | pending | pending | |
| Links: favicon icon, wraps inside the bubble | pending | pending | |
| Copy: drag, double-click a bubble, code cards | pending | pending | |
| Notifications while on another tab | pending | pending | |
| Agent errors shown (Codex request errors, Antigravity quota) | pending | pending | |
| Welcome card for first-time users | pending | pending | |
| Updates: daily check, notice, /update, /update on|off | pending | pending | |
| Text-only renderer (no canvas) | pending | pending | |
| iPhone Rex app | pending | pending | |

## 5. Logging and failure handling

Pending.

## 6. Bugs found

Each bug is logged here when found, fixed by a helper in a separate worktree (`fix/eval-main`, `fix/eval-pr7`), and retested.

| # | Bug | Builds | Status |
|---|---|---|---|
| 1 | Claude Code's "trust this folder?" menu (unnumbered, `❯` marker) never shows as a card, so a new folder can't be answered from chat | both | fixed: main `27e5edd`, PR `f6f6739`, 2 new tests; retest pending |
| 2 | Menus drawn high on screen are missed: Codex pads the pane with rows of single spaces, which pushes the menu out of the 14-line window the reader checks | both | fixed: main `f408210`, PR `19aca23`, fixture test; retest pending |
| 3 | Closing a chat view loses the text typed in its field. main hands it back to the agent's input; PR #7 drops it (its runtime ignored the hang-up signal a closing pane sends) | PR #7 only | fixed: PR `8647a11`, 4 new tests; retest pending |
| 4 | Claude's empty-field example (`Try "how does <filepath> work?"`) shows as a Tab suggestion; Tab would fill the field with it | both | fixed: main `8bdddf2`, PR `7072ada`, 1 new test; retest pending |

Not bugs (test artifacts): a pane running `zsh -c 'codex; …'` shows "no agent running" in both builds, because the shell stays in front.

## Change log

- Started evaluation.
- Section 1 filled in.
- Bugs 1 to 3 found while answering the agents' first-run menus from chat; fixes running in parallel.
- Section 2 (speed) filled in. Bug 4 found while timing.
