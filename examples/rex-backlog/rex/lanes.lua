-- Where every lane and card of the issue board goes. An empty lane folds to its name, and the busy ones
-- take the room, so agents at work show side by side.
local card = require("card")
local M = {}

M.TOP, M.FOOT = 10, 4 -- rows above and below the lanes
local FOLDED, GAP = 11, 2 -- columns of an empty lane, and between lanes
local ORDER = { "backlog", "working", "blocked", "review", "done", "cancelled" }

-- How a lane shares the room. `least` and `most` are the columns of a card, `share` its part of what is left
-- over, `rows` the most a card has, and `fits` and `reads` the rows it needs to be there and to be read.
local WHOLE = { least = 36, most = 74, share = 3, rows = 11, fits = 5, reads = 9 }
local SLIP = { least = 27, most = 40, share = 1, rows = 2, fits = 2, reads = 0 }

local function cards_in(cards, column)
  local found = {}
  for _, it in ipairs(cards) do
    if it.column == column then found[#found + 1] = it end
  end
  return found
end

-- The rows each card of a lane can have, without the one between cards.
local function rows_each(lane, room)
  return math.floor(room / math.ceil(#lane.cards / lane.across)) - 1
end

local function columns_used(open)
  local used = 0
  for _, lane in ipairs(open) do used = used + lane.across * (lane.size.least + GAP) end
  return used
end

-- Puts more cards side by side in the fullest lanes, until each has the rows it `needs` or no room is left.
local function widen(open, width, room, needs)
  while true do
    local fullest
    for _, lane in ipairs(open) do
      local cramped = lane.across < #lane.cards and rows_each(lane, room) < lane.size[needs]
      local fits = columns_used(open) + lane.size.least + GAP <= width
      if cramped and fits and (not fullest or rows_each(lane, room) < rows_each(fullest, room)) then
        fullest = lane
      end
    end
    if not fullest then return end
    fullest.across = fullest.across + 1
  end
end

-- The first card a lane shows, moved by whole rows so that the selected card is in view.
local function scrolled(lane, first, selected)
  for i, it in ipairs(lane.cards) do
    if it.id == selected then
      if i <= first then
        first = math.floor((i - 1) / lane.across) * lane.across
      elseif i > first + lane.shows then
        first = math.ceil((i - lane.shows) / lane.across) * lane.across
      end
    end
  end
  local last = math.ceil((#lane.cards - lane.shows) / lane.across) * lane.across
  return math.max(0, math.min(first, last))
end

-- Lays out `cards` in a view this wide and tall. Returns the rectangle of each card in view, by ID, and the
-- lanes from left to right. `first` holds what each lane has scrolled to, and is kept up to date.
function M.layout(cards, view)
  local room = view.height - M.TOP - M.FOOT + 1
  local width = view.width - 4 + GAP
  local lanes, open = {}, {}
  for _, column in ipairs(ORDER) do
    local lane = { column = column, cards = cards_in(cards, column), across = 1 }
    lane.size = card.WHOLE[column] and WHOLE or SLIP
    if #lane.cards > 0 then
      open[#open + 1] = lane
      lanes[#lanes + 1] = lane
    elseif not view.filtered then
      width = width - FOLDED - GAP
      lanes[#lanes + 1] = lane
    end
  end
  widen(open, width, room, "fits")
  widen(open, width, room, "reads")

  local shares = 0
  for _, lane in ipairs(open) do shares = shares + lane.size.share * lane.across end
  local spare = width - columns_used(open)

  local at, x = {}, 3
  for _, lane in ipairs(lanes) do
    lane.x, lane.width = x, FOLDED
    if #lane.cards > 0 then
      local size = lane.size
      local w = math.min(size.most, size.least + math.floor(spare * size.share / shares))
      w = math.max(8, w)
      local h = math.max(1, math.min(size.rows, rows_each(lane, room)))
      lane.width = lane.across * (w + GAP) - GAP
      lane.shows = math.max(1, math.floor((room + 1) / (h + 1))) * lane.across
      lane.first = scrolled(lane, view.first[lane.column] or 0, view.selected)
      view.first[lane.column] = lane.first
      for i = 1, math.min(lane.shows, #lane.cards - lane.first) do
        local column = (i - 1) % lane.across
        local row = math.floor((i - 1) / lane.across)
        at[lane.cards[lane.first + i].id] =
          { x = x + column * (w + GAP), y = M.TOP + row * (h + 1), w = w, h = h }
      end
    end
    x = x + lane.width + GAP
  end
  return at, lanes
end

-- The card to select when moving by `dx` or `dy` from the selected one.
function M.next(at, lanes, selected, dx, dy)
  if dy ~= 0 then
    -- Up and down stay in the lane, also past what is in view.
    for _, lane in ipairs(lanes) do
      for i, it in ipairs(lane.cards) do
        if it.id == selected then
          local to = lane.cards[i + dy * lane.across]
          return to and to.id or selected
        end
      end
    end
  end

  -- Sideways it is the nearest card ahead.
  local from = at[selected]
  if not from then return selected or next(at) end
  local best, nearest = selected, math.huge
  for id, to in pairs(at) do
    local ahead = (to.x - from.x) * dx
    local far = ahead + math.abs(to.y - from.y) * 3
    if ahead > 0 and far < nearest then best, nearest = id, far end
  end
  return best
end

return M
