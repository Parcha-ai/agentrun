-- Draws a ticket's card. An agent at work gets a small terminal; a ticket nobody is on gets a slip.
local style = require("style")
local M = {}

-- The columns whose cards are drawn whole.
M.WHOLE = { working = true, blocked = true, review = true }

local DARK = "#0b0d10"
local MOST_LINES = 3 -- of one message

-- Keeps the first `most` lines, and marks what was cut.
local function cut(lines, most, width)
  if #lines <= most then return lines end
  local out = {}
  for i = 1, most do out[i] = lines[i] end
  if most > 0 then out[most] = style.fit(out[most] .. " …", width) end
  return out
end

-- One step of an agent as rows, each a list of { text, color }.
local function step_rows(card, step, width, most)
  if step.kind == "run" then
    return { { { "$ ", style.AGENT[card.agent].color }, { step.text, style.DIM } } }
  end
  if step.kind == "out" then return { { { "  " .. step.text, style.FAINT } } } end
  local rows = {}
  for i, line in ipairs(cut(rex.text.wrap(step.text, width), most, width)) do
    rows[i] = { { line, style.INK } }
  end
  return rows
end

-- The last of what the agent said and ran, newest at the bottom.
local function latest(card, width, room)
  local rows = {}
  for i = #card.steps, 1, -1 do
    local more = step_rows(card, card.steps[i], width, math.min(MOST_LINES, room))
    if #rows + #more > room then break end
    for j = #more, 1, -1 do table.insert(rows, 1, more[j]) end
  end
  return rows
end

-- What the agent waits on, under what its issue asks for.
local function waiting(card, width, room)
  local rows = {}
  local question = cut(rex.text.wrap(card.question or card.says, width), room, width)
  for _, line in ipairs(cut(rex.text.wrap(card.about, width), room - #question - 1, width)) do
    rows[#rows + 1] = { { line, style.DIM } }
  end
  if #rows > 0 then rows[#rows + 1] = {} end
  for _, line in ipairs(question) do
    rows[#rows + 1] = { { line, style.COLUMN.blocked, true } }
  end
  return rows
end

function M.checks(verdict)
  if verdict == "pass" then return { "✓ checks", style.GREEN } end
  if verdict == "fail" then return { "✕ checks", style.RED } end
  return { style.spinner() .. " checks", style.COLUMN.blocked }
end

local function draw_slip(frame, card, at, selected, hit)
  local x, y, w, h = at.x, at.y, at.w, at.h
  local agent = style.AGENT[card.agent]
  local ground = selected and style.mix(style.PANEL, "#ffffff", 0.1) or style.PANEL
  local waits = card.column == "backlog"
  local mark = card.column == "done" and "✓ " or card.column == "cancelled" and "✕ " or ""
  local title = "#" .. card.id .. " " .. card.title

  style.row(frame, x, y, w, ground, {
    { " " .. mark, style.COLUMN[card.column], true },
    { title, waits and style.INK or style.DIM, true },
  })
  hit(x, y, w, h, "issue")
  if h > 2 then style.row(frame, x, y + 1, w, ground, { { " " .. card.about, style.FAINT } }) end
  if h == 1 then return end

  local left = waits and { { " ○ unassigned", style.DIM } }
    or { { " " .. agent.mark .. " " .. card.who.name .. "  " .. agent.name, style.FAINT } }
  local right = { { style.money(card.usd) .. " ", style.FAINT } }
  if waits and card.run then
    right = { { "paused ", style.COLUMN.blocked } }
  elseif card.pr then
    right = { { "PR #" .. card.pr.number .. " ", style.PURPLE, true } }
    hit(x, y + h - 1, w, 1, "pull")
  end
  style.row(frame, x, y + h - 1, w, ground, left, right)
end

-- The line at the foot of a card: how its agent stands.
local function draw_foot(frame, card, at, selected, hit)
  local x, y, w = at.x, at.y + at.h - 1, at.w
  local agent, color = style.AGENT[card.agent], style.COLUMN[card.column]
  local right = { { style.money(card.usd) .. " ", style.FAINT } }
  if selected then right = { { "⏎ open terminal ", agent.color, true } } end

  if card.column == "blocked" then
    local label = card.question and " Answer " or " Message "
    local left = { { " " }, { label, DARK, true, color }, { "  a", style.DIM } }
    style.row(frame, x, y, w, style.PANEL, left, right)
    hit(x, y, 12, 1, "message")
  elseif card.column == "review" then
    local pr = card.pr
    local left = {
      { " ◆ ", color },
      { "PR #" .. pr.number .. "  ", style.INK, true },
      { "+" .. pr.plus .. " ", style.GREEN },
      { "−" .. pr.minus .. "  ", style.RED },
      M.checks(pr.verdict),
    }
    style.row(frame, x, y, w, style.PANEL, left, { { " Changes › ", DARK, true, color } })
    hit(x, y, w, 1, "pull")
  else
    local last = card.steps[#card.steps]
    local doing = not last and "starting up" or last.kind == "run" and "running a command" or "thinking"
    if card.over then doing = "handing in its fix" end
    local left = { { " " .. style.spinner() .. " ", agent.color, true }, { doing, style.DIM } }
    style.row(frame, x, y, w, style.PANEL, left, right)
  end
end

-- A small terminal: its title bar, the issue, what the agent last did, and how it stands.
local function draw_whole(frame, card, at, selected, hit)
  local x, y, w = at.x, at.y, at.w
  local agent = style.AGENT[card.agent]
  local waits = card.column == "blocked"
  local tint = waits and style.COLUMN.blocked or agent.color
  local bar = selected and tint or style.mix(style.PANEL, tint, waits and 0.42 or 0.24)
  local name = selected and DARK or tint
  local side = selected and DARK or style.DIM

  hit(x, y, w, at.h, "open")
  style.row(frame, x, y, w, bar, {
    { " " .. agent.mark .. " " .. card.who.name, name, true },
    { "  " .. agent.name .. " " .. card.model, side },
  }, { { style.clock(card.seconds) .. " ", side } })
  style.row(frame, x, y + 1, w, style.PANEL, { { " #" .. card.id .. " " .. card.title, style.INK, true } })
  hit(x, y + 1, w, 1, "issue")

  local room = at.h - 3
  local rows = (waits and waiting or latest)(card, w - 3, room)
  for i = 1, room do
    style.row(frame, x, y + 1 + i, w, style.PANEL, { { " " }, unpack(rows[i] or {}) })
  end
  draw_foot(frame, card, at, selected, hit)
end

-- Draws a card in the rectangle `at`. `hit(x, y, w, h, action)` is told what a click there does.
function M.draw(frame, card, at, selected, hit)
  local draw = M.WHOLE[card.column] and draw_whole or draw_slip
  draw(frame, card, at, selected, hit)
end

return M
