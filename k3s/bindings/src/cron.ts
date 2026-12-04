import { Lease, type LeaseHold } from "./lease.ts";
import type { Clock, StateDb } from "./state.ts";

/**
 * The single source of truth for K3s schedules: every slot installed on the
 * live Workers today. Ops has 10 because production deploy profiles
 * (scripts/production-deploy-profile*.json) install 6-51/15, while
 * apps/operations/wrangler.jsonc deliberately lists 9
 * (scripts/staging-config-scaffold.test.mjs). We keep installed behavior:
 * the 6-51/15 handler is gated by its own feature flag, so carrying the slot
 * turns nothing on. Changing a slot is an owner decision, not a migration step.
 */
export const CRON_MANIFEST: Record<"ledgetop-ops" | "ledgetop-clients" | "ledgetop-ops-sync", Array<{ cron: string; purpose: string }>> = {
  "ledgetop-ops": [
    { cron: "*/15 * * * *", purpose: "consolidated maintenance: Incoming rclone, Stream poll, TFR/SUA, PA sync 08:15, file-index 08:30, retention 08:45, cleanup and recovery" },
    { cron: "*/5 * * * *", purpose: "client request, service, feedback, Incoming and Viewer notifications; Viewer revocations; thumbnail fallback" },
    { cron: "2-57/5 * * * *", purpose: "Client Hub index" },
    { cron: "17 * * * *", purpose: "PA secondary snapshot recovery" },
    { cron: "4-59/15 * * * *", purpose: "native PA delivery mail" },
    { cron: "3-58/5 * * * *", purpose: "PA API v2 monitor (flag-gated)" },
    { cron: "1-56/5 * * * *", purpose: "native Directory outbox" },
    { cron: "11-56/15 * * * *", purpose: "client onboarding notices (flag-gated)" },
    { cron: "13-58/15 * * * *", purpose: "client onboarding portal activation" },
    { cron: "6-51/15 * * * *", purpose: "native Directory reconciliation (installed live, absent from wrangler.jsonc, flag-gated)" },
  ],
  "ledgetop-clients": [
    { cron: "*/5 * * * *", purpose: "invitation mail processing" },
    { cron: "15 * * * *", purpose: "invitation mail; ZIP, attachment and delegated-share expiry; cloud-transfer cleanup" },
  ],
  "ledgetop-ops-sync": [
    { cron: "*/5 * * * *", purpose: "native staff cohort reconcile (DB switch defaults off)" },
  ],
};

const BOUNDS: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

function parseField(field: string, [lo, hi]: [number, number]): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error(`Unsupported cron field: ${field}`);
    let from: number, to: number;
    if (match[1] === "*") [from, to] = [lo, hi];
    else if (match[1].includes("-")) [from, to] = match[1].split("-").map(Number);
    else { from = Number(match[1]); to = match[2] ? hi : from; } // "5/15" means 5-max/15
    const stepBy = match[2] ? Number(match[2]) : 1;
    if (from < lo || to > hi || from > to || stepBy < 1) throw new Error(`Cron field out of range: ${field}`);
    for (let v = from; v <= to; v += stepBy) values.add(v);
  }
  return values;
}

export interface CronSchedule { expression: string; matches(date: Date): boolean }

