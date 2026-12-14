#!/bin/sh
# Install rex-chat: a chat-only view for Claude Code, Codex and Antigravity panes in Rex.
#   ./install.sh            install the viewer, the Rex action and Ctrl+A then C
#   ./install.sh --hooks    also add /chat and /media to Claude Code, Codex and Antigravity
#   ./install.sh --update   install the newest version from GitHub (chat mode runs this daily)
#   ./install.sh --uninstall
set -eu

SRC=$(cd "$(dirname "$0")" && pwd)
SHARE="${XDG_DATA_HOME:-$HOME/.local/share}/rex-chat"
BIN="$HOME/.local/bin"
REXCONF="${XDG_CONFIG_HOME:-$HOME/.config}/rex"
HOOK="$SHARE/chat-hook.sh"
STAMP=$(date +%Y%m%d%H%M%S)

say() { printf '%s\n' "$*"; }
need() { command -v "$1" >/dev/null 2>&1 || { say "rex-chat needs $1 on PATH."; exit 1; }; }

# Remove our hook entries from a hooks JSON file ($1), keeping everything else.
strip_hook() {
  [ -f "$1" ] || return 0
  tmp=$(mktemp)
  jq 'if .hooks.UserPromptSubmit then
        .hooks.UserPromptSubmit |= map(select(all(.hooks[]?; (.command // "") | contains("rex-chat/chat-hook.sh") | not)))
        | if .hooks.UserPromptSubmit == [] then del(.hooks.UserPromptSubmit) else . end
      else . end' "$1" > "$tmp" && mv "$tmp" "$1"
}
add_hook() {
  file=$1
  mkdir -p "$(dirname "$file")"
  [ -f "$file" ] || printf '{}\n' > "$file"
  cp "$file" "$file.bak-rex-chat-$STAMP"
  strip_hook "$file"
  tmp=$(mktemp)
  jq --arg cmd "$HOOK" '.hooks.UserPromptSubmit += [{"hooks":[{"type":"command","command":$cmd,"timeout":5}]}]' "$file" > "$tmp" && mv "$tmp" "$file"
  say "  /chat hook added to $file (backup: $file.bak-rex-chat-$STAMP)"
}
# Antigravity: its global hooks file holds named hooks; ours is "rex-chat", run before each model
# call. /chat and /media are skills there, since it turns away slash commands it doesn't know.
AGY="$HOME/.gemini/config"
add_agy() {
  [ -d "$HOME/.gemini" ] || return 0
  mkdir -p "$AGY/skills"
  file="$AGY/hooks.json"
  [ -f "$file" ] || printf '{}\n' > "$file"
  cp "$file" "$file.bak-rex-chat-$STAMP"
  tmp=$(mktemp)
  jq --arg cmd "$HOOK" '.["rex-chat"] = {"PreInvocation": [{"type": "command", "command": $cmd, "timeout": 5}]}' "$file" > "$tmp" && mv "$tmp" "$file"
  cp -R "$SRC/agy-skills/chat" "$SRC/agy-skills/media" "$AGY/skills/"
  say "  /chat and /media added to Antigravity: $file (backup: $file.bak-rex-chat-$STAMP) and $AGY/skills"
}
strip_agy() {
  rm -rf "$AGY/skills/chat" "$AGY/skills/media"
  [ -f "$AGY/hooks.json" ] || return 0
  tmp=$(mktemp)
  jq 'del(.["rex-chat"])' "$AGY/hooks.json" > "$tmp" && mv "$tmp" "$AGY/hooks.json"
}
remove_require() {
  [ -f "$REXCONF/init.lua" ] || return 0
  tmp=$(mktemp)
  grep -v -e 'require("chatmode")' -e '^-- rex-chat: chat mode' "$REXCONF/init.lua" > "$tmp" || true
  cp "$REXCONF/init.lua" "$REXCONF/init.lua.bak-rex-chat-$STAMP"
  mv "$tmp" "$REXCONF/init.lua"
}

# Fetch a release from GitHub (the tag in $2, or the newest release) and install it. Only
# published releases are installed, never the head of a branch. One update at a time; the
# copy installed now stays put if anything fails.
if [ "${1:-}" = "--update" ]; then
  need curl
  need tar
  need jq
  mkdir -p "$SHARE"
  # The lock sits beside the installed copy, not in it: installing swaps that folder out.
  LOCK="$SHARE.updating"
  if ! mkdir "$LOCK" 2>/dev/null; then
    # A lock left by an update that died more than an hour ago doesn't count.
    if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +60 2>/dev/null)" ]; then rm -rf "$LOCK"; mkdir "$LOCK"; else say "An update is already running."; exit 0; fi
  fi
  TMP=$(mktemp -d)
  trap 'rm -rf "$LOCK" "$TMP"' EXIT
  TAG=${2:-}
  [ -n "$TAG" ] || TAG=$(curl -fsSL --max-time 20 -H "User-Agent: rex-chat" "https://api.github.com/repos/gabeperez/rex-chat/releases/latest" | jq -r .tag_name)
  case "$TAG" in v[0-9]*) ;; *) say "Couldn't find the newest release."; exit 1 ;; esac
  case "$TAG" in *[!v0-9.]*) say "Unexpected release name: $TAG"; exit 1 ;; esac
  curl -fsSL --max-time 120 "https://codeload.github.com/gabeperez/rex-chat/tar.gz/refs/tags/$TAG" | tar -xz -C "$TMP" --strip-components 1
  [ -f "$TMP/install.sh" ] && [ -f "$TMP/rexchat.ts" ] || { say "The download looks incomplete."; exit 1; }
  REXCHAT_VERSION=$TAG sh "$TMP/install.sh" --updated
  exit 0
