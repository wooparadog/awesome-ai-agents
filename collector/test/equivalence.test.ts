import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { ingest, usage } from "../src/ingest";
import { snapshot } from "../src/snapshot";
import type { Identity } from "../src/auth";
import { legacyUsage } from "./legacy-usage";
import { reprice } from "./legacy-reprice";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
const moved = TEST_MIGRATIONS.filter((m) => m.name >= "0023");
beforeAll(async () => {
  await applyD1Migrations(
    env.DB,
    TEST_MIGRATIONS.filter((m) => m.name < "0023"),
  );
});

// Deterministic, so a failure can be repeated from its seed.
function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed ^ (seed >>> 15), 2246822519) + 0x9e3779b9) | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
}
const RUNS = 4;
const now = Date.now();
function traffic(seed: number, batches: number) {
  const pick = random(seed);
  const sent: Record<string, any>[] = [];
  let id = 0;
  const time = () => now - pick(5 * 86400) * 1000 - 1000;
  const claude = () => ({
    run_id: `run-${pick(RUNS)}`,
    agent: "claude",
    provider: "anthropic",
    native_record_id: `c${++id}`,
    stream_id: `c${id}`,
    counter_epoch: "0",
    model: ["claude-opus-5-6", "claude-haiku-5-5", "unknown", null][pick(4)],
    occurred_at: time(),
    measurement_kind: "delta",
    counters: {
      input: pick(300),
      output: pick(900),
      cache_read: pick(200000),
      cache_write_5m: pick(50),
      cache_write_1h: pick(70),
    },
    ...(pick(2) && { pricing: { service_tier: "standard" } }),
  });
  const subagents = () => ({
    ...claude(),
    counter_epoch: "subagents-v1",
    pricing: { service_tier: "standard", prompt_tokens: 1 + pick(300000) },
  });
  const codex = (exact: boolean) => {
    const stream = pick(3);
    const at = time();
    return {
      run_id: `run-${pick(RUNS)}`,
      agent: "codex",
      provider: "openai",
      native_record_id: `x${++id}`,
      stream_id: `stream-${stream}`,
      counter_epoch: exact ? "responses-v1" : String(pick(2)),
      model: ["gpt-6-astra", "gpt-5.6-sol"][Number(pick(5) === 0)],
      occurred_at: at,
      measurement_kind: exact ? "delta" : "cumulative",
      counters: exact
        ? { input: pick(500), output: pick(90), cache_read: pick(100) }
        : // Mostly growing, sometimes reset.
          (() => {
            const total = Math.floor((at - now) / 60000) + 8000 + pick(60);
            const cache_read = Math.floor(total / 3);
            return { input: total, output: pick(5) + total, cache_read };
          })(),
    };
  };
  return Array.from({ length: batches }, () => {
    const batch = Array.from({ length: 1 + pick(6) }, () => {
      const kind = pick(20);
      if (sent.length && kind < 5) {
        const copy = { ...sent[pick(sent.length)] };
        if (kind < 3) copy.run_id = `run-${pick(RUNS)}`; // Resumed elsewhere.
        if (kind === 3 && copy.provider === "anthropic")
          copy.occurred_at += pick(9); // Another content block.
        if (kind === 4 && copy.measurement_kind === "delta")
          copy.pricing = { ...copy.pricing, inference_geo: "global" };
        return copy;
      }
      // Exact responses are rare enough to leave cumulative history before them.
      const record =
        kind < 10 ? claude() : kind < 12 ? subagents() : codex(kind === 12);
      sent.push(record);
      return record;
    });
    return batch;
  });
}
async function workspace(id: string) {
  const who: Identity = {
    id,
    workspace_id: id,
    installation_id: "machine",
    scope: "write",
    expires_at: null,
  };
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)",
    ).bind(id, id, now),
    env.DB.prepare(
      "INSERT INTO installations(workspace_id,id,label,created_at) VALUES(?,'machine','machine',?)",
    ).bind(id, now),
  ]);
  for (let i = 0; i < RUNS; i++)
    await ingest(env, who, {
      events: [
        {
          event_id: `run-${i}`,
          installation_id: "machine",
          execution_id: `run-${i}`,
          run_id: `run-${i}`,
          run_generation: 1,
          sequence: 1,
          observed_at: now,
          agent: i % 2 ? "codex" : "claude",
          native_session_id: `native-${i}`,
          source_event: "SessionStart",
          data: {},
        },
      ],
    });
  return who;
}
const totals = async (id: string) => ({
  buckets: (
    await env.DB.prepare(
      `SELECT run_id,day_start,day_end,agent,provider,model,rates,input,output,cache_read,cache_write_5m,cache_write_1h,records,incomplete
      FROM usage_rollups WHERE workspace_id=? AND records!=0 ORDER BY 1,2,4,5,6,7`,
    )
      .bind(id)
      .all()
  ).results,
  runs: (
    await env.DB.prepare(
      "SELECT id,usage_model,usage_observed_at FROM session_runs WHERE workspace_id=? ORDER BY id",
    )
      .bind(id)
      .all()
  ).results,
});
async function visible(id: string) {
  const { cost, agents } = await snapshot(env, id);
  return {
    cost,
    runs: Object.values(agents)
      .flat()
      .map((r) => [r.id, r.usage_model, r.usage_observed_at, r.usage])
      .sort(),
  };
}
it.each(Array.from({ length: 25 }, (_, i) => i + 1))(
  "keeps the totals of the D1 implementation, also when switching over midway (seed %i)",
  async (seed) => {
    const batches = traffic(seed, 40);
    const old = await workspace(`old-${seed}`),
      fresh = await workspace(`new-${seed}`),
      switched = await workspace(`switched-${seed}`);
    const stubs = [fresh, switched].map((who) =>
      env.SUBSCRIPTIONS.getByName(who.workspace_id),
    );
    for (const [i, records] of batches.entries()) {
      // The runbook empties the old repricing queue before switching over.
      if (i === 20) while (await reprice(env));
      await legacyUsage(env, old, { records });
      await usage(env, fresh, { records });
      await (i < 20 ? legacyUsage : usage)(env, switched, { records });
      if (i === 25) await evictDurableObject(stubs[0]);
      if (i % 11 === 10) for (const stub of stubs) await stub.flushUsage();
    }
    while (await reprice(env)) {
      /* The D1 implementation applies new billing metadata later. */
    }
    // Viewers see everything before D1 receives it...
    const expected = await visible(old.workspace_id);
    expect(await visible(fresh.workspace_id)).toEqual(expected);
    expect(await visible(switched.workspace_id)).toEqual(expected);
    // ...and D1 ends up with the same rows for every retained day.
    for (const stub of stubs) await stub.flushUsage();
    const stored = await totals(old.workspace_id);
    expect(stored.buckets.length).toBeGreaterThan(20);
    expect(await totals(fresh.workspace_id)).toEqual(stored);
    expect(await totals(switched.workspace_id)).toEqual(stored);
    expect(await visible(fresh.workspace_id)).toEqual(expected);
  },
  20000,
);
it("takes over more evidence than one page, and resumes after an interruption", async () => {
  const who = await workspace("pages");
  const records = Array.from({ length: 1250 }, (_, i) => ({
    run_id: `run-${i % 2}`,
    agent: "claude",
    provider: "anthropic",
    native_record_id: `page-${i}`,
    stream_id: `page-${i}`,
    counter_epoch: "0",
    model: "claude-opus-5-6",
    occurred_at: now - 1000,
    measurement_kind: "delta",
    counters: { input: 1, output: 1 },
  }));
  for (let i = 0; i < records.length; i += 64)
    await legacyUsage(env, who, { records: records.slice(i, i + 64) });
  const stub = env.SUBSCRIPTIONS.getByName("pages");
  // D1 fails after the first page; uploads are refused until the copy is complete.
  await runInDurableObject(stub, (instance) => {
    const store = (instance as any).usage;
    const bindings: Env = store.env;
    let calls = 0;
    store.env = {
      ...bindings,
      DB: {
        prepare(query: string) {
          if (++calls === 2) throw new Error("unavailable");
          return env.DB.prepare(query) as unknown;
        },
      },
    };
  });
  const copy = { records: records.slice(0, 64) };
  await expect(usage(env, who, copy)).rejects.toThrow(
    "usage migration in progress",
  );
  // Until then, snapshots show the totals already in D1.
  expect((await snapshot(env, "pages")).cost.claude.tokens).toBe(2500);
  await evictDurableObject(stub);
  await usage(env, who, copy);
  await runInDurableObject(stub, (_instance, state) =>
    expect(
      state.storage.sql.exec("SELECT COUNT(*) AS n FROM usage_evidence").one(),
    ).toEqual({ n: 1250 }),
  );
  expect((await snapshot(env, "pages")).cost.claude.tokens).toBe(2500);
}, 30000);
it("stops D1 from accepting evidence once migration 0023 is applied", async () => {
  const who = await workspace("blocked");
  const [records] = traffic(99, 1);
  await env.DB.batch(
    moved.flatMap((m) => m.queries).map((q) => env.DB.prepare(q)),
  );
  await expect(legacyUsage(env, who, { records })).rejects.toThrow(
    "moved to the durable object",
  );
  await usage(env, who, { records });
  expect(Object.keys((await snapshot(env, "blocked")).cost)).not.toHaveLength(
    0,
  );
});
