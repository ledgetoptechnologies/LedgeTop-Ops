// Proves rq_pin is loaded and in force on every member of each rqlite cluster (an unauthenticated /status proves
// nothing). Fails closed: no cluster, a cluster that is not exactly 3 distinct member URLs, a URL given twice, two
// URLs answering as the same member, or the same cluster given twice is a failure, never a pass.
// Per member (bound to the member ID that member reports in /status): rq_pin_version()=4, SQLite 3.53.4, foreign keys
// on, read locally (level=none). Per cluster: the 3 reported IDs are exactly the cluster's 3 reachable voters, with a
// leader; an unpinned clock write is refused; a pinned write of 'now' and randomblob() is read back from every member
// with the exact pinned time and identical random bytes (rqlite replays statements, so each member computed them
// with its own rq_pin); and pinned read requests (v4: linearizable, and level=none on every member's read-only connection) see exactly
// the pinned time. Each cluster gets a probe table named for this run; finding it already present when a cluster
// starts means that cluster was already checked. The probe tables are dropped at the end.
// Usage: node verify-members.mjs <m1,m2,m3> [<m1,m2,m3> ...]   (member base URLs, one argument per cluster)
// Env: RQLITE_USER / RQLITE_PASSWORD for basic auth (never printed; the user needs query, execute and status).
// Exit 0 only if every check passes and at least one cluster was verified.
const auth = process.env.RQLITE_USER ? { authorization: `Basic ${Buffer.from(`${process.env.RQLITE_USER}:${process.env.RQLITE_PASSWORD ?? ""}`).toString("base64")}` } : {};
let failures = 0, verified = 0;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures++; return ok; };

async function req(base, path, body) {
  const res = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { ...auth, ...(body ? { "content-type": "application/json" } : {}) },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`${base}${path}: HTTP ${res.status}`);
  return res.json();
}
const local = (m, sql) => req(m, "/db/request?level=none", [sql]).then((j) => j.results[0]);

const clusters = process.argv.slice(2).map((a) => a.split(",").map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean));
check(clusters.length > 0, `clusters given: ${clusters.length}`);
const allUrls = clusters.flat();
check(new Set(allUrls).size === allUrls.length, `member URLs distinct: ${allUrls.length} given, ${new Set(allUrls).size} distinct`);
const table = `_rq_pin_probe_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const probed = []; // clusters whose probe table must be dropped

for (const members of clusters) {
  console.log(`cluster ${members.join(" ")}`);
  if (!check(members.length === 3 && new Set(members).size === 3, `exactly 3 distinct members: got ${members.length}`)) continue;
  const ids = [];
  for (const m of members) {
    try {
      const id = (await req(m, "/status")).store?.node_id;
      ids.push(id);
      const r = await local(m, "SELECT rq_pin_version(), sqlite_version(), (SELECT foreign_keys FROM pragma_foreign_keys())");
      const [v, sv, fk] = r.values?.[0] ?? [];
      check(typeof id === "string" && id && !r.error && v === 4 && sv === "3.53.4" && fk === 1, `${m} (member ${id}): rq_pin_version=${v} sqlite=${sv} fk=${fk}${r.error ? ` (${r.error})` : ""}`);
    } catch (e) { ids.push(undefined); check(false, `${m}: ${e.message}`); }
  }
  if (!check(ids.every(Boolean) && new Set(ids).size === 3, `3 distinct member IDs: ${ids.join(", ")}`)) continue;
  try {
    const nodes = await req(members[0], "/nodes?ver=2");
    const list = nodes.nodes ?? Object.values(nodes);
    const voters = list.filter((n) => n.voter && n.reachable).map((n) => n.id).sort();
    check(voters.length === 3 && voters.join() === [...ids].sort().join() && list.some((n) => n.leader && n.voter && ids.includes(n.id)),
      `reachable voters [${voters.join(", ")}] = the 3 members, leader=${list.find((n) => n.leader)?.id}`);

    const seen = await local(members[0], `SELECT count(*) FROM sqlite_master WHERE name = '${table}'`);
    if (!check(seen.values?.[0]?.[0] === 0, `not already checked in this run (probe table absent)`)) continue;
    const key = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
    const T = Date.now(), expected = new Date(T).toISOString().replace("T", " ").slice(0, 23);
    const w = (stmts) => req(members[0], "/db/request?transaction&norwtime&norwrandom&level=strong", stmts).then((j) => j.results);
    await w([[`CREATE TABLE ${table}(id INTEGER PRIMARY KEY, at TEXT, r TEXT)`]]);
    probed.push(members[0]);
    const refused = await w([[`INSERT INTO ${table}(at) VALUES (strftime('%Y-%m-%d %H:%M:%f','now'))`]]);
    check(refused.some((x) => /without rq_pin/.test(x.error ?? "")), `unpinned clock write refused: ${refused.map((x) => x.error).filter(Boolean)[0] ?? "NOT refused"}`);
    const pinned = await w([["SELECT rq_pin(?, ?)", T, key], [`INSERT INTO ${table}(at, r) VALUES (strftime('%Y-%m-%d %H:%M:%f','now'), hex(randomblob(16)))`]]);
    check(pinned[0]?.values?.[0]?.[0] === 1 && !pinned[1]?.error, `pinned probe write applied (rq_pin returned ${pinned[0]?.values?.[0]?.[0]}${pinned[1]?.error ? `, ${pinned[1].error}` : ""})`);
    const id = pinned[1]?.last_insert_id;
    let rows = [];
    for (let i = 0; i < 20; i++) { // followers apply the entry shortly after the leader commits
      rows = await Promise.all(members.map((m) => local(m, `SELECT at, r FROM ${table} WHERE id = ${Number(id)}`).then((r) => JSON.stringify(r.values?.[0] ?? null))));
      if (rows.every((x) => x !== "null")) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const at = rows.map((x) => JSON.parse(x)?.[0]);
    const rowOk = check(new Set(rows).size === 1 && at.every((a) => a === expected), `probe row on members ${ids.join(", ")}: at=${at.join("|")} expected=${expected}, identical randomblob=${new Set(rows).size === 1}`);
    // v4: a pinned read request sees the pinned time. rqlite runs a linearizable one on the writable or a read-only
    // connection, so send several at once; level=none always runs on a read-only (query_only) connection: one per member.
    const pinRead = [["SELECT rq_pin(?, ?)", T, key], ["SELECT strftime('%Y-%m-%d %H:%M:%f','now')"]];
    const reads = await Promise.all([
      ...Array.from({ length: 10 }, () => req(members[0], "/db/request?transaction&norwtime&norwrandom&level=linearizable", pinRead)),
      ...members.map((m) => req(m, "/db/request?transaction&norwtime&norwrandom&level=none", pinRead)),
    ].map((p) => p.then((j) => j.results)));
    const readTimes = [...new Set(reads.map((r) => `${r[0]?.values?.[0]?.[0]}:${r[1]?.values?.[0]?.[0] ?? r[1]?.error}`))];
    if (check(readTimes.length === 1 && readTimes[0] === `1:${expected}`, `pinned reads see the pinned time: ${readTimes.join(", ")}`) && rowOk) verified++;
  } catch (e) { check(false, `cluster probe: ${e.message}`); }
}
for (const m of probed) await req(m, "/db/request?transaction&level=strong", [[`DROP TABLE IF EXISTS ${table}`]]).catch((e) => check(false, `drop probe table: ${e.message}`));
check(verified === clusters.length && verified > 0, `clusters verified: ${verified} of ${clusters.length}`);
console.log(failures ? `${failures} FAILED` : "all members verified");
process.exit(failures ? 1 : 0);
