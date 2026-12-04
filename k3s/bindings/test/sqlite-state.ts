// Test double: the StateDb shape over node:sqlite. batch() is one transaction.
import { DatabaseSync } from "node:sqlite";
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

export async function memoryState(): Promise<StateDb & { raw: DatabaseSync }> {
  const raw = new DatabaseSync(":memory:");
  const db = {
    raw,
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
