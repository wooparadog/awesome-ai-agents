// Allow two five-minute reconciliation intervals before marking a reporter stale.
const PRESENCE_TTL_MS = 10 * 60 * 1000;

import { HttpError } from "./protocol";
import { bucketKey, type Bucket, type RunUsage } from "./usage-store";
import { dayBounds } from "./reporting-day";
export { dayBounds } from "./reporting-day";
type Counters = {
  input: number;
  output: number;
  cache_read: number;
  cache_write_5m: number;
  cache_write_1h: number;
};
const metrics = [
  "input",
  "output",
  "cache_read",
  "cache_write_5m",
  "cache_write_1h",
] as const;
type UsageRow = Record<string, unknown> &
  Counters & {
    agent: string;
    provider: string;
    model: string | null;
    incomplete: number;
    run_id?: string;
    rates: string | null;
  };
type Total = {
  tokens: number;
  dollars: number;
  priced: boolean;
  estimated: boolean;
  available: boolean;
  complete: boolean;
  model?: string | null;
};
const empty = (): Total => ({
  tokens: 0,
  dollars: 0,
  priced: true,
  estimated: false,
  available: false,
  complete: true,
});
function add(dst: Total, row: UsageRow): bigint {
  const rates = row.rates
    ? (JSON.parse(row.rates) as Record<string, number>)
    : {};
  let pico = 0n;
  dst.estimated = dst.estimated || rates._estimated !== 0;
  for (const metric of metrics) {
    const q = row[metric] || 0;
    dst.tokens += q;
    if (q && rates[metric] == null) dst.priced = false;
    else
      pico +=
        BigInt(q) *
        BigInt(rates[metric] || 0) *
        (rates._unit === 1e12 ? 1n : 1000n);
  }
  dst.dollars += Number(pico) / 1e12;
  dst.available = true;
  dst.complete = dst.complete && !row.incomplete;
  dst.model = row.model;
  return pico;
}
export function summarize(rows: unknown[]) {
  const result: Record<string, Total & { nano: bigint; pico: bigint }> = {};
  for (const value of rows) {
    const row = value as UsageRow;
    const total = (result[row.agent] ??= { ...empty(), nano: 0n, pico: 0n });
    total.pico += add(total, row);
    total.nano = total.pico / 1000n;
  }
  return result;
}
// Materialized statistics are a bounded set of day/model/price buckets, regardless
// of how many transcript records have been ingested. These are also benchmarked
// directly with D1's rows_read metadata in the regression suite.
export function statisticsQueries(
  env: Env,
  workspace: string,
  from: number,
  to: number,
) {
  return [
    env.DB.prepare(
      "SELECT * FROM usage_rollups WHERE workspace_id=? AND run_id='' AND day_start>=? AND day_start<? LIMIT 4097",
    ).bind(workspace, from, to),
    env.DB.prepare(
      `SELECT c.* FROM session_runs r INDEXED BY active_run_snapshot
      CROSS JOIN usage_rollups c ON c.workspace_id=r.workspace_id AND c.run_id=r.id
      WHERE r.workspace_id=? AND r.ended_at IS NULL AND c.day_start>=? AND c.day_start<? LIMIT 4097`,
    ).bind(workspace, from, to),
  ];
}
type Pending = { revision: number; buckets: Bucket[]; runs: RunUsage[] };
async function pendingUsage(
  env: Env,
  workspace: string,
  config: { revision: number; usage_reset_at: number },
  from: number,
  to: number,
) {
  try {
    return await env.SUBSCRIPTIONS.getByName(workspace).pendingUsage(
      {
        id: workspace,
        revision: config.revision,
        reset_at: config.usage_reset_at,
      },
      from,
      to,
    );
  } catch (error) {
    // Sessions and earlier totals are still worth showing, marked incomplete.
    console.warn(
      JSON.stringify({
        event: "usage_buffer_unavailable",
        reason: error instanceof Error ? error.message : String(error),
      }),
    );
    return null;
  }
}
const order = [
  "run_id",
  "day_start",
  "agent",
  "provider",
  "model",
  "rates",
] as const;
function overlay(
  stored: unknown[],
  pending: Pending | null,
  include: (run: string) => boolean,
): unknown[] {
  const changed = pending?.buckets.filter((b) => include(b.run_id)) ?? [];
  if (!changed.length) return stored;
  const rows = new Map(
    (stored as Bucket[]).map((bucket) => [bucketKey(bucket), bucket]),
  );
  for (const bucket of changed) rows.set(bucketKey(bucket), bucket);
  // A total that lost its last record remains only until D1 has dropped it too.
  // Keep D1's primary key order, which decides the model shown for an agent.
  return [...rows.values()]
    .filter((bucket) => bucket.records)
    .sort((a, b) => {
      for (const key of order)
        if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
      return 0;
    });
}
export async function snapshot(
  env: Env,
  workspace: string,
  range?: [number, number],
) {
  const now = Date.now();
  const config = await env.DB.prepare(
    "SELECT reporting_timezone,usage_reset_at,revision,(SELECT ready FROM statistics_state WHERE id=1) AS ready FROM workspaces WHERE id=?",
  )
    .bind(workspace)
    .first<{
      reporting_timezone: string;
      usage_reset_at: number;
      revision: number;
      ready: number;
    }>();
  if (!config) throw new HttpError(404, "workspace not found");
  if (!config.ready)
    throw new HttpError(503, "statistics migration in progress");
  const [from, to] = range || dayBounds(now, config.reporting_timezone);
  if (
    range &&
    (dayBounds(from, config.reporting_timezone)[0] !== from ||
      dayBounds(to - 1, config.reporting_timezone)[1] !== to)
  )
    throw new HttpError(400, "usage intervals must cover whole reporting days");
  if (
    to <= now - 30 * 86400000 ||
    from < dayBounds(now - 30 * 86400000, config.reporting_timezone)[0]
  )
    throw new HttpError(410, "statistics are retained for 30 days");
  // Read unwritten totals before D1. If they are written in between, both hold the
  // same absolute values; the other order could miss them. The revision was read
  // first of all, so it never claims more than this snapshot contains.
  const pending = await pendingUsage(env, workspace, config, from, to);
  const data = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT r.*,s.agent,s.native_session_id,i.label AS machine FROM session_runs r JOIN sessions s ON s.workspace_id=r.workspace_id AND s.id=r.session_id
      JOIN installations i ON i.workspace_id=r.workspace_id AND i.id=r.installation_id WHERE r.workspace_id=? AND r.ended_at IS NULL ORDER BY r.last_activity_at DESC LIMIT 1001`,
    ).bind(workspace),
    ...statisticsQueries(env, workspace, from, to),
    env.DB.prepare(
      "SELECT id,label,last_contact_at,capabilities_json FROM installations WHERE workspace_id=? AND disabled_at IS NULL LIMIT 1001",
    ).bind(workspace),
    env.DB.prepare(
      "SELECT * FROM usage_daily WHERE workspace_id=? AND day_start<? AND day_end>? LIMIT 1001",
    ).bind(workspace, to, from),
  ]);
  if (
    data[0].results.length > 1000 ||
    data[1].results.length > 4096 ||
    data[2].results.length > 4096 ||
    data[3].results.length > 1000
  )
    throw new HttpError(413, "snapshot too large; narrow usage interval");
  const active = new Set(data[0].results.map((r) => String(r.id)));
  const totals = overlay(data[1].results, pending, (run) => run === "");
  const runTotals = overlay(data[2].results, pending, (run) => active.has(run));
  const runUsage = new Map(pending?.runs.map((r) => [r.run_id, r]));
  const cost: Record<string, Total> = {};
  const perRun: Record<string, Total> = {};
  for (const value of totals) {
    const row = value as UsageRow & { id: string };
    add((cost[row.agent] ??= empty()), row);
  }
  if (data[4].results.length > 1000)
    throw new HttpError(413, "archive response too large");
  for (const r of data[4].results) {
    if (Number(r.day_start) < from || Number(r.day_end) > to)
      throw new HttpError(400, "archived usage requires whole reporting days");
    const c = (cost[String(r.agent)] ??= empty());
    c.tokens += Number(r.tokens);
    c.dollars += Number(BigInt(String(r.nano_usd))) / 1e9;
    c.priced = c.priced && !!r.priced;
    c.estimated = true; // Legacy archives have no per-request billing metadata.
    c.complete = c.complete && !!r.complete;
    c.available = true;
  }
  for (const value of runTotals) {
    const row = value as UsageRow & { run_id: string };
    add((perRun[row.run_id] ??= empty()), row);
  }
  console.info(
    JSON.stringify({
      event: "snapshot_read_cost",
      rows_read: data.reduce((n, r) => n + r.meta.rows_read, 0),
      buffer_rows_read: pending?.rows_read ?? null,
      statistics_buckets: totals.length + runTotals.length,
    }),
  );
  const agents: Record<string, Record<string, unknown>[]> = {};
  let total = 0,
    busy = 0,
    asking = 0,
    done = 0,
    stale = 0,
    unverified = 0;
  let next = to;
  for (const row of data[0].results) {
    const latest = runUsage.get(String(row.id));
    const r = latest
      ? {
          ...row,
          usage_model: latest.model,
          usage_observed_at: latest.observed_at,
        }
      : row;
    const expiry =
      r.presence_received_at == null
        ? null
        : Math.min(
            Number(r.presence_received_at) + PRESENCE_TTL_MS,
            Number(r.last_alive_observed_at) + PRESENCE_TTL_MS,
          );
    const freshness =
      expiry == null ? "unverified" : expiry <= now ? "stale" : "live";
    if (freshness === "live") {
      total++;
      busy += Number(r.state === "busy");
      asking += Number(r.state === "asking");
      done += Number(r.state === "done");
      next = Math.min(next, expiry!);
    } else if (freshness === "stale") stale++;
    else unverified++;
    const agent = String(r.agent);
    cost[agent] ??= empty();
    (agents[agent] ??= []).push({
      ...r,
      freshness,
      presence_expires_at: expiry,
      usage: {
        ...(perRun[String(r.id)] || empty()),
        model: r.usage_model || r.model || null,
      },
    });
  }
  const installations = data[3].results.map((r) => ({
    id: String(r.id),
    label: String(r.label),
    last_contact_at: Number(r.last_contact_at),
    capabilities: JSON.parse(String(r.capabilities_json)) as {
      usage?: boolean;
      dropped?: number;
    },
  }));
  const complete =
    pending !== null &&
    installations.length > 0 &&
    installations.every(
      (i) =>
        i.capabilities.usage === true &&
        !i.capabilities.dropped &&
        Number(i.last_contact_at) > now - PRESENCE_TTL_MS,
    );
  for (const c of Object.values(cost)) c.complete = c.complete && complete;
  return {
    revision: config.revision + (pending?.revision ?? 0),
    server_time: now,
    from,
    to,
    timezone: config.reporting_timezone,
    next_refresh_at: next,
    total,
    busy,
    asking,
    done,
    stale,
    unverified,
    agents,
    order: Object.keys(agents).sort(),
    cost,
    installations,
    usage_complete: complete,
    usage_reset_at: config.usage_reset_at,
  };
}
