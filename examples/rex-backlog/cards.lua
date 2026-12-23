-- A ticket's card, whatever the view: read the board, draw a card, open its agent. board.lua arranges them in lanes.
local WORK, HERE, CLI = os.getenv("BACKLOG_WORK"), os.getenv("BACKLOG_DIR"), os.getenv("BACKLOG_CLI")
local M = {}
M.AGENT = {
  claude = { name = "Claude Code", mark = "✻", color = "#e08a6b" },
  codex = { name = "Codex", mark = ">_", color = "#a78bfa" },
  pi = { name = "Pi", mark = "π", color = "#f472b6" },
}
M.COLOR = { backlog = "#8b95a5", working = "#60a5fa", blocked = "#fbbf24", review = "#22d3ee", done = "#34d399", cancelled = "#6b7280" }
M.INK, M.DIM, M.FAINT = "#e6e9ee", "#8b95a5", "#525b69"
M.GROUND, M.PANEL = "#0b0d10", "#151a21"
local SPIN = { "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏" }
local PAUSE = 0.62 -- how far what is behind an open issue fades

function M.plan()
  local file = assert(io.open(WORK .. "/board.json", "r"), "run node board.mjs first")
  local text = file:read("*a")
  file:close()
  return rex.json.decode(text)
end

-- What the board answers, or nil after `wait` seconds. The token is in a file curl reads, never in its arguments.
function M.http(plan, path, body, wait)
  local argv = { "curl", "-sf", "-m", tostring(wait or 5), "-H", "@" .. WORK .. "/header", plan.url .. path }
  if body then argv[#argv + 1] = "-d"; argv[#argv + 1] = rex.json.encode(body) end
  local r = rex.exec(argv)
  if r.code ~= 0 or not r.stdout or r.stdout == "" then return nil end
  return rex.json.decode(r.stdout)
end

function M.mix(a, b, t)
  local function part(s, i) return tonumber(s:sub(i, i + 1), 16) end
  local out = "#"
  for i = 2, 6, 2 do out = out .. ("%02x"):format(math.floor(part(a, i) * (1 - t) + part(b, i) * t + 0.5)) end
  return out
end

-- Styles are made once. `M.shade` fades everything drawn while it is set.
local made = {}
function M.ink(fg, bg, bold)
  bg = bg or M.GROUND
  if M.shade then fg, bg = M.mix(fg, M.GROUND, PAUSE), M.mix(bg, M.GROUND, PAUSE) end
  local key = fg .. bg .. (bold and "b" or "")
  made[key] = made[key] or rex.tui.style{ fg = fg, bg = bg, bold = bold or nil }
  return made[key]
end

function M.fit(s, n)
  if n <= 0 then return "" end
  if rex.text.width(s) <= n then return s end
  return rex.text.truncate(s, n - 1) .. "…"
end

-- One row of a panel: `left` and `right` are { text, color, bold } parts, and the last of `left` gives way.
function M.row(f, x, y, w, bg, left, right)
  local tail, spans, used = 0, {}, 0
  for _, p in ipairs(right or {}) do tail = tail + rex.text.width(p[1]) end
  if tail > w - 6 then right, tail = {}, 0 end
  for _, p in ipairs(left) do
    local text = M.fit(p[1], w - tail - used - 1)
    used = used + rex.text.width(text)
    spans[#spans + 1] = M.ink(p[2] or M.INK, p[4] or bg, p[3])(text)
  end
  spans[#spans + 1] = M.ink(M.INK, bg)((" "):rep(math.max(0, w - used - tail)))
  for _, p in ipairs(right or {}) do spans[#spans + 1] = M.ink(p[2] or M.INK, p[4] or bg, p[3])(p[1]) end
  f:print(x, y, (table.unpack or unpack)(spans))
end

-- "claude-opus-5-6" reads Opus 5.6, "gpt-6.3-astra" GPT-6.3 Astra, "gemini-4-neon" Gemini 4 Neon.
function M.model(id)
  if not id then return "" end
  id = id:match("[^/]+$")
  local family, version = id:match("^claude%-(%a+)%-([%d%-]+)$")
  if family then return family:sub(1, 1):upper() .. family:sub(2) .. " " .. version:gsub("%-", ".") end
  local number, kind = id:match("^gpt%-([%d%.]+)%-?(%a*)$")
  if number then return "GPT-" .. number .. (kind ~= "" and " " .. kind:sub(1, 1):upper() .. kind:sub(2) or "") end
  local gemini, size = id:match("^gemini%-([%d%.]+)%-?(%a*)$")
  if gemini then return "Gemini " .. gemini .. (size ~= "" and " " .. size:sub(1, 1):upper() .. size:sub(2) or "") end
  return id
end
function M.who(card) return card.who and card.who.name or M.AGENT[card.agent].name end
function M.clock(s) return s and ("%d:%02d"):format(math.floor(s / 60), math.floor(s % 60)) or "" end
function M.money(usd) return usd and usd > 0 and ("$%.2f"):format(usd) or "" end
function M.spin() return SPIN[math.floor(rex.time.now() * 10) % #SPIN + 1] end

-- A lane shows whole cards where an agent's work is worth watching, and slips where it is not.
M.WHOLE = { working = true, blocked = true, review = true }

-- The last of what the agent said and ran, newest at the bottom, in `n` rows of width `w`.
local function talk(card, w, n)
  local out = {}
  if card.column == "blocked" then
    local asks = rex.text.wrap(card.question or card.says, w)
    local about = rex.text.wrap(card.about, w)
    for i = 1, math.min(#about, n - #asks - 1) do out[i] = { { i == n - #asks - 1 and i < #about and M.fit(about[i] .. " …", w) or about[i], M.DIM } } end
    if #out > 0 then out[#out + 1] = {} end
    for _, line in ipairs(asks) do if #out < n then out[#out + 1] = { { line, M.COLOR.blocked, true } } end end
    return out
  end
  for i = #card.feed, 1, -1 do
    local step, new = card.feed[i], {}
    if step.kind == "run" then new[1] = { { "$ ", M.AGENT[card.agent].color }, { step.text, M.DIM } }
    elseif step.kind == "out" then new[1] = { { "  " .. step.text, M.FAINT } }
    else
      local lines = rex.text.wrap(step.text, w)
      for j = 1, math.min(3, #lines) do new[j] = { { j == 3 and #lines > 3 and M.fit(lines[j] .. " …", w) or lines[j], M.INK } } end
    end
    if #out + #new > n then
      if #out == 0 and n > 0 then -- the last message is always there, if only its start
        out = { (table.unpack or unpack)(new, 1, n) }
        out[n] = { { M.fit(out[n][1][1] .. " …", w), M.INK } }
      end
      break
    end
    for j = #new, 1, -1 do table.insert(out, 1, new[j]) end
  end
  return out
end

local function change(card)
  local c, pr = card.change, card.pr
  if not c then return { { card.says or "", M.DIM } } end
  local checks = pr and pr.checks
  return { { pr and "PR #" .. pr.number .. "  " or "Fix  ", M.INK, true }, { "+" .. c.plus .. " ", M.COLOR.done }, { "−" .. c.minus .. "  ", "#f87171" },
    checks == "running" and { M.spin() .. " checks", M.COLOR.blocked } or checks == "fail" and { "✕ checks", "#f87171" } or { "✓ " .. (pr and "checks" or c.tests .. " tests"), M.COLOR.done } }
end

-- Draws a card in its rectangle. `hit(x, y, w, h, what)` is told what a click there means.
function M.draw(f, card, x, y, w, h, on, hit)
  local agent, color = M.AGENT[card.agent], M.COLOR[card.column]
  local title = "#" .. card.id .. " " .. card.title
  hit(x, y, w, h, card.run and "open" or "issue")
  if not M.WHOLE[card.column] then
    local over, bg = card.column ~= "backlog", on and M.mix(M.PANEL, "#ffffff", 0.1) or M.PANEL
    local mark = card.column == "done" and "✓ " or card.column == "cancelled" and "✕ " or ""
    M.row(f, x, y, w, bg, { { " " .. mark, color, true }, { title, over and M.DIM or M.INK, true } })
    hit(x, y, w, 1, "issue")
    if card.column == "done" and h > 1 then hit(x, y + h - 1, w, 1, "pull") end
    if h > 2 then M.row(f, x, y + 1, w, bg, { { " " .. card.about, M.FAINT } }) end
    local foot = card.column == "backlog" and card.run and { { "paused ", M.COLOR.blocked } } or card.pr and { { "PR #" .. card.pr.number .. " ↗ ", "#a78bfa", true } } or { { M.money(card.usd) .. " ", M.FAINT } }
    if h > 1 then M.row(f, x, y + h - 1, w, bg, { { over and " " .. agent.mark .. " " or " ○ ", M.FAINT }, { over and M.who(card) .. "  " .. agent.name or "unassigned", over and M.FAINT or M.DIM } }, foot) end
    return
  end
  -- A small terminal: its title bar, the issue, what the agent last did, and a line that says how it stands.
  local asks = card.column == "blocked"
  local tint = asks and color or agent.color
  local bar = on and tint or M.mix(M.PANEL, tint, asks and 0.42 or 0.24)
  local name, side = on and "#0b0d10" or (asks and "#fde68a" or tint), on and "#0b0d10" or M.DIM
  M.row(f, x, y, w, bar, { { " " .. agent.mark .. " ", name, true }, { M.who(card), name, true }, { "  " .. agent.name .. " " .. M.model(card.model), side } }, { { M.clock(card.seconds) .. " ", side } })
  M.row(f, x, y + 1, w, M.PANEL, { { " " .. title, M.INK, true } })
  hit(x, y + 1, w, 1, "issue")
  local open = on and { { "⏎ open terminal ", tint, true } } or { { M.money(card.usd) .. " ", M.FAINT } }
  local n = h - 3
  local said = talk(card, w - 3, n)
  for i = 1, n do
    local line = { { " " } }
    for _, p in ipairs(said[i] or {}) do line[#line + 1] = p end
    M.row(f, x, y + 1 + i, w, M.PANEL, line)
  end
  if asks then
    M.row(f, x, y + h - 1, w, M.PANEL, { { " " }, { card.question and " Answer " or " Message ", "#0b0d10", true, color }, { "  a", M.DIM } }, on and open or {})
    hit(x, y + h - 1, 12, 1, "message")
  elseif card.column == "review" then
    local line = change(card)
    table.insert(line, 1, { " ◆ ", color })
    M.row(f, x, y + h - 1, w, M.PANEL, line, { { " View changes › ", "#0b0d10", true, color } })
    hit(x, y + h - 1, w, 1, "pull")
  else
    local last = card.feed[#card.feed]
    local doing = card.over and "checking its fix" or not last and "starting up" or last.kind == "run" and "running a command" or "thinking"
    M.row(f, x, y + h - 1, w, M.PANEL, { { " " .. M.spin() .. " ", agent.color, true }, { doing, M.DIM } }, open)
  end
end

function M.shell(label, command, env)
  return rex.layout.block{ flavor = "com.superlogical.terminal.shell", label = label, options = { command = command, shell = "none", env = env } }
end

-- Shows the layer `known` names, or makes one of `layout`. Returns its ID.
function M.float(session, known, bounds, layout)
  for _, w in ipairs(rex.session.view{ session_id = session }.windows) do
    for _, l in ipairs(w.layers) do
      if l.kind == "floating" and known(l) then
        rex.session.set_layer_state{ session_id = session, layer_id = l.layer_id, state = "normal", focus = true }
        return l.layer_id
      end
    end
  end
  return rex.session.new_layer{ session_id = session, bounds = bounds, focus = true, layout = layout }.layer_id
end

-- The agent's own terminal, floating over the view. One a run: opened again, it is the same one. `layers` keeps which is whose.
function M.open(session, card, layers, node)
  if not card.run then return "No agent has this ticket yet." end
  layers[card.run] = M.float(session, function(l) return l.layer_id == layers[card.run] end, { 0.05, 0.06, 0.9, 0.86 }, M.shell("#" .. card.id .. " " .. card.title, { node, HERE .. "/agent.mjs", card.id }, { BACKLOG_WORK = WORK, BACKLOG_CLI = CLI }))
end

-- A ticket's pull request, floating over the view. It is a block of ours, not a terminal.
function M.pull(session, card)
  if not card.change then return "It has no pull request yet." end
  local label = card.pr and "PR #" .. card.pr.number or "Fix for #" .. card.id
  M.float(session, function(l) return l.blocks[1].label == label end, { 0.05, 0.05, 0.9, 0.89 }, rex.layout.block{ flavor = "dev.agentrun.pull", label = label, options = { session = session, ticket = card.id } })
end

function M.lead(session, node)
  M.float(session, function(l) return l.blocks[1].label == "Main agent" end, { 0.2, 0.5, 0.6, 0.46 }, M.shell("Main agent", { node, HERE .. "/lead.mjs" }, { BACKLOG_WORK = WORK, BACKLOG_CLI = CLI }))
end

return M
