#! /usr/bin/env lua

-- Wibar indicator for running Claude Code / Codex sessions.
--
--   require("lib.ai.clients.awesomewm")({ settings = function(state, widget) ... end })
--
-- The widget reports how many agent sessions are alive, how many are blocked on
-- a decision, and how many finished a turn and are waiting for the next prompt.
-- Hovering shows today's per-agent token and dollar totals; right-clicking
-- forces a rescan.
--
-- Arguments (all optional):
--   settings(state, widget)  render callback; `state` carries total/busy/asking/
--                            done, `state.agents` grouped sessions, `state.cost`
--   widget                   textbox to drive (one is created otherwise)
--   colors                   { asking, busy, done, dim } used in the popup
--   notification_preset      font, fg, bg, position, border_color, border_width,
--                            shape and opacity of the hover popup (default: the
--                            theme's beautiful.notification_* values)
--   popup_max_width          pixel limit (default: DPI-scaled 1000, at most 80% of the screen)
--   notify_finished          cloud mode: notify when a run on another machine finishes
--                            a turn (default true); `false` disables, a table is
--                            merged into the naughty.notify arguments
--   local_installations      installation ids/machine names treated as this desktop
--                            (default: the reporter config's installation_id and
--                            the hostname)
--   claude_projects          default ~/.claude/projects
--   codex_sessions           default ~/.codex/sessions
--   cache_path               default $XDG_CACHE_HOME/awesome/ai-agents.json
--   event_dir                default $XDG_RUNTIME_DIR/ai-agents (match hook.sh)
--
-- Everything is event-driven (see sessions.lua): no timer runs, so an idle
-- desktop with idle agents costs no CPU at all.
--
-- The returned handle exposes `widget`, `state`, `update()`, `show_popup()` and
-- `hide_popup()`.

local wibox = require("wibox")
local awful = require("awful")
local naughty = require("naughty")
local gears = require("gears")

-- Sibling modules are resolved relative to wherever this library was installed,
-- so it works at lib/ai, at the top level, or anywhere else on package.path.
local base = (...):gsub("%.init$", "") .. "."
local cost = require(base .. "cost")
local sessions = require(base .. "sessions")
local finished = require(base .. "finished")
local format = require(base .. "format")
local new_popup = require(base .. "popup")

local function escape(text)
  return tostring(text or ""):gsub("&", "&amp;"):gsub("<", "&lt;"):gsub(">", "&gt;")
end

-- This desktop's own reporter identity, so its runs are not announced.
local function local_installations()
  local ids = {}
  local config = (os.getenv("XDG_CONFIG_HOME") or (os.getenv("HOME") or "") .. "/.config") .. "/ai-agents/config.json"
  local fh = io.open(config, "r")
  if fh then
    local ok, value = pcall(require(base .. "dkjson").decode, fh:read("*a"), 1, nil)
    fh:close()
    if ok and type(value) == "table" and type(value.installation_id) == "string" then
      ids[#ids + 1] = value.installation_id
    end
  end
  fh = io.open("/proc/sys/kernel/hostname", "r")
  if fh then
    ids[#ids + 1] = fh:read("*l")
    fh:close()
  end
  return ids
end

local function notify_finished(extra, run)
  local name = run.name or format.AGENT_LABEL[run.agent] or run.agent or "agent"
  naughty.notify(gears.table.crush({
    title = escape(name) .. " finished",
    text = escape((run.machine or "?") .. " / " .. format.project(run.cwd)),
  }, extra))
end

-- ── Factory ──────────────────────────────────────────────────────────────────

local function factory(args)
  args = args or {}
  local tracker = args.cloud and require(base .. "cloud")(args.cloud) or sessions

  local ai = { widget = args.widget or wibox.widget.textbox() }
  local settings = args.settings or function() end
  local colors = gears.table.crush({
    asking = "#C83F11",
    busy = "#74C7EC",
    done = "#7BC043",
    dim = "#9A9A9A",
  }, args.colors or {})

  local popup = new_popup({
    colors = colors,
    preset = args.notification_preset,
    max_width = args.popup_max_width,
    usage_of = function(s)
      return cost.for_transcript(s.transcript)
    end,
  })
  local detect = args.cloud
    and args.notify_finished ~= false
    and finished(args.local_installations or local_installations())
  local notify_args = type(args.notify_finished) == "table" and args.notify_finished or {}

  function ai.update()
    local snap = tracker.snapshot()
    snap.cost = snap.cost or cost.totals()
    ai.state = snap
    if detect then
      for _, run in ipairs(detect(snap)) do
        notify_finished(notify_args, run)
      end
    end
    settings(snap, ai.widget)
    popup.update(snap)
  end

  function ai.show_popup()
    popup.show(ai.state)
  end

  function ai.hide_popup()
    popup.hide()
  end

  ai.widget:connect_signal("mouse::enter", function()
    -- Pick up anything the directory monitor has not delivered yet.
    tracker.refresh()
    ai.update()
    ai.show_popup()
  end)
  ai.widget:connect_signal("mouse::leave", function()
    ai.hide_popup()
  end)
  ai.widget:buttons(gears.table.join(awful.button({}, 3, function()
    -- Escape hatch: re-read every transcript touched today, in case a hook was
    -- ever missed.
    if not args.cloud then
      cost.discover()
    end
    tracker.refresh()
    ai.update()
  end)))

  tracker.subscribe(ai.update)
  if not args.cloud then
    cost.subscribe(ai.update)
    cost.configure(args)
    sessions.configure(args)
    cost.init()
  end
  tracker.start()
  ai.update()
  function ai.stop()
    ai.hide_popup()
    if tracker.stop then
      tracker.stop()
    end
  end

  return ai
end

return factory
