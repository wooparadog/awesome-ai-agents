import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { beforeAll, expect, it } from "vitest";
import {
  catalog,
  resolveRates,
  type Counters,
  type PricingContext,
} from "../src/pricing";
import { summarize, snapshot } from "../src/snapshot";
import { ingest, usage } from "../src/ingest";
import { reprice } from "../src/reprice";
import type { Identity } from "../src/auth";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
beforeAll(async () => {
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
});
const when = Date.parse(catalog.verified_at) + 12 * 3600000;
// Each model keeps its own evidence date; price it inside that verification window.
const verifiedWhen = (model: string) =>
  Date.parse(catalog.models[model]?.verified_at ?? catalog.verified_at) +
  12 * 3600000;
const direct: PricingContext = {
  service_tier: "standard",
  billing_provider: "direct",
  inference_geo: "global",
  speed: "standard",
};
function total(
  model: string,
  counters: Counters,
  pricing: PricingContext = direct,
  kind = "delta",
) {
  const provider = model.startsWith("claude") ? "anthropic" : "openai";
  const rates = resolveRates(
    provider,
    model,
    kind,
    counters,
    pricing,
    verifiedWhen(model),
  );
  return summarize([
    {
      agent: "test",
      model,
      provider,
      ...counters,
      rates: JSON.stringify(rates),
      incomplete: 0,
    },
  ]).test;
}
it.each([
  ["gpt-5.6-sol", 5, 0.5, 6.25, 30],
  ["gpt-5.6-terra", 2, 0.2, 2.5, 12],
  ["gpt-5.6-luna", 0.2, 0.02, 0.25, 1.2],
  ["gpt-6-astra", 10, 1, 12.5, 50],
])(
  "prices %s short/long context, including cache writes",
  (model, input, read, write, output) => {
    const short = total(model, {
      input: 100,
      cache_read: 20,
      cache_write_5m: 30,
      output: 40,
    });
    expect(short.dollars).toBeCloseTo(
      (100 * input + 20 * read + 30 * write + 40 * output) / 1e6,
      12,
    );
    expect(short).toMatchObject({
      priced: true,
      estimated: false,
      tokens: 190,
    });
    const long = total(model, {
      input: 100,
      cache_read: 271900,
      cache_write_5m: 1,
      output: 40,
    });
    expect(long.dollars).toBeCloseTo(
      (100 * input * 2 + 271900 * read * 2 + write * 2 + 40 * output * 1.5) /
        1e6,
      12,
    );
  },
);
it("keeps the exact 272K boundary at the short rate and excludes output from the threshold", () => {
  expect(
    total("gpt-6-astra", { input: 272000, output: 128000 }).dollars,
  ).toBeCloseTo(9.12);
  expect(
    total("gpt-6-astra", { input: 272001, output: 128000 }).dollars,
  ).toBeCloseTo(15.04002);
});
it("uses model-specific fast prices and rejects undocumented tier combinations", () => {
  expect(
    total(
      "gpt-5.5",
      { input: 1000, output: 1000 },
      { ...direct, service_tier: "priority" },
    ).dollars,
  ).toBeCloseTo(0.0875);
  expect(
    total(
      "gpt-5.6-sol",
      { input: 1000, output: 1000 },
      { ...direct, service_tier: "fast" },
    ).dollars,
  ).toBeCloseTo(0.07);
  expect(
    total("gpt-5.5", { input: 272001 }, { ...direct, service_tier: "fast" })
      .priced,
  ).toBe(false);
  expect(
    total(
      "claude-opus-5",
      { input: 1000, output: 1000 },
      { ...direct, speed: "fast" },
    ).dollars,
  ).toBeCloseTo(0.06);
  expect(
    total(
      "claude-opus-5",
      { input: 1000 },
      { ...direct, service_tier: "batch", speed: "fast" },
    ).priced,
  ).toBe(false);
});
it("preserves fractional nano-dollar cache charges and regional uplifts", () => {
  expect(
    total("gpt-5-mini", { cache_read: 1 }, { ...direct, service_tier: "batch" })
      .dollars,
  ).toBe(0.0000000125);
  expect(
    total(
      "gpt-5.6-luna",
      { cache_write_5m: 1 },
      { ...direct, service_tier: "flex", inference_geo: "us" },
    ).dollars,
  ).toBe(0.0000001375);
  expect(
    total(
      "claude-sonnet-5",
      { input: 1000 },
      { ...direct, inference_geo: "us" },
    ).dollars,
  ).toBeCloseTo(0.0022);
});
it("includes both Claude cache TTLs in pricing and prompt length", () => {
  expect(
    total("claude-fable-5-1", {
      input: 100,
      cache_read: 100,
      cache_write_5m: 100,
      cache_write_1h: 100,
      output: 100,
    }).dollars,
  ).toBeCloseTo(0.009275);
  expect(
    total("claude-sonnet-4-5", { input: 1, cache_write_1h: 200000 }).dollars,
  ).toBeCloseTo(2.400006);
  expect(total("claude-sonnet-4-6", { input: 900000 }).dollars).toBeCloseTo(
    2.7,
  );
});
it("matches exact aliases and snapshots without matching unknown family variants", () => {
  expect(total("gpt-5.6", { input: 1000 }).dollars).toBe(0.005);
  expect(total("gpt-5.2-2025-12-11", { input: 1000 }).dollars).toBe(0.00175);
  expect(total("claude-sonnet-4-5-20250929", { input: 1000 }).dollars).toBe(
    0.003,
  );
  expect(total("gpt-5.6-sol-new", { input: 1000 }).priced).toBe(false);
  expect(
    resolveRates("anthropic", "gpt-5", "delta", { input: 1 }, direct, when),
  ).toEqual({});
  expect(
    total(
      "gpt-6-astra-2026-09-01",
      { input: 1000 },
      { ...direct, service_tier: "fast", inference_geo: "eu" },
    ).priced,
  ).toBe(false);
});
it("does not treat unavailable prices, private tiers, or partner billing as free", () => {
  for (const pricing of [
    { ...direct, service_tier: "scale" },
    { ...direct, billing_provider: "vertex" },
  ]) {
    expect(total("gpt-5.6-sol", { input: 1000 }, pricing).priced).toBe(false);
  }
  expect(total("gpt-5-pro", { cache_read: 1 }).priced).toBe(false);
  expect(total("gpt-5", { cache_write_5m: 1 }).priced).toBe(false);
});
it("treats Claude's not_available geography as missing metadata, preserving a priced estimate", () => {
  const value = total(
    "claude-fable-5-1",
    { input: 32, output: 1163, cache_read: 140293, cache_write_1h: 1488 },
    { ...direct, inference_geo: "not_available" },
  );
  expect(value).toMatchObject({ priced: true, estimated: true });
  expect(value.dollars).toBeCloseTo(
    (32 * 10 + 1163 * 50 + 140293 * 0.25 + 1488 * 20) / 1e6,
    12,
  );
});
it("marks missing metadata, cumulative usage, and historical price assumptions as estimates", () => {
  expect(total("gpt-6-astra", { input: 300000 }, {}).estimated).toBe(true);
  expect(
    total("gpt-6-astra", { input: 300000 }, direct, "cumulative"),
  ).toMatchObject({ dollars: 3, estimated: true });
  expect(
    resolveRates(
      "openai",
      "gpt-6-astra",
      "delta",
      { input: 1 },
      direct,
      when - 86400000,
    )._estimated,
  ).toBe(1);
});
it("catalog prices are finite, positive, and representable as integer pico-USD", () => {
  for (const model of Object.values(catalog.models))
    for (const tier of Object.values(model.tiers)) {
      for (const rates of [tier.short, tier.long].filter(Boolean))
        for (const rate of Object.values(rates!)) {
          expect(rate).toBeGreaterThan(0);
          expect(Math.abs(rate * 1e6 - Math.round(rate * 1e6))).toBeLessThan(
            0.00001,
          );
        }
    }
});

