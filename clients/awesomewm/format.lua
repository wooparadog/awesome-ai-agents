-- What the popup says, without any widgets: labels, numbers, and the snapshot
-- flattened into groups of rows. popup.lua decides what it looks like.

local format = {}

format.AGENT_LABEL = { claude = "claude code", codex = "codex" }
format.STATE_LABEL = { asking = "needs you", busy = "working", done = "done", idle = "idle" }
-- Whatever is blocked on you comes first.
local STATE_RANK = { asking = 1, busy = 2, done = 3, idle = 4 }
-- Directory names that say nothing about the project: the parent does.
local GENERIC_DIR = {
  master = true,
  main = true,
  dev = true,
  develop = true,
  trunk = true,
  src = true,
  ["-repo"] = true,
}

function format.tokens(n)
  n = n or 0
  if n >= 1e6 then
    return string.format("%.1fM", n / 1e6)
  elseif n >= 1e3 then
    return string.format("%.0fk", n / 1e3)
  end
  return string.format("%d", n)
end

function format.dollars(agg)
  if agg and agg.available == false then
    return "usage n/a"
  end
  if not agg or agg.dollars == 0 then
    return agg and not agg.priced and "cost n/a" or "$0.00"
  end
  return string.format(
    "%s$%.2f%s",
    agg.estimated == false and "" or "≈ ",
    agg.dollars,
    agg.priced and "" or " (partial)"
  )
end

