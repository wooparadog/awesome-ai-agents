import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { beforeAll, expect, it, vi } from "vitest";
import { ingest, usage } from "../src/ingest";
import { snapshot } from "../src/snapshot";
import { publishPending } from "../src/subscriptions";
import { retain } from "../src/retention";
import type { Identity } from "../src/auth";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
beforeAll(async () => {
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});
let sequence = 0;
async function setup() {
  const workspace = `stats-${++sequence}`;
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
      "INSERT INTO installations(workspace_id,id,label,created_at,last_contact_at,capabilities_json) VALUES(?,'machine','machine',?,?,?)",
    ).bind(
      workspace,
      Date.now(),
      Date.now(),
      JSON.stringify({ usage: true, dropped: 0 }),
    ),
  ]);
  const event = {
    event_id: workspace,
    installation_id: "machine",
    execution_id: workspace,
    run_id: workspace,
    run_generation: 1,
    sequence: 1,
    observed_at: Date.now(),
    agent: "codex",
    native_session_id: workspace,
    source_event: "UserPromptSubmit",
    data: { model: "gpt-6-astra" },
  };
  await ingest(env, who, { events: [event] });
  return { workspace, who, event };
}
function record(run: string, id: string, time = Date.now()) {
  return {
    run_id: run,
    agent: "codex",
    provider: "openai",
    native_record_id: id,
    stream_id: run,
    counter_epoch: "responses-v1",
    model: "gpt-6-astra",
    occurred_at: time,
    measurement_kind: "delta",
    counters: { input: 80, cache_read: 20, output: 5 },
  };
}
it("materializes exact totals once while attaching copies to resumed runs", async () => {
  const { workspace, who, event } = await setup();
  const rows = [
    record(workspace, `${workspace}-a`),
    record(workspace, `${workspace}-b`),
  ];
  const initialRevision = (await snapshot(env, workspace)).revision;
  await usage(env, who, { records: rows });
  const before = await snapshot(env, workspace);
  expect(before.revision).toBe(initialRevision + 1);
  expect(before.cost.codex.tokens).toBe(210);
  expect(before.cost.codex.dollars).toBeCloseTo(0.00214);
  expect(before.cost.codex.complete).toBe(true);
  await usage(env, who, { records: rows });
  const retry = await snapshot(env, workspace);
  expect(retry.cost).toEqual(before.cost);
  expect(retry.revision).toBe(before.revision);
  const resumed = `${workspace}-resumed`;
  await ingest(env, who, {
    events: [
      { ...event, event_id: resumed, run_id: resumed, execution_id: resumed },
    ],
  });
  await usage(env, who, {
    records: rows.map((r) => ({ ...r, run_id: resumed })),
  });
  const after = await snapshot(env, workspace);
  expect(after.cost).toEqual(before.cost);
  expect(after.agents.codex.find((r) => r.id === resumed)?.usage).toMatchObject(
    { tokens: 210, available: true },
  );
});
it("recalculates only a late cumulative sample and its successor", async () => {
  const { workspace, who } = await setup();
  const time = Date.now() - 10000;
  const sample = (id: string, time: number, input: number) => ({
    ...record(workspace, id, time),
    counter_epoch: "legacy-epoch",
    measurement_kind: "cumulative",
    counters: { input, output: 0, cache_read: 0 },
  });
  await usage(env, who, {
    records: [
      sample(`${workspace}-a`, time, 100),
      sample(`${workspace}-c`, time + 2000, 300),
    ],
  });
  expect((await snapshot(env, workspace)).cost.codex.tokens).toBe(200);
  await usage(env, who, {
    records: [sample(`${workspace}-b`, time + 1000, 150)],
  });
  const total = (await snapshot(env, workspace)).cost.codex;
  expect(total.tokens).toBe(200);
  expect(total.complete).toBe(false);
  await usage(env, who, {
    records: [record(workspace, `${workspace}-exact`, time - 2)],
  });
  const exact = (await snapshot(env, workspace)).cost.codex;
  expect(exact.tokens).toBe(105);
  expect(exact.complete).toBe(true);
});
it("acknowledges expired replay without storing or recounting it", async () => {
  const { workspace, who } = await setup();
  const stale = record(
    workspace,
    `${workspace}-expired`,
    Date.now() - 8 * 86400000,
  );
  const result = await usage(env, who, { records: [stale] });
  expect(result).toEqual({
    accepted: [stale.native_record_id],
    ignored: [stale.native_record_id],
  });
  expect((await snapshot(env, workspace)).cost.codex.available).toBe(false);
  await runInDurableObject(
    env.SUBSCRIPTIONS.getByName(workspace),
    (_instance, state) =>
      expect(
        state.storage.sql.exec("SELECT id FROM usage_evidence").toArray(),
      ).toEqual([]),
  );
});
async function logged<T>(event: string, work: () => Promise<T>) {
  const logs = vi.spyOn(console, "info").mockImplementation(() => {});
  await work();
  const found = logs.mock.calls
    .map(([text]) => JSON.parse(String(text)))
    .filter((entry) => entry.event === event);
  logs.mockRestore();
  return found;
}
it("bounds snapshot reads independently of detailed history size", async () => {
  const { workspace, who } = await setup();
  const now = Date.now();
  const send = (from: number, count: number) =>
    usage(env, who, {
      records: Array.from({ length: count }, (_, i) =>
        record(workspace, `${workspace}-${from + i}`, now),
      ),
    });
  await send(0, 1);
  const [small] = await logged("snapshot_read_cost", () =>
    snapshot(env, workspace),
  );
  for (let i = 0; i < 40; i++) await send(1 + i * 50, 50);
  const [buffered] = await logged("snapshot_read_cost", () =>
    snapshot(env, workspace),
  );
  expect(buffered).toEqual(small);
  await env.SUBSCRIPTIONS.getByName(workspace).flushUsage();
  let current: Awaited<ReturnType<typeof snapshot>>;
  const [stored] = await logged(
    "snapshot_read_cost",
    async () => (current = await snapshot(env, workspace)),
  );
  expect(current!.cost.codex.tokens).toBe(2001 * 105);
  expect(stored).toMatchInlineSnapshot(`
    {
      "buffer_rows_read": 0,
      "event": "snapshot_read_cost",
      "rows_read": 9,
      "statistics_buckets": 2,
    }
  `);
  // Hourly D1 maintenance stays bounded, and runs once per hour.
  await retain(env, now);
  const last = () =>
    env.DB.prepare(
      "SELECT last_run FROM maintenance_runs WHERE id='compact'",
    ).first();
  const first = await last();
  await retain(env, now + 1000);
  expect(await last()).toEqual(first);
}, 30000);

