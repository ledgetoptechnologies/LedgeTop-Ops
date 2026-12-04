/**
 * Durable state for the binding adapters goes through the same D1 shape the
 * Workers already use, so stream A's rqlite-backed D1 binding plugs in
 * unchanged. Required of that binding: Linearizable reads, atomic batch(),
 * meta.changes on writes, and RETURNING on single-statement writes.
 */
export interface StateStatement {
  bind(...values: unknown[]): StateStatement;
  run(): Promise<{ meta: { changes: number } }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}

export interface StateDb {
  prepare(sql: string): StateStatement;
  batch(statements: StateStatement[]): Promise<Array<{ meta: { changes: number } }>>;
}

/**
 * Bindings-owned tables. No column default, CHECK or trigger reads a clock or
 * RANDOM(): rqlite does not rewrite schema-stored expressions, so every time
 * and token comes from the application as a bound value.
 */
export const SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS k3s_leases (
    name TEXT PRIMARY KEY, holder TEXT NOT NULL, epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS k3s_queue_messages (
    id TEXT PRIMARY KEY, queue TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL,
    created_at INTEGER NOT NULL, visible_at INTEGER NOT NULL, lease_token TEXT)`,
  `CREATE INDEX IF NOT EXISTS k3s_queue_ready ON k3s_queue_messages (queue, visible_at)`,
  `CREATE TABLE IF NOT EXISTS k3s_queue_keys (
    queue TEXT NOT NULL, key TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (queue, key))`,
  `CREATE TABLE IF NOT EXISTS k3s_object_index (
    bucket TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL, size INTEGER NOT NULL, generation INTEGER NOT NULL,
    PRIMARY KEY (bucket, key))`,
  `CREATE INDEX IF NOT EXISTS k3s_object_generation ON k3s_object_index (bucket, generation)`,
  `CREATE TABLE IF NOT EXISTS k3s_bucket_scan (
    bucket TEXT PRIMARY KEY, generation INTEGER NOT NULL, cursor TEXT, baseline INTEGER NOT NULL, since INTEGER)`,
  `CREATE TABLE IF NOT EXISTS k3s_workflow_instances (
    workflow TEXT NOT NULL, id TEXT NOT NULL, params TEXT NOT NULL, status TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, next_run_at INTEGER NOT NULL,
    lease_token TEXT, lease_expires_at INTEGER, output TEXT, error TEXT,
    PRIMARY KEY (workflow, id))`,
  `CREATE INDEX IF NOT EXISTS k3s_workflow_runnable ON k3s_workflow_instances (workflow, status, next_run_at)`,
  `CREATE TABLE IF NOT EXISTS k3s_workflow_steps (
    workflow TEXT NOT NULL, instance_id TEXT NOT NULL, step_key TEXT NOT NULL, state TEXT NOT NULL,
    result TEXT, attempts INTEGER NOT NULL, wake_at INTEGER,
    PRIMARY KEY (workflow, instance_id, step_key))`,
  `CREATE TABLE IF NOT EXISTS k3s_cron_runs (
    worker TEXT NOT NULL, cron TEXT NOT NULL, slot INTEGER NOT NULL, holder TEXT NOT NULL,
    epoch INTEGER NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, attempts INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (worker, cron, slot))`,
  `CREATE TABLE IF NOT EXISTS k3s_rate_limits (
    namespace TEXT NOT NULL, key TEXT NOT NULL, window INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (namespace, key, window))`,
];

export async function applySchema(db: StateDb): Promise<void> {
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
}

export type Clock = () => number;
export const systemClock: Clock = () => Date.now();
