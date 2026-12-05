// Vendored from stream A: branch claude/k3s-rqlite-proof-e3ac27 @ 5bcac2417, k3s/d1-rqlite/src/d1-rqlite.ts.
// Do not edit here. Replace with the k3s/d1-rqlite copy once stream A merges.
// D1Database over rqlite's HTTP API (/db/request). Runs in workerd and Node (fetch only).
// Contract and limits: k3s/d1-rqlite/README.md. Erasable TypeScript only, so Node can run it directly.

export interface RqliteD1Options {
  /** Base URL of the rqlite HTTP API, e.g. http://rqlite.ops.svc:4001 (a Service in front of all nodes). */
  url: string;
  /** Sent as the Authorization header when rqlite has auth enabled, e.g. "Basic …". */
  authorization?: string;
  /** Read consistency for read-only requests. Never "none"/"weak": ACL, leases and revocation need fresh reads. */
  readConsistency?: "linearizable" | "strong";
  /** Pinned-clock extension mode (see README): prefix every request with rq_pin and turn off rqlite rewriting. */
  pinClock?: boolean;
  /** Per-request timeout in ms (default 30000). */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

type Value = null | number | string | number[];
type Row = Record<string, unknown>;
interface RqResult {
  columns?: string[]; types?: string[]; values?: unknown[][];
  last_insert_id?: number; rows_affected?: number;
  error?: string; error_v2?: { message: string; sqlite?: { code: number; extended_code: number } };
}
interface D1Meta {
  served_by: string; duration: number; changes: number; last_row_id: number;
  changed_db: boolean; size_after: number; rows_read: number; rows_written: number;
}
interface D1Result<T = Row> { success: true; meta: D1Meta; results: T[] }

const PRIMARY: Record<number, string> = {
  1: "SQLITE_ERROR", 2: "SQLITE_INTERNAL", 3: "SQLITE_PERM", 4: "SQLITE_ABORT", 5: "SQLITE_BUSY", 6: "SQLITE_LOCKED",
  7: "SQLITE_NOMEM", 8: "SQLITE_READONLY", 9: "SQLITE_INTERRUPT", 10: "SQLITE_IOERR", 11: "SQLITE_CORRUPT",
  12: "SQLITE_NOTFOUND", 13: "SQLITE_FULL", 14: "SQLITE_CANTOPEN", 15: "SQLITE_PROTOCOL", 17: "SQLITE_SCHEMA",
  18: "SQLITE_TOOBIG", 19: "SQLITE_CONSTRAINT", 20: "SQLITE_MISMATCH", 21: "SQLITE_MISUSE", 23: "SQLITE_AUTH",
  25: "SQLITE_RANGE", 26: "SQLITE_NOTADB",
};
const EXTENDED: Record<number, string> = {
  275: "SQLITE_CONSTRAINT_CHECK", 531: "SQLITE_CONSTRAINT_COMMITHOOK", 787: "SQLITE_CONSTRAINT_FOREIGNKEY",
  1043: "SQLITE_CONSTRAINT_FUNCTION", 1299: "SQLITE_CONSTRAINT_NOTNULL", 1555: "SQLITE_CONSTRAINT_PRIMARYKEY",
  1811: "SQLITE_CONSTRAINT_TRIGGER", 2067: "SQLITE_CONSTRAINT_UNIQUE", 2323: "SQLITE_CONSTRAINT_VTAB",
  2579: "SQLITE_CONSTRAINT_ROWID", 2835: "SQLITE_CONSTRAINT_PINNED", 3091: "SQLITE_CONSTRAINT_DATATYPE",
  516: "SQLITE_ABORT_ROLLBACK", 261: "SQLITE_BUSY_RECOVERY", 517: "SQLITE_BUSY_SNAPSHOT", 773: "SQLITE_BUSY_TIMEOUT",
  1032: "SQLITE_READONLY_DBMOVED",
};

// D1 shape: Error("D1_ERROR: <msg>") with cause Error("<msg>").
function d1Error(message: string, prefix = "D1_ERROR"): Error {
  return new Error(`${prefix}: ${message}`, { cause: new Error(message) });
}

function sqliteError(r: RqResult): Error {
  const v2 = r.error_v2, msg = v2?.message ?? r.error ?? "unknown error";
  if (/^not enough args to execute query/.test(msg)) return d1Error("Wrong number of parameter bindings for SQL query.");
  const code = v2?.sqlite?.code, ext = v2?.sqlite?.extended_code;
  if (code === undefined) return d1Error(msg);
  const primary = PRIMARY[code] ?? `SQLITE_${code}`;
  const extended = ext !== undefined && ext !== code ? ` (extended: ${EXTENDED[ext] ?? `${primary}_${ext >> 8}`})` : "";
  return d1Error(`${msg}: ${primary}${extended}`);
}

// Same conversions and error text as workerd's D1PreparedStatement.bind.
function toValue(v: unknown): Value {
  const t = typeof v;
  if (t === "number" || t === "string") return v as number | string;
  if (t === "boolean") return v ? 1 : 0;
  if (t === "object") {
    if (v === null) return null;
    if (Array.isArray(v) && v.every((b) => typeof b === "number" && b >= 0 && b < 256)) return v as number[];
    if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
    if (ArrayBuffer.isView(v)) return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  }
  throw new Error(`D1_TYPE_ERROR: Type '${t}' not supported for value '${v}'`);
}

// D1 binds every JS number as REAL; rqlite treats a JSON number with a fraction or exponent as REAL.
function jsonValue(v: Value): string {
  if (typeof v === "number") return Number.isFinite(v) ? (Number.isInteger(v) && !/e/i.test(String(v)) ? `${v}.0` : String(v)) : "null";
  return JSON.stringify(v);
}

// Walks SQL outside strings, quoted identifiers and comments. Used for parameter counting and statement classification.
function* tokens(sql: string): Generator<string> {
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === "`" || c === "[") {
      const end = c === "[" ? "]" : c;
      let j = i + 1;
      for (; j < sql.length; j++) if (sql[j] === end) { if (sql[j + 1] === end && end !== "]") j++; else break; }
      i = j + 1;
    } else if (c === "-" && sql[i + 1] === "-") { const j = sql.indexOf("\n", i); i = j < 0 ? sql.length : j + 1; }
    else if (c === "/" && sql[i + 1] === "*") { const j = sql.indexOf("*/", i + 2); i = j < 0 ? sql.length : j + 2; }
    else if (/[A-Za-z_]/.test(c)) { const m = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i))![0]; yield m; i += m.length; }
    else if (c === "?") { const m = /^\?[0-9]*/.exec(sql.slice(i))![0]; yield m; i += m.length; }
    else if ((c === ":" || c === "@" || c === "$") && /[A-Za-z0-9_]/.test(sql[i + 1] ?? "")) { const m = /^.[A-Za-z0-9_]*/.exec(sql.slice(i))![0]; yield m; i += m.length; }
    else { if (!/\s/.test(c)) yield c; i++; }
  }
}

