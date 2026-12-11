# PR #7 evaluation: Effect rewrite vs current main

Live log of testing PR #7 (Effect 4.2 rewrite) against current `main`, to decide whether to switch.
The bar: the rewrite goes in only if it is as good or better everywhere that matters.

- **Candidate:** branch `pr7-eval` = PR #7 + main merged in (updates, separate replies, text editor, link icons, formatting keys ported to its modules) + a staged installer swap.
- **Baseline:** `main` at `57e90d1`.
- **Where:** Rex on macOS, background windows only, same agent panes for both builds, run one after the other.
- **Status:** done

## Verdict

**Not yet.** You asked that the switch only happen if everything is as good or better. After its bugs were fixed, PR #7 matches main on what it shows and does, but it is slower and heavier, so it doesn't clear that bar today.

| Area | Result |
|---|---|
| Accuracy | Same. 634 of 634 messages read identically from a long session; fresh Claude, Codex and Antigravity panes identical |
| Features | Same, once fixed. Everything tested live behaves the same in both |
| Speed | Worse. Opening a chat takes about 80 ms longer (fixed builds: 562 vs 483 ms on a big session, 370 vs 291 ms on a small one). Keypress to screen is the same (46 vs 48 ms) |
| Resources | Worse. About twice the memory (small session 116 vs 50 MB) and 2 to 3 times the idle CPU. Install is 126 vs 29 MB |
| Code quality | Better. Typechecked, 45 unit tests (main has none), split into modules, a staged install that keeps the old copy if packages fail |
| Bugs | Testing found 10. Five were PR #7 only (3, 5, 7, 8, 10), all regressions from main. Five affected main too, counting bug 9, which the fixes themselves caused and which was fixed before release. All 10 are fixed on local branches |

**Recommendation**
1. Ship main's fixes now (`fix/eval-main`: bugs 1, 2, 4, 6, 9). **Done: merged as #8.** They are real bugs users can hit today, such as Claude and Codex trust menus not showing and long drafts being split.
2. Hold PR #7 until its idle cost comes down. The gap is mostly Effect's runtime: higher memory, extra CPU while idle, and slower startup. Since the project rule is "an idle view should make as few calls as possible", the idle CPU is the part to fix first. The PR #7 fixes are on branch [`fix/eval-pr7`](https://github.com/gabeperez/rex-chat/tree/fix/eval-pr7) for its author.
3. If you value the tests and structure more than the extra ~80 ms and memory, PR #7 with these fixes is safe to switch to: nothing user-visible is worse.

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

Both builds' `dump` run against the same live pane, every message compared (a test-only switch prints them all).

| Pane | Messages (main / PR) | Roles | Text | Steps per message | Trail per message |
|---|---|---|---|---|---|
| This session (Claude, about 630 messages) | 634 / 634 | identical | 1 differs, see note | identical | identical |
| Fresh test Claude | identical | identical | identical | identical | identical |
| Fresh test Codex | 0 / 0 | | | | |

Note: the one text difference is where the dump's 300-character cut falls inside a code card (PR's card text includes the code rows' marker). What reaches the screen is the same.
## 4. Features, one by one

Result per build: ✅ works, ⚠️ works with a problem, ❌ broken, – not tested (reason given).

