// Proves rq_pin is loaded and in force on every member of each rqlite cluster (an unauthenticated /status proves
// nothing). Per member: rq_pin_version()=3, SQLite 3.53.4, foreign keys on, read locally (level=none). Per cluster:
// 3 reachable voters with a leader; an unpinned clock write is refused; a pinned write of 'now' and randomblob() is
// read back from every member with the exact pinned time and identical random bytes (rqlite replays statements, so
// each member computed them with its own rq_pin). The probe table is dropped at the end.
// Usage: node verify-members.mjs <m1,m2,m3> [<m1,m2,m3> ...]   (member base URLs, one argument per cluster)
// Env: RQLITE_USER / RQLITE_PASSWORD for basic auth (never printed). Exit 0 only if every check passes.
const auth = process.env.RQLITE_USER ? { authorization: `Basic ${Buffer.from(`${process.env.RQLITE_USER}:${process.env.RQLITE_PASSWORD ?? ""}`).toString("base64")}` } : {};
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures++; };

async function req(base, path, body) {
  const res = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${base}${path}: HTTP ${res.status}`);
  return res.json();
}
const local = (m, sql) => req(m, "/db/request?level=none", [sql]).then((j) => j.results[0]);

for (const arg of process.argv.slice(2)) {
  const members = arg.split(",");
  console.log(`cluster ${members.join(" ")}`);
  for (const m of members) {
    try {
      const r = await local(m, "SELECT rq_pin_version(), sqlite_version(), (SELECT foreign_keys FROM pragma_foreign_keys())");
      const [v, sv, fk] = r.values?.[0] ?? [];
      check(!r.error && v === 3 && sv === "3.53.4" && fk === 1, `${m}: rq_pin_version=${v} sqlite=${sv} fk=${fk}${r.error ? ` (${r.error})` : ""}`);
    } catch (e) { check(false, `${m}: ${e.message}`); }
  }
  try {
    const nodes = await req(members[0], "/nodes?ver=2");
    const list = nodes.nodes ?? Object.values(nodes);
    const voters = list.filter((n) => n.voter && n.reachable);
    check(voters.length === 3 && list.some((n) => n.leader), `voters reachable=${voters.length} [${voters.map((n) => n.id).sort().join(", ")}] leader=${list.find((n) => n.leader)?.id}`);

    const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    const T = Date.now(), expected = new Date(T).toISOString().replace("T", " ").slice(0, 23);
    const w = (stmts) => req(members[0], "/db/request?transaction&norwtime&norwrandom&level=strong", stmts).then((j) => j.results);
    await w([["CREATE TABLE IF NOT EXISTS _rq_pin_probe(id INTEGER PRIMARY KEY, at TEXT, r TEXT)"]]);
    const refused = await w([["INSERT INTO _rq_pin_probe(at) VALUES (strftime('%Y-%m-%d %H:%M:%f','now'))"]]);
    check(refused.some((x) => /without rq_pin/.test(x.error ?? "")), `unpinned clock write refused: ${refused.map((x) => x.error).filter(Boolean)[0] ?? "NOT refused"}`);
    const pinned = await w([["SELECT rq_pin(?, ?)", T, key], ["INSERT INTO _rq_pin_probe(at, r) VALUES (strftime('%Y-%m-%d %H:%M:%f','now'), hex(randomblob(16)))"]]);
    check(pinned[0]?.values?.[0]?.[0] === 1 && !pinned[1]?.error, `pinned probe write applied (rq_pin returned ${pinned[0]?.values?.[0]?.[0]}${pinned[1]?.error ? `, ${pinned[1].error}` : ""})`);
    const id = pinned[1]?.last_insert_id;
    let rows = [];
    for (let i = 0; i < 20; i++) { // followers apply the entry shortly after the leader commits
      rows = await Promise.all(members.map((m) => local(m, `SELECT at, r FROM _rq_pin_probe WHERE id = ${Number(id)}`).then((r) => JSON.stringify(r.values?.[0] ?? null))));
      if (rows.every((x) => x !== "null")) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const at = rows.map((x) => JSON.parse(x)?.[0]);
    check(new Set(rows).size === 1 && at.every((a) => a === expected), `probe row on all members: at=${at.join("|")} expected=${expected}, identical randomblob=${new Set(rows).size === 1}`);
    await w([["DROP TABLE _rq_pin_probe"]]);
  } catch (e) { check(false, `cluster probe: ${e.message}`); }
}
console.log(failures ? `${failures} FAILED` : "all members verified");
process.exit(failures ? 1 : 0);