/** Number of parameters SQLite will expect (max ?NNN, sequential ?, named), as sqlite3_bind_parameter_count. */
export function parameterCount(sql: string): number {
  let n = 0;
  const named = new Set<string>();
  for (const t of tokens(sql)) {
    if (t === "?") n++;
    else if (t[0] === "?") n = Math.max(n, Number(t.slice(1)));
    else if (t.length > 1 && (t[0] === ":" || t[0] === "@" || t[0] === "$") && !named.has(t)) { named.add(t); n++; }
  }
  return n;
}

const WRITE = /^(INSERT|UPDATE|DELETE|REPLACE)$/;
const DDL = /^(CREATE|DROP|ALTER)$/;
function firstKeyword(sql: string): string { for (const t of tokens(sql)) return t.toUpperCase(); return ""; }
function isWrite(sql: string): boolean {
  let first: string | undefined;
  for (const t of tokens(sql)) {
    const u = t.toUpperCase();
    if (first === undefined) { first = u; if (WRITE.test(u)) return true; if (u !== "WITH") return false; }
    else if (WRITE.test(u)) return true; // CTE-prefixed write
  }
  return false;
}

// rqlite decides from its own SQL parser whether a write returns rows. A write it cannot parse (e.g. a CTE inside a
// scalar subquery: `(WITH x AS (…) SELECT …)`) still runs, but its RETURNING rows are dropped. Such statements are
// refused before anything is written. shortcut: unbounded per-isolate cache keyed by SQL text (the app's SQL is static).
const parseChecked = new Map<string, string | null>();
function hasReturning(sql: string): boolean { for (const t of tokens(sql)) if (t.toUpperCase() === "RETURNING") return true; return false; }

