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

Pending.

## 3. Accuracy (what each build reads from the same agent panes)

Pending.

## 4. Features, one by one

Pending.

## 5. Logging and failure handling

Pending.

## 6. Bugs found

Each bug is logged here when found, fixed by a helper in a separate worktree (`fix/eval-main`, `fix/eval-pr7`), and retested.

| # | Bug | Builds | Status |
|---|---|---|---|
| 1 | Claude Code's "trust this folder?" menu (unnumbered, `❯` marker) never shows as a card, so a new folder can't be answered from chat | both | fixed: main `27e5edd`, PR `f6f6739`, 2 new tests; retest pending |
| 2 | Menus drawn high on screen are missed: Codex pads the pane with rows of single spaces, which pushes the menu out of the 14-line window the reader checks | both | sent for fixing |
| 3 | Closing a chat view loses the text typed in its field. main hands it back to the agent's input; PR #7 drops it | PR #7 only | sent for fixing |

Not bugs (test artifacts): a pane running `zsh -c 'codex; …'` shows "no agent running" in both builds, because the shell stays in front.

## Change log

- Started evaluation.
- Section 1 filled in.
- Bugs 1 to 3 found while answering the agents' first-run menus from chat; fixes running in parallel.
