import type { Clock, StateDb } from "./state.ts";

export type Guard = { sql: string; values: unknown[] };

/** Workers `Queue` producer shape, as Ops calls it (`env.THUMBNAIL_QUEUE.send(body)`). */
export interface QueueProducer<T = unknown> {
  send(body: T, options?: { delaySeconds?: number; contentType?: string }): Promise<void>;
  sendBatch(messages: Iterable<{ body: T; delaySeconds?: number }>, options?: { delaySeconds?: number }): Promise<void>;
}

/** A message leased from some source; settle() must be fenced by the lease. */
export interface LeasedMessage { id: string; body: unknown; attempts: number; timestamp: Date; lease: string }

export interface QueueSource {
  /** Lease up to `max` visible messages for `visibilityMs`. */
  pull(max: number, visibilityMs: number): Promise<LeasedMessage[]>;
  /** Apply the outcome of one delivery. Must be a no-op when the lease was lost or has expired. */
  settle(acks: LeasedMessage[], retries: Array<{ message: LeasedMessage; delaySeconds: number }>): Promise<void>;
  /** Push the lease of still-held messages out by `visibilityMs` while the handler runs. */
  extend?(messages: LeasedMessage[], visibilityMs: number): Promise<void>;
}

export interface ConsumerConfig {
  queue: string;
  maxBatchSize: number;
  maxRetries: number;
  deadLetterQueue?: string;
  maxConcurrency?: number;
  retryDelaySeconds?: number;
  /** Must exceed the handler's longest run; a killed pod's messages reappear after it. */
  visibilityMs?: number;
}

/** From the wrangler `queues.consumers` entries, keeping Cloudflare's defaults. */
export function consumerConfigFromWrangler(entry: Record<string, any>): ConsumerConfig {
  return {
    queue: entry.queue,
    maxBatchSize: entry.max_batch_size ?? 10,
    maxRetries: entry.max_retries ?? 3,
    deadLetterQueue: entry.dead_letter_queue,
    maxConcurrency: entry.max_concurrency ?? 1,
    retryDelaySeconds: entry.retry_delay ?? 0,
  };
}

function serialize(body: unknown): string {
  // shortcut: JSON bodies only (Ops sends plain objects); upgrade if a producer sends Date/Map/bytes.
  const text = JSON.stringify(body);
  if (text === undefined) throw new TypeError("Queue message body must be JSON-serializable");
  return text;
}

/**
 * Durable queue in the bindings state DB. send() resolves only after the row
 * commits. Retry limit and DLQ come from the same ConsumerConfig the consumer
 * loop uses, so there is one source for them (Cloudflare default: 3, no DLQ).
 */
export class SqlQueue implements QueueProducer, QueueSource {
  db: StateDb; name: string; clock: Clock; deadLetterQueue?: string; maxRetries: number;
  constructor(db: StateDb, name: string, clock: Clock, consumer?: ConsumerConfig) {
    if (consumer && consumer.queue !== name) throw new Error(`consumer config is for ${consumer.queue}, not ${name}`);
    this.db = db; this.name = name; this.clock = clock;
    this.deadLetterQueue = consumer?.deadLetterQueue; this.maxRetries = consumer?.maxRetries ?? 3;
  }

  insert(body: unknown, delaySeconds = 0) {
    const now = this.clock();
    return this.db.prepare(
      "INSERT INTO k3s_queue_messages (id, queue, body, attempts, created_at, visible_at, lease_token) VALUES (?, ?, ?, 0, ?, ?, NULL)",
    ).bind(crypto.randomUUID(), this.name, serialize(body), now, now + Math.max(0, delaySeconds) * 1000);
  }

