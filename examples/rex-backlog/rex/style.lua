-- Colors, and text that fits its place.
local M = {}

M.AGENT = {
  claude = { name = "Claude Code", mark = "✻", color = "#e08a6b" },
  codex = { name = "Codex", mark = ">_", color = "#a78bfa" },
  pi = { name = "Pi", mark = "π", color = "#f472b6" },
}
M.COLUMN = {
  backlog = "#8b95a5",
  working = "#60a5fa",
  blocked = "#fbbf24",
  review = "#22d3ee",
  done = "#34d399",
  cancelled = "#6b7280",
}
M.INK, M.DIM, M.FAINT = "#e6e9ee", "#8b95a5", "#525b69"
M.GROUND, M.PANEL, M.LINE = "#0b0d10", "#151a21", "#232a34"
M.GREEN, M.RED, M.PURPLE, M.BLUE = "#34d399", "#f87171", "#a78bfa", "#7cb7ff"

local SPIN = { "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏" }
local FADE = 0.62

-- While this is set, everything is drawn faded, as what is behind an open panel is.
M.faded = false

-- The color `t` of the way from `a` to `b`.
function M.mix(a, b, t)
  local out = "#"
  for i = 2, 6, 2 do
    local from = tonumber(a:sub(i, i + 1), 16)
    local to = tonumber(b:sub(i, i + 1), 16)
    out = out .. ("%02x"):format(math.floor(from * (1 - t) + to * t + 0.5))
  end
  return out
end

local styles = {}

-- A function that colors text. Each style is made once.
function M.ink(fg, bg, bold)
  bg = bg or M.GROUND
  if M.faded then
    fg = M.mix(fg, M.GROUND, FADE)
    bg = M.mix(bg, M.GROUND, FADE)
  end
  local key = fg .. bg .. (bold and "b" or "")
  if not styles[key] then styles[key] = rex.tui.style{ fg = fg, bg = bg, bold = bold or nil } end
  return styles[key]
end

-- Cuts a text to `width` columns.
function M.fit(text, width)
  if width <= 0 then return "" end
  if rex.text.width(text) <= width then return text end
  return rex.text.truncate(text, width - 1) .. "…"
end

-- One row of a panel. `left` and `right` are lists of { text, color, bold, ground }. The left side gives way.
function M.row(frame, x, y, width, ground, left, right)
  right = right or {}
  local tail = 0
  for _, part in ipairs(right) do tail = tail + rex.text.width(part[1]) end
  if tail > width - 6 then right, tail = {}, 0 end

  local spans, used = {}, 0
  local function add(text, part)
    spans[#spans + 1] = M.ink(part[2] or M.INK, part[4] or ground, part[3])(text)
  end
  for _, part in ipairs(left) do
    local text = M.fit(part[1], width - tail - used - 1)
    used = used + rex.text.width(text)
    add(text, part)
  end
  add((" "):rep(math.max(0, width - used - tail)), {})
  for _, part in ipairs(right) do add(part[1], part) end
  frame:print(x, y, unpack(spans))
end

function M.clock(seconds)
  if not seconds then return "" end
  return ("%d:%02d"):format(math.floor(seconds / 60), math.floor(seconds % 60))
end

function M.money(usd)
  if not usd or usd == 0 then return "" end
  return ("$%.2f"):format(usd)
end

function M.spinner()
  return SPIN[math.floor(rex.time.now() * 10) % #SPIN + 1]
end

return M
