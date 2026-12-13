-- Chat mode: show an agent pane (Claude Code, Codex, Antigravity) as a chat-only view.
-- The chat view takes the agent pane's place in the layout (so every Rex app, the iPhone
-- one included, shows it) while the agent keeps running detached. Toggling swaps back.
-- https://github.com/gabeperez/rex-chat
local HOME = os.getenv("HOME")
local VIEWER = os.getenv("REXCHAT_BIN") or (HOME .. "/.local/bin/rexchat")
-- The chat pane takes the agent's label so the sidebar name stays the same; CHAT_LABEL is the fallback.
-- Rex's iPhone composer shows the label as "Message <label>".
-- The hidden agent carries the link: its label becomes "chat-hidden:<chat block>|<old label>",
-- so rescue only ever touches panes chat mode hid.
local CHAT_LABEL = "Chat"
local HIDDEN = "chat-hidden:"
local LEGACY = "chat:" -- chat panes from before the rename were labelled chat:<agent block>

local function hidden_label(chat_id, old) return HIDDEN .. chat_id .. "|" .. (old or "") end
-- For a hidden agent's label: the chat block it points to, and its original label.
local function parse_hidden(l)
  if (l or ""):sub(1, #HIDDEN) ~= HIDDEN then return nil end
  local rest = l:sub(#HIDDEN + 1)
  local bar = rest:find("|", 1, true)
  if not bar then return nil, rest end
  return rest:sub(1, bar - 1), rest:sub(bar + 1)
end
-- The agent hidden behind chat pane `chat_id`.
local function agent_for(list, chat_id, chat_label)
  for _, b in ipairs(list) do
    if parse_hidden(b.label) == chat_id then return b.block_id end
  end
  if (chat_label or ""):sub(1, #LEGACY) == LEGACY then return chat_label:sub(#LEGACY + 1) end
end

-- One line per action run, so a palette tap that "does nothing" can be diagnosed.
local LOG = (os.getenv("XDG_STATE_HOME") or (HOME .. "/.local/state")) .. "/rex-chat/actions.log"
local function log(msg)
  rex.exec({ "mkdir", "-p", LOG:match("(.*)/") })
  local f = io.open(LOG, "a")
  if f then f:write(os.date("%Y-%m-%d %H:%M:%S "), msg, "\n"); f:close() end
end
-- Run an action body with its context and outcome logged; errors still reach the caller.
local function logged(name, body)
  return function(ctx, args)
    local where = string.format("%s session=%s block=%s origin=%s client=%s", name,
      tostring(ctx.session_id), tostring(ctx.block_id), tostring(ctx.origin), tostring(ctx.client_id))
    local ok, res = pcall(body, ctx, args)
    if ok then log(where .. " -> " .. (type(res) == "table" and tostring(res.mode or res.restored) or tostring(res)))
    else log(where .. " ERROR " .. tostring(res)); error(res, 0) end
    return res
  end
end

local function call(method, args)
  local r, err = rex.call(method, args)
  if r == nil then error("Chat mode: " .. method .. ": " .. tostring(err)) end
  return r
end

local function blocks(sid)
  return call("session.list_blocks", { session_id = sid }).blocks or {}
end

local function find(list, id)
  for _, b in ipairs(list) do if b.block_id == id then return b end end
end

-- Put the detached agent back where the chat view is, then close the chat view.
local function restore(sid, chat_id, agent_id)
  local list = blocks(sid)
  local agent = find(list, agent_id)
  if agent and chat_id and find(list, chat_id) then
    if agent.placement == "detached" then
      call("session.move_block", { session_id = sid, block_id = agent_id, anchor_block_id = chat_id, direction = "horizontal", side = "after" })
    end
    call("session.swap_blocks", { session_id = sid, block_id = agent_id, other_block_id = chat_id })
  end
  if chat_id and find(list, chat_id) then
    call("block.close", { session_id = sid, block_id = chat_id })
  end
  if agent then
    local l = agent.label or ""
    if l:sub(1, #HIDDEN) == HIDDEN then
      local _, old = parse_hidden(l)
      call("session.set_block_label", { session_id = sid, block_id = agent_id, label = old ~= "" and old or "shell" })
    end
    call("session.focus_block", { session_id = sid, block_id = agent_id })
  end
  return { mode = "terminal" }
end

local function chat_on(sid, agent_id, agent_label)
  local made = call("session.new_split", {
    session_id = sid, anchor_id = agent_id, direction = "horizontal", side = "after", focus = false,
    layout = { block = {
      flavor = "com.superlogical.terminal.shell",
      label = (agent_label ~= nil and agent_label ~= "") and agent_label or CHAT_LABEL,
      options = { command = { VIEWER, "view", "--target", agent_id }, exit = { on_completion = true } },
    } },
  })
  local chat_id = made.block_ids[1]
  call("session.swap_blocks", { session_id = sid, block_id = agent_id, other_block_id = chat_id })
  call("session.set_block_label", { session_id = sid, block_id = agent_id, label = hidden_label(chat_id, agent_label) })
  call("session.detach_block", { session_id = sid, block_id = agent_id })
  call("session.focus_block", { session_id = sid, block_id = chat_id })
  return { mode = "chat", chat = chat_id }
end

local function toggle(ctx)
  local sid = ctx.session_id
  local id = ctx.block_id
  if not id then error("Chat mode: no focused pane") end
  local list = blocks(sid)
  local me = find(list, id)
  local label = me and me.label or ""

  -- Handed the hidden agent itself (a chat view's REX_BLOCK can name its agent rather than
  -- the view): swap back to it. Without this, leaving chat opened a second chat view.
  local hid_chat = parse_hidden(label)
  if hid_chat and find(list, hid_chat) then return restore(sid, hid_chat, id) end

  -- Focus is on a chat pane: go back to its agent.
  local agent_id = agent_for(list, id, label)
  if agent_id then return restore(sid, id, agent_id) end
  -- A chat pane in this window whose agent is hidden: go back to it.
  for _, b in ipairs(list) do
    if me and b.window_id == me.window_id and b.block_id ~= id then
      local a = agent_for(list, b.block_id, b.label)
      if a and find(list, a) and find(list, a).placement == "detached" then return restore(sid, b.block_id, a) end
    end
  end
  if label:sub(1, #HIDDEN) == HIDDEN then local _, old = parse_hidden(label); label = old end
  return chat_on(sid, id, label)
end

rex.action {
  name = "chat_mode",
  title = "Chat mode: toggle",
  description = "Show the agent in this pane as a plain chat, with code hidden",
  category = "Agents",
  keywords = "chat hide code focus claude codex antigravity",
  run = logged("toggle", toggle),
}

-- Leaving chat from inside the chat view. Given the agent, it puts the agent back and closes
-- the chat view; it never opens one, so a confused caller can't spawn a second chat view.
-- focus=false leaves focus alone (tests).
rex.action {
  name = "chat_mode_exit",
  title = "Chat mode: leave",
  category = "Agents",
  keywords = "chat leave exit terminal",
  run = logged("exit", function(ctx, args)
    local sid = ctx.session_id
    local agent_id = args and args.agent
    if type(agent_id) ~= "string" then error("Chat mode: leave needs agent=<block>") end
    local list = blocks(sid)
    local a = find(list, agent_id)
    if not a then return { mode = "terminal", note = "agent gone" } end
    local chat_id, old = parse_hidden(a.label)
    if chat_id and find(list, chat_id) then
      if args.focus == false then
        -- restore() without the final focus
        if a.placement == "detached" then
          call("session.move_block", { session_id = sid, block_id = agent_id, anchor_block_id = chat_id, direction = "horizontal", side = "after" })
        end
        call("session.swap_blocks", { session_id = sid, block_id = agent_id, other_block_id = chat_id })
        call("block.close", { session_id = sid, block_id = chat_id })
        call("session.set_block_label", { session_id = sid, block_id = agent_id, label = (old and old ~= "") and old or "shell" })
        return { mode = "terminal" }
      end
      return restore(sid, chat_id, agent_id)
    end
    -- The chat view is already gone: just make sure the agent is visible and labelled as before.
    if a.placement == "detached" and ctx.block_id and ctx.block_id ~= agent_id and find(list, ctx.block_id) then
      call("session.move_block", { session_id = sid, block_id = agent_id, anchor_block_id = ctx.block_id, direction = "horizontal", side = "after" })
    end
    if chat_id then call("session.set_block_label", { session_id = sid, block_id = agent_id, label = (old and old ~= "") and old or "shell" }) end
    if args.focus ~= false then call("session.focus_block", { session_id = sid, block_id = agent_id }) end
    return { mode = "terminal" }
  end),
}

-- Safety net: if a chat view died and left its agent detached, put the agent back
-- beside the focused pane. Only panes chat mode hid are touched.
rex.action {
  name = "chat_mode_rescue",
  title = "Chat mode: bring back hidden agent panes",
  category = "Agents",
  keywords = "chat restore detached lost agent",
  run = logged("rescue", function(ctx)
    local list = blocks(ctx.session_id)
    local n = 0
    for _, b in ipairs(list) do
      local chat_id, old = parse_hidden(b.label)
      local legacy_chat = false
      for _, c in ipairs(list) do if (c.label or "") == LEGACY .. b.block_id then legacy_chat = true end end
      if b.placement == "detached" and (chat_id or old) and not (chat_id and find(list, chat_id)) and not legacy_chat then
        call("session.move_block", { session_id = ctx.session_id, block_id = b.block_id, anchor_block_id = ctx.block_id })
        call("session.set_block_label", { session_id = ctx.session_id, block_id = b.block_id, label = (old and old ~= "") and old or "shell" })
        n = n + 1
      end
    end
    return { restored = n }
  end),
}

rex.bind("ctrl+a>c", "chat_mode")

-- The media strip: a short pane under an agent showing the photos, videos, files and links in its
-- conversation, so they can be opened from the normal terminal view too. It works with or without
-- chat mode and stays until toggled off. Its label names the agent it belongs to.
local STRIP = "media:"
local STRIP_ROWS = 7
local function strip_for(list, agent_id)
  for _, b in ipairs(list) do if (b.label or "") == STRIP .. agent_id then return b.block_id end end
end
-- The agent a pane belongs to: itself, the agent behind a chat view, or the one a strip shows.
local function agent_of(list, id)
  local me = find(list, id)
  local l = me and me.label or ""
  if l:sub(1, #STRIP) == STRIP then return l:sub(#STRIP + 1) end
  return agent_for(list, id, l) or id
end
local function strip_toggle(ctx)
  local sid = ctx.session_id
  if not ctx.block_id then error("Media strip: no focused pane") end
  local list = blocks(sid)
  local agent_id = agent_of(list, ctx.block_id)
  local agent = find(list, agent_id)
  if not agent then error("Media strip: agent pane not found") end
  local open = strip_for(list, agent_id)
  if open then call("block.close", { session_id = sid, block_id = open }); return { mode = "strip off" } end
  -- With chat mode on, the agent is hidden and the chat view holds its place.
  local anchor = agent_id
  if agent.placement == "detached" then
    local chat_id = parse_hidden(agent.label)
    if chat_id and find(list, chat_id) then anchor = chat_id end
  end
  -- About STRIP_ROWS rows on the smallest screen showing the pane (a phone, usually).
  local rows = 40
  local ok, size = pcall(call, "block.method", { session_id = sid, block_id = anchor, method = "size" })
  if ok and type(size) == "table" then
    rows = size.rows or rows
    for _, d in ipairs(size.desired or {}) do if d.rows and d.rows < rows then rows = d.rows end end
  end
  local ratio = math.max(0.6, math.min(0.92, 1 - STRIP_ROWS / math.max(rows, 1)))
  call("session.new_split", {
    session_id = sid, anchor_id = anchor, direction = "vertical", side = "after", focus = false, ratio = ratio,
    layout = { block = {
      flavor = "com.superlogical.terminal.shell", label = STRIP .. agent_id,
      options = { command = { VIEWER, "strip", "--target", agent_id }, exit = { on_completion = true } },
    } },
  })
  return { mode = "strip on" }
end
rex.action {
  name = "chat_strip",
  title = "Media strip: toggle",
  description = "Show the photos, videos, files and links from the agent in this pane, under it",
  category = "Agents",
  keywords = "media strip photos videos files links attachments",
  run = logged("strip", strip_toggle),
}
rex.bind("ctrl+a>m", "chat_strip")


-- Keys of a Mac text field that Rex keeps for itself (Cmd+A selects the whole pane, say). In a
-- chat view they go to the message field, which knows what to do with them; in any other pane
-- the binding declines and Rex's own action runs. Cmd+V stays Rex's: its paste reaches the field.
local function is_chat(sid, id)
  local list = blocks(sid)
  local me = find(list, id)
  return me ~= nil and agent_for(list, id, me.label) ~= nil
end
for _, key in ipairs({
  "cmd+a", "cmd+c", "cmd+x", "cmd+z", "cmd+shift+z", "cmd+y",
  "cmd+b", "cmd+i", "cmd+e", "cmd+k", "cmd+shift+x", "cmd+shift+7", "cmd+shift+8",
  "cmd+left", "cmd+right", "cmd+up", "cmd+down", "cmd+backspace", "cmd+delete",
  "cmd+shift+left", "cmd+shift+right", "cmd+shift+up", "cmd+shift+down",
}) do
  rex.bind(key, function(ctx, ev)
    if not (ctx.session_id and ctx.block_id and ev and ev.payload) then return false end
    local ok, chat = pcall(is_chat, ctx.session_id, ctx.block_id)
    if not (ok and chat) then return false end
    return (pcall(call, "block.event", { session_id = ctx.session_id, block_id = ctx.block_id, event = { type = "key", payload = ev.payload } }))
  end)
end
