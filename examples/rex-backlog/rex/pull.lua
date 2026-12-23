-- A pull request in a Rex block: its description, checks, files, commits, comments and the whole diff.
-- The board reads it from GitHub, so what is here is what is there.
local client = require("client")
local diff = require("diff")
local open = require("open")
local style = require("style")

local TOP = 8 -- the first row under the header
local SIDE = 34 -- columns of the file list
local MOST_LINES = 10 -- of one comment
local BAR = "#1c2532"
local AUTHORS = { ["Main agent"] = style.AGENT.claude.color, You = style.COLUMN.review }

local STATES = {
  open = { "● Open", style.GREEN },
  merged = { "✓ Merged", style.PURPLE },
  closed = { "✕ Closed", style.RED },
  none = { "No pull request yet", style.DIM },
}
local CHECKS = { pass = { "✓", style.GREEN }, fail = { "✕", style.RED } }
local HELP = "j k scroll   n p next, last file   m merge   t terminal   o GitHub   alt+b back"

local function ago(at)
  local seconds = rex.time.now() - at / 1000
  if seconds < 60 then return "now" end
  if seconds < 3600 then return math.floor(seconds / 60) .. "m ago" end
  return math.floor(seconds / 3600) .. "h ago"
end

local function lines_of(text)
  return (text:gsub("\r", ""):gsub("%s+$", "") .. "\n"):gmatch("([^\n]*)\n")
end

