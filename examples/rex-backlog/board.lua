-- The backlog as a board: columns of cards that slide from one to the next as their agents work.
local cards = require("cards")
local COLUMNS = { "backlog", "working", "blocked", "review", "done", "cancelled" }
local NAMES = { "BACKLOG", "IN PROGRESS", "BLOCKED", "IN REVIEW", "DONE", "CANCELLED" }
local FRAME, SLIDE = 0.04, 0.45 -- seconds
local style = rex.tui.style
local bold, dim = style{ bold = true }, style{ fg = "#6b7280" }

local function arrange(c)
  c.cols = {}
  for i = 1, #COLUMNS do c.cols[i] = {} end
  for _, card in ipairs(c.board.cards) do
    for i, name in ipairs(COLUMNS) do
      if card.column == name then card.col = i; table.insert(c.cols[i], card); card.row = #c.cols[i] end
    end
  end
end

-- Where each card belongs in a view this wide and tall.
local function places(c, width, height)
  local w, at = math.floor((width - 4) / #COLUMNS), {}
  c.tight = {}
  for i, list in ipairs(c.cols) do
    local tall = 0
    for _, card in ipairs(list) do tall = tall + cards.height(card, w - 1, false) end
    c.tight[i] = 7 + tall > height
    local y = 7
    for _, card in ipairs(list) do
      at[card.id] = { x = 3 + (i - 1) * w, y = y }
      y = y + cards.height(card, w - 1, c.tight[i])
    end
  end
  return at, w
end

local function slide(b)
  local c = b.cache
  if c.sliding then return end
  c.sliding = true
  local function step()
    b:redraw()
    local going = false
    for _, m in pairs(c.moves) do if rex.time.now() - m.since < SLIDE then going = true end end
    if going then b:after(FRAME, step) else c.moves, c.sliding = {}, false; b:redraw() end
  end
  step()
end

local function sync(b)
  local c = b.cache
  if c.busy then return end
  c.busy = true
  local board = cards.http(c.plan, "/board")
  c.offline = not board
  if board then
    c.board = board
    arrange(c)
    local moved = false
    for _, card in ipairs(board.cards) do
      local from = c.at and c.at[card.id]
      if from and c.was[card.id] ~= card.column then c.moves[card.id] = { x = from.x, y = from.y, since = rex.time.now() }; moved = true end
      c.was[card.id] = card.column
    end
    if moved then slide(b) end
  end
  c.busy = false
  b:redraw()
end

local function selected(c) for _, card in ipairs(c.board.cards) do if card.id == c.sel then return card end end end

local function move(c, dx, dy)
  local card, to = selected(c), nil
  if dy ~= 0 then to = c.cols[card.col][card.row + dy]
  else
    local x = card.col + dx
    while c.cols[x] and #c.cols[x] == 0 do x = x + dx end
    to = c.cols[x] and c.cols[x][math.min(card.row, #c.cols[x])]
  end
  if to then c.sel = to.id end
end

local function clock(c)
  if not c.board.since then return "" end
  local s = math.max(0, math.floor(rex.time.now() - c.board.since / 1000))
  return ("%d:%02d"):format(math.floor(s / 60), s % 60)
end

rex.block_type{
  name = "dev.agentrun.backlog",
  title = "Backlog",
  options = { session = "string" },
  create = function(b)
    local c = b.cache
    c.plan, c.was, c.moves = cards.plan(), {}, {}
    b.state.layers = b.state.layers or {}
    c.board = cards.http(c.plan, "/board") or { cards = {} }
    arrange(c)
    for _, card in ipairs(c.board.cards) do c.was[card.id] = card.column end
    c.sel = c.board.cards[1] and c.board.cards[1].id
    b:every(0.7, sync)
  end,
  key = function(b, e)
    local c, k = b.cache, e.key
    local card = selected(c)
    c.note = nil
    if not card then return end
    if k == "left" then move(c, -1, 0) elseif k == "right" then move(c, 1, 0)
    elseif k == "up" then move(c, 0, -1) elseif k == "down" then move(c, 0, 1)
    elseif k == "enter" then c.note = cards.open(b.options.session, card, b.state.layers, c.plan.node)
    elseif k == "a" and card.run then
      local text = b:input{ title = (card.question or "Tell " .. card.agent) .. " " }
      if text and text ~= "" and not cards.http(c.plan, "/message", { ticket = card.id, text = text }) then c.note = "The board did not take that message." end
    end
  end,
  methods = {
    select = { description = "Select a card.", args = { id = "string" }, run = function(b, a) b.cache.sel = a.id; b:redraw(); return {} end },
    board = { description = "What the board shows.", args = {}, run = function(b) return { selected = b.cache.sel, cards = rex.json.array(b.cache.board.cards) } end },
  },
  draw = function(b, f)
    local c = b.cache
    if not c.cols then return end
    local done, all = #c.cols[5], #c.board.cards
    local green = style{ fg = cards.COLOR.done, bold = true }
    f:print(3, 2, bold("BACKLOG"))
    f:print_right(2, dim(clock(c) .. "   "), (done == all and green or bold)(done .. "/" .. all .. " done"), "  ")
    local filled = all > 0 and math.floor((f.width - 4) * done / all) or 0
    f:print(3, 3, green(("━"):rep(filled)), dim(("─"):rep(f.width - 4 - filled)))
    local at, w = places(c, f.width, f.height)
    for i, list in ipairs(c.cols) do
      f:print(3 + (i - 1) * w, 5, style{ fg = cards.COLOR[COLUMNS[i]], bold = true }(NAMES[i]), dim("  " .. #list))
    end
    local flying = {}
    for i, list in ipairs(c.cols) do
      for j, card in ipairs(list) do
        if c.moves[card.id] then flying[#flying + 1] = card
        elseif at[card.id].y + 2 < f.height then cards.draw(f, card, at[card.id].x, at[card.id].y, w - 1, card.id == c.sel, c.tight[i] and j < #list) end
      end
    end
    for _, card in ipairs(flying) do -- on top of the rest
      local m, to = c.moves[card.id], at[card.id]
      local t = math.min(1, (rex.time.now() - m.since) / SLIDE)
      t = 1 - (1 - t) ^ 3
      cards.draw(f, card, math.floor(m.x + (to.x - m.x) * t + 0.5), math.floor(m.y + (to.y - m.y) * t + 0.5), w - 1, card.id == c.sel, false)
    end
    c.at = at
    f:print(3, f.height, dim(c.offline and "The board is not answering. Trying again." or c.note or "←↑↓→ move    enter open the agent    a message it    alt+m main agent    alt+b back to the board"))
  end,
}