| Feature | main | PR #7 | Notes |
|---|---|---|---|
| Open chat mode (Ctrl+A then C / palette) and leave it (Esc), agent pane restored | – | – | The shortcut always opens the installed copy, so it can't pick a build. Leaving by closing the view was tested under drafts |
| Send a message; it shows as yours, then the reply | ✅ | ✅ | Real Haiku task: file created and run, steps and reply shown |
| Each reply its own message (several in one turn) | ✅ | ✅ | Alpha / ls / Bravo / pwd / Charlie: identical |
| Working status: elapsed, step count, latest step | ✅ | ✅ | Also shows background shells ("1 shell") |
| Stop the agent (Ctrl+C / stop button), message back in the field | ✅ | ✅ | Claude shows Interrupted; message returns to the field |
| Questions and permission prompts as option cards, answered from chat | ✅ | ✅ | Claude's question tool, answered with 2. Real permission prompts not reachable: this machine's settings allow the commands tried |
| Claude folder-trust menu (bug 1) | ✅ fixed | ✅ fixed | Retested live: card shown, answering it works |
| Codex trust menus (bug 2) | ✅ fixed | ✅ fixed | Retested live on the hooks menu: card shown, 3 answers it |
| Antigravity trust menu | – | – | Antigravity didn't ask in a new folder this time. Antigravity itself: identical screens, draft round-trip and a sent message all work in both |
| Drafts move into chat on open and back on leave/close (bug 3) | ⚠️ (bug 6) | ❌ → fixed (bug 3), ⚠️ (bug 6) | Both turn the agent's soft wraps into real line breaks (bug 6) |
| Text editor field: cursor, selection, undo, Cmd+A, formatting keys | ✅ | ✅ | Cursor moves and inserts; undo is word by word in both |
| Shift+Enter new line; Up recalls last message | ✅ | ✅ | Up recall identical |
| Slash menu: agent commands, skills, chat commands | ✅ | ✅ | /kick finds the skill, /rew finds the agent command |
| Search (Ctrl+F) | ✅ | ✅ | Same matches (1 of 4) |
| Thinking/steps toggle (Ctrl+T), synced across open views | ✅ | ✅ | Second view follows at once |
| Looks: iMessage and plain, no leftovers on switch | ✅ | ✅ | Second view follows at once |
| Themes: light, dark, auto | ✅ | ✅ | Second view follows at once |
| Modes: shown, Shift+Tab and /mode switch (Claude, Antigravity) | ✅ | ✅ | /mode manual, /mode plan work. Claude's modes here: bypass, auto, manual, accept edits, plan |
| Task list | – | – | Not testable live: this Claude setup has no task tool |
| Plans (plan mode approval) | ✅ | ✅ | Plan in the thread, approval options under it |
| Rewind | ✅ | ✅ | Card, cancel with (current), and a real restore: thread drops the message, it returns to the field |
| Photos and files: attach, thumbnails, open | ✅ | ⚠️ (bug 7) | Pasting a file path attaches it with a thumbnail in both; PR pushes the field off screen |
| Links: favicon icon, wraps inside the bubble | – | – | Icons are images; not checked by screen capture |
| Copy: drag, double-click a bubble, code cards | – | – | Needs a real mouse; code and table cards render the same in both |
| Notifications while on another tab | – | – | Not checked |
| Agent errors shown (Codex request errors, Antigravity quota) | – | – | No error came up during testing |
| Welcome card for first-time users | ✅ | ✅ | Shown, same text |
| Updates: daily check, notice, /update, /update on|off | ✅ | ✅ | Notice checked in both; same code. /update not run, so nothing was installed |
| Text-only renderer (no canvas) | ✅ | ⚠️ (bug 10) |  |
| iPhone Rex app | – | – | Not reachable from this machine |

## 5. Logging, updates and install

| Check | main | PR #7 | Notes |
|---|---|---|---|
| Crash log (`~/.local/state/rex-chat/crash.log`) | ✅ time + full stack | ⚠️ no stack (bug 8) | PR logs `Cause([Die(Error: …)])` only |
| Errors thrown outside the main loop are caught, logged, view keeps going | ✅ | ❌ (bug 8) | main: `uncaughtException` / `unhandledRejection` with a 50-per-10s limit |
| Debug log (`REXCHAT_DEBUG=1` or the `debug` file) to render.log | ✅ | ❌ (bug 8) | PR reads the switch but writes nothing |
| Update log (`update.log`) | ✅ | ✅ | Same code path |
| Old-version notice in the info row | ✅ | ✅ | "Update v1.0.3 available" in both |
| Fresh install time (bun cache warm) | 0.2 s | 0.2 s | |
| Installed size | 29 MB | 126 MB | |
| Re-install with package download failing | ✅ (barely uses packages) | ✅ keeps the old copy, says so, exits 1 | |
| Text renderer matches the graphics one | ✅ | ⚠️ (bug 10) | |