  /**
   * Producer-side dedupe for outbox writers: the message is enqueued only if
   * `idempotencyKey` was never used on this queue (keys outlive the message;
   * prune them with pruneQueueKeys). Returns the two statements so callers can
   * put them in the same atomic batch as their own writes.
   */
  insertOnce(body: unknown, idempotencyKey: string, delaySeconds = 0, guard?: Guard) {
    const now = this.clock();
    // An optional lease guard (Lease.guard) makes both writes no-ops for a writer that lost its lease.
    const g = guard ? { sql: ` AND ${guard.sql}`, values: guard.values } : { sql: "", values: [] };
    return [
      this.db.prepare(
        `INSERT INTO k3s_queue_messages (id, queue, body, attempts, created_at, visible_at, lease_token)
         SELECT ?, ?, ?, 0, ?, ?, NULL WHERE NOT EXISTS (SELECT 1 FROM k3s_queue_keys WHERE queue = ? AND key = ?)${g.sql}`,
      ).bind(crypto.randomUUID(), this.name, serialize(body), now, now + Math.max(0, delaySeconds) * 1000, this.name, idempotencyKey, ...g.values),
      this.db.prepare(`INSERT INTO k3s_queue_keys (queue, key, created_at) SELECT ?, ?, ? WHERE 1${g.sql} ON CONFLICT DO NOTHING`)
        .bind(this.name, idempotencyKey, now, ...g.values),
    ];
  }

  async sendOnce(body: unknown, idempotencyKey: string, options: { delaySeconds?: number } = {}): Promise<boolean> {
    const [inserted] = await this.db.batch(this.insertOnce(body, idempotencyKey, options.delaySeconds));
    return inserted.meta.changes > 0;
  }

  async send(body: unknown, options: { delaySeconds?: number } = {}): Promise<void> {
    await this.insert(body, options.delaySeconds).run();
  }

  async sendBatch(messages: Iterable<{ body: unknown; delaySeconds?: number }>, options: { delaySeconds?: number } = {}): Promise<void> {
    const statements = [...messages].map((m) => this.insert(m.body, m.delaySeconds ?? options.delaySeconds));
    if (statements.length) await this.db.batch(statements);
  }

  async pull(max: number, visibilityMs: number): Promise<LeasedMessage[]> {
    const now = this.clock();
    const candidates = await this.db.prepare(
      "SELECT id FROM k3s_queue_messages WHERE queue = ? AND visible_at <= ? ORDER BY visible_at, created_at LIMIT ?",
    ).bind(this.name, now, max).all<{ id: string }>();
    const leased: LeasedMessage[] = [];
    for (const { id } of candidates.results) {
      const token = crypto.randomUUID();
      // Conditional claim: two replicas racing for one row cannot both win it.
      const claimed = await this.db.prepare(
        `UPDATE k3s_queue_messages SET lease_token = ?, visible_at = ?, attempts = attempts + 1
         WHERE id = ? AND queue = ? AND visible_at <= ? RETURNING body, attempts, created_at`,
      ).bind(token, now + visibilityMs, id, this.name, now).first<{ body: string; attempts: number; created_at: number }>();
      if (!claimed) continue;
      const message = { id, body: JSON.parse(claimed.body), attempts: claimed.attempts, timestamp: new Date(claimed.created_at), lease: token };
      // Every allowed delivery already happened and the last one never settled (the pod died): dead-letter it, as Cloudflare would.
      if (claimed.attempts > this.maxRetries + 1) { await this.settle([], [{ message, delaySeconds: 0 }]); continue; }
      leased.push(message);
    }
    return leased;
  }

  // While a message is leased, visible_at is the lease expiry: a settle after it (even before anyone
  // re-pulled the message) changes nothing, so the message is delivered again.
  async settle(acks: LeasedMessage[], retries: Array<{ message: LeasedMessage; delaySeconds: number }>): Promise<void> {
    const now = this.clock();
    const held = "id = ? AND lease_token = ? AND visible_at > ?";
    const statements = acks.map((m) =>
      this.db.prepare(`DELETE FROM k3s_queue_messages WHERE ${held}`).bind(m.id, m.lease, now));
    for (const { message, delaySeconds } of retries) {
      if (message.attempts > this.maxRetries) {
        // Out of retries: move to the dead-letter queue (or drop, as Cloudflare does without one).
        if (this.deadLetterQueue) statements.push(this.db.prepare(
          `INSERT INTO k3s_queue_messages (id, queue, body, attempts, created_at, visible_at, lease_token)
           SELECT ?, ?, body, 0, ?, ?, NULL FROM k3s_queue_messages WHERE ${held}`,
        ).bind(crypto.randomUUID(), this.deadLetterQueue, now, now, message.id, message.lease, now));
        statements.push(this.db.prepare(`DELETE FROM k3s_queue_messages WHERE ${held}`).bind(message.id, message.lease, now));
      } else {
        statements.push(this.db.prepare(
          `UPDATE k3s_queue_messages SET lease_token = NULL, visible_at = ? WHERE ${held}`,
        ).bind(now + delaySeconds * 1000, message.id, message.lease, now));
      }
    }
    if (statements.length) await this.db.batch(statements);
  }

