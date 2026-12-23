-- The Rex config of this example: three views of one team, and the keys to reach them.
local HERE = rex.fs.script_dir()
local ROOT = HERE .. "/.."
local WORK = os.getenv("BACKLOG_WORK") or ROOT .. "/.work"
local TERMINAL = "com.superlogical.terminal.shell"
local WIDE = { 0.05, 0.05, 0.9, 0.89 } -- left, top, width and height, as parts of the window
local LOW = { 0.2, 0.5, 0.6, 0.46 }

rex.plugin{ name = "backlog", module = "board", env = { BACKLOG_DIR = ROOT, BACKLOG_WORK = WORK } }

local function call(ctx, method, input)
  input.session_id = ctx.session_id
  return rex.call("session." .. method, input)
end

local function setup()
  return rex.json.decode(rex.fs.read(WORK .. "/board.json"))
end

-- A terminal that runs one of the example's programs.
local function pane(ctx, label, script, ...)
  local env = { BACKLOG_WORK = WORK, BACKLOG_SESSION = ctx.session_id, REX_SERVER = os.getenv("REX_SERVER") }
  local command = { setup().node, ROOT .. script, ... }
  return rex.layout.block{
    flavor = TERMINAL,
    label = label,
    options = { command = command, shell = "none", env = env },
  }
end

local function find_window(ctx, matches)
  for _, window in ipairs(call(ctx, "view", {}).windows) do
    if matches(window) then return window end
  end
end

local function active_window(ctx)
  local active = call(ctx, "view", {}).active_window_id
  return find_window(ctx, function(window) return window.window_id == active end)
end

local function window_named(ctx, label)
  return find_window(ctx, function(window) return window.label == label end)
end

-- Goes to the window with this label, or makes it.
local function show(ctx, label, layout)
  local window = window_named(ctx, label)
  if window then
    call(ctx, "focus_window", { window_id = window.window_id })
  else
    call(ctx, "new_window", { window_label = label, layout = layout() })
  end
end

-- ---- The views

local function timeline(ctx)
  show(ctx, "Timeline", function() return pane(ctx, "Timeline", "/feed/main.mjs") end)
end

-- What `npm start` runs. The window its session began with has a shell nobody needs.
local function open_backlog(ctx)
  local first = window_named(ctx, "Start")
  timeline(ctx)
  if first then call(ctx, "close_window", { window_id = first.window_id }) end
end

local function issues(ctx)
  show(ctx, "Issues", function()
    return rex.layout.block{ flavor = "dev.agentrun.backlog", options = { session = ctx.session_id } }
  end)
end

-- Splits the space evenly between blocks[first] to blocks[last].
local function split(direction, blocks, first, last)
  if first == last then return blocks[first] end
  return {
    split = {
      direction = direction,
      ratio = 1 / (last - first + 1),
      before = blocks[first],
      after = split(direction, blocks, first + 1, last),
    },
  }
end

-- Every agent's terminal at once, the main agent's down the left. Asked for from inside, it is laid out afresh.
local function grid(ctx)
  local old = window_named(ctx, "Grid")
  if old and old.window_id ~= active_window(ctx).window_id then
    return call(ctx, "focus_window", { window_id = old.window_id })
  end

  local curl = { "curl", "-sf", "-m", "5", "-H", "@" .. WORK .. "/header", setup().url .. "/board" }
  local board = rex.json.decode(rex.exec(curl).stdout)
  local agents = {}
  for _, card in ipairs(board.cards) do
    if card.column ~= "cancelled" then
      local label = card.run and card.who.name .. " #" .. card.id .. " " .. card.title or card.who.name
      agents[#agents + 1] = pane(ctx, label, "/panes/agent.mjs", card.id)
    end
  end

  local columns = { pane(ctx, "Main agent", "/panes/lead.mjs") }
  local rows = math.max(1, math.floor(math.sqrt(#agents)))
  for first = 1, #agents, rows do
    columns[#columns + 1] = split("vertical", agents, first, math.min(#agents, first + rows - 1))
  end
  call(ctx, "new_window", { window_label = "Grid", layout = split("horizontal", columns, 1, #columns) })
  if old then call(ctx, "close_window", { window_id = old.window_id }) end
end

-- ---- What floats over a view

local function floating(ctx)
  local layers = {}
  for _, layer in ipairs(active_window(ctx).layers) do
    if layer.kind == "floating" then layers[#layers + 1] = layer end
  end
  return layers
end

local function put_away(ctx, layer)
  call(ctx, "set_layer_state", { layer_id = layer.layer_id, state = "minimized" })
end

-- The main agent. Asked for again it is put away, and goes on.
local function lead(ctx)
  for _, layer in ipairs(floating(ctx)) do
    if layer.blocks[1].label == "Main agent" then
      if layer.state ~= "minimized" then return put_away(ctx, layer) end
      return call(ctx, "set_layer_state", { layer_id = layer.layer_id, state = "normal", focus = true })
    end
  end
  local layout = pane(ctx, "Main agent", "/panes/lead.mjs")
  call(ctx, "new_layer", { bounds = LOW, focus = true, layout = layout })
end

local function back(ctx)
  for _, layer in ipairs(floating(ctx)) do
    if layer.state ~= "minimized" then put_away(ctx, layer) end
  end
end

-- The pull request of the agent whose pane you are in.
local function pull(ctx)
  local window = active_window(ctx)
  for _, layer in ipairs(window.layers) do
    for _, block in ipairs(layer.blocks) do
      local ticket = block.block_id == window.focused_block_id and (block.label or ""):match("#(%d+) ")
      if ticket then
        local layout = rex.layout.block{
          flavor = "dev.agentrun.pull",
          label = "Pull request for #" .. ticket,
          options = { session = ctx.session_id, ticket = ticket },
        }
        return call(ctx, "new_layer", { bounds = WIDE, focus = true, layout = layout })
      end
    end
  end
end

local function action(name, key, title, run)
  rex.action{ name = name, title = title, run = run }
  if key then rex.bind(key, name) end
end

action("backlog", nil, "Open the backlog", open_backlog)
action("backlog_timeline", "alt+1", "Agents: timeline", timeline)
action("backlog_issues", "alt+2", "Agents: issue board", issues)
action("backlog_grid", "alt+3", "Agents: grid", grid)
action("backlog_lead", "alt+m", "Talk to the main agent", lead)
action("backlog_board", "alt+b", "Back to the view", back)
action("backlog_pull", "alt+p", "See this agent's pull request", pull)
