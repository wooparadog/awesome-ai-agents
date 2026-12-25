import { catalog, resolveRates, type PricingContext } from "./pricing";

// Usage evidence lives in the workspace's Durable Object, where a record costs one
// written row. D1 receives only changed daily totals, every few minutes. Snapshots
// overlay the totals that have not been written yet, so viewers never wait for that.
export const FLUSH_INTERVAL_MS = 5 * 60 * 1000;
const EVIDENCE_MS = 7 * 86400000;
const BASELINE_MS = 30 * 86400000;
const DAY_MS = 86400000;
const PAGE = 500;
const PAGES_PER_CALL = 30;
const FLUSH_ROWS = 200;

const metrics = [
  "input",
  "output",
  "cache_read",
  "cache_write_5m",
  "cache_write_1h",
] as const;
type Metrics = Record<(typeof metrics)[number], number>;
export type UsageInput = Metrics & {
  id: string;
  run_id: string;
  agent: string;
  provider: string;
  stream_id: string;
  epoch: string;
  model: string | null;
  occurred_at: number;
  kind: string;
  pricing: Record<string, string>;
  day_start: number;
  day_end: number;
};
// What the caller just read from D1, which stays authoritative for both.
export type Workspace = { id: string; revision: number; reset_at: number };
export type Bucket = Metrics & {
  day_start: number;
  day_end: number;
  run_id: string;
  agent: string;
  provider: string;
  model: string;
  rates: string;
  records: number;
  incomplete: number;
};
export type RunUsage = {
  run_id: string;
  model: string | null;
  observed_at: number;
};
type Evidence = Metrics & {
  id: string;
  agent: string;
  provider: string;
  stream_id: string;
  epoch: string;
  model: string | null;
  occurred_at: number;
  kind: string;
  pricing: string;
  rates: string;
  day_start: number;
  day_end: number;
  runs: string;
  contribution: string | null;
  frozen: number;
};
type Contribution = Metrics & {
  model: string;
  rates: string;
  incomplete: number;
};
type State = {
  workspace: string;
  reset_at: number;
  // Counts usage changes. Added to D1's revision, it orders everything viewers see.
  revision: number;
  // Buckets and runs changed after this usage revision are not in D1 yet.
  flushed: number;
  flush_at: number;
  attempts: number;
  // Import position, or "done" once D1's evidence has been taken over.
  imported: string;
  // Catalog version that every retained record has been priced with.
  catalog: string;
  cleaned_at: number;
};
const initial: State = {
  workspace: "",
  reset_at: 0,
  revision: 0,
  flushed: 0,
  flush_at: 0,
  attempts: 0,
  imported: "",
  catalog: "",
  cleaned_at: 0,
};
class Conflict extends Error {}
type Changes = Map<string, Bucket>;
const bucketKey = (b: Omit<Bucket, keyof Metrics | "records" | "incomplete">) =>
  JSON.stringify([
    b.day_start,
    b.run_id,
    b.agent,
    b.provider,
    b.model,
    b.rates,
  ]);
export { bucketKey };

export class UsageStore {
  private state: State;
  // Only orders notifications. Every caller passes a freshly read value, so it
  // needs no storage.
  private d1Revision = 0;
  private importing?: Promise<boolean>;
  private flushing?: Promise<void>;
  constructor(
    private storage: DurableObjectStorage,
    private env: Env,
  ) {
    const sql = storage.sql;
    // WITHOUT ROWID keeps each table to one written row per change.
    sql.exec(`CREATE TABLE IF NOT EXISTS usage_state(id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage_evidence(
      id TEXT PRIMARY KEY, agent TEXT NOT NULL, provider TEXT NOT NULL, stream_id TEXT NOT NULL, epoch TEXT NOT NULL,
      model TEXT, occurred_at INTEGER NOT NULL, kind TEXT NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
      cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
      pricing TEXT NOT NULL, rates TEXT NOT NULL, day_start INTEGER NOT NULL, day_end INTEGER NOT NULL,
      runs TEXT NOT NULL, contribution TEXT, frozen INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_cumulative ON usage_evidence(provider,stream_id,occurred_at,id) WHERE kind='cumulative';
    CREATE TABLE IF NOT EXISTS usage_streams(
      provider TEXT NOT NULL, stream_id TEXT NOT NULL, first_exact_at INTEGER NOT NULL,
      PRIMARY KEY(provider,stream_id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_buckets(
      day_start INTEGER NOT NULL, run_id TEXT NOT NULL, agent TEXT NOT NULL, provider TEXT NOT NULL,
      model TEXT NOT NULL, rates TEXT NOT NULL, day_end INTEGER NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
      cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
      records INTEGER NOT NULL, incomplete INTEGER NOT NULL, rev INTEGER NOT NULL,
      PRIMARY KEY(day_start,run_id,agent,provider,model,rates)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_runs(
      run_id TEXT PRIMARY KEY, model TEXT, observed_at INTEGER NOT NULL, rev INTEGER NOT NULL) WITHOUT ROWID;`);
    const saved = sql
      .exec<{ json: string }>("SELECT json FROM usage_state WHERE id=1")
      .toArray()[0];
    this.state = { ...initial, ...(saved ? JSON.parse(saved.json) : {}) };
  }

