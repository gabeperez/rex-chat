---
description: Toggle Rex chat mode (hide code, show only the conversation)
---
The /chat hook normally handles this before it reaches you. If you are reading it, the hook was skipped (the command arrived while you were busy, for example), so do it yourself, right now, before anything else: run `rex do chat_mode -s "$REX_BLOCK" -b "$REX_BLOCK"` in the shell. Then reply with exactly: Chat mode toggled. Then carry on with whatever you were doing.