class Client {
  private readonly _o: Required<Omit<RqliteD1Options, "authorization">> & { authorization?: string };
  lastRaftIndex = 0;
  constructor(o: RqliteD1Options) {
    this._o = { readConsistency: "linearizable", pinClock: true, timeoutMs: 30_000, fetch: globalThis.fetch.bind(globalThis), ...o, url: o.url.replace(/\/+$/, "") };
    if (this._o.readConsistency !== "linearizable" && this._o.readConsistency !== "strong") throw new Error("rqlite D1 adapter: read consistency must be linearizable or strong");
  }
  private async checkParse(sqls: string[]): Promise<void> {
    const unknown = [...new Set(sqls)].filter((q) => !parseChecked.has(q));
    if (unknown.length) {
      let res: Response;
      try {
        res = await this._o.fetch(`${this._o.url}/db/sql`, { method: "POST", body: JSON.stringify(unknown), signal: AbortSignal.timeout(this._o.timeoutMs),
          headers: { "content-type": "application/json", ...(this._o.authorization ? { authorization: this._o.authorization } : {}) } });
      } catch (e) { throw d1Error(`Network connection lost. (${e instanceof Error ? e.message : String(e)})`); }
      if (!res.ok) throw d1Error(`rqlite unavailable (HTTP ${res.status}): ${(await res.text()).trim().slice(0, 200)}`);
      const { results } = (await res.json()) as { results: { error?: string }[] };
      unknown.forEach((q, i) => parseChecked.set(q, results[i]?.error ?? null));
    }
    for (const q of sqls) {
      const err = parseChecked.get(q);
      if (err) throw d1Error(`rqlite cannot parse this RETURNING statement (${err}), so it would drop the returned rows; nothing was written: ${q.replace(/s+/g, " ").slice(0, 120)}`);
    }
  }
  /** One atomic /db/request. Returns one result per statement; throws D1-shaped errors. */
  async request(stmts: { sql: string; values: Value[] }[], endpoint: "request" | "execute" = "request"): Promise<{ results: RqResult[]; duration: number }> {
    const o = this._o;
    if (endpoint === "request") await this.checkParse(stmts.filter((s) => isWrite(s.sql) && hasReturning(s.sql)).map((s) => s.sql));
    const parts = stmts.map((s) => `[${[JSON.stringify(s.sql), ...s.values.map(jsonValue)].join(",")}]`);
    const writes = endpoint === "execute" || stmts.some((s) => isWrite(s.sql) || DDL.test(firstKeyword(s.sql)));
    // Every request is pinned, reads too (rq_pin v4): its 'now' is this client's clock at dispatch, not the rqlite
    // node's, so this client's reads agree with its own writes. Another client's writes carry that client's clock.
    const pin = o.pinClock;
    // rq_pin's arguments are literal in the replicated entry, so every node applies the same clock and seed.
    // The key is 256 random bits per request; rq_pin feeds it to ChaCha20 for random()/randomblob().
    if (pin) parts.unshift(`["SELECT rq_pin(?, ?)",${Date.now()},"${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}"]`);
    const query = `transaction&level=${o.readConsistency}&blob_array&errors=v2&raft_index${pin ? "&norwtime&norwrandom" : ""}`;
    const started = Date.now();
    // Once a request that writes is dispatched, anything short of a well-formed rqlite answer (lost or cut-off response,
    // a 5xx from a proxy or a dying leader, unparseable JSON) leaves its outcome unknown: it may have committed. That
    // error must not be "Network connection lost", which the app retries. Reads are safe to retry.
    const lost = (why: string, readMsg: string) =>
      d1Error(writes ? `rqlite write outcome unknown (${why}); the write may have been applied, read back before retrying` : readMsg);
    const reason = (e: unknown) => (e as Error)?.name === "TimeoutError" ? `timed out after ${o.timeoutMs} ms` : e instanceof Error ? e.message : String(e);
    let res: Response, text: string;
    try {
      res = await o.fetch(`${o.url}/db/${endpoint}?${query}`, {
        method: "POST", body: `[${parts.join(",")}]`, signal: AbortSignal.timeout(o.timeoutMs),
        headers: { "content-type": "application/json", ...(o.authorization ? { authorization: o.authorization } : {}) },
      });
      text = await res.text();
    } catch (e) { throw lost(reason(e), `Network connection lost. (${reason(e)})`); }
    // 4xx is rqlite (or auth) refusing the request before it ran; 5xx may come after the leader applied it.
    if (res.status >= 500) throw lost(`HTTP ${res.status}: ${text.trim().slice(0, 200)}`, `rqlite unavailable (HTTP ${res.status}): ${text.trim().slice(0, 200)}`);
    if (!res.ok) throw d1Error(`rqlite unavailable (HTTP ${res.status}): ${text.trim().slice(0, 200)}`);
    let body: { results?: RqResult[]; error?: string; raft_index?: number };
    try { body = JSON.parse(text); } catch { throw lost(`invalid JSON: ${text.slice(0, 200)}`, `rqlite returned invalid JSON: ${text.slice(0, 200)}`); }
    if (body.error) throw d1Error(body.error);
    if (body.raft_index) this.lastRaftIndex = Math.max(this.lastRaftIndex, body.raft_index);
    let results = body.results ?? [];
    if (pin) {
      if (results[0]?.error || results[0]?.error_v2) throw sqliteError(results[0]);
      // rqlite runs every /db/request with ?transaction inside a transaction (writes on the writable connection, reads
      // on either), where rq_pin v4 returns 1. (/db/execute returns no rows, so the check applies to /db/request.)
      if (endpoint === "request" && results[0]?.values?.[0]?.[0] !== 1)
        throw d1Error(writes ? "rq_pin was not applied to a write (rqlite routing changed, or rq_pin older than v4?); the write may have been applied unpinned"
          : "rq_pin was not applied to a read (rq_pin older than v4 on this node?)");
      results = results.slice(1);
    }
    // The transaction rolled back as a whole; report the first failure like D1 does.
    results.forEach((r, i) => {
      if (r.error !== undefined || r.error_v2 !== undefined) throw Object.assign(sqliteError(r), { statementIndex: i });
    });
    if (results.length !== stmts.length) throw d1Error(`rqlite returned ${results.length} results for ${stmts.length} statements`);
    return { results, duration: Date.now() - started };
  }
}

