-- A ticket's card, whatever the view: read the board, draw a card, open its agent. board.lua arranges them in columns.
local WORK, HERE, CLI = os.getenv("BACKLOG_WORK"), os.getenv("BACKLOG_DIR"), os.getenv("BACKLOG_CLI")
local M = {}
local style = rex.tui.style
M.AGENT = { claude = "#e08a6b", codex = "#a78bfa", pi = "#f472b6" }
M.COLOR = { backlog = "#6b7280", working = "#60a5fa", blocked = "#fbbf24", review = "#22d3ee", done = "#34d399", cancelled = "#6b7280" }
local bold, dim = style{ bold = true }, style{ fg = "#6b7280" }

function M.plan()
  local file = assert(io.open(WORK .. "/board.json", "r"), "run node board.mjs first")
  local text = file:read("*a")
  file:close()
  return rex.json.decode(text)
end

-- What the board answers, or nil. The token is in a file curl reads, never in its arguments.
function M.http(plan, path, body)
  local argv = { "curl", "-sf", "-m", "5", "-H", "@" .. WORK .. "/header", plan.url .. path }
  if body then argv[#argv + 1] = "-d"; argv[#argv + 1] = rex.json.encode(body) end
  local r = rex.exec(argv)
  if r.code ~= 0 or not r.stdout or r.stdout == "" then return nil end
  return rex.json.decode(r.stdout)
end

local function lines(card, w)
  if card.column == "backlog" and not card.run then return {} end
  if card.column == "blocked" then return rex.text.wrap(card.says, w) end -- a question is shown whole
  return { card.column == "done" and "✓ " .. card.says or card.says }
end

-- Draws a card and returns the row after it. `tight` lets the next card's top edge close this one.
function M.draw(f, card, x, y, w, on, tight)
  local color = style{ fg = M.COLOR[card.column] }
  local edge = on and style{ fg = "#ffffff", bold = true } or color
  local h, v = on and "━" or "─", edge(on and "┃" or "│")
  local function fit(s) return rex.text.pad(rex.text.truncate(s, w - 4), w - 4) end
  local over = card.column == "done" or card.column == "cancelled"
  f:print(x, y, edge((on and "┏" or "┌") .. h:rep(w - 2) .. (on and "┓" or "┐")))
  f:print(x + 2, y, " ", (over and dim or style{ fg = M.AGENT[card.agent], bold = true })("● " .. card.agent), " ")
  f:print(x, y + 1, v, " ", (over and dim or bold)(fit("#" .. card.id .. " " .. card.title)), " ", v)
  local says = lines(card, w - 4)
  for i, line in ipairs(says) do f:print(x, y + 1 + i, v, " ", color(fit(line)), " ", v) end
  y = y + 2 + #says
  f:print(x, y, edge((on and "┗" or "└") .. h:rep(w - 2) .. (on and "┛" or "┘")))
  return tight and y or y + 1
end

function M.height(card, w, tight) return (tight and 2 or 3) + #lines(card, w - 4) end

function M.shell(label, command)
  return rex.layout.block{ flavor = "com.superlogical.terminal.shell", label = label, options = { command = command, shell = "none" } }
end

-- The agent's own terminal, over the view and not over the main agent. One a run: opened again, it is the same one. `layers` keeps which is whose.
function M.open(session, card, layers, node)
  if not card.run then return "No agent has this ticket yet." end
  for _, w in ipairs(rex.session.view{ session_id = session }.windows) do
    for _, l in ipairs(w.layers) do
      if l.layer_id == layers[card.run] then
        rex.session.set_layer_state{ session_id = session, layer_id = l.layer_id, state = "normal", focus = true }
        return
      end
    end
  end
  -- Pi's terminal does not open on a run yet, and a finished run takes none: both show the run as it went.
  local command = (card.agent == "pi" or card.over) and { node, HERE .. "/follow.mjs", card.run } or { CLI, card.agent, "--run", card.run }
  layers[card.run] = rex.session.new_layer{ session_id = session, bounds = { 0, 0, 1, 0.64 }, focus = true, layout = M.shell("#" .. card.id .. " " .. card.title, command) }.layer_id
end

return M
