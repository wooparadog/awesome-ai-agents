import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { usage } from "../src/ingest";
import { retain } from "../src/retention";
import { legacyUsage } from "./legacy-usage";
import { reprice } from "./legacy-reprice";
import { totals, traffic, workspace } from "./usage-traffic";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
beforeAll(async () => {
  await applyD1Migrations(
    env.DB,
    TEST_MIGRATIONS.filter((m) => !m.name.startsWith("0023")),
  );
});
afterEach(() => vi.useRealTimers());
it.each([1, 2, 3, 4, 5, 6])(
  "keeps the totals of the D1 implementation over twelve days of expiry (seed %i)",
  async (seed) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const end = Date.now();
    const start = end - 12 * 86400000;
    vi.setSystemTime(start);
    const old = await workspace(`old-${seed}`),
      fresh = await workspace(`new-${seed}`);
    const stub = env.SUBSCRIPTIONS.getByName(fresh.workspace_id);
    const identity = { id: fresh.workspace_id, revision: 0, reset_at: 0 };
    for (let day = 0; day <= 12; day++) {
      const now = start + day * 86400000;
      vi.setSystemTime(now);
      // Up to three days late, as after a laptop was offline.
      const batches = traffic(seed * 50 + day, 8, now, 3).map((records) =>
        records.map((r) => ({
          ...r,
          native_record_id: `${day}-${r.native_record_id}`,
          stream_id: r.stream_id.startsWith("stream")
            ? `${r.stream_id}-${Math.floor(day / 4)}`
            : `${day}-${r.stream_id}`,
        })),
      );
      // Older Codex sessions that continue after more than seven idle days still
      // need their last sample, although its own evidence has expired.
      for (const [stream, days] of Object.entries({ a: [0, 9], b: [1, 2, 11] }))
        if (days.includes(day))
          batches.push([
            {
              run_id: "run-1",
              agent: "codex",
              provider: "openai",
              native_record_id: `idle-${stream}-${day}`,
              stream_id: `idle-${stream}`,
              counter_epoch: "0",
              model: "gpt-6-astra",
              occurred_at: now - 1000,
              measurement_kind: "cumulative",
              counters: { input: 1000 + day * 100, output: day, cache_read: 0 },
            },
          ]);
      for (const records of batches) {
        await legacyUsage(env, old, { records });
        await usage(env, fresh, { records });
      }
      while (await reprice(env)) {
        /* Applies billing metadata before evidence expires. */
      }
      await stub.maintainUsage(identity);
      await stub.flushUsage();
      await retain(env, now);
    }
    const expected = await totals(old.workspace_id);
    expect(expected.buckets.length).toBeGreaterThan(60);
    expect(await totals(fresh.workspace_id)).toEqual(expected);
  },
  30000,
);
