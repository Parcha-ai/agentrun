-- The issue board: a lane for each column, and cards that glide from one to the next as their agents work.
local card = require("card")
local client = require("client")
local lanes = require("lanes")
local open = require("open")
local panel = require("panel")
local style = require("style")
require("pull")

local FILTERS = {
  { "all", "All" },
  { "working", "Running" },
  { "blocked", "Needs you" },
  { "review", "In review" },
}
local BARS = { "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█" }
local FRAME, GLIDE = 0.04, 0.5 -- seconds between frames, and for a card to reach its place
local GRAPH = 44 -- seconds of activity in the header
local HELP = "click a card for its terminal, its title for the issue     ←↑↓→ move   ⏎ terminal   "
  .. "p pull request   i issue   a message   n needs you   alt+b board"

local function find(c, id)
  for _, it in ipairs(c.board.cards) do
    if it.id == id then return it end
  end
end

local function count(c, column)
  local n = 0
  for _, it in ipairs(c.board.cards) do
    if it.column == column then n = n + 1 end
  end
  return n
end

-- ---- Cards on the move

-- A card's rectangle now, on its way from `move` to `to`.
local function between(move, to)
  local t = math.min(1, (rex.time.now() - move.since) / GLIDE)
  t = 1 - (1 - t) ^ 3
  local at = {}
  for _, key in ipairs({ "x", "y", "w", "h" }) do
    at[key] = math.floor(move[key] + (to[key] - move[key]) * t + 0.5)
  end
  return at
end

local function glide(block)
  local c = block.cache
  if c.gliding then return end
  c.gliding = true
  local function step()
    for id, move in pairs(c.moves) do
      if rex.time.now() - move.since >= GLIDE then c.moves[id] = nil end
    end
    c.gliding = next(c.moves) ~= nil
    block:redraw()
    if c.gliding then block:after(FRAME, step) end
  end
  step()
end

local function same(a, b)
  return a.x == b.x and a.y == b.y and a.w == b.w and a.h == b.h
end