  revision(d1Revision = 0) {
    this.d1Revision = Math.max(this.d1Revision, d1Revision);
    return this.d1Revision + this.state.revision;
  }
  wakeAt() {
    return this.state.flush_at || Infinity;
  }

  // Memory follows storage only after the transaction commits.
  private transaction<T>(work: (state: State) => T): T {
    const next = { ...this.state };
    const result = this.storage.transactionSync(() => {
      const value = work(next);
      if (JSON.stringify(next) !== JSON.stringify(this.state))
        this.storage.sql.exec(
          "INSERT INTO usage_state(id,json) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json",
          JSON.stringify(next),
        );
      return value;
    });
    this.state = next;
    return result;
  }
  // Returns the usage revision for a change and makes sure D1 will receive it.
  private advance(state: State) {
    state.revision++;
    state.flush_at ||= Date.now() + FLUSH_INTERVAL_MS;
    return state.revision;
  }
  private enter(workspace: Workspace) {
    this.revision(workspace.revision);
    if (
      this.state.workspace === workspace.id &&
      workspace.reset_at <= this.state.reset_at
    )
      return;
    this.transaction((state) => {
      state.workspace = workspace.id;
      if (workspace.reset_at <= state.reset_at) return;
      for (const table of [
        "usage_evidence",
        "usage_streams",
        "usage_buckets",
        "usage_runs",
      ])
        this.storage.sql.exec(`DELETE FROM ${table}`);
      state.reset_at = workspace.reset_at;
      state.revision++;
      state.flushed = state.revision;
      state.flush_at = 0;
      // The reset also emptied D1, so a restarted import has nothing stale to find.
      if (state.imported !== "done") state.imported = "";
    });
  }

  /** Returns null while D1's evidence is still being taken over. */
  async record(workspace: Workspace, records: UsageInput[]) {
    this.enter(workspace);
    if (!(await this.ensureImported())) return null;
    this.reprice();
    const sql = this.storage.sql;
    let read = 0,
      written = 0;
    const exec = <T extends Record<string, SqlStorageValue>>(
      query: string,
      ...values: SqlStorageValue[]
    ) => {
      const cursor = sql.exec<T>(query, ...values);
      const rows = cursor.toArray();
      read += cursor.rowsRead;
      written += cursor.rowsWritten;
      return rows;
    };
    try {
      const changed = this.transaction((state) => {
        const changes: Changes = new Map();
        const runs = new Map<string, RunUsage>();
        let touched = false;
        for (const input of records) {
          // A reset may have been applied after the Worker checked this.
          if (input.occurred_at < state.reset_at) continue;
          touched = this.insert(exec, input, changes, runs) || touched;
        }
        if (!touched) return false;
        const rev = this.advance(state);
        this.writeBuckets(exec, changes, rev);
        for (const run of runs.values())
          exec(
            `INSERT INTO usage_runs(run_id,model,observed_at,rev) VALUES(?,?,?,?)
            ON CONFLICT(run_id) DO UPDATE SET model=excluded.model,observed_at=excluded.observed_at,rev=excluded.rev`,
            run.run_id,
            run.model,
            run.observed_at,
            rev,
          );
        return true;
      });
      return { conflict: false, changed, read, written };
    } catch (error) {
      if (error instanceof Conflict)
        return { conflict: true, changed: false, read, written };
      throw error;
    }
  }

