// Differential test: the same D1 calls against Miniflare's D1 (the reference the app suites use) and against the
// adapter on a 3-node rqlite; results, meta and error text must match.
//   node --test k3s/d1-rqlite/test/differential.test.ts     (D1_RQLITE_URL, default the pinned cluster :6001)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { RqliteD1Database } from "../src/d1-rqlite.ts";
import { resetCluster } from "./rqlite-pool.ts";

const URL_ = process.env.D1_RQLITE_URL ?? "http://127.0.0.1:6001";
const PIN = (process.env.D1_RQLITE_PIN ?? "1") === "1";
const req = createRequire(resolve(import.meta.dirname, "../../../apps/operations/package.json"));
let mf: any, ref: any, rq: RqliteD1Database;

before(async () => {
  const { Miniflare } = await import(pathToFileURL(req.resolve("miniflare")).href);
  mf = new Miniflare({ modules: true, script: "export default {fetch(){return new Response('ok')}}", d1Databases: ["DB"] });
  ref = await mf.getD1Database("DB");
  await resetCluster(URL_);
  rq = new RqliteD1Database({ url: URL_, pinClock: PIN });
});
after(async () => { await mf?.dispose(); });

// Compared: success, results and meta.changes (the only meta field the apps read). Engine-specific meta (timing, size,
// row counters, last_row_id on reads, changed_db for DDL inside a batch) is not compared.
function normalize(v: any): any {
  if (Array.isArray(v)) return v.map(normalize);
  if (v && typeof v === "object" && "meta" in v && "results" in v) {
    return { success: v.success, results: v.results, meta: { changes: v.meta.changes } };
  }
  return v;
}
async function outcome(f: () => Promise<unknown>): Promise<unknown> {
  try { return { ok: normalize(await f()) }; }
  // Known differences in error text: D1's syntax errors add "at offset N"; Miniflare's D1_EXEC_ERROR names line 1
  // whichever line failed, where the adapter names the failing line.
  catch (e: any) {
    const clean = (m?: string) => m?.replace(/ at offset \d+/, "").replace(/Error in line \d+: .*?;: /, "Error in line N: ");
    return { error: clean(String(e?.message)), cause: clean(e?.cause?.message) };
  }
}

