# rex-chat

Chat mode for Rex: a view that shows a Claude Code, Codex or Antigravity pane as a conversation.
See README.md for what it does and how it reads each agent's transcript.

## Rules

- Chat mode is only a view. The agent must behave exactly as it does in the terminal: keys chat
  mode doesn't use go to the agent unchanged, and nothing here changes the agent's settings.
- Keep it light. An idle view should make as few Rex calls as possible, and nothing should poll
  faster than it needs to. Prefer events and file watches to timers.
- Every redraw must leave nothing behind: rows are erased before they're written, and image
  placements that are no longer used are deleted.
- No personal data, secrets, machine names or home-directory paths in code, docs or commits.
- User-facing text: plain words, no em dashes.
- Commits and PRs carry no AI attribution lines.

## Checking a change

- `bun install` once, then `bun run typecheck` and `bun test` must pass.
- `bun build rexchat.ts --target=bun --external @napi-rs/canvas --outfile=/tmp/rexchat.js` must compile: the installer runs that bundle.
- `shellcheck -S warning install.sh chat-hook.sh` must pass.
- `rexchat dump --target BLOCK` prints what the viewer parsed from an agent pane, without drawing.
- `REXCHAT_TEST=1` runs a look-only view that never types into the agent pane.
  `REXCHAT_TEXT=1` forces the text renderer; `REXCHAT_CELL=8x16` forces the graphics one.
  `REXCHAT_STYLE=bluebubbles` or `plain` picks the look for that view without changing the saved setting.
