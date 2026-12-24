# tmux status reference and troubleshooting

For tracing a window label that looks wrong, or changing how labels are set. To set the
feature up or restyle it, see [tmux.md](tmux.md); for how it works and why, see
[tmux-design.md](tmux-design.md#highlight).

## The pane option

`@ai_agent` is `permission`, `finished` or unset. It belongs to a pane, not a window, and
is the whole interface to tmux, so any format or script can use it:

```sh
tmux list-panes -a -F '#{pane_id} #{window_name} [#{@ai_agent}]'
```

## When a request is dropped

Hook events remove only the requests they settle; the
[table in tmux.md](tmux.md#how-a-request-is-cleared) lists which event does what.

The daemon also drops a Claude process's requests, using its
`~/.claude/sessions/<pid>.json` (or the same path under `CLAUDE_CONFIG_DIR`), once all of
these hold:

- the file's `pid` and `procStart` match the agent;
- `status` is present and is not `waiting`. Seen so far: `busy`, `idle`, `shell`;
- the request is at least two seconds old.

It checks when a file in that directory changes, when a new request turns two seconds
old, and once a minute. The directory is watched only while a Claude request is open.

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