it("reprices retained contributions and resumed runs once, enriching metadata without changing token identity", async () => {
  const who: Identity = {
    id: "pricing",
    workspace_id: "pricing",
    installation_id: "machine",
    scope: "write",
    expires_at: null,
  };
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO workspaces(id,name,created_at) VALUES('pricing','pricing',?)",
    ).bind(Date.now()),
    env.DB.prepare(
      "INSERT INTO installations(workspace_id,id,label,created_at) VALUES('pricing','machine','machine',?)",
    ).bind(Date.now()),
  ]);
  for (const run of ["pricing-a", "pricing-b"])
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
          agent: "codex",
          native_session_id: "pricing",
          source_event: "SessionStart",
          data: {},
        },
      ],
    });
  const row = {
    run_id: "pricing-a",
    agent: "codex",
    provider: "openai",
    native_record_id: "pricing-response",
    stream_id: "pricing",
    counter_epoch: "responses-v1",
    model: "gpt-5.6-sol",
    occurred_at: Date.now(),
    measurement_kind: "delta",
    counters: { input: 300000, output: 1000 },
  };
  await usage(env, who, { records: [row, { ...row, run_id: "pricing-b" }] });
  // Simulate a migrated record with no rate in the old catalog.
  await env.DB.prepare(
    "UPDATE usage_records SET resolved_rates='{}',pricing_version='' WHERE workspace_id='pricing'",
  ).run();
  expect((await snapshot(env, "pricing")).cost.codex.priced).toBe(false);
  expect(await reprice(env)).toBe(1);
  expect(await reprice(env)).toBe(0);
  const base = await snapshot(env, "pricing");
  expect(base.cost.codex).toMatchObject({
    tokens: 301000,
    priced: true,
    estimated: true,
  });
  expect(base.cost.codex.dollars).toBeCloseTo(3.045);
  for (const run of base.agents.codex)
    expect(run.usage).toMatchObject({ tokens: 301000, dollars: 3.045 });
  await usage(env, who, {
    records: [{ ...row, pricing: { ...direct, service_tier: "fast" } }],
  });
  expect(await reprice(env)).toBe(1);
  expect((await snapshot(env, "pricing")).cost.codex.dollars).toBeCloseTo(6.09);
  await usage(env, who, { records: [row] }); // Older outbox cannot erase metadata.
  expect(await reprice(env)).toBe(0);
  expect((await snapshot(env, "pricing")).cost.codex.tokens).toBe(301000);
  await expect(
    usage(env, who, { records: [{ ...row, pricing: direct }] }),
  ).rejects.toThrow("usage conflict");
});

