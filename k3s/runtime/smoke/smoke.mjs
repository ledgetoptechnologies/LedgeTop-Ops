#!/usr/bin/env node
// Local smoke test of the workerd images: staff login, client portal, Sync, the 13 cross-Worker
// RPC bindings and the shared rate limit, across two replicas. Uses a synthetic Access issuer
// whose key exists only in this process; every other outbound request is blocked and reported.
//
//   node k3s/runtime/smoke/smoke.mjs <image-tag> [--d1 standin|rqlite] [--keep]
// --d1 rqlite runs D1 on two local 3-node rqlite clusters (stream A's adapter) instead of the stand-in,
// and adds a check that sign-in and Sync survive the loss of each cluster's leader.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TAG = process.argv[2];
const D1 = process.argv.includes("--d1") ? process.argv[process.argv.indexOf("--d1") + 1] : "standin";
// --rqlite-image <ref> runs the members on stream A's rq_pin image (v4: reads pinned too) with pinClock on (the staging pair).
const RQ_IMAGE = process.argv.includes("--rqlite-image") ? process.argv[process.argv.indexOf("--rqlite-image") + 1] : "";
if (!TAG || !["standin", "rqlite"].includes(D1) || (RQ_IMAGE && D1 !== "rqlite")) { console.error("usage: smoke.mjs <image-tag> [--d1 standin|rqlite [--rqlite-image <ref>]] [--keep]"); process.exit(2); }
const KEEP = process.argv.includes("--keep");
// Host ports of each cluster's members (compose.yaml), in service order rq1..rq3.
const RQ = { ops: [48001, 48002, 48003], delivery: [48011, 48012, 48013] };
const ISSUER_HOST = "ltds-smoke.cloudflareaccess.com";
const ISSUER = `https://${ISSUER_HOST}`;
const HOST = { ops: "ops.smoke.test", delivery: "delivery.smoke.test", portal: "portal.smoke.test", sync: "ops-sync.smoke.test" };
const AUD = { ops: "smoke-ops-aud", portal: "smoke-portal-aud", sync: "smoke-sync-aud" };
const REPLICAS = [{ name: "a", base: 18000 }, { name: "b", base: 28000 }];
const PROD = { name: "prod-config", base: 38000 }; // image default command
const STAGING = { name: "staging-config", base: 39000 }; // workerd-staging.capnp, as the ltops-staging overlay runs it
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ltds-smoke-"));
const envFile = path.join(work, "smoke.env");
const composeEnv = { ...process.env, TAG, SMOKE_ENV_FILE: envFile, ...(RQ_IMAGE ? { RQLITE_IMAGE: RQ_IMAGE } : {}) };
const compose = (...args) => execFileSync("docker", ["compose", "-f", path.join(HERE, "compose.yaml"), ...(D1 === "rqlite" ? ["--profile", "rqlite"] : []), ...args], { env: composeEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

// --- synthetic Access issuer ----------------------------------------------------------------
const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = crypto.randomUUID();
const jwks = JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }] });
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
function jwt(claims, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "RS256", kid, typ: "JWT" })}.${b64({ iss: ISSUER, iat: now - 5, exp: now + 600, ...claims })}`;
  return `${body}.${crypto.createSign("RSA-SHA256").update(body).sign(key).toString("base64url")}`;
}
const staffToken = (email, sub, aud = AUD.ops) => jwt({ type: "app", aud: [aud], email, sub });

// --- environment: production vars from the image, then smoke overrides ------------------------
function imageEnv() {
  const id = execFileSync("docker", ["create", `ltds-ops-workers:${TAG}`], { encoding: "utf8" }).trim();
  try { execFileSync("docker", ["cp", `${id}:/srv/ltds/env`, work]); } finally { execFileSync("docker", ["rm", id]); }
  const read = (f) => Object.fromEntries(fs.readFileSync(path.join(work, "env", f), "utf8").split("\n").filter(Boolean)
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { OPS: read("ledgetop-ops.vars.env"), CLIENTS: read("ledgetop-clients.vars.env"), SYNC: read("ledgetop-ops-sync.vars.env") };
}
const secret = () => crypto.randomBytes(32).toString("hex");
const overrides = {
  OPS: { ENVIRONMENT: "staging", TEAM_DOMAIN: ISSUER, OPERATIONS_AUD: AUD.ops, EXPECTED_HOST: HOST.ops,
    OPERATIONS_ORIGINS: `https://${HOST.ops}`, PUBLIC_BASE_URL: `https://${HOST.ops}`, DELIVERY_BASE_URL: `https://${HOST.portal}`,
    CLIENT_PORTAL_ORIGINS: `https://${HOST.portal}`, PUBLIC_SHARE_ORIGIN: `https://${HOST.delivery}`, OPERATIONS_SESSION_SECRET: secret() },
  CLIENTS: { ENVIRONMENT: "staging", PUBLIC_BASE_URL: `https://${HOST.delivery}`, PUBLIC_SHARE_ORIGIN: `https://${HOST.delivery}`,
    EXPECTED_HOST: HOST.delivery, CLIENT_PORTAL_ORIGIN: `https://${HOST.portal}`, CLIENT_PORTAL_ORIGINS: `https://${HOST.portal}`,
    CLIENT_PORTAL_RETIRED_ORIGINS: "", LEGACY_CLIENT_ORIGINS: "", TEAM_DOMAIN: ISSUER, CLIENT_ACCESS_TEAM_DOMAIN: ISSUER,
    CLIENT_ACCESS_AUD: AUD.portal, CLIENT_ACCESS_AUDS: AUD.portal, POLICY_AUD: "smoke-policy-aud",
    CLIENT_PORTAL_NATIVE_RECIPIENT_ENROLLMENT_EXPECTED_HOST: HOST.portal, CLIENT_PORTAL_OPERATIONS_NATIVE_AUTHORITY_EXPECTED_HOST: HOST.portal,
    AUDIT_IP_SECRET: secret(), DELIVERY_SESSION_SECRET: secret() },
  SYNC: { EXPECTED_HOST: HOST.sync, TEAM_DOMAIN: ISSUER, CF_ACCESS_AUD: AUD.sync },
};
function writeEnv() {
  const base = imageEnv();
  const lines = [`SMOKE_ISSUER_HOST='${ISSUER_HOST}'`, `SMOKE_JWKS='${jwks}'`, `LTDS_D1_BACKEND='${D1}'`, `LTDS_RQLITE_PIN_CLOCK='${RQ_IMAGE ? "true" : "false"}'`];
  for (const prefix of ["OPS", "CLIENTS", "SYNC"])
    for (const [k, v] of Object.entries({ ...base[prefix], ...overrides[prefix] })) {
      if (v.includes("'")) throw new Error(`${prefix}__${k} contains a single quote`);
      lines.push(`${prefix}__${k}='${v}'`);
    }
  fs.writeFileSync(envFile, lines.join("\n") + "\n", { mode: 0o600 });
}

