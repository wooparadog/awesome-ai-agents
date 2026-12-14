# Installations

Every machine that reports to the [hosted collector](deployment.md), checked on
2026-12-14. [deployment.md](deployment.md) keeps the dated rollout history; this
page describes the current state, so update it with every reporter rollout.
Connection details are private and are not recorded here.

## Reporters

All machines are x86-64 Linux, run as user `wooparadog`, and use
`~/.local/bin/ai-agents` under the `ai-agents.service` user unit.

| Machine | Installation ID | Reporter build | Claude hooks | Codex hooks | Runs after logout | Network |
| --- | --- | --- | --- | --- | --- | --- |
| ArchDell | `desktop` | `2410c49bdccd` | Yes | Yes | No | Proxy, from `reconcile.env` |
| Karry | `karry` | `2410c49bdccd` | Yes | Yes | Yes | Proxy, from `reporter-network.env` and `proxy_url` |
| Rain | `rain` | `2410c49bdccd` | Yes | Yes | Yes | Direct |
| YogaArch | `yoga-arch` | `2410c49bdccd` | Yes | Yes | No | Direct |
| Jackson-Arch | `jackson-arch` | `2410c49bdccd` | Yes | Yes | Yes | Direct |

The build is the start of the binary's SHA-256. "Runs after logout" is systemd
user lingering. Network files are in `~/.config/ai-agents/`.

Recreating `~/.codex` removes `hooks.json` even when `config.toml` is carried
over, and Codex sessions then silently stop being reported. This happened on
Rain and ArchDell in December. To register hooks again without touching the
service or credentials, run from a checkout:

```sh
python3 reporters/rust/install.py --binary ~/.local/bin/ai-agents --agent codex
```

Use `--agent claude` for Claude Code.

## Viewers

| Viewer | Where | Access |
| --- | --- | --- |
| [Web panel](../clients/web/README.md) | <https://ai.wooparadog.info> | One-time link from `ai-agents web` on any machine above |
| [AwesomeWM widget](../clients/awesomewm/README.md) | ArchDell, YogaArch | `~/.config/ai-agents/read.token` |

## Builds

| Build | Commit | Change |
| --- | --- | --- |
| `2410c49bdccd` | `82b3495` | Identify Claude background sessions by their versioned executable |
| `e25dea2605b8` | `0a7e9c4` | End runs whose agent process was never identified (2026-10-30) |

On every machine, the previous binary is
`~/.local/bin/ai-agents.before-background-fix.20261214`.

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
