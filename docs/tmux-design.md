# tmux integration design

How the tmux features work and why, for whoever changes them next. To set them up, see
[highlighting and window names](tmux.md) and [restoring sessions](tmux-restore.md). For
state files and tracing a wrong label, see the [status reference](tmux-status.md).

## Three independent parts

| Part | Question it answers | Code | Runs in |
| --- | --- | --- | --- |
| Highlight | Which window needs me? | [`tmux.rs`](../reporters/rust/src/tmux.rs), [`ai-agents.conf`](../reporters/rust/tmux/ai-agents.conf) | Agent hooks and the reporter daemon |
| Window names | Which session is this? | [`ai-agents-names.conf`](../reporters/rust/tmux/ai-agents-names.conf) | tmux formats only |
| Restore | How do I get it all back? | [`claude-tmux`](../tools/claude-tmux/claude-tmux) | A systemd timer, and by hand |

Each can be installed without the others. They share these rules:

- **Local only.** Nothing is queued for or sent to the collector. (Separately, the
  reporter's presence names the tmux session and window an agent runs in, so that the
  AwesomeWM popup can group by them; `Panes` in `tmux.rs` looks them up.)
- **The agent comes first.** A failure here must never block or change an agent.
- **The user's tmux configuration stays theirs.** The supplied files set options and one
  naming format; the user decides where the highlight goes.
- **Undocumented agent files are hints.** If one disappears, the feature degrades. It
  must not show something false.

## Highlight

```mermaid
flowchart LR
  A[Agent hook] -->|payload on stdin| H[ai-agents tmux-hook]
  H --> S[(State file per pane)]
  H -->|set-option -p @ai_agent| T[tmux pane]
  H -.->|wake| D[Reporter daemon]
  F[Claude status file] -.->|inotify| D
  D --> S
  D --> T
  T -->|window format| W[Window label]
```

**A pane option, combined by a format.** The hook sets `@ai_agent` on its own pane, and
tmux's `#{P:...}` combines the panes when it draws the label. No code has to track which
panes share a window, so moving or splitting panes needs no handling.

**Requests, not a single flag.** Several prompts can be open in one pane: subagents,
nested agents, and parallel calls. Each request is identified by session, scope (Claude
subagent or Codex turn), and a digest of the tool call. The pane shows `permission`
while any request is open. A single flag would be cleared by the first answer.

**Clearing is the hard part.** Claude runs no hook when a prompt is approved, so there
are three ways to clear a request, from fastest to slowest:

