import type { Clock, StateDb } from "./state.ts";

/**
 * Durable replacement for the Workflows binding, as Ops and Client call it:
 * `create({ id, params })`, `get(id)`, `instance.status()`, `terminate()`.
 * A runner leases one instance at a time and replays `run(event, step)` from
 * the start; finished steps return their journaled result. A step whose
 * function ran but whose result was not journaled (pod killed) runs again, as
 * on Cloudflare, so side-effect steps must stay idempotent.
 */

export type WorkflowStatus = "queued" | "running" | "waiting" | "complete" | "errored" | "terminated" | "unknown";

const DEFAULT_RETRIES = { limit: 5, delay: 10_000, backoff: "exponential" as const };
const DEFAULT_TIMEOUT_MS = 10 * 60_000;

const UNIT_MS: Record<string, number> = { millisecond: 1, second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
export function durationMs(value: number | string): number {
  if (typeof value === "number") return value;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(millisecond|second|minute|hour|day|week)s?\s*$/i.exec(value);
  if (!match) throw new TypeError(`Unsupported duration: ${value}`);
  return Number(match[1]) * UNIT_MS[match[2].toLowerCase()];
}

class Suspend extends Error { until: number; constructor(until: number) { super("suspend"); this.until = until; } }
class LeaseLost extends Error { constructor() { super("workflow lease lost"); } }

export class WorkflowBinding {
  db: StateDb; workflow: string; clock: Clock;
  constructor(db: StateDb, workflow: string, clock: Clock) { this.db = db; this.workflow = workflow; this.clock = clock; }

  /** Like Cloudflare, a duplicate id is an error; callers rely on that to detect replays. */
  async create(options: { id?: string; params?: unknown } = {}): Promise<WorkflowInstanceHandle> {
    const id = options.id ?? crypto.randomUUID();
    const now = this.clock();
    const inserted = await this.db.prepare(
      `INSERT INTO k3s_workflow_instances (workflow, id, params, status, created_at, updated_at, next_run_at)
       VALUES (?, ?, ?, 'queued', ?, ?, ?) ON CONFLICT DO NOTHING`,
    ).bind(this.workflow, id, JSON.stringify(options.params ?? null), now, now, now).run();
    if (!inserted.meta.changes) throw new Error(`Workflow instance ${id} already exists`);
    return new WorkflowInstanceHandle(this, id);
  }

  async get(id: string): Promise<WorkflowInstanceHandle> {
    const row = await this.db.prepare("SELECT 1 AS found FROM k3s_workflow_instances WHERE workflow = ? AND id = ?").bind(this.workflow, id).first();
    if (!row) throw new Error(`Workflow instance ${id} not found`);
    return new WorkflowInstanceHandle(this, id);
  }
}

export class WorkflowInstanceHandle {
  binding: WorkflowBinding; id: string;
  constructor(binding: WorkflowBinding, id: string) { this.binding = binding; this.id = id; }

  async status(): Promise<{ status: WorkflowStatus; output?: unknown; error?: { name: string; message: string } }> {
    const { db, workflow, clock } = this.binding;
    const row = await db.prepare("SELECT status, output, error, lease_expires_at FROM k3s_workflow_instances WHERE workflow = ? AND id = ?")
      .bind(workflow, this.id).first<{ status: string; output: string | null; error: string | null; lease_expires_at: number | null }>();
    if (!row) return { status: "unknown" };
    let status = row.status as WorkflowStatus;
    if (status === "running" && !(row.lease_expires_at && row.lease_expires_at > clock())) status = "waiting";
    return {
      status,
      ...(row.output !== null ? { output: JSON.parse(row.output).v } : {}),
      ...(row.error !== null ? { error: JSON.parse(row.error) } : {}),
    };
  }

  /** Stops future runs. A step already executing finishes, but its journal write is refused. */
  async terminate(): Promise<void> {
    const { db, workflow, clock } = this.binding;
    await db.prepare(
      "UPDATE k3s_workflow_instances SET status = 'terminated', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE workflow = ? AND id = ? AND status NOT IN ('complete','errored','terminated')",
    ).bind(clock(), workflow, this.id).run();
  }

  async pause(): Promise<void> { throw new Error("pause() is not supported by the K3s workflow adapter"); }
  async resume(): Promise<void> { throw new Error("resume() is not supported by the K3s workflow adapter"); }
  async restart(): Promise<void> { throw new Error("restart() is not supported by the K3s workflow adapter"); }
}

interface StepConfig { retries?: { limit?: number; delay?: number | string; backoff?: "constant" | "linear" | "exponential" }; timeout?: number | string }

function backoffMs(config: StepConfig, attempt: number): number {
  const delay = durationMs(config.retries?.delay ?? DEFAULT_RETRIES.delay);
  const backoff = config.retries?.backoff ?? DEFAULT_RETRIES.backoff;
  if (backoff === "constant") return delay;
  if (backoff === "linear") return delay * attempt;
  return delay * 2 ** (attempt - 1);
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`Workflow step timed out after ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Executes leased instances of one Workflow class. */
export class WorkflowRunner {
  binding: WorkflowBinding;
  entrypoint: new (ctx: any, env: any) => { run(event: any, step: any): Promise<unknown> };
  env: unknown;
  leaseMs: number;

  constructor(binding: WorkflowBinding, entrypoint: WorkflowRunner["entrypoint"], env: unknown, options: { leaseMs?: number } = {}) {
    this.binding = binding; this.entrypoint = entrypoint; this.env = env; this.leaseMs = options.leaseMs ?? 60_000;
  }

  /** Claim and advance one runnable instance. Returns false when nothing was runnable. */
  async runOnce(): Promise<boolean> {
    const { db, workflow, clock } = this.binding;
    const now = clock();
    const candidate = await db.prepare(
      `SELECT id FROM k3s_workflow_instances WHERE workflow = ? AND status IN ('queued','running','waiting')
       AND next_run_at <= ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY next_run_at LIMIT 1`,
    ).bind(workflow, now, now).first<{ id: string }>();
    if (!candidate) return false;
    const token = crypto.randomUUID();
    const claimed = await db.prepare(
      `UPDATE k3s_workflow_instances SET status = 'running', lease_token = ?, lease_expires_at = ?, updated_at = ?
       WHERE workflow = ? AND id = ? AND status IN ('queued','running','waiting') AND next_run_at <= ?
       AND (lease_expires_at IS NULL OR lease_expires_at <= ?) RETURNING params, created_at`,
    ).bind(token, now + this.leaseMs, now, workflow, candidate.id, now, now).first<{ params: string; created_at: number }>();
    if (!claimed) return true;
    await this.execute(candidate.id, token, claimed);
    return true;
  }

  async execute(id: string, token: string, row: { params: string; created_at: number }): Promise<void> {
    const { db, workflow, clock } = this.binding;
    let lost = false;
    const heartbeat = setInterval(async () => {
      try {
        const renewed = await db.prepare("UPDATE k3s_workflow_instances SET lease_expires_at = ? WHERE workflow = ? AND id = ? AND lease_token = ?")
          .bind(clock() + this.leaseMs, workflow, id, token).run();
        if (!renewed.meta.changes) lost = true;
      } catch { /* the next fenced write decides */ }
    }, Math.max(1000, this.leaseMs / 3));

    // Every journal write carries this guard, so a runner that lost its lease changes nothing.
    const fence = "EXISTS (SELECT 1 FROM k3s_workflow_instances WHERE workflow = ? AND id = ? AND lease_token = ? AND status = 'running')";
    const journal = async (key: string, state: string, result: string | null, attempts: number, wakeAt: number | null) => {
      if (lost) throw new LeaseLost();
      const written = await db.prepare(
        `INSERT INTO k3s_workflow_steps (workflow, instance_id, step_key, state, result, attempts, wake_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${fence}
         ON CONFLICT (workflow, instance_id, step_key) DO UPDATE SET state = excluded.state, result = excluded.result, attempts = excluded.attempts, wake_at = excluded.wake_at`,
      ).bind(workflow, id, key, state, result, attempts, wakeAt, workflow, id, token).run();
      if (!written.meta.changes) throw new LeaseLost();
    };
    const finish = async (sets: string, values: unknown[]) => {
      await db.prepare(`UPDATE k3s_workflow_instances SET ${sets}, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE workflow = ? AND id = ? AND lease_token = ? AND status = 'running'`)
        .bind(...values, clock(), workflow, id, token).run();
    };

    const seen = new Map<string, number>();
    const keyFor = (name: string) => { const n = (seen.get(name) ?? 0) + 1; seen.set(name, n); return `${name}#${n}`; };
    const load = (key: string) => db.prepare("SELECT state, result, attempts, wake_at FROM k3s_workflow_steps WHERE workflow = ? AND instance_id = ? AND step_key = ?")
      .bind(workflow, id, key).first<{ state: string; result: string | null; attempts: number; wake_at: number | null }>();

    const step = {
      do: async (name: string, configOrFn: StepConfig | (() => Promise<unknown>), maybeFn?: () => Promise<unknown>) => {
        const config: StepConfig = typeof configOrFn === "function" ? {} : configOrFn;
        const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn)!;
        const key = keyFor(name);
        const prior = await load(key);
        if (prior?.state === "done") return JSON.parse(prior.result!).v;
        if (prior?.state === "failed") { const e = JSON.parse(prior.result!); throw Object.assign(new Error(e.message), { name: e.name }); }
        if (prior?.wake_at && prior.wake_at > clock()) throw new Suspend(prior.wake_at);
        const attempt = (prior?.attempts ?? 0) + 1;
        try {
          const value = await withTimeout(Promise.resolve().then(fn), durationMs(config.timeout ?? DEFAULT_TIMEOUT_MS));
          const encoded = JSON.stringify({ v: value });
          await journal(key, "done", encoded, attempt, null);
          return value === undefined ? undefined : JSON.parse(encoded).v;
        } catch (error) {
          if (error instanceof LeaseLost || error instanceof Suspend) throw error;
          const err = error instanceof Error ? error : new Error(String(error));
          const limit = config.retries?.limit ?? DEFAULT_RETRIES.limit;
          if (err.name !== "NonRetryableError" && attempt <= limit) {
            const wakeAt = clock() + backoffMs(config, attempt);
            await journal(key, "retrying", null, attempt, wakeAt);
            throw new Suspend(wakeAt);
          }
          await journal(key, "failed", JSON.stringify({ name: err.name, message: err.message }), attempt, null);
          throw err;
        }
      },
      sleep: async (name: string, duration: number | string) => {
        await sleepStep(keyFor(name), (first) => first + durationMs(duration));
      },
      sleepUntil: async (name: string, until: Date | number) => {
        await sleepStep(keyFor(name), () => (typeof until === "number" ? until : until.getTime()));
      },
      waitForEvent: async () => { throw new Error("waitForEvent() is not supported by the K3s workflow adapter"); },
    };
    const sleepStep = async (key: string, wakeFrom: (now: number) => number) => {
      const prior = await load(key);
      if (prior?.state === "done") return;
      const wakeAt = prior?.wake_at ?? wakeFrom(clock());
      if (wakeAt > clock()) {
        if (!prior) await journal(key, "sleeping", null, 0, wakeAt);
        throw new Suspend(wakeAt);
      }
      await journal(key, "done", JSON.stringify({ v: null }), 0, null);
    };

    try {
      const instance = new this.entrypoint({}, this.env);
      const output = await instance.run({ payload: JSON.parse(row.params), timestamp: new Date(row.created_at), instanceId: id }, step);
      if (lost) throw new LeaseLost();
      await finish("status = 'complete', output = ?", [JSON.stringify({ v: output })]);
    } catch (error) {
      if (error instanceof LeaseLost) return;
      if (error instanceof Suspend) { await finish("status = 'waiting', next_run_at = ?", [error.until]); return; }
      const err = error instanceof Error ? error : new Error(String(error));
      await finish("status = 'errored', error = ?", [JSON.stringify({ name: err.name, message: err.message })]);
    } finally {
      clearInterval(heartbeat);
    }
  }
}

/** Drop finished instances and their journals after `retentionMs` (call from a maintenance cron). */
export async function pruneWorkflows(db: StateDb, now: number, retentionMs = 30 * 86_400_000): Promise<void> {
  const cutoff = now - retentionMs;
  await db.batch([
    db.prepare(`DELETE FROM k3s_workflow_steps WHERE EXISTS (SELECT 1 FROM k3s_workflow_instances i WHERE i.workflow = k3s_workflow_steps.workflow
      AND i.id = k3s_workflow_steps.instance_id AND i.status IN ('complete','errored','terminated') AND i.updated_at < ?)`).bind(cutoff),
    db.prepare("DELETE FROM k3s_workflow_instances WHERE status IN ('complete','errored','terminated') AND updated_at < ?").bind(cutoff),
  ]);
}