  async extend(messages: LeasedMessage[], visibilityMs: number): Promise<void> {
    const now = this.clock();
    if (messages.length) await this.db.batch(messages.map((m) => this.db.prepare(
      "UPDATE k3s_queue_messages SET visible_at = ? WHERE id = ? AND lease_token = ? AND visible_at > ?",
    ).bind(now + visibilityMs, m.id, m.lease, now)));
  }
}

type Outcome = { kind: "ack" } | { kind: "retry"; delaySeconds?: number };

/**
 * Deliver one batch to the Worker's `queue(batch, env, ctx)` handler with
 * Cloudflare's settle rules: on success, messages not explicitly retried are
 * acked; on throw, messages not explicitly acked are retried. The first
 * explicit ack()/retry() on a message wins.
 */
export async function deliverBatch(
  source: QueueSource,
  config: ConsumerConfig,
  handler: (batch: any) => Promise<void>,
): Promise<number> {
  const visibilityMs = config.visibilityMs ?? 15 * 60_000;
  const leased = await source.pull(config.maxBatchSize, visibilityMs);
  if (!leased.length) return 0;
  const outcomes = new Map<string, Outcome>();
  const early: Promise<unknown>[] = [];
  const decide = (id: string, outcome: Outcome) => {
    if (outcomes.has(id)) return;
    outcomes.set(id, outcome);
    // An explicit ack() is durable at once, so a pod lost later in the batch does not redeliver it.
    // A failed early ack is repeated (idempotently) in the final settle.
    if (outcome.kind === "ack") early.push(source.settle(leased.filter((m) => m.id === id), []).catch(() => {}));
  };
  // Keep the lease while the handler (and its waitUntil work) runs, for every message not yet acked:
  // an explicit retry() only takes effect at the final settle, so its message is still in progress.
  const renew = source.extend && setInterval(() => {
    source.extend!(leased.filter((m) => outcomes.get(m.id)?.kind !== "ack"), visibilityMs).catch(() => { /* the fenced settle decides */ });
  }, Math.max(1000, visibilityMs / 3));
  const batch = {
    queue: config.queue,
    messages: leased.map((m) => ({
      id: m.id, timestamp: m.timestamp, body: m.body, attempts: m.attempts,
      ack: () => decide(m.id, { kind: "ack" }),
      retry: (options?: { delaySeconds?: number }) => decide(m.id, { kind: "retry", delaySeconds: options?.delaySeconds }),
    })),
    ackAll: () => leased.forEach((m) => decide(m.id, { kind: "ack" })),
    retryAll: (options?: { delaySeconds?: number }) => leased.forEach((m) => decide(m.id, { kind: "retry", delaySeconds: options?.delaySeconds })),
  };
  let failed = false;
  try { await handler(batch); } catch (error) {
    failed = true;
    console.error(JSON.stringify({ event: "k3s.queue.handler_failed", queue: config.queue, error: error instanceof Error ? error.name : "unknown" }));
  } finally {
    if (renew) clearInterval(renew);
  }
  await Promise.all(early);
  const acks: LeasedMessage[] = [];
  const retries: Array<{ message: LeasedMessage; delaySeconds: number }> = [];
  for (const m of leased) {
    const outcome = outcomes.get(m.id) ?? (failed ? { kind: "retry" as const } : { kind: "ack" as const });
    if (outcome.kind === "ack") acks.push(m);
    else retries.push({ message: m, delaySeconds: outcome.delaySeconds ?? config.retryDelaySeconds ?? 0 });
  }
  await source.settle(acks, retries);
  return leased.length;
}

/** Forget idempotency keys older than `retentionMs` (call from a maintenance cron). */
export async function pruneQueueKeys(db: StateDb, now: number, retentionMs = 30 * 86_400_000): Promise<void> {
  await db.prepare("DELETE FROM k3s_queue_keys WHERE created_at < ?").bind(now - retentionMs).run();
}
