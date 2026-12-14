---
description: Show or hide the media pane (photos, videos, files and links from this conversation)
---
The /media hook normally handles this before it reaches you. If you are reading it, the hook was skipped (the command arrived while you were busy, for example), so do it yourself, right now, before anything else: run `rex do chat_media -s "$REX_BLOCK" -b "$REX_BLOCK"` in the shell. Then reply with exactly: Media toggled. Then carry on with whatever you were doing.
