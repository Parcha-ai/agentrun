-- Opens terminals and pull requests over the view you are in. A layer that was put away comes back as it was.
local client = require("client")
local M = {}

local PANES = os.getenv("BACKLOG_DIR") .. "/panes/"
local TERMINAL = "com.superlogical.terminal.shell"
local WIDE = { 0.05, 0.05, 0.9, 0.89 } -- left, top, width and height, as parts of the window
local LOW = { 0.2, 0.5, 0.6, 0.46 }

local function float(session, label, bounds, block)
  for _, window in ipairs(rex.session.view{ session_id = session }.windows) do
    for _, layer in ipairs(window.layers) do
      if layer.kind == "floating" and layer.blocks[1].label == label then
        rex.session.set_layer_state{
          session_id = session, layer_id = layer.layer_id, state = "normal", focus = true,
        }
        return
      end
    end
  end
  block.label = label
  rex.session.new_layer{
    session_id = session, bounds = bounds, focus = true, layout = rex.layout.block(block),
  }
end

local function terminal(command)
  return {
    flavor = TERMINAL,
    options = { command = command, shell = "none", env = { BACKLOG_WORK = os.getenv("BACKLOG_WORK") } },
  }
end

-- The agent's own terminal.
function M.agent(session, ticket, title)
  local command = { client.setup.node, PANES .. "agent.mjs", ticket }
  float(session, "#" .. ticket .. " " .. title, WIDE, terminal(command))
end

function M.lead(session)
  float(session, "Main agent", LOW, terminal({ client.setup.node, PANES .. "lead.mjs" }))
end

function M.pull(session, ticket)
  float(session, "Pull request for #" .. ticket, WIDE, {
    flavor = "dev.agentrun.pull",
    options = { session = session, ticket = ticket },
  })
end

return M
