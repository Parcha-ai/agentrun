-- A Rex config for the example alone: rex server run --config examples/rex-backlog/init.lua (see README.md).
-- One orchestrator, many workers, three views of them: the timeline, the issue board and a grid of terminals.
local here = rex.fs.script_dir()
local work = os.getenv("BACKLOG_WORK") or here .. "/.work"
local cli = os.getenv("BACKLOG_CLI") or "agentrun"
local TERMINAL = "com.superlogical.terminal.shell"

rex.plugin{ name = "backlog", module = "board", env = { BACKLOG_DIR = here, BACKLOG_WORK = work, BACKLOG_CLI = cli, BACKLOG_REX = os.getenv("BACKLOG_REX") } }

local function call(ctx, method, input) input.session_id = ctx.session_id; return rex.call("session." .. method, input) end
local function plan() return rex.json.decode(rex.fs.read(work .. "/board.json")) end
local function pane(ctx, label, command)
  return rex.layout.block{ flavor = TERMINAL, label = label, options = { command = command, shell = "none", env = { BACKLOG_WORK = work, BACKLOG_CLI = cli, BACKLOG_SESSION = ctx.session_id, BACKLOG_REX = os.getenv("BACKLOG_REX"), REX_SERVER = os.getenv("REX_SERVER") } } }
end
local function windows(ctx) local v = call(ctx, "view", {}); return v.windows, v.active_window_id end

local function floating(ctx)
  local found, all, active = {}, windows(ctx)
  for _, w in ipairs(all) do
    if w.window_id == active then
      for _, l in ipairs(w.layers) do if l.kind == "floating" then found[#found + 1] = l end end
    end
  end
  return found
end
local function set(ctx, layer, state) call(ctx, "set_layer_state", { layer_id = layer.layer_id, state = state, focus = state == "normal" or nil }) end

-- The main agent, floating over the view you are in. Again puts it away; it goes on.
local function lead(ctx)
  for _, l in ipairs(floating(ctx)) do
    if l.blocks[1].label == "Main agent" then return set(ctx, l, l.state == "minimized" and "normal" or "minimized") end
  end
  call(ctx, "new_layer", { bounds = { 0.2, 0.5, 0.6, 0.46 }, focus = true, layout = pane(ctx, "Main agent", { plan().node, here .. "/lead.mjs" }) })
end
rex.action{ name = "backlog_lead", title = "Talk to the main agent", run = lead }
rex.bind("alt+m", "backlog_lead")

-- Puts everything that floats away, the main agent too. Their terminals, and their runs, go on.
rex.action{ name = "backlog_board", title = "Back to the view", run = function(ctx)
  for _, l in ipairs(floating(ctx)) do if l.state ~= "minimized" then set(ctx, l, "minimized") end end
end }
rex.bind("alt+b", "backlog_board")

-- The pull request of the agent whose pane you are in.
rex.action{ name = "backlog_pull", title = "See this agent's pull request", run = function(ctx)
  local view = call(ctx, "view", {})
  for _, w in ipairs(view.windows) do
    if w.window_id == view.active_window_id then
      for _, l in ipairs(w.layers) do
        for _, b in ipairs(l.blocks) do
          local id = b.block_id == w.focused_block_id and (b.label or ""):match("#(%d+) ")
          if id then return call(ctx, "new_layer", { bounds = { 0.05, 0.05, 0.9, 0.89 }, focus = true, layout = rex.layout.block{ flavor = "dev.agentrun.pull", label = "Pull request", options = { session = ctx.session_id, ticket = id } } }) end
        end
      end
    end
  end
end }
rex.bind("alt+p", "backlog_pull")

local function window(ctx, label)
  for _, w in ipairs((windows(ctx))) do if w.label == label then return w end end
end
-- Shows the window with this label, and makes it first when there is none.
local function show(ctx, label, layout)
  local w = window(ctx, label)
  if w then return call(ctx, "focus_window", { window_id = w.window_id }) end
  call(ctx, "new_window", { window_label = label, layout = layout() })
end

local function timeline(ctx) show(ctx, "Timeline", function() return pane(ctx, "Timeline", { plan().node, here .. "/feed.mjs" }) end) end
local function issues(ctx) show(ctx, "Issues", function() return rex.layout.block{ flavor = "dev.agentrun.backlog", options = { session = ctx.session_id } } end) end

-- Every agent's terminal at once, the main agent's down the left. It stays as it is while
-- you are away; asked for again from inside it, or when an agent has joined or left, it is laid out afresh.
local function split(direction, list, first, last)
  if first == last then return list[first] end
  return { split = { direction = direction, ratio = 1 / (last - first + 1), before = list[first], after = split(direction, list, first + 1, last) } }
end
local function grid(ctx)
  local shop, old, cells, columns = plan(), window(ctx, "Grid"), {}, {}
  local board = rex.json.decode(rex.exec{ "curl", "-sf", "-m", "5", "-H", "@" .. work .. "/header", shop.url .. "/board" }.stdout)
  for _, c in ipairs(board.cards) do
    if c.column ~= "cancelled" or c.run then -- an agent with no ticket yet has a pane that waits for one
      cells[#cells + 1] = pane(ctx, c.run and c.who.name .. " #" .. c.id .. " " .. c.title or c.who.name, { shop.node, here .. "/agent.mjs", c.id })
    end
  end
  if old then
    local panes, _, active = 0, windows(ctx)
    for _, l in ipairs(old.layers) do if l.kind ~= "floating" then panes = panes + #l.blocks end end
    if active ~= old.window_id and panes == #cells + 1 then return call(ctx, "focus_window", { window_id = old.window_id }) end
  end
  columns[1] = pane(ctx, "Main agent", { shop.node, here .. "/lead.mjs" })
  local tall = math.max(1, math.floor(math.sqrt(#cells)))
  for i = 1, #cells, tall do columns[#columns + 1] = split("vertical", cells, i, math.min(#cells, i + tall - 1)) end
  call(ctx, "new_window", { window_label = "Grid", layout = split("horizontal", columns, 1, #columns) })
  if old then call(ctx, "close_window", { window_id = old.window_id }) end
end

rex.action{ name = "backlog_timeline", title = "Agents: timeline", run = timeline }
rex.action{ name = "backlog_issues", title = "Agents: issue board", run = issues }
rex.action{ name = "backlog_grid", title = "Agents: grid", run = grid }
rex.bind("alt+1", "backlog_timeline")
rex.bind("alt+2", "backlog_issues")
rex.bind("alt+3", "backlog_grid")
rex.action{ name = "backlog", title = "Open the backlog", run = timeline }