type Db = any;
const cases: [string, (db: Db) => Promise<unknown>][] = [
  ["schema", (db) => db.batch([
    db.prepare("CREATE TABLE r(id INTEGER PRIMARY KEY, a TEXT UNIQUE, b BLOB, c REAL, n INTEGER NOT NULL DEFAULT 0, t TEXT)"),
    db.prepare("CREATE TABLE p(id INTEGER PRIMARY KEY)"),
    db.prepare("CREATE TABLE ch(pid INTEGER NOT NULL REFERENCES p(id), CHECK (pid > 0))"),
    db.prepare("CREATE TABLE e1(x)"),
    db.prepare("CREATE TRIGGER t1 BEFORE INSERT ON e1 WHEN NEW.x = 3 BEGIN SELECT RAISE(ABORT, 'nope: custom'); END"),
  ])],
  ["run insert + blob + number types", (db) => db.prepare("INSERT INTO r(a,b,c,n,t) VALUES (?,?,?,?,?)").bind("x", new Uint8Array([1, 2, 255]), 1, 7, 5).run()],
  ["all with RETURNING", (db) => db.prepare("INSERT INTO r(a) VALUES (?) RETURNING id, a, n").bind("y").all()],
  ["run with RETURNING", (db) => db.prepare("INSERT INTO r(a) VALUES (?) RETURNING id").bind("z").run()],
  ["upsert DO NOTHING RETURNING", (db) => db.prepare("INSERT INTO r(a) VALUES (?) ON CONFLICT(a) DO NOTHING RETURNING id").bind("z").all()],
  ["update meta.changes", (db) => db.prepare("UPDATE r SET n = n + 1").run()],
  ["delete none", (db) => db.prepare("DELETE FROM r WHERE a = ?").bind("missing").run()],
  ["read back types", (db) => db.prepare("SELECT a, b, c, typeof(c) tc, n, t, typeof(t) tt FROM r ORDER BY id").all()],
  ["bound types", (db) => db.prepare("SELECT typeof(?) a, typeof(?) b, typeof(?) c, typeof(?) d, typeof(?) e, ? f").bind(1, 1.5, true, -0, null, false).first()],
  ["bound numbers against TEXT, INTEGER and untyped columns", async (db) => {
    await db.exec("CREATE TABLE aff(t TEXT, i INTEGER, u, r REAL);\nINSERT INTO aff VALUES ('1', 1, 1, 1), ('2.5', 2, '2', 2.5);");
    return db.prepare("SELECT (SELECT count(*) FROM aff WHERE t=?) a, (SELECT count(*) FROM aff WHERE i=?) b, (SELECT count(*) FROM aff WHERE u=?) c, (SELECT count(*) FROM aff WHERE u=?) d, (SELECT count(*) FROM aff WHERE r=?) e, (SELECT count(*) FROM aff WHERE t=?) f")
      .bind(1, 1, 1, 2, 2.5, 2.5).first();
  }],
  ["nested JSON from scalar subqueries", (db) => db.prepare("SELECT json_object('m',(SELECT json_object('a',1)),'s',(SELECT json_group_array(x) FROM (SELECT 1 x))) j").first("j")],
  ["byte array binds as blob",(db) => db.prepare("SELECT typeof(?) t, hex(?) h").bind([1, 2, 3], new Uint8Array([4, 5]).buffer).first()],
  ["unique violation", (db) => db.prepare("INSERT INTO r(a) VALUES (?)").bind("x").run()],
  ["not null violation", (db) => db.prepare("INSERT INTO r(a, n) VALUES (?, NULL)").bind("q").run()],
  ["fk violation", (db) => db.prepare("INSERT INTO ch(pid) VALUES (5)").run()],
  ["check violation", (db) => db.batch([db.prepare("INSERT INTO p(id) VALUES (0)"), db.prepare("INSERT INTO ch(pid) VALUES (0)")])],
  ["trigger RAISE", (db) => db.prepare("INSERT INTO e1 VALUES (3)").run()],
  ["batch rolls back on error", async (db) => {
    const err = await outcome(() => db.batch([db.prepare("INSERT INTO r(a) VALUES ('w')"), db.prepare("INSERT INTO r(a) VALUES ('x')")]));
    return [err, await db.prepare("SELECT count(*) n FROM r WHERE a = 'w'").first("n")];
  }],
  ["batch results", (db) => db.batch([db.prepare("INSERT INTO e1 VALUES (1)"), db.prepare("SELECT count(*) n FROM e1"), db.prepare("UPDATE e1 SET x = 2")])],
  ["empty batch", (db) => db.batch([])],
  ["syntax error", (db) => db.prepare("SELEC 1").all()],
  ["no such table", (db) => db.prepare("SELECT * FROM nope").all()],
  ["too few binds", (db) => db.prepare("SELECT ?, ?").bind(1).all()],
  ["too many binds", (db) => db.prepare("SELECT ?").bind(1, 2).all()],
  ["numbered params", (db) => db.prepare("SELECT ?2 a, ?1 b").bind("one", "two").first()],
  ["named params bind positionally", (db) => db.prepare("SELECT :x a, :y b, :x c").bind("one", "two").first()],
  ["101 params", (db) => db.prepare(`SELECT ${Array(101).fill("?").join(",")}`).bind(...Array(101).fill(1)).all()],
  ["100 params", (db) => db.prepare(`SELECT ${Array(100).fill("?").join("+")} s`).bind(...Array(100).fill(1)).first("s")],
  ["first() empty", (db) => db.prepare("SELECT 1 one WHERE 0").first()],
  ["first(col) empty", (db) => db.prepare("SELECT 1 one WHERE 0").first("one")],
  ["first(col) missing", (db) => db.prepare("SELECT 1 one").first("nope")],
  ["first(col) null value", (db) => db.prepare("SELECT NULL one").first("one")],
  ["raw", (db) => db.prepare("SELECT 1 one, 'a' two").raw()],
  ["raw with names", (db) => db.prepare("SELECT 1 one, 'a' two").raw({ columnNames: true })],
  ["duplicate column names", (db) => db.prepare("SELECT 1 one, 2 one").all()],
  ["question mark in string literal", (db) => db.prepare("SELECT '?' q, ? v").bind(5).first()],
  ["json and ->>", (db) => db.prepare("SELECT json_extract(?, '$.a') a, ? ->> '$.b' b").bind('{"a":1}', '{"b":"x"}').first()],
  ["big integer", (db) => db.prepare("SELECT 9007199254740993 v, -1 m, 1e300 f").first()],
  ["exec", (db) => db.exec("CREATE TABLE e2(x);\nINSERT INTO e2 VALUES (1);\nINSERT INTO e2 VALUES (2);").then((r: any) => ({ count: r.count }))],
  ["exec: several statements on one line, trigger body included", async (db) => [(await db.exec("CREATE TABLE e3(x); CREATE TRIGGER e3t AFTER INSERT ON e3 BEGIN UPDATE e3 SET x = x + 1; SELECT CASE WHEN 1 THEN 1 END; END; INSERT INTO e3 VALUES (1);")).count, await db.prepare("SELECT x FROM e3").first("x")]],
  ["exec: a line starting with a PRAGMA still writes", (db) => db.exec("PRAGMA foreign_keys=ON; CREATE TABLE e5(x); INSERT INTO e5 VALUES (1);").then((r: any) => r.count)],
  ["a Proxy around the database and a session (the app's tests wrap D1 this way)", async (db) => {
    const p = new Proxy(db, { get: (t, k) => Reflect.get(t, k, t) });
    const s = new Proxy(p.withSession("first-primary"), { get: (t, k) => Reflect.get(t, k, t) });
    return [await p.prepare("SELECT count(*) n FROM e5").first("n"), normalize(await s.batch([s.prepare("SELECT 1 one")]))];
  }],
  ["exec error names the line",(db) => db.exec("CREATE TABLE e4(x);\nINSERT INTO nope VALUES (1);")],
  ["session prepare/batch", async (db) => {
    const s = db.withSession("first-primary");
    return [await s.prepare("SELECT count(*) n FROM e2").first("n"), normalize(await s.batch([s.prepare("INSERT INTO e2 VALUES (3)"), s.prepare("SELECT count(*) n FROM e2")]))];
  }],
  // Gate 3: the app's rewrite of RETURNING writes whose guard holds a CTE in a subquery (request-attachments.ts):
  // batch([write without RETURNING, SELECT the row WHERE changes()=1 AND key]). Each shape runs on two identical
  // tables: with RETURNING and a plain guard (parseable everywhere), and as the batch with a CTE guard. Both must give
  // the same rows, on D1 and on rqlite. Seed: k=1 consumed (an upsert may replace it), k=2 live (an upsert leaves it).
  ...([
    ["insert", "INSERT INTO TBL(k,nonce,exp) SELECT ?, ?, ? WHERE GUARD ON CONFLICT(k) DO UPDATE SET nonce=excluded.nonce,consumed=NULL WHERE TBL.consumed IS NOT NULL", [9, "n9", "2026-12-06"], 9],
    ["upsert, conflict updates", "INSERT INTO TBL(k,nonce,exp) SELECT ?, ?, ? WHERE GUARD ON CONFLICT(k) DO UPDATE SET nonce=excluded.nonce,consumed=NULL WHERE TBL.consumed IS NOT NULL", [1, "m1", "2026-12-07"], 1],
    ["upsert, conflict does nothing", "INSERT INTO TBL(k,nonce,exp) SELECT ?, ?, ? WHERE GUARD ON CONFLICT(k) DO UPDATE SET nonce=excluded.nonce,consumed=NULL WHERE TBL.consumed IS NOT NULL", [2, "z2", "2026-12-08"], 2],
    ["update one row", "UPDATE TBL SET exp=? WHERE k=? AND GUARD", ["2027-01-01", 2], 2],
    ["update no row", "UPDATE TBL SET exp=? WHERE k=? AND GUARD", ["2027-01-01", 99], 99],
    ["guard false", "UPDATE TBL SET exp=? WHERE k=? AND GUARD", ["2027-01-01", 2], 2, 0],
  ] as [string, string, unknown[], number, number?][]).map(([name, sql, args, key, ok = 1], i): [string, (db: Db) => Promise<unknown>] => [`RETURNING rewrite parity: ${name}`, async (db) => {
    const [ta, tb] = [`rp${i}a`, `rp${i}b`];
    for (const t of [ta, tb]) await db.exec(`CREATE TABLE ${t}(k INTEGER PRIMARY KEY, nonce TEXT NOT NULL, exp TEXT NOT NULL, consumed TEXT);\nINSERT INTO ${t} VALUES (1, 'a', '2026-01-01', 'used'), (2, 'b', '2026-01-01', NULL);`);
    const plain = sql.replaceAll("TBL", ta).replace("GUARD", "(SELECT ?) = 1"), cte = sql.replaceAll("TBL", tb).replace("GUARD", "(WITH g(x) AS (VALUES (?)) SELECT x FROM g) = 1");
    const ret = await db.prepare(`${plain} RETURNING nonce, exp expiresAt`).bind(...args, ok).all();
    const [, back] = await db.batch([db.prepare(cte).bind(...args, ok), db.prepare(`SELECT nonce, exp expiresAt FROM ${tb} WHERE changes()=1 AND k=?`).bind(key)]);
    const rows = async (t: string) => (await db.prepare(`SELECT * FROM ${t} ORDER BY k`).all()).results;
    const out = { returning: ret.results, readBack: back.results, same: JSON.stringify(ret.results) === JSON.stringify(back.results), tablesEqual: JSON.stringify(await rows(ta)) === JSON.stringify(await rows(tb)) };
    if (!out.same || !out.tablesEqual) throw new Error(`PARITY MISMATCH ${JSON.stringify(out)}`);
    return out;
  }]),
  ["read after write in a session sees it", async (db) => {
    const s = db.withSession("first-unconstrained");
    await s.prepare("INSERT INTO e2 VALUES (4)").run();
    return s.prepare("SELECT max(x) m FROM e2").first("m");
  }],
];

