-- A file's patch as rows of colored text. A row is { left = { { text, color, bold, ground }, ... }, ground }.
local style = require("style")
local M = {}

local ADDED = {
  mark = "+", color = style.GREEN, numbers = "      %5d ", ground = "#10291f", strong = "#1d5a40",
}
local CUT = {
  mark = "-", color = style.RED, numbers = "%5d       ", ground = "#2e1619", strong = "#6b2830",
}

local COMMENT, STRING, NUMBER = "#6b7688", "#9ece8a", "#f0a870"
local KEYWORD, CALL, SIGN = "#c099ff", "#7cb7ff", "#9aa5b5"
local KEYWORDS = {}
for word in ([[
  import export from const let var function return if else for of in while new throw try catch finally
  async await class extends default null undefined true false typeof
]]):gmatch("%a+") do KEYWORDS[word] = true end

-- The end of the string that starts at `from`.
local function string_end(text, from)
  local quote, at = text:sub(from, from), from + 1
  while at <= #text and text:sub(at, at) ~= quote do
    at = at + (text:sub(at, at) == "\\" and 2 or 1)
  end
  return math.min(at, #text)
end

-- Where the piece of code that starts at `at` ends, and its color.
local function piece(text, at)
  local char = text:sub(at, at)
  if text:match("^//", at) or at == 1 and text:match("^%s*/?%*") then return #text, COMMENT end
  if char:match("[\"'`]") then return string_end(text, at), STRING end
  if char:match("%d") then return select(2, text:find("^[%d_%.]+", at)), NUMBER end
  if char:match("[%a_$]") then
    local _, to = text:find("^[%w_$]+", at)
    if KEYWORDS[text:sub(at, to)] then return to, KEYWORD end
    return to, text:sub(to + 1, to + 1) == "(" and CALL or style.INK
  end
  local _, to = text:find("^[^%w_$\"'`/]+", at)
  return to or at, SIGN
end

-- A line of code as { text, color } parts.
local function code(text)
  local parts, at = {}, 1
  while at <= #text do
    local to, color = piece(text, at)
    parts[#parts + 1] = { text:sub(at, to), color }
    at = to + 1
  end
  return parts
end

-- Whether byte `at` is inside a character rather than its first.
local function inside(text, at)
  local byte = text:byte(at) or 0
  return byte >= 128 and byte < 192
end

-- What differs between two versions of a line, as { from, to } in the bytes of each. Nothing when they have
-- too little in common to be one line.
local function differ(old, new)
  local least = math.min(#old, #new)
  local from, back = 0, 0
  while from < least and old:byte(from + 1) == new:byte(from + 1) do from = from + 1 end
  while from > 0 and inside(old, from + 1) do from = from - 1 end
  while back < least - from and old:byte(#old - back) == new:byte(#new - back) do back = back + 1 end
  while back > 0 and inside(old, #old - back + 1) do back = back - 1 end
  if from + back < math.max(#old, #new) * 0.3 then return end
  return { from, #old - back }, { from, #new - back }
end

-- Adds `parts` to `row`, on a stronger ground between the bytes of `range`.
local function add_code(row, parts, side, range)
  local from, to = 0, 0
  if range then from, to = unpack(range) end
  local at = 0
  for _, part in ipairs(parts) do
    local text, color = unpack(part)
    local first = math.max(0, math.min(#text, from - at))
    local last = math.max(first, math.min(#text, to - at))
    for _, cut in ipairs({ { 0, first }, { first, last, true }, { last, #text } }) do
      if cut[2] > cut[1] then
        row[#row + 1] = { text:sub(cut[1] + 1, cut[2]), color, false, cut[3] and side.strong or side.ground }
      end
    end
    at = at + #text
  end
end

local function changed(line, side, range)
  local row = {
    { side.numbers:format(line.number), style.mix(side.ground, "#ffffff", 0.35) },
    { side.mark .. " ", side.color, true },
  }
  add_code(row, code(line.text), side, range)
  return { left = row, ground = side.ground }
end

local function unchanged(old, new, text)
  local row = { { ("%5d %5d "):format(old, new), "#3d4654" }, { "  " } }
  for _, part in ipairs(code(text)) do
    row[#row + 1] = { part[1], style.mix(style.GROUND, part[2], 0.72) }
  end
  return { left = row }
end

function M.rows(patch)
  local rows, cut, added = {}, {}, {}

  -- A run of cut lines and the run of new ones after it are compared line by line.
  local function flush()
    local old_ranges, new_ranges = {}, {}
    if #cut == #added then
      for i in ipairs(cut) do old_ranges[i], new_ranges[i] = differ(cut[i].text, added[i].text) end
    end
    for i, line in ipairs(cut) do rows[#rows + 1] = changed(line, CUT, old_ranges[i]) end
    for i, line in ipairs(added) do rows[#rows + 1] = changed(line, ADDED, new_ranges[i]) end
    cut, added = {}, {}
  end

  local old, new = 0, 0
  for line in (patch .. "\n"):gmatch("([^\n]*)\n") do
    local sign, text = line:sub(1, 1), line:sub(2):gsub("\t", "  ")
    local old_start, new_start, about = line:match("^@@ %-(%d+)[%d,]* %+(%d+)[%d,]* @@(.*)")
    if old_start then
      flush()
      old, new = tonumber(old_start), tonumber(new_start)
      local left = { { "        ···  ", style.FAINT }, { about, "#5b7aa8" } }
      rows[#rows + 1] = { left = left, ground = "#0f1620" }
    elseif sign == "-" then
      if #added > 0 then flush() end
      cut[#cut + 1] = { number = old, text = text }
      old = old + 1
    elseif sign == "+" then
      added[#added + 1] = { number = new, text = text }
      new = new + 1
    elseif sign == " " then
      flush()
      rows[#rows + 1] = unchanged(old, new, text)
      old, new = old + 1, new + 1
    end
  end
  flush()
  if #rows == 0 then rows[1] = { left = { { "        No text to show.", style.FAINT } } } end
  return rows
end

return M