function toD1Result(sql: string, r: RqResult, duration: number): D1Result {
  const rows: Row[] = (r.values ?? []).map((vals) => {
    const row: Row = {};
    r.columns!.forEach((c, i) => { row[c] = vals[i]; }); // duplicate names: last wins, as in D1
    return row;
  });
  const write = isWrite(sql);
  // Only DML reports changes: for DDL, rqlite echoes sqlite3_changes() of the last DML (e.g. rq_pin's marker); D1 gives 0.
  const changes = write ? r.rows_affected ?? rows.length : 0;
  const ddl = DDL.test(firstKeyword(sql)); // D1 reports schema changes as changed_db
  return {
    success: true, results: rows,
    meta: { served_by: "rqlite", duration, changes, last_row_id: r.last_insert_id ?? 0, changed_db: ddl || (write && changes > 0),
      size_after: 0, rows_read: rows.length, rows_written: write ? changes : 0 },
  };
}

export class RqlitePreparedStatement {
  private readonly _client: Client;
  readonly sql: string;
  readonly values: Value[];
  constructor(client: Client, sql: string, values: Value[] = []) { this._client = client; this.sql = sql; this.values = values; }
  bind(...values: unknown[]): RqlitePreparedStatement { return new RqlitePreparedStatement(this._client, this.sql, values.map(toValue)); }
  /** @internal checks D1's binding rules before sending. */
  checked(): { sql: string; values: Value[] } {
    const want = parameterCount(this.sql);
    if (want > 100) throw d1Error("too many SQL variables: SQLITE_ERROR"); // D1 caps bound parameters at 100
    if (want !== this.values.length) throw d1Error("Wrong number of parameter bindings for SQL query.");
    return { sql: this.sql, values: this.values };
  }
  async all<T = Row>(): Promise<D1Result<T>> {
    const { results, duration } = await this._client.request([this.checked()]);
    return toD1Result(this.sql, results[0], duration) as D1Result<T>;
  }
  run<T = Row>(): Promise<D1Result<T>> { return this.all<T>(); }
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const row = (await this.all()).results[0];
    if (colName === undefined) return (row ?? null) as T | null;
    if (row === undefined) return null;
    if (!(colName in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${colName})`, { cause: new Error("Column not found") });
    return row[colName] as T;
  }
  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const { results } = await this._client.request([this.checked()]);
    const r = results[0], rows = (r.values ?? []) as T[];
    return options?.columnNames ? [r.columns as T, ...rows] : rows;
  }
}

async function runBatch(client: Client, statements: RqlitePreparedStatement[]): Promise<D1Result[]> {
  if (statements.length === 0) throw d1Error("No SQL statements detected.");
  const checked = statements.map((s) => s.checked());
  const { results, duration } = await client.request(checked);
  return results.map((r, i) => toD1Result(checked[i].sql, r, duration));
}

export class RqliteD1DatabaseSession {
  private readonly _client: Client;
  private _bookmark: string | null;
  constructor(client: Client, bookmark: string | null) { this._client = client; this._bookmark = bookmark; }
  prepare(sql: string): RqlitePreparedStatement { return new RqlitePreparedStatement(this._client, sql); }
  async batch<T = Row>(statements: RqlitePreparedStatement[]): Promise<D1Result<T>[]> {
    const r = await runBatch(this._client, statements); this._mark(); return r as D1Result<T>[];
  }
  /** Raft index of the newest write this client has seen. Reads are linearizable, so a bookmark never needs waiting on. */
  getBookmark(): string | null { this._mark(); return this._bookmark; }
  // Never moves backwards: a bookmark passed in (or seen earlier) that is newer than this client's last write is kept.
  _mark() {
    const own = this._client.lastRaftIndex;
    const given = /^rqlite-([0-9a-f]{16})$/.exec(this._bookmark ?? "");
    if (own && (!given || own > Number.parseInt(given[1], 16))) this._bookmark = `rqlite-${own.toString(16).padStart(16, "0")}`;
  }
}

export class RqliteD1Database {
  private readonly _client: Client;
  constructor(options: RqliteD1Options) { this._client = new Client(options); }
  prepare(sql: string): RqlitePreparedStatement { return new RqlitePreparedStatement(this._client, sql); }
  batch<T = Row>(statements: RqlitePreparedStatement[]): Promise<D1Result<T>[]> { return runBatch(this._client, statements) as Promise<D1Result<T>[]>; }
  /** Like D1: each line is run as one unit (it may hold several statements; a statement may not span lines), and
   * count is the number of lines. Unlike D1, all lines run in one atomic request. */
  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const lines = sql.split("\n").filter((line) => line.trim()); // D1 skips blank lines (rqlite drops "" results)
    try {
      if (!lines.length) throw new Error("No SQL statements detected.");
      const { duration } = await this._client.request(lines.map((line) => ({ sql: line, values: [] })), "execute");
      return { count: lines.length, duration };
    } catch (e) {
      const msg = String((e as Error).message).replace(/^D1_ERROR: /, "");
      const at = Math.max(0, (e as { statementIndex?: number }).statementIndex ?? 0);
      const detail = `Error in line ${at + 1}: ${lines[at] ?? ""}: ${msg}`;
      throw new Error(`D1_EXEC_ERROR: ${detail}`, { cause: new Error(detail) });
    }
  }
  withSession(constraintOrBookmark?: string): RqliteD1DatabaseSession {
    const c = constraintOrBookmark ?? "first-unconstrained";
    return new RqliteD1DatabaseSession(this._client, c === "first-primary" || c === "first-unconstrained" ? null : c);
  }
  dump(): Promise<ArrayBuffer> { return Promise.reject(d1Error("dump() is not supported over rqlite; use rqlite /db/backup")); }
}

export function createRqliteD1(options: RqliteD1Options): RqliteD1Database { return new RqliteD1Database(options); }