-- Lays the board out again, and sends every card that has a new place gliding to it.
local function arrange(block)
  local c = block.cache
  if not c.width then return end
  if c.filter ~= "all" and count(c, c.filter) == 0 then c.filter = "all" end -- the last of them moved on

  local shown = {}
  for _, it in ipairs(c.board.cards) do
    if c.filter == "all" or it.column == c.filter then shown[#shown + 1] = it end
  end
  local at, laid = lanes.layout(shown, {
    width = c.width,
    height = c.height,
    first = c.first,
    selected = c.selected,
    filtered = c.filter ~= "all",
  })
  for id, to in pairs(at) do
    local was = c.at[id]
    if was and not same(was, to) then
      local move = c.moves[id] and between(c.moves[id], was) or { x = was.x, y = was.y, w = was.w, h = was.h }
      move.since = rex.time.now()
      c.moves[id] = move
    end
  end
  c.at, c.lanes = at, laid
  if not at[c.selected] and shown[1] then c.selected = shown[1].id end
  if next(c.moves) then glide(block) else block:redraw() end
end

-- ---- The board's news

-- Counts the agents' steps by the second, for the graph in the header.
local function count_steps(c, cards)
  local now, steps = math.floor(rex.time.now()), 0
  for _, it in ipairs(cards) do
    steps = steps + math.max(0, it.step_count - (c.steps[it.id] or it.step_count))
    c.steps[it.id] = it.step_count
  end
  c.pulse[now] = (c.pulse[now] or 0) + steps
  c.pulse[now - GRAPH - 5] = nil
end

local function sync(block)
  local c = block.cache
  if c.busy then return end
  c.busy = true
  local board, problem = client.ask("/board")
  c.problem = problem
  if board then
    count_steps(c, board.cards)
    c.board = board
    arrange(block)
  end
  c.busy = false
end

-- ---- What a click or a key does

local function send(c, ticket, text)
  if not text:match("%S") then return end
  local _, problem = client.ask("/message", { ticket = ticket, text = text })
  c.note = problem
end

local actions = {
  close = function(c) c.issue = nil end,
  keep = function() end,
  filter = function(c, _, _, id) c.filter = id == c.filter and "all" or id end,
  issue = function(c, it) c.issue = c.issue ~= it.id and it.id or nil end,
  lead = function(c, _, session)
    c.issue = nil
    open.lead(session)
  end,
  message = function(c, it)
    if panel.hears(it) then c.typing = { id = it.id, text = "" } end
  end,
  open = function(c, it, session)
    c.issue = nil
    if not it.run then c.note = "No agent has this ticket yet." return end
    open.agent(session, it.id, it.title)
  end,
  pull = function(c, it, session)
    c.issue = nil
    if not it.pr then c.note = "It has no pull request yet." return end
    open.pull(session, it.id)
  end,
  -- Goes on to the cards of a lane that are not in view.
  scroll = function(c, _, _, column)
    for _, lane in ipairs(c.lanes) do
      if lane.column == column then
        local to = lane.cards[lane.first + lane.shows + 1] or lane.cards[1]
        c.selected = to.id
      end
    end
  end,
}

local function act(block, action, id)
  local c = block.cache
  c.note = nil
  local it = find(c, id) or find(c, c.selected)
  if not it then return end
  if find(c, id) then c.selected = id end
  actions[action](c, it, block.options.session, id)
  arrange(block)
end

local function type_key(block, key)
  local c = block.cache
  local typing = c.typing
  if key == "esc" or key == "escape" then
    c.typing = nil
  elseif key == "enter" then
    c.typing = nil
    send(c, typing.id, typing.text)
  elseif key == "backspace" then
    typing.text = typing.text:gsub("[^\128-\191][\128-\191]*$", "")
  elseif key == "space" then
    typing.text = typing.text .. " "
  elseif rex.text.width(key) == 1 then
    typing.text = typing.text .. key
  end
  block:redraw()
end

local KEYS = {
  enter = "open", p = "pull", i = "issue", a = "message", m = "lead", esc = "close", escape = "close",
}
local ARROWS = { left = { -1, 0 }, right = { 1, 0 }, up = { 0, -1 }, down = { 0, 1 } }

local function press_key(block, key)
  local c = block.cache
  if c.typing then return type_key(block, key) end
  if KEYS[key] then return act(block, KEYS[key]) end
  if key == "n" then return act(block, "filter", "blocked") end
  if key == "tab" then
    for i, filter in ipairs(FILTERS) do
      if filter[1] == c.filter then return act(block, "filter", FILTERS[i % #FILTERS + 1][1]) end
    end
  end
  if ARROWS[key] then
    local dx, dy = unpack(ARROWS[key])
    c.selected = lanes.next(c.at, c.lanes, c.selected, dx, dy)
    if c.issue then c.issue = c.selected end
    arrange(block)
  end
end

local function click(block, x, y)
  local c = block.cache
  c.typing = nil
  for i = #c.hits, 1, -1 do -- what was drawn last is on top
    local hit = c.hits[i]
    if x >= hit.x and x < hit.x + hit.w and y >= hit.y and y < hit.y + hit.h then
      return act(block, hit.action, hit.id)
    end
  end
end

-- ---- Drawing

-- How many agents are at work, and which.
local function draw_running(c, frame)
  local running, total = {}, count(c, "working")
  for _, it in ipairs(c.board.cards) do
    if it.column == "working" then running[it.agent] = (running[it.agent] or 0) + 1 end
  end
  local ink = style.ink(total > 0 and style.INK or style.DIM, nil, true)
  local spans = { ink(total .. (total == 1 and " agent running" or " agents running")) }
  for _, id in ipairs({ "claude", "codex", "pi" }) do
    if running[id] then
      local agent = style.AGENT[id]
      spans[#spans + 1] = style.ink(agent.color, nil, true)("   " .. agent.mark .. " ")
      spans[#spans + 1] = style.ink(style.DIM)(agent.name .. " " .. running[id])
    end
  end
  frame:print(3, 2, style.ink(style.DIM)(c.board.repo or ""))
  frame:print(3, 3, unpack(spans))
end

-- What the agents did in the last seconds, two rows tall, and what it took.
local function draw_activity(c, frame)
  local x, now = frame.width - GRAPH - 1, math.floor(rex.time.now())
  for i = 1, GRAPH do
    local height = 0
    for near = -2, 2 do
      local steps = c.pulse[now - GRAPH + i + near] or 0
      height = height + steps * (3 - math.abs(near)) / 3
    end
    height = math.min(16, math.ceil(height * 1.6))
    local ink = style.ink(height > 0 and style.mix("#1e3a5f", "#22d3ee", i / GRAPH) or "#1b222c")
    if height > 8 then frame:print(x + i - 1, 2, ink(BARS[height - 8])) end
    frame:print(x + i - 1, 3, ink(BARS[math.max(1, math.min(8, height))]))
  end

  local usd, last, open_cards = 0, 0, false
  for _, it in ipairs(c.board.cards) do
    usd = usd + (it.usd or 0)
    last = math.max(last, it.moved_at or 0)
    open_cards = open_cards or (it.column ~= "done" and it.column ~= "cancelled")
  end
  local started = c.board.started_at
  local ended = open_cards and rex.time.now() or last / 1000
  local spent = started and style.clock(ended - started / 1000) .. "   " .. style.money(usd) or ""
  frame:print(x - 4 - #spent, 3, style.ink(style.DIM)(spent))
end

local function draw_filters(c, frame, hit)
  local x = 3
  for _, filter in ipairs(FILTERS) do
    local id, name = unpack(filter)
    local n = id == "all" and #c.board.cards or count(c, id)
    local on, calls = c.filter == id, id == "blocked" and n > 0
    local color, ground = style.DIM, style.PANEL
    if on then
      color, ground = "#0b0d10", calls and style.COLUMN.blocked or "#dfe4ea"
    elseif calls then
      color, ground = "#fde68a", style.mix(style.GROUND, style.COLUMN.blocked, 0.3)
    end
    local text = " " .. name .. " " .. n .. " "
    frame:print(x, 5, style.ink(color, ground, on or calls)(text))
    hit(x, 5, #text, 1, "filter", id)
    x = x + #text + 1
  end
end

-- The whole board in one bar.
local function draw_progress(c, frame)
  local width, total = frame.width - 4, #c.board.cards
  local spans, seen, drawn = {}, 0, 0
  for _, column in ipairs({ "done", "review", "blocked", "working", "cancelled", "backlog" }) do
    seen = seen + count(c, column)
    local to = total > 0 and math.floor(width * seen / total + 0.5) or 0
    local color = column == "backlog" and style.LINE or style.COLUMN[column]
    if to > drawn then spans[#spans + 1] = style.ink(color)(("▄"):rep(to - drawn)) end
    drawn = to
  end
  if #spans > 0 then frame:print(3, 6, unpack(spans)) end
end

local function draw_lane_names(c, frame, hit)
  for _, lane in ipairs(c.lanes) do
    local n, name = #lane.cards, panel.NAMES[lane.column]
    local color = n > 0 and style.COLUMN[lane.column] or style.FAINT
    frame:print(lane.x, 8, style.ink(color, nil, n > 0)(style.fit(name, lane.width)))
    if n > 0 then
      local text = tostring(n)
      local below = n - lane.first - lane.shows
      if below > 0 then text = text .. "  ↓ " .. below .. " more" end
      if below <= 0 and lane.first > 0 then text = text .. "  ↑ " .. lane.first .. " more" end
      if n > lane.shows then hit(lane.x, 8, lane.width, 1, "scroll", lane.column) end
      frame:print(lane.x + #name + 1, 8, style.ink(style.DIM)(text))
    end
  end
end

local function draw_cards(c, frame, hit)
  local moving = {}
  local function draw(it, at)
    card.draw(frame, it, at, it.id == c.selected, function(x, y, w, h, action)
      hit(x, y, w, h, action, it.id)
    end)
  end
  for _, it in ipairs(c.board.cards) do
    local to = c.at[it.id]
    if to and c.moves[it.id] then
      moving[#moving + 1] = it
    elseif to then
      draw(it, to)
    end
  end
  for _, it in ipairs(moving) do draw(it, between(c.moves[it.id], c.at[it.id])) end -- over the rest
end

local function draw_foot(c, frame, hit)
  local lead, color = c.board.lead or {}, style.AGENT.claude.color
  local words = (lead.words or ""):match("[^\n]+") or "Tell me what you want done."
  local left = {
    { " " .. (lead.busy and style.spinner() or "✻") .. " Main agent  ", color, true },
    { c.problem or c.note or words, style.INK },
  }
  local y = frame.height - 2
  local keys = { { "  alt+m ", style.INK, true }, { "talk ", style.DIM } }
  style.row(frame, 3, y, frame.width - 4, style.PANEL, left, keys)
  hit(3, y, frame.width - 4, 1, "lead")
  frame:print(3, frame.height, style.ink(style.FAINT)(style.fit(HELP, frame.width - 4)))
end

local function draw(block, frame)
  local c = block.cache
  if c.width ~= frame.width or c.height ~= frame.height then
    c.width, c.height, c.at = frame.width, frame.height, {}
    arrange(block)
  end
  c.hits = {}
  local function hit(x, y, w, h, action, id)
    c.hits[#c.hits + 1] = { x = x, y = y, w = w, h = h, action = action, id = id }
  end

  local issue = c.issue and find(c, c.issue)
  style.faded = issue ~= nil
  frame:fill(style.ink(style.INK))
  draw_running(c, frame)
  if frame.width > 120 then draw_activity(c, frame) end
  draw_filters(c, frame, hit)
  draw_progress(c, frame)
  draw_lane_names(c, frame, hit)
  draw_cards(c, frame, hit)
  draw_foot(c, frame, hit)
  style.faded = false
  if issue then
    panel.issue(frame, issue, function(x, y, w, h, action) hit(x, y, w, h, action, issue.id) end)
  end
  if c.typing then panel.prompt(frame, find(c, c.typing.id), c.typing.text) end
end

rex.block_type{
  name = "dev.agentrun.backlog",
  title = "Backlog",
  options = { session = "string" },
  create = function(block)
    local c = block.cache
    c.board = client.ask("/board") or { cards = {} }
    c.selected = c.board.cards[1] and c.board.cards[1].id
    c.filter = "all"
    c.at, c.lanes, c.first, c.moves, c.hits = {}, {}, {}, {}, {}
    c.steps, c.pulse = {}, {}
    block:every(0.4, sync)
    block:every(0.12, function()
      local lead = c.board.lead
      if count(c, "working") > 0 or lead and lead.busy then block:redraw() end
    end)
  end,
  key = function(block, event) press_key(block, event.key) end,
  on = {
    mouse = function(block, event)
      if event.kind == "press" and event.button == "left" then click(block, event.x, event.y) end
    end,
    paste = function(block, event)
      local typing = block.cache.typing
      if not typing or not event.text then return end
      typing.text = typing.text .. event.text:gsub("%s+", " ")
      block:redraw()
    end,
  },
  draw = draw,
}
