-- A pull request in a Rex block: what was asked, what its agent says, the checks, the talk, and the whole diff.
-- The board answers it from GitHub, so what is here is what is there.
local cards = require("cards")
local ink, mix, C, INK, DIM, FAINT = cards.ink, cards.mix, cards.COLOR, cards.INK, cards.DIM, cards.FAINT
local GROUND, PANEL, MERGED, RED = cards.GROUND, cards.PANEL, "#a78bfa", "#f87171"
local ADD, CUT, ADDED, CUTOFF = "#10291f", "#2e1619", "#1d5a40", "#6b2830" -- a line's ground, and what changed in it
local TOP, SIDE, TALK = 8, 34, 10
local width = rex.text.width

local WORDS = {}
for w in ("import export from const let var function return if else for of in while new throw try catch finally async await class extends default null undefined true false typeof"):gmatch("%a+") do WORDS[w] = true end

-- A line of code as { text, color } parts.
local function code(s)
  local out, i = {}, 1
  local function put(text, color) out[#out + 1] = { text, color } end
  while i <= #s do
    local c, a, z = s:sub(i, i), nil, nil
    if s:match("^//", i) or s:match("^%s*/?%*", i) and i == 1 then put(s:sub(i), "#6b7688"); break end
    if c == '"' or c == "'" or c == "`" then
      z = i + 1
      while z <= #s and s:sub(z, z) ~= c do z = z + (s:sub(z, z) == "\\" and 2 or 1) end
      z = math.min(z, #s); put(s:sub(i, z), "#9ece8a")
    elseif c:match("%d") then a, z = s:find("^[%d_%.]+", i); put(s:sub(a, z), "#f0a870")
    elseif c:match("[%a_$]") then
      a, z = s:find("^[%w_$]+", i)
      local w = s:sub(a, z)
      put(w, WORDS[w] and "#c099ff" or s:sub(z + 1, z + 1) == "(" and "#7cb7ff" or INK)
    else a, z = s:find("^[^%w_$\"'`/]+", i); if not a then z = i end; put(s:sub(i, z), "#9aa5b5") end
    i = z + 1
  end
  return out
end

-- Where two versions of a line differ, as byte ranges that keep characters whole.
local function differ(a, b)
  local from, back = 0, 0
  while from < math.min(#a, #b) and a:byte(from + 1) == b:byte(from + 1) do from = from + 1 end
  while from > 0 and (a:byte(from + 1) or 0) >= 128 and (a:byte(from + 1) or 0) < 192 do from = from - 1 end
  while back < math.min(#a, #b) - from and a:byte(#a - back) == b:byte(#b - back) do back = back + 1 end
  while back > 0 and a:byte(#a - back + 1) >= 128 and a:byte(#a - back + 1) < 192 do back = back - 1 end
  if from + back < math.max(#a, #b) * 0.3 then return end -- another line altogether
  return { from, #a - back }, { from, #b - back }
end

-- Colors `parts`, with a stronger ground between the bytes of `range`.
local function lit(parts, bg, strong, range)
  if not range then return parts end
  local out, at = {}, 0
  for _, p in ipairs(parts) do
    local cuts = { 0, math.max(0, math.min(#p[1], range[1] - at)), math.max(0, math.min(#p[1], range[2] - at)), #p[1] }
    for i = 1, 3 do if cuts[i + 1] > cuts[i] then out[#out + 1] = { p[1]:sub(cuts[i] + 1, cuts[i + 1]), p[2], false, i == 2 and strong or bg } end end
    at = at + #p[1]
  end
  return out
end

-- A file's patch as rows. A run of cut lines and the run of new ones after it are read side by side.
local function patch(add, file)
  local old, new, cuts, news = 0, 0, {}, {}
  local function flush()
    local pair = #cuts == #news
    for side = 1, 2 do
      local list, mark = side == 1 and cuts or news, side == 1 and "-" or "+"
      for i, l in ipairs(list) do
        local a, b
        if pair then a, b = differ(cuts[i].text, news[i].text) end
        local bg, strong = side == 1 and CUT or ADD, side == 1 and CUTOFF or ADDED
        local parts = { { side == 1 and ("%5d       "):format(l.n) or ("      %5d "):format(l.n), mix(bg, "#ffffff", 0.35) }, { mark .. " ", side == 1 and RED or C.done, true } }
        for _, p in ipairs(lit(code(l.text), bg, strong, side == 1 and a or b)) do parts[#parts + 1] = p end
        add{ left = parts, bg = bg, file = file.path }
      end
    end
    cuts, news = {}, {}
  end
  for line in (file.patch .. "\n"):gmatch("([^\n]*)\n") do
    local sign, text = line:sub(1, 1), line:sub(2):gsub("\t", "  ")
    local a, b, about = line:match("^@@ %-(%d+)[%d,]* %+(%d+)[%d,]* @@(.*)")
    if a then
      flush(); old, new = tonumber(a), tonumber(b)
      add{ left = { { "        ···  ", FAINT }, { about, "#5b7aa8" } }, bg = "#0f1620", file = file.path }
    elseif sign == "-" then if #news > 0 then flush() end; cuts[#cuts + 1] = { n = old, text = text }; old = old + 1
    elseif sign == "+" then news[#news + 1] = { n = new, text = text }; new = new + 1
    elseif sign == " " then
      flush()
      local parts = { { ("%5d %5d "):format(old, new), "#3d4654" }, { "  " } }
      for _, p in ipairs(code(text)) do parts[#parts + 1] = { p[1], mix(GROUND, p[2], 0.72) } end
      add{ left = parts, file = file.path }
      old, new = old + 1, new + 1
    end
  end
  flush()
  if file.patch == "" then add{ left = { { "        No text to show.", FAINT } }, file = file.path } end
end

local STATE = { open = { "● Open", C.done }, merged = { "✓ Merged", MERGED }, closed = { "✕ Closed", RED }, none = { "No fix yet", DIM } }
local CHECK = { pass = { "✓", C.done }, fail = { "✕", RED } }
local function ago(at)
  local s = at and math.max(0, math.floor(rex.time.now() - at / 1000)) or 0
  return s < 60 and "now" or s < 3600 and math.floor(s / 60) .. "m ago" or math.floor(s / 3600) .. "h ago"
end
local function sum(p) local plus, minus = 0, 0; for _, f in ipairs(p.files or {}) do plus, minus = plus + f.plus, minus + f.minus end; return plus, minus end

-- A line of prose after `out`, its `code` and **strong** words told apart.
local function said_in(line, color, out)
  local i = 1
  while i <= #line do
    local bold
    local a, z, tick = line:find("`([^`]+)`", i)
    local from, to, strong = line:find("%*%*(.-)%*%*", i)
    if from and (not a or from < a) then a, z, tick, bold = from, to, nil, strong end
    if not a then break end
    if a > i then out[#out + 1] = { line:sub(i, a - 1), color } end
    out[#out + 1] = tick and { tick, "#7cb7ff" } or { bold, color, true }
    i = z + 1
  end
  if i <= #line then out[#out + 1] = { line:sub(i), color } end
  return out
end

-- Everything under the header, laid out for `w` columns: { left, right, bg, file, hit } a row.
local function lay(p, w)
  local rows, at = {}, {}
  local function add(r) rows[#rows + 1] = r end
  local function prose(text, color, pad)
    text = text:gsub("\r", ""):gsub("^%s+", ""):gsub("%s+$", "")
    for line in (text .. "\n"):gmatch("([^\n]*)\n") do
      local head = line:match("^#+%s+(.*)")
      if line == "" then add{ left = {} }
      else for _, l in ipairs(rex.text.wrap(head or line:gsub("^[-*] ", "• "), w - pad - 2)) do add{ left = head and { { (" "):rep(pad) }, { l, color, true } } or said_in(l, color, { { (" "):rep(pad) } }) } end end
    end
  end
  if p.body and p.body ~= "" then prose(p.body, INK, 2); add{ left = {} } end
  for _, f in ipairs(p.files or {}) do
    at[f.path] = #rows
    add{ head = f, file = f.path }
    patch(add, f)
    add{ left = {} }
  end
  for _, c in ipairs(p.comments or {}) do
    -- What the board says for the main agent or for you is signed with that name.
    local by, said = c.text:match("^%*%*(.-)%*%* (.*)")
    by, said = by or c.by, said or c.text
    if not c.text:match("^%*%*") and said:sub(1, #by + 1) == by .. " " then said = said:sub(#by + 2) end
    local color = by == "Main agent" and cards.AGENT.claude.color or by == "You" and C.review or MERGED
    add{ left = { { "  ┃ ", color }, { by, color, true }, { "  " .. ago(c.at), FAINT } }, bg = PANEL }
    local lines = {}
    for line in (said:gsub("%s+$", "") .. "\n"):gmatch("([^\n]*)\n") do for _, l in ipairs(rex.text.wrap((line:gsub("^#+%s+", "")), w - 8)) do if l ~= "" or lines[#lines] ~= "" then lines[#lines + 1] = l end end end
    for i = 1, math.min(#lines, TALK) do add{ left = said_in(lines[i], INK, { { "  ┃ ", color } }), bg = PANEL } end
    if #lines > TALK then add{ left = { { "  ┃ ", color }, { ("… %d more lines on GitHub"):format(#lines - TALK), FAINT } }, bg = PANEL } end
    add{ left = {} }
  end
  return rows, at
end

local LONG = 600 -- a merge runs the tests again, after those of the merges before it
local function http(b, path, body, wait) return cards.http(b.cache.plan, path, body, wait) end
local function sync(b)
  local c = b.cache
  if c.busy then return end
  c.busy = true
  local p = http(b, "/pull/" .. b.options.ticket)
  if p then
    c.pull = p
    local look = rex.json.encode({ p.body, p.comments, p.files })
    if look ~= c.look then c.look, c.rows = look, nil end
  end
  c.busy = false
  b:redraw()
end

local function scroll(b, by) b.cache.top = math.max(0, math.min(b.cache.most or 0, b.cache.top + by)); b:redraw() end
local function act(b, what, id)
  local c, p = b.cache, b.cache.pull
  if what == "file" then c.top = math.min(c.most or 0, c.at[id] or 0)
  elseif what == "github" and p.url then rex.exec{ os.getenv("BACKLOG_REX") or "rex", "open", p.url }
  elseif what == "terminal" then cards.open(b.options.session, { id = p.ticket, title = p.issue, run = p.ticket }, c.layers, c.plan.node)
  elseif what == "merge" and p.column == "review" and not c.merging then
    c.merging, c.note = true, nil; b:redraw()
    b:after(0.05, function()
      if not http(b, "/approve", { ticket = p.ticket }, LONG) then c.note = "It was not merged. Its checks may still be running." end
      c.merging = false; sync(b)
    end)
  end
  b:redraw()
end

local function button(f, hit, x, y, text, fg, bg, what)
  f:print(x, y, ink(fg, bg, true)(text)); hit(x, y, width(text), 1, what)
  return x + width(text) + 1
end

local function head(b, f, hit)
  local c, p, W = b.cache, b.cache.pull, f.width
  local agent, state = cards.AGENT[p.agent], STATE[p.state] or STATE.open
  f:print(3, 2, ink(INK, nil, true)(cards.fit(p.title or p.issue, W - 20)), ink(FAINT)(p.number and "  #" .. p.number or ""))
  local pill = " " .. state[1] .. " "
  f:print(3, 4, ink("#0b0d10", state[2], true)(pill), ink(agent.color, nil, true)("  " .. agent.mark .. " " .. (p.who or agent.name)), ink(DIM)(cards.fit(p.branch and ("  %s %d commit%s into %s from "):format(p.state == "merged" and "merged" or "wants to merge", #p.commits, #p.commits == 1 and "" or "s", p.base) or "  is still working on it", W - 40)), ink("#7cb7ff")(p.branch or ""))
  local x = 3
  if p.state == "open" and p.column == "review" then x = button(f, hit, x, 6, c.merging and " Merging… " or " Merge  m ", "#0b0d10", C.done, "merge") end
  x = button(f, hit, x, 6, " ❯_ Open terminal  t ", "#0b0d10", agent.color, "terminal")
  if p.url then x = button(f, hit, x, 6, " Open on GitHub ↗  o ", INK, "#2a3340", "github") end
  local spans = {}
  for _, k in ipairs(p.checks or {}) do
    local mark = CHECK[k.state] or { cards.spin(), C.blocked }
    spans[#spans + 1] = ink(mark[2], nil, true)("  " .. mark[1]); spans[#spans + 1] = ink(DIM)(" " .. k.name .. (k.seconds and " " .. k.seconds .. "s" or ""))
  end
  if c.note then spans = { ink(C.blocked)("  " .. c.note) } end
  if #spans > 0 then f:print(x, 6, (table.unpack or unpack)(spans)) end
  f:print(1, 7, ink("#232a34")(("─"):rep(W)))
end

local function side(b, f, hit)
  local c, p, y = b.cache, b.cache.pull, TOP + 1
  local function line(...) if y < f.height then f:print(3, y, ...) end; y = y + 1 end
  local here = c.rows[c.top + 1] and c.rows[c.top + 1].file
  local plus, minus = sum(p)
  line(ink(DIM, nil, true)("FILES "), ink(C.done)(" +" .. plus), ink(RED)(" −" .. minus))
  for _, file in ipairs(p.files or {}) do
    local on, tail = file.path == here, " +" .. file.plus .. " −" .. file.minus
    local bg = on and "#1c2532" or nil
    hit(2, y, SIDE - 2, 1, "file", file.path)
    local name = cards.fit(file.path, SIDE - 5 - width(tail))
    line(ink(on and INK or DIM, bg, on)(name .. (" "):rep(math.max(0, SIDE - 5 - width(tail) - width(name)))), ink(C.done, bg)(" +" .. file.plus), ink(RED, bg)(" −" .. file.minus))
  end
  y = y + 1
  line(ink(DIM, nil, true)("COMMITS"))
  for _, k in ipairs(p.commits or {}) do line(ink("#7cb7ff")(k.sha:sub(1, 7) .. " "), ink(INK)(cards.fit(k.title, SIDE - 12))) end
  y = y + 1
  line(ink(DIM, nil, true)("ISSUE"))
  for _, l in ipairs(rex.text.wrap("#" .. p.ticket .. " " .. p.issue, SIDE - 4)) do line(ink(INK)(l)) end
  for i = TOP, f.height - 1 do f:print(SIDE + 1, i, ink("#232a34")("│")) end
end

local KEYS = { m = "merge", t = "terminal", o = "github" }
local MOVES = { j = 3, down = 3, k = -3, up = -3, space = 20, pagedown = 20, pageup = -20, g = -1e6, G = 1e6 }

rex.block_type{
  name = "dev.agentrun.pull",
  title = "Pull request",
  options = { session = "string", ticket = "string" },
  create = function(b)
    local c = b.cache
    c.plan, c.top, c.hits, c.layers = cards.plan(), 0, {}, {}
    c.pull = http(b, "/pull/" .. b.options.ticket)
    b:every(2, sync)
    b:every(0.12, function() for _, k in ipairs(c.pull and c.pull.checks or {}) do if k.state == "running" then return b:redraw() end end end)
  end,
  key = function(b, e)
    if KEYS[e.key] then return act(b, KEYS[e.key]) end
    if MOVES[e.key] then return scroll(b, MOVES[e.key]) end
    if e.key == "n" or e.key == "p" then -- the next file, or the one before
      local best
      for _, f in ipairs(b.cache.pull.files or {}) do
        local at = b.cache.at[f.path]
        if e.key == "n" and at > b.cache.top and (not best or at < best) or e.key == "p" and at < b.cache.top and (not best or at > best) then best = at end
      end
      if best then b.cache.top = math.min(best, b.cache.most); b:redraw() end
    end
  end,
  on = {
    mouse = function(b, e)
      if e.kind == "wheel" then return scroll(b, 3 * (e.dy or 0)) end
      if e.kind ~= "press" or e.button ~= "left" then return end
      for i = #b.cache.hits, 1, -1 do
        local h = b.cache.hits[i]
        if e.x >= h.x and e.x < h.x + h.w and e.y >= h.y and e.y < h.y + h.h then return act(b, h.what, h.id) end
      end
    end,
  },
  methods = {
    button = { description = "Do what a button does.", args = { what = "string" }, run = function(b, a) act(b, a.what); return {} end },
    scroll = { description = "Scroll by rows.", args = { by = "integer" }, run = function(b, a) scroll(b, a.by); return {} end },
    shown = { description = "What the pull request is, and where the view is.", args = {}, run = function(b) local p = b.cache.pull or {}; return { number = p.number, state = p.state, top = b.cache.top, rows = b.cache.rows and #b.cache.rows or 0, files = #(p.files or {}) } end },
  },
  draw = function(b, f)
    local c, W, H = b.cache, f.width, f.height
    f:fill(ink(INK)); c.hits = {}
    if not c.pull then return f:print(3, 2, ink(DIM)("Reading the pull request…")) end
    local function hit(x, y, w, h, what, id) c.hits[#c.hits + 1] = { x = x, y = y, w = w, h = h, what = what, id = id } end
    local x = W >= 104 and SIDE + 2 or 1
    local w = W - x + 1
    if not c.rows or c.wide ~= w then c.rows, c.at = lay(c.pull, w); c.wide = w end
    local room = H - TOP - 1
    c.most = math.max(0, #c.rows - room)
    c.top = math.min(c.top, c.most)
    head(b, f, hit)
    if x > 1 then side(b, f, hit) end
    for i = 1, room do
      local r = c.rows[c.top + i]
      -- The file you are in keeps its name in view.
      if i == 1 and r and r.file and not r.head then for _, k in ipairs(c.pull.files) do if k.path == r.file then r = { head = k } end end end
      if r then
        local y = TOP + i - 1
        if r.head then cards.row(f, x, y, w, "#1c2532", { { "  " .. r.head.path, INK, true } }, { { "+" .. r.head.plus .. " ", C.done, true }, { "−" .. r.head.minus .. "  ", RED, true } })
        else cards.row(f, x, y, w, r.bg or GROUND, r.left, r.right) end
      end
    end
    f:print(3, H, ink(FAINT)(cards.fit("j k scroll   n p next, last file   m merge   t terminal   o GitHub   alt+b back", W - 4)))
  end,
}
