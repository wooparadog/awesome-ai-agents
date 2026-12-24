import { env } from "cloudflare:workers";
import { applyD1Migrations, runInDurableObject } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import { usage } from "../src/ingest";
import { dayBounds, snapshot } from "../src/snapshot";
import { legacyUsage } from "./legacy-usage";
import { random, workspace } from "./usage-traffic";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
beforeAll(async () => {
  await applyD1Migrations(
    env.DB,
    TEST_MIGRATIONS.filter((m) => m.name < "0023"),
  );
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TOKENS = 10;
// Today's first instant or later, so that every record is in the visible day.
const at = Math.max(
  dayBounds(Date.now(), "Asia/Singapore")[0],
  Date.now() - 1000,
);
const record = (id: string, run = 0) => ({
  run_id: `run-${run}`,
  agent: "claude",
  provider: "anthropic",
  native_record_id: id,
  stream_id: id,
  counter_epoch: "0",
  model: "claude-opus-5-6",
  occurred_at: at,
  measurement_kind: "delta",
  counters: { input: TOKENS - 1, output: 1 },
});
// Gives other requests a chance to run before and after each D1 call of the object.
async function slowD1(id: string, seed: number, max = 12) {
  const pick = random(seed);
  const slow = (statement: any): any =>
    new Proxy(statement, {
      get(target, key) {
        if (key === "bind") return (...v: any[]) => slow(target.bind(...v));
        if (key === "raw_") return target;
        if (key === "all")
          return async () => {
            await sleep(pick(max));
            const result = await target.all();
            await sleep(pick(max));
            return result;
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  await runInDurableObject(env.SUBSCRIPTIONS.getByName(id), (instance) => {
    (instance as any).usage.env = {
      DB: {
        prepare: (query: string) => slow(env.DB.prepare(query)),
        batch: async (statements: any[]) => {
          await sleep(pick(max));
          const result = await env.DB.batch(statements.map((s) => s.raw_));
          await sleep(pick(max));
          return result;
        },
      },
    };
  });
}
const stored = async (id: string) =>
  (
    await env.DB.prepare(
      "SELECT run_id,SUM(input+output) AS tokens,SUM(records) AS records FROM usage_rollups WHERE workspace_id=? GROUP BY run_id ORDER BY run_id",
    )
      .bind(id)
      .all<{ run_id: string; tokens: number; records: number }>()
  ).results;

it.each([1, 2, 3, 4])(
  "never loses or repeats usage while uploads, flushes and snapshots overlap (seed %i)",
  async (seed) => {
    const id = `overlap-${seed}`;
    const who = await workspace(id);
    const stub = env.SUBSCRIPTIONS.getByName(id);
    await slowD1(id, seed);
    const accepted = new Set<string>(),
      sent = new Set<string>();
    let uploading = true;
    const uploader = async (n: number) => {
      const pick = random(seed * 100 + n);
      for (let i = 0; i < 25; i++) {
        // Machines upload their own records and copies of each other's.
        const ids = Array.from({ length: 1 + pick(4) }, () =>
          pick(3) ? `${n}-${i}-${pick(1000)}` : `shared-${pick(60)}`,
        );
        ids.forEach((v) => sent.add(v));
        await usage(env, who, { records: ids.map((v) => record(v, n % 4)) });
        ids.forEach((v) => accepted.add(v));
        await sleep(pick(6));
      }
    };
    let flushes = 0,
      snapshots = 0;
    const flusher = async () => {
      while (uploading) {
        await stub.flushUsage();
        flushes++;
        await sleep(2);
      }
    };
    const viewer = async () => {
      let tokens = 0,
        revision = 0;
      while (uploading) {
        const least = accepted.size * TOKENS;
        const seen = await snapshot(env, id);
        const total = seen.cost.claude.tokens;
        snapshots++;
        // Everything acknowledged beforehand is visible, nothing is invented...
        expect(total).toBeGreaterThanOrEqual(least);
        expect(total).toBeLessThanOrEqual(sent.size * TOKENS);
        // ...and neither totals nor revisions go backwards.
        expect(total).toBeGreaterThanOrEqual(tokens);
        expect(seen.revision).toBeGreaterThanOrEqual(revision);
        if (total > tokens && tokens)
          expect(seen.revision).toBeGreaterThan(revision);
        tokens = total;
        revision = seen.revision;
        await sleep(1);
      }
    };
    const background = [flusher(), viewer(), viewer()];
    await Promise.all([0, 1, 2, 3, 4, 5].map(uploader)).finally(
      () => (uploading = false),
    );
    await Promise.all(background);
    expect(flushes).toBeGreaterThan(5);
    expect(snapshots).toBeGreaterThan(20);
    await stub.flushUsage();
    await stub.flushUsage();
    const rows = await stored(id);
    expect(rows[0]).toEqual({
      run_id: "",
      tokens: sent.size * TOKENS,
      records: sent.size,
    });
  },
  30000,
);
it("accepts uploads correctly while D1's evidence is still being copied", async () => {
  const id = "copying";
  const who = await workspace(id);
  const old = Array.from({ length: 1200 }, (_, i) => record(`old-${i}`));
  for (let i = 0; i < old.length; i += 64)
    await legacyUsage(env, who, { records: old.slice(i, i + 64) });
  await slowD1(id, 7, 40);
  let uploading = true,
    refused = 0;
  const viewer = async () => {
    while (uploading) {
      const { tokens } = (await snapshot(env, id)).cost.claude;
      expect(tokens).toBeGreaterThanOrEqual(1200 * TOKENS);
      expect(tokens).toBeLessThanOrEqual(1250 * TOKENS);
      await sleep(3);
    }
  };
  const watching = viewer();
  await Promise.all(
    Array.from({ length: 10 }, async (_, n) => {
      // Five new records, and twenty copies seen by another run.
      const records = [
        ...Array.from({ length: 5 }, (_, i) => record(`new-${n}-${i}`, 1)),
        ...Array.from({ length: 20 }, (_, i) => record(`old-${n * 20 + i}`, 1)),
      ];
      for (;;)
        try {
          return await usage(env, who, { records });
        } catch (error) {
          expect(String(error)).toContain("migration in progress");
          refused++;
          await sleep(10);
        }
    }),
  ).finally(() => (uploading = false));
  await watching;
  await env.SUBSCRIPTIONS.getByName(id).flushUsage();
  expect(await stored(id)).toEqual([
    { run_id: "", tokens: 1250 * TOKENS, records: 1250 },
    { run_id: "run-0", tokens: 1200 * TOKENS, records: 1200 },
    { run_id: "run-1", tokens: 250 * TOKENS, records: 250 },
  ]);
}, 30000);
it.each(["flush", "copy"])(
  "keeps a reset that arrives in the middle of a %s",
  async (moment) => {
    const id = `reset-${moment}`;
    const who = await workspace(id);
    const stub = env.SUBSCRIPTIONS.getByName(id);
    const records = Array.from({ length: 60 }, (_, i) => record(`${i}`));
    await (moment === "copy" ? legacyUsage : usage)(env, who, { records });
    // Stop right before the totals are written, or right after evidence was read.
    // Flags, because a promise cannot be shared with a Durable Object.
    let reached = false,
      released = false;
    const pause = async () => {
      reached = true;
      while (!released) await sleep(1);
    };
    await runInDurableObject(stub, (instance) => {
      (instance as any).usage.env = {
        DB: {
          batch: async (statements: D1PreparedStatement[]) => {
            await pause();
            return env.DB.batch(statements);
          },
          prepare: (query: string) =>
            !query.startsWith("SELECT")
              ? env.DB.prepare(query)
              : {
                  bind: (...values: unknown[]) => ({
                    all: async () => {
                      const result = await env.DB.prepare(query)
                        .bind(...values)
                        .all();
                      await pause();
                      return result;
                    },
                  }),
                },
        },
      };
    });
    const busy =
      moment === "copy"
        ? stub.maintainUsage({ id, revision: 0, reset_at: 0 })
        : stub.flushUsage();
    while (!reached) await sleep(1);
    const reset = Date.now();
    await env.DB.prepare("UPDATE workspaces SET usage_reset_at=? WHERE id=?")
      .bind(reset, id)
      .run();
    // For a copy the object hears of the reset now, for a flush only afterwards.
    if (moment === "copy") await snapshot(env, id);
    released = true;
    await busy;
    if (moment === "flush") expect(await stored(id)).toEqual([]);
    await usage(env, who, {
      records: [{ ...record("after"), occurred_at: reset }],
    });
    await stub.flushUsage();
    expect((await stored(id))[0]).toEqual({
      run_id: "",
      tokens: TOKENS,
      records: 1,
    });
    expect((await snapshot(env, id)).cost.claude.tokens).toBe(TOKENS);
    await runInDurableObject(stub, (_instance, state) =>
      expect(
        state.storage.sql
          .exec("SELECT stream_id FROM usage_evidence")
          .toArray(),
      ).toEqual([{ stream_id: "after" }]),
    );
  },
  15000,
);