fi

if [ "${1:-}" = "--uninstall" ]; then
  need jq
  remove_require
  rm -f "$REXCONF/chatmode.lua" "$BIN/rexchat"
  rm -rf "$SHARE" "$SHARE.new" "$SHARE.old" "$SHARE.updating"
  strip_hook "$HOME/.claude/settings.json"
  strip_hook "$HOME/.codex/hooks.json"
  rm -f "$HOME/.claude/commands/chat.md" "$HOME/.claude/commands/media.md" "$HOME/.claude/commands/strip.md"
  strip_agy
  command -v rex >/dev/null 2>&1 && rex config reload >/dev/null 2>&1 || true
  say "rex-chat removed."
  exit 0
fi

need rex
need bun
need jq

mkdir -p "$SHARE" "$BIN" "$REXCONF"
# Build the new copy beside the installed one, then swap the folders, so no view ever sees half
# of each. An update runs the installed install.sh; renaming its folder keeps that open file intact.
NEW="$SHARE.new"
rm -rf "$NEW"
mkdir -p "$NEW"
cp "$SRC/rexchat.ts" "$SRC/chat-hook.sh" "$SRC/package.json" "$SRC/install.sh" "$NEW/"
cp -R "$SRC/agy-skills" "$NEW/agy-skills"
if [ -f "$SRC/bun.lock" ]; then cp "$SRC/bun.lock" "$NEW/"; fi
cp -R "$SRC/src" "$NEW/src"
# Start from the packages already installed, so an update offline keeps them.
if [ -d "$SHARE/node_modules" ]; then cp -R "$SHARE/node_modules" "$NEW/node_modules"; fi
# The canvas library draws the bubbles; without it chat mode falls back to plain text.
( cd "$NEW" && bun install --production --silent ) || echo "note: couldn't install @napi-rs/canvas; chat mode will use the text renderer"
# Chat mode runs src/ bundled into one file: Bun loads it with less memory than module by module.
# rexchat.ts runs the same code if bundling fails.
ENTRY=rexchat.ts
if ( cd "$NEW" && bun build rexchat.ts --target=bun --external @napi-rs/canvas --outfile=rexchat.js >/dev/null 2>&1 ); then ENTRY=rexchat.js; fi
if [ -f "$SHARE/version.json" ]; then cp "$SHARE/version.json" "$NEW/"; fi
rm -rf "$SHARE.old"
mv "$SHARE" "$SHARE.old"
mv "$NEW" "$SHARE"
rm -rf "$SHARE.old"
chmod +x "$SHARE/chat-hook.sh"
BUN=$(command -v bun)
# The viewer runs under the agent's program name (claude, codex, agy) so Rex's
# sidebar keeps showing that agent's icon instead of bun's.
cat > "$BIN/rexchat" <<EOF
#!/bin/zsh
name=rexchat
args=("\$@"); i=\${args[(i)--target]}; t=\${args[i+1]}
if [[ -n \$t ]]; then
  n=\$(rex block call -b "\$t" process 2>/dev/null | jq -r '.foreground.argv0 // empty' 2>/dev/null)
  [[ -n \$n ]] && name=\${n:t}
