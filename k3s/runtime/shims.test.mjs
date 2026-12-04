// node --test k3s/runtime/shims.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { workerFirst } from "./shims/assets-router.js";
import makeRateLimit from "./shims/ratelimit.js";
import makePlatformStub from "./shims/platform-stub.js";

test("run_worker_first globs match like Cloudflare's", () => {
  const rule = ["/api/*", "/", "/portal*", "/clients/*", "!/api/public/*"];
  assert.equal(workerFirst(rule, "/api/session"), true);
  assert.equal(workerFirst(rule, "/"), true);
  assert.equal(workerFirst(rule, "/portal/x"), true);
  assert.equal(workerFirst(rule, "/assets/app.js"), false);
  assert.equal(workerFirst(rule, "/api/public/x"), false);
  assert.equal(workerFirst(["/a.b"], "/aXb"), false); // dots are literal
  assert.equal(workerFirst(true, "/anything"), true);
  assert.equal(workerFirst(undefined, "/api/x"), false);
});

test("rate limit fails closed with {success:false} when the shared limiter errors (stream C's contract)", async () => {
  const down = makeRateLimit({ namespace: "n", limit: 1, period: 60, fetcher: { fetch: async () => { throw new Error("down"); } } });
  assert.deepEqual(await down.limit({ key: "k" }), { success: false });
  const failing = makeRateLimit({ namespace: "n", limit: 1, period: 60, fetcher: { fetch: async () => new Response("x", { status: 503 }) } });
  assert.deepEqual(await failing.limit({ key: "k" }), { success: false });
  const sent = [];
  const up = makeRateLimit({ namespace: "n", limit: 3, period: 60, fetcher: { fetch: async (_u, init) => { sent.push(JSON.parse(init.body)); return Response.json({ success: true }); } } });
  assert.deepEqual(await up.limit({ key: "k" }), { success: true });
  assert.deepEqual(sent, [{ namespace: "n", key: "k", limit: 3, period: 60 }]);
});

test("platform stub throws a clear error on use but stays awaitable-safe", async () => {
  const r2 = makePlatformStub({ binding: "DATA_BUCKET", kind: "r2" });
  assert.equal(r2.then, undefined);
  await assert.rejects(r2.get("k"), /r2 binding DATA_BUCKET is not available on the K3s runtime yet \(stream C\); called get\(\)/);
  const stream = makePlatformStub({ binding: "STREAM", kind: "stream" });
  assert.throws(() => stream.video("id"), /stream binding STREAM is not available/);
});

test("null env bindings are removed for handlers and entrypoint classes", async () => {
  const { wrapExport, cleanEnv } = await import("./shims/null-env.js");
  const env = { SET: "x", EMPTY: "", UNSET: null };
  assert.deepEqual(cleanEnv(env), { SET: "x", EMPTY: "" });
  assert.equal(cleanEnv(env), cleanEnv(env)); // cached per env object
  const app = { fetch(_r, e) { return e.UNSET === undefined && !("UNSET" in e) && this === app; } };
  assert.equal(wrapExport(app).fetch({}, env, {}), true);
  class Base { constructor(ctx, e) { this.env = e; } ping() { return this.env.UNSET; } }
  const Wrapped = wrapExport(Base);
  assert.equal(Wrapped.name, "Base");
  const inst = new Wrapped({}, env);
  assert.equal(inst instanceof Base, true);
  assert.equal(inst.ping(), undefined);
  const helper = () => 1;
  assert.equal(wrapExport(helper), helper);
});

test("service bindings are the union of wrangler config and the production profile", async () => {
  const { mergeServices } = await import("./gen-config.mjs");
  const w = { name: "ledgetop-clients" };
  const source = [{ binding: "A", service: "ledgetop-ops", entrypoint: "A" }];
  const profile = [{ binding: "A", service: "ledgetop-ops", entrypoint: "A" }, { binding: "B", service: "ledgetop-ops", entrypoint: "B" }];
  assert.deepEqual(mergeServices(w, source, profile).map((s) => s.binding), ["A", "B"]);
  assert.throws(() => mergeServices(w, source, [{ binding: "A", service: "ledgetop-ops", entrypoint: "Other" }]), /differs/);
});