  private insert(
    exec: Exec,
    input: UsageInput,
    changes: Changes,
    runs: Map<string, RunUsage>,
  ): boolean {
    const row = exec<Evidence>(
      "SELECT * FROM usage_evidence WHERE id=?",
      input.id,
    )[0];
    if (!row) {
      const fresh: Evidence = {
        ...input,
        pricing: JSON.stringify(input.pricing),
        rates: price(input),
        runs: JSON.stringify([input.run_id]),
        contribution: null,
        frozen: 0,
      };
      exec(
        `INSERT INTO usage_evidence(${columns.join()}) VALUES(${columns.map(() => "?").join()})`,
        ...columns.map((c) => fresh[c]),
      );
      if (fresh.kind === "cumulative") {
        // A late sample changes only its own difference and its successor's.
        const next = exec<Evidence>(
          `SELECT * FROM usage_evidence WHERE kind='cumulative' AND provider=? AND stream_id=? AND epoch=?
          AND (occurred_at,id)>(?,?) ORDER BY occurred_at,id LIMIT 1`,
          fresh.provider,
          fresh.stream_id,
          fresh.epoch,
          fresh.occurred_at,
          fresh.id,
        );
        for (const sample of [fresh, ...next])
          this.recompute(exec, sample, changes);
      } else {
        this.adjust(changes, fresh, contribution(fresh), 1);
        if (fresh.epoch === "responses-v1")
          this.supersede(exec, fresh, changes);
      }
      this.observe(exec, runs, input.run_id, fresh);
      return true;
    }
    // Claude repeats a message's usage with a new timestamp for each content block.
    const repeated = row.provider === "anthropic" && row.kind === "delta";
    if (
      row.agent !== input.agent ||
      row.provider !== input.provider ||
      row.stream_id !== input.stream_id ||
      row.epoch !== input.epoch ||
      row.kind !== input.kind ||
      row.model !== input.model ||
      (row.occurred_at !== input.occurred_at && !repeated) ||
      metrics.some((m) => row[m] !== input[m])
    )
      throw new Conflict();
    const pricing = JSON.parse(row.pricing) as Record<string, string>;
    let enriched = false;
    for (const [key, value] of Object.entries(input.pricing)) {
      if (pricing[key] == null) {
        pricing[key] = value;
        enriched = true;
      } else if (pricing[key] !== value) throw new Conflict();
    }
    if (enriched && !row.frozen) {
      this.setPrice(
        exec,
        row,
        JSON.stringify(pricing),
        price({ ...row, pricing: pricing as PricingContext }),
        changes,
      );
    } else enriched = false;
    const observers = JSON.parse(row.runs) as string[];
    if (observers.includes(input.run_id)) return enriched;
    observers.push(input.run_id);
    row.runs = JSON.stringify(observers);
    exec("UPDATE usage_evidence SET runs=? WHERE id=?", row.runs, row.id);
    this.adjust(changes, row, contribution(row), 1, [input.run_id]);
    this.observe(exec, runs, input.run_id, row);
    return true;
  }
  // Exact responses replace cumulative estimates from the first response onward.
  private supersede(exec: Exec, row: Evidence, changes: Changes) {
    const first = exec<{ first_exact_at: number }>(
      "SELECT first_exact_at FROM usage_streams WHERE provider=? AND stream_id=?",
      row.provider,
      row.stream_id,
    )[0]?.first_exact_at;
    if (first !== undefined && first <= row.occurred_at) return;
    exec(
      `INSERT INTO usage_streams(provider,stream_id,first_exact_at) VALUES(?,?,?)
      ON CONFLICT(provider,stream_id) DO UPDATE SET first_exact_at=excluded.first_exact_at`,
      row.provider,
      row.stream_id,
      row.occurred_at,
    );
    for (const sample of exec<Evidence>(
      `SELECT * FROM usage_evidence WHERE kind='cumulative' AND provider=? AND stream_id=? AND occurred_at>=? AND contribution IS NOT NULL`,
      row.provider,
      row.stream_id,
      row.occurred_at,
    ))
      this.recompute(exec, sample, changes);
  }
  private recompute(exec: Exec, row: Evidence, changes: Changes) {
    if (row.frozen) return;
    const exact = exec<{ first_exact_at: number }>(
      "SELECT first_exact_at FROM usage_streams WHERE provider=? AND stream_id=?",
      row.provider,
      row.stream_id,
    )[0]?.first_exact_at;
    let value: string | null = null;
    if (exact === undefined || exact > row.occurred_at) {
      const previous = exec<Evidence>(
        `SELECT * FROM usage_evidence WHERE kind='cumulative' AND provider=? AND stream_id=? AND epoch=?
        AND (occurred_at,id)<(?,?) ORDER BY occurred_at DESC,id DESC LIMIT 1`,
        row.provider,
        row.stream_id,
        row.epoch,
        row.occurred_at,
        row.id,
      )[0];
      value = JSON.stringify(difference(row, previous));
    }
    if (value === row.contribution) return;
    this.adjust(changes, row, contribution(row), -1);
    row.contribution = value;
    this.adjust(changes, row, contribution(row), 1);
    exec("UPDATE usage_evidence SET contribution=? WHERE id=?", value, row.id);
  }
  private setPrice(
    exec: Exec,
    row: Evidence,
    pricing: string,
    rates: string,
    changes: Changes,
  ) {
    this.adjust(changes, row, contribution(row), -1);
    row.pricing = pricing;
    row.rates = rates;
    if (row.contribution) {
      const value = JSON.parse(row.contribution) as Contribution;
      // An unattributed difference between two models stays unpriced.
      if (value.model) value.rates = rates;
      row.contribution = JSON.stringify(value);
    }
    this.adjust(changes, row, contribution(row), 1);
    exec(
      "UPDATE usage_evidence SET pricing=?,rates=?,contribution=? WHERE id=?",
      pricing,
      rates,
      row.contribution,
      row.id,
    );
  }
  // The empty run ID holds workspace totals, counted once however many runs saw them.
  private adjust(
    changes: Changes,
    row: Evidence,
    value: Contribution | null,
    sign: 1 | -1,
    targets = ["", ...(JSON.parse(row.runs) as string[])],
  ) {
    if (!value) return;
    for (const run_id of targets) {
      const bucket: Bucket = {
        day_start: row.day_start,
        day_end: row.day_end,
        run_id,
        agent: row.agent,
        provider: row.provider,
        model: value.model,
        rates: value.rates,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_write_5m: 0,
        cache_write_1h: 0,
        records: 0,
        incomplete: 0,
      };
      const key = bucketKey(bucket);
      const total = changes.get(key) ?? bucket;
      for (const metric of metrics) total[metric] += sign * value[metric];
      total.records += sign;
      total.incomplete += sign * value.incomplete;
      changes.set(key, total);
    }
  }
  private writeBuckets(exec: Exec, changes: Changes, rev: number) {
    for (const b of changes.values()) {
      if (!b.records && !b.incomplete && metrics.every((m) => !b[m])) continue;
      exec(
        `INSERT INTO usage_buckets(${bucketColumns.join()},rev) VALUES(${bucketColumns.map(() => "?").join()},?)
        ON CONFLICT(day_start,run_id,agent,provider,model,rates) DO UPDATE SET input=input+excluded.input,output=output+excluded.output,
        cache_read=cache_read+excluded.cache_read,cache_write_5m=cache_write_5m+excluded.cache_write_5m,
        cache_write_1h=cache_write_1h+excluded.cache_write_1h,records=records+excluded.records,
        incomplete=incomplete+excluded.incomplete,rev=excluded.rev`,
        ...bucketColumns.map((c) => b[c]),
        rev,
      );
    }
  }
  private observe(
    exec: Exec,
    runs: Map<string, RunUsage>,
    run_id: string,
    row: Evidence,
  ) {
    // Subagents often use another model than the session they work for.
    if (row.epoch === "subagents-v1") return;
    const current =
      runs.get(run_id) ??
      exec<RunUsage>(
        "SELECT run_id,model,observed_at FROM usage_runs WHERE run_id=?",
        run_id,
      )[0];
    if ((current?.observed_at ?? -1) <= row.occurred_at)
      runs.set(run_id, {
        run_id,
        model: row.model,
        observed_at: row.occurred_at,
      });
  }

