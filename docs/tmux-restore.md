# Restore agent sessions after a reboot

`claude-tmux` remembers which Claude Code and Codex sessions run in which tmux windows,
and reopens them after a reboot or crash. It is optional, local to one machine, and
independent of the collector and reporters. Nothing it saves leaves the machine.

It saves only the layout: tmux session, window name, folder, and conversation ID. The
conversations themselves are already on disk, where Claude Code and Codex keep them.
[tmux-design.md](tmux-design.md) explains the reasoning.

## Set up

It needs Linux, Python 3.9 or newer at `/usr/bin/python3`, tmux 3.0 or newer (tested
with 3.8a), and a systemd user manager for the timer.

1. From the repository root, link the command and its timer into place:

   ```sh
   units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
   mkdir -p "$units" ~/.local/bin
   ln -sf "$PWD/tools/claude-tmux/claude-tmux" ~/.local/bin/claude-tmux
   ln -sf "$PWD"/tools/claude-tmux/systemd/claude-tmux-save.* "$units/"
   systemctl --user daemon-reload
   systemctl --user enable --now claude-tmux-save.timer
   ```

2. Save once now, and check that your sessions are counted. This assumes that
   `~/.local/bin` is on your `PATH`:

   ```sh
   claude-tmux save
   claude-tmux list
   ```

The timer then saves every 10 minutes. To change that, run
`systemctl --user edit claude-tmux-save.timer`; the empty line clears the old value:

```ini
[Timer]
OnUnitActiveSec=
OnUnitActiveSec=5min
```

There is no hook to save when tmux exits: by the time tmux runs one, the panes are gone,
and after a crash none runs at all.

The links point into your checkout, so updating it updates the tool. Run
`systemctl --user daemon-reload` when the unit files changed. If you move the checkout,
repeat step 1. Checking out a branch or commit without `tools/claude-tmux/` stops the
saves until you switch back; to avoid that, link from a separate
[worktree](https://git-scm.com/docs/git-worktree), or copy the files instead.

## Before a planned reboot

```sh
claude-tmux save && tmux kill-server
```

This closes every tmux session, so wait until the agents are idle. **Do not quit Claude
Code with "Exit and stop tasks":** that deletes the session's scheduled jobs, and
resuming cannot bring them back.

## Restore

```sh
claude-tmux restore work --dry-run   # show the plan for the tmux session "work"
claude-tmux restore work             # ask, then resume its sessions
claude-tmux restore --all            # every tmux session
```

Restoring is always manual, so agents never start unattended. Sessions that are already
running are skipped, so it is safe to repeat.

It uses the newest snapshot from before the current tmux server started. To use another,
take its name from `claude-tmux list` and add `--from NAME`.

Agents start through your interactive `$SHELL`, so your `claude` and `codex` aliases
apply, including any permission flags in them. Afterwards, check each window for a
prompt, and ask each agent to restart the monitors and subagents that it still needs.

## What comes back

| | Claude Code | Codex |
| --- | --- | --- |
| Conversation | Yes | Yes |
| Scheduled jobs | Yes, except expired jobs and one-time jobs whose time has passed | Not applicable |
| Runs missed while it was down | No | Not applicable |
| Background commands and monitors | No | No |
| Subagents | No | Not tested |

- Each agent gets its own window. Splits, plain shells, and other programs are not
  restored.
- Windows named by tmux keep following the
  [session name](tmux.md#name-windows-after-their-session); names that you chose stay fixed.
- Files in `/tmp` are lost on most systems, including the agents' scratch folders. Keep
  scripts that scheduled jobs depend on somewhere else.
- A session opened, moved, or closed since the last save is restored as it was then. A
  session without a first prompt has nothing to resume.

## Limits

- Claude Code sessions are found through `~/.claude/sessions/`, and Codex sessions
  through the transcripts that a running Codex keeps open in `~/.codex/sessions/`.
  Neither is documented, so after updating an agent, check that
  `claude-tmux save && claude-tmux list` still counts it.
- Custom `CLAUDE_CONFIG_DIR` and `CODEX_HOME` folders are not supported.
- Only the default tmux server is saved, unless `CLAUDE_TMUX_SOCKET` names another.

`claude-tmux --help` lists the remaining settings. Snapshots are JSON files in
`~/.local/state/claude-tmux/`. A new one is added when the layout changes, about 100 are
kept, and saving with no agents running leaves them untouched.

## Remove

Disabling a linked timer also deletes its link. To turn it back on, repeat step 1 of the
setup.

```sh
systemctl --user disable --now claude-tmux-save.timer
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}"/systemd/user/claude-tmux-save.* ~/.local/bin/claude-tmux
systemctl --user daemon-reload
rm -r ~/.local/state/claude-tmux    # the saved snapshots
```
