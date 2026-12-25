# Hosted deployment

The collector uses [ai.wooparadog.info](https://ai.wooparadog.info), with
[ai-agents-collector.stdimg.workers.dev](https://ai-agents-collector.stdimg.workers.dev) as an alias.
All application endpoints require authentication; opening the URL without a token returns 401.
For the machines that report to it, see [installations](installations.md).

| Resource | Value |
| --- | --- |
| Worker | `ai-agents-collector` |
| Deployed version | `a1fe83c3-d8be-4235-bb81-25db91183f3f` (2026-11-18) |
| Initial deployment | 2026-09-09, 05:22 UTC |
| D1 database | `ai-agents` |
| D1 ID | `5104c85f-ece5-4bad-b122-6145081fd0b7` |
| Database region | APAC |
| Subscription class | `Subscriptions`, SQLite-backed, hibernating WebSockets |
| Notification recovery backstop | Hourly; normal publication is immediate |
| Retention work | At most hourly, bounded indexed batches |
| Machine reconciliation | At least five minutes between runs |
| Presence freshness | Ten minutes |
| Workspace | `personal` |
| Initial reporter installation | `desktop` |

The account and database identifiers are recorded in `collector/wrangler.jsonc`.
Local development and tests still use local storage unless remote operations are explicitly requested.

## September 9 quota outage and statistics migration

D1 exhausted its free daily row-read quota on September 9. The old usage query
alone accounted for 4,631,006 reads across 263 executions in query insights.
Database access resumed after the September 10 reset, and the scheduled job
applied migration `0009_compact_statistics.sql` at 08:01 Asia/Singapore.

The backfill initially failed because remote Wrangler `--file --json` uses the
SQL import endpoint, which emits progress and returns an import summary rather
than SELECT rows. `compact-usage.mjs` now uses `--command --json` with argument
arrays. The repaired job completed at **10:13:58 Asia/Singapore**, reading 456,753
rows and writing 11,534 rows for the one-time backfill. A repeat invocation
confirmed initialization and exited without repeating the backfill.

Authenticated snapshots return HTTP 200 on both collector domains, and the live
AwesomeWM widget on `yoga-arch` reconnected. Direct production checks of today's
global and active-session statistics queries read 3 and 5 rows respectively.
The completed one-time timer is disabled. No billing settings were changed.

The tested files are copied outside the working tree under:

```text
~/.local/share/ai-agents/maintenance/compact-statistics-20260909/
```

The job applies migrations, runs `compact-usage.mjs`, and checks an authenticated
snapshot. Inspect its progress with:

```sh
systemctl --user status ai-agents-compact-statistics.timer
journalctl --user -u ai-agents-compact-statistics.service
```

Reporter queues retain pending records during outages. To monitor ongoing cost, inspect `snapshot_read_cost` and
`usage_write_cost` in Worker logs and D1 query insights. The local 5,001-record
benchmark measured four reads for statistics and ten for the full snapshot data
batch. See [statistics design](statistics.md) for the seven-day detailed-data and
30-day summary retention policy.

## November 13 write-budget rollout

Rows written had reached 41.6k of the free tier's 100k daily quota, with rows read
at 263.81k of 5M. Query insights for the previous day attributed the largest
shares to usage observation inserts (16.7k), the hourly archive update (10.9k),
usage record inserts (9.6k), and event inserts (6.7k). The Worker was deployed as
version `3357669e-6a30-4521-bde8-3ec8b2df3065`, carrying the 2026-11-12 pricing
catalog, and then `0017_prices_20261112.sql` and `0018_write_budget.sql` were
applied. Production `EXPLAIN QUERY PLAN` confirmed the cumulative-sample lookup
uses `cumulative_stream`, and an authenticated snapshot returned HTTP 200.
See [write budget](statistics.md#write-budget).

## November 18 pricing refresh

Version `a1fe83c3-d8be-4235-bb81-25db91183f3f` carries the 2026-11-18 catalog,
reviewed against both provider pages. `0019_prices_20261118.sql` was applied
after the deployment and queued 77 retained records of changed models; the
hourly job reprices them. See [token pricing](pricing.md).

## Credentials and connecting clients

Initial credentials were generated privately on the deploying machine under:

```text
~/.config/ai-agents/collector/production/
  reader/credential.token       read access for viewers
  reader/identity.json
  desktop/credential.token      write access bound to installation desktop
  desktop/identity.json
```

Token files have mode 0600 and are not in the repository. The database contains only token hashes.
Use the read token with a viewer and the desktop write token with the `desktop` reporter installation.
Provision separate write credentials for additional installations rather than copying one machine's identity.

Deployment does not install hooks, change the desktop widget, or enable a local reconciliation timer.
See the [reporter guide](../reporters/rust/README.md) and
[AwesomeWM client guide](../clients/awesomewm/README.md) for those steps.

## Publishing updates

From `collector/`, after reviewing changes and running checks:

```sh
pnpm check
pnpm test
pnpm exec wrangler deploy --dry-run
pnpm exec wrangler d1 migrations apply ai-agents --remote
pnpm exec wrangler deploy
node scripts/compact-usage.mjs --remote
```

For additional credentials, the provisioner generates a private SQL file without changing the database
unless `--local` is supplied. Apply the generated SQL to the intended remote database explicitly:

```sh
pnpm provision --workspace personal --installation another-machine \
  --scope write --output /private/new-credential-directory
pnpm exec wrangler d1 execute ai-agents --remote \
  --file /private/new-credential-directory/provision.sql
```

The first remote migration exposed a parsing difference between local execution and D1's remote SQL endpoint.
Migration `0001.sql` now parenthesizes `CASE` expressions to keep trigger bodies intact.
All four migrations applied successfully; the collector tests include a regression check for swallowed DDL statements.

On September 9, migrations `0005_codex_responses.sql`, `0006_astra_prices.sql`,
`0007_claude_usage_duplicates.sql`, and `0008_codex_response_cutover.sql` were also applied remotely. They recover exact
Codex response accounting, add published Astra API estimates, and tolerate repeated
Claude content-block timestamps without double counting. Updated reporters are
installed on Desktop, `yoga-arch`, and `karry`. The Worker now checks each distinct
run's ownership once per usage request, avoiding repeated database round trips
for batches from the same transcript. Earlier cumulative history is retained when
a thread spans an upgrade to per-response records.

Before the quota outage, live verification on `yoga-arch` confirmed the running AwesomeWM widget receives
three live sessions, zero stale/unverified sessions, complete usage coverage, and
priced totals for both agents. All three reporter outboxes and quarantine queues
were empty; recovered Claude warning markers were archived after acknowledgement.

## Immediate background delivery

On September 10, Desktop, `yoga-arch`, and `karry` were updated with
`ai-agents-upload.path` and `ai-agents-upload.service`. Hooks now queue locally;
the path watcher starts uploads immediately, using ten-second request timeouts
and retrying pending work independently of the five-minute reconciliation timer.
Existing proxy environment drop-ins are also installed for the uploader.

A live Desktop hook returned in 0.093 seconds and its updated activity timestamp
reached the running Yoga AwesomeWM client in 3.001 seconds. Token usage extraction
remains on the five-minute reconciliation schedule. Reporter validation passed
20 tests plus ShellCheck and systemd unit verification.

On September 10, `rain` was added with its own installation-scoped write token,
Codex-only hooks, immediate background delivery, and the reconciliation timer.
Its reporter reaches the custom collector domain directly. The initial presence
was visible in the Yoga client with usage capability enabled; an end-only hook
probe confirmed the outbox drains through the background uploader.

## Verification

The deployed service passed these checks:

- Missing credentials return 401; write credentials cannot read snapshots (403).
- A read credential returns the initialized personal workspace (200).
- Authenticated WebSocket upgrade returns 101 and the `ready` message.
- Text `ping` receives the runtime's `pong` response.
- After an idle interval, lifecycle ingestion, duplicate retry, fresh presence, and usage ingestion succeed
  and produce a WebSocket invalidation and updated snapshot in an isolated verification workspace.

The verification workspace and its credentials were removed after testing. These checks verify live connectivity
and notification behavior; they do not measure billing or directly observe the runtime's internal hibernation decisions.

This machine requires its outbound HTTPS proxy to reach the hosted WebSocket. The default GLib proxy resolver
failed its direct TLS connection, so the live WebSocket check explicitly used the existing proxy.
The unmodified AwesomeWM smoke test did not connect with that default resolver; configure the desktop's proxy
resolver before using it from this network. No TLS verification was disabled.

The repository was not pushed as part of deployment.

## Rust daemon rollout (2026-09-10)

The preceding background-uploader work was saved in local commit `1ffcdd1` before
starting the daemon rewrite. At approximately 11:22 Singapore time, ArchDell,
YogaArch, Karry, and Rain were running `~/.local/bin/ai-agents daemon` under one
`ai-agents.service` each. The legacy reconciliation timers and upload path
watchers were disabled. Existing credentials, run identities, outboxes, and
transcript cursors were reused; Rain retained Codex-only hook registration.

The updated legacy hook shim forwards cached hook commands to the Rust binary.
Desktop and Karry retain their existing proxy environment files through migrated
service drop-ins. All four queues were empty after migration, with zero new
quarantined records, and Yoga's connected viewer received their presence reports.
Desktop still reports incomplete coverage for its pre-existing missing transcript;
the daemon does not treat unavailable evidence as complete usage.

The Desktop canary exposed archived shell runs retaining old execution sequence
counters. The fix closes archived records locally without emitting lifecycle
events: the collector already supersedes those generations. A regression test
covers the migration. The seven rejected canary-generated events and their
matching diagnostic markers were moved to the private local directory
`~/.local/state/ai-agents/maintenance/rust-canary-20260910`; no usage evidence was
removed. The corrected binary was installed before migrating the other machines.

The release binary measured 2.9 MB; an isolated local test measured 1.6 ms median
hook latency, 2.7 ms p95, 4,680 KiB daemon RSS, one thread, and no additional HTTP
requests or measurable CPU time over a 35-second idle sample. After connecting to production, RSS across the four
machines ranged from 5,760 to 6,260 KiB (about 5.6–6.1 MiB). See the
[daemon guide](../reporters/rust/README.md) for timing, state bounds, and rollback.


## Web panel and CLI rollout (2026-09-10)

The shared systemd units and Linux guide were committed locally as `a3e5424`
before beginning this feature. Applied `0010_browser_access.sql` to production
D1, then deployed Worker version `d3483d5a-f936-4571-acd9-dc8a86bd790c` with its
four static web assets. The public homepage is available on the custom domain
and workers.dev hostname, with CLI login instructions.

Updated the Rust binary on ArchDell, YogaArch, Karry, and Rain. `ai-agents status`
now prints a readable summary; `status --json` retains machine-readable output.
`ai-agents web --expires 10m` creates a single-use login link. Each remote copied
installation now also includes the versioned `systemd/` assets beside `install.py`;
all four services use the shared user unit and retain their existing proxy drop-ins.
Rain remains Codex-only.

Karry's proxy previously existed only in its systemd environment. Added the same
proxy as `proxy_url` in its private reporter configuration so both CLI and daemon
can use it; the previous file is `~/.config/ai-agents/config.json.before-web-proxy`.
The shared HTTP client respects NO_PROXY exclusions. Verified link generation on
all four machines. Short-lived verification links were allowed to expire.

A live Chromium verification generated a link through the installed CLI, redeemed
it, confirmed removal of the URL fragment, and received a live snapshot showing
all four machines. Reload preserved browser access. Sign-out revoked that test
browser credential and cleared localStorage. No JavaScript errors were observed.
The verification used this machine's existing HTTPS proxy with normal TLS checks.

Validation passed: collector type checks and 27 runtime tests, four Rust unit
tests, 20 Rust-reporter/CLI/installer integration tests, 22 legacy reporter tests,
ShellCheck, Lua/client checks, and five Chromium end-to-end tests. Browser tests
cover live usage without idle polling, login persistence, consumed links, logout,
metadata injection, filtering, mobile overflow, and outage recovery. Worker
packaging dry-run also passed.


## Standardized reporter domain (2026-09-10)

All four reporter configurations (ArchDell, YogaArch, Karry, and Rain) now use
`https://ai.wooparadog.info`. Updated ArchDell and Karry; YogaArch and Rain already
had this URL. Restarted all four daemons to load their configuration. Credentials,
installation IDs, and proxy settings were preserved. Changed files have adjacent
`*.before-custom-domain.20260910134515` backups.

Yoga's `~/.config/ai-agents/viewer.json` now uses the custom domain too. Its
AwesomeWM `local.lua` and live cloud connection already used that domain.
The workers.dev alias remains enabled on the Worker for compatibility.


## Web token management (2026-09-10)

Applied `0011_token_management.sql` to production D1 and deployed Worker version
`ccf28b4b-4072-4f56-b76f-33f6bb3c3f99`. The web panel now has a Tokens page for
creating read/write credentials, editing labels and expiry, and revoking tokens.
Existing browser credentials remain read-only. A new login generated with
`ai-agents web --manage-tokens` explicitly authorizes token management.

Updated the Rust CLI binary on ArchDell, YogaArch, Karry, and Rain, preserving
all reporter configuration, proxy settings, and hook registrations. Restarted
all four user services successfully. Both default and management login links
retain their existing single-use and expiry behavior.

Live Chromium verification on `https://ai.wooparadog.info` created a temporary
read token, confirmed snapshot access (200), edited its label, revoked it through
the page, and confirmed subsequent authentication failed (401). Closing the
creation dialog cleared its secret. The temporary management browser session
was signed out and revoked after verification. No JavaScript errors occurred.
Revoked metadata remains for bounded cleanup; existing reporter and viewer
credentials were not changed by the verification.

Validation passed: 34 collector runtime tests, four Rust unit tests, 21 Rust
reporter/CLI/installer integration tests, 22 legacy reporter tests, and eight
Chromium end-to-end tests, plus type checks, Clippy, formatting, ShellCheck, and
Lua/client checks. Desktop/mobile token screens were visually reviewed. Tests
cover authorization, workspace isolation, one-time secret disclosure, expiry,
concurrent edits, protected login credentials, write-token installation binding,
derived browser revocation, pagination, and revoked-token retention.


## Hostname defaults and write-token rotation (2026-09-10)

Applied `0012_installation_hostname.sql` and deployed Worker version
`7d82ad71-f6c8-4548-8288-1ef197e9898d`. Reporter presence now records the Linux
hostname independently of the installation display label. Write-token creation
uses that hostname when a label is omitted/blank; the web form pre-fills it while
preserving custom names. The provisioner defaults to its local hostname, with
`--hostname` for another machine and `--label` for an explicit custom name.

Regenerated the installed write credentials for `desktop`, `yoga-arch`, `karry`,
and `rain`, labelled `ArchDell`, `YogaArch`, `Karry`, and `Rain`, respectively.
Each replacement was installed atomically and authenticated successfully before
the old credential was revoked. Updated the reporter binaries and restarted the
four services. Installation IDs, configuration URLs, proxies, session identities,
and usage state were preserved. Read credentials were not rotated.

Private provisioning records are under
`~/.config/ai-agents/collector/production/rotation-hostnames-20260910141122/` on
ArchDell. Canonical operator `credential.token` and `identity.json` copies in each
installation directory were also updated. Each reporting host retains the revoked
old credential as `~/.config/ai-agents/write.token.before-hostname-rotation.20260910141122`.
The old credentials are unusable; browser logins derived from them require a new
`ai-agents web` link (add `--manage-tokens` for token administration).

Validation passed: 35 collector tests, nine browser tests, Clippy/format checks,
and release build. Provisioner checks covered default hostname, explicit remote
hostname, custom label, and private credential permissions. All replacement
credentials authenticated and all old credentials returned HTTP 401. The four
daemons remained running with no queued uploads or quarantined records.


## Collapsed revoked tokens (2026-09-10)

Deployed Worker version `644a2382-3a20-4197-adb4-857bcfe9a20b`. Revoked token
metadata now appears in a collapsed-by-default section with a count of loaded
records. Active and expired credentials remain in the main list. The section
supports keyboard expansion and preserves its open/closed state across list
reloads. All nine browser tests and the Worker packaging check passed.


## Jackson-Arch Codex installation (2026-09-10)

Installed the Rust reporter on `Jackson-Arch` for user `wooparadog`, using a new
installation `jackson-arch` and a dedicated write token labelled `Jackson-Arch`.
The collector URL is `https://ai.wooparadog.info`. Deployment files are under
`~/.local/share/ai-agents/rust/`, with the executable in `~/.local/bin/ai-agents`.
The installer registered only Codex hooks in `~/.codex/hooks.json`; the checksum
of existing Claude settings was unchanged.

Enabled `ai-agents.service` and user lingering so the daemon starts with the user
manager at boot and continues after logout. Verified the unit with systemd,
credential authentication, a durable end-only installation hook, an empty upload
queue, and no quarantined records. The write credential is mode 0600; private
operator copies are in `~/.config/ai-agents/collector/production/jackson-arch/`
on ArchDell. Codex may require accepting its hook-trust prompt before native
agent events fire; the reporter hook transport was verified directly.


## Pricing and idle workload rollout (2026-09-11)

Deployed Worker version `fa3f752b-22b0-467d-8143-3a92226eac90` to
`https://ai.wooparadog.info` with migrations `0013_accurate_pricing.sql` and
`0014_idle_workload.sql`. The maintenance/recovery schedule is hourly. Empty idle
reporters suppress repeated acknowledgements, presence publication is coalesced,
and hidden browser tabs pause subscriptions. Live-process leases remain unchanged.
The existing token-management functionality was preserved during deployment;
its pre-existing working-tree changes are not part of the pricing/workload commit.

Reset the `personal` workspace's telemetry at `1789100520357` milliseconds
(2026-09-11 04:22:00.357 UTC). The transactional reset preserved credentials,
installations and live run identities. Pre-reset usage replay is ignored.

Updated and restarted the reporters on ArchDell, YogaArch and Karry. All three
run the release binary with SHA-256
`a0d6177dbf98185303f12f811205e1d93aeee695b65cb412a113aea47c9772c2`.
The prior binary is retained as `~/.local/bin/ai-agents.before-pricing-idle-20260911`.
Rain could not be resolved and Jackson's SSH connection timed out, so their
reporter upgrades remain pending; rerun deployment when those hosts are reachable.

The first migration attempt encountered the remote D1 parser's unparenthesized
`SELECT CASE` limitation. The deployment command that followed was rolled back to
`644a2382-3a20-4197-adb4-857bcfe9a20b`. After parenthesizing the expression and adding
a regression check, both migrations succeeded remotely before the final deployment.
The failed migration was verified to have rolled back its schema changes.

Validation included 52 collector tests, 10 browser tests, 8 Rust unit tests,
22 reporter integration tests, 25 shell tests, Clippy, formatting, release and
Worker packaging checks, and 191 matching pricing-feed comparisons. The scoped
commit separately passed 44 collector tests without unrelated token-management
edits. The browser idle test advances thirty minutes while hidden and verifies
no requests; the reporter idle test covers eight simulated hours plus restart
and live-process renewal behavior.


Follow-up deployment `9f62603f-947c-46f2-bfb3-378c70228c99` adds handling for
Claude's `inference_geo: "not_available"` sentinel, observed during live validation.
Migration `0015_unavailable_inference_geo.sql` queues the affected retained records
for standard/global estimated pricing while preserving the raw metadata. Final
collector validation passed 53 tests. No reporter binary change was required.
One closed Claude session on ArchDell has a missing local transcript; it continues
to mark usage coverage incomplete. Reporter uploads themselves had no errors or
quarantined records after the rollout.


## October model pricing refresh (2026-10-07)

Deployed Worker version `35a4f0e0-c38f-4a61-8260-45e7110a8af3` with catalog
`2026-10-07`. Added GPT-6 Sol, GPT-6 Luna, GPT-6.1 Sol, Claude Opus 5.5, Claude
Sonnet 5.5, GPT-Rosalind Research, and the previously missing Davinci/Babbage 002
entries. Added published GPT-6 Astra Ultrafast prices and restricted that tier to
global/US processing. The catalog now contains 81 canonical model entries.

The repeatable `pnpm -C collector prices:update` command uses
`https://www.llm-prices.com/current-v1.json` by default. The retrieved feed was
updated September 29, 2026; its 218 comparable prices matched with no missing
supported models. Provider pricing tables supplied cache-write, service-tier,
and other rules absent from the feed. The updater preserves absent models/rates,
records source hashes and evidence dates, previews changes by default, and writes
local artifacts only with `--write`. Repeating the sync produced no rate changes
or duplicate migration. The AwesomeWM legacy table was regenerated from the
same catalog; collector-mode viewers use the deployed prices directly.

Applied generated migration `0016_prices_20261007.sql` after deploying the matching
catalog, then drained the indexed repricing queue: 1,648 retained records updated.
Archived summaries were unchanged. Verified the queue was empty and the live
snapshot reported priced Claude Opus 5.5 usage. No reporter binary upgrade or
credential change was needed.

The first queue migration hit D1's stricter GLOB pattern complexity limit and
failed atomically. The generator now compares model prefixes and lengths separately
and uses short numeric predicates; this is regression-tested. The corrected
predicate was verified with a read-only remote query before applying the migration.

Validation passed: 59 collector runtime tests, eight updater/parser/migration tests,
TypeScript checks, source-feed audit, legacy Lua pricing test, generated-table
consistency, formatting, and Worker packaging.


## Rain reporter reinstall (2026-10-15)

Rain was reachable with an active older reporter and valid write credential, but
`~/.codex/hooks.json` was absent. Rebuilt the current Rust release and installed
it with `--agent codex --service`, restoring the five Codex hooks while preserving
Claude settings (verified by checksum), reporter identity, collector URL, and
credentials. Enabled user lingering for boot startup and operation after logout.

The deployed binary SHA-256 is
`468281e41d1304e6fbb8ec19003c6616cf8d9547f09f2d08f3d97422d4864b85`.
The previous binary is `~/.local/bin/ai-agents.before-install-20261015`.
Verified the systemd unit, matching binary checksum, and an end-only hook using
the registered hook command: delivery completed in 1.24 seconds with empty
inbox/outbox and quarantine. Codex may require trusting the restored hooks.


Rain's Claude Code hooks were also installed on October 15 using `--agent claude`.
Registered SessionStart, UserPromptSubmit, PermissionRequest, Notification, Stop,
and SessionEnd in `~/.claude/settings.json`. Existing non-hook Claude settings
and the Codex hook file were preserved; Claude's backup is
`~/.claude/settings.json.bak.20261015161310`. Both agents use the same running
reporter service and installation credential. Direct end-only hook delivery was
verified with no queued or quarantined records afterward.


## Background session identification rollout (2026-12-14)

Claude background sessions execute `.../claude/versions/<version>` directly, so
their process is named after the version and hooks could not identify it. They
were listed as unverified until the six-hour idle limit. ArchDell had logged 16
such sessions since the October 30 build started recording ancestry.

Installed the build from commit `82b3495` on ArchDell, YogaArch, Karry, Rain and
Jackson-Arch, SHA-256
`2410c49bdccdebdc27c3d5b8578a8f359746d436a19f48ef9689b682390355e1`.
Jackson-Arch was still on its September 10 build; the others were on October 30's.
This step replaced only the binary, not hooks, credentials or service units.
The previous binary is `~/.local/bin/ai-agents.before-background-fix.20261214`.

All five services restarted on the new binary with empty queues. The Rust
reporter integration tests passed against this release build. Identification was
tested with a process executed from a versioned path, not with a real Claude
background session.

Registered missing hooks the same day: Codex on ArchDell and Rain, whose
`~/.codex` had been recreated without `hooks.json`, and Claude on Jackson-Arch,
previously Codex only. An end-only hook run through each registered command
reached the collector with nothing left queued. The saved Codex hook approvals
on ArchDell and Rain match Karry's.


## tmux window highlighting rollout (2026-12-23)

Installed the build from commit `69d3cfb` on ArchDell, Karry, Rain and YogaArch,
SHA-256 `ed41a5776b29bbdc199cda644aeaacef95e69eba26fa44a72ee5de68ab27129b`, and
registered the optional [tmux hooks](tmux.md) for both agents. Jackson-Arch was
powered off and was updated later, as described below.

Existing reporter hooks were rewritten unchanged; on ArchDell their position, on
which Codex trust depends, was compared with the backup. The added Codex hooks
need approval through `/hooks` on each machine. Each `~/.tmux.conf.local` loads
`~/.config/tmux/ai-agents.conf` and has the highlight in both window formats;
running tmux servers were updated in place.

All four services run the new binary with empty queues. The previous binary is
`~/.local/bin/ai-agents.before-tmux.20261223`, and the tmux configuration backup
is `~/.tmux.conf.local.bak.20261223`.

Later that day, the same four machines were set to name windows after their agent
session: `~/.config/tmux/ai-agents-names.conf`, loaded from `~/.tmux.conf.local`,
whose previous version is `~/.tmux.conf.local.bak.20261223-names`. This changed no
binary, hook or service.

Jackson-Arch was started later the same day and got the same build, hooks and
both tmux files, with the same backup names. Its service runs the new binary, and
its existing hooks for both agents kept their content and position.


## tmux highlight fallback rollout (2026-12-24)

Installed the build from commit `cdb3b8a` on all five machines, SHA-256
`f2c2b2317e7e75d67d496aa7131ed1a68612e56d336b12143636e10574db803a`. Windows could stay
marked when a prompt was answered, or its subagent stopped, without a hook; the daemon
now [checks Claude's own status](tmux.md#how-a-request-is-cleared) once a minute.

This step replaced only the binary. All five services run it with empty queues. The
previous binary is `~/.local/bin/ai-agents.before-status-check.20261224`. Requests saved
by the earlier build lack the new fields; the one stuck window, on ArchDell, was reset
by hand.

Replaced later the same day, on all five machines, by the build from commit `12ed567`,
SHA-256 `d9cb87ff23e8634d7e30fb9f0d121065c8fecbb47b2adc058311fd0e14d27e99`. It watches
Claude's status files, so a highlight clears when the prompt is answered instead of at
the next one-minute check. Again only the binary changed; the previous one is
`~/.local/bin/ai-agents.before-status-watch.20261224`.


## Session names, Claude 5.6 prices and subagent usage (2026-12-24)

Session names: applied `0020_session_names.sql` and deployed Worker version
`c51793be-fdd8-41f1-b4cc-c82f2ca9a05b` from commit `f587874`.

The day's cost read about $30 because Claude Opus 5.6 and GPT-6.3 Astra had no price and
Claude subagents were never read. Deployed Worker version
`9d4f9b52-0323-4b59-92b9-46e80541d044` from commit `77b4c79`, then applied
`0021_prices_20261224.sql` and `0022_subagent_usage.sql`. The first repriced the retained
Opus 5.6 records as a group and queued 572 GPT-6.3 Astra records, which were drained with
`scripts/reprice-usage.mjs`. Two Opus records that an old Worker instance accepted just
after the migration were queued again by hand.

Installed the reporter build from commit `77b4c79` on all five machines, SHA-256
`46c407e3c22623589eede0a9e95b9107089ae5de8f35910de8517e960fbebe9d`. It also carries the
session names from `f587874`. This step replaced only the binary; the previous one is
`~/.local/bin/ai-agents.before-subagents.20261224`. The first scan also sends subagent
usage from the last seven days. Before the rollout, the build was run against copies of
ArchDell's transcripts for that week with a local collector: 24,149 requests became 543
records, with totals matching an independent count to within 0.02%.

Comparing the live totals with `ccusage` afterwards showed that Codex subagents were also
missing. All five machines now run the build from commit `433727c`, SHA-256
`aaf243a845a8c5fa5de2e33974e4d6f8e9f6bd77e5bbb5fb7eed10ce0d03405f`. Three combined Haiku 5.5
records accepted by the old Worker instance had lost `prompt_tokens` and used the
long-prompt price; the field was restored and they were repriced.

Codex session names followed the same day. All five machines run the build from commit
`c85f324`, SHA-256 `cdf20da195f4867383680b88ce77ac0e774843f45c9ec06d3834481571115767`.


## Moving usage evidence to the Durable Object (2026-12-25)

Deployed at 08:07, just after the daily quota reset, as Worker version `4d142ea9`; uploads
were refused for about eight seconds. The first upload copied about 12,000 records in one
call (586 ms of CPU), and no daily total fell. Version `5b6f48ed` followed at 10:44: the
flush had scanned every retained run once per changed run, 6,701 rows read for 7 runs, and
now reads about 50.

From 08:08 to 12:13, 2,118 usage records in 654 uploads cost D1 673 written rows in 41
flushes, instead of about 31,000 at the previous 13 per record and six per upload. The
Durable Object wrote 4,145 rows for them, not counting its alarms and state. No request or
hourly job failed. Hook events are now the largest D1 cost: 841 events at about 15 rows.

Migration `0023_usage_buffer.sql` and its Worker had to be deployed in this order, from
`collector/`. Reporters need no update; they keep and retry uploads that fail meanwhile.

```sh
node scripts/reprice-usage.mjs --remote                      # 1. empty the old repricing queue
pnpm exec wrangler d1 migrations apply ai-agents --remote    # 2. D1 stops accepting usage
pnpm exec wrangler deploy                                    # 3. deploy immediately after
```

The first upload or hourly job then copies the last seven days of evidence from D1. It
continues across requests until complete. Meanwhile snapshots show the totals in D1, and
uploads return 503 and are retried. The copy writes about one Durable Object row per
retained record, once. Check `usage_flush_cost` in the Worker logs a few minutes later:
its `rows_written` is what D1 now pays for usage.

These steps, a resumed session, a Worker restart, the five-minute flush and the return
below were rehearsed against local Workers with the installed reporter and the AwesomeWM
client, and on 2026-12-24 on Cloudflare with a separate Worker and database, since
deleted. There, 550 records were copied within five seconds of the deployment (28 ms of
CPU), 39 new records then cost D1 one flush of 8 rows, and the old Worker spent 45 rows on
3 records. A copy of 20,000 records, two calls of at most 30 D1 queries, ran only locally.
Right after either deployment some snapshots log `usage_buffer_unavailable`, because the
object still runs the other version; they use the totals in D1 and need no action.

If the Durable Object ever exhausts its own daily quota, uploads wait in the reporters
and snapshots fall back to the totals in D1. Viewers that are already open keep their
last state until the reset, because the fallback has a lower revision; new ones load it.

The copied D1 records expire over the following seven days at the previous cost of about
six rows each, so the full saving shows only after that.

**Going back** to the previous Worker loses the evidence, not the totals: usage accepted
since the move is no longer recognized, so a session resumed within seven days can be
counted twice. First let the object flush (five minutes without uploads), deploy the old
Worker, then run on D1: `DROP TRIGGER usage_moved`, recreate `usage_reprice` from
migration `0021`, and add 1,000,000 to `workspaces.revision` so that viewers accept the
lower D1 revision as new.

## tmux grouping (2026-12-25)

Applied `0024_tmux.sql`, which adds two empty columns, and deployed Worker version
`a1be5560-69ad-40ba-9530-96ce69d2d943` from commit `7716122`. Then replaced the reporter
binary on all five machines, SHA-256
`b2818aa4b096cd506aeb89ab8a19020a87c984922bc14d918f30b3d5a592d2b1`; the previous one is
`~/.local/bin/ai-agents.before-tmux.20261225`. Older reporters keep working without tmux
places. The AwesomeWM popup groups by tmux session from the same commit.
