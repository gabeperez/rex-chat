#!/bin/sh
# Prompt hook: "/chat" toggles Rex chat mode for this pane and "/media" its media pane, and neither
# reaches the model. Every other prompt passes through.
#   Claude Code and Codex run it as a UserPromptSubmit hook.
#   Antigravity runs it as a PreInvocation hook, before every model call; only the first call of a
#   turn carries what you typed, and Antigravity wants its own JSON back.
fields=$(jq -r '[.hookEventName // "", (.invocationNum // 0 | tostring), (.lastUserInput // .prompt // "")] | @tsv' 2>/dev/null)
event=$(printf '%s' "$fields" | cut -f1)
call=$(printf '%s' "$fields" | cut -f2)
prompt=$(printf '%s' "$fields" | cut -f3- | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')
agy=""
[ "$event" = "PreInvocation" ] && agy=1

# Antigravity reads stdout on every call, so it gets an empty answer whenever there's nothing to do.
pass() { [ -n "$agy" ] && printf '%s\n' '{}'; exit 0; }
# Stop the prompt and show $1 instead.
stop() {
  if [ -n "$agy" ]; then
    jq -cn --arg m "$1" '{injectSteps: [{systemMessage: {systemMessage: "", metadata: {user_markdown: $m}}}], terminationBehavior: "terminate"}'
  else
    jq -cn --arg m "$1" '{decision: "block", reason: $m}'
  fi
  exit 0
}

[ -n "$agy" ] && [ "$call" != "0" ] && pass
case "$prompt" in
  /chat|/chat-mode|/media|/strip) ;;
  *) pass ;;
esac
[ -z "$REX_BLOCK" ] && stop "Chat mode needs Rex: this terminal is not a Rex pane."
# /strip is the old name for /media.
if [ "$prompt" = "/media" ] || [ "$prompt" = "/strip" ]; then
  # shellcheck disable=SC1010 # "do" is a rex subcommand here
  rex do chat_media -s "$REX_BLOCK" -b "$REX_BLOCK" >/dev/null 2>&1 &
  stop "Media toggled. Type /media again, or press Ctrl+A then M, to hide it."
fi
# shellcheck disable=SC1010 # "do" is a rex subcommand here
rex do chat_mode -s "$REX_BLOCK" -b "$REX_BLOCK" >/dev/null 2>&1 &
stop "Chat mode on. Press Esc, type /code, or Ctrl+A then C to return to the terminal."