// --- helpers -----------------------------------------------------------------------------------
const results = [];
async function check(name, fn) {
  try { const detail = await fn(); results.push({ name, ok: true, detail }); console.log(`PASS ${name}${detail ? ` — ${detail}` : ""}`); }
  catch (error) { results.push({ name, ok: false, detail: error.message }); console.log(`FAIL ${name} — ${error.message}`); }
}
const expect = (cond, msg) => { if (!cond) throw new Error(msg); };
// node:http, not fetch: fetch replaces the Host header with the URL's, and Host is what routes here.
// A new connection per request: Node's globalAgent keeps sockets alive for 5 s and workerd closes idle ones at 5 s,
// so a reuse just under 5 s could land on a closing socket ("socket hang up", a harness race, not a Worker fault).
const noReuse = new http.Agent({ keepAlive: false });
function call(replica, port, host, pathname, init = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ agent: noReuse, host: "127.0.0.1", port: replica.base + port, path: pathname, method: init.method ?? "GET",
      headers: { Host: host, ...init.headers }, timeout: init.timeout ?? 15000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json; try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, text, json, type: res.headers["content-type"] ?? "" });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(init.body);
  });
}
const { createRqliteD1 } = await import("../vendor/d1-rqlite.ts");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function d1(database, sql, params = []) {
  if (D1 === "rqlite") {
    let last;
    for (const port of RQ[database]) { // first member that answers; rqlite forwards to the leader
      if (!(await rqStatus(port))) continue; // a dead member: send nothing there (a lost write is "outcome unknown")
      try { return (await createRqliteD1({ url: `http://127.0.0.1:${port}`, timeoutMs: 5000, pinClock: Boolean(RQ_IMAGE) }).prepare(sql).bind(...params).all()).results; }
      catch (error) { last = error; if (!/Network connection lost|rqlite unavailable/.test(error.message)) throw error; }
    }
    throw last;
  }
  const res = await fetch("http://127.0.0.1:18787/query", { method: "POST", headers: { "x-ltds-d1-database": database }, body: JSON.stringify({ sql, params }) });
  const body = await res.json();
  if (!body.success) throw new Error(`seed failed: ${body.error}`);
  return body.results;
}
async function waitReady() {
  for (let i = 0; i < 90; i++) {
    const probes = [...REPLICAS, PROD, STAGING].flatMap((r) => [[r, 80, HOST.ops], [r, 81, HOST.delivery]]);
    const ready = await Promise.all(probes.map(([r, port, host]) => call(r, port, host, "/health").then((x) => x.status === 200, () => false)));
    if (ready.every(Boolean)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("workers did not become ready:\n" + compose("logs", "--tail", "40"));
}

// --- rqlite: schema and leaders -----------------------------------------------------------------
async function rqStatus(port) {
  try { return await (await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(2000) })).json(); } catch { return null; }
}
async function rqLeader(database) {
  for (let i = 0; i < 60; i++) {
    for (const [n, port] of RQ[database].entries())
      if ((await rqStatus(port))?.store?.raft?.state === "Leader") return { service: `${database}-rq${n + 1}`, port };
    await sleep(1000);
  }
  throw new Error(`${database}: no rqlite leader`);
}
// The stand-in image applies both migration chains to plain SQLite; that file is loaded into rqlite whole, so
// the historic per-connection PRAGMAs in migrations 0005/0171 never have to replicate (stream A's README).
function migratedSqlite(database) {
  const script = `const { DatabaseSync } = await import("node:sqlite"); const { migrate } = await import("file://" + process.cwd() + "/server.mjs");
    const db = new DatabaseSync("/tmp/m.sqlite"); migrate(db, "/migrations/${database}"); db.exec("VACUUM INTO '/tmp/out.sqlite'");
    process.stdout.write((await import("node:fs")).readFileSync("/tmp/out.sqlite").toString("base64"));`;
  const b64 = execFileSync("docker", ["run", "--rm", "--entrypoint", "node", `ltds-ops-standin:${TAG}`, "--input-type=module", "-e", script],
    { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  return Buffer.from(b64, "base64");
}
async function loadSchemas() {
  for (const database of ["ops", "delivery"]) {
    const file = migratedSqlite(database), { port } = await rqLeader(database);
    const res = await fetch(`http://127.0.0.1:${port}/db/load`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
    if (!res.ok) throw new Error(`${database}: /db/load HTTP ${res.status} ${await res.text()}`);
    const [{ n }] = await d1(database, "SELECT count(*) AS n FROM d1_migrations");
    console.log(`rqlite ${database}: loaded ${n} migrations (${(file.length / 1048576).toFixed(1)} MiB)`);
  }
}

// --- run ---------------------------------------------------------------------------------------
writeEnv();
compose("up", "-d", "--force-recreate");
try {
  if (D1 === "rqlite") await loadSchemas();
  await waitReady();
  const [A, B] = REPLICAS;
  await check("production config boots from the image's default command (K8s path)", async () => {
    const ops = await call(PROD, 80, HOST.ops, "/health"), clients = await call(PROD, 81, HOST.delivery, "/health");
    expect(ops.status === 200 && clients.status === 200, `ops ${ops.status}, clients ${clients.status}`); return "ops + clients /health 200";
  });

  // Staff login: a seeded active staff member signs in through Access on either replica.
  const staffEmail = "smoke.staff@example.test", staffSub = crypto.randomUUID();
  const staffId = `smoke-${crypto.randomUUID()}`;
  await d1("ops", "INSERT INTO staff_users(id,email,display_name,status) VALUES (?,?,?,'active')", [staffId, staffEmail, "Smoke Staff"]);
  await check("staff login: no Access token is refused", async () => {
    const r = await call(A, 80, HOST.ops, "/api/session"); expect(r.status === 401, `status ${r.status} ${r.text.slice(0, 120)}`); return "401";
  });
  await check("staff login: token for another audience is refused", async () => {
    const r = await call(A, 80, HOST.ops, "/api/session", { headers: { "Cf-Access-Jwt-Assertion": staffToken(staffEmail, staffSub, "other-aud") } });
    expect(r.status === 401, `status ${r.status}`); return "401";
  });
  await check("staff login: token signed by an unknown key is refused", async () => {
    const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const r = await call(A, 80, HOST.ops, "/api/session", { headers: { "Cf-Access-Jwt-Assertion": jwt({ type: "app", aud: [AUD.ops], email: staffEmail, sub: staffSub }, other) } });
    expect(r.status === 401, `status ${r.status}`); return "401";
  });
  await check("staff login: unknown person is refused", async () => {
    const r = await call(A, 80, HOST.ops, "/api/session", { headers: { "Cf-Access-Jwt-Assertion": staffToken("nobody@example.test", crypto.randomUUID()) } });
    expect(r.status === 403, `status ${r.status} ${r.text.slice(0, 160)}`); return "403";
  });
  for (const replica of [A, B]) await check(`staff login: active staff signs in on replica ${replica.name}`, async () => {
    const r = await call(replica, 80, HOST.ops, "/api/session", { headers: { "Cf-Access-Jwt-Assertion": staffToken(staffEmail, staffSub) } });
    expect(r.status === 200, `status ${r.status} ${r.text.slice(0, 200)}`);
    expect(JSON.stringify(r.json).includes(staffEmail), "session does not name the staff member");
    return "200";
  });
  await check("staff login: first sign-in bound the Access subject in the database (not in memory)", async () => {
    const [row] = await d1("ops", "SELECT access_subject FROM staff_users WHERE id=?", [staffId]);
    expect(row?.access_subject === staffSub, "subject not bound"); return "bound";
  });
  await check("staff login: a different subject for the bound account is refused on the other replica", async () => {
    const r = await call(B, 80, HOST.ops, "/api/session", { headers: { "Cf-Access-Jwt-Assertion": staffToken(staffEmail, crypto.randomUUID()) } });
    expect(r.status === 403, `status ${r.status}`); return "403";
  });
  await check("staging config (workerd-staging.capnp): synthetic-issuer sign-in, no probe socket", async () => {
    const r = await call(STAGING, 80, HOST.ops, "/api/session", { headers: { "Cf-Access-Jwt-Assertion": staffToken(staffEmail, staffSub) } });
    expect(r.status === 200, `sign-in ${r.status} ${r.text.slice(0, 160)}`);
    const probe = await call(STAGING, 89, "probe", "/").then((x) => `HTTP ${x.status}`, (e) => e.code ?? e.message);
    expect(!probe.startsWith("HTTP"), `probe port answered: ${probe}`);
    return "200; :8089 closed";
  });
  await check("ops: SPA shell and run_worker_first routing", async () => {
    const shell = await call(A, 80, HOST.ops, "/some/client/route", { headers: { Accept: "text/html", "Sec-Fetch-Mode": "navigate" } });
    expect(shell.status === 200 && shell.text.includes("<div id=\"root\""), `shell ${shell.status}`);
    const api = await call(A, 80, HOST.ops, "/api/does-not-exist");
    expect(api.type.includes("json"), `api went to assets: ${api.type}`);
    return "ok";
  });

  // Client portal: shell, Access-verified API, public share path with the shared rate limit.
  await check("portal: app shell served", async () => {
    const nav = { Accept: "text/html", "Sec-Fetch-Mode": "navigate" };
    const root = await call(A, 81, HOST.portal, "/", { headers: nav });
    expect(root.status === 302, `/ status ${root.status}`);
    const r = await call(A, 81, HOST.portal, "/portal", { headers: nav });
    expect(r.status === 200 && r.type.startsWith("text/html"), `/portal status ${r.status} ${r.type}`); return "/ 302, /portal 200";
  });
  await check("portal: API without Access token is refused", async () => {
    const r = await call(A, 81, HOST.portal, "/api/client/session"); expect(r.status === 401 || r.status === 403, `status ${r.status} ${r.text.slice(0, 160)}`); return String(r.status);
  });
  await check("portal: verified client with no workspace grant is refused, not errored", async () => {
    const r = await call(B, 81, HOST.portal, "/api/client/session", { headers: { "Cf-Access-Jwt-Assertion": jwt({ type: "app", aud: [AUD.portal], email: "client@example.test", sub: crypto.randomUUID() }) } });
    expect(r.status === 401 || r.status === 403 || r.status === 404, `status ${r.status} ${r.text.slice(0, 200)}`); return String(r.status);
  });
  await check("portal: public share rate limit is shared across replicas (20/min)", async () => {
    const statuses = [];
    for (let i = 0; i < 22; i++) {
      const r = await call(i % 2 ? B : A, 81, HOST.delivery, "/api/public/shares/not-a-share/session", { method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" }, body: "{}" });
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 404), `first 20: ${statuses.slice(0, 20).join(",")}`);
    expect(statuses.slice(20).every((s) => s === 429), `after 20: ${statuses.slice(20).join(",")}`);
    const other = await call(A, 81, HOST.delivery, "/api/public/shares/not-a-share/session", { method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" }, body: "{}" });
    expect(other.status === 404, `other client ${other.status}`);
    return "20 x 404 then 429; other client unaffected";
  });
  // cloudflared must drop idle origin connections first: check-origin-keepalive.py holds its keepAliveTimeout to 4 s,
  // which is safe only while workerd keeps an idle connection open for at least 5 s (a workerd upgrade could change it).
  await check("workerd keeps an idle connection open for at least 5 s (cloudflared's 4 s keepAliveTimeout closes first)", () =>
    new Promise((resolve, reject) => {
      const s = net.connect(A.base + 81, "127.0.0.1"); let t0, buf = "";
      const done = (fn) => { clearTimeout(timer); s.destroy(); fn(); };
      const timer = setTimeout(() => done(() => resolve("still open after 6 s")), 15000);
      s.on("connect", () => s.write(`GET /health HTTP/1.1\r\nHost: ${HOST.delivery}\r\nConnection: keep-alive\r\n\r\n`));
      s.on("data", (d) => { buf += d; if (!t0 && buf.includes("\r\n\r\n")) { t0 = Date.now(); clearTimeout(timer); setTimeout(() => done(() => resolve("still open after 6 s")), 6000); } });
      s.on("end", () => { const idle = (Date.now() - t0) / 1000; done(() => idle >= 4.9 ? resolve(`closed after ${idle.toFixed(2)} s`) : reject(new Error(`workerd closed an idle connection after ${idle.toFixed(2)} s; cloudflared's 4 s keepAliveTimeout is no longer below it`))); });
      s.on("error", (e) => done(() => reject(e)));
    }));

  // Sync: Access service identity, then a D1 read.
  await check("sync: health without Access token is refused", async () => {
    const r = await call(A, 82, HOST.sync, "/health"); expect(r.status === 401, `status ${r.status}`); return "401";
  });
  for (const replica of [A, B]) await check(`sync: Access-verified health reads D1 on replica ${replica.name}`, async () => {
    const r = await call(replica, 82, HOST.sync, "/health", { headers: { "Cf-Access-Jwt-Assertion": jwt({ type: "app", aud: [AUD.sync], sub: "smoke-service", common_name: "smoke" }) } });
    expect(r.status === 200 && r.json?.status === "ok", `status ${r.status} ${r.text.slice(0, 200)}`); return "200";
  });
  await check("sync: wrong host is refused", async () => {
    const r = await call(A, 82, "ops-sync.ledgetopdroneservices.com", "/health"); expect(r.status === 421, `status ${r.status}`); return "421";
  });

  // RPC: all configured cross-Worker entrypoints, through the same designators the Workers use.
  for (const replica of [A, B]) await check(`rpc: all Worker-to-Worker entrypoints reachable on replica ${replica.name}`, async () => {
    const r = await call(replica, 89, "probe", "/");
    const broken = (r.json?.results ?? []).filter((x) => x.outcome !== "reached");
    expect(r.json?.results?.length === 14, `expected 14 bindings, got ${r.json?.results?.length}: ${r.text.slice(0, 200)}`);
    expect(!broken.length, broken.map((b) => `${b.binding}: ${b.detail}`).join("; "));
    return "14/14 reached";
  });

  // Harness evidence only: this shows the cluster and both Worker replicas recover. It does NOT show that app code
  // retries ambiguous writes safely (no app path is exercised with "write outcome unknown").
  if (D1 === "rqlite") await check("rqlite: after losing each database's leader, an idempotent harness write, sign-in and Sync recover", async () => {
    const lost = [await rqLeader("ops"), await rqLeader("delivery")];
    compose("kill", ...lost.map((l) => l.service)); // SIGKILL: no graceful leadership handover
    const started = Date.now();
    const email = "smoke.failover@example.test", sub = crypto.randomUUID(), id = `smoke-${crypto.randomUUID()}`;
    // The seed write is retried until the survivors elect a leader. A send that ends "write outcome unknown" may have
    // committed, so the statement is idempotent by construction: a resend can only hit ON CONFLICT(id) DO NOTHING,
    // never insert a second row or change the first. The row is asserted below, exactly once, with these values.
    let sends = 0;
    for (;;) {
      try { sends++; await d1("ops", "INSERT INTO staff_users(id,email,display_name,status) VALUES (?,?,?,'active') ON CONFLICT(id) DO NOTHING", [id, email, "Failover"]); break; }
      catch (error) { if (Date.now() - started > 30000) throw error; await sleep(500); }
    }
    const rows = await d1("ops", "SELECT id, display_name, status FROM staff_users WHERE email=?", [email]);
    expect(rows.length === 1 && rows[0].id === id && rows[0].display_name === "Failover" && rows[0].status === "active",
      `expected exactly one seeded row after ${sends} send(s), got ${JSON.stringify(rows)}`);
    const recovered = ((Date.now() - started) / 1000).toFixed(1);
    // Requests in flight on a connection to the killed member stall until the adapter's 30 s timeout and fail as
    // "Network connection lost" (retryable). Recovery is measured per replica, not assumed to be instant.
    const recovery = [];
    for (const replica of [A, B]) {
      const t = Date.now(); let failures = 0, r;
      for (;;) {
        r = await call(replica, 80, HOST.ops, "/api/session", { timeout: 45000, headers: { "Cf-Access-Jwt-Assertion": staffToken(email, sub) } }).catch((e) => ({ status: e.message, text: "" }));
        if (r.status === 200 || Date.now() - t > 120000) break;
        failures++;
      }
      expect(r.status === 200, `sign-in on ${replica.name} still failing after 120 s: ${r.status} ${r.text.slice(0, 200)}`);
      recovery.push(`${replica.name} ${((Date.now() - t) / 1000).toFixed(1)}s/${failures} failed`);
    }
    const [row] = await d1("ops", "SELECT access_subject FROM staff_users WHERE id=?", [id]);
    expect(row?.access_subject === sub, "subject not bound after failover");
    for (const replica of [A, B]) {
      const r = await call(replica, 82, HOST.sync, "/health", { headers: { "Cf-Access-Jwt-Assertion": jwt({ type: "app", aud: [AUD.sync], sub: "smoke-service", common_name: "smoke" }) } });
      expect(r.status === 200, `sync on ${replica.name}: ${r.status} ${r.text.slice(0, 200)}`);
    }
    return `killed ${lost.map((l) => l.service).join(" + ")}; idempotent harness write accepted after ${recovered}s (${sends} send(s), 1 row); Worker sign-in recovered: ${recovery.join(", ")}; subject write + Sync OK`;
  });

  await check("renderer: THUMBNAIL_RENDERER is stream C's adapter, reaching the renderer Service", async () => {
    const r = await call(A, 89, "probe", "/renderer");
    expect(r.json?.ok === false && r.json?.errorCode === "invalid_input", `got ${r.status} ${r.text.slice(0, 200)}`);
    return "exit 20 mapped to invalid_input";
  });

  const blocked = compose("logs", "workers-a", "workers-b", "workers-staging").split("\n").filter((l) => l.includes("smoke-egress: blocked"));
  const hosts = [...new Set(blocked.map((l) => l.split("blocked ")[1]))];
  await check("no outbound request was attempted (all egress blocked in the smoke config)", async () => {
    expect(!hosts.length, `blocked: ${hosts.join(", ")}`); return "none";
  });
  const mem = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}"], { encoding: "utf8" })
    .split("\n").filter((l) => l.startsWith("ltds-smoke")).join("; ");
  console.log(`memory: ${mem}`);
} finally {
  if (!KEEP) compose("down", "-v");
  fs.rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
