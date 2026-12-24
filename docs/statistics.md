# Compact statistics and D1 read budget

The September 9 outage exhausted D1's free daily read quota. Query insights showed
263 usage calculations scanning 4,631,006 rows, plus 846,541 reads attaching usage
to sessions. A fast query was still expensive because D1 meters rows scanned.

## Read path

Snapshots query `usage_rollups` by workspace, run, and reporting day. The empty
run ID identifies deduplicated workspace totals. A separate indexed query starts
from active runs and reads their compact buckets. There is no raw-usage join,
window function, or per-record pricing lookup on this path.

The workerd/D1 regression fixture has 5,001 usage records and one active run:

| Measurement | Rows read |
| --- | ---: |
| Previous usage calculation alone | 170,036 |
| New workspace and run statistics queries together | 4 |
| New snapshot data batch, including state and installations | 10 |

Authentication and the workspace configuration lookup add a few indexed reads.
The tests assert that adding detailed history does not increase the statistics
read count, and that the snapshot data batch stays below 50 reads. These are local
runtime measurements; production logs expose the same counters for verification.

## Write budget

D1's free tier allows 100,000 rows written per day, and every index entry
counts as a written row. Production query insights on November 13 showed
usage observations, usage inserts, and the hourly archive step as the largest
writers. Migration `0018_write_budget.sql` drops six indexes that no query or
trigger needed, and adds a partial `cumulative_stream` index so trigger lookups
of later cumulative samples stay bounded without charging delta records.

| Measurement (workerd D1) | Before | After |
| --- | ---: | ---: |
| Rows written, 64-record usage batch | 1,174 | 854 |
| Rows written, 16-event batch | 275 | 244 |
| Rows read, 40th 16-record batch in one stream | 294 | 294 |

These figures describe the D1 usage tables that the [usage buffer](#usage-buffer)
replaced.

### Subagents and rate limiting

By December 24 a busy day wrote about 100,000 rows, before counting Claude subagents,
which make most requests: up to 5,000 a day on one machine. The Rust reporter therefore
combines subagent usage and sends it at most every ten minutes per session, instead of
one record per request. The request rate limit moved from a D1 counter, about a tenth of
all writes, to a Workers rate limiting binding. That binding counts per Cloudflare
location, so the limit of 600 requests per minute is approximate.

Migration `0021_prices_20261224.sql` repriced Claude Opus 5.6 as a group. Its records
shared one billing context, so moving whole daily buckets replaced about 12 written
rows per record with two.

### Usage buffer

One usage record cost 13 written rows in D1, an upload six more, and expiry about six
per record. Uploads carry fewer than two records on average, so usage took most of the
daily quota. Migration `0023_usage_buffer.sql` moves the evidence into the workspace's
`Subscriptions` Durable Object, which has a separate daily allowance of 100,000 written
rows. D1 receives only changed daily totals, at most every five minutes.

Replaying the uploads of December 24 up to 17:45 (1,061 uploads, 1,768 records, 48
sessions) in workerd:

| Rows written for usage | Before | After |
| --- | ---: | ---: |
| D1 | about 30,000 | 1,570 |
| Durable Object, no viewer connected | 0 | about 5,000 |
| Durable Object, viewer connected | about 6,600 | about 11,600 |

The "before" values are calculated from measured costs per upload. Hook events and
presence still write to D1 directly.

## Write path and correctness

`src/usage-store.ts` keeps short-lived evidence in the Durable Object's SQLite storage,
one row per record: its counters, resolved rates, and the runs that observed it. One
transaction stores the records, adjusts the daily buckets, and advances the usage
revision. Copies and retries preserve native identities and do not increase workspace
totals. A resumed run gets its own total without its usage counting again globally.

- **Live reads.** Snapshots first ask the object for totals that D1 does not have yet,
  then read D1 and replace the matching buckets. Costs are never delayed by the buffer.
- **Flush.** An alarm writes changed buckets to `usage_rollups` as absolute values, so
  repeating a write after a lost reply is harmless. If D1 refuses, the object retries
  with backoff and keeps serving the values.
- **Revisions.** Viewers see D1's workspace revision plus the object's usage revision.
  Usage uploads therefore notify viewers without writing to D1.
- **Reset.** Every flush statement checks `usage_reset_at`, so a telemetry reset cannot
  be undone by totals that were still buffered.
- **Outage.** If the object is unavailable, snapshots show sessions and the totals in D1,
  marked incomplete. Usage uploads fail and reporters retry them.

For legacy cumulative records, a predecessor lookup normalizes the new sample; its
immediate successor is corrected when a late sample arrives. Model changes and missing
baselines retain explicit incomplete/unpriced attribution. Exact Codex responses remove
superseded cumulative contributions.

Rates are resolved when a record is stored. After a deployment with a new catalog, the
next upload or hourly job reprices all retained evidence once. See
[token pricing](pricing.md).

`test/equivalence.test.ts` sends the same randomized traffic through the former D1
implementation and this one, also switching over midway, and requires equal totals.

## Storage and maintenance

- Detailed usage and lifecycle records: seven-day window, bounded hourly pruning.
- Daily workspace/run/model/rate statistics: 30 days, whole reporting days.
- Cumulative baselines: at most one older sample per stream, within 30 days.
- Closed-run private metadata: stripped after seven days; unreferenced ended
  identities are removed after 30 days. Active runs remain tracked.
- Full transcript history: stays on the reporting machines.

The Durable Object expires its evidence once a day; compact totals in D1 survive. Replays
older than seven days are acknowledged as ignored, preventing double counting after
their identity records are removed. In D1, each cleanup operation processes at most 500
rows; indexes avoid scanning current history just to discover that nothing has expired.

## Existing database migration

Apply `0009_compact_statistics.sql`, deploy the new Worker, then run
`node scripts/compact-usage.mjs --remote` from `collector/`. The backfill is
restartable and skips already converted records. It preserves existing daily
statistics within the 30-day window before normal seven-day pruning begins.
Snapshots return 503 while conversion is incomplete, and old Worker versions
cannot insert unprojected usage. New ingestion already updates compact buckets.

The daily quota outage cannot be undone by changing a query: database access
remains blocked until Cloudflare resets the quota or the account plan changes.
No billing upgrade is needed to deploy this optimization.
