# AwesomeWM client

A wibar viewer for the AI Agent Collector. Hover for the sessions on each machine
and today's usage per agent; right-click to refresh. Requires AwesomeWM, Lua with `lgi`,
and the libsoup 3 introspection package (`Soup-3.0`) for cloud access.

![AwesomeWM indicator and popup](assets/screenshot.png)

## Connect to a collector

Install the repository under your AwesomeWM configuration, for example as `lib/ai`:

```sh
cd ~/.config/awesome
git submodule add https://github.com/wooparadog/awesome-ai-agents.git lib/ai
```

[Set up the collector](../../collector/README.md) and provision a **read token**
for this viewer. Reporting agents are configured separately through the
[shell reporter](../../reporters/shell/README.md); a viewing desktop need not run it.

```lua
local ai_agents = require("lib.ai.clients.awesomewm")
local ai = ai_agents({
  cloud = {
    url = "https://your-collector.example",
    token_file = "/home/you/.config/ai-agents/read.token",
  },
  settings = function(state, widget)
    local text = "AI " .. state.total
    if state.asking > 0 then text = text .. " ?" .. state.asking end
    if state.done > 0 then text = text .. " ✓" .. state.done end
    if (state.stale or 0) > 0 then text = text .. " stale:" .. state.stale end
    if (state.unverified or 0) > 0 then text = text .. " unverified:" .. state.unverified end
    if state.connection ~= "connected" then text = text .. " offline" end
    widget:set_text(text)
  end,
})
-- Add ai.widget to your wibar.
```

Cloud mode receives hibernating WebSocket invalidations, acknowledges snapshot
revisions, and recovers by refreshing after reconnecting. There is no routine
snapshot polling. The last snapshot remains visible during an outage, with the
connection marked accordingly. Presence expiry is also applied locally so stale
sessions are not counted as confirmed live while the collector is unreachable.

`total`, `busy`, `asking`, and `done` count runs with recent process observations.
Stale and unverified runs remain in the popup with machine/project labels. Missing
usage appears as unavailable. The server supplies accounting and reporting-day
boundaries. The handle exposes `widget`, `state`, `update()`, `show_popup()`,
`hide_popup()`, and `stop()`; call `stop()` when removing a cloud widget.

| Option | Purpose |
| --- | --- |
| `cloud.url`, `cloud.token_file` | Collector URL and private read credential |
| `settings(state, widget)` | Render the wibar label |
| `widget` | Existing widget; defaults to a textbox |
| `colors` | Popup colors: `asking`, `busy`, `done`, `dim` |
| `notification_preset` | Popup `font`, `fg`, `bg`, `position`, `border_color`, `border_width`, `shape`, and `opacity`; each defaults to the theme's notification style |
| `notify_finished` | Notify when a live run on another machine goes from busy to done (default `true`; `false` disables; a table is merged into the `naughty.notify` arguments, e.g. `{ app_name = "awesome" }`) |
| `local_installations` | Installation IDs or machine names treated as this desktop and never announced; defaults to the reporter config's `installation_id` and the hostname |
| `popup_max_width` | Maximum popup width in pixels; defaults to DPI-scaled 1,000 and is capped at 80% of the screen work area |

The popup groups open sessions by machine, with a machine that needs you first and
the others in alphabetical order. Within a machine, sessions that need you come
first, then working, then finished ones, most recently active first. The time
beside the state is how long ago the session was last active, as of the last
update. A machine's token count covers its open sessions; the totals below cover
the whole reporting day, including sessions that have ended.

Sessions that run in tmux are grouped by tmux session, in the order of their windows,
with the window number in front. A tmux session with an agent that needs you moves to
the top of the others. One without a name, which tmux only numbers, is shown as
`tmux 6`; `tmux rename-session -t 6 shop` names it. Sessions outside tmux stay directly below their machine. This
needs the Rust reporter and works in cloud mode only.

A row starts with the name set with `/rename` in Claude Code or Codex, followed by the project.
A session without a name starts with its project instead. Checkout folders such as
`shop/main` are shown as `shop`. Notifications use the name too.

The popup is as wide as its content needs, up to the limit, and shortens long
project names from the start. It is drawn by the widget itself, so custom
notification display handlers do not see it.

## Legacy local mode

Omitting `cloud` selects the original local filesystem backend. This is an
AwesomeWM-specific compatibility feature, separate from the collector protocol.
Use the repository-root compatibility installer (`lib/ai/install-hooks.sh`) with
no cloud configuration to register local hooks. The root hook routes to
`local-hook.sh` when `${XDG_CONFIG_HOME:-$HOME/.config}/ai-agents/config.json` is absent.
If that configuration exists, it routes to the collector instead; removing or
renaming it restores local transport.

Local mode uses Gio monitors for event files and blocked-session transcripts,
checks process liveness through `/proc`, and parses transcripts incrementally.
It retains the `claude_projects`, `codex_sessions`, `cache_path`, and `event_dir`
options. Costs cover the local day and use the local pricing table. No remote
machines are included in this mode. Sessions become visible after an installed
hook first reports them. `sessions.log()` exposes recent local events for debugging.

| File | Responsibility |
| --- | --- |
| `init.lua` | Wibar widget, options, and event wiring |
| `format.lua` | Popup contents: grouping, order, labels, and numbers |
| `popup.lua` | Popup layout and placement |
| `cloud.lua`, `cloud_state.lua` | Collector transport, reconnects, and local freshness expiry |
| `finished.lua` | Detects remote runs that finished a turn, for notifications |
| `local-hook.sh`, `sessions.lua` | Legacy local event transport and session tracking |
| `cost.lua`, `pricing.lua`, `util.lua` | Legacy local accounting and filesystem helpers |
| `dkjson.lua` | Vendored JSON library |

New clients should consume collector totals directly. They do not need the local
accounting or process helpers bundled with this compatibility mode.

## Validation

From the repository root:

```sh
stylua --config-path clients/awesomewm/stylua.toml --check init.lua clients/awesomewm
lua5.4 clients/awesomewm/tests/cloud_state.lua
lua5.4 clients/awesomewm/tests/entrypoints.lua
lua5.4 clients/awesomewm/tests/finished.lua
lua5.4 clients/awesomewm/tests/format.lua
lua5.4 clients/awesomewm/tests/cloud_smoke.lua http://127.0.0.1:8787 /path/to/read.token
```

The smoke test requires a running local collector and a provisioned read token.
`tests/cloud_live.lua` additionally checks a later hook and usage update. The
screenshot uses example data; it does not imply that future platform clients
already exist.
