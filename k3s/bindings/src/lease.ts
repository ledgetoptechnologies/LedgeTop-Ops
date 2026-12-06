import type { Clock, StateDb } from "./state.ts";

export interface LeaseHold { name: string; holder: string; epoch: number; expiresAt: number }

/**
 * Named lease with an epoch that rises on every change of holder. The epoch
 * fences database writes only (see guard()); it cannot fence an external call
 * that is already in flight when the lease is lost.
 * Clocks across pods must be NTP-synced and ttlMs far larger than their skew.
 */
export class Lease {
  db: StateDb; name: string; holder: string; ttlMs: number; clock: Clock;
  constructor(db: StateDb, name: string, holder: string, ttlMs: number, clock: Clock) {
    this.db = db; this.name = name; this.holder = holder; this.ttlMs = ttlMs; this.clock = clock;
  }

  /** Take the lease if it is free or expired, or extend it if we already hold it. */
  async acquire(): Promise<LeaseHold | null> {
    const now = this.clock();
    await this.db.prepare(
      `INSERT INTO k3s_leases (name, holder, epoch, expires_at) VALUES (?, ?, 1, ?)
       ON CONFLICT(name) DO UPDATE SET
         epoch = CASE WHEN k3s_leases.holder = excluded.holder AND k3s_leases.expires_at > ? THEN k3s_leases.epoch ELSE k3s_leases.epoch + 1 END,
         holder = excluded.holder, expires_at = excluded.expires_at
       WHERE k3s_leases.holder = excluded.holder OR k3s_leases.expires_at <= ?`,
    ).bind(this.name, this.holder, now + this.ttlMs, now, now).run();
    const row = await this.db.prepare("SELECT holder, epoch, expires_at FROM k3s_leases WHERE name = ?")
      .bind(this.name).first<{ holder: string; epoch: number; expires_at: number }>();
    if (!row || row.holder !== this.holder || row.expires_at <= now) return null;
    return { name: this.name, holder: this.holder, epoch: row.epoch, expiresAt: row.expires_at };
  }

  async release(hold: LeaseHold): Promise<void> {
    await this.db.prepare("UPDATE k3s_leases SET expires_at = 0 WHERE name = ? AND holder = ? AND epoch = ?")
      .bind(hold.name, hold.holder, hold.epoch).run();
  }

  /** SQL condition (plus its bind values) that is true only while `hold` is current. */
  static guard(hold: LeaseHold, now: number): { sql: string; values: unknown[] } {
    return {
      sql: "EXISTS (SELECT 1 FROM k3s_leases WHERE name = ? AND holder = ? AND epoch = ? AND expires_at > ?)",
      values: [hold.name, hold.holder, hold.epoch, now],
    };
  }
}