function format.project(cwd)
  if not cwd or cwd == "" then
    return "?"
  end
  local parts = {}
  for part in cwd:gmatch("[^/]+") do
    parts[#parts + 1] = part
  end
  local last = parts[#parts]
  if not last then
    return "/"
  end
  local parent = parts[#parts - 1]
  -- A checkout folder such as "orion/master" is known by its project alone.
  if parent and GENERIC_DIR[last] then
    return parent
  end
  -- ".repo" says nothing about which project it belongs to, but it is not the
  -- project folder itself either, so keep both.
  if parent and last:sub(1, 1) == "." then
    return parent .. "/" .. last
  end
  return last
end

-- Claude Code's configured model can carry a variant suffix ("claude-opus-5[1m]")
-- that transcripts never record. Strip it so the fallback and the transcript
-- render the same id instead of the column changing after the first turn. The
-- vendor prefix and release date only take up space.
function format.model(id)
  if not id then
    return "?"
  end
  return (id:gsub("%b[]", ""):gsub("^claude%-", ""):gsub("%-%d%d%d%d%d%d%d%d$", ""))
end

function format.age(seconds)
  if not seconds then
    return ""
  end
  if seconds < 60 then
    return "now"
  elseif seconds < 3600 then
    return string.format("%dm", math.floor(seconds / 60))
  elseif seconds < 86400 then
    return string.format("%dh", math.floor(seconds / 3600))
  end
  return string.format("%dd", math.floor(seconds / 86400))
end

-- Seconds since the epoch: the collector reports milliseconds, local sessions
-- keep os.time().
local function last_activity(s)
  return s.last_activity_at and s.last_activity_at / 1000 or s.updated
end

local function row(s, usage, now)
  local at = last_activity(s)
  local named = s.name ~= nil and s.name ~= ""
  local unconfirmed = s.freshness and s.freshness ~= "live"
  return {
    state = unconfirmed and "unconfirmed" or s.state,
    status = unconfirmed and s.freshness or format.STATE_LABEL[s.state] or s.state or "?",
    -- A name set with /rename tells sessions of one project apart. Without one,
    -- the project itself is the best label, and is not repeated.
    label = named and s.name or format.project(s.cwd),
    project = named and format.project(s.cwd) or "",
    named = named,
    window = s.tmux_window and tostring(math.floor(s.tmux_window)) or "",
    -- The transcript wins. A hook payload's `model` is the model the session
    -- *started* with and never changes, so a session that switched keeps
    -- reporting the old one for the rest of its life; the transcript records
    -- what each turn actually ran. The payload is only a fallback, for a
    -- session that has not completed a turn yet.
    model = format.model(usage.model or s.model),
    tokens = usage.available == false and "n/a" or format.tokens(usage.tokens),
    used = usage.available ~= false and usage.tokens or 0,
    age = format.age(at and math.max(0, math.floor(now - at))),
    rank = unconfirmed and 5 or STATE_RANK[s.state] or 5,
    at = at or 0,
    id = tostring(s.id or ""),
    tmux = s.tmux_session and s.tmux_session ~= "" and s.tmux_session or nil,
  }
end

local function by_urgency(a, b)
  if a.rank ~= b.rank then
    return a.rank < b.rank
  elseif a.at ~= b.at then
    return a.at > b.at
  end
  return a.id < b.id
end

-- The order of the windows in tmux.
local function by_window(a, b)
  local a_window, b_window = tonumber(a.window) or 0, tonumber(b.window) or 0
  if a_window ~= b_window then
    return a_window < b_window
  end
  return by_urgency(a, b)
end

-- Machines and tmux sessions keep an alphabetical order so they do not jump around
-- while agents work; only one that is blocked on you moves to the top.
local function by_label(a, b)
  if a.asks ~= b.asks then
    return a.asks
  end
  local a_order, b_order = a.order or a.label:lower(), b.order or b.label:lower()
  if a_order ~= b_order then
    return a_order < b_order
  end
  return a.key < b.key
end

-- Splits the rows of a machine by tmux session. Rows outside tmux come first, as
-- below a tmux session they would seem to belong to it.
local function sections(rows)
  local outside, named, by_name = { rows = {} }, {}, {}
  for _, r in ipairs(rows) do
    local section = outside
    if r.tmux then
      section = by_name[r.tmux]
      if not section then
        section = { key = r.tmux, label = r.tmux, rows = {}, asks = false }
        -- tmux numbers a session that got no name; a bare number says nothing.
        if r.tmux:match("^%d+$") then
          section.label = "tmux " .. r.tmux
          section.order = string.format("tmux %20s", r.tmux)
        end
        by_name[r.tmux] = section
        named[#named + 1] = section
      end
      section.asks = section.asks or r.rank == 1
    end
    section.rows[#section.rows + 1] = r
  end
  table.sort(outside.rows, by_urgency)
  for _, section in ipairs(named) do
    table.sort(section.rows, by_window)
  end
  table.sort(named, by_label)
  if #outside.rows > 0 then
    table.insert(named, 1, outside)
  end
  return named
end

-- One group of session rows per machine.
local function machines(snap, usage_of, now)
  local groups, by_key = {}, {}
  for _, runs in pairs(snap.agents or {}) do
    for _, s in ipairs(runs) do
      local key = tostring(s.installation_id or s.machine or "")
      local group = by_key[key]
      if not group then
        -- Local mode does not name the machine: there is only this one.
        group = { key = key, label = s.machine or "this machine", rows = {}, used = 0, asks = false }
        by_key[key] = group
        groups[#groups + 1] = group
      end
      local r = row(s, s.usage or usage_of(s), now)
      group.rows[#group.rows + 1] = r
      group.used = group.used + (r.used or 0)
      group.asks = group.asks or r.rank == 1
    end
  end
  for _, group in ipairs(groups) do
    group.sections = sections(group.rows)
    group.sessions = string.format("%d session%s", #group.rows, #group.rows == 1 and "" or "s")
    group.tokens = format.tokens(group.used)
  end
  table.sort(groups, by_label)
  return groups
end

-- { groups = { { label, sessions, tokens, rows, sections } },
--   today = { { label, usage } }, total, notes = { { text, urgent } } }
--
-- A machine's `sections` hold its rows in display order: { label, rows } per tmux
-- session, without a label for sessions outside tmux.
-- Groups cover the sessions open now; `today` covers everything that ran since
-- the reporting day began, including sessions that have ended.
-- `usage_of(session)` supplies usage for sessions that do not carry their own.
function format.view(snap, usage_of, now)
  local totals = snap.cost or {}
  local view = { groups = machines(snap, usage_of, now or os.time()), today = {}, notes = {} }

  local agents = {}
  for agent, agg in pairs(totals) do
    if type(agg) == "table" and ((agg.tokens or 0) > 0 or #((snap.agents or {})[agent] or {}) > 0) then
      agents[#agents + 1] = agent
    end
  end
  table.sort(agents)

  local grand, priced = 0, true
  for _, agent in ipairs(agents) do
    local agg = totals[agent]
    local usage = string.format("%s tokens · %s", format.tokens(agg.tokens), format.dollars(agg))
    if agent == "codex" and agg.rate_limit then
      usage = usage .. string.format(" · weekly limit %d%%", math.floor(agg.rate_limit + 0.5))
    end
    view.today[#view.today + 1] = { label = format.AGENT_LABEL[agent] or agent, usage = usage }
    grand = grand + (agg.dollars or 0)
    priced = priced and agg.priced
  end

  if grand > 0 then
    view.total = string.format("≈ $%.2f%s", grand, priced and "" or "+")
  end
  if totals.scanning then
    view.notes[#view.notes + 1] = { text = "still reading today's transcripts…" }
  end
  if snap.connection and snap.connection ~= "connected" then
    view.notes[#view.notes + 1] = { text = "collector: " .. snap.connection, urgent = true }
  end
  if snap.usage_complete == false then
    view.notes[#view.notes + 1] = { text = "usage coverage incomplete" }
  end
  return view
end

return format
