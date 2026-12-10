-- Chat mode: show an agent pane (Claude Code, Codex, Antigravity) as a chat-only view.
-- The chat view takes the agent pane's place in the layout (so every Rex app, the iPhone
-- one included, shows it) while the agent keeps running detached. Toggling swaps back.
-- https://github.com/gabeperez/rex-chat
local HOME = os.getenv("HOME")
local VIEWER = os.getenv("REXCHAT_BIN") or (HOME .. "/.local/bin/rexchat")
local PREFIX = "chat:"
-- A hidden agent's label gets this prefix, so rescue only touches panes chat mode hid.
local HIDDEN = "chat-hidden:"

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
      call("session.set_block_label", { session_id = sid, block_id = agent_id, label = l:sub(#HIDDEN + 1) })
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
      label = PREFIX .. agent_id,
      options = { command = { VIEWER, "view", "--target", agent_id }, exit = { on_completion = true } },
    } },
  })
  local chat_id = made.block_ids[1]
  call("session.swap_blocks", { session_id = sid, block_id = agent_id, other_block_id = chat_id })
  call("session.set_block_label", { session_id = sid, block_id = agent_id, label = HIDDEN .. (agent_label or "") })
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

  -- Focus is on a chat view: go back to its agent.
  if label:sub(1, #PREFIX) == PREFIX then
    return restore(sid, id, label:sub(#PREFIX + 1))
  end
  -- This pane's agent already has a chat view somewhere (e.g. /chat typed twice).
  for _, b in ipairs(list) do
    if (b.label or "") == PREFIX .. id then return restore(sid, b.block_id, id) end
  end
  -- A chat view whose agent is detached, in this window: go back to it.
  for _, b in ipairs(list) do
    local l = b.label or ""
    if l:sub(1, #PREFIX) == PREFIX and me and b.window_id == me.window_id then
      local agent = find(list, l:sub(#PREFIX + 1))
      if agent and agent.placement == "detached" then return restore(sid, b.block_id, agent.block_id) end
    end
  end
  if label:sub(1, #HIDDEN) == HIDDEN then label = label:sub(#HIDDEN + 1) end
  return chat_on(sid, id, label)
end

rex.action {
  name = "chat_mode",
  title = "Chat mode: toggle",
  description = "Show the agent in this pane as a plain chat, with code hidden",
  category = "Agents",
  keywords = "chat hide code focus claude codex antigravity",
  run = toggle,
}

-- Safety net: if a chat view died and left its agent detached, put the agent back
-- beside the focused pane. Only panes chat mode hid are touched.
rex.action {
  name = "chat_mode_rescue",
  title = "Chat mode: bring back hidden agent panes",
  category = "Agents",
  keywords = "chat restore detached lost agent",
  run = function(ctx)
    local list = blocks(ctx.session_id)
    local n = 0
    for _, b in ipairs(list) do
      local l = b.label or ""
      local hasChat = false
      for _, c in ipairs(list) do if (c.label or "") == PREFIX .. b.block_id then hasChat = true end end
      if b.placement == "detached" and l:sub(1, #HIDDEN) == HIDDEN and not hasChat then
        call("session.move_block", { session_id = ctx.session_id, block_id = b.block_id, anchor_block_id = ctx.block_id })
        call("session.set_block_label", { session_id = ctx.session_id, block_id = b.block_id, label = l:sub(#HIDDEN + 1) })
        n = n + 1
      end
    end
    return { restored = n }
  end,
}

rex.bind("ctrl+a>c", "chat_mode")
