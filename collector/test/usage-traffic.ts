import { env } from "cloudflare:workers";
import { ingest } from "../src/ingest";
import { snapshot } from "../src/snapshot";
import type { Identity } from "../src/auth";

// Deterministic, so a failure can be repeated from its seed.
export function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed ^ (seed >>> 15), 2246822519) + 0x9e3779b9) | 0;
    return ((seed ^ (seed >>> 13)) >>> 0) % n;
  };
}
export const RUNS = 4;
export function traffic(
  seed: number,
  batches: number,
  now = Date.now(),
  days = 5,
) {
  const pick = random(seed);
  const sent: Record<string, any>[] = [];
  let id = 0;
  const time = () => now - pick(days * 86400) * 1000 - 1000;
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
export async function workspace(id: string) {
  const now = Date.now();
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
export const totals = async (id: string) => ({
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
export async function visible(id: string) {
  const { cost, agents } = await snapshot(env, id);
  return {
    cost,
    runs: Object.values(agents)
      .flat()
      .map((r) => [r.id, r.usage_model, r.usage_observed_at, r.usage])
      .sort(),
  };
}