export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Cron needs 5 fields: ${expression}`);
  // shortcut: no names (MON, JAN), L, W or # syntax, and no day-of-month/day-of-week OR rule; no installed schedule uses them.
  if (fields[2] !== "*" && fields[4] !== "*") throw new Error(`Restricting both day fields is not supported: ${expression}`);
  const [minute, hour, day, month, weekday] = fields.map((f, i) => parseField(f, BOUNDS[i]));
  return {
    expression,
    matches: (d) => minute.has(d.getUTCMinutes()) && hour.has(d.getUTCHours()) && day.has(d.getUTCDate())
      && month.has(d.getUTCMonth() + 1) && weekday.has(d.getUTCDay()),
  };
}

type ScheduledHandler = (controller: any, env: unknown, ctx: any) => Promise<void> | void;

/**
 * Runs a Worker's `scheduled()` handler from every replica, but only the
 * holder of the `cron:<worker>` lease fires, and each (cron, minute) slot is
 * claimed by one row insert fenced by the lease epoch. A slot missed during a
 * failover runs once, late, if it is no older than `catchUpMs`; older missed
 * slots are skipped and logged, as Cloudflare never replays them.
 * Slots before `notBefore` never fire: at cutover set it to the time the
 * Cloudflare triggers were removed, so no slot runs on both platforms.
 * A slot claimed by a holder that lost the lease before recording an outcome
 * (pod killed mid-run) is reclaimed once by the next holder while still in
 * catch-up range. A deposed holder's in-flight handler cannot be stopped;
 * its outcome write is fenced, and its own app writes must be idempotent.
 * Only the newest missed slot per cron fires late, never a backlog.
 */
export class CronScheduler {
  db: StateDb; worker: string; schedules: CronSchedule[]; handler: ScheduledHandler; env: unknown; clock: Clock;
  lease: Lease; catchUpMs: number; notBefore: number; hold: LeaseHold | null = null; running = new Set<Promise<void>>();

  constructor(options: {
    db: StateDb; worker: string; crons: string[]; handler: ScheduledHandler; env: unknown; holder: string;
    clock: Clock; leaseMs?: number; catchUpMs?: number; notBefore?: number;
  }) {
    this.db = options.db; this.worker = options.worker; this.handler = options.handler; this.env = options.env; this.clock = options.clock;
    this.schedules = options.crons.map(parseCron);
    this.lease = new Lease(options.db, `cron:${options.worker}`, options.holder, options.leaseMs ?? 60_000, options.clock);
    this.catchUpMs = options.catchUpMs ?? 10 * 60_000;
    this.notBefore = options.notBefore ?? options.clock();
  }

  /** Call every few seconds (well under the lease TTL). Returns the slots this replica started. */
  async tick(): Promise<Array<{ cron: string; slot: number }>> {
    const before = this.hold;
    this.hold = await this.lease.acquire();
    if (before && this.running.size && this.hold?.epoch !== before.epoch)
      console.error(JSON.stringify({ event: "k3s.cron.lease_lost_in_flight", worker: this.worker, running: this.running.size }));
    if (!this.hold) return [];
    const now = this.clock();
    const started: Array<{ cron: string; slot: number }> = [];
    // Slots left running under an older epoch that will never be reclaimed (already retried once, or past
    // catch-up) are closed as abandoned, so nothing stays "running" forever.
    const sweep = Lease.guard(this.hold, now);
    const abandoned = await this.db.prepare(
      `UPDATE k3s_cron_runs SET state = 'abandoned', finished_at = ? WHERE worker = ? AND state = 'running' AND epoch < ?
       AND (attempts >= 2 OR slot < ?) AND ${sweep.sql}`,
    ).bind(now, this.worker, this.hold.epoch, now - this.catchUpMs, ...sweep.values).run();
    if (abandoned.meta.changes) console.error(JSON.stringify({ event: "k3s.cron.abandoned", worker: this.worker, slots: abandoned.meta.changes }));
    for (const schedule of this.schedules) {
      const slot = this.latestSlot(schedule, now);
      if (slot === null) continue;
      const guard = Lease.guard(this.hold, now);
      // New slot: insert. Abandoned slot (still running under an older lease epoch): take it over, once.
      const claimed = await this.db.prepare(
        `INSERT INTO k3s_cron_runs (worker, cron, slot, holder, epoch, state, started_at, attempts)
         SELECT ?, ?, ?, ?, ?, 'running', ?, 1 WHERE ${guard.sql}
         ON CONFLICT (worker, cron, slot) DO UPDATE SET holder = excluded.holder, epoch = excluded.epoch,
           started_at = excluded.started_at, attempts = k3s_cron_runs.attempts + 1
         WHERE k3s_cron_runs.state = 'running' AND k3s_cron_runs.epoch < excluded.epoch AND k3s_cron_runs.attempts < 2
         RETURNING attempts`,
      ).bind(this.worker, schedule.expression, slot, this.hold.holder, this.hold.epoch, now, ...guard.values).first<{ attempts: number }>();
      if (!claimed) continue;
      if (claimed.attempts > 1) console.error(JSON.stringify({ event: "k3s.cron.reclaimed", worker: this.worker, cron: schedule.expression, slot }));
      started.push({ cron: schedule.expression, slot });
      const run = this.fire(schedule.expression, slot, this.hold).catch(() => {
        // fire() already logs; never let a rejection take the replica down.
      });
      this.running.add(run);
      void run.finally(() => this.running.delete(run));
    }
    return started;
  }

  latestSlot(schedule: CronSchedule, now: number): number | null {
    const minute = Math.floor(now / 60_000) * 60_000;
    for (let t = minute; t >= Math.max(now - this.catchUpMs, this.notBefore); t -= 60_000) if (schedule.matches(new Date(t))) return t;
    return null;
  }

  async fire(cron: string, slot: number, hold: LeaseHold): Promise<void> {
    const pending: Promise<unknown>[] = [];
    let state = "done";
    try {
      await this.handler(
        { cron, scheduledTime: slot, type: "scheduled", noRetry() {} },
        this.env,
        { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} },
      );
    } catch (error) {
      state = "failed";
      console.error(JSON.stringify({ event: "k3s.cron.failed", worker: this.worker, cron, slot, error: error instanceof Error ? error.name : "unknown" }));
    }
    // Like Workers, waitUntil work runs to completion even when the handler throws.
    for (const result of await Promise.allSettled(pending)) if (result.status === "rejected") state = "failed";
    try {
      // Fenced to the claiming holder and epoch and to a lease that is still live: a holder whose lease
      // expired records nothing, and the slot stays reclaimable by the next holder.
      const guard = Lease.guard(hold, this.clock());
      const recorded = await this.db.prepare(`UPDATE k3s_cron_runs SET state = ?, finished_at = ? WHERE worker = ? AND cron = ? AND slot = ? AND holder = ? AND epoch = ? AND ${guard.sql}`)
        .bind(state, this.clock(), this.worker, cron, slot, hold.holder, hold.epoch, ...guard.values).run();
      if (!recorded.meta.changes) console.error(JSON.stringify({ event: "k3s.cron.outcome_fenced", worker: this.worker, cron, slot }));
    } catch {
      console.error(JSON.stringify({ event: "k3s.cron.record_failed", worker: this.worker, cron, slot }));
    }
  }

  /** Let in-flight handlers finish (SIGTERM path), then give the lease up. */
  async drain(): Promise<void> {
    await Promise.allSettled([...this.running]);
    if (this.hold) await this.lease.release(this.hold);
  }
}
