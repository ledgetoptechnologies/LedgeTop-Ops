import { Lease } from "./lease.ts";
import type { Guard, SqlQueue } from "./queue.ts";
import type { Clock, StateDb } from "./state.ts";

/**
 * K3s-native producer for `ltds-file-events`, replacing R2 event
 * notifications into a Cloudflare Queue. Bodies keep the shape
 * consumeFileEvents reads: { action, bucket, object: { key, size, eTag }, eventTime }.
 *
 * Two producers, deduplicated by idempotency key on the queue:
 * - ObjectEventLog: the S3 adapter records every put, multipart completion
 *   and delete it makes, right after the storage call succeeds.
 * - BucketScanner: walks the bucket under a lease to find what the adapter
 *   never sees (presigned browser uploads, NAS rclone writes, lifecycle
 *   deletes), and anything lost if a pod died between the storage call and
 *   the event write. Its latency is one scan pass, not seconds.
 * k3s_object_index holds the last known version (etag + upload second) per
 * key, which is how both tell a new version from one already announced. The
 * upload second is part of it so re-uploading identical bytes after a delete
 * still produces an event.
 */
const objectVersion = (etag: string, uploaded: Date) => `${etag}:${Math.floor(uploaded.getTime() / 1000)}`;

export interface FileEvent { action: string; bucket: string; object: { key: string; size?: number; eTag?: string }; eventTime: string }

export class ObjectEventLog {
  db: StateDb; queue: SqlQueue; clock: Clock;
  constructor(db: StateDb, queue: SqlQueue, clock: Clock) { this.db = db; this.queue = queue; this.clock = clock; }

  /** The object index row written alongside an event; generation follows the scanner's current pass. */
  indexPut(bucket: string, key: string, version: string, size: number, guard?: Guard) {
    return this.db.prepare(
      `INSERT INTO k3s_object_index (bucket, key, version, size, generation)
       SELECT ?, ?, ?, ?, COALESCE((SELECT generation FROM k3s_bucket_scan WHERE bucket = ?), 0) WHERE ${guard?.sql ?? "1"}
       ON CONFLICT (bucket, key) DO UPDATE SET version = excluded.version, size = excluded.size, generation = excluded.generation`,
    ).bind(bucket, key, version, size, bucket, ...(guard?.values ?? []));
  }

  /** `guard` (the scanner's lease) fences every write; the S3 adapter's own writes need none. */
  /** Returns true when the event was queued (false: already announced, or fenced out by `guard`). */
  async put(bucket: string, key: string, etag: string, size: number, uploaded: Date, action = "PutObject", guard?: Guard): Promise<boolean> {
    const version = objectVersion(etag, uploaded);
    const event: FileEvent = { action, bucket, object: { key, size, eTag: etag }, eventTime: uploaded.toISOString() };
    const [queued] = await this.db.batch([...this.queue.insertOnce(event, `put:${bucket}:${key}:${version}`, 0, guard), this.indexPut(bucket, key, version, size, guard)]);
    return queued.meta.changes > 0;
  }

  /** Returns true when the event was queued (false: already announced, or fenced out by `guard`). */
  async delete(bucket: string, key: string, action = "DeleteObject", guard?: Guard): Promise<boolean> {
    const known = await this.db.prepare("SELECT version FROM k3s_object_index WHERE bucket = ? AND key = ?").bind(bucket, key).first<{ version: string }>();
    const eTag = known?.version.slice(0, known.version.lastIndexOf(":"));
    const event: FileEvent = { action, bucket, object: { key, ...(eTag ? { eTag } : {}) }, eventTime: new Date(this.clock()).toISOString() };
    const [queued] = await this.db.batch([
      // An unknown prior version gets a time-based key, so the delete is never mistaken for an earlier one.
      ...this.queue.insertOnce(event, `delete:${bucket}:${key}:${known?.version ?? `unknown@${this.clock()}`}`, 0, guard),
      this.db.prepare(`DELETE FROM k3s_object_index WHERE bucket = ? AND key = ? AND ${guard?.sql ?? "1"}`).bind(bucket, key, ...(guard?.values ?? [])),
    ]);
    return queued.meta.changes > 0;
  }
}

interface Lister {
  list(options: { cursor?: string; limit?: number }): Promise<{ objects: Array<{ key: string; etag: string; size: number; uploaded: Date }>; truncated: boolean; cursor?: string }>;
}

export class BucketScanner {
  db: StateDb; bucket: string; source: Lister; events: ObjectEventLog; lease: Lease; clock: Clock; pageSize: number; pagesPerTick: number;

  constructor(options: {
    db: StateDb; bucket: string; source: Lister; events: ObjectEventLog; holder: string; clock: Clock;
    leaseMs?: number; pageSize?: number; pagesPerTick?: number;
  }) {
    this.db = options.db; this.bucket = options.bucket; this.source = options.source; this.events = options.events; this.clock = options.clock;
    this.lease = new Lease(options.db, `scan:${options.bucket}`, options.holder, options.leaseMs ?? 60_000, options.clock);
    this.pageSize = options.pageSize ?? 1000; this.pagesPerTick = options.pagesPerTick ?? 20;
  }

