-- Clear the backlog: a full-screen ticket board, drawn by Rex, over an AgentRun server.
-- One ticket is one run. A card is done when its agent's fix has landed in the shop and passes its check.
local HERE, CLI = os.getenv("BACKLOG_DIR"), os.getenv("BACKLOG_CLI")
local WORK = os.getenv("BACKLOG_WORK")
local AT_ONCE, TRIES = 4, 3
local TODO, DOING, BLOCKED, DONE = 1, 2, 3, 4
local NAMES = { "TODO", "IN PROGRESS", "BLOCKED", "DONE" }

local style = rex.tui.style
local COLOR = { "#6b7280", "#60a5fa", "#fbbf24", "#34d399" }
local AGENT = { claude = "#e08a6b", codex = "#a78bfa" }
local bold, dim = style{ bold = true }, style{ fg = "#6b7280" }

local function read(path)
  local file = assert(io.open(path, "r"), "run node backlog.mjs setup first")
  local text = file:read("*a")
  file:close()
  return rex.json.decode(text)
end

-- What the server answers, or nil. The token is in a file curl reads, never in its arguments.
local function http(c, method, path, body)
  local argv = { "curl", "-sf", "-m", "5", "-X", method, "-H", "@" .. WORK .. "/header", "-H", "content-type: application/json", c.base .. path }
  if body then argv[#argv + 1] = "-d"; argv[#argv + 1] = rex.json.encode(body) end
  local r = rex.exec(argv)
  if r.code ~= 0 or not r.stdout or r.stdout == "" then return nil end
  return rex.json.decode(r.stdout)
end

local function say(c, run, text) return http(c, "POST", "/runs/" .. run.run_id .. "/messages", { content = text }) end

-- A run an open terminal holds reads working and idle once its turn is over.
local function over(run) return run.status == "completed" or (run.status == "working" and run.state == "idle") end

local function column(b, t)
  local run, card = b.cache.runs[t.id], b.state.cards[t.id]
  if card and card.landed then return DONE end
  if card and card.stuck then return BLOCKED end
  if not run then return card and DOING or TODO end
  if run.status == "input_required" or run.status == "failed" or run.status == "cancelled" then return BLOCKED end
  return DOING
end

local function arrange(b)
  local c = b.cache
  c.cols = { {}, {}, {}, {} }
  for _, t in ipairs(c.tickets) do
    t.col = column(b, t)
    table.insert(c.cols[t.col], t)
    t.row = #c.cols[t.col]
  end
end

-- What the card says: the question, the check, or the agent's own latest step.
local function words(b, t)
  local run, card = b.cache.runs[t.id], b.state.cards[t.id] or {}
  if t.col == TODO then return "" end
  if t.col == DONE then return "✓ " .. (card.line or "") end
  if card.stuck then return "✗ " .. card.stuck end
  if run and run.pending and run.pending.question then return "? " .. run.pending.question end
  if t.col == BLOCKED then return "✗ " .. run.status end
  return card.line or "starting"
end

local function latest(c, run)
  local tl, line = http(c, "GET", "/runs/" .. run.run_id .. "/timeline"), nil
  for _, row in ipairs(tl and tl.rows or {}) do
    if row.kind == "text_block" and type(row.text) == "string" then line = row.text:match("[^\n]+") or line
    elseif row.kind == "tool_use" and row.tool_name == "bash" and type(row.summary) == "string" then line = row.summary:gsub("`", ""):gsub("^Ran ", "$ "):gsub("inputs/shop/", ""):match("[^\n]+") end
  end
  return line
end

local function finish(b, t, run)
  local card, c = b.state.cards[t.id], b.cache
  card.line = "running the check"; b:redraw()
  local r = rex.exec({ c.node, HERE .. "/backlog.mjs", "land", t.file, run.run_id }, { env = { BACKLOG_WORK = WORK } })
  local result = r.code == 0 and rex.json.decode(r.stdout) or { ok = false, line = "could not read the fix" }
  card.line = result.line
  if result.ok then card.landed, card.finished = true, rex.time.now(); return end
  card.tries = (card.tries or 1) + 1
  if card.tries > TRIES then card.stuck = result.line; return end
  card.again = rex.time.now() + 4 -- until the run has taken the message, its old end is not a new one
  card.line = "✗ sent back: " .. result.line
  say(c, run, "The check still fails: " .. result.line .. ". Fix it.")
end

local function sync(b)
  local c = b.cache
  if c.busy then return end -- one at a time: two would start the same ticket twice
  c.busy = true
  local r = http(c, "GET", "/runs?limit=50")
  c.offline = not r
  if r and b.state.since then
    for _, run in ipairs(r.data or r.runs or {}) do
      local id = run.labels and run.labels.ticket
      local card = id and b.state.cards[id]
      if card and card.run == run.run_id then c.runs[id] = run end
    end
    arrange(b)
    for _, t in ipairs(c.cols[DOING]) do
      local run, card = c.runs[t.id], b.state.cards[t.id]
      if run and over(run) and rex.time.now() > (card.again or 0) then finish(b, t, run)
      elseif run then card.line = latest(c, run) or card.line end
    end
    arrange(b)
    local free = AT_ONCE - #c.cols[DOING]
    for _, t in ipairs(c.cols[TODO]) do
      if free > 0 then
        free = free - 1
        local card = {}; b.state.cards[t.id] = card -- recorded before the request, so it is sent once
        local run = http(c, "POST", "/agents/backlog-" .. t.agent .. "/runs", t.body)
        if run then card.run = run.run_id else card.stuck = "the run did not start" end
      end
    end
    arrange(b)
    local cost = 0
    for _, run in pairs(c.runs) do cost = cost + (run.cost and tonumber(run.cost.usd) or 0) end
    b.state.cost = cost
    if #c.cols[DONE] == #c.tickets and not b.state.ended then b.state.ended = rex.time.now() end
  end
  c.busy = false
  b:redraw()
end

local function selected(c) for _, t in ipairs(c.tickets) do if t.id == c.sel then return t end end end

local function move(c, dx, dy)
  local t = selected(c)
  if dy ~= 0 then t = c.cols[t.col][t.row + dy]
  else
    local x = t.col + dx
    while c.cols[x] and #c.cols[x] == 0 do x = x + dx end
    t = c.cols[x] and c.cols[x][math.min(t.row, #c.cols[x])]
  end
  if t then c.sel = t.id end
end

-- The agent's own terminal, over the whole board. One a run: opened again, it is the same one.
local function open(b)
  local c = b.cache
  local t = selected(c); local run = c.runs[t.id]
  if not run then c.note = "No agent has this ticket yet."; return end
  local session = b.options.session
  local card = b.state.cards[t.id]
  for _, w in ipairs(rex.session.view{ session_id = session }.windows) do
    for _, l in ipairs(w.layers) do
      if l.layer_id == card.layer then
        return rex.session.set_layer_state{ session_id = session, layer_id = l.layer_id, state = "normal", focus = true }
      end
    end
  end
  local command = over(run) and { "sh", "-c", '"$0" "$1" show "$2" | less -R', c.node, HERE .. "/backlog.mjs", run.run_id }
    or { CLI, t.agent, "--run", run.run_id }
  card.layer = rex.session.new_layer{ session_id = session, bounds = { 0, 0, 1, 1 }, focus = true,
    layout = rex.layout.block{ flavor = "com.superlogical.terminal.shell", label = "#" .. t.id .. " " .. t.title,
      options = { command = command, shell = "none", env = { BACKLOG_WORK = WORK } } } }.layer_id
end

local function answer(b)
  local c = b.cache
  local run = c.runs[c.sel]
  if not (run and run.status == "input_required") then c.note = "This card asks nothing."; return end
  local text = b:input{ title = run.pending.question .. " " }
  if text and text ~= "" then
    run.status, run.pending = "working", nil
    b.state.cards[c.sel].line = "you: " .. text
    b.state.cards[c.sel].again = rex.time.now() + 4
    arrange(b); b:redraw()
    say(c, run, text)
  end
end

local function clock(b)
  if not b.state.since then return "" end
  local s = math.floor((b.state.ended or rex.time.now()) - b.state.since)
  return ("%d:%02d"):format(math.floor(s / 60), s % 60)
end

local function card(b, f, t, x, y, w)
  local c = b.cache
  local on, color = t.id == c.sel, style{ fg = COLOR[t.col] }
  local edge = on and style{ fg = "#ffffff", bold = true } or color
  local h = on and "━" or "─"
  local v = edge(on and "┃" or "│")
  local function fit(s) return rex.text.pad(rex.text.truncate(s, w - 4), w - 4) end
  f:print(x, y, edge((on and "┏" or "┌") .. h:rep(w - 2) .. (on and "┓" or "┐")))
  if b.state.cards[t.id] then f:print(x + 2, y, " ", style{ fg = AGENT[t.agent], bold = true }("● " .. t.agent), " ") end
  f:print(x, y + 1, v, " ", (t.col == DONE and dim or bold)(fit("#" .. t.id .. " " .. t.title)), " ", v)
  local lines = t.col == BLOCKED and rex.text.wrap(words(b, t), w - 4) or { words(b, t) } -- a question is shown whole
  for i, line in ipairs(lines) do f:print(x, y + 1 + i, v, " ", color(fit(line)), " ", v) end
  f:print(x, y + 2 + #lines, edge((on and "┗" or "└") .. h:rep(w - 2) .. (on and "┛" or "┘")))
  return y + 3 + #lines
end

rex.block_type{
  name = "dev.agentrun.backlog",
  title = "Clear the backlog",
  options = { session = "string" },
  create = function(b)
    local c, plan = b.cache, read(WORK .. "/board.json")
    c.base, c.node, c.tickets, c.runs = plan.base, plan.node, plan.tickets, {}
    b.state.cards = b.state.cards or {}
    c.sel = c.tickets[1].id
    arrange(b)
    b:every(1, sync)
  end,
  key = function(b, e)
    local c, k = b.cache, e.key
    c.note = nil
    if k == "left" then move(c, -1, 0) elseif k == "right" then move(c, 1, 0)
    elseif k == "up" then move(c, 0, -1) elseif k == "down" then move(c, 0, 1)
    elseif k == "enter" then open(b)
    elseif k == "a" then answer(b)
    elseif k == "g" and not b.state.since then b.state.since = rex.time.now(); b:after(0.01, sync) end
  end,
  methods = {
    board = { description = "Which tickets are in each column, and what each card says.", args = {}, run = function(b)
      local out = { selected = b.cache.sel, clock = clock(b), cost_usd = b.state.cost }
      for i, name in ipairs(NAMES) do
        local list = {}
        for _, t in ipairs(b.cache.cols[i]) do list[#list + 1] = { id = t.id, says = words(b, t), run = (b.state.cards[t.id] or {}).run } end
        out[name] = rex.json.array(list)
      end
      return out
    end },
  },
  draw = function(b, f)
    local c = b.cache
    if not c.cols then return end
    local done, all = #c.cols[DONE], #c.tickets
    local clear = done == all
    local green = style{ fg = COLOR[DONE], bold = true }
    f:print(3, 2, clear and green("✓ BACKLOG CLEAR") or bold("CLEAR THE BACKLOG"))
    f:print_right(2, dim(clock(b) .. "   "), (clear and green or bold)(done .. "/" .. all .. " done"), "  ")
    local w = math.floor((f.width - 4) / 4)
    local filled = math.floor((f.width - 4) * done / all)
    f:print(3, 3, green(("━"):rep(filled)), dim(("─"):rep(f.width - 4 - filled)))
    for i, list in ipairs(c.cols) do
      local x = 3 + (i - 1) * w
      f:print(x, 5, style{ fg = COLOR[i], bold = true }(NAMES[i]), dim("  " .. #list))
      local y = 7
      for _, t in ipairs(list) do
        if y + 3 < f.height then y = card(b, f, t, x, y, w - 2) end
      end
    end
    f:print(3, f.height, dim(c.offline and "AgentRun is not answering. Trying again." or c.note
      or (b.state.since and "←↑↓→ move    enter open the agent    alt+b back here    a answer" or "g clear the backlog")))
  end,
}
