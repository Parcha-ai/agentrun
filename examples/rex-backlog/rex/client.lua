-- The board, as the Rex blocks ask it.
local M = {}
local WORK = os.getenv("BACKLOG_WORK")

local function read(path)
  local file = assert(io.open(path, "r"), "start the board first: npm start -- OWNER/REPOSITORY")
  local text = file:read("*a")
  file:close()
  return text
end

M.setup = rex.json.decode(read(WORK .. "/board.json"))

-- Asks the board: a GET, or a POST when there is a body. Returns nil and why when it refused.
-- curl reads the key from a file, so it is never in a process's arguments.
function M.ask(path, body)
  local argv = { "curl", "-s", "-m", "60", "-H", "@" .. WORK .. "/header", M.setup.url .. path }
  if body then
    argv[#argv + 1] = "-d"
    argv[#argv + 1] = rex.json.encode(body)
  end
  local result = rex.exec(argv)
  if result.code ~= 0 or not result.stdout or result.stdout == "" then
    return nil, "The board is not answering."
  end
  local answer = rex.json.decode(result.stdout)
  if answer.error then return nil, answer.error end
  return answer
end

return M
