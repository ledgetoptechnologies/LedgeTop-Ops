// Empirical check: which non-deterministic forms does rqlite rewrite on /db/request?transaction?
// Writes each expression once, then reads it back from every node with level=none.
// Usage: node probe-rewrite.mjs [http://127.0.0.1:4001,http://127.0.0.1:4011,http://127.0.0.1:4021]
const nodes = (process.argv[2] ?? "http://127.0.0.1:4001,http://127.0.0.1:4011,http://127.0.0.1:4021").split(",");
const exprs = ["datetime('now')", "strftime('%Y-%m-%dT%H:%M:%fZ','now')", "strftime('%s','now')", "unixepoch('now')",
  "unixepoch()", "datetime()", "date()", "time()", "julianday()", "julianday('now')", "strftime('%s')", "CURRENT_TIMESTAMP",
  "CURRENT_DATE", "date('now','-1 day')", "datetime('NOW')", "random()", "hex(randomblob(16))", "lower(hex(randomblob(4)))"];
const post = async (base, path, body) => (await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
await post(nodes[0], "/db/request?transaction", ["DROP TABLE IF EXISTS probe", "CREATE TABLE probe(k TEXT PRIMARY KEY, v)",
  "DROP TABLE IF EXISTS src", "DROP TABLE IF EXISTS dflt", "DROP TABLE IF EXISTS trg_t", "CREATE TABLE src(x)", "INSERT INTO src VALUES (1),(2),(3),(4),(5),(6),(7),(8)"]);
const stmts = exprs.map((e) => [`INSERT INTO probe(k, v) VALUES (?, ${e})`, e]);
stmts.push(["INSERT INTO probe(k, v) VALUES (?, strftime(?, ?))", "param:strftime(?, ?)=now", "%Y-%m-%dT%H:%M:%fZ", "now"]);
stmts.push("CREATE TABLE IF NOT EXISTS trg_t(id INTEGER PRIMARY KEY, at TEXT)");
stmts.push("CREATE TRIGGER IF NOT EXISTS trg_now AFTER INSERT ON trg_t BEGIN UPDATE trg_t SET at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') || hex(randomblob(4)) WHERE id = NEW.id; END");
stmts.push("INSERT INTO trg_t(id) VALUES (1)");
stmts.push(["INSERT INTO probe(k, v) SELECT 'order-by-random', group_concat(x) FROM (SELECT x FROM src ORDER BY RANDOM())"]);
// Default and trigger evaluated per node.
stmts.push("CREATE TABLE IF NOT EXISTS dflt(id INTEGER PRIMARY KEY, at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), r TEXT DEFAULT (hex(randomblob(8))))");
stmts.push("INSERT INTO dflt(id) VALUES (1)");
const res = await post(nodes[0], "/db/request?transaction", stmts);
if (res.results.some((r) => r.error)) console.log("errors:", res.results.filter((r) => r.error));
await new Promise((r) => setTimeout(r, 1500));
const read = async (n, sql) => (await post(n, "/db/request?level=none", [sql])).results[0].values ?? [];
const rows = await Promise.all(nodes.map((n) => read(n, "SELECT k, v FROM probe ORDER BY k")));
const dflt = await Promise.all(nodes.map((n) => read(n, "SELECT at || ' ' || r FROM dflt")));
const trg = await Promise.all(nodes.map((n) => read(n, "SELECT at FROM trg_t")));
const preview = await post(nodes[0], "/db/sql", exprs.map((e) => `INSERT INTO probe(k, v) VALUES ('x', ${e})`));
for (const [i, [k]] of rows[0].entries()) {
  const vals = rows.map((r) => JSON.stringify(r[i]?.[1]));
  console.log(new Set(vals).size === 1 ? "SAME   " : "DIVERGE", k.padEnd(40), vals.join(" | "));
}
console.log(new Set(dflt.map(String)).size === 1 ? "SAME   " : "DIVERGE", "column DEFAULT now/randomblob".padEnd(40), dflt.map(String).join(" | "));
console.log(new Set(trg.map(String)).size === 1 ? "SAME   " : "DIVERGE", "trigger now/randomblob".padEnd(40), trg.map(String).join(" | "));
for (const p of preview.results ?? []) if (p.original !== p.rewritten) console.log("rewritten:", p.rewritten);
