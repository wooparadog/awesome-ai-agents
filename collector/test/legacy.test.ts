import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { ingest } from "../src/ingest";
import { retain } from "../src/retention";
import { dayBounds, snapshot } from "../src/snapshot";
import type { Identity } from "../src/auth";
import { legacyUsage as usage } from "./legacy-usage";
import { reprice } from "./legacy-reprice";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
// Behavior of databases whose usage evidence has not moved to the Durable Object.
beforeAll(async () => {
  await applyD1Migrations(
    env.DB,
    TEST_MIGRATIONS.filter((m) => !m.name.startsWith("0023")),
  );
});
const opus = (id: string, changes: Record<string, unknown> = {}) => ({
  run_id: "opus-a",
  agent: "claude",
  provider: "anthropic",
  native_record_id: id,
  stream_id: id,
  counter_epoch: "0",
  model: "claude-opus-5-6",
  occurred_at: Date.now() - 1000,
  measurement_kind: "delta",
  counters: { input: 10, output: 1000, cache_read: 5000, cache_write_1h: 70 },
  pricing: {
    service_tier: "standard",
    speed: "standard",
    inference_geo: "global",
  },
  ...changes,
});
async function opusWorkspace(workspace: string) {
  const who: Identity = {
    id: workspace,
    workspace_id: workspace,
    installation_id: "machine",
    scope: "write",
    expires_at: null,
  };
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)",
    ).bind(workspace, workspace, Date.now()),
    env.DB.prepare(
      "INSERT INTO installations(workspace_id,id,label,created_at) VALUES(?,'machine','machine',?)",
    ).bind(workspace, Date.now()),
  ]);
  const runs = ["a", "b"].map((name) => `${workspace}-${name}`);
  for (const run of runs)
    await ingest(env, who, {
      events: [
        {
          event_id: run,
          installation_id: "machine",
          execution_id: run,
          run_id: run,
          run_generation: 1,
          sequence: 1,
          observed_at: Date.now(),
          agent: "claude",
          native_session_id: workspace,
          source_event: "SessionStart",
          data: {},
        },
      ],
    });
  return { who, runs };
}
const statistics = async (workspace: string) =>
  (
    await env.DB.prepare(
      `SELECT run_id,rates,input,output,cache_read,cache_write_1h,records FROM usage_rollups
      WHERE workspace_id=? ORDER BY run_id,rates`,
    )
      .bind(workspace)
      .all()
  ).results;

it.each(["one shared", "a second"])(
  "migration 0021 reprices Opus 5.6 exactly like the repricer, with %s billing context",
  async (contexts) => {
    const workspace = contexts === "a second" ? "bulk-mixed" : "bulk";
    const { who, runs } = await opusWorkspace(workspace);
    const at = (run: string) => ({ run_id: run });
    // Usage from before the price was added...
    await usage(env, who, {
      records: [
        opus(workspace + 1, at(runs[0])),
        opus(workspace + 2, at(runs[0])),
        opus(workspace + 2, at(runs[1])),
        ...(contexts === "a second"
          ? [
              opus(workspace + 3, {
                ...at(runs[0]),
                pricing: { service_tier: "standard", speed: "fast" },
              }),
            ]
          : []),
      ],
    });
    const priced = await statistics(workspace);
    await env.DB.prepare(
      "UPDATE usage_records SET resolved_rates='{}',pricing_version='2026-11-18' WHERE workspace_id=?",
    )
      .bind(workspace)
      .run();
    expect((await snapshot(env, workspace)).cost.claude.priced).toBe(false);
    // ...and a record that arrived between the deployment and the migration.
    await usage(env, who, { records: [opus(workspace + 4, at(runs[1]))] });
    const migration = TEST_MIGRATIONS.find((m) => m.name.startsWith("0021_"))!;
    await env.DB.batch(migration.queries.map((q) => env.DB.prepare(q)));
    const queued = await reprice(env);
    expect(queued).toBe(contexts === "a second" ? 3 : 0);
    const cost = (await snapshot(env, workspace)).cost.claude;
    expect(cost.priced).toBe(true);
    const each = (10 * 4 + 1000 * 20 + 5000 * 0.2 + 70 * 8) / 1e6;
    expect(cost.dollars).toBeCloseTo(
      each * (contexts === "a second" ? 5 : 3),
      12,
    );
    // Removing the late record leaves exactly the originally priced statistics.
    await env.DB.prepare(
      "DELETE FROM usage_contributions WHERE workspace_id=? AND id=(SELECT id FROM usage_records WHERE workspace_id=? AND native_record_id=?)",
    )
      .bind(workspace, workspace, workspace + 4)
      .run();
    expect(await statistics(workspace)).toEqual(priced);
  },
);
it("prunes detailed usage while retaining compact totals and a cumulative baseline", async () => {
  const w = "archive",
    now = Date.now(),
    old = now - 10 * 86400000;
  await env.DB.prepare(
    "INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)",
  )
    .bind(w, w, now)
    .run();
  await env.DB.prepare(
    "INSERT INTO installations(workspace_id,id,label,created_at) VALUES(?,?,?,?)",
  )
    .bind(w, "a", "a", now)
    .run();
  for (const [id, time, input] of [
    ["a", old, 100],
    ["b", old + 1000, 200],
    ["c", now, 300],
  ] as const) {
    await env.DB.prepare(
      `INSERT INTO usage_records(workspace_id,id,installation_id,agent,provider,native_record_id,stream_id,counter_epoch,
      model,occurred_at,received_at,measurement_kind,input,output,cache_read,cache_write_5m,cache_write_1h,payload_hash,day_start,day_end)
      VALUES(?,?,?,'codex','openai',?,'stream','0','unknown',?,?,'cumulative',?,0,0,0,0,?,?,?)`,
    )
      .bind(
        w,
        id,
        "a",
        id,
        time,
        time,
        input,
        id,
        ...dayBounds(time, "Asia/Singapore"),
      )
      .run();
  }
  while (await reprice(env)) {
    /* Upgrade old evidence before retention. */
  }
  await retain(env, now);
  await retain(env, now + 3600000);
  const current = await env.DB.prepare(
    "SELECT input,incomplete FROM usage_deltas WHERE workspace_id=? AND id=?",
  )
    .bind(w, "c")
    .first();
  expect(current).toEqual({ input: 100, incomplete: 0 });
  const total = await env.DB.prepare(
    "SELECT SUM(input+output+cache_read+cache_write_5m+cache_write_1h) AS tokens FROM usage_rollups WHERE workspace_id=? AND run_id='' AND day_start<?",
  )
    .bind(w, now - 7 * 86400000)
    .first();
  expect(total).toEqual({ tokens: 100 });
  expect(
    await env.DB.prepare(
      "SELECT id FROM usage_records WHERE workspace_id=? AND id=?",
    )
      .bind(w, "a")
      .first(),
  ).toBeNull();
  expect(
    await env.DB.prepare(
      "SELECT id FROM usage_records WHERE workspace_id=? AND id=?",
    )
      .bind(w, "b")
      .first(),
  ).not.toBeNull();
});
