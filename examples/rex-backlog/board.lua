-- The backlog as a board: a lane for each stage, and cards that glide from one to the next as their agents work.
-- A lane with nothing in it folds to its name; the busy ones take the room, so running agents show side by side.
local cards = require("cards")
require("pull")
local LANES = { "backlog", "working", "blocked", "review", "done", "cancelled" }
local NAMES = { backlog = "BACKLOG", working = "IN PROGRESS", blocked = "NEEDS YOU", review = "IN REVIEW", done = "DONE", cancelled = "CANCELLED" }
local FILTERS = { { "all", "All" }, { "working", "Running" }, { "blocked", "Needs you" }, { "review", "In review" } }
local FRAME, GLIDE, TICK = 0.04, 0.5, 0.12 -- seconds
local TOP, FOOT, RAIL, GAP = 10, 4, 11, 2 -- rows above and below the lanes; a folded lane's width; columns between
local GRAPH = 44 -- seconds of activity in the header
local ink, row, mix, C = cards.ink, cards.row, cards.mix, cards.COLOR
local INK, DIM, FAINT, PANEL = cards.INK, cards.DIM, cards.FAINT, cards.PANEL

local function shown(c, card) return c.filter == "all" or card.column == c.filter end

local function arrange(c)
  c.lanes, c.count = {}, {}
  if c.filter ~= "all" then
    local any = false
    for _, card in ipairs(c.board.cards) do any = any or card.column == c.filter end
    if not any then c.filter = "all" end -- the last of them moved on
  end
  for _, name in ipairs(LANES) do c.lanes[name], c.count[name] = {}, 0 end
  for _, card in ipairs(c.board.cards) do
    c.count[card.column] = c.count[card.column] + 1
    if shown(c, card) then table.insert(c.lanes[card.column], card) end
  end
end