## 6. Bugs found

Each bug is logged here when found, fixed by a helper in a separate worktree (`fix/eval-main`, `fix/eval-pr7`), and retested.

| # | Bug | Builds | Status |
|---|---|---|---|
| 1 | Claude Code's "trust this folder?" menu (unnumbered, `❯` marker) never shows as a card, so a new folder can't be answered from chat | both | fixed: main `27e5edd` + `c31a261`, PR `f6f6739` + `3b346b5`. The first fix missed a hidden link code in the real screen; retested live ✅ |
| 2 | Menus drawn high on screen are missed: Codex pads the pane with rows of single spaces, which pushes the menu out of the 14-line window the reader checks | both | fixed: main `f408210`, PR `19aca23`; retested live on Codex's hooks menu ✅ |
| 3 | Closing a chat view loses the text typed in its field. main hands it back to the agent's input; PR #7 drops it (its runtime ignored the hang-up signal a closing pane sends) | PR #7 only | fixed: PR `8647a11`, 4 new tests; retested live ✅ (draft returns to Claude and Antigravity on close) |
| 5 | `rexchat dump` piped into another program is cut off at 512 bytes (output not flushed before exit). Root cause not pinned down; fixed by waiting for the write | PR #7 only | fixed: PR `30186f2`, 1 new test |
| 6 | Drafts taken from the agent's input get real line breaks where the agent's screen wrapped them, so a long one-line message is sent split | both | fixed: main `81d1a54`, PR `fedfed2`, 1 new test; retested live ✅ |
| 7 | With a photo attached, PR #7 draws the bottom of the screen one row too low: the message field and its hints drop off screen | PR #7 only | fixed: PR `8416b9b` (a typed path is attached only once a space or Enter ends it), render test; retested live ✅ |
| 8 | PR #7 logging: crash log lines have no stack trace (`Cause([Die(Error: boom)])`), errors thrown outside its Effect code are not caught or logged, and `REXCHAT_DEBUG` writes nothing to render.log | PR #7 only | fixed: PR `8b03d35` (stack traces, catch-all handlers, render.log), tests |
| 10 | PR #7's text renderer (for terminals without graphics) lost main's navigation bar: the "‹ Terminal" back control (clicking it leaves chat mode), the centred name with its status line, and the "Message" placeholder | PR #7 only | fixed: PR `cfe3b64`; retested live: same header. PR's bubbles are still 2 columns narrower in text mode |
| 9 | Codex menus (folder trust, hooks review) are also read as a draft, so the field fills with the menu text and number keys type instead of answering. Caused by the fixes for bugs 2 and 6, not in the original main | both (fix branches only) | fixed: main `9317c32`, PR `c6b0caa`, tests with the real screen; retested live ✅ |
| 4 | Claude's empty-field example (`Try "how does <filepath> work?"`) shows as a Tab suggestion; Tab would fill the field with it | both | fixed: main `8bdddf2`, PR `7072ada`, 1 new test; the speed runs no longer stall on it ✅ |

Not bugs (test artifacts): a pane running `zsh -c 'codex; …'` shows "no agent running" in both builds, because the shell stays in front.

## Change log

- Started evaluation.
- Section 1 filled in.
- Bugs 1 to 3 found while answering the agents' first-run menus from chat; fixes running in parallel.
- Section 2 (speed) filled in. Bug 4 found while timing.
- Section 3 (accuracy) filled in; bug 5 found there.
- Bug 1 second fix retested live ✅. Speed re-measured on the fixed builds. Verdict written.
- Retests: bugs 6, 7, 9, 10 pass live. Bug 1 failed live again (second cause found).
- Section 5 (logging, updates, install) filled in; bugs 8 and 10 found. Codex menu retest found bug 9 (caused by the fixes).
- Live feature tests on a real Haiku session: sending, several replies, stop, question cards, modes, plans, rewind, editing, settings sync. Bug 6 found during rewind.
- Main's fixes merged as #8, with two review follow-ups (Claude's menu hint must be a whole row; drafts starting with a number are kept). PR #7's fixes pushed as `fix/eval-pr7`.