-- Adds a line of prose to `row`, with its `code` and **strong** words set apart.
local function add_prose(row, line, color)
  local at = 1
  while at <= #line do
    local from, to, code = line:find("`([^`]+)`", at)
    local strong_from, strong_to, strong = line:find("%*%*(.-)%*%*", at)
    local is_strong = strong_from and (not from or strong_from < from)
    if is_strong then from, to = strong_from, strong_to end
    if not from then break end
    if from > at then row[#row + 1] = { line:sub(at, from - 1), color } end
    row[#row + 1] = is_strong and { strong, color, true } or { code, style.BLUE }
    at = to + 1
  end
  if at <= #line then row[#row + 1] = { line:sub(at), color } end
  return row
end

local function body_rows(body, width)
  local rows = {}
  for line in lines_of(body) do
    local heading = line:match("^#+%s+(.*)")
    local text = heading or line:gsub("^[-*] ", "• ")
    for _, part in ipairs(line == "" and { "" } or rex.text.wrap(text, width - 4)) do
      local left = { { "  " } }
      if heading then left[2] = { part, style.INK, true } else add_prose(left, part, style.INK) end
      rows[#rows + 1] = { left = left }
    end
  end
  return rows
end

-- The board signs what it writes for the main agent or for you: "**Main agent** approved this: ...".
local function author(comment)
  local by, said = comment.text:match("^%*%*(.-)%*%* (.*)")
  if by then return by, said end
  return comment.by, comment.text
end

local function comment_rows(comment, width)
  local by, said = author(comment)
  local color = AUTHORS[by] or style.PURPLE
  local bar = { "  ┃ ", color }
  local rows = { { left = { bar, { by, color, true }, { "  " .. ago(comment.at), style.FAINT } } } }
  local lines = {}
  for line in lines_of(said) do
    for _, part in ipairs(rex.text.wrap((line:gsub("^#+%s+", "")), width - 8)) do lines[#lines + 1] = part end
  end
  for i = 1, math.min(#lines, MOST_LINES) do
    rows[#rows + 1] = { left = add_prose({ bar }, lines[i], style.INK) }
  end
  if #lines > MOST_LINES then
    local more = ("… %d more lines on GitHub"):format(#lines - MOST_LINES)
    rows[#rows + 1] = { left = { bar, { more, style.FAINT } } }
  end
  for _, row in ipairs(rows) do row.ground = style.PANEL end
  return rows
end

-- Everything under the header, and the row each file starts at.
local function lay_out(pull, width)
  local rows, starts = {}, {}
  local function add(more, file)
    for _, row in ipairs(more) do
      row.file = file
      rows[#rows + 1] = row
    end
    rows[#rows + 1] = { left = {} }
  end
  if pull.body and pull.body ~= "" then add(body_rows(pull.body, width)) end
  for _, file in ipairs(pull.files) do
    starts[file.path] = #rows
    local patch = diff.rows(file.patch)
    table.insert(patch, 1, { title = file })
    add(patch, file)
  end
  for _, comment in ipairs(pull.comments) do add(comment_rows(comment, width)) end
  return rows, starts
end

-- ---- What a click or a key does

local function sync(block)
  local c = block.cache
  if c.busy then return end
  c.busy = true
  local pull = client.ask("/pull/" .. block.options.ticket)
  if pull then
    local shown = rex.json.encode({ pull.body, pull.comments, pull.files })
    if shown ~= c.shown then c.shown, c.rows = shown, nil end
    c.pull = pull
  end
  c.busy = false
  block:redraw()
end

local function scroll_to(block, row)
  local c = block.cache
  c.top = math.max(0, math.min(c.last or 0, row))
  block:redraw()
end

-- Goes to the next file, or to the one before.
local function step_file(block, forward)
  local c = block.cache
  local best
  for _, start in pairs(c.starts) do
    if forward and start > c.top then best = math.min(best or start, start) end
    if not forward and start < c.top then best = math.max(best or start, start) end
  end
  if best then scroll_to(block, best) end
end

local function merge(block)
  local c = block.cache
  if c.pull.column ~= "review" or c.merging then return end
  c.merging, c.note = true, nil
  block:redraw()
  block:after(0.05, function()
    local _, problem = client.ask("/approve", { ticket = c.pull.ticket })
    c.merging, c.note = false, problem
    sync(block)
  end)
end

local actions = {
  merge = merge,
  file = function(block, path) scroll_to(block, block.cache.starts[path] or 0) end,
  terminal = function(block)
    open.agent(block.options.session, block.cache.pull.ticket, block.cache.pull.issue)
  end,
  github = function(block)
    if block.cache.pull.url then rex.exec{ "rex", "open", block.cache.pull.url } end
  end,
}
local KEYS = { m = "merge", t = "terminal", o = "github" }
local MOVES = { j = 3, down = 3, k = -3, up = -3, space = 20, pagedown = 20, pageup = -20, g = -1e6, G = 1e6 }

local function press_key(block, key)
  if not block.cache.pull then return end
  if KEYS[key] then return actions[KEYS[key]](block) end
  if MOVES[key] then return scroll_to(block, block.cache.top + MOVES[key]) end
  if key == "n" or key == "p" then step_file(block, key == "n") end
end

local function click(block, x, y)
  for _, hit in ipairs(block.cache.hits) do
    if x >= hit.x and x < hit.x + hit.w and y == hit.y then return actions[hit.action](block, hit.id) end
  end
end

-- ---- Drawing

local function draw_state(frame, pull)
  local agent, state = style.AGENT[pull.agent], STATES[pull.state]
  local about = "  is still working on it"
  if pull.branch then
    about = ("  %s %d commit%s into %s from "):format(
      pull.state == "merged" and "merged" or "wants to merge",
      #pull.commits, #pull.commits == 1 and "" or "s", pull.base)
  end
  frame:print(3, 4,
    style.ink("#0b0d10", state[2], true)(" " .. state[1] .. " "),
    style.ink(agent.color, nil, true)("  " .. agent.mark .. " " .. pull.who),
    style.ink(style.DIM)(about),
    style.ink(style.BLUE)(pull.branch or ""))
end

local function draw_checks(frame, x, c)
  if c.note then
    return frame:print(x, 6, style.ink(style.COLUMN.blocked)(style.fit("  " .. c.note, frame.width - x - 2)))
  end
  local spans = {}
  for _, check in ipairs(c.pull.checks) do
    local mark = CHECKS[check.state] or { style.spinner(), style.COLUMN.blocked }
    local took = check.seconds and " " .. check.seconds .. "s" or ""
    spans[#spans + 1] = style.ink(mark[2], nil, true)("  " .. mark[1])
    spans[#spans + 1] = style.ink(style.DIM)(" " .. check.name .. took)
  end
  if #spans > 0 then frame:print(x, 6, unpack(spans)) end
end

local function draw_header(c, frame, hit)
  local pull, x = c.pull, 3
  local number = pull.number and "  #" .. pull.number or ""
  frame:print(3, 2,
    style.ink(style.INK, nil, true)(style.fit(pull.title or pull.issue, frame.width - 20)),
    style.ink(style.FAINT)(number))
  draw_state(frame, pull)

  local function button(text, color, ground, action)
    local width = rex.text.width(text)
    frame:print(x, 6, style.ink(color, ground, true)(text))
    hit(x, 6, width, action)
    x = x + width + 1
  end
  if pull.column == "review" then
    button(c.merging and " Merging… " or " Merge  m ", "#0b0d10", style.GREEN, "merge")
  end
  button(" ❯_ Open terminal  t ", "#0b0d10", style.AGENT[pull.agent].color, "terminal")
  if pull.url then button(" Open on GitHub ↗  o ", style.INK, "#2a3340", "github") end
  draw_checks(frame, x, c)
  frame:print(1, 7, style.ink(style.LINE)(("─"):rep(frame.width)))
end

local function draw_side(c, frame, hit)
  local pull, y = c.pull, TOP + 1
  local heading, text = style.ink(style.DIM, nil, true), style.ink(style.INK)
  local function line(...)
    if y < frame.height then frame:print(3, y, ...) end
    y = y + 1
  end

  line(heading("FILES"))
  local here = c.rows[c.top + 1] and c.rows[c.top + 1].file
  for _, file in ipairs(pull.files) do
    local on = file == here
    local left = { { file.path, on and style.INK or style.DIM, on } }
    local right = { { " +" .. file.plus, style.GREEN }, { " −" .. file.minus, style.RED } }
    if y < frame.height then
      style.row(frame, 3, y, SIDE - 4, on and BAR or style.GROUND, left, right)
      hit(3, y, SIDE - 4, "file", file.path)
    end
    y = y + 1
  end
  y = y + 1
  line(heading("COMMITS"))
  for _, commit in ipairs(pull.commits) do
    line(style.ink(style.BLUE)(commit.sha .. " "), text(style.fit(commit.title, SIDE - 12)))
  end
  y = y + 1
  line(heading("ISSUE"))
  local issue = "#" .. pull.ticket .. " " .. pull.issue
  for _, part in ipairs(rex.text.wrap(issue, SIDE - 4)) do line(text(part)) end
  for row = TOP, frame.height - 1 do frame:print(SIDE + 1, row, style.ink(style.LINE)("│")) end
end

local function draw_title(frame, x, y, width, file)
  style.row(frame, x, y, width, BAR, { { "  " .. file.path, style.INK, true } }, {
    { "+" .. file.plus .. " ", style.GREEN, true },
    { "−" .. file.minus .. "  ", style.RED, true },
  })
end

local function draw(block, frame)
  local c = block.cache
  frame:fill(style.ink(style.INK))
  c.hits = {}
  if not c.pull then
    return frame:print(3, 2, style.ink(style.DIM)(c.problem or "Reading the pull request…"))
  end
  local function hit(x, y, w, action, id)
    c.hits[#c.hits + 1] = { x = x, y = y, w = w, action = action, id = id }
  end

  local x = frame.width >= 104 and SIDE + 2 or 1
  local width = frame.width - x + 1
  if not c.rows or c.width ~= width then
    c.rows, c.starts = lay_out(c.pull, width)
    c.width = width
  end
  local room = frame.height - TOP - 1
  c.last = math.max(0, #c.rows - room)
  c.top = math.min(c.top, c.last)

  draw_header(c, frame, hit)
  if x > 1 then draw_side(c, frame, hit) end
  for i = 1, math.min(room, #c.rows - c.top) do
    local row, y = c.rows[c.top + i], TOP + i - 1
    local title = row.title or i == 1 and row.file -- the file you are in keeps its name in view
    if title then
      draw_title(frame, x, y, width, title)
    else
      style.row(frame, x, y, width, row.ground or style.GROUND, row.left)
    end
  end
  frame:print(3, frame.height, style.ink(style.FAINT)(style.fit(HELP, frame.width - 4)))
end

rex.block_type{
  name = "dev.agentrun.pull",
  title = "Pull request",
  options = { session = "string", ticket = "string" },
  create = function(block)
    local c = block.cache
    c.top, c.hits, c.starts = 0, {}, {}
    c.pull, c.problem = client.ask("/pull/" .. block.options.ticket)
    block:every(2, sync)
    block:every(0.12, function()
      if c.pull and c.pull.verdict == "running" then block:redraw() end
    end)
  end,
  key = function(block, event) press_key(block, event.key) end,
  on = {
    mouse = function(block, event)
      if event.kind == "wheel" then
        scroll_to(block, block.cache.top + 3 * (event.dy or 0))
      elseif event.kind == "press" and event.button == "left" then
        click(block, event.x, event.y)
      end
    end,
  },
  draw = draw,
}
