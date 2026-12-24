# How the tmux status integration works

This page explains how a window label learns that an agent needs you, and how to trace a
label that looks wrong. To set it up or restyle it, see [tmux.md](tmux.md).

## Overview

```text
Claude Code / Codex
   | hook: ai-agents tmux-hook AGENT EVENT, payload on stdin
   v
state/tmux/<pane>.json  <-------  ai-agents daemon  <---  ~/.claude/sessions/<pid>.json
   |                              (settles requests        (watched while a Claude
   |                               no hook will clear)     request is open)
   v
tmux pane option @ai_agent = permission | finished | unset
   |
   v
#{E:@ai_agents_style} in your window format
```

Hooks do most of the work. The daemon covers only what no hook reports: a Claude prompt
that was answered or withdrawn, and an agent that was killed. This path is separate from
[reporting](architecture.md): nothing in it is queued or uploaded.

| Part | Where |
| --- | --- |
| Hook, state and status watching | [`tmux.rs`](../reporters/rust/src/tmux.rs) |
| Daemon timer and wake-up | [`daemon.rs`](../reporters/rust/src/daemon.rs) |
| Hook registration (`TMUX_EVENTS`) | [`install.py`](../reporters/rust/install.py) |
| Label styles | [`ai-agents.conf`](../reporters/rust/tmux/ai-agents.conf) |

## The pane option

`@ai_agent` is the whole interface to tmux, so any format or script can use it:

```sh
tmux list-panes -a -F '#{pane_id} #{window_name} [#{@ai_agent}]'
```

It belongs to a pane, not a window. The style joins the values of a window's panes with
`#{P:...}` and looks for `permission` first. tmux therefore works out the label itself
when a pane closes or moves, and no hook has to know about the other panes.

## When an agent asks

1. The hook reads `TMUX` and `TMUX_PANE`. Outside tmux it stops there.
2. It finds the agent among its parent processes and identifies it by boot ID, process ID
   and start time, so that a reused process ID is never mistaken for it.
3. It updates the pane's state file under a lock. An event that changes nothing, such as a
   tool call that never asked, ends here without running tmux.
4. Before it first marks a pane for an agent, it checks that the pane's own process is an
   ancestor of the agent. Agents hosted by a shared background server inherit the
   `TMUX_PANE` of an unrelated pane, and fail this check.
5. It sets or unsets `@ai_agent`, and wakes the daemon if a Claude request is open.

A hook prints nothing and always succeeds, so it cannot influence the agent. It waits at
most 500 ms for the lock and 800 ms for each tmux command, within its 3-second timeout.

## When the request is over

Each request is stored with its session, its scope (the Claude subagent or Codex turn)
and a digest of the tool call. Events remove only the requests they settle; the
[table in tmux.md](tmux.md#how-a-request-is-cleared) lists which event does what.

No Claude hook runs when a prompt is approved, nor when a subagent is stopped with its
prompt open. Claude does record its state in `~/.claude/sessions/<pid>.json`, or under
`CLAUDE_CONFIG_DIR` if set. `status` is `waiting` while any prompt is open, and `busy`,
`idle` or `shell` otherwise.

While a Claude request is open, the daemon watches that directory with inotify and drops
the process's requests once all of these hold:

- the file's `pid` and `procStart` match the agent;
- `status` is present and is not `waiting`;
- the request is at least two seconds old. The hook runs slightly before Claude writes
  `waiting`, so an earlier reading could be out of date.

It checks as soon as the file changes, when a new request turns two seconds old, and once
a minute in case a change was missed. The watch is removed when no Claude request is open.
In real sessions the label cleared about 0.06 s after an answer in the terminal.

The file is not a documented Claude Code interface, so it can only clear a request, never
create one. If it is missing or unreadable, the hooks still work alone. Codex has no
equivalent that we know of.

## State files

There is one file per marked pane in `~/.local/state/ai-agents/tmux/`, or in `tmux/` under
`AI_AGENTS_STATE_DIR`. It is removed when nothing is left to show:

```json
{
  "socket": "/tmp/tmux-1000/default",
  "pane": "%0",
  "shown": "permission",
  "agents": {
    "<boot id>:<pid>:<start time>": {
      "pending": [
        {
          "session": "<session id>",
          "scope": "<subagent or turn id, empty for Claude's main thread>",
          "call": "<SHA-256 of the tool call>",
          "at": 1798091546453,
          "status": "/home/you/.claude/sessions/1234.json"
        }
      ],
      "finished": null
    }
  }
}
```

`shown` is the value tmux last accepted. If tmux did not answer, it differs from what the
agents need, and the daemon tries again at its next check. Commands and prompts are never
stored.

## Trace a wrong label

Leave the window as it is; the next prompt or exit can clear the evidence.

```sh
# 1. What tmux shows
tmux list-panes -a -F '#{pane_id} #{pane_pid} #{window_name} [#{@ai_agent}]'
# 2. Why: the open requests
jq . ~/.local/state/ai-agents/tmux/*.json
# 3. What Claude says about itself
jq -c '[.pid, .name, .status, .waitingFor]' ~/.claude/sessions/*.json
# 4. Whether the daemon runs
systemctl --user is-active ai-agents.service
```

| Symptom | Likely cause |
| --- | --- |
| Never highlighted, and step 1 shows no value | Hooks not registered (`install.py --tmux`), not trusted in Codex (`/hooks`), or the session started before they were |
| Step 1 shows a value, but the label looks normal | `#{E:@ai_agents_style}` is missing from the window format, or `ai-agents.conf` is not loaded |
| Stays on `permission` while Claude is `busy` or `idle` | Daemon stopped, or a request without `status`, saved by a build older than `cdb3b8a` |
| Stays on `permission` while Claude is `waiting` | A prompt is still open, possibly a subagent's |
| Codex stays on `permission` after approval | Expected until the command finishes |

`ai-agents reconcile` makes the daemon check now instead of at its next timer. To clear a
label by hand, delete the pane's state file and run
`tmux set-option -pu -t %0 @ai_agent` with the pane's ID.

## Change it

- **An event:** add it to `TMUX_EVENTS` in `install.py` and handle it in `Agent::apply`.
  Keep the reporter's hooks first: Codex trusts each hook by its position as well as its
  content. Machines need the installer run again, and Codex asks to trust the new hook.
- **A state:** return it from `Pane::value` in order of priority, and add it to
  `@ai_agents_style`.
- **Tests:** the unit tests are in `tmux.rs`. `reporters/rust/tests/test_tmux.py` runs the
  binary against a private tmux server, with shells standing in for the agents. After an
  agent CLI update, also try a real session: approve, refuse, stop a subagent mid-prompt.
