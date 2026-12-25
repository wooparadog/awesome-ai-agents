# Installations

Every machine that reports to the [hosted collector](deployment.md), checked on
2026-12-25. [deployment.md](deployment.md) keeps the dated rollout history; this
page describes the current state, so update it with every reporter rollout.
Connection details are private and are not recorded here.

## Reporters

All machines are x86-64 Linux, run as user `wooparadog`, and use
`~/.local/bin/ai-agents` under the `ai-agents.service` user unit.

| Machine | Installation ID | Reporter build | Claude hooks | Codex hooks | tmux highlight | Runs after logout | Network |
| --- | --- | --- | --- | --- | --- | --- | --- |
| ArchDell | `desktop` | `b2818aa4b096` | Yes | Yes | Yes | No | Proxy, from `reconcile.env` |
| Karry | `karry` | `b2818aa4b096` | Yes | Yes | Yes | Yes | Proxy, from `reporter-network.env` and `proxy_url` |
| Rain | `rain` | `b2818aa4b096` | Yes | Yes | Yes | Yes | Direct |
| YogaArch | `yoga-arch` | `b2818aa4b096` | Yes | Yes | Yes | No | Direct |
| Jackson-Arch | `jackson-arch` | `b2818aa4b096` | Yes | Yes | Yes | Yes | Direct |

The build is the start of the binary's SHA-256. "Runs after logout" is systemd
user lingering. Network files are in `~/.config/ai-agents/`. "tmux highlight" is
[window highlighting](tmux.md): the `--tmux` hooks, `~/.config/tmux/ai-agents.conf`,
and the window formats in `~/.tmux.conf.local`.
All machines also [name windows after their session](tmux.md#name-windows-after-their-session)
through `~/.config/tmux/ai-agents-names.conf`.

ArchDell also runs [`claude-tmux`](tmux-restore.md), linked from
`~/Codes/github.com/wooparadog/awesome-ai-agents`, with `claude-tmux-save.timer`.

Recreating `~/.codex` removes `hooks.json` even when `config.toml` is carried
over, and Codex sessions then silently stop being reported. This happened on
Rain and ArchDell in December. To register hooks again without touching the
service or credentials, run from a checkout:

```sh
python3 reporters/rust/install.py --binary ~/.local/bin/ai-agents --agent codex
```

Use `--agent claude` for Claude Code. Add `--tmux` where the highlight is used: a
recreated file has no earlier choice to keep.

## Viewers

| Viewer | Where | Access |
| --- | --- | --- |
| [Web panel](../clients/web/README.md) | <https://ai.wooparadog.info> | One-time link from `ai-agents web` on any machine above |
| [AwesomeWM widget](../clients/awesomewm/README.md) | ArchDell, YogaArch | `~/.config/ai-agents/read.token` |

## Builds

| Build | Commit | Change |
| --- | --- | --- |
| `b2818aa4b096` | `7716122` | Report the tmux session and window of each agent |
| `cdf20da195f4` | `c85f324` | Show names given to Codex sessions with `/rename` |
| `aaf243a845a8` | `433727c` | Count Codex subagent usage |
| `46c407e3c226` | `77b4c79` | Count Claude subagent usage; show names given with `/rename` (`f587874`) |
| `d9cb87ff23e8` | `12ed567` | Clear highlights as soon as a Claude prompt is answered |
| `f2c2b2317e7e` | `cdb3b8a` | Clear highlights for prompts answered without a hook |
| `ed41a5776b29` | `69d3cfb` | Highlight tmux windows that need attention |
| `2410c49bdccd` | `82b3495` | Identify Claude background sessions by their versioned executable |
| `e25dea2605b8` | `0a7e9c4` | End runs whose agent process was never identified (2026-10-30) |

The previous binary is `~/.local/bin/ai-agents.before-subagents.20261224`.

## Check a machine

```sh
sha256sum ~/.local/bin/ai-agents            # compare with the builds above
systemctl --user is-active ai-agents.service
~/.local/bin/ai-agents status
grep -c 'ai-agents hook' ~/.claude/settings.json ~/.codex/hooks.json
loginctl show-user "$USER" -p Linger
```

A machine with no running agents sends nothing, so an old last-contact time in
the collector does not by itself mean that its reporter is broken.