  /**
   * Start tracking a bucket. The first pass only records what exists, so
   * cutover does not replay every object already in R2, except objects whose
   * LastModified is at or after `since`: those are announced. Set `since` to
   * the moment the old file-events consumer stopped (T_events), minus a margin
   * for clock skew; idempotency keys make the overlap harmless. Compared at
   * whole seconds, because S3 HEAD reports LastModified in seconds.
   * Deletes in that window cannot be seen: the key is simply absent.
   */
  async init(options: { since?: Date | number } = {}): Promise<void> {
    const since = options.since === undefined ? null : Math.floor((typeof options.since === "number" ? options.since : options.since.getTime()) / 1000);
    await this.db.prepare("INSERT INTO k3s_bucket_scan (bucket, generation, cursor, baseline, since) VALUES (?, 1, NULL, 1, ?) ON CONFLICT DO NOTHING")
      .bind(this.bucket, since).run();
  }

  /** Advance the scan a few pages. Returns how many events this tick produced. */
  async tick(): Promise<number> {
    const first = await this.lease.acquire();
    if (!first) return 0;
    let state = await this.db.prepare("SELECT generation, cursor, baseline, since FROM k3s_bucket_scan WHERE bucket = ?").bind(this.bucket)
      .first<{ generation: number; cursor: string | null; baseline: number; since: number | null }>();
    if (!state) throw new Error(`bucket scan for ${this.bucket} is not initialised`);
    let produced = 0;
    let hold = first;
    for (let page = 0; page < this.pagesPerTick; page++) {
      if (page > 0) { const renewed = await this.lease.acquire(); if (renewed?.epoch !== hold.epoch) return produced; hold = renewed; }
      const listed = await this.source.list({ cursor: state.cursor ?? undefined, limit: this.pageSize });
      // Every write below carries the lease guard, checked as it lands: a scanner that lost its lease
      // mid-page (paused pod, partition) announces, indexes and deletes nothing.
      const fence = () => Lease.guard(hold, this.clock());
      for (const object of listed.objects) {
        const version = objectVersion(object.etag, object.uploaded);
        const known = await this.db.prepare("SELECT version FROM k3s_object_index WHERE bucket = ? AND key = ?").bind(this.bucket, object.key).first<{ version: string }>();
        if (known?.version === version) {
          const g = fence();
          await this.db.prepare(`UPDATE k3s_object_index SET generation = ? WHERE bucket = ? AND key = ? AND ${g.sql}`).bind(state.generation, this.bucket, object.key, ...g.values).run();
        } else if (state.baseline && (state.since === null || Math.floor(object.uploaded.getTime() / 1000) < state.since)) {
          await this.events.indexPut(this.bucket, object.key, version, object.size, fence()).run();
        } else {
          if (await this.events.put(this.bucket, object.key, object.etag, object.size, object.uploaded, "PutObject", fence())) produced++;
        }
      }
      const guard = fence();
      if (listed.truncated) {
        const moved = await this.db.prepare(`UPDATE k3s_bucket_scan SET cursor = ? WHERE bucket = ? AND generation = ? AND ${guard.sql}`)
          .bind(listed.cursor ?? null, this.bucket, state.generation, ...guard.values).run();
        if (!moved.meta.changes) return produced; // lease lost: the new holder continues from the saved cursor
        state = { ...state, cursor: listed.cursor ?? null };
        continue;
      }
      // Full pass done: anything not seen in it is gone.
      const gone = await this.db.prepare("SELECT key, version FROM k3s_object_index WHERE bucket = ? AND generation < ?")
        .bind(this.bucket, state.generation).all<{ key: string; version: string }>();
      // Each delete is conditional on the index row still being the version this pass found missing, so an
      // upload the S3 adapter indexed in between is neither announced as deleted nor dropped from the index.
      if (!state.baseline) for (const { key, version } of gone.results) {
        const lease = fence();
        const queued = await this.events.delete(this.bucket, key, "DeleteObject", {
          sql: `${lease.sql} AND EXISTS (SELECT 1 FROM k3s_object_index WHERE bucket = ? AND key = ? AND version = ? AND generation < ?)`,
          values: [...lease.values, this.bucket, key, version, state.generation],
        });
        if (queued) produced++; // count only events that landed, not ones fenced out by a racing upload
      }
      else await this.db.prepare(`DELETE FROM k3s_object_index WHERE bucket = ? AND generation < ? AND ${guard.sql}`).bind(this.bucket, state.generation, ...guard.values).run();
      await this.db.prepare(`UPDATE k3s_bucket_scan SET generation = generation + 1, cursor = NULL, baseline = 0 WHERE bucket = ? AND generation = ? AND ${guard.sql}`)
        .bind(this.bucket, state.generation, ...guard.values).run();
      return produced;
    }
    return produced;
  }
}