it.each([
  ["gpt-6.1-sol", 2, 0.1, 2.5, 10],
  ["gpt-6-sol", 2, 0.2, 2.5, 10],
  ["gpt-6-luna", 0.1, 0.01, 0.125, 0.5],
])(
  "prices refreshed %s across context and service tiers",
  (model, input, read, write, output) => {
    const short = total(model, {
      input: 100,
      cache_read: 100,
      cache_write_5m: 100,
      output: 100,
    });
    expect(short).toMatchObject({ priced: true, estimated: false });
    expect(short.dollars).toBeCloseTo(
      (100 * (input + read + write + output)) / 1e6,
      12,
    );
    const long = total(model, { input: 1, cache_read: 272000, output: 10 });
    expect(long.dollars).toBeCloseTo(
      (2 * input + 272000 * read * 2 + 10 * output * 1.5) / 1e6,
      12,
    );
    expect(
      total(model, { input: 100 }, { ...direct, service_tier: "batch" })
        .dollars,
    ).toBeCloseTo((input * 50) / 1e6, 12);
    expect(
      total(model, { cache_read: 100 }, { ...direct, service_tier: "fast" })
        .dollars,
    ).toBeCloseTo((read * 200) / 1e6, 12);
  },
);
it("prices Claude 5.5 cache discounts, aliases, batch and fast modes", () => {
  expect(
    total("claude-opus-5-5", {
      input: 100,
      cache_read: 100,
      cache_write_5m: 100,
      cache_write_1h: 100,
      output: 100,
    }).dollars,
  ).toBeCloseTo(0.00372, 12);
  expect(
    total("claude-opus-5.5", { cache_read: 100 }, { ...direct, speed: "fast" })
      .dollars,
  ).toBeCloseTo(0.00004, 12);
  expect(
    total(
      "claude-opus-5-5",
      { cache_read: 100 },
      { ...direct, service_tier: "batch" },
    ).dollars,
  ).toBeCloseTo(0.00001, 12);
  expect(total("claude-sonnet-5-5", { input: 900000 }).dollars).toBeCloseTo(
    1.8,
    12,
  );
  expect(total("claude-sonnet-5.5", { input: 1000 }).dollars).toBeCloseTo(
    0.002,
    12,
  );
});
it("supports published Astra ultrafast rates only in its documented regions", () => {
  expect(
    total(
      "gpt-6-astra",
      { input: 1000, output: 1000 },
      { ...direct, service_tier: "ultrafast" },
    ).dollars,
  ).toBeCloseTo(0.36, 12);
  expect(
    total(
      "gpt-6-astra",
      { input: 1000 },
      { ...direct, service_tier: "ultrafast", inference_geo: "us" },
    ).dollars,
  ).toBeCloseTo(0.066, 12);
  expect(
    total(
      "gpt-6-astra",
      { input: 1000 },
      { ...direct, service_tier: "ultrafast", inference_geo: "eu" },
    ).priced,
  ).toBe(false);
  // GPT-6.1 Sol Ultrafast was published in the November 18 snapshot.
  expect(
    total(
      "gpt-6.1-sol",
      { input: 1000 },
      { ...direct, service_tier: "ultrafast" },
    ).dollars,
  ).toBeCloseTo(0.012, 12);
  expect(
    total(
      "gpt-6-sol",
      { input: 1000 },
      { ...direct, service_tier: "ultrafast" },
    ).priced,
  ).toBe(false);
});
it("does not refresh the verification date of unlisted legacy models", () => {
  expect(
    resolveRates(
      "openai",
      "gpt-5-codex",
      "delta",
      { input: 1 },
      direct,
      Date.parse("2026-10-20T00:00:00Z"),
    )._estimated,
  ).toBe(1);
  expect(
    resolveRates(
      "openai",
      "gpt-6.1-sol",
      "delta",
      { input: 1 },
      direct,
      Date.parse("2026-12-26T00:00:00Z"),
    )._estimated,
  ).toBe(0);
  expect(
    resolveRates(
      "openai",
      "gpt-6.1-sol",
      "delta",
      { input: 1 },
      direct,
      Date.parse("2026-09-29T00:00:00Z"),
    )._estimated,
  ).toBe(1);
});

