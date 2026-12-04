import test from "node:test";
import assert from "node:assert/strict";
import { SqlQueue } from "../src/queue.ts";
import { ObjectEventLog, BucketScanner } from "../src/object-events.ts";
import { S3Bucket } from "../src/r2-s3.ts";
import { memoryState, manualClock } from "./sqlite-state.ts";

/** A bucket that only lists: stands in for R2 when objects change behind the adapter's back. */
function listing() {
  const objects = new Map<string, { etag: string; size: number; uploaded: Date }>();
  return {
    objects,
    async list({ cursor, limit = 1000 }: { cursor?: string; limit?: number }) {
      const keys = [...objects.keys()].sort().filter((k) => !cursor || k > cursor);
      const page = keys.slice(0, limit);
      return { objects: page.map((key) => ({ key, ...objects.get(key)! })), truncated: keys.length > limit, cursor: keys.length > limit ? page.at(-1) : undefined };
    },
  };
}

async function setup() {
  const db = await memoryState(); const clock = manualClock();
  const queue = new SqlQueue(db, "ltds-file-events", clock, { queue: "ltds-file-events", maxBatchSize: 25, maxRetries: 5 });
  const log = new ObjectEventLog(db, queue, clock);
  const drain = async () => (await queue.pull(100, 60_000)).map((m: any) => `${m.body.action} ${m.body.object.key}${m.body.object.eTag ? `@${m.body.object.eTag}` : ""}`);
  return { db, clock, queue, log, drain };
}

const at = (s: number) => new Date(Date.UTC(2026, 11, 4, 12, 0, s));

test("first pass is a silent baseline; later passes announce new, changed and deleted objects once", async () => {
  const { db, clock, log, drain } = await setup();
  const bucket = listing();
  for (const k of ["a", "b", "c"]) bucket.objects.set(k, { etag: `e-${k}`, size: 1, uploaded: at(0) });
  const scanner = new BucketScanner({ db, bucket: "client-data", source: bucket, events: log, holder: "pod-a", clock, pageSize: 2 });
  await scanner.init();
  while ((await db.prepare("SELECT baseline FROM k3s_bucket_scan").first<{ baseline: number }>())!.baseline) await scanner.tick();
  assert.deepEqual(await drain(), [], "cutover does not replay existing objects");

  bucket.objects.set("d", { etag: "e-d", size: 2, uploaded: at(5) });       // presigned browser upload
  bucket.objects.set("b", { etag: "e-b2", size: 2, uploaded: at(6) });      // NAS rclone overwrite
  bucket.objects.delete("c");                                               // lifecycle delete
  for (let i = 0; i < 3; i++) await scanner.tick();
  assert.deepEqual((await drain()).sort(), ["DeleteObject c@e-c", "PutObject b@e-b2", "PutObject d@e-d"]);
  for (let i = 0; i < 3; i++) await scanner.tick();
  assert.deepEqual(await drain(), [], "an unchanged bucket produces nothing");
});

test("adapter writes announce immediately and the scanner does not repeat them", async () => {
  const { db, clock, log, drain } = await setup();
  const bucket = listing();
  const scanner = new BucketScanner({ db, bucket: "client-data", source: bucket, events: log, holder: "pod-a", clock });
  await scanner.init(); await scanner.tick();
  await log.put("client-data", "x", "e-x", 3, at(10));
  bucket.objects.set("x", { etag: "e-x", size: 3, uploaded: at(10) });
  assert.deepEqual(await drain(), ["PutObject x@e-x"]);
  await scanner.tick(); await scanner.tick();
  assert.deepEqual(await drain(), []);
  await log.delete("client-data", "x"); bucket.objects.delete("x");
  await scanner.tick(); await scanner.tick();
  assert.deepEqual(await drain(), ["DeleteObject x@e-x"]);
  // Same bytes uploaded again later: a new event, not swallowed by the old key.
  await log.put("client-data", "x", "e-x", 3, at(20));
  assert.deepEqual(await drain(), ["PutObject x@e-x"]);
});

