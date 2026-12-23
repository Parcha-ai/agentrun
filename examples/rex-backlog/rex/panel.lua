-- What lies over the issue board: an issue, and the message you are typing.
local card = require("card")
local style = require("style")
local M = {}

local GROUND, BUTTON, DARK = "#1b212a", "#3a4452", "#0b0d10"

M.NAMES = {
  backlog = "BACKLOG",
  working = "IN PROGRESS",
  blocked = "NEEDS YOU",
  review = "IN REVIEW",
  done = "DONE",
  cancelled = "CANCELLED",
}

-- Whether a card has an agent at work to take a message.
function M.hears(it)
  return it.run and card.WHOLE[it.column]
end

local function buttons_of(it)
  local buttons = {}
  local function add(text, action, color) buttons[#buttons + 1] = { text, action, color } end
  if it.run then add(" Open its terminal ⏎ ", "open", style.AGENT[it.agent].color) end
  if M.hears(it) then
    local color = it.question and style.COLUMN.blocked or BUTTON
    add(it.question and " Answer a " or " Message a ", "message", color)
  end
  if it.pr then add(" View changes p ", "pull", style.COLUMN.review) end
  return buttons
end

-- An issue: what it asks for, who has it, and the question it waits on.
function M.issue(frame, it, hit)
  local agent = style.AGENT[it.agent]
  local width = math.min(92, frame.width - 8)
  local rows = {}
  local function add(left, right) rows[#rows + 1] = { left or {}, right } end
  local function add_text(text, color, bold)
    for _, line in ipairs(rex.text.wrap(text, width - 6)) do add({ { "   " .. line, color, bold } }) end
  end

  add()
  add({
    { "   ● " .. M.NAMES[it.column], style.COLUMN[it.column], true },
    { "    " .. agent.mark .. " " .. it.who.name, agent.color, true },
    { "  " .. agent.name .. " " .. it.model, style.DIM },
  }, { { style.clock(it.seconds) .. "  " .. style.money(it.usd) .. "   ", style.DIM } })
  add()
  add_text(it.about, style.INK)
  if it.question then
    add()
    add_text(it.question, style.COLUMN.blocked, true)
    for i, option in ipairs(it.options) do add_text(i .. ". " .. option, style.INK) end
  end
  add()

  local height = #rows + 3
  local x = math.floor((frame.width - width) / 2) + 1
  local y = math.max(2, math.floor((frame.height - height) / 2))
  hit(1, 1, frame.width, frame.height, "close")
  hit(x, y, width, height, "keep")
  local title = { { "   #" .. it.id .. " " .. it.title, DARK, true } }
  style.row(frame, x, y, width, agent.color, title, { { "esc ✕  ", DARK } })
  hit(x + width - 8, y, 8, 1, "close")
  for i, row in ipairs(rows) do style.row(frame, x, y + i, width, GROUND, row[1], row[2]) end

  y = y + #rows + 1
  style.row(frame, x, y, width, GROUND, {})
  style.row(frame, x, y + 1, width, GROUND, {})
  local buttons = buttons_of(it)
  x = x + 3
  if #buttons == 0 then
    frame:print(x, y, style.ink(style.DIM, GROUND)("Nobody has it yet. Ask the main agent to start it."))
  end
  for _, button in ipairs(buttons) do
    local text, action, color = unpack(button)
    local w = rex.text.width(text)
    frame:print(x, y, style.ink(color == BUTTON and style.INK or DARK, color, true)(text))
    hit(x, y, w, 1, action)
    x = x + w + 2
  end
end

-- The message being typed, on the main agent's line.
function M.prompt(frame, it, text)
  local agent = style.AGENT[it.agent]
  local width = frame.width - 4
  local head = " " .. agent.mark .. " " .. it.who.name .. " #" .. it.id .. " ❯ "
  local keys = "⏎ send   esc "
  local room = width - rex.text.width(head) - rex.text.width(keys) - 4
  while rex.text.width(text) > room do
    text = text:gsub("^[^\128-\191][\128-\191]*", "") -- the first character, so that the end stays in view
  end
  local left = { { head, agent.color, true }, { text, "#ffffff", true }, { "█", agent.color } }
  local ground = style.mix(style.PANEL, agent.color, 0.3)
  style.row(frame, 3, frame.height - 2, width, ground, left, { { keys, style.DIM } })
end

return M
