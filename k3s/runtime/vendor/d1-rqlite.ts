// Vendored from stream A: PR #902 @ d9d7bb8c4, k3s/d1-rqlite/src/d1-rqlite.ts (sha256 43172652…dfddb43).
// Do not edit here. Replace with the k3s/d1-rqlite copy once stream A merges.
// D1Database over rqlite's HTTP API (/db/request). Runs in workerd and Node (fetch only).
// Contract and limits: k3s/d1-rqlite/README.md. Erasable TypeScript only, so Node can run it directly.

export interface RqliteD1Options {
  /** Base URL of the rqlite HTTP API, or one per member (e.g. the StatefulSet pods' stable names). With several, a
   * request that cannot reach one member, or reaches one without a leader, is retried on the others (README). */
  url: string | string[];
  /** Sent as the Authorization header when rqlite has auth enabled, e.g. "Basic …". */
  authorization?: string;
  /** Read consistency for read-only requests. Never "none"/"weak": ACL, leases and revocation need fresh reads. */
  readConsistency?: "linearizable" | "strong";
  /** Pinned-clock extension mode (see README): prefix every request with rq_pin and turn off rqlite rewriting. */
  pinClock?: boolean;
  /** Overall time limit for one call, retries included, in ms (default 30000). */
  timeoutMs?: number;
  /** How long to wait for a member's answer before checking that the member is still ready, in ms (default 2000,
   * never more than timeoutMs). A ready member is waited on (a slow request is kept); one that is not ready (hung, or
   * a follower whose leader is gone) is given up on, and a write sent to it is fenced (README) before any retry. */
  attemptTimeoutMs?: number;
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

const isRaftIndex = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

// The fields this adapter reads from a result, checked before use; a result that fails is not evidence of the outcome.
function badResult(r: unknown): string | undefined {
  if (r === null || typeof r !== "object" || Array.isArray(r)) return "result not an object";
  const x = r as Record<string, unknown>, v2 = x.error_v2 as { message?: unknown; sqlite?: { code?: unknown; extended_code?: unknown } } | undefined;
  if (x.error !== undefined && typeof x.error !== "string") return "non-string error";
  if (v2 !== undefined && (v2 === null || typeof v2 !== "object" || typeof v2.message !== "string" || (v2.sqlite !== undefined
    && (v2.sqlite === null || typeof v2.sqlite.code !== "number" || !["number", "undefined"].includes(typeof v2.sqlite.extended_code))))) return "malformed error_v2";
  // JSON numbers parse to doubles: 1e309 is Infinity, 2^53+1 is not exact. Only exact integers are evidence.
  if (x.rows_affected !== undefined && !(Number.isSafeInteger(x.rows_affected) && (x.rows_affected as number) >= 0)) return "rows_affected not a count";
  if (x.last_insert_id !== undefined && !Number.isSafeInteger(x.last_insert_id)) return "last_insert_id not an exact integer";
  const cols = x.columns, vals = x.values;
  if (cols !== undefined && (!Array.isArray(cols) || cols.some((c) => typeof c !== "string"))) return "columns not names";
  if (vals !== undefined && (!Array.isArray(vals) || vals.some((row) => !Array.isArray(row) || row.length !== (cols as unknown[] | undefined)?.length))) return "values not rows of the columns";
  return undefined;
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

// Write outcome fence (README "Lost write responses"). Every request that writes ends with an insert of a fresh random
// key into _cf_KV, in the same transaction. If the answer is lost or incomplete, the adapter inserts the same key as a
// fence in a transaction of its own. Raft applies entries in one order on every member, so exactly one insert takes the
// key: the write's (it committed) or the fence's (it did not, and cannot while the fence is kept, because its own insert
// would fail and roll it back). _cf_KV is D1's own internal table, in D1's shape, which the app's schema snapshots skip
// by name (scripts/native-staff-bootstrap-d1.mjs), so the markers add no schema object.
// Key "d1rq.wo.<id>"; value = the write's ms timestamp, negated for a fence.
const OUTCOME = "_cf_KV", OUTCOME_KEY = "d1rq.wo.";
const OUTCOME_DDL = `CREATE TABLE IF NOT EXISTS ${OUTCOME}(key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID`;
const OUTCOME_KEEP_MS = 86_400_000; // markers and fences are kept 24 h; a fence is written seconds after its write
const hex = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
// rqlite's own answers that mean "no leader here right now"; the request was not run, so it may go to another member.
// Also a follower failing to forward to a leader that has gone (rqlite passes the Go dial/read error through).
const NO_LEADER = /not leader|leader not found|no leader|leadership lost|election|shutdown|raft is not open|dial tcp|no such host|connection refused|connection reset|i\/o timeout|\bEOF\b/i;

type Sent = { ok: true; status: number; text: string } | { ok: false; why: string };
type Outcome = { results: RqResult[]; duration: number };
// One attempt's result: done, a failure that settles the call, or a transient failure (another member may answer).
type Attempt = { done: Outcome } | { fail: Error } | { retry: string; readMsg: string };

class Client {
  private readonly _o: Required<Omit<RqliteD1Options, "authorization" | "url">> & { authorization?: string };
  private readonly _urls: string[];
  private _at = 0; // member that answered last
  lastRaftIndex = 0;
  constructor(o: RqliteD1Options) {
    const timeoutMs = o.timeoutMs ?? 30_000;
    this._o = { readConsistency: "linearizable", pinClock: true, fetch: globalThis.fetch.bind(globalThis), ...o, timeoutMs, attemptTimeoutMs: Math.min(o.attemptTimeoutMs ?? 2_000, timeoutMs) };
    this._urls = (Array.isArray(o.url) ? o.url : [o.url]).map((u) => u.replace(/\/+$/, ""));
    if (!this._urls.length) throw new Error("rqlite D1 adapter: no url");
    if (this._o.readConsistency !== "linearizable" && this._o.readConsistency !== "strong") throw new Error("rqlite D1 adapter: read consistency must be linearizable or strong");
  }
  private get headers(): Record<string, string> { return this._o.authorization ? { authorization: this._o.authorization } : {}; }
  /** Whether a member answers its readiness check (up, and it knows a leader) within a second. */
  private async ready(url: string): Promise<boolean> {
    try { const res = await this._o.fetch(`${url}/readyz`, { headers: this.headers, signal: AbortSignal.timeout(Math.min(1000, this._o.attemptTimeoutMs)) }); await res.text(); return res.ok; }
    catch { return false; }
  }
  /** One HTTP POST to the current member, for at most `ms`; never throws. `at` is the member it went to. Each time
   * attemptTimeoutMs passes without an answer, the member's readiness is checked: a slow but healthy member keeps
   * the request (a slow write is not abandoned); a hung member, or a follower that has lost its leader, is given up.
   * A ready member is waited on for at most 2.5 x attemptTimeoutMs: a follower still forwarding to a hung old leader
   * reports ready once a new leader is elected, and only this limit ends that wait. */
  private async post(path: string, body: string, ms: number): Promise<Sent & { at: number }> {
    const o = this._o, at = this._at, url = this._urls[at], ctl = new AbortController();
    const stop = (why: string) => ctl.abort(Object.assign(new Error(why), { name: "TimeoutError" }));
    const total = setTimeout(() => stop(`timed out after ${Math.max(1, ms)} ms`), Math.max(1, ms));
    const sent: Promise<Sent> = (async () => {
      try {
        const res = await o.fetch(`${url}${path}`, { method: "POST", body, signal: ctl.signal, headers: { "content-type": "application/json", ...this.headers } });
        return { ok: true, status: res.status, text: await res.text() };
      } catch (e) { return { ok: false, why: ctl.signal.aborted ? String((ctl.signal.reason as Error)?.message) : e instanceof Error ? e.message : String(e) }; }
    })();
    const limit = Date.now() + 2.5 * o.attemptTimeoutMs;
    try {
      for (;;) {
        let tick: ReturnType<typeof setTimeout> | undefined;
        const done = await Promise.race([sent, new Promise<null>((res) => { tick = setTimeout(() => res(null), o.attemptTimeoutMs); })]);
        clearTimeout(tick);
        if (done) return { ...done, at };
        if (Date.now() >= limit) { stop(`no answer in ${2.5 * o.attemptTimeoutMs} ms`); return { ...(await sent), at }; }
        if (!(await this.ready(url))) { stop(`timed out after ${o.attemptTimeoutMs} ms, member not ready`); return { ...(await sent), at }; }
      }
    } finally { clearTimeout(total); }
  }
  // Moves off a member that failed, unless a concurrent call already has: N calls failing on one dead member must not
  // step the shared pointer N times (and back onto it).
  private rotate(from: number) { if (this._at === from) this._at = (from + 1) % this._urls.length; }
  /** Runs `attempt` on one member after another until it settles or `deadline` passes; returns the last transient. */
  private async retrying(deadline: number, attempt: (ms: number) => Promise<Attempt>): Promise<Attempt> {
    for (let n = 0; ; n++) {
      const from = this._at;
      const a = await attempt(deadline - Date.now());
      if (!("retry" in a)) return a;
      this.rotate(from);
      // A full round of members failed: wait a little (an election takes about a second), never past the deadline.
      const pause = (n + 1) % this._urls.length === 0 ? Math.min(250 * 2 ** Math.min(n / this._urls.length, 2), 1000) : 0;
      if (Date.now() + pause + 50 >= deadline) return a;
      if (pause) await sleep(pause);
    }
  }
  private async checkParse(sqls: string[]): Promise<void> {
    const unknown = [...new Set(sqls)].filter((q) => !parseChecked.has(q));
    if (unknown.length) {
      const a = await this.retrying(Date.now() + this._o.timeoutMs, async (ms) => {
        const sent = await this.post("/db/sql", JSON.stringify(unknown), ms);
        if (!sent.ok) return { retry: sent.why, readMsg: `Network connection lost. (${sent.why})` };
        if (sent.status >= 500) return { retry: `HTTP ${sent.status}`, readMsg: `rqlite unavailable (HTTP ${sent.status}): ${sent.text.trim().slice(0, 200)}` };
        if (sent.status >= 300) return { fail: d1Error(`rqlite unavailable (HTTP ${sent.status}): ${sent.text.trim().slice(0, 200)}`) };
        try {
          const { results } = JSON.parse(sent.text) as { results: { error?: string }[] };
          unknown.forEach((q, i) => parseChecked.set(q, results[i]?.error ?? null));
          return { done: { results: [], duration: 0 } };
        } catch { return { retry: "invalid JSON", readMsg: `rqlite returned invalid JSON: ${sent.text.slice(0, 200)}` }; }
      });
      if ("fail" in a) throw a.fail;
      if ("retry" in a) throw d1Error(a.readMsg);
    }
    for (const q of sqls) {
      const err = parseChecked.get(q);
      if (err) throw d1Error(`rqlite cannot parse this RETURNING statement (${err}), so it would drop the returned rows; nothing was written: ${q.replace(/\s+/g, " ").slice(0, 120)}`);
    }
  }
  /** Resolves a write whose answer was lost: "applied", "not applied", or undefined if no member could be asked. */
  private async fence(id: string, deadline: number): Promise<"applied" | "not applied" | undefined> {
    const body = JSON.stringify([[OUTCOME_DDL], [`INSERT OR IGNORE INTO ${OUTCOME}(key, value) VALUES (?, ?)`, OUTCOME_KEY + id, -Date.now()], [`SELECT value < 0 FROM ${OUTCOME} WHERE key = ?`, OUTCOME_KEY + id]]);
    const a = await this.retrying(deadline, async (ms) => {
      const sent = await this.post(`/db/request?transaction&level=${this._o.readConsistency}&errors=v2&raft_index`, body, ms);
      if (!sent.ok || sent.status !== 200) return { retry: sent.ok ? `HTTP ${sent.status}` : sent.why, readMsg: "" };
      try {
        const b = JSON.parse(sent.text) as { results?: unknown; error?: unknown; raft_index?: unknown } | null;
        if (b === null || typeof b !== "object" || Array.isArray(b)) return { retry: "malformed fence answer", readMsg: "" };
        if (b.error !== undefined) return { retry: typeof b.error === "string" ? b.error : "malformed fence error", readMsg: "" };
        // Evidence only as exactly the 3 results sent, none an error, the SELECT giving one row of one 0/1 cell; anything
        // else asks the fence again (it is idempotent), never sends the write again.
        const r = b.results as Record<string, unknown>[];
        const ok = Array.isArray(r) && r.length === 3 && r.every((x) => x !== null && typeof x === "object" && !Array.isArray(x) && x.error === undefined && x.error_v2 === undefined);
        const rows = ok ? r[2].values : undefined;
        const v = Array.isArray(rows) && rows.length === 1 && Array.isArray(rows[0]) && rows[0].length === 1 ? rows[0][0] : undefined;
        if (v !== 0 && v !== 1) return { retry: "malformed fence answer", readMsg: "" };
        if (b.raft_index !== undefined && !isRaftIndex(b.raft_index)) return { retry: "malformed fence raft_index", readMsg: "" };
        if (isRaftIndex(b.raft_index)) this.lastRaftIndex = Math.max(this.lastRaftIndex, b.raft_index);
        return { done: { results: [{ values: [[v]] }], duration: 0 } };
      } catch { return { retry: "invalid JSON", readMsg: "" }; }
    });
    return "done" in a ? (a.done.results[0].values![0][0] === 0 ? "applied" : "not applied") : undefined;
  }
  /** One atomic /db/request (or /db/execute). Returns one result per statement; throws D1-shaped errors. */
  async request(stmts: { sql: string; values: Value[] }[], endpoint: "request" | "execute" = "request"): Promise<Outcome> {
    const o = this._o;
    if (endpoint === "request") await this.checkParse(stmts.filter((s) => isWrite(s.sql) && hasReturning(s.sql)).map((s) => s.sql));
    const parts = stmts.map((s) => `[${[JSON.stringify(s.sql), ...s.values.map(jsonValue)].join(",")}]`);
    const writes = endpoint === "execute" || stmts.some((s) => isWrite(s.sql) || DDL.test(firstKeyword(s.sql)));
    // Every request is pinned, reads too (rq_pin v4): its 'now' is this client's clock at dispatch, not the rqlite
    // node's, so this client's reads agree with its own writes. Another client's writes carry that client's clock.
    const pin = o.pinClock;
    const query = `transaction&level=${o.readConsistency}&blob_array&errors=v2&raft_index${pin ? "&norwtime&norwrandom" : ""}`;
    const started = Date.now(), deadline = started + o.timeoutMs;
    let id = "", prune = false;
    const attempt = async (ms: number): Promise<Attempt> => {
      const all = [...parts];
      // rq_pin's arguments are literal in the replicated entry, so every node applies the same clock and seed.
      // The key is 256 random bits per request; rq_pin feeds it to ChaCha20 for random()/randomblob().
      if (pin) all.unshift(`["SELECT rq_pin(?, ?)",${Date.now()},"${hex(32)}"]`);
      if (writes) {
        id = hex(16); // a new id per attempt: an earlier attempt's id may be fenced
        all.push(JSON.stringify([OUTCOME_DDL]), JSON.stringify([`INSERT INTO ${OUTCOME}(key, value) VALUES (?, ?)`, OUTCOME_KEY + id, Date.now()]));
        prune = Math.random() < 1 / 64;
        if (prune) all.push(JSON.stringify([`DELETE FROM ${OUTCOME} WHERE key >= ? AND key < ? AND abs(value) < ?`, OUTCOME_KEY, OUTCOME_KEY.slice(0, -1) + "/", Date.now() - OUTCOME_KEEP_MS]));
      }
      const sent = await this.post(`/db/${endpoint}?${query}`, `[${all.join(",")}]`, ms);
      // Once a request that writes is sent, anything short of a well-formed rqlite answer (lost or cut-off response, a
      // 5xx from a proxy or a dying leader, unparseable JSON) leaves its outcome unknown until it is fenced.
      if (!sent.ok) return { retry: sent.why, readMsg: `Network connection lost. (${sent.why})` };
      const { status, text } = sent;
      if (status >= 500) return { retry: `HTTP ${status}: ${text.trim().slice(0, 200)}`, readMsg: `rqlite unavailable (HTTP ${status}): ${text.trim().slice(0, 200)}` };
      // 4xx is rqlite (or auth) refusing the request before it ran.
      if (status >= 300) return { fail: d1Error(`rqlite unavailable (HTTP ${status}): ${text.trim().slice(0, 200)}`) };
      let body: { results?: RqResult[]; error?: string; raft_index?: number };
      try { body = JSON.parse(text); } catch { return { retry: `invalid JSON: ${text.slice(0, 200)}`, readMsg: `rqlite returned invalid JSON: ${text.slice(0, 200)}` }; }
      // Anything but rqlite's own answer shape is not evidence of the outcome: a write goes to the fence.
      const malformed = (why: string): Attempt => ({ retry: `malformed response: ${why}`, readMsg: `rqlite returned a malformed response (${why})` });
      if (body === null || typeof body !== "object" || Array.isArray(body)) return malformed(text.slice(0, 200));
      if (body.error !== undefined && typeof body.error !== "string") return malformed("non-string error");
      if (body.raft_index !== undefined && !isRaftIndex(body.raft_index)) return malformed("raft_index not an exact index");
      // An envelope error is a refusal before anything ran; with results beside it, the answer contradicts itself.
      if (body.error !== undefined && body.results !== undefined && !(Array.isArray(body.results) && body.results.length === 0)) return malformed("error and results together");
      if (body.error) return NO_LEADER.test(body.error) ? { retry: body.error, readMsg: `rqlite unavailable: ${body.error}` } : { fail: d1Error(body.error) };
      if (!Array.isArray(body.results)) return malformed("no results array");
      const bad = body.results.map(badResult).find((why) => why);
      if (bad) return malformed(bad);
      let results = body.results;
      const want = (pin ? 1 : 0) + stmts.length + (writes ? 2 + (prune ? 1 : 0) : 0);
      // The bookmark moves only on an answer that passed every check above and below.
      const advance = () => { if (body.raft_index) this.lastRaftIndex = Math.max(this.lastRaftIndex, body.raft_index); };
      // A statement error means the whole transaction rolled back: rqlite stops at the first error, so a genuine one is
      // the last result, within the statements sent. Anything after it contradicts that, and is not evidence.
      // rqlite runs every /db/request with ?transaction inside a transaction (writes on the writable connection, reads
      // on either), where rq_pin v4 returns 1. (/db/execute returns no rows, so the check applies to /db/request.)
      // The pin cell must be one number, checked before anything after it is believed; a pin that itself failed has none.
      const pinCell = (): number | undefined => {
        const pv = results[0]?.values;
        return Array.isArray(pv) && pv.length === 1 && pv[0].length === 1 && typeof pv[0][0] === "number" && Number.isFinite(pv[0][0]) ? pv[0][0] : undefined;
      };
      const e = results.findIndex((r) => r.error !== undefined || r.error_v2 !== undefined);
      if (pin && endpoint === "request" && e !== 0 && pinCell() === undefined) return malformed("rq_pin result not one number");
      if (e >= 0) {
        if (e !== results.length - 1 || results.length > want) return malformed(`result after a statement error (${e + 1} of ${results.length})`);
        advance();
        return { fail: pin && e === 0 ? sqliteError(results[0]) : Object.assign(sqliteError(results[e]), { statementIndex: e - (pin ? 1 : 0) }) };
      }
      // Without an error, exactly one result per statement sent, the outcome marker's insert among them, or it is unknown.
      if (results.length !== want) return malformed(`${results.length} results for ${want} statements`);
      if (writes && results[want - (prune ? 2 : 1)].rows_affected !== 1) return malformed("no outcome marker result");
      if (pin) {
        // A number other than 1 is a known unpinned run: reported, but neither done nor a rollback, so no bookmark.
        if (endpoint === "request") {
          if (pinCell() !== 1) {
            return { fail: d1Error(writes ? "rq_pin was not applied to a write (rqlite routing changed, or rq_pin older than v4?); the write may have been applied unpinned"
              : "rq_pin was not applied to a read (rq_pin older than v4 on this node?)") };
          }
        }
        results = results.slice(1);
      }
      results = results.slice(0, stmts.length); // drop the outcome marker's results
      advance();
      return { done: { results, duration: Date.now() - started } };
    };
    for (;;) {
      // A read is resent freely; a write is sent once per fence, never twice blind.
      const from = this._at;
      const a = writes ? await attempt(deadline - Date.now()) : await this.retrying(deadline, attempt);
      if ("done" in a) return a.done;
      if ("fail" in a) throw a.fail;
      if (!writes) throw d1Error(a.readMsg);
      // A lost write: fence it (on any member, riding out an election), then retry it only if it did not apply.
      const fenced = await this.fence(id, Math.max(deadline, Date.now() + o.attemptTimeoutMs));
      if (fenced === "applied") throw Object.assign(d1Error(`rqlite write applied but its result was lost (${a.retry}); do not retry it, read back instead`), { code: "RQLITE_WRITE_APPLIED_RESULT_LOST" });
      if (fenced === undefined) throw Object.assign(d1Error(`rqlite write outcome unknown (${a.retry}); the write may have been applied, read back before retrying`), { code: "RQLITE_WRITE_OUTCOME_UNKNOWN" });
      // Not applied, and never will be: safe to send again, as a new attempt with a new id.
      if (Date.now() + 50 >= deadline) throw Object.assign(d1Error(`Network connection lost. (rqlite write not applied: ${a.retry})`), { code: "RQLITE_WRITE_NOT_APPLIED" });
      this.rotate(from);
    }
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
      const code = (e as { code?: string }).code; // keep RQLITE_WRITE_* for callers that read back on it
      throw Object.assign(new Error(`D1_EXEC_ERROR: ${detail}`, { cause: new Error(detail) }), code ? { code } : {});
    }
  }
  withSession(constraintOrBookmark?: string): RqliteD1DatabaseSession {
    const c = constraintOrBookmark ?? "first-unconstrained";
    return new RqliteD1DatabaseSession(this._client, c === "first-primary" || c === "first-unconstrained" ? null : c);
  }
  dump(): Promise<ArrayBuffer> { return Promise.reject(d1Error("dump() is not supported over rqlite; use rqlite /db/backup")); }
}

export function createRqliteD1(options: RqliteD1Options): RqliteD1Database { return new RqliteD1Database(options); }