  /** Totals that D1 does not have yet, as absolute values. Call before reading D1. */
  pending(workspace: Workspace, from: number, to: number) {
    this.enter(workspace);
    const { flushed, revision, imported } = this.state;
    const result = {
      revision: this.state.revision,
      buckets: [] as Bucket[],
      runs: [] as RunUsage[],
      rows_read: 0,
    };
    if (imported !== "done" || flushed === revision) return result;
    const buckets = this.storage.sql.exec<Bucket>(
      `SELECT ${bucketColumns.join()} FROM usage_buckets WHERE day_start>=? AND day_start<? AND rev>?`,
      from,
      to,
      flushed,
    );
    result.buckets = buckets.toArray();
    const runs = this.storage.sql.exec<RunUsage>(
      "SELECT run_id,model,observed_at FROM usage_runs WHERE rev>?",
      flushed,
    );
    result.runs = runs.toArray();
    result.rows_read = buckets.rowsRead + runs.rowsRead;
    return result;
  }

  /** Writes changed totals to D1. Values are absolute, so repeating it is harmless. */
  flush(): Promise<void> {
    return (this.flushing ??= this.flushOnce().finally(
      () => (this.flushing = undefined),
    ));
  }
  private async flushOnce() {
    const { workspace, reset_at, revision, flushed } = this.state;
    if (revision === flushed) {
      if (this.state.flush_at)
        this.transaction((state) => void (state.flush_at = 0));
      return;
    }
    const sql = this.storage.sql;
    const buckets = sql
      .exec<Bucket>(
        `SELECT ${bucketColumns.join()} FROM usage_buckets WHERE rev>?`,
        flushed,
      )
      .toArray();
    const runs = sql
      .exec<RunUsage>(
        "SELECT run_id,model,observed_at FROM usage_runs WHERE rev>?",
        flushed,
      )
      .toArray();
    const db = this.env.DB;
    // Each statement checks that no reset has emptied the workspace meanwhile.
    const current =
      "(SELECT usage_reset_at FROM workspaces WHERE id=?1)=?3" as const;
    const field = (name: string) => `json_extract(j.value,'$.${name}')`;
    const statements: D1PreparedStatement[] = [];
    const add = (query: string, rows: unknown[]) => {
      for (let i = 0; i < rows.length; i += FLUSH_ROWS)
        statements.push(
          db
            .prepare(query)
            .bind(
              workspace,
              JSON.stringify(rows.slice(i, i + FLUSH_ROWS)),
              reset_at,
            ),
        );
    };
    add(
      `INSERT INTO usage_rollups(workspace_id,${bucketColumns.join()})
      SELECT ?1,${bucketColumns.map(field).join()} FROM json_each(?2) j WHERE ${current}
      ON CONFLICT(workspace_id,run_id,day_start,agent,provider,model,rates) DO UPDATE SET day_end=excluded.day_end,
      ${[...metrics, "records", "incomplete"].map((c) => `${c}=excluded.${c}`).join()}`,
      buckets.filter((b) => b.records),
    );
    add(
      `DELETE FROM usage_rollups WHERE rowid IN (SELECT r.rowid FROM json_each(?2) j CROSS JOIN usage_rollups r
      WHERE r.workspace_id=?1 AND ${["run_id", "day_start", "agent", "provider", "model", "rates"].map((c) => `r.${c}=${field(c)}`).join(" AND ")}) AND ${current}`,
      buckets.filter((b) => !b.records),
    );
    add(
      // Found by key first; joined directly, D1 scans every run of the workspace.
      `WITH changed AS MATERIALIZED (SELECT r.rowid AS target,${field("model")} AS model,${field("observed_at")} AS observed_at
      FROM json_each(?2) j CROSS JOIN session_runs r WHERE r.workspace_id=?1 AND r.id=${field("run_id")})
      UPDATE session_runs SET usage_model=changed.model,usage_observed_at=changed.observed_at
      FROM changed WHERE session_runs.rowid=changed.target AND ${current}`,
      runs,
    );
    let results: D1Result[];
    try {
      results = await db.batch(statements);
    } catch (error) {
      this.transaction((state) => {
        state.attempts++;
        state.flush_at =
          Date.now() +
          Math.min(FLUSH_INTERVAL_MS * 2 ** (state.attempts - 1), 3600000);
      });
      console.warn(
        JSON.stringify({
          event: "usage_flush_retry",
          attempts: this.state.attempts,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
      return;
    }
    // A reset during the write already discarded this state.
    if (this.state.reset_at !== reset_at) return;
    this.transaction((state) => {
      state.flushed = revision;
      state.attempts = 0;
      state.flush_at =
        state.revision > revision ? Date.now() + FLUSH_INTERVAL_MS : 0;
      sql.exec(
        "DELETE FROM usage_buckets WHERE records=0 AND rev<=?",
        revision,
      );
    });
    console.info(
      JSON.stringify({
        event: "usage_flush_cost",
        rows_read: results.reduce((n, r) => n + r.meta.rows_read, 0),
        rows_written: results.reduce((n, r) => n + r.meta.rows_written, 0),
        buckets: buckets.length,
        runs: runs.length,
      }),
    );
  }

  async maintain(workspace: Workspace, now = Date.now()) {
    this.enter(workspace);
    if (!(await this.ensureImported())) return { imported: false, repriced: 0 };
    const repriced = this.reprice();
    this.clean(now);
    if (this.wakeAt() <= now) await this.flush();
    return { imported: true, repriced };
  }

  // A new catalog reaches retained evidence here. Records whose price did not
  // change keep their rates, including whether those were an estimate.
  private reprice(): number {
    if (this.state.catalog === catalog.version) return 0;
    return this.transaction((state) => {
      const exec: Exec = (query, ...values) =>
        this.storage.sql.exec<any>(query, ...values).toArray();
      const changes: Changes = new Map();
      let after = "",
        count = 0;
      for (;;) {
        const rows = exec<Evidence>(
          "SELECT * FROM usage_evidence WHERE id>? ORDER BY id LIMIT ?",
          after,
          PAGE,
        );
        for (const row of rows) {
          if (row.frozen) continue;
          const rates = price({ ...row, pricing: JSON.parse(row.pricing) });
          if (samePrice(rates, row.rates)) continue;
          this.setPrice(exec, row, row.pricing, rates, changes);
          count++;
        }
        if (rows.length < PAGE) break;
        after = rows[rows.length - 1].id;
      }
      if (count) this.writeBuckets(exec, changes, this.advance(state));
      state.catalog = catalog.version;
      return count;
    });
  }

  // Daily totals outlive their evidence. Nothing is subtracted here.
  private clean(now: number) {
    if (this.state.cleaned_at > now - DAY_MS) return;
    const cutoff = now - EVIDENCE_MS;
    const sql = this.storage.sql;
    this.transaction((state) => {
      sql.exec(
        "DELETE FROM usage_evidence WHERE kind='delta' AND occurred_at<?",
        cutoff,
      );
      // Keep one older sample per stream as the baseline for the next one.
      sql.exec(
        `DELETE FROM usage_evidence WHERE id IN (SELECT u.id FROM usage_evidence u WHERE u.kind='cumulative' AND u.occurred_at<?
        AND (u.occurred_at<? OR EXISTS(SELECT 1 FROM usage_evidence n WHERE n.kind='cumulative' AND n.provider=u.provider
        AND n.stream_id=u.stream_id AND n.epoch=u.epoch AND (n.occurred_at,n.id)>(u.occurred_at,u.id) AND n.occurred_at<?)))`,
        cutoff,
        now - BASELINE_MS,
        cutoff,
      );
      sql.exec(
        "UPDATE usage_evidence SET frozen=1,contribution=NULL WHERE kind='cumulative' AND frozen=0 AND occurred_at<?",
        cutoff,
      );
      // One spare day: evidence near the cutoff may still belong to these.
      sql.exec(
        "DELETE FROM usage_buckets WHERE day_end<=? AND rev<=?",
        cutoff - DAY_MS,
        state.flushed,
      );
      sql.exec(
        "DELETE FROM usage_runs WHERE observed_at<? AND rev<=?",
        cutoff - DAY_MS,
        state.flushed,
      );
      sql.exec(
        "DELETE FROM usage_streams WHERE first_exact_at<?",
        now - BASELINE_MS,
      );
      state.cleaned_at = now;
    });
  }

  // Takes over the evidence and totals that earlier versions kept in D1. Migration
  // 0023 stops D1 from accepting more, so this copies a fixed set and can resume.
  private ensureImported(): Promise<boolean> {
    if (this.state.imported === "done") return Promise.resolve(true);
    return (this.importing ??= this.importPages()
      .catch((error) => {
        // Completed pages are kept; reporters retry, and so does the hourly job.
        console.warn(
          JSON.stringify({
            event: "usage_import_retry",
            reason: error instanceof Error ? error.message : String(error),
          }),
        );
        return false;
      })
      .finally(() => (this.importing = undefined)));
  }
  private async importPages(): Promise<boolean> {
    const sql = this.storage.sql;
    const horizon = Date.now() - EVIDENCE_MS - 2 * DAY_MS;
    for (let page = 0; page < PAGES_PER_CALL; page++) {
      const { workspace, reset_at, imported } = this.state;
      const [phase, after = ""] = imported
        ? (JSON.parse(imported) as [string, string])
        : ["evidence"];
      let rows: Record<string, any>[];
      let store: (row: Record<string, any>) => void;
      if (phase === "evidence") {
        rows = await this.page(
          `SELECT u.id AS cursor,u.*,c.id AS contributes,c.model AS c_model,c.rates AS c_rates,c.input AS c_input,c.output AS c_output,
          c.cache_read AS c_cache_read,c.cache_write_5m AS c_cache_write_5m,c.cache_write_1h AS c_cache_write_1h,c.incomplete AS c_incomplete,
          (SELECT json_group_array(o.run_id) FROM usage_observations o WHERE o.workspace_id=u.workspace_id AND o.usage_id=u.id) AS runs
          FROM usage_records u LEFT JOIN usage_contributions c ON c.workspace_id=u.workspace_id AND c.id=u.id
          WHERE u.workspace_id=? AND u.id>? AND u.day_start IS NOT NULL AND (u.archived=0 OR u.measurement_kind='cumulative')
          ORDER BY u.id LIMIT ?`,
          workspace,
          after,
        );
        store = (row) => {
          const cumulative = row.measurement_kind === "cumulative";
          const evidence: Evidence = {
            ...(row as Evidence),
            epoch: row.counter_epoch,
            kind: row.measurement_kind,
            pricing: row.pricing_json,
            rates:
              (cumulative ? null : row.c_rates) ?? row.resolved_rates ?? "{}",
            contribution:
              cumulative && row.contributes && !row.archived
                ? JSON.stringify({
                    model: row.c_model,
                    rates: row.c_rates,
                    input: row.c_input,
                    output: row.c_output,
                    cache_read: row.c_cache_read,
                    cache_write_5m: row.c_cache_write_5m,
                    cache_write_1h: row.c_cache_write_1h,
                    incomplete: row.c_incomplete,
                  } satisfies Contribution)
                : null,
            frozen: row.archived,
          };
          sql.exec(
            `INSERT OR REPLACE INTO usage_evidence(${columns.join()}) VALUES(${columns.map(() => "?").join()})`,
            ...columns.map((c) => evidence[c]),
          );
          if (!cumulative && evidence.epoch === "responses-v1")
            sql.exec(
              `INSERT INTO usage_streams(provider,stream_id,first_exact_at) VALUES(?,?,?)
              ON CONFLICT(provider,stream_id) DO UPDATE SET first_exact_at=excluded.first_exact_at
              WHERE excluded.first_exact_at<first_exact_at`,
              evidence.provider,
              evidence.stream_id,
              evidence.occurred_at,
            );
        };
      } else if (phase === "buckets") {
        rows = await this.page(
          `SELECT rowid AS cursor,${bucketColumns.join()} FROM usage_rollups
          WHERE workspace_id=? AND rowid>CAST(? AS INTEGER) AND day_end>${horizon} ORDER BY rowid LIMIT ?`,
          workspace,
          after,
        );
        store = (row) =>
          sql.exec(
            `INSERT OR REPLACE INTO usage_buckets(${bucketColumns.join()},rev) VALUES(${bucketColumns.map(() => "?").join()},0)`,
            ...bucketColumns.map((c) => row[c]),
          );
      } else {
        rows = await this.page(
          `SELECT id AS cursor,usage_model,usage_observed_at FROM session_runs
          WHERE workspace_id=? AND id>? AND usage_observed_at>${horizon} ORDER BY id LIMIT ?`,
          workspace,
          after,
        );
        store = (row) =>
          sql.exec(
            "INSERT OR REPLACE INTO usage_runs(run_id,model,observed_at,rev) VALUES(?,?,?,0)",
            row.cursor,
            row.usage_model,
            row.usage_observed_at,
          );
      }
      // A reset arrived during the read; start over on what it left.
      if (this.state.reset_at !== reset_at) continue;
      this.transaction((state) => {
        rows.forEach(store);
        state.imported =
          rows.length === PAGE
            ? JSON.stringify([phase, String(rows[PAGE - 1].cursor)])
            : phase === "evidence"
              ? JSON.stringify(["buckets", "0"])
              : phase === "buckets"
                ? JSON.stringify(["runs", ""])
                : "done";
      });
      if (this.state.imported === "done") return true;
    }
    return false;
  }
  private async page(query: string, workspace: string, after: string) {
    return (
      await this.env.DB.prepare(query)
        .bind(workspace, after, PAGE)
        .all<Record<string, any>>()
    ).results;
  }
}

type Exec = <T extends Record<string, SqlStorageValue>>(
  query: string,
  ...values: SqlStorageValue[]
) => T[];
const columns = [
  "id",
  "agent",
  "provider",
  "stream_id",
  "epoch",
  "model",
  "occurred_at",
  "kind",
  ...metrics,
  "pricing",
  "rates",
  "day_start",
  "day_end",
  "runs",
  "contribution",
  "frozen",
] as const;
const bucketColumns = [
  "day_start",
  "day_end",
  "run_id",
  "agent",
  "provider",
  "model",
  "rates",
  ...metrics,
  "records",
  "incomplete",
] as const;

function price(
  row: Metrics & {
    provider: string;
    model: string | null;
    kind: string;
    occurred_at: number;
    pricing: PricingContext;
  },
) {
  return JSON.stringify(
    resolveRates(
      row.provider,
      row.model,
      row.kind,
      row,
      row.pricing,
      row.occurred_at,
    ),
  );
}
function samePrice(a: string, b: string) {
  if (a === b) return true;
  const [x, y] = [a, b].map((text) => {
    const { _estimated, ...rates } = JSON.parse(text) as Record<string, number>;
    return rates;
  });
  // Unpriced evidence has no rates to compare, only different ways to say so.
  if (!x._unit || !y._unit) return false;
  const keys = Object.keys(x);
  return (
    keys.length === Object.keys(y).length && keys.every((k) => x[k] === y[k])
  );
}
// What a record adds to daily totals; null when exact responses replaced it.
function contribution(row: Evidence): Contribution | null {
  if (row.kind === "cumulative")
    return row.contribution ? JSON.parse(row.contribution) : null;
  const { input, output, cache_read, cache_write_5m, cache_write_1h } = row;
  return {
    model: row.model ?? "",
    rates: row.rates,
    input,
    output,
    cache_read,
    cache_write_5m,
    cache_write_1h,
    incomplete: 0,
  };
}
function difference(row: Evidence, previous?: Evidence): Contribution {
  // Without a usable baseline the amount is unknown, not zero.
  const broken =
    !previous ||
    row.input < previous.input ||
    row.output < previous.output ||
    row.cache_read < previous.cache_read;
  const attributed = row.model != null && row.model === previous?.model;
  const cached = broken ? 0 : row.cache_read - previous.cache_read;
  return {
    model: attributed ? row.model! : "",
    rates: attributed ? row.rates : "{}",
    input: broken ? 0 : Math.max(row.input - previous.input - cached, 0),
    output: broken ? 0 : row.output - previous.output,
    cache_read: cached,
    cache_write_5m: row.cache_write_5m,
    cache_write_1h: row.cache_write_1h,
    incomplete: Number(broken),
  };
}
