<div align="center">

# AI Agent Collector

**See every Claude Code and Codex session, on every machine, in one place.**

Who is working, who is waiting for you, and what today has cost.

[![Release](https://img.shields.io/github/v/release/wooparadog/awesome-ai-agents?color=7bc043)](https://github.com/wooparadog/awesome-ai-agents/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-3e5c76)](LICENSE)
![Agents: Claude Code and Codex](https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex-f0713f)
![Runs on Cloudflare Workers and D1](https://img.shields.io/badge/runs%20on-Cloudflare%20Workers%20%2B%20D1-f38020)

[Get started](#get-started) · [How it works](#how-it-works) · [Web panel](clients/web/README.md) · [AwesomeWM widget](clients/awesomewm/README.md) · [Docs](docs/)

<img src="clients/awesomewm/assets/screenshot.png" width="720" alt="AwesomeWM popup listing agent sessions grouped by machine, with their name, project, state, last activity, model and tokens, above today's cost per agent">

<sub>The AwesomeWM widget: hover the bar to see every session, grouped by machine. Example data.</sub>

</div>

## Why

Run a few coding agents on a few machines and you lose track of them. One finished
ten minutes ago; another has been waiting for a permission prompt since lunch. The
collector gathers what they are doing so that you can glance at one place instead
of cycling through terminals.

- **Know who needs you.** Sessions waiting for a permission or an answer stand out
  from those that are working or done.
- **All machines together.** Your desktop, laptop, and servers report to one
  workspace.
- **Tokens and cost.** Today's usage per session and per agent, with estimated API
  prices. Missing usage is shown as missing, not counted as zero.
- **Live, without polling.** Clients hear about changes over a hibernating WebSocket.
- **Your work stays private.** Prompts, generated text, commands, and tool payloads
  never leave the source machine.
- **Your own names.** Name a Claude Code or Codex session with `/rename` and every
  viewer shows it. Names they make up from your conversation are not sent.
- **Survives outages.** Reporters queue events while offline and retry them safely.

## See it your way

### Web panel

Open it from any browser, on a desktop or a phone, with a single-use login link from
`ai-agents web`.

<p align="center">
  <a href="clients/web/README.md"><img src="clients/web/assets/screenshot.png" width="820" alt="Web panel showing live sessions, tokens today, estimated cost, machines online, and the list of active sessions"></a>
</p>

### AwesomeWM widget

A small indicator in the bar counts the sessions that need you or have finished. Hover
for the popup shown above, and get a notification when an agent on another machine
finishes. [Set it up](clients/awesomewm/README.md).

### tmux

Optionally [highlight the tmux windows](docs/tmux.md) whose agent needs attention, and
name windows after their session. [`claude-tmux`](docs/tmux-restore.md) brings the
windows and their conversations back after a reboot or crash.

### Build your own

Every viewer uses the same small [HTTP and WebSocket protocol](docs/client-protocol.md).

## Get started

1. [Run the collector and provision credentials](collector/README.md) on your own
   Cloudflare account, or locally through Wrangler.
2. [Install the Rust daemon on Linux with systemd](docs/linux-systemd.md) on each
   agent machine, or use [another supervisor](reporters/rust/README.md#install-or-migrate).
3. Open the web panel, or [connect the AwesomeWM client](clients/awesomewm/README.md):

   ```sh
   ai-agents web
   ```

## How it works

```mermaid
flowchart LR
  A[Coding agents on your machines] --> R[Reporters]
  R -->|HTTPS · write token| C[Collector]
  C --> D[(D1)]
  C --> S[Workspace subscriptions]
  S -->|Hibernating WebSocket| V[Viewer clients]
  V -->|HTTPS · read token| C
```

- **Reporters** observe agents. Agent hooks report through a single Rust daemon on
  each machine, which submits metadata only. Each has its own installation-bound
  write token, and sends process observations separately from lifecycle history.
- **The collector** owns authentication, event ordering, session state, usage
  accounting, and retention. It runs on Cloudflare Workers and D1.
- **Viewers** display the shared state with a read token, and need no access to agent
  processes or transcripts. They fetch a snapshot when the state changes, and a fresh
  one after reconnecting. Quiet sessions stay distinguishable from stale or
  unverified ones.

[docs/architecture.md](docs/architecture.md) covers the design in detail.

## Repository layout

| Directory | Responsibility |
| --- | --- |
| [`collector/`](collector/) | Worker, D1 migrations, authentication, accounting, WebSocket subscriptions, provisioning, server tests |
| [`reporters/`](reporters/README.md) | Agent integrations that submit observations; the Linux Rust daemon and legacy shell reporter |
| [`clients/`](clients/README.md) | Interfaces that consume the collector; the web panel and AwesomeWM |
| [`tools/`](tools/) | Standalone local utilities; [`claude-tmux`](docs/tmux-restore.md) restores agent sessions in tmux |
| [`docs/`](docs/) | Architecture, public client protocol, and migration guide |
| [`scripts/`](scripts/) | Repository-wide local checks |

The collector can be developed and run without installing AwesomeWM, Lua, or the
reporter. Client-specific dependencies and tests live with their client.

## Platform support

| Component | Available now | Future extensions |
| --- | --- | --- |
| Collector | Cloudflare Workers; local development through Wrangler | More consumers of the existing API |
| Agent reporter | Linux Rust daemon; Claude Code and Codex hooks | Native Windows/macOS reporters and other agent adapters |
| Viewer | Web browser; AwesomeWM on Linux | Windows tray and macOS menu-bar clients |

Windows and macOS clients are not implemented yet. A future viewer on either OS
can monitor agents reported from Linux machines; observing agents running natively
on those operating systems also requires a compatible reporter. The protocol keeps
those two roles independent.

## Development and migration

Install the collector dependencies with `cd collector && pnpm install --frozen-lockfile`.
See [CONTRIBUTING.md](CONTRIBUTING.md) for component boundaries and checks, and
[docs/architecture.md](docs/architecture.md) for the collector design.

Existing `require("lib.ai")`, root `hook.sh`, and root `install-hooks.sh` entry
points remain as compatibility forwarders. New installations should use the
component paths above. See the [migration guide](docs/migration.md) for existing
widget configurations and migration from reconciliation timers.

## License

MIT. The AwesomeWM client vendors `dkjson.lua` under its original MIT license.
