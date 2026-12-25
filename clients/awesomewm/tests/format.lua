package.path = "./clients/awesomewm/?.lua;" .. package.path
local format = require("format")

assert(format.model("claude-opus-5[1m]") == "opus-5")
assert(format.model("claude-haiku-4-5-20251001") == "haiku-4-5")
assert(format.model("gpt-6.3-astra") == "gpt-6.3-astra" and format.model(nil) == "?")
assert(format.project("/code/orion/master") == "orion" and format.project("/srv/web") == "web")
assert(format.project("") == "?" and format.project("/") == "/")
assert(format.age(5) == "now" and format.age(125) == "2m" and format.age(7300) == "2h" and format.age(200000) == "2d")

local now = 1000000
local function run(id, machine, state, minutes, extra)
  local r = {
    id = id,
    installation_id = machine:lower(),
    machine = machine,
    state = state,
    freshness = "live",
    cwd = "/srv/" .. id,
    last_activity_at = (now - minutes * 60) * 1000,
    usage = { tokens = 1000, available = true, model = "claude-opus-5" },
  }
  for k, v in pairs(extra or {}) do
    r[k] = v
  end
  return r
end
local function ids(group)
  local out = {}
  for _, section in ipairs(group.sections) do
    if section.label then
      out[#out + 1] = "[" .. section.label .. "]"
    end
    for _, row in ipairs(section.rows) do
      out[#out + 1] = row.id
    end
  end
  return table.concat(out, " ")
end

local snap = {
  order = { "claude", "codex" },
  agents = {
    claude = {
      run("old", "beta", "done", 90),
      run("lost", "beta", "asking", 1, { freshness = "stale" }),
      run("new", "beta", "done", 2),
      run("work", "beta", "busy", 5, { name = "prod-watch" }),
      run("home", "Alpha", "done", 1),
      run("ask", "gamma", "asking", 3),
    },
    codex = { run("cx", "beta", "busy", 1, { usage = { available = false } }) },
  },
  cost = {
    claude = { tokens = 2e6, dollars = 3, priced = false, available = true },
    codex = { tokens = 5000, dollars = 0, priced = false, available = true },
  },
  connection = "disconnected",
  usage_complete = false,
}
local view = format.view(snap, error, now)

-- A machine that needs you leads, the rest are alphabetical; agent types share
-- a machine's group.
assert(#view.groups == 3)
assert(view.groups[1].label == "gamma" and view.groups[2].label == "Alpha" and view.groups[3].label == "beta")
local beta = view.groups[3]
assert(ids(beta) == "cx work new old lost", ids(beta))
assert(beta.sessions == "5 sessions" and beta.tokens == "4k" and view.groups[1].sessions == "1 session")
beta.rows = beta.sections[1].rows
assert(#beta.sections == 1 and beta.rows[1].window == "")
assert(beta.rows[1].tokens == "n/a" and beta.rows[1].label == "cx" and beta.rows[1].project == "")
assert(beta.rows[2].label == "prod-watch" and beta.rows[2].project == "work")
assert(beta.rows[5].status == "stale" and beta.rows[5].state == "unconfirmed")

assert(#view.today == 2 and view.today[1].label == "claude code")
assert(view.today[1].usage == "2.0M tokens · ≈ $3.00 (partial)")
assert(view.today[2].usage == "5k tokens · cost n/a")
assert(view.total == "≈ $3.00+")
assert(view.notes[1].text == "collector: disconnected" and view.notes[1].urgent and #view.notes == 2)

-- Below a machine, sessions follow their tmux session and window; the ones outside
-- tmux come first, and a tmux session that needs you leads the others.
local function placed(id, session, window, state)
  return run(id, "beta", state or "done", 5, { tmux_session = session, tmux_window = window })
end
view = format.view({
  agents = {
    claude = {
      placed("w10", "01-watch", 10, "busy"),
      placed("w2", "01-watch", 2),
      placed("ask", "9", 3, "asking"),
      placed("first", "9", 0),
      placed("split", "01-watch", 2, "busy"),
      run("bare", "beta", "done", 1),
      run("quiet", "Alpha", "done", 1),
    },
    codex = { placed("cx", "02-deploy", 1), placed("ten", "10", 1), placed("two", "2", 1), placed("web", "web", 1) },
  },
  cost = {},
}, error, now)
assert(view.groups[1].label == "beta" and view.groups[2].label == "Alpha")
assert(
  ids(view.groups[1])
    == "bare [tmux 9] first ask [01-watch] split w2 w10 [02-deploy] cx [tmux 2] two [tmux 10] ten [web] web",
  ids(view.groups[1])
)
assert(view.groups[1].sections[2].rows[1].window == "0" and view.groups[1].sections[1].rows[1].window == "")

-- Local mode: no machine names, usage looked up per session, scalar totals.
view = format.view({
  order = { "claude" },
  agents = {
    claude = { { id = "a", agent = "claude", state = "idle", updated = now - 3600, model = "claude-opus-5[1m]" } },
  },
  cost = { claude = { tokens = 0, dollars = 0, priced = true }, scanning = true },
}, function()
  return { tokens = 12 }
end, now)
assert(#view.groups == 1 and view.groups[1].label == "this machine")
assert(
  view.groups[1].rows[1].tokens == "12"
    and view.groups[1].rows[1].age == "1h"
    and view.groups[1].rows[1].model == "opus-5"
)
assert(view.total == nil and #view.notes == 1)

view = format.view({ order = {}, agents = {}, cost = {} }, error, now)
assert(#view.groups == 0 and #view.today == 0 and #view.notes == 0)
print("Popup contents verified")
