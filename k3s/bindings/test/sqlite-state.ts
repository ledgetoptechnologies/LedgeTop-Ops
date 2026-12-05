// Test double: the StateDb shape over node:sqlite. batch() is one transaction.
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { applySchema, type StateDb, type StateStatement } from "../src/state.ts";

class Statement implements StateStatement {
  db: DatabaseSync; sql: string; values: unknown[];
  constructor(db: DatabaseSync, sql: string, values: unknown[] = []) { this.db = db; this.sql = sql; this.values = values; }
  bind(...values: unknown[]): StateStatement { return new Statement(this.db, this.sql, values); }
  args(): any[] { return this.values.map((v) => (v === undefined ? null : v)); }
  async run() { return { meta: { changes: Number(this.db.prepare(this.sql).run(...this.args()).changes) } }; }
  async first<T>() { return (this.db.prepare(this.sql).get(...this.args()) as T) ?? null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...this.args()) as T[] }; }
}

// Integration mode: K3S_STATE_RQLITE_URL + K3S_STATE_RQLITE_ADAPTER (path to stream A's d1-rqlite.ts) run the
// suite against a real rqlite cluster. One shared database: the package script runs files one at a time.
async function rqliteState(url: string, adapter: string): Promise<StateDb> {
  const { createRqliteD1 } = await import(pathToFileURL(adapter).href);
  const db = createRqliteD1({ url }) as StateDb;
  const { results } = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'k3s_%'").all<{ name: string }>();
  if (results.length) await db.batch(results.map(({ name }) => db.prepare(`DROP TABLE ${name}`)));
  await applySchema(db);
  return db;
}

export async function memoryState(): Promise<StateDb> {
  const url = process.env.K3S_STATE_RQLITE_URL;
  if (url) return rqliteState(url, process.env.K3S_STATE_RQLITE_ADAPTER!);
  const raw = new DatabaseSync(":memory:");
  const db = {
    prepare: (sql: string) => new Statement(raw, sql),
    async batch(statements: StateStatement[]) {
      raw.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        raw.exec("COMMIT");
        return out;
      } catch (error) { raw.exec("ROLLBACK"); throw error; }
    },
  };
  await applySchema(db);
  return db;
}

export function manualClock(start = Date.UTC(2026, 11, 4, 12, 0, 0)) {
  let now = start;
  const clock = () => now;
  clock.advance = (ms: number) => { now += ms; };
  clock.set = (ms: number) => { now = ms; };
  return clock;
}