1. The hooks listed in [How a request is cleared](tmux.md#how-a-request-is-cleared).
2. While a Claude request is open, the daemon watches the directory of Claude's
   undocumented `sessions/<pid>.json` files. It ignores the status for the first two
   seconds, because the hook runs before the status says `waiting`, and it checks the
   process start time, because process IDs are reused.
3. A check every minute, which also removes agents that were killed.

**Is this really the agent's pane?** `TMUX_PANE` is inherited, so an agent hosted by a
shared background server can carry an unrelated pane's ID. Before first marking a pane,
the hook requires the pane's own process to be an ancestor of the agent.

**Bounded time.** Waiting for the state lock is limited to 500 ms and each tmux call to
800 ms, inside the shortest hook timeout of three seconds. If tmux does not answer, the
state is saved and the daemon retries. A hook that changes nothing never runs tmux.

## Window names

Both agents already publish their session name as the pane title, so a tmux
`automatic-rename-format` is enough: no hook, daemon, or state. It removes the agent's
status symbol, and Codex's folder suffix.

tmux turns `automatic-rename` off for a window that the user names. That is how chosen
names survive, and restore has to preserve the distinction.

## Restore

```mermaid
flowchart LR
  T[systemd timer, 10 min] --> S[claude-tmux save]
  P[tmux panes] --> S
  C[Claude session files] --> S
  X[Transcripts open in Codex] --> S
  S --> J[(Snapshots)]
  J --> R[claude-tmux restore]
  R -->|new windows| N[claude --resume / codex resume]
```

**Save only the layout.** The agents already store conversations durably. The missing
piece is which conversation was in which window, so a snapshot holds that and little
else.

**Finding the conversation in a pane.** The tool finds each agent process, then walks up
its parents to a pane's process.

- *Claude Code* writes `~/.claude/sessions/<pid>.json`, with the session ID and process
  start time. `--resume` only finds a conversation from its original folder, so the
  saved folder is checked against the name of the transcript's folder.
- *Codex* has no such file, but keeps its transcripts open, so they are read from
  `/proc/<pid>/fd`. Subagent transcripts are open too; their first line names the main
  thread in `session_id`, and that is the one to resume.

**A timer, not an exit hook.** Tested with tmux 3.8a: after `kill-server`, or when the
last session closes, only `session-closed` runs, and no panes are left by then. After
SIGTERM or SIGKILL nothing runs. An exit hook therefore cannot save anything. Layouts
change rarely, so ten minutes of possible staleness costs little.

**Never lose a good snapshot.**

- Nothing is written when no agents are found, as after a reboot.
- A changed layout adds a file instead of replacing one. Automatic window names are left
  out of the comparison, or every new title would add a file.
- Files are written to a temporary name, synced, and renamed. A full disk or a crash
  leaves the previous snapshot intact.
- Restore uses the newest snapshot from a *different* tmux server, identified by boot ID
  and server process ID. Work started after the reboot therefore cannot hide the layout
  from before it.
- A timer can fire while windows are closing. Restore compares with snapshots from the
  preceding half hour and names any session that had just disappeared.

**Restoring is manual.** Users may run agents with permission checks disabled through a
shell alias. Starting many of those unattended at login is not a safe default. The
command asks first, starts agents a few seconds apart, and skips running conversations.

**Through an interactive shell.** Windows run `$SHELL -ic`, so the user's aliases and
their flags apply, and a shell remains after the agent exits, as before.

### What happens to Claude's scheduled jobs

Claude Code's cron jobs belong to a session, and its tool descriptions say that they end
with it. Tested with 2.1.358, by ending a session and resuming it:

| How the session ended | Jobs after `--resume` |
| --- | --- |
| SIGKILL, SIGTERM, or `tmux kill-server` | Restored, with the same job ID |
| Quitting with "Exit and stop tasks" | Gone |

A crash is therefore gentler than a tidy exit, and the guide recommends `kill-server`
before a reboot. Recurring jobs still expire 30 days after they were created.

### Alternatives considered

| Alternative | Why not |
| --- | --- |
| tmux-resurrect | It restores programs by command line and does not track agent session IDs |
| Saving from a tmux exit hook | The panes are already gone, and a crash runs no hook |
| Saving from a Claude `SessionStart` hook | A new session has nothing to resume yet, and closed or moved windows go unnoticed |
| Restoring at login | It would start agents unattended |
| Building it into the Rust reporter | It would require the reporter for a feature that needs none of it |

## Undocumented dependencies

Check these first when something breaks after an agent update:

| Dependency | Used by | If it changes |
| --- | --- | --- |
| Claude `sessions/<pid>.json`: `status`, `procStart` | Highlight | Approved prompts stay marked until a later hook |
| Claude `sessions/<pid>.json`: `sessionId`, `cwd`, `kind`, `procStart` | Restore | Claude sessions are missing from `claude-tmux list` |
| Claude `projects/<folder>/<id>.jsonl` | Restore | Sessions are not saved, or are skipped as "transcript is gone" |
| Codex keeps `rollout-*.jsonl` open, with `source` and `session_id` on its first line | Restore | Codex sessions are missing from `claude-tmux list` |
| Pane titles: a status symbol, the name, then Codex's folder | Window names | Names look wrong; nothing else is affected |

## Tests

- **Highlight:** unit tests in `tmux.rs`, and the suite in `reporters/rust/tests/`.
- **Restore:** `tools/claude-tmux/tests/` runs the whole save, kill, and restore cycle
  with a private tmux server, a temporary home, and fake agents. The fakes reproduce the
  Claude and Codex files above as they were in December 2026, so **these tests cannot
  notice that a real agent changed**. After an agent update, check `claude-tmux list`.

## Known gaps

- Codex subagents after a resume are untested, and Claude's background commands,
  monitors, and subagents do not come back.
- Splits, plain shells, and other programs are not restored.
- Restore supports only the default Claude and Codex folders.
- Codex reports no approval, so its highlight stays until the approved tool finishes.
- Panes on another machine, reached through SSH, are neither highlighted nor saved.
