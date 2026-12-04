// Staging stand-in for the D1 and rate-limit backends of the workerd runtime.
//
// D1: speaks the same HTTP protocol workerd's built-in `cloudflare-internal:d1-api`
// module sends to its `fetcher` (POST /query and /execute, one {sql,params} or an
// array run as one transaction). Stream A's rqlite adapter replaces this service at
// the same protocol; nothing in the Workers changes.
// Rate limit: POST /ratelimit {namespace,key,limit,period} -> {success}. Counters live
// in SQLite here, never in a workerd process, so every replica shares one budget.
//
// shortcut: single process with a local SQLite file, so NOT highly available; it is a
// staging stand-in only. Upgrade: stream A (rqlite) for D1, stream C for rate limits.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DATA_DIR = process.env.STANDIN_DATA_DIR ?? "/data";
const PORT = Number(process.env.STANDIN_PORT ?? 8787);
const MAX_BODY = 32 * 1024 * 1024;
// database name -> migrations directory (applied in filename order, like wrangler)
const DATABASES = { ops: "/migrations/ops", delivery: "/migrations/delivery" };

function open(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;");
  return db;
}

export function migrate(db, dir) {
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  if (!fs.existsSync(dir)) return 0;
  const done = new Set(db.prepare("SELECT name FROM d1_migrations").all().map((r) => r.name));
  let applied = 0;
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(name)) continue;
    const sql = fs.readFileSync(path.join(dir, name), "utf8");
    db.exec("BEGIN");
    try {
      db.exec(sql);
      db.prepare("INSERT INTO d1_migrations(name) VALUES (?)").run(name);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(`migration ${name} failed: ${error.message}`);
    }
    applied++;
  }
  return applied;
}

// Whole numbers bind as INTEGER (node:sqlite would bind every JS number as REAL, changing json_object() output).
const toParam = (p) => (Array.isArray(p) ? Uint8Array.from(p) : typeof p === "boolean" ? BigInt(p) : Number.isSafeInteger(p) ? BigInt(p) : p);
const toValue = (v) => (v instanceof Uint8Array ? Array.from(v) : typeof v === "bigint" ? Number(v) : v);

function runOne(db, format, query) {
  const counters = db.prepare("SELECT total_changes() AS c, last_insert_rowid() AS r");
  const before = counters.get();
  const started = performance.now();
  const stmt = db.prepare(query.sql);
  // prepare() keeps only the first statement; D1 rejects a second one, so do not silently drop it.
  const rest = query.sql.slice(query.sql.indexOf(stmt.sourceSQL) + stmt.sourceSQL.length)
    .replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
  if (rest && rest !== ";") throw new Error("A prepared SQL statement must contain only one statement.");
  const columns = stmt.columns().map((c) => c.name);
  let rows = [];
  const params = (query.params ?? []).map(toParam);
  if (columns.length) {
    stmt.setReturnArrays(true);
    rows = stmt.all(...params).map((row) => row.map(toValue));
  } else stmt.run(...params);
  const after = counters.get();
  const results = format === "ROWS_AND_COLUMNS" ? { columns, rows }
    : format === "NONE" ? [] : rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i]])));
  const changes = after.c - before.c;
  return { success: true, results, meta: { served_by: "ltds-d1-standin", duration: performance.now() - started,
    changes, last_row_id: after.r, changed_db: changes !== 0 || after.r !== before.r, rows_read: 0, rows_written: changes } };
}

export function execute(db, body, format) {
  const list = (Array.isArray(body) ? body : [body]).filter((q) => q.sql.replace(/^\s+--.*/gm, "").trim().length > 0);
  if (!list.length) throw new Error("No SQL statements detected.");
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = list.map((q) => runOne(db, format, q));
    db.exec("COMMIT");
    return Array.isArray(body) ? out : out[0];
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function rateLimit(db, { namespace, key, limit, period }, now = Date.now()) {
  if (typeof namespace !== "string" || typeof key !== "string" || !Number.isInteger(limit) || ![10, 60].includes(period))
    throw new Error("invalid rate limit request");
  const window = Math.floor(now / (period * 1000));
  db.prepare("DELETE FROM rate_limit WHERE period = ? AND window < ?").run(period, window - 2);
  const row = db.prepare(`INSERT INTO rate_limit(namespace,key,period,window,count) VALUES (?,?,?,?,1)
    ON CONFLICT(namespace,key,period,window) DO UPDATE SET count=count+1 RETURNING count`).get(namespace, key, period, window);
  return { success: row.count <= limit };
}

// D1 ends SQLite errors with the primary result code ("...: SQLITE_CONSTRAINT"); Worker code matches on it.
const SQLITE_CODES = { 1: "ERROR", 5: "BUSY", 6: "LOCKED", 8: "READONLY", 13: "FULL", 18: "TOOBIG", 19: "CONSTRAINT", 20: "MISMATCH", 25: "RANGE" };
export function d1ErrorMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  const name = Number.isInteger(error?.errcode) ? SQLITE_CODES[error.errcode & 0xff] : undefined;
  return name ? `${message}: SQLITE_${name}` : message;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createServer({ dataDir = DATA_DIR, databases = DATABASES } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbs = {};
  for (const [name, dir] of Object.entries(databases)) {
    dbs[name] = open(path.join(dataDir, `${name}.sqlite`));
    if (process.env.STANDIN_APPLY_MIGRATIONS !== "false") console.log(`d1 ${name}: applied ${migrate(dbs[name], dir)} migrations`);
  }
  const limits = open(path.join(dataDir, "ratelimit.sqlite"));
  limits.exec(`CREATE TABLE IF NOT EXISTS rate_limit(namespace TEXT, key TEXT, period INTEGER, window INTEGER, count INTEGER,
    PRIMARY KEY(namespace,key,period,window))`);
  limits.exec("CREATE INDEX IF NOT EXISTS rate_limit_window ON rate_limit(period, window)");

  return http.createServer(async (req, res) => {
    const send = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url, "http://standin");
    try {
      if (req.method === "GET" && url.pathname === "/healthz") return send(200, { ok: true });
      if (req.method !== "POST") return send(405, { error: "method not allowed" });
      const body = JSON.parse(await readBody(req));
      if (url.pathname === "/ratelimit") return send(200, rateLimit(limits, body));
      if (url.pathname !== "/query" && url.pathname !== "/execute") return send(404, { error: "not found" });
      const db = dbs[req.headers["x-ltds-d1-database"]];
      if (!db) return send(404, { success: false, error: "unknown database" });
      const format = ["ROWS_AND_COLUMNS", "NONE"].includes(url.searchParams.get("resultsFormat")) ? url.searchParams.get("resultsFormat") : "ARRAY_OF_OBJECTS";
      // No read replicas here: every read is primary, so one constant commit token is honest.
      return send(200, execute(db, body, format), { "x-cf-d1-session-commit-token": "standin-primary" });
    } catch (error) {
      return send(500, { success: false, error: d1ErrorMessage(error) });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  createServer().listen(PORT, () => console.log(`ltds-d1-standin listening on ${PORT}`));
}