test("a scan holder that dies mid-pass hands over at its saved cursor; the stale holder writes nothing", async () => {
  const { db, clock, log, drain } = await setup();
  const bucket = listing();
  const a = new BucketScanner({ db, bucket: "b", source: bucket, events: log, holder: "pod-a", clock, pageSize: 1, pagesPerTick: 1, leaseMs: 10_000 });
  const b = new BucketScanner({ db, bucket: "b", source: bucket, events: log, holder: "pod-b", clock, pageSize: 1, pagesPerTick: 1, leaseMs: 10_000 });
  await a.init(); await a.tick(); // empty baseline pass
  for (const k of ["k1", "k2", "k3"]) bucket.objects.set(k, { etag: k, size: 1, uploaded: at(1) });
  await a.tick();                  // a announces k1, then dies
  assert.equal(await b.tick(), 0, "b cannot scan while a's lease is live");
  clock.advance(11_000);
  await b.tick(); await b.tick();
  assert.equal(await a.tick(), 0, "a is back but no longer holds the lease");
  assert.deepEqual((await drain()).sort(), ["PutObject k1@k1", "PutObject k2@k2", "PutObject k3@k3"]);
});

test("the S3 adapter records events for put and delete; event failures never fail the write", async () => {
  const { log, drain } = await setup();
  const store = new Map<string, Uint8Array>();
  const fetcher = (async (input: any, init: any) => {
    const url = new URL(String(input)); const key = decodeURIComponent(url.pathname.split("/").slice(2).join("/"));
    const headers = { etag: '"e1"', "last-modified": at(30).toUTCString(), "content-length": "2" };
    if (init.method === "PUT") { store.set(key, new Uint8Array(init.body)); return new Response(null, { headers }); }
    if (init.method === "HEAD") return new Response(null, { status: store.has(key) ? 200 : 404, headers });
    if (init.method === "DELETE") { store.delete(key); return new Response(null, { status: 204 }); }
    return new Response("?", { status: 400 });
  }) as unknown as typeof fetch;
  const b = new S3Bucket({ endpoint: "https://r2.example", bucket: "client-data", accessKeyId: "A", secretAccessKey: "S", fetch: fetcher, events: log });
  await b.put("p/one", "hi");
  await b.delete("p/one");
  assert.deepEqual(await drain(), ["PutObject p/one@e1", "DeleteObject p/one@e1"]);
  const failing = new S3Bucket({ endpoint: "https://r2.example", bucket: "client-data", accessKeyId: "A", secretAccessKey: "S", fetch: fetcher,
    events: { put: async () => { throw new Error("rqlite down"); }, delete: async () => { throw new Error("rqlite down"); } } });
  assert.ok(await failing.put("p/two", "hi"), "the write still succeeds; the scanner catches the event later");
});

test("init({ since }): objects landing after the old consumer stopped are announced, older ones stay silent", async () => {
  const { db, clock, log, drain } = await setup();
  const bucket = listing();
  bucket.objects.set("old", { etag: "e-old", size: 1, uploaded: at(0) });           // processed by the Worker consumer
  bucket.objects.set("edge", { etag: "e-edge", size: 1, uploaded: at(10) });        // same second as T_events: announced
  bucket.objects.set("gap", { etag: "e-gap", size: 1, uploaded: at(25) });          // presigned upload between consumer removal and init()
  const scanner = new BucketScanner({ db, bucket: "client-data", source: bucket, events: log, holder: "pod-a", clock, pageSize: 1 });
  await scanner.init({ since: new Date(at(10).getTime() + 400) });
  while ((await db.prepare("SELECT baseline FROM k3s_bucket_scan").first<{ baseline: number }>())!.baseline) await scanner.tick();
  assert.deepEqual((await drain()).sort(), ["PutObject edge@e-edge", "PutObject gap@e-gap"]);
  await scanner.tick(); await scanner.tick(); await scanner.tick();
  assert.deepEqual(await drain(), [], "announced once, then tracked like any other object");
  await log.put("client-data", "gap", "e-gap", 1, at(25));
  assert.deepEqual(await drain(), [], "an overlapping announcement of the same version is deduplicated");
  await scanner.init({ since: at(0) });
  assert.equal((await db.prepare("SELECT since FROM k3s_bucket_scan").first<{ since: number }>())?.since, Math.floor(at(10).getTime() / 1000), "init is one-shot");
});
