import { env } from "cloudflare:workers";
import {
  applyD1Migrations,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { expect, it } from "vitest";
import { dayBounds } from "../src/snapshot";
import { resolveRates } from "../src/pricing";
import { totals, workspace } from "./usage-traffic";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
const COUNT = 20000;
it("copies, reprices and expires 20,000 records within request limits", async () => {
  await applyD1Migrations(
    env.DB,
    TEST_MIGRATIONS.filter((m) => m.name < "0023"),
  );
  await workspace("scale");
  const now = Date.now();
  const today = dayBounds(now, "Asia/Singapore")[0];
  const price = (model: string) =>
    JSON.stringify(resolveRates("anthropic", model, "delta", {}, {}, now));
  // A week of usage; half of it was stored before its model had a price.
  for (let i = 0; i < COUNT; i += 2500)
    await env.DB.batch([
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT CAST(?1 AS INTEGER) UNION ALL SELECT i+1 FROM n WHERE i+1<?1+2500)
        INSERT INTO usage_records(workspace_id,id,installation_id,agent,provider,native_record_id,stream_id,counter_epoch,model,occurred_at,received_at,
        measurement_kind,input,output,cache_read,cache_write_5m,cache_write_1h,payload_hash,day_start,day_end,resolved_rates,pricing_version)
        SELECT 'scale',printf('%064x',i*7919),'machine','claude','anthropic','n'||i,'n'||i,'0',iif(i%2,'claude-opus-5-6','claude-haiku-5-5'),
        CAST(?2 AS INTEGER)-(i%6)*86400000+1,?2,'delta',i%50,i%90,i%7000,0,i%30,'h',CAST(?2 AS INTEGER)-(i%6)*86400000,CAST(?2 AS INTEGER)-(i%6-1)*86400000,iif(i%2,'{}',?3),'old' FROM n`,
      ).bind(i, today, price("claude-haiku-5-5")),
      env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT CAST(?1 AS INTEGER) UNION ALL SELECT i+1 FROM n WHERE i+1<?1+2500)
        INSERT INTO usage_observations(workspace_id,usage_id,run_id) SELECT 'scale',printf('%064x',i*7919),'run-'||(i%4) FROM n`,
      ).bind(i),
    ]);
  const before = await totals("scale");
  const stub = env.SUBSCRIPTIONS.getByName("scale");
  const identity = { id: "scale", revision: 0, reset_at: 0 };
  const calls: number[] = [];
  let largest = 0;
  const watch = () =>
    runInDurableObject(stub, (instance) => {
      let queries = 0;
      calls.push(0);
      (instance as any).usage.env = {
        DB: {
          prepare: (query: string) => ({
            bind: (...values: any[]) => {
              const statement = env.DB.prepare(query).bind(...values) as any;
              return {
                all: async () => {
                  calls[calls.length - 1] = ++queries;
                  const result = await statement.all();
                  largest = Math.max(
                    largest,
                    JSON.stringify(result.results).length,
                  );
                  return result;
                },
              };
            },
          }),
        },
      };
    });
  const started = performance.now();
  let result,
    rounds = 0;
  do {
    if (rounds) await evictDurableObject(stub);
    await watch();
    result = await stub.maintainUsage(identity);
    rounds++;
  } while (!result.imported);
  const elapsed = performance.now() - started;
  // Free Workers may make 50 D1 queries per invocation.
  expect(Math.max(...calls)).toBeLessThan(50);
  expect(rounds).toBeGreaterThan(1);
  // Only the records without a price were repriced, together with the copy.
  expect(result.repriced).toBe(COUNT / 2);
  await evictDurableObject(stub);
  await stub.flushUsage();
  const after = await totals("scale");
  const sum = (rows: any[]) =>
    rows.reduce(
      (n, r) => n + r.input + r.output + r.cache_read + r.cache_write_1h,
      0,
    );
  expect(sum(after.buckets)).toBe(sum(before.buckets));
  expect(after.buckets).toHaveLength(before.buckets.length);
  expect(after.buckets.some((b) => b.rates === "{}")).toBe(false);
  expect(after.buckets.filter((b) => b.model === "claude-haiku-5-5")).toEqual(
    before.buckets.filter((b) => b.model === "claude-haiku-5-5"),
  );
  const cleaning = performance.now();
  await stub.maintainUsage(identity, now + 20 * 86400000);
  const cleaned = performance.now() - cleaning;
  await runInDurableObject(stub, (_instance, state) =>
    expect(
      state.storage.sql
        .exec(
          "SELECT (SELECT COUNT(*) FROM usage_evidence) AS n, (SELECT COUNT(*) FROM usage_buckets) AS b",
        )
        .one(),
    ).toEqual({ n: 0, b: 0 }),
  );
  expect(await totals("scale")).toEqual(after);
  console.log(
    JSON.stringify({ rounds, calls, largest_page: largest, elapsed, cleaned }),
  );
}, 60000);
