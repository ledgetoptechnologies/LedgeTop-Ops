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
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`Workflow step timed out after ${ms} ms`), { stepTimeout: true })), ms); }),
  ]).finally(() => clearTimeout(timer));
}

type Settled = { ok: true; value: unknown } | { ok: false; error: unknown } | "hung";
function settlesWithin(promise: Promise<unknown>, ms: number): Promise<Settled> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.then((value): Settled => ({ ok: true, value }), (error): Settled => ({ ok: false, error })),
    new Promise<"hung">((resolve) => { timer = setTimeout(() => resolve("hung"), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Executes leased instances of one Workflow class. */
export class WorkflowRunner {
  binding: WorkflowBinding;
  entrypoint: new (ctx: any, env: any) => { run(event: any, step: any): Promise<unknown> };
  env: unknown;
  leaseMs: number;
  /** Instances of this class one replica advances at once (the host runs this many loops). */
  concurrency: number;

  constructor(binding: WorkflowBinding, entrypoint: WorkflowRunner["entrypoint"], env: unknown, options: { leaseMs?: number; concurrency?: number } = {}) {
    this.binding = binding; this.entrypoint = entrypoint; this.env = env;
    this.leaseMs = options.leaseMs ?? 60_000; this.concurrency = options.concurrency ?? 4;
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
    // Suspending (sleep, retry backoff) or losing the lease must never surface
    // inside run(): Ops and Client wrap whole runs in try/catch that marks the
    // job failed. Instead the pending step call never settles and execute()
    // stops waiting on run(); the abandoned promise is garbage collected.
    type Halt = { kind: "suspend"; until: number } | { kind: "lost" };
    let halted: Halt | null = null;
    let signal!: (h: Halt) => void;
    const halt = new Promise<Halt>((resolve) => { signal = resolve; });
    const stop = (h: Halt): Promise<never> => { if (!halted) { halted = h; signal(h); } return new Promise<never>(() => {}); };
    const heartbeat = setInterval(async () => {
      try {
        const renewed = await db.prepare("UPDATE k3s_workflow_instances SET lease_expires_at = ? WHERE workflow = ? AND id = ? AND lease_token = ? AND lease_expires_at > ?")
          .bind(clock() + this.leaseMs, workflow, id, token, clock()).run();
        if (!renewed.meta.changes) stop({ kind: "lost" });
      } catch { /* the next fenced write decides */ }
    }, Math.max(1000, this.leaseMs / 3));

    // Every journal write carries this guard, so a runner whose lease was taken over, or has simply
    // expired, changes nothing.
    const fence = "EXISTS (SELECT 1 FROM k3s_workflow_instances WHERE workflow = ? AND id = ? AND lease_token = ? AND status = 'running' AND lease_expires_at > ?)";
    const journal = async (key: string, state: string, result: string | null, attempts: number, wakeAt: number | null): Promise<boolean> => {
      if (halted) return false;
      const written = await db.prepare(
        `INSERT INTO k3s_workflow_steps (workflow, instance_id, step_key, state, result, attempts, wake_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${fence}
         ON CONFLICT (workflow, instance_id, step_key) DO UPDATE SET state = excluded.state, result = excluded.result, attempts = excluded.attempts, wake_at = excluded.wake_at`,
      ).bind(workflow, id, key, state, result, attempts, wakeAt, workflow, id, token, clock()).run();
      if (!written.meta.changes) { stop({ kind: "lost" }); return false; }
      return true;
    };
    const finish = async (sets: string, values: unknown[]) => {
      await db.prepare(`UPDATE k3s_workflow_instances SET ${sets}, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE workflow = ? AND id = ? AND lease_token = ? AND status = 'running' AND lease_expires_at > ?`)
        .bind(...values, clock(), workflow, id, token, clock()).run();
    };

    const seen = new Map<string, number>();
    const keyFor = (name: string) => { const n = (seen.get(name) ?? 0) + 1; seen.set(name, n); return `${name}#${n}`; };
    const load = (key: string) => db.prepare("SELECT state, result, attempts, wake_at FROM k3s_workflow_steps WHERE workflow = ? AND instance_id = ? AND step_key = ?")
      .bind(workflow, id, key).first<{ state: string; result: string | null; attempts: number; wake_at: number | null }>();

    const step = {
      do: async (name: string, configOrFn: StepConfig | (() => Promise<unknown>), maybeFn?: () => Promise<unknown>) => {
        if (halted) return stop(halted);
        const config: StepConfig = typeof configOrFn === "function" ? {} : configOrFn;
        const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn)!;
        const key = keyFor(name);
        const prior = await load(key);
        if (prior?.state === "done") return JSON.parse(prior.result!).v;
        if (prior?.state === "failed") { const e = JSON.parse(prior.result!); throw Object.assign(new Error(e.message), { name: e.name }); }
        if (prior?.wake_at && prior.wake_at > clock()) return stop({ kind: "suspend", until: prior.wake_at });
        // A prior attempt in state "running" was lost with its pod; it still counts against the retry limit.
        const attempt = (prior?.attempts ?? 0) + 1;
        const limit = config.retries?.limit ?? DEFAULT_RETRIES.limit;
        if (attempt > limit + 1) {
          const lost = { name: "Error", message: `step "${name}" exhausted its attempts (the last ones were lost with their pod)` };
          if (!await journal(key, "failed", JSON.stringify(lost), attempt - 1, null)) return stop({ kind: "lost" });
          throw Object.assign(new Error(lost.message), { name: lost.name });
        }
        // The attempt is durable, under a fresh lease check, before the callback can cause any effect.
        if (!await journal(key, "running", null, attempt, null)) return stop({ kind: "lost" });
        let value: unknown;
        try {
          const call = Promise.resolve().then(fn);
          try {
            value = await withTimeout(call, durationMs(config.timeout ?? DEFAULT_TIMEOUT_MS));
          } catch (error) {
            if (!(error as any)?.stepTimeout) throw error;
            // A timed-out callback cannot be cancelled. Hold the lease until it settles: a late success is
            // kept (its effect already happened, so retrying would repeat it), a late failure is retried as
            // usual, and one that does not settle within the lease time fails the step rather than run twice.
            const late = await settlesWithin(call, this.leaseMs);
            if (late === "hung") throw Object.assign(new Error(`step "${name}" timed out and did not stop`), { name: "NonRetryableError" });
            if (!late.ok) throw late.error;
            value = late.value;
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          if (err.name !== "NonRetryableError" && attempt <= limit) {
            const wakeAt = clock() + backoffMs(config, attempt);
            if (await journal(key, "retrying", null, attempt, wakeAt)) return stop({ kind: "suspend", until: wakeAt });
            return stop({ kind: "lost" });
          }
          if (!await journal(key, "failed", JSON.stringify({ name: err.name, message: err.message }), attempt, null)) return stop({ kind: "lost" });
          throw err;
        }
        const encoded = JSON.stringify({ v: value });
        if (!await journal(key, "done", encoded, attempt, null)) return stop({ kind: "lost" });
        return value === undefined ? undefined : JSON.parse(encoded).v;
      },
      sleep: (name: string, duration: number | string) => sleepStep(keyFor(name), (first) => first + durationMs(duration)),
      sleepUntil: (name: string, until: Date | number) => sleepStep(keyFor(name), () => (typeof until === "number" ? until : until.getTime())),
      waitForEvent: async () => { throw new Error("waitForEvent() is not supported by the K3s workflow adapter"); },
    };
    const sleepStep = async (key: string, wakeFrom: (now: number) => number): Promise<void> => {
      if (halted) return stop(halted);
      const prior = await load(key);
      if (prior?.state === "done") return;
      const wakeAt = prior?.wake_at ?? wakeFrom(clock());
      if (wakeAt > clock()) {
        if (!prior && !await journal(key, "sleeping", null, 0, wakeAt)) return stop({ kind: "lost" });
        return stop({ kind: "suspend", until: wakeAt });
      }
      if (!await journal(key, "done", JSON.stringify({ v: null }), 0, null)) return stop({ kind: "lost" });
    };

    try {
      const run = (async () => {
        const instance = new this.entrypoint({}, this.env);
        return instance.run({ payload: JSON.parse(row.params), timestamp: new Date(row.created_at), instanceId: id }, step);
      })().then((output) => ({ kind: "done" as const, output }), (error) => ({ kind: "error" as const, error }));
      const outcome = await Promise.race([run, halt]);
      // `halted` is set inside step callbacks, which TypeScript's narrowing cannot see.
      const h = halted as Halt | null;
      if (h) {
        if (h.kind === "suspend") await finish("status = 'waiting', next_run_at = ?", [h.until]);
        return;
      }
      if (outcome.kind === "done") await finish("status = 'complete', output = ?", [JSON.stringify({ v: outcome.output })]);
      else if (outcome.kind === "error") {
        const err = outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
        await finish("status = 'errored', error = ?", [JSON.stringify({ name: err.name, message: err.message })]);
      }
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

