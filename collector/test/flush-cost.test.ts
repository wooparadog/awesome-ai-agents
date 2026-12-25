import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { usage } from "../src/ingest";
import { workspace } from "./usage-traffic";
declare const TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
it("reads only the changed runs when it flushes", async () => {
  await applyD1Migrations(env.DB, TEST_MIGRATIONS);
  const who = await workspace("cost");
  // The cost must not depend on how many runs the workspace retains.
  await env.DB.batch([
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<900)
      INSERT INTO sessions(workspace_id,id,agent,identity_namespace,native_session_id,first_observed_at)
      SELECT 'cost','many-'||i,'claude','many','many-'||i,0 FROM n`,
    ),
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<900)
      INSERT INTO executions(workspace_id,id,installation_id,agent,created_at)
      SELECT 'cost','many-'||i,'machine','claude',0 FROM n`,
    ),
    env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<900)
      INSERT INTO session_runs(workspace_id,id,installation_id,session_id,execution_id,generation,started_at,ended_at,last_activity_at)
      SELECT 'cost','many-'||i,'machine','many-'||i,'many-'||i,1,0,1,0 FROM n`,
    ),
  ]);
  const at = Date.now() - 1000;
  await usage(env, who, {
    records: Array.from({ length: 8 }, (_, i) => ({
      run_id: `many-${i + 1}`,
      agent: "claude",
      provider: "anthropic",
      native_record_id: `r${i}`,
      stream_id: `r${i}`,
      counter_epoch: "0",
      model: "claude-opus-5-6",
      occurred_at: at,
      measurement_kind: "delta",
      counters: { input: 1, output: 1 },
    })),
  });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  await env.SUBSCRIPTIONS.getByName("cost").flushUsage();
  const cost = info.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .find((line) => line.event === "usage_flush_cost");
  info.mockRestore();
  expect(cost.runs).toBe(8);
  expect(
    (
      await env.DB.prepare(
        "SELECT id FROM session_runs WHERE usage_model='claude-opus-5-6' AND usage_observed_at=? ORDER BY id",
      )
        .bind(at)
        .all()
    ).results,
  ).toHaveLength(8);
  expect(cost.rows_read).toBeLessThan(200);
});