for (const [name, f] of cases) {
  test(name, async () => {
    const want = await outcome(() => f(ref));
    const got = await outcome(() => f(rq));
    assert.deepEqual(got, want);
    assert.doesNotMatch(JSON.stringify(want), /PARITY MISMATCH/);
  });
}

test("bind() type errors are synchronous with D1's text", () => {
  for (const v of [undefined, 10n, { a: 1 }]) {
    assert.throws(() => rq.prepare("SELECT ?").bind(v), (e: any) => /^D1_TYPE_ERROR: Type '\w+' not supported for value '/.test(e.message));
  }
});

// Known difference: rqlite's parser rejects a CTE inside a scalar subquery and would then drop RETURNING rows.
// The adapter refuses such a write before sending it (D1 runs it), so nothing is written and the app sees an error.
test("a RETURNING write rqlite cannot parse is refused before anything is written", async () => {
  await rq.exec("CREATE TABLE IF NOT EXISTS cte_ret(a)");
  await assert.rejects(rq.prepare("INSERT INTO cte_ret(a) SELECT (WITH c(x) AS (VALUES (?)) SELECT x FROM c) RETURNING a").bind(7).all(),
    /^Error: D1_ERROR: rqlite cannot parse this RETURNING statement .*nothing was written/);
  assert.equal(await rq.prepare("SELECT count(*) n FROM cte_ret").first("n"), 0);
  // Without RETURNING it runs as on D1.
  await rq.prepare("INSERT INTO cte_ret(a) SELECT (WITH c(x) AS (VALUES (?)) SELECT x FROM c)").bind(7).run();
  assert.equal(await rq.prepare("SELECT a FROM cte_ret").first("a"), 7);
});