fi
exec -a "\$name" "$BUN" "$SHARE/$ENTRY" "\$@"
EOF
chmod +x "$BIN/rexchat"
cp "$SRC/chatmode.lua" "$REXCONF/chatmode.lua"

if ! grep -q 'require("chatmode")' "$REXCONF/init.lua" 2>/dev/null; then
  [ -f "$REXCONF/init.lua" ] && cp "$REXCONF/init.lua" "$REXCONF/init.lua.bak-rex-chat-$STAMP"
  printf '\n-- rex-chat: chat mode (Ctrl+A then C, or "Chat mode: toggle" in the palette)\nrequire("chatmode")\n' >> "$REXCONF/init.lua"
fi
# Which release this is, so chat mode can tell when a newer one is out. A copy installed from a
# git checkout that isn't exactly a release tag is a development copy: it's never replaced on its own.
VER=${REXCHAT_VERSION:-}
DEV=false
if [ -z "$VER" ] && git -C "$SRC" rev-parse HEAD >/dev/null 2>&1; then
  VER=$(git -C "$SRC" describe --tags --exact-match 2>/dev/null || true)
  if [ -z "$VER" ] || [ -n "$(git -C "$SRC" status --porcelain)" ]; then
    DEV=true; VER=$(git -C "$SRC" describe --tags --abbrev=0 2>/dev/null || true)
  fi
fi
jq -n --arg v "$VER" --argjson dev "$DEV" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '{version: $v, dev: $dev, installed: $at}' > "$SHARE/version.json"
rex config reload >/dev/null 2>&1 || say "  Run 'rex config reload' once the Rex server is running."
say "Installed. In any Claude Code, Codex or Antigravity pane: Ctrl+A then C, or 'Chat mode: toggle' in the command palette."

if [ "${1:-}" = "--updated" ]; then
  # Updates touch only rex-chat's own files; the agents' config is left as it is. The command
  # files are rex-chat's own: if /chat is set up, keep its siblings (like /media) current too.
  # /strip was /media's old name.
  if [ -f "$HOME/.claude/commands/chat.md" ]; then cp "$SRC/commands/chat.md" "$SRC/commands/media.md" "$HOME/.claude/commands/"; rm -f "$HOME/.claude/commands/strip.md"; fi
  if [ -f "$AGY/skills/chat/SKILL.md" ]; then cp -R "$SRC/agy-skills/chat" "$SRC/agy-skills/media" "$AGY/skills/"; fi
  say "Updated to $VER."
elif [ "${1:-}" = "--hooks" ]; then
  add_hook "$HOME/.claude/settings.json"
  add_hook "$HOME/.codex/hooks.json"
  mkdir -p "$HOME/.claude/commands"
  cp "$SRC/commands/chat.md" "$SRC/commands/media.md" "$HOME/.claude/commands/"
  rm -f "$HOME/.claude/commands/strip.md"
  add_agy
  say "  Codex asks you to review new hooks the next time it starts; trust this one for /chat to work there."
else
  say "Add /chat and /media for Claude Code, Codex and Antigravity with: ./install.sh --hooks"
fi