it("keeps the cost of an upload small and flat, and writes nothing to D1", async () => {
  const { workspace, who } = await setup();
  const start = Date.now() - 3600000;
  const before = await env.DB.prepare(
    "SELECT revision FROM workspaces WHERE id=?",
  )
    .bind(workspace)
    .first();
  const costs = await logged("usage_write_cost", async () => {
    for (let batch = 0; batch < 40; batch++)
      await usage(env, who, {
        records: Array.from({ length: 16 }, (_, i) =>
          record(
            workspace,
            `${workspace}-long-${batch}-${i}`,
            start + batch * 16 + i,
          ),
        ),
      });
  });
  expect(costs).toHaveLength(40);
  // One row per record, plus the workspace total, the run total and the run's model.
  expect(costs[39]).toMatchInlineSnapshot(`
    {
      "event": "usage_write_cost",
      "records": 16,
      "rows_read": 17,
      "rows_written": 19,
    }
  `);
  expect(costs[39].rows_read).toBeLessThanOrEqual(costs[1].rows_read);
  expect(
    await env.DB.prepare("SELECT revision FROM workspaces WHERE id=?")
      .bind(workspace)
      .first(),
  ).toEqual(before);
  expect(
    await env.DB.prepare(
      "SELECT 1 FROM usage_rollups WHERE workspace_id=? LIMIT 1",
    )
      .bind(workspace)
      .first(),
  ).toBeNull();
  // D1 then receives 640 records as one workspace total and one run total.
  await env.SUBSCRIPTIONS.getByName(workspace).flushUsage();
  expect(
    (
      await env.DB.prepare(
        "SELECT run_id,records FROM usage_rollups WHERE workspace_id=? ORDER BY run_id",
      )
        .bind(workspace)
        .all()
    ).results,
  ).toEqual([
    { run_id: "", records: 640 },
    { run_id: workspace, records: 640 },
  ]);
});

