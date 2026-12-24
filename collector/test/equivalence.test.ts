import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { usage } from "../src/ingest";
import { snapshot } from "../src/snapshot";
import { totals, traffic, visible, workspace } from "./usage-traffic";
import { legacyUsage } from "./legacy-usage";
import { reprice } from "./legacy-reprice";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
const now = Date.now();
const moved = TEST_MIGRATIONS.filter((m) => m.name >= "0023");
beforeAll(async () => {
  await applyD1Migrations(
    env.DB,
    TEST_MIGRATIONS.filter((m) => m.name < "0023"),
  );
});

it.each(Array.from({ length: 25 }, (_, i) => i + 1))(
  "keeps the totals of the D1 implementation, also when switching over midway (seed %i)",
  async (seed) => {
    const batches = traffic(seed, 40, now);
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
  const [records] = traffic(99, 1, now);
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
