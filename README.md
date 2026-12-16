<p align="center"><img src="media/logo.png" width="128" height="128" alt="rex-chat icon: a blue chat bubble holding a terminal prompt"></p>

# rex-chat

Chat mode for [Rex](https://www.superlogical.com/rex). It shows a Claude Code, Codex or Antigravity pane as a plain conversation: your messages and the agent's replies, with code and tool output hidden. While the agent works you see a typing bubble and the time elapsed.

![Chat mode driving a Claude Code session in Rex](media/hero.gif)

<sub>A real Claude Code session in chat mode, sped up while the agent works. [Full-quality MP4](media/hero.mp4).</sub>

Your messages are blue bubbles on the right and the agent's are gray on the left, as in Messages. Code blocks inside replies collapse to `⟨code hidden · 14 lines⟩`.

Toggle it on and off at any point in a session. The agent keeps running underneath, so switching back shows the full terminal exactly as it was.

## Screenshots

| First run | A conversation |
|---|---|
| ![The welcome card shown the first time chat mode opens](media/welcome.png) | ![Two turns with Claude Code, with a summary of edits under each reply](media/conversation.png) |
| **A question from the agent** | **After answering** |
| ![A multiple choice question from the agent shown as a card with numbered options](media/question-card.png) | ![The agent's reply after the option was picked](media/answered.png) |

Questions and permission prompts show as cards. Tap an option or press its number:

![Answering a question card](media/questions.gif)

<sub>[Full-quality MP4](media/questions.mp4).</sub>

## Quick start

1. Install [Rex](https://www.superlogical.com/rex), [Bun](https://bun.sh) and `jq` (`brew install jq`).
2. Run:
   ```sh
   git clone https://github.com/gabeperez/rex-chat
   cd rex-chat
   ./install.sh --hooks
   ```
3. In Rex, open a pane running Claude Code, Codex or Antigravity (`claude`, `codex` or `agy`).
4. Press **Ctrl+A then C**, or type `/chat`. The pane turns into a chat.
5. Type a message and press Enter. Press **Esc** to get the terminal back (when the agent is asking something or has a panel open, Esc goes to the agent first).

The first time you open chat mode, a card at the bottom lists the basics. It goes away after your first message; type `/welcome` to see it again.

**Cheat sheet**

| Do this | Press or type |
| --- | --- |
| Chat mode on or off | Ctrl+A then C, `/chat`, or Esc to leave |
| New line | Shift+Enter |
| Move by word or to the line's ends | Option+←/→, Cmd+←/→ (or Ctrl+A, Ctrl+E) |
| Select text | Shift with any move, Cmd+A, or drag in the field |
| Delete a word or to the line's start | Option+Delete, Cmd+Delete (or Ctrl+W, Ctrl+U) |
| Undo, redo | Cmd+Z, Cmd+Shift+Z |
| Copy, cut, paste | Cmd+C, Cmd+X, Cmd+V |
| Bold, italic, code, strikethrough | Cmd+B, Cmd+I, Cmd+E, Cmd+Shift+X |
| Link, bulleted list, numbered list | Cmd+K, Cmd+Shift+8, Cmd+Shift+7 |
| Commands menu | `/` |
| Search the conversation | Ctrl+F |
| Show the agent's steps and thinking | Ctrl+T or `/thinking` |
| Edit a queued or last message | Up in an empty field |
| Stop the agent | Ctrl+C |
| Change the look | `/bluebubbles`, `/plain`, `/light`, `/dark`, `/auto` |
| Show the tips again | `/welcome` |

Something hidden or stuck? Run **Chat mode: bring back hidden agent panes** from the Rex command palette.

## Install

Needs Rex, [Bun](https://bun.sh) and `jq`.

```sh
git clone https://github.com/gabeperez/rex-chat
cd rex-chat
./install.sh --hooks
```

`--hooks` adds `/chat` and `/media` to Claude Code, Codex and Antigravity. In Antigravity they are skills, since it turns away slash commands it doesn't know, plus a hook that runs them before the model is called. Leave it out to use only the shortcut and palette. Every config file the installer edits gets a timestamped backup first. `./install.sh --uninstall` removes everything it added.

### Updates

Chat mode keeps itself up to date. About once a day a chat view asks GitHub for the newest release; if yours is older, it installs it in the background and tells you, and the next chat view you open runs it. Only published releases are installed, never unreleased changes. Nothing else is sent, and the check is skipped when GitHub can't be reached.

- `/update` checks and installs right away.
- `/update off` stops automatic installs. You still see "Update vX.Y.Z available · /update" under the field when one is out. `/update on` turns them back on.
- From a terminal: `~/.local/share/rex-chat/install.sh --update`.
- A copy installed from a git checkout that isn't exactly a release counts as a development copy: it shows the notice but is never replaced, even by `/update`. Update it from the checkout with `./install.sh`.

To ship an update, run the **Release** workflow (Actions tab, or `gh workflow run release -f bump=patch`). It tags main as the next version and publishes the release; every install picks it up within a day. Installs made before updates existed need one manual `./install.sh` from a fresh checkout first.

## Use

| Where | Turn chat mode on | Back to the terminal |
| --- | --- | --- |
| Any agent pane | Ctrl+A then C | Ctrl+A then C |
| Command palette | Chat mode: toggle | Chat mode: toggle |
| Claude Code, Codex, Antigravity | `/chat` | |
| Inside the chat view | | Esc or `/code` |

Type in the chat view and press Enter to send to the agent. PgUp and PgDn scroll.

The thread shows each reply the agent writes as its own message, including several in one turn while it keeps working. Each message has its sender and time above it: yours sit on the right, the agent's on the left. A status line above the input shows whether the agent is working, with the time elapsed, the step count and its latest step. Photos you attach show as thumbnails above the input before you send and as cards in the thread after. Click one to open it in the device's own viewer. Other files show as one line, such as `▸ 📄 1 file · 1.4 MB`.

Photos the agent names by path in a reply show under it. Several photos show as a row of thumbnails. Tapping one opens that photo in the device's own viewer (Quick Look on iPhone, Preview on a Mac); Ctrl+O opens the built-in viewer instead, and it takes over if the device can't open them. When the agent suggests a next prompt, it shows in the empty input; Tab or a tap fills it in.

Type `/thinking` or press Ctrl+T to show the agent's work above each reply: what it said between steps (●), its steps (⎿), and its thinking (✻) where the agent records it. While the agent works, the turn shows as it happens. Press it again to hide it. The choice is remembered and applies at once in every open chat view, with no reload. Claude Code keeps the text of only some thinking blocks, so some turns show none.

When Codex fails a request (a model your account can't use, say), the error shows in the status line, since Codex doesn't write it to its transcript.

Messages, yours and the agent's, are formatted from Markdown: bold, italics, strikethrough, inline code, lists, checklists, quotes, code blocks and tables. A table fills its bubble: long cells wrap inside their column, numbers line up on the right, and on a narrow screen each row becomes a small card. Japanese, Chinese and Korean text is measured at its real width, so it wraps inside the bubble too.

Links show in the site's own colour with its icon in front; tap one to open it on the device you're using. The icon comes from the linked site itself and is cached for 30 days.

Type `/bluebubbles` for the BlueBubbles look (bubbles, read receipts, a typing bubble) and `/plain` to go back; the choice is remembered. Everything above works in both looks. Type `/light`, `/dark` or `/auto` to pick the appearance; auto follows the terminal's background.


## How it works

The chat view is a normal Rex pane that takes the agent pane's place in the layout, so every Rex app shows it, the iPhone app included. The agent pane is detached while the view is up and keeps running. Toggling back swaps it into the same spot.

The view never scrapes the screen. It reads each agent's own transcript:

| Agent | Source |
| --- | --- |
| Claude Code | `~/.claude/sessions/<pid>.json` for the session and busy state, then the session's JSONL transcript |
| Codex | The rollout JSONL the process has open, with `task_started` and `task_complete` for working state |
| Antigravity | The conversation's SQLite database in `~/.gemini/antigravity-cli/conversations`, read only with SELECT |

These are internal formats, so an agent update can break a reader. If a chat view ever crashes and leaves an agent hidden, run **Chat mode: bring back hidden agent panes** from the palette.

## Files

- `rexchat.ts`: starts the chat view (`rexchat view --target BLOCK`), the media pane (`rexchat media --target BLOCK`), or `rexchat dump --target BLOCK` to print what it parsed
- `src/`: the viewer itself
  - `app.ts`: the view: sending, keys, mouse, polling the agent pane, the main loop
  - `sources.ts`: reading each agent's transcript (Claude Code, Codex, Antigravity)
  - `parsers.ts`: reading the agent's screen: questions and menus, its footer, your draft, errors
  - `render.ts`, `gfx.ts`, `text.ts`, `theme.ts`: laying out and drawing the thread, the pictures behind it, Markdown and colours
  - `reactions.ts`: reactions, replies and the notes they add to your next message
  - `strip.ts`: the media pane
  - `cards.ts`: previews for the media pane's link and file cards
  - `preview.ts`, `pick.ts`: Open as Page, and mapping a tap selection back to the message text
  - `editor.ts`, `keys.ts`: the message field and key names
  - `commands.ts`, `updates.ts`, `rex.ts`, `state.ts`: the slash menu, updates, calls to `rex`, shared state
- `test/`: unit tests (`bun test`), with captured agent screens in `test/fixtures`
- `chatmode.lua`: the Rex actions and key binding
- `chat-hook.sh`: the `/chat` and `/media` prompt hook for Claude Code, Codex and Antigravity
- `agy-skills/`: the `/chat` and `/media` skills for Antigravity
- `install.sh`: install, `--hooks`, `--uninstall`

## Contributing

Pull requests are welcome. Every PR runs CI: the viewer must typecheck, pass its tests and compile, the scripts must pass shellcheck, and the history is scanned for secrets. PRs from the owner and collaborators also get an automatic review from Claude, and they can comment `@claude` on an issue or PR to have Claude make the change. Rules for changes are in [CLAUDE.md](CLAUDE.md).

### How it's drawn

Rex supports the kitty graphics protocol, including images placed behind text. Chat mode uses that to draw the bubbles, the top bar, the compose field and photo stacks as smooth images, and puts every word on top as ordinary terminal text, so you can still select and copy anything. Photos you send show as rounded cards; several stack up, and a sideways swipe over a stack flips through it. Click a stack (or press Ctrl+O) for a full-screen viewer, where swiping pages through the photos.

The images are drawn with [@napi-rs/canvas](https://github.com/Brooooooklyn/canvas), which `install.sh` installs. If it's missing, or the terminal doesn't report its cell size, chat mode falls back to drawing bubbles with text characters. Set `REXCHAT_TEXT=1` to force that.

### Everything the terminal pane could do

- **Questions and permission prompts.** When the agent asks you something, the options show as a card in the chat. Tap one, or press its number; Esc cancels it, as in the terminal. A question with checkboxes ticks each option you tap and moves on when you tap Next (or Submit, in Antigravity) or press Enter. When Claude asks several questions at once, the card shows them as tabs and Left and Right switch between them. To turn down a permission prompt and tell Claude what to do instead, type it and press Enter. Chat mode reads the menu off the hidden agent pane and moves the agent's own selection for you. Claude's optional one-key questions, such as its "How is Claude doing this session?" survey, show as a card too: tap an answer or press its number (0 dismisses), or ignore it and keep typing.
- **Panels the agent's commands open.** Settings, status, model and permission pickers, task lists, scrolling reports: anything an agent command shows in place of its input, chat mode mirrors as a card, and your keys go to the agent while it's open. Arrow keys, Tab, Enter, letters and Esc work as in the terminal, and buttons under the card do the same on a phone. Esc closes the panel, not chat mode.
- **What a command prints.** Output from a command like `/context`, `/cost`, `/pwd` or `/mcp` shows in the thread after the command. Claude writes it to its transcript; for Codex and Antigravity it's read off the screen.
- **Errors.** When a turn fails with an error the agent shows only on its own screen, such as a used-up quota, the error shows in the chat status and the turn ends there, with its steps still listed.
- **Stopping.** While the agent works, the button in the field turns into a stop button, and Ctrl+C does the same. The message you stopped comes back into the field so you can edit and resend it.
- **What the agent did.** Under each reply, a line like "Edited 2 files · ran 4 commands". Click it to list each step.
- **Slash commands.** Type `/` for a menu of the agent's commands, your own commands and skills, and chat mode's own (`/light`, `/dark`, `/auto`, `/code`). Arrow keys pick, Tab completes, Enter sends. Every agent command works from chat mode. When one of chat mode's names is also the agent's, or one of your commands or skills, the agent's wins; only `/chat` and `/media` are always chat mode's.
- **Search.** Ctrl+F searches the whole conversation; Enter jumps to older matches, Esc closes it.
- **Copying.** Drag over text to copy it: the copy comes from the message itself, so it has no line breaks where the screen wrapped. Double-click a bubble to copy the whole message. Code blocks show as one-line cards and tables end with one; click it to copy the contents. Links open on the device you're using.
- **Photos, videos and files the agent sends.** A photo or video it names by path shows under its reply (a video as its first frame with a play button), and a document, spreadsheet, web page, audio file or archive shows as a chip with its name and size. Tap any of them to open it on the device you're using. Notes (`.md`, `.txt`) named by full path get a chip too, and so do files listed under a folder the reply names. Paths to source code stay as text, and any path or folder name in a reply opens when you click it, even one wrapped over two lines.
- **The media pane, with or without chat mode.** Type `/media` (in the agent or in chat mode) or press Ctrl+A then M to add a short pane under the agent with the photos, videos, files and links from its replies, newest first. It's a grid of square tiles, like a photo library, with videos showing their length. Link cards carry the site's icon, its colour and the page's preview image and title, fetched from the page itself and cached for a week; file cards show a Quick Look picture of the file's first page and an HTML file's title. Pills at the top filter it to photos, videos, files or links. On a phone, where Rex shows one pane at a time, it is a full screen grid you switch to like any other pane. Tap one to open it on the device you're using; swipe or tap the arrows to see more. It stays until you toggle it off the same way, and closes with the agent's pane.
- **Selecting on a phone.** Tap a message, then Select Text. Tap where the text starts, then where it stops, and tap Copy. Tap rather than hold: holding is Rex's own selection, which copies the screen as it looks. Open as Page shows the message as a page on your device instead, with real tables and pictures to select from and, on a Mac, a Copy button on each table, code block, quote and picture.
- **Notifications.** While you're on another tab, chat mode sends a notification when the agent replies or needs you.
- **Shift+Enter** starts a new line.
- **Your editor.** Ctrl+G opens the message in your editor (`$VISUAL`, `$EDITOR`, else vi), right in the chat pane, as Ctrl+G does in Claude Code and Codex. Save and quit, and the text comes back to the field. If you opened the agent's own editor in the terminal, chat mode says so instead of mirroring it, and what you wrote comes to the field when you close it.
- **Files.** Type `@` and the start of a name for a menu of files in the agent's folder; Tab or Enter puts the one you pick in the message, as in the agent's own input.
- **Your earlier prompts.** Ctrl+R opens Claude's search of the prompts you sent before, as a card you type into. Enter sends the match; Esc puts it in the field to edit.
- **Shell commands.** Start a message with `!` to run it as a shell command in the agent, as in its own input. The command and what it printed show in the thread, for Claude, Codex and Antigravity.
- **Queued messages.** A message you send while Claude works waits for its next step, as in the terminal, and shows "Queued · send now". Tap send now (or press Ctrl+Enter) to hand it over at once.
- **The agent's own shortcuts.** Keys chat mode doesn't use go to the agent as you pressed them, so Ctrl and Alt shortcuts, function keys and Ctrl+Enter work as they do in the terminal, in Claude Code, Codex or Antigravity. Up in an empty field brings back a queued message to edit, or the last one you sent; press it again to go further back. Chat mode keeps Enter, Esc, Tab, Shift+Tab, Page Up and Page Down, Ctrl+C, Ctrl+F, Ctrl+G, Ctrl+O and Ctrl+T for itself.
- **Editing the message.** The field edits like a Mac text field and a shell prompt. Arrows move the cursor, Option moves by word and Cmd to the start or end of the line, and Shift with any of these selects. Click in the field to place the cursor, or drag to select. Option+Delete and Cmd+Delete delete a word or to the line's start, Fn+Delete deletes forward. Cmd+A, Cmd+Z, Cmd+Shift+Z, Cmd+C, Cmd+X and Cmd+V work as usual. The shell's keys work too: Ctrl+A, Ctrl+E, Ctrl+B, Ctrl+K, Ctrl+U, Ctrl+W, Ctrl+Y, Ctrl+D, and Option+B, Option+F, Option+D. In a message of several lines, Up and Down move between its lines. In a chat pane, the Cmd keys go to the message field rather than to Rex: Cmd+A selects your message, not the whole pane. In any other pane they do what Rex normally does.
- **Formatting.** Messages are Markdown, and the field shows it as you type: bold, italics, code and strikethrough appear styled, with their markers dimmed. Cmd+B, Cmd+I, Cmd+E and Cmd+Shift+X put the markers around the selection, or take them off; with nothing selected they add a pair with the cursor between. Cmd+K turns the selection into a link, and Cmd+Shift+8 and Cmd+Shift+7 turn the lines into a bulleted or numbered list. Your sent messages show the same formatting.
- **Drafts carry over.** Text half-typed in the agent's input moves into the chat field when you switch to chat mode, and back when you leave.
- **Plans.** In plan mode, the plan Claude asks you to approve shows in the thread, with the approval options under it. Pick "Tell Claude what to change" and type your changes as a normal message.
- **Modes.** The row under the field shows the agent's mode (Claude's bypass, auto, manual, accept edits or plan; Antigravity's accept-edits, auto and the rest), the model and effort, and anything running in the background (shells, agents). Shift+Tab, a tap on the mode, or `/mode` switches to the next mode, as in the terminal; `/mode plan` keeps switching until plan mode is on.
- **Helpers.** When Claude, Codex or Antigravity sends off a helper (a subagent), a card marks the spot in the thread: what it was asked to do and whether it's working, finished, failed or stopped, kept up to date as it runs, background helpers included. Once it's done, the start of its report shows under the card; tap the card to read the whole report as a page. Files and links in a report show in the media pane too.
- **Task list.** When Claude keeps a task list, it shows above the field: the done count and the current task, or every task. Tap its first row to fold or open it. It's folded on phones to start with.
- **`/helpers`.** A page of the helpers, newest first, each with its state and whole report, then the task list. With no helpers yet, it folds or opens the task list. (`/tasks` goes to the agent's own task panel.)
- **Context.** When the conversation is running out of room, the status shows how much is left. While Claude compacts, the status says so, and a "Conversation compacted" line marks the spot in the thread afterwards.
- **Rewind.** `/rewind` opens Claude's rewind list in the chat: tap the message to go back to, then pick what to restore. The thread drops that message and everything after it, and the message comes back into the field to edit and resend. Messages you sent while Claude was working, and messages from before an earlier rewind, are handled the way Claude handles them. In Codex, `/rewind` does what Esc twice does in its terminal: pick one of your messages, and Codex goes back to before it and puts it back in the field. The thread keeps what came before, as Codex does.
- **Edits.** Steps show the size of each change, such as "Edited rexchat.ts (+12 −3)", as Claude Code does.

## License

MIT