const rollups = async (workspace: string) =>
  (
    await env.DB.prepare(
      "SELECT run_id,records,input FROM usage_rollups WHERE workspace_id=? ORDER BY run_id",
    )
      .bind(workspace)
      .all()
  ).results;
it("keeps serving and retrying totals that D1 refuses", async () => {
  const { workspace, who } = await setup();
  const stub = env.SUBSCRIPTIONS.getByName(workspace);
  await usage(env, who, { records: [record(workspace, `${workspace}-a`)] });
  // Fails like an exhausted quota, after the evidence was accepted.
  await env.DB.prepare(
    `CREATE TRIGGER refuse BEFORE INSERT ON usage_rollups WHEN NEW.workspace_id='${workspace}' BEGIN SELECT RAISE(ABORT,'refused'); END`,
  ).run();
  await stub.flushUsage();
  expect(await rollups(workspace)).toEqual([]);
  expect((await snapshot(env, workspace)).cost.codex.tokens).toBe(105);
  await env.DB.prepare("DROP TRIGGER refuse").run();
  await evictDurableObject(stub);
  await stub.flushUsage();
  const stored = await rollups(workspace);
  expect(stored).toEqual([
    { run_id: "", records: 1, input: 80 },
    { run_id: workspace, records: 1, input: 80 },
  ]);
  // Writing the same totals again, as after a lost reply, changes nothing.
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec(
      "UPDATE usage_state SET json=json_set(json,'$.flushed',0)",
    ),
  );
  await evictDurableObject(stub);
  await stub.flushUsage();
  expect(await rollups(workspace)).toEqual(stored);
});
it("flushes through the alarm, and not before it is due", async () => {
  const { workspace, who } = await setup();
  const stub = env.SUBSCRIPTIONS.getByName(workspace);
  await usage(env, who, { records: [record(workspace, `${workspace}-a`)] });
  const alarm = await runInDurableObject(stub, (_instance, state) =>
    state.storage.getAlarm(),
  );
  expect(alarm! - Date.now()).toBeGreaterThan(4 * 60000);
  expect(alarm! - Date.now()).toBeLessThanOrEqual(5 * 60000);
  await runDurableObjectAlarm(stub);
  expect(await rollups(workspace)).toEqual([]);
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql.exec(
      "UPDATE usage_state SET json=json_set(json,'$.flush_at',1)",
    ),
  );
  await evictDurableObject(stub);
  await runDurableObjectAlarm(stub);
  expect(await rollups(workspace)).toHaveLength(2);
  expect(
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm(),
    ),
  ).toBeNull();
});
it("does not bring usage back when a reset arrives before the flush", async () => {
  const { workspace, who } = await setup();
  const stub = env.SUBSCRIPTIONS.getByName(workspace);
  await usage(env, who, { records: [record(workspace, `${workspace}-a`)] });
  await env.DB.prepare("UPDATE workspaces SET usage_reset_at=? WHERE id=?")
    .bind(Date.now() + 1, workspace)
    .run();
  await stub.flushUsage();
  expect(await rollups(workspace)).toEqual([]);
  expect((await snapshot(env, workspace)).cost.codex.available).toBe(false);
});
it("expires evidence after seven days without changing daily totals", async () => {
  const { workspace, who } = await setup();
  const stub = env.SUBSCRIPTIONS.getByName(workspace);
  const now = Date.now(),
    old = now - 6 * 86400000;
  const sample = (id: string, time: number, input: number) => ({
    ...record(workspace, `${workspace}-${id}`, time),
    stream_id: `${workspace}-legacy`,
    counter_epoch: "0",
    measurement_kind: "cumulative",
    counters: { input },
  });
  await usage(env, who, {
    records: [
      record(workspace, `${workspace}-old`, old),
      record(workspace, `${workspace}-new`, now),
      sample("a", old, 100),
      sample("b", old + 1000, 200),
    ],
  });
  await stub.flushUsage();
  const stored = await rollups(workspace);
  const identity = { id: workspace, revision: 0, reset_at: 0 };
  await stub.maintainUsage(identity, now + 3 * 86400000);
  const left = await runInDurableObject(stub, (_instance, state) =>
    state.storage.sql
      .exec<{ kind: string; input: number; frozen: number }>(
        "SELECT kind,input,frozen FROM usage_evidence ORDER BY kind",
      )
      .toArray(),
  );
  // The newest cumulative sample stays as the baseline for the next one.
  expect(left).toEqual([
    { kind: "cumulative", input: 200, frozen: 1 },
    { kind: "delta", input: 80, frozen: 0 },
  ]);
  await stub.flushUsage();
  expect(await rollups(workspace)).toEqual(stored);
  await usage(env, who, { records: [sample("c", now, 250)] });
  await stub.flushUsage();
  const added = (rows: Record<string, unknown>[]) =>
    rows
      .filter((r) => r.run_id === "")
      .reduce((n, r) => n + Number(r.input), 0);
  expect(added(await rollups(workspace)) - added(stored)).toBe(50);
});
it("announces usage in revision order without D1 writes", async () => {
  const { workspace, who, event } = await setup();
  const stub = env.SUBSCRIPTIONS.getByName(workspace);
  const response = await stub.fetch(
    new Request("https://internal/subscribe", {
      headers: {
        Upgrade: "websocket",
        "X-Collector-Identity": JSON.stringify({
          id: workspace,
          workspace_id: workspace,
          scope: "read",
          expires_at: null,
        }),
      },
    }),
  );
  const ws = response.webSocket!;
  ws.accept();
  const heard: number[] = [];
  ws.addEventListener("message", (e) => {
    const message = JSON.parse(String(e.data));
    if (message.type !== "state.changed") return;
    heard.push(message.revision);
    ws.send(JSON.stringify({ type: "ack", revision: message.revision }));
  });
  const seen: number[] = [];
  for (let i = 0; i < 3; i++) {
    // Each change is announced with a revision newer than any earlier snapshot.
    seen.push((await snapshot(env, workspace)).revision);
    if (i === 1) {
      await ingest(env, who, {
        events: [{ ...event, event_id: `${workspace}-2`, sequence: 2 }],
      });
      await publishPending(env, workspace);
      await evictDurableObject(stub);
    } else
      await usage(env, who, {
        records: [record(workspace, `${workspace}-${i}`)],
      });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(heard.at(-1)).toBeGreaterThan(seen[i]);
    expect(heard.at(-1)).toBe((await snapshot(env, workspace)).revision);
  }
  ws.close();
});
it("shows sessions and stored totals while the buffer is unavailable", async () => {
  const { workspace, who } = await setup();
  await usage(env, who, { records: [record(workspace, `${workspace}-a`)] });
  await env.SUBSCRIPTIONS.getByName(workspace).flushUsage();
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const broken = {
    ...env,
    SUBSCRIPTIONS: {
      getByName: () => ({
        pendingUsage: () => Promise.reject(new Error("unavailable")),
      }),
    },
  } as unknown as Env;
  const shown = await snapshot(broken, workspace);
  warnings.mockRestore();
  expect(shown.cost.codex.tokens).toBe(105);
  expect(shown.agents.codex).toHaveLength(1);
  expect(shown.usage_complete).toBe(false);
});
