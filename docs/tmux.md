# Highlight tmux windows that need attention

Optional, and local to one machine. When Claude Code or Codex runs in a tmux pane,
the window's label shows whether it needs you, even in a background window.

| Session state | `@ai_agent` on the pane | Supplied label style |
| --- | --- | --- |
| Waiting for permission, or for an answer to a question | `permission` | Yellow, bold, blinking where supported |
| Turn finished, waiting for your next prompt | `finished` | Green |
| Working, or no agent | unset | Your theme |

In a window with several panes, permission outranks finished. Visiting a window
clears nothing: the highlight follows the request, not your focus.

[How the tmux status integration works](tmux-status.md) covers the internals and how to
trace a label that looks wrong.

It needs the [Rust reporter](../reporters/rust/README.md) on Linux and tmux 3.0 or
newer (tested with 3.8a). The legacy shell reporter does not support it.

## Set up

1. Register the extra hooks. Existing hooks are preserved, and later installer runs
   keep this choice. Add `--binary` if you use a prebuilt binary, and `--service` to
   restart the daemon on the new version:

   ```sh
   python3 reporters/rust/install.py --tmux
   ```

   Restart open agent sessions. Codex asks you to trust the added hooks; review them
   with `/hooks`. They do nothing until trusted.

2. Copy the styles and load them from `~/.tmux.conf`:

   ```sh
   mkdir -p ~/.config/tmux
   cp reporters/rust/tmux/ai-agents.conf ~/.config/tmux/ai-agents.conf
   ```

   ```tmux
   source-file ~/.config/tmux/ai-agents.conf
   ```

3. That file changes no format. Put `#{E:@ai_agents_style}` in yours, where the
   highlight should begin:

   ```tmux
   set -g window-status-format '#{E:@ai_agents_style}#I:#W#F'
   set -g window-status-current-format '#{E:@ai_agents_style}#I:#W#F'
   ```

   With [Oh my tmux!](https://github.com/gpakosz/.tmux), edit `.tmux.conf.local` instead:

   ```sh
   tmux_conf_theme_window_status_format="#{E:@ai_agents_style}#I #W"
   tmux_conf_theme_window_status_current_format="#{E:@ai_agents_style}#I #W"
   ```

4. Reload tmux with `tmux source-file ~/.tmux.conf`.

## Customize

Set either style after the `source-file` line. Escape nothing; these are plain
[tmux styles](https://man.openbsd.org/tmux#STYLES):

```tmux
set -g @ai_agents_permission_style '#[fg=black,bg=yellow]'
set -g @ai_agents_finished_style '#[fg=cyan]'
```

To show text instead, test the pane option yourself. `#{P:...}` joins it over the
window's panes:

```tmux
#{?#{m:*permission*,#{P:#{@ai_agent}}},(!),}
```

Bell and activity alerts are untouched. Their styles still apply, except where the
highlight sets the same attribute.

## Name windows after their session

Separately optional, and it needs no hooks. Claude Code and Codex publish the session
name as the pane title; this makes tmux use it as the window name, so `claude` becomes
`prod-watch` in the status line, `choose-tree`, and anything else that shows `#W`:

```sh
cp reporters/rust/tmux/ai-agents-names.conf ~/.config/tmux/ai-agents-names.conf
```

```tmux
source-file ~/.config/tmux/ai-agents-names.conf
```

- Windows you named yourself keep that name. To hand one back to tmux, run
  `tmux set-option -wu automatic-rename` in it.
- tmux updates a name when its pane next prints something, so idle windows change late.
- The name follows the active pane, while the highlight covers every pane.
- Names are cut at 24 columns. Before a session has a name, the program name is shown.
- Session names, and at first Codex's raw prompt, become visible wherever `#W` is,
  including your terminal's title. Scripts can no longer target a window as `claude`.
- An agent on another machine or behind a wrapper is not recognized.

To undo it, remove the line and run `tmux set-option -gu automatic-rename-format`.

## How a request is cleared

Each request is tracked by session, by the Claude subagent or Codex turn that asked,
and by tool call, so answering one never hides another.

| What happened | Claude Code | Codex |
| --- | --- | --- |
| Approved, and the tool completed | `PostToolUse` | `PostToolUse` |
| Approved, but the tool is still running | Claude's own status, at once | Not reported |
| Refused | `Interrupt`, or `PostToolBatch` when refused with feedback or in a subagent | `Interrupt` |
| Turn over, next prompt, or exit | `Stop`, `StopFailure`, `SubagentStop`, `UserPromptSubmit`, `SessionEnd` | `Stop`, `SubagentStop`, `UserPromptSubmit`, `SessionEnd` |

Claude runs no hook when a prompt is approved, or when a subagent is stopped while its
prompt is open. While a Claude request is highlighted, the daemon therefore watches
`~/.claude/sessions/<pid>.json` for changes, and clears the request when Claude no longer
says it is waiting, wherever it was answered. It also checks once a minute in case a
change was missed. Claude Code does not document this
file: without it, or without a running daemon, only the hooks above clear a request.

If an agent is killed without a `SessionEnd`, the daemon clears its pane at its next
one-minute check. Without a running daemon, the next hook in that pane does.

## Limits

- **Codex does not report the moment of approval.** Its highlight clears when the
  approved tool completes, so it stays during a long-running command.
- Claude's status covers the whole session. With several prompts open, one that ended
  without a hook stays highlighted until none is open.
- Only an agent running inside the pane is marked. Codex sessions hosted by its shared
  background server and Claude background sessions have no pane of their own.
- A pane on another machine, reached through SSH, is not marked in your local tmux.

The hooks print nothing, always succeed, and give up after about two seconds if tmux
does not answer. They never decide a permission request. State is kept in the
reporter's private state directory, with a digest in place of each tool call, and is
never uploaded.

## Restore sessions after a reboot

[`claude-tmux`](tmux-restore.md) is a separate tool that reopens these windows and
resumes their conversations. It needs neither the reporter nor the hooks on this page.
[tmux-design.md](tmux-design.md) explains how all three features work.

## Remove

```sh
python3 reporters/rust/install.py --no-tmux
```

Then remove the `source-file` line and `#{E:@ai_agents_style}` from your tmux
configuration. A full `--uninstall` removes these hooks too.
