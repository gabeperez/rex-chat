#!/bin/sh
# UserPromptSubmit hook for Claude Code and Codex: "/chat" toggles Rex chat mode
# for this pane and is never sent to the model. Every other prompt passes through.
prompt=$(jq -r '.prompt // ""' 2>/dev/null | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
case "$prompt" in
  /chat|/chat-mode|/media|/strip) ;;
  *) exit 0 ;;
esac
if [ -z "$REX_BLOCK" ]; then
  printf '%s\n' '{"decision":"block","reason":"Chat mode needs Rex: this terminal is not a Rex pane."}'
  exit 0
fi
# /strip is the old name for /media.
if [ "$prompt" = "/media" ] || [ "$prompt" = "/strip" ]; then
  # shellcheck disable=SC1010 # "do" is a rex subcommand here
  rex do chat_media -s "$REX_BLOCK" -b "$REX_BLOCK" >/dev/null 2>&1 &
  printf '%s\n' '{"decision":"block","reason":"Media toggled. Type /media again, or press Ctrl+A then M, to hide it."}'
  exit 0
fi
# shellcheck disable=SC1010 # "do" is a rex subcommand here
rex do chat_mode -s "$REX_BLOCK" -b "$REX_BLOCK" >/dev/null 2>&1 &
printf '%s\n' '{"decision":"block","reason":"Chat mode on. Press Esc, type /code, or Ctrl+A then C to return to the terminal."}'