it.each([
  ["claude-opus-5-6", 4, 0.2, 5, 8, 20],
  ["claude-sonnet-5-6", 2, 0.1, 2.5, 4, 10],
])("prices %s", (model, input, read, write5m, write1h, output) => {
  const value = total(model, {
    input: 100,
    cache_read: 100,
    cache_write_5m: 100,
    cache_write_1h: 100,
    output: 100,
  });
  expect(value).toMatchObject({ priced: true, estimated: false });
  expect(value.dollars).toBeCloseTo(
    (100 * (input + read + write5m + write1h + output)) / 1e6,
    12,
  );
});
it("selects a combined record's prompt tier from its largest request", () => {
  const counters = { cache_read: 900000, output: 100 };
  const price = (prompt_tokens: string) =>
    total("claude-haiku-5-5", counters, { ...direct, prompt_tokens }).dollars;
  expect(price("100000")).toBeCloseTo((900000 * 0.01 + 100 * 0.5) / 1e6, 12);
  expect(price("100001")).toBeCloseTo((900000 * 0.05 + 100 * 2.5) / 1e6, 12);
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
it("counts subagent usage without changing the session's displayed model", async () => {
  const { who, runs } = await opusWorkspace("subagents");
  const at = { run_id: runs[0] };
  await usage(env, who, { records: [opus("main", at)] });
  await usage(env, who, {
    records: [
      opus("subagents|1", {
        ...at,
        counter_epoch: "subagents-v1",
        model: "claude-haiku-5-5",
        occurred_at: Date.now(),
        counters: { cache_read: 900000 },
        pricing: { service_tier: "standard", prompt_tokens: 90000 },
      }),
    ],
  });
  const run = (await snapshot(env, "subagents")).agents.claude.find(
    (r) => (r.id ?? r.run_id) === runs[0],
  ) as { usage: { model: string; tokens: number; dollars: number } };
  expect(run.usage.model).toBe("claude-opus-5-6");
  expect(run.usage.tokens).toBe(906080);
  expect(run.usage.dollars).toBeCloseTo(0.0216 + 0.009, 12);
});