-- Where each lane and card belongs in a view this wide and tall.
local function places(c, W, H)
  local room, wide, at, lanes, open = H - TOP - FOOT + 1, W - 4, {}, {}, {}
  for _, name in ipairs(LANES) do
    local n = #c.lanes[name]
    if n > 0 or c.filter == "all" then
      local lane = { name = name, n = n, whole = cards.WHOLE[name], across = 1 }
      lane.least = lane.whole and 36 or 27
      lanes[#lanes + 1] = lane
      wide = wide - (n > 0 and GAP or RAIL + GAP)
      if n > 0 then open[#open + 1] = lane end
    end
  end
  wide = wide + GAP
  local function used() local s = 0; for _, l in ipairs(open) do s = s + l.across * (l.least + GAP) - GAP end; return s end
  local function tall(l) return math.floor(room / math.ceil(l.n / l.across)) - 1 end -- rows a card can have
  local function widen(enough)
    repeat
      local worst
      for _, l in ipairs(open) do
        if l.across < l.n and tall(l) < enough(l) and used() + l.least + GAP <= wide and (not worst or tall(l) < tall(worst)) then worst = l end
      end
      if worst then worst.across = worst.across + 1 end
    until not worst
  end
  widen(function(l) return l.whole and 5 or 2 end) -- first, room for every card
  widen(function(l) return l.whole and 9 or 0 end) -- then, room for what the agents say
  local spare, takers = wide - used(), 0
  for _, l in ipairs(open) do takers = takers + (l.whole and 3 or 1) * l.across end
  local x = 3
  for _, l in ipairs(lanes) do
    l.x, l.w = x, RAIL
    if l.n > 0 then
      local w = math.max(8, math.min(l.whole and 74 or 40, l.least + math.floor(spare * (l.whole and 3 or 1) / math.max(1, takers))))
      l.h = math.max(1, math.min(tall(l), l.name == "blocked" and 8 or l.whole and 11 or l.name == "backlog" and 3 or 2))
      l.w = l.across * (w + GAP) - GAP
      l.most = math.max(1, math.floor((room + 1) / (l.h + 1))) * l.across
      -- A lane longer than the view scrolls by whole rows, and keeps the selected card in it.
      local first = c.first[l.name] or 0
      for i, card in ipairs(c.lanes[l.name]) do
        if card.id == c.sel then
          if i <= first then first = math.floor((i - 1) / l.across) * l.across
          elseif i > first + l.most then first = math.ceil((i - l.most) / l.across) * l.across end
        end
      end
      l.first = math.max(0, math.min(first, math.ceil((l.n - l.most) / l.across) * l.across))
      c.first[l.name] = l.first
      for i, card in ipairs(c.lanes[l.name]) do
        local n = i - l.first
        if n >= 1 and n <= l.most then
          at[card.id] = { x = x + ((n - 1) % l.across) * (w + GAP), y = TOP + math.floor((n - 1) / l.across) * (l.h + 1), w = w, h = l.h }
        end
      end
    end
    x = x + l.w + GAP
  end
  return at, lanes
end

-- A card's rectangle now, on its way to where it belongs.
local function now_at(m, to)
  local t = math.min(1, (rex.time.now() - m.since) / GLIDE)
  t = 1 - (1 - t) ^ 3
  local function between(k) return math.floor(m[k] + (to[k] - m[k]) * t + 0.5) end
  return { x = between("x"), y = between("y"), w = between("w"), h = between("h") }
end

local function glide(b)
  local c = b.cache
  if c.gliding then return end
  c.gliding = true
  local function step()
    local going = false
    for id, m in pairs(c.moves) do if rex.time.now() - m.since < GLIDE then going = true else c.moves[id] = nil end end
    b:redraw()
    if going then b:after(FRAME, step) else c.gliding = false end
  end
  step()
end

-- Lays the board out again, and sets every card that has a new place gliding to it.
local function settle(b)
  local c = b.cache
  arrange(c)
  if not c.size then return b:redraw() end
  local at, lanes = places(c, c.size[1], c.size[2])
  for id, to in pairs(at) do
    local was = c.at and c.at[id]
    if was and (was.x ~= to.x or was.y ~= to.y or was.w ~= to.w or was.h ~= to.h) then
      local from = c.moves[id] and now_at(c.moves[id], was) or was
      c.moves[id] = { x = from.x, y = from.y, w = from.w, h = from.h, since = rex.time.now() }
    end
  end
  c.at, c.laid = at, lanes
  if not at[c.sel] then for _, card in ipairs(c.board.cards) do if at[card.id] then c.sel = card.id; break end end end
  if next(c.moves) then glide(b) else b:redraw() end
end

local function sync(b)
  local c = b.cache
  if c.busy then return end
  c.busy = true
  local board = cards.http(c.plan, "/board")
  c.offline = not board
  if board then
    local second, steps = math.floor(rex.time.now()), 0
    for _, card in ipairs(board.cards) do
      steps = steps + math.max(0, card.steps - (c.steps[card.id] or card.steps))
      c.steps[card.id] = card.steps
    end
    c.pulse[second] = (c.pulse[second] or 0) + steps
    c.pulse[second - GRAPH - 5] = nil
    c.board = board
    settle(b)
  end
  c.busy = false
end

local function find(c, id) for _, card in ipairs(c.board.cards) do if card.id == id then return card end end end

-- Whether a card has an agent at work to take a message.
local function hears(card) return card.run and cards.WHOLE[card.column] end

-- The next card in a direction: up and down its own lane, also past what is in view, or the nearest one beside it.
local function move(c, dx, dy)
  for _, l in ipairs(dy ~= 0 and c.laid or {}) do
    local lane = c.lanes[l.name]
    for i, card in ipairs(lane) do
      if card.id == c.sel then
        local to = lane[i + dy * l.across] or dy > 0 and math.ceil(i / l.across) < math.ceil(#lane / l.across) and lane[#lane]
        if to then c.sel = to.id end
        return
      end
    end
  end
  local from, best, near = c.at[c.sel], nil, nil
  for _, card in ipairs(c.board.cards) do
    local to = c.at[card.id]
    if to and card.id ~= c.sel then
      if not from then c.sel = card.id; return end
      local ahead = dx ~= 0 and (to.x - from.x) * dx or (to.y - from.y) * dy
      local aside = dx ~= 0 and math.abs(to.y - from.y) * 3 or math.abs(to.x - from.x) * 2
      if ahead > 0 and (not near or ahead + aside < near) then best, near = card.id, ahead + aside end
    end
  end
  c.sel = best or c.sel
end

local function act(b, what, id)
  local c = b.cache
  local card = id and find(c, id) or find(c, c.sel)
  c.note = nil
  if what == "filter" then c.filter = id == c.filter and "all" or id; return settle(b) end
  if what == "more" then
    for _, l in ipairs(c.laid) do if l.name == id then c.sel = (c.lanes[id][l.first + l.most + 1] or c.lanes[id][1]).id end end
    return settle(b)
  end
  if what == "lead" then c.issue = nil; return cards.lead(b.options.session, c.plan.node) end
  if what == "close" then c.issue = nil
  elseif card then
    c.sel = card.id
    if what == "issue" then c.issue = c.issue ~= card.id and card.id or nil
    elseif what == "open" then c.issue = nil; c.note = cards.open(b.options.session, card, b.state.layers, c.plan.node)
    elseif what == "pull" then c.issue = nil; c.note = cards.pull(b.options.session, card)
    elseif what == "message" and hears(card) then
      c.typing = { id = card.id, text = "" }
    end
  end
  b:redraw()
end

-- A message being typed, on the line above the keys.
local function type_on(b, k)
  local c = b.cache
  local t = c.typing
  if k == "esc" or k == "escape" then c.typing = nil
  elseif k == "backspace" then t.text = t.text:gsub("[^\128-\191][\128-\191]*$", "")
  elseif k == "enter" then
    c.typing = nil
    if t.text:match("%S") and not cards.http(c.plan, "/message", { ticket = t.id, text = t.text }) then c.note = "The board did not take that message." end
  elseif k == "space" then t.text = t.text .. " "
  elseif rex.text.width(k) == 1 then t.text = t.text .. k end
  b:redraw()
end

local function press(b, x, y)
  b.cache.typing = nil
  local hits = b.cache.hits
  for i = #hits, 1, -1 do
    local h = hits[i]
    if x >= h.x and x < h.x + h.w and y >= h.y and y < h.y + h.h then return act(b, h.what, h.id) end
  end
end

local BARS = { "▁", "▂", "▃", "▄", "▅", "▆", "▇", "█" }
local function header(c, f, hit)
  local W, all, n = f.width, #c.board.cards, c.count
  local running = {}
  for _, card in ipairs(c.board.cards) do if card.column == "working" then running[card.agent] = (running[card.agent] or 0) + 1; running.all = (running.all or 0) + 1 end end
  local usd, since = 0, c.board.since
  local unpriced, open, last = false, false, 0
  for _, card in ipairs(c.board.cards) do
    usd = usd + (card.usd or 0)
    if card.run and not card.usd then unpriced = true end
    if card.column ~= "done" and card.column ~= "cancelled" then open = true end
    last = math.max(last, card.moved_at or 0)
  end
  -- How many agents are at work, and which.
  local line = { ink(running.all and INK or DIM, nil, true)(tostring(running.all or 0)), ink(running.all and INK or DIM, nil, true)(running.all == 1 and " agent running" or " agents running") }
  for _, id in ipairs({ "claude", "codex", "pi" }) do
    if running[id] then line[#line + 1] = ink(cards.AGENT[id].color, nil, true)("   " .. cards.AGENT[id].mark .. " "); line[#line + 1] = ink(DIM)(cards.AGENT[id].name .. " " .. running[id]) end
  end
  f:print(3, 2, ink(DIM)("SHOP / BACKLOG"))
  f:print(3, 3, (table.unpack or unpack)(line))
  -- What they did in the last seconds, two rows tall.
  local x, second = W - GRAPH - 1, math.floor(rex.time.now())
  if W > 120 then
    for i = 1, GRAPH do
      local v, at = 0, second - GRAPH + i
      for near = -2, 2 do v = v + (c.pulse[at + near] or 0) * (3 - math.abs(near)) / 3 end
      v = math.min(16, math.ceil(v * 1.6))
      local tint = mix("#1e3a5f", "#22d3ee", i / GRAPH)
      if v > 8 then f:print(x + i - 1, 2, ink(tint)(BARS[v - 8])) end
      f:print(x + i - 1, 3, v > 0 and ink(tint)(BARS[math.min(8, v)]) or ink("#1b222c")("▁"))
    end
    local seconds = since and (open and rex.time.now() or last / 1000) - since / 1000 -- it stops when all is done
    local side = (seconds and cards.clock(seconds) or "0:00") .. "   " .. (usd > 0 and cards.money(usd) or "$0.00") .. (unpriced and usd > 0 and "+" or "")
    f:print(x - 4 - #side, 3, ink(DIM)(side))
  end
  -- The filters.
  x = 3
  for _, tab in ipairs(FILTERS) do
    local id, count = tab[1], tab[1] == "all" and all or n[tab[1]]
    local on, calls = c.filter == id, id == "blocked" and count > 0
    local bg = on and (calls and C.blocked or "#dfe4ea") or calls and mix(cards.GROUND, C.blocked, 0.3) or PANEL
    local fg = on and "#0b0d10" or calls and "#fde68a" or DIM
    local text = " " .. (calls and count == 1 and "1 needs you" or calls and count .. " need you" or tab[2] .. " " .. count) .. " "
    f:print(x, 5, ink(fg, bg, on or calls)(text))
    hit(x, 5, #text, 1, "filter", id)
    x = x + #text + 1
  end
  -- The whole board in one bar.
  local bar, left, seen = {}, W - 4, 0
  for _, name in ipairs({ "done", "review", "blocked", "working", "cancelled", "backlog" }) do
    seen = seen + n[name]
    local to = all > 0 and math.floor((W - 4) * seen / all + 0.5) or 0
    local w = to - (W - 4 - left)
    if w > 0 then bar[#bar + 1] = ink(name == "backlog" and "#232a34" or name == "cancelled" and "#3a424f" or C[name])(("▄"):rep(w)); left = left - w end
  end
  f:print(3, 6, (table.unpack or unpack)(bar))
  for _, lane in ipairs(c.laid) do
    local k = lane.n > 0 and C[lane.name] or FAINT
    f:print(lane.x, 8, ink(k, nil, lane.n > 0)(cards.fit(NAMES[lane.name], lane.w)))
    if lane.n > 0 then
      local below = lane.n - lane.first - lane.most
      local more = below > 0 and "  " .. below .. " more below" or lane.first > 0 and "  " .. lane.first .. " more above" or ""
      if more ~= "" and #NAMES[lane.name] + 1 + #tostring(lane.n) + #more > lane.w then more = below > 0 and " ↓" .. below or " ↑" .. lane.first end
      if more ~= "" then hit(lane.x, 8, lane.w, 1, "more", lane.name) end
      f:print(lane.x + #NAMES[lane.name] + 1, 8, ink(DIM)(tostring(lane.n) .. more))
    end
  end
end

-- The issue over the board: what is asked, who has it, and the fix once there is one.
local function issue(c, f, hit)
  local card = find(c, c.issue)
  if not card then return end
  local agent, w = cards.AGENT[card.agent], math.min(92, f.width - 8)
  local bg, body = "#1b212a", {}
  local function add(left, right) body[#body + 1] = { left, right } end
  local function text(s, color, bold) for _, l in ipairs(rex.text.wrap(s, w - 6)) do add({ { "   " .. l, color, bold } }) end end
  add({})
  add({ { "   ● ", C[card.column] }, { NAMES[card.column], C[card.column], true }, { "    " .. agent.mark .. " " .. cards.who(card), agent.color, true }, { "  " .. agent.name .. " " .. cards.model(card.model), DIM } }, { { cards.clock(card.seconds) .. "  " .. cards.money(card.usd) .. "   ", DIM } })
  add({})
  text(card.about, INK)
  if card.question then add({}); text(card.question, C.blocked, true) end
  for i, option in ipairs(card.options or {}) do text(("%d. %s"):format(i, option), INK) end
  if card.diff then
    add({}); add({ { "   The fix  ", DIM }, { (card.says or ""), FAINT } })
    local room = f.height - #body - 12
    for line in card.diff:gmatch("[^\n]+") do
      local sign = line:sub(1, 1)
      if room > 0 and not line:match("^diff ") and not line:match("^index ") and not line:match("^%-%-%- ") and not line:match("^%+%+%+ ") and not line:match("^@@") then
        room = room - 1
        add({ { "   " .. line, sign == "+" and C.done or sign == "-" and "#f87171" or FAINT } })
      end
    end
  end
  add({})
  local h = #body + 3
  local x, y = math.floor((f.width - w) / 2) + 1, math.max(2, math.floor((f.height - h) / 2))
  hit(1, 1, f.width, f.height, "close")
  hit(x, y, w, h, "keep", card.id)
  row(f, x, y, w, agent.color, { { "   #" .. card.id .. " " .. card.title, "#0b0d10", true } }, { { "esc ✕  ", "#0b0d10" } })
  hit(x + w - 8, y, 8, 1, "close")
  for i, line in ipairs(body) do row(f, x, y + i, w, bg, line[1], line[2]) end
  y = y + #body + 1
  local bx, buttons = x + 3, {}
  if card.run then buttons[1] = { " Open its terminal ⏎ ", "open", agent.color } end
  if hears(card) then buttons[2] = { card.question and " Answer a " or " Message a ", "message", card.question and C.blocked or "#3a4452" } end
  if card.change then buttons[#buttons + 1] = { " View changes p ", "pull", C.review } end
  row(f, x, y, w, bg, {})
  row(f, x, y + 1, w, bg, {})
  if #buttons == 0 then f:print(bx, y, ink(DIM, bg)("Nobody has it yet. Ask the main agent to start it.")) end
  for _, button in ipairs(buttons) do
    local bw = rex.text.width(button[1])
    f:print(bx, y, ink(button[3] == "#3a4452" and INK or "#0b0d10", button[3], true)(button[1]))
    hit(bx, y, bw, 1, button[2], card.id)
    bx = bx + bw + 2
  end
end

local function foot(c, f, hit)
  local W, H, lead = f.width, f.height, c.board.lead
  local color = cards.AGENT.claude.color
  local says = c.offline and "The board is not answering. Trying again." or c.note or lead and lead.says or "Tell me what you want done."
  row(f, 3, H - 2, W - 4, PANEL, { { " " .. (lead and lead.busy and cards.spin() or "✻") .. " ", color, true }, { "Main agent  ", color, true }, { says, INK } }, { { "  alt+m ", INK, true }, { "talk ", DIM } })
  hit(3, H - 2, W - 4, 1, "lead")
  f:print(3, H, ink(FAINT)(cards.fit("click a card for its terminal, its title for the issue     ←↑↓→ move   ⏎ terminal   p pull request   i issue   a message   n needs you   alt+b board", W - 4)))
end

local function prompt(c, f)
  local card, w = find(c, c.typing.id), f.width - 4
  local agent = cards.AGENT[card.agent]
  local head, tail = " " .. agent.mark .. " " .. cards.who(card) .. " #" .. card.id .. " ❯ ", "⏎ send   esc "
  local text, room = c.typing.text, w - rex.text.width(head) - #tail - 4
  while rex.text.width(text) > room do text = text:gsub("^[^\128-\191][\128-\191]*", "") end -- the end of it stays in view
  local bg = mix(PANEL, agent.color, 0.3)
  row(f, 3, f.height - 2, w, bg, { { head, agent.color, true }, { text, "#ffffff", true }, { "█", agent.color } }, { { tail, DIM } })
end

local KEYS = { enter = "open", p = "pull", i = "issue", a = "message", esc = "close", escape = "close", m = "lead" }

rex.block_type{
  name = "dev.agentrun.backlog",
  title = "Backlog",
  options = { session = "string" },
  create = function(b)
    local c = b.cache
    c.plan, c.moves, c.steps, c.pulse, c.hits, c.first, c.filter = cards.plan(), {}, {}, {}, {}, {}, "all"
    b.state.layers = b.state.layers or {}
    c.board = cards.http(c.plan, "/board") or { cards = {} }
    c.sel = c.board.cards[1] and c.board.cards[1].id
    arrange(c)
    b:every(0.4, sync)
    b:every(TICK, function() if c.count.working > 0 or c.board.lead and c.board.lead.busy or next(c.pulse) then b:redraw() end end)
  end,
  key = function(b, e)
    local c, k = b.cache, e.key
    c.note = nil
    if c.typing then return type_on(b, k) end
    if KEYS[k] then return act(b, KEYS[k]) end
    if k == "n" then return act(b, "filter", "blocked") end
    if k == "tab" then
      for i, tab in ipairs(FILTERS) do if tab[1] == c.filter then return act(b, "filter", FILTERS[i % #FILTERS + 1][1]) end end
    end
    if k == "left" then move(c, -1, 0) elseif k == "right" then move(c, 1, 0) elseif k == "up" then move(c, 0, -1) elseif k == "down" then move(c, 0, 1) end
    if c.issue then c.issue = c.sel end
    settle(b)
  end,
  on = {
    mouse = function(b, e) if e.kind == "press" and e.button == "left" then press(b, e.x, e.y) end end,
    paste = function(b, e) if b.cache.typing and e.text then b.cache.typing.text = b.cache.typing.text .. e.text:gsub("%s+", " "); b:redraw() end end,
  },
  methods = {
    select = { description = "Select a card.", args = { id = "string" }, run = function(b, a) b.cache.sel = a.id; settle(b); return {} end },
    press = { description = "Click a cell.", args = { x = "integer", y = "integer" }, run = function(b, a) press(b, a.x, a.y); return {} end },
    board = { description = "What the board shows, and where.", args = {}, run = function(b) return { selected = b.cache.sel, filter = b.cache.filter, issue = b.cache.issue, at = b.cache.at, cards = rex.json.array(b.cache.board.cards) } end },
  },
  draw = function(b, f)
    local c = b.cache
    if not c.lanes then return end
    if not c.size or c.size[1] ~= f.width or c.size[2] ~= f.height then
      c.size = { f.width, f.height }
      c.at, c.laid = places(c, f.width, f.height)
      c.moves = {}
    end
    c.hits = {}
    local function hit(x, y, w, h, what, id) c.hits[#c.hits + 1] = { x = x, y = y, w = w, h = h, what = what, id = id } end
    cards.shade = c.issue ~= nil
    f:fill(ink(INK))
    header(c, f, hit)
    local moving = {}
    local function draw(card, r) cards.draw(f, card, r.x, r.y, r.w, r.h, card.id == c.sel, function(x, y, w, h, what) hit(x, y, w, h, what, card.id) end) end
    for _, card in ipairs(c.board.cards) do
      local to = c.at[card.id]
      if to and c.moves[card.id] then moving[#moving + 1] = card elseif to then draw(card, to) end
    end
    for _, card in ipairs(moving) do draw(card, now_at(c.moves[card.id], c.at[card.id])) end -- over the rest
    foot(c, f, hit)
    cards.shade = false
    if c.issue then issue(c, f, hit) end
    if c.typing then prompt(c, f) end
  end,
}
