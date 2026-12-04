"""D1 <-> rqlite cutover copy and verify tool (stdlib only).

Run with: python -I k3s/cutover/cutover.py <command> ...  (see RUNBOOK.md)

Forward:  d1-export -> build -> d1-rowids -> build --rowids -> d1-counts
          -> rqlite-load -> rqlite-verify
Reverse:  rqlite-backup -> d1-sql (parts) -> d1-import (fresh D1) -> d1-export
          -> build -> d1-rowids -> build --rowids -> compare
Every command prints one JSON line with its result and elapsed seconds; a
non-zero exit means stop. Nothing here prints credentials.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shlex
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

D1_MAX_STATEMENT_BYTES = 100_000  # D1 "Statement too long" limit
CHUNK_CHARS = 20_000  # <= 80 kB per chunk even at 4 UTF-8 bytes per char
STAGE_TABLE = "_cutover_stage"  # created and dropped inside the import parts
QUERY_PART_MAX_CHARS = 24_000  # one `wrangler d1 execute --command`; Windows caps argv at 32K
# Never filter with LIKE '_cf_%': '_' is a wildcard there.
INTERNAL = "substr(name,1,7)<>'sqlite_' AND substr(name,1,4)<>'_cf_'"


def fail(msg: str) -> None:
    print(json.dumps({"ok": False, "error": msg}))
    sys.exit(1)


def out(result: dict, started: float) -> None:
    result.setdefault("ok", True)
    result["elapsed_s"] = round(time.monotonic() - started, 2)
    print(json.dumps(result))


def write_new(path: str, text: str) -> None:
    if os.path.exists(path):
        fail(f"{path} exists; refusing to overwrite")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)


# ---------- SQLite helpers ----------

def ident(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def tables(conn: sqlite3.Connection) -> dict[str, dict]:
    """Copyable tables -> {rowid: has a real rowid not aliased by INTEGER PRIMARY KEY,
    wr: WITHOUT ROWID, pk: primary-key columns}. Fails on virtual tables."""
    res = {}
    for name, typ, wr in conn.execute("SELECT name, type, wr FROM pragma_table_list "
                                      f"WHERE schema='main' AND {INTERNAL}"):
        if typ == "virtual":
            fail(f"virtual table {name}: not supported (D1 cannot export it); see RUNBOOK")
        if typ != "table":
            continue
        info = conn.execute(f"SELECT name, type, pk FROM pragma_table_info({sql_literal(name)})").fetchall()
        pk = [n for n, _, p in sorted(info, key=lambda r: r[2]) if p > 0]
        alias = len(pk) == 1 and next(t for n, t, p in info if n == pk[0]).upper() == "INTEGER"
        res[name] = {"wr": bool(wr), "pk": pk, "rowid": not wr and not alias}
    return dict(sorted(res.items()))


def visible_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    # hidden=0 skips generated columns, which cannot be INSERTed.
    return [r[1] for r in conn.execute(f"SELECT * FROM pragma_table_xinfo({sql_literal(table)})") if r[6] == 0]


def row_select(conn: sqlite3.Connection, name: str, meta: dict) -> str:
    """Deterministic full-row query: rowid first for rowid tables, unique sort key."""
    if meta["wr"]:
        return f"SELECT * FROM {ident(name)} ORDER BY " + ",".join(ident(c) for c in meta["pk"])
    return f"SELECT rowid, * FROM {ident(name)} ORDER BY rowid"


def checksum(path: str) -> dict:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        if conn.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            fail(f"integrity_check failed: {path}")
        schema = hashlib.sha256()
        for row in conn.execute("SELECT type, name, tbl_name, sql FROM sqlite_master "
                                f"WHERE substr(name,1,17)<>'sqlite_autoindex_' AND substr(name,1,4)<>'_cf_' "
                                "ORDER BY type, name"):
            schema.update(repr(row).encode())
        result = {}
        for name, meta in tables(conn).items():
            h, n = hashlib.sha256(), 0
            for row in conn.execute(row_select(conn, name, meta)):
                h.update(repr(row).encode())  # repr keeps the storage class (1 vs 1.0 vs '1')
                n += 1
            t = {"rows": n, "sha256": h.hexdigest()}
            if meta["rowid"]:
                t["max_rowid"], t["sum_rowid"] = conn.execute(
                    f"SELECT ifnull(max(rowid),0), ifnull(sum(rowid),0) FROM {ident(name)}").fetchone()
            result[name] = t
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone():
            seq = sorted(conn.execute("SELECT name, seq FROM sqlite_sequence").fetchall())
            result["sqlite_sequence"] = {"rows": len(seq), "sha256": hashlib.sha256(repr(seq).encode()).hexdigest()}
        return {"schema_sha256": schema.hexdigest(), "tables": result,
                "fk_violations": len(conn.execute("PRAGMA foreign_key_check").fetchall())}
    finally:
        conn.close()


def load_manifest(path: str) -> dict:
    if path.endswith(".json"):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return checksum(path)


def diff_manifests(a: dict, b: dict) -> list[str]:
    diffs = []
    if a["schema_sha256"] != b["schema_sha256"]:
        diffs.append("schema differs")
    for name in sorted(set(a["tables"]) | set(b["tables"])):
        ta, tb = a["tables"].get(name), b["tables"].get(name)
        if ta != tb:
            diffs.append(f"{name}: {ta and ta['rows']} rows -> {tb and tb['rows']} rows"
                         + ("" if not (ta and tb) or ta["rows"] != tb["rows"] else " (content or rowid)"))
    return diffs


def split_statements(text: str):
    buf = []
    for line in text.splitlines(keepends=True):
        buf.append(line)
        stmt = "".join(buf)
        if sqlite3.complete_statement(stmt):
            yield stmt.strip()
            buf = []
    if "".join(buf).strip():
        fail("dump ends with an incomplete statement (truncated export?)")


def sql_literal(v) -> str:
    """Exact SQL literal. Not SQLite quote(): that truncates TEXT at an embedded NUL."""
    if v is None:
        return "NULL"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, float):
        return repr(v) if v == v and abs(v) != float("inf") else ("9e999" if v > 0 else "-9e999")
    if isinstance(v, bytes):
        return f"X'{v.hex()}'"
    if "\x00" in v:
        return f"CAST(X'{v.encode('utf-8').hex()}' AS TEXT)"
    return "'" + v.replace("'", "''") + "'"


# ---------- build (D1 export -> SQLite) ----------

def cmd_build(a) -> None:
    """D1 export (.sql) -> fresh SQLite file + manifest. Triggers are created last so they
    never fire on copied rows. --rowids restores rowids that D1's export renumbers."""
    t0 = time.monotonic()
    if os.path.exists(a.out):
        fail(f"{a.out} exists; refusing to overwrite")
    with open(a.dump, encoding="utf-8") as f:
        text = f.read()
    conn = sqlite3.connect(a.out, isolation_level=None)
    deferred, count = [], 0
    conn.execute("PRAGMA foreign_keys=OFF")
    conn.execute("BEGIN")
    for stmt in split_statements(text):
        head = stmt[:40].upper()
        if head.startswith("PRAGMA DEFER_FOREIGN_KEYS"):
            continue
        if head.startswith(("BEGIN", "COMMIT")):
            fail("dump contains its own transaction control; not a D1 export")
        if head.startswith("CREATE VIRTUAL TABLE"):
            fail("virtual table in dump; not supported, see RUNBOOK")
        if head.startswith("CREATE TRIGGER"):
            deferred.append(stmt)
            continue
        conn.execute(stmt)
        count += 1
    remapped = restore_rowids(conn, a.rowids) if a.rowids else 0
    for stmt in deferred:
        conn.execute(stmt)
    conn.execute("COMMIT")
    conn.close()
    manifest = checksum(a.out)
    with open(a.out + ".manifest.json", "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1, sort_keys=True)
    out({"built": a.out, "statements": count, "triggers": len(deferred), "rowid_tables_restored": remapped,
         "tables": len(manifest["tables"]),
         "rows": sum(t["rows"] for t in manifest["tables"].values()),
         "fk_violations": manifest["fk_violations"], "bytes": os.path.getsize(a.out)}, t0)
    if manifest["fk_violations"]:
        sys.exit(1)  # the source has dangling references: resolve before copying


def restore_rowids(conn: sqlite3.Connection, path: str) -> int:
    """Give each row of a renumbered table its live D1 rowid. The export lists rows in
    rowid order, so the i-th copied row is the i-th live row; every row's content is
    checked against live D1 before its rowid is replaced."""
    with open(path, encoding="utf-8") as f:
        live = json.load(f)["tables"]
    for name, rows in live.items():
        copy = conn.execute(f"SELECT rowid, {quoted_row(conn, name)} FROM {ident(name)} "
                            "ORDER BY rowid").fetchall()
        if len(copy) != len(rows):
            fail(f"{name}: copy has {len(copy)} rows, live D1 had {len(rows)}")
        for (old, q_copy), (_, q_live) in zip(copy, rows):
            if q_copy != q_live:
                fail(f"{name}: row order or content differs from live D1 at copy rowid {old}")
        conn.execute(f"UPDATE {ident(name)} SET rowid = -rowid")
        conn.executemany(f"UPDATE {ident(name)} SET rowid = ? WHERE rowid = ?",
                         [(r, -old) for (old, _), (r, _) in zip(copy, rows)])
    return len(live)


def quoted_row(conn: sqlite3.Connection, name: str) -> str:
    """SQL for one comparable text per row, evaluated the same way in D1 and locally.
    quote() and printf('%!.17g') of a REAL differ by SQLite version (D1 vs 3.50), so REALs
    use 15 significant digits, which matched on both. Only aligns rows; checksums are exact."""
    return "||','||".join(
        f"CASE typeof({ident(c)}) WHEN 'real' THEN printf('%.14e',{ident(c)}) ELSE quote({ident(c)}) END"
        for c in visible_columns(conn, name))


def cmd_checksum(a) -> None:
    t0 = time.monotonic()
    m = checksum(a.db)
    if a.out:
        write_new(a.out, json.dumps(m, indent=1, sort_keys=True))
    out({"db": a.db, "schema_sha256": m["schema_sha256"], "tables": len(m["tables"]),
         "rows": sum(t["rows"] for t in m["tables"].values())}, t0)


def cmd_compare(a) -> None:
    t0 = time.monotonic()
    diffs = diff_manifests(load_manifest(a.a), load_manifest(a.b))
    out({"ok": not diffs, "a": a.a, "b": a.b, "differences": diffs}, t0)
    if diffs and not a.report_only:
        sys.exit(1)


# ---------- wrangler (D1) ----------

def guard_db(a) -> None:
    if "staging" not in a.db and not a.production_go:
        fail(f"{a.db} is not a staging database. Production needs --production-go "
             "'<who approved, when>' recorded from Beau's explicit go.")


def wrangler_cmd(spec: str) -> list[str]:
    """'node <path>/wrangler.js', paths may be quoted. A .cmd/.bat runs through cmd.exe,
    which re-parses --command SQL (client data): '&' or '%VAR%' would execute or expand."""
    cmd = [t.strip('"') for t in shlex.split(spec, posix=False)]
    if not cmd or cmd[0].lower().endswith((".cmd", ".bat")) or (
            os.name == "nt" and cmd[0].lower() in ("npx", "npm", "wrangler")):
        fail("--wrangler must run node directly: 'node <path>/wrangler.js' (no .cmd/.bat shims)")
    return cmd


def wrangler(a, *args: str) -> str:
    cmd = wrangler_cmd(a.wrangler) + ["d1", *args, a.db, "--config", a.config,
                                "--local" if a.local else "--remote"]
    env = dict(os.environ, CI="1")  # non-interactive
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", env=env)
    except FileNotFoundError:
        fail(f"cannot run {cmd[0]}; pass --wrangler 'node <path>/wrangler.js'")
    if r.returncode != 0:
        fail(f"wrangler d1 {args[0]} failed: {(r.stderr or r.stdout)[-800:]}")
    return r.stdout


def d1_query(a, sql: str) -> list[dict]:
    raw = wrangler(a, "execute", "--json", "--command", sql)
    data = json.loads(raw[raw.index("["):])
    return [row for part in data for row in part.get("results", [])]


def d1_batched(a, queries: list[str]) -> list[dict]:
    rows, batch = [], []
    for q in queries + [None]:  # Windows caps a command line at 32K chars
        if q is None or sum(map(len, batch)) + len(q) > 24_000:
            if batch:
                rows += d1_query(a, ";".join(batch))
            batch = []
        if q is not None:
            batch.append(q)
    return rows


def cmd_d1_export(a) -> None:
    t0 = time.monotonic()
    guard_db(a)
    if os.path.exists(a.out):
        fail(f"{a.out} exists; refusing to overwrite")
    vt = d1_query(a, "SELECT name FROM sqlite_master WHERE sql LIKE 'CREATE VIRTUAL TABLE%'")
    if vt:
        fail(f"virtual tables present {[r['name'] for r in vt]}: D1 cannot export them; see RUNBOOK")
    wrangler(a, "export", "--output", a.out, "--skip-confirmation")
    with open(a.out, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    out({"db": a.db, "out": a.out, "bytes": os.path.getsize(a.out), "sha256": digest}, t0)


def rowid_stats_sql(conn: sqlite3.Connection, n: str) -> str:
    """count, max, sum of rowid, and rowid weighted by row length (catches a reshuffle)."""
    return (f"count(*) AS c, ifnull(max(rowid),0) AS m, ifnull(sum(rowid),0) AS s, "
            f"ifnull(sum((rowid % 1000003) * length({quoted_row(conn, n)})),0) AS w FROM {ident(n)}")


def live_rowid_stats(a, conn: sqlite3.Connection, names: list[str]) -> dict:
    q = [f"SELECT {sql_literal(n)} AS t, {rowid_stats_sql(conn, n)}" for n in names]
    return {r["t"]: (r["c"], r["m"], r["s"], r["w"]) for r in d1_batched(a, q)}


def cmd_d1_rowids(a) -> None:
    """For tables with a real rowid, find those whose live D1 rowids differ from the
    copy built from the export, and save their live rowids and row literals."""
    t0 = time.monotonic()
    guard_db(a)
    conn = sqlite3.connect(f"file:{a.copy}?mode=ro", uri=True)
    meta = tables(conn)
    names = [n for n, m in meta.items() if m["rowid"]]
    live = live_rowid_stats(a, conn, names)
    differ = [n for n in names if live[n] != conn.execute(f"SELECT {rowid_stats_sql(conn, n)}").fetchone()]
    saved = {}
    for n in differ:
        saved[n] = [[r["r"], r["q"]] for r in d1_query(
            a, f"SELECT rowid AS r, {quoted_row(conn, n)} AS q FROM {ident(n)} ORDER BY rowid")]
    write_new(a.out, json.dumps({"db": a.db, "tables": saved}))
    out({"db": a.db, "rowid_tables": len(names), "renumbered_by_export": differ}, t0)


def cmd_d1_counts(a) -> None:
    """Independent live D1 row counts (and rowid count/max/sum) compared to a manifest."""
    t0 = time.monotonic()
    guard_db(a)
    names = [r["name"] for r in d1_query(
        a, f"SELECT name FROM sqlite_master WHERE type='table' AND {INTERNAL} "
           "AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'")]
    counts = {r["t"]: r["c"] for r in d1_batched(
        a, [f"SELECT {sql_literal(n)} AS t, count(*) AS c FROM {ident(n)}" for n in names])}
    diffs = []
    if a.expect:
        m = load_manifest(a.expect)["tables"]
        expect = {k: v["rows"] for k, v in m.items() if k != "sqlite_sequence"}
        diffs = [f"{k}: d1={counts.get(k)} copy={expect.get(k)}"
                 for k in sorted(set(counts) | set(expect)) if counts.get(k) != expect.get(k)]
        rowid_tables = [k for k, v in m.items() if "max_rowid" in v]
        copy = sqlite3.connect(f"file:{a.expect.removesuffix('.manifest.json')}?mode=ro", uri=True)
        live = live_rowid_stats(a, copy, rowid_tables)
        diffs += [f"{k}: rowids differ (renumbered? run d1-rowids)" for k in rowid_tables
                  if live[k] != copy.execute(f"SELECT {rowid_stats_sql(copy, k)}").fetchone()]
    out({"ok": not diffs, "db": a.db, "tables": len(counts), "rows": sum(counts.values()),
         "differences": diffs}, t0)
    if diffs:
        sys.exit(1)


def cmd_d1_import(a) -> None:
    """Import d1-sql parts, in order, into an EMPTY D1. Each part is applied atomically;
    a failed later part leaves a partial DB: delete it, create a fresh one, retry."""
    t0 = time.monotonic()
    guard_db(a)
    if d1_query(a, f"SELECT name FROM sqlite_master WHERE type='table' AND {INTERNAL}"):
        fail(f"{a.db} is not empty; rollback imports go into a fresh D1 database only")
    with open(a.parts, encoding="utf-8") as f:
        parts = [os.path.join(os.path.dirname(a.parts), p) for p in json.load(f)["parts"]]
    done = []
    for part in parts:
        if part.endswith(".query.sql"):  # mutually referencing rows: one transaction
            with open(part, encoding="utf-8") as f:
                wrangler(a, "execute", "--command", f.read())
        else:
            wrangler(a, "execute", "--file", part, "--yes")
        done.append(os.path.basename(part))
    out({"db": a.db, "imported": done}, t0)


# ---------- reverse: SQLite -> D1 import SQL ----------

def stage_text(sid: int, v: str) -> list[str]:
    """Build one oversized TEXT value in an unconstrained helper row, chunk by chunk, so
    the real INSERT stays small and CHECK constraints see the whole value once."""
    lines = [f"INSERT INTO {STAGE_TABLE}(id, v) VALUES({sid}, '');"]
    for i in range(0, len(v), CHUNK_CHARS):
        lines.append(f"UPDATE {STAGE_TABLE} SET v = v || {sql_literal(v[i:i + CHUNK_CHARS])} WHERE id={sid};")
    return lines


def fk_groups(conn: sqlite3.Connection, names: list[str]) -> list[tuple[list[str], bool]]:
    """Tables in FK order: ([tables], cyclic). Acyclic tables come one by one with parents
    first, so every statement satisfies its FKs on its own. A cycle or self-reference
    comes as one group that must load inside a single transaction."""
    graph = {n: {r[0] for r in conn.execute(f"SELECT \"table\" FROM pragma_foreign_key_list({sql_literal(n)})")}
             & set(names) for n in names}
    index, low, stack, on, comps = {}, {}, [], set(), []

    def visit(v):  # Tarjan's strongly connected components (yields children before parents)
        index[v] = low[v] = len(index)
        stack.append(v); on.add(v)
        for w in sorted(graph[v]):
            if w not in index:
                visit(w); low[v] = min(low[v], low[w])
            elif w in on:
                low[v] = min(low[v], index[w])
        if low[v] == index[v]:
            comp = []
            while True:
                w = stack.pop(); on.discard(w); comp.append(w)
                if w == v:
                    break
            comps.append(sorted(comp))

    sys.setrecursionlimit(max(10_000, 4 * len(names)))
    for n in names:
        if n not in index:
            visit(n)
    # Tarjan emits a component after everything it references: that is parents first.
    return [(c, len(c) > 1 or c[0] in graph[c[0]]) for c in comps]


def table_rows(conn: sqlite3.Connection, name: str, meta: dict) -> list[tuple]:
    """Insertable rows: (rowid,) + visible columns, in rowid or primary-key order."""
    cols = ",".join(ident(c) for c in visible_columns(conn, name))
    order = ",".join(map(ident, meta["pk"])) if meta["wr"] else "rowid"
    return conn.execute(f"SELECT {'rowid,' if meta['rowid'] else ''}{cols} FROM {ident(name)} "
                        f"ORDER BY {order}").fetchall()


def order_cyclic_rows(conn, group: list[str], meta: dict):
    """Order the rows of an FK cycle (or self-referencing table) so each row follows the
    rows it references. Returns (before, cycle, after): `cycle` holds only rows that
    reference each other, directly or through others."""
    rows, colpos = [], {}
    for name in group:
        cols = visible_columns(conn, name)
        colpos[name] = {c: i + (1 if meta[name]["rowid"] else 0) for i, c in enumerate(cols)}
        rows += [(name, r) for r in table_rows(conn, name, meta[name])]
    fks = {}  # child -> [(parent, from-cols, to-cols)]
    for name in group:
        by_id = {}
        for fid, _, parent, frm, to in conn.execute(
                f'SELECT id, seq, "table", "from", "to" FROM pragma_foreign_key_list({sql_literal(name)}) ORDER BY id, seq'):
            if parent in group:
                by_id.setdefault(fid, (parent, [], []))
                by_id[fid][1].append(frm)
                by_id[fid][2].append(to if to is not None else meta[parent]["pk"][len(by_id[fid][2])])
        fks[name] = list(by_id.values())
    keys = {}  # (parent, to-cols) -> {values: row index}
    for i, (name, r) in enumerate(rows):
        for child in group:
            for parent, _, to in fks[child]:
                if parent == name and all(c in colpos[name] for c in to):
                    keys.setdefault((parent, tuple(to)), {})[tuple(r[colpos[name][c]] for c in to)] = i
    deps = []
    for name, r in rows:
        d = set()
        for parent, frm, to in fks[name]:
            if not all(c in colpos[name] for c in frm):
                continue
            vals = tuple(r[colpos[name][c]] for c in frm)
            if None not in vals and (parent, tuple(to)) in keys and vals in keys[(parent, tuple(to))]:
                d.add(keys[(parent, tuple(to))][vals])
        deps.append(d)

    def kahn(done: set) -> list[int]:
        # shortcut: quadratic passes; fine for the few hundred rows in staging's cycles,
        # revisit if the production dry run shows tens of thousands.
        order, progress = [], True
        while progress:
            progress = False
            for i in range(len(rows)):
                if i not in done and deps[i] - {i} <= done:  # a row may reference itself
                    done.add(i); order.append(i); progress = True
        return order

    done: set = set()
    before = kahn(done)
    rest = {i for i in range(len(rows)) if i not in done}
    peeled = True
    while peeled:  # drop rows that only depend on the cycle: they load after it
        peeled = False
        for i in sorted(rest):
            if not any(i in deps[j] for j in rest if j != i):
                rest.discard(i); peeled = True
    cycle = sorted(rest)
    done |= rest
    after = kahn(done)
    pick = lambda idx: [rows[i] for i in idx]
    return pick(before), pick(cycle), pick(after)


def cmd_d1_sql(a) -> None:
    """SQLite file (rqlite backup) -> numbered SQL parts for D1.

    Remote D1's file import splits work into several transactions and does not reliably
    honor PRAGMA defer_foreign_keys (rehearsal), so every row is placed after the rows
    it references: tables in FK order, and rows within an FK cycle ordered row by row.
    Only rows that reference each other go to a `.query.sql` part, run as one
    `--command` batch (one transaction, deferral honored). Last part: sqlite_sequence,
    triggers, views. Rows keep their rowid; generated columns are skipped; TEXT that
    would break D1's 100 kB statement cap is built in a helper table in chunks."""
    t0 = time.monotonic()
    conn = sqlite3.connect(f"file:{a.db}?mode=ro", uri=True)
    meta = tables(conn)
    if STAGE_TABLE in meta:
        fail(f"source already has {STAGE_TABLE}")
    master = conn.execute(f"SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL "
                          f"AND {INTERNAL} ORDER BY rowid").fetchall()
    parts: list[list[str]] = [["PRAGMA defer_foreign_keys=TRUE;"]]
    parts[0] += [f"{sql};" for typ, name, _, sql in master if typ == "table" and name in meta]
    # Unique indexes must exist before rows: an FK whose parent key is only a UNIQUE
    # INDEX fails with "foreign key mismatch" otherwise.
    parts[0] += [f"{sql};" for typ, _, tbl, sql in master if typ == "index" and tbl in meta]
    parts[0].append(f"CREATE TABLE {STAGE_TABLE}(id INTEGER PRIMARY KEY, v TEXT NOT NULL);")
    rows = staged = 0
    query_parts = []

    def emit(target: list[str], name: str, row: tuple) -> None:
        nonlocal rows, staged
        cols = visible_columns(conn, name)
        collist = ",".join((["rowid"] if meta[name]["rowid"] else []) + [ident(c) for c in cols])
        vals = [sql_literal(v) for v in row]
        if len(f"INSERT INTO {ident(name)} ({collist}) VALUES({','.join(vals)});".encode()) > D1_MAX_STATEMENT_BYTES:
            for i, v in enumerate(row):
                if isinstance(v, str) and len(v) > CHUNK_CHARS:
                    staged += 1
                    target += stage_text(staged, v)
                    vals[i] = f"(SELECT v FROM {STAGE_TABLE} WHERE id={staged})"
        target.append(f"INSERT INTO {ident(name)} ({collist}) VALUES({','.join(vals)});")
        rows += 1

    for group, cyclic in fk_groups(conn, list(meta)):
        if not cyclic:
            for row in table_rows(conn, group[0], meta[group[0]]):
                emit(parts[-1], group[0], row)
            continue
        before, cycle, after = order_cyclic_rows(conn, group, meta)
        for name, row in before:
            emit(parts[-1], name, row)
        if cycle:
            # Rows that reference each other: one query batch, which D1 runs as a single
            # transaction honoring defer_foreign_keys. Its file import API does not
            # reliably (rehearsal: cycle part -> FOREIGN KEY constraint failed).
            parts.append(["PRAGMA defer_foreign_keys=TRUE;"])
            query_parts.append(parts[-1])
            for name, row in cycle:
                emit(parts[-1], name, row)
            parts.append([])
        for name, row in after:
            emit(parts[-1], name, row)
    last = [f"DROP TABLE {STAGE_TABLE};"]
    parts.append(last)
    if conn.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone():
        last.append("DELETE FROM sqlite_sequence;")
        last += [f"INSERT INTO sqlite_sequence (name, seq) VALUES({sql_literal(n)},{s});"
                 for n, s in conn.execute("SELECT name, seq FROM sqlite_sequence")]
    last += [f"{sql};" for typ, name, tbl, sql in master if typ in ("view", "trigger")]
    parts = [p for p in parts if p]
    too_long = [l[:80] for p in parts for l in p if len(l.encode()) > D1_MAX_STATEMENT_BYTES]
    if too_long:
        # shortcut: only TEXT values are staged; an oversized BLOB still stops here.
        fail(f"{len(too_long)} statements exceed D1's 100 kB limit, first: {too_long[0]}")
    files = []
    for i, p in enumerate(parts, 1):
        query = any(p is q for q in query_parts)
        files.append(f"{a.out}.{i:03d}{'.query' if query else ''}.sql")
        text = "\n".join(p) + "\n"
        if query and len(text) > QUERY_PART_MAX_CHARS:
            fail(f"{files[-1]}: {len(text)} chars of mutually referencing rows exceed one "
                 f"--command ({QUERY_PART_MAX_CHARS}); split it by hand, see RUNBOOK")
        write_new(files[-1], text)
    write_new(f"{a.out}.parts.json", json.dumps({"parts": [os.path.basename(f) for f in files]}))
    out({"db": a.db, "parts": files, "parts_list": f"{a.out}.parts.json", "rows": rows, "staged_values": staged,
         "query_parts": [os.path.basename(f) for f in files if f.endswith(".query.sql")],
         "bytes": sum(os.path.getsize(f) for f in files)}, t0)


# ---------- rqlite ----------

def http(url: str, data: bytes | None = None, ctype: str | None = None, timeout: int = 600) -> bytes:
    req = urllib.request.Request(url, data=data, method="POST" if data is not None else "GET")
    if ctype:
        req.add_header("Content-Type", ctype)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def rqlite_tables(url: str) -> list[str]:
    q = urllib.parse.quote(f"SELECT name FROM sqlite_master WHERE type='table' AND {INTERNAL}")
    res = json.loads(http(f"{url}/db/query?level=linearizable&q={q}"))["results"][0]
    if "error" in res:
        fail(f"rqlite query failed: {res['error']}")
    return [v[0] for v in res.get("values", [])]


def cmd_rqlite_load(a) -> None:
    t0 = time.monotonic()
    url = a.url.rstrip("/")
    if rqlite_tables(url) and not a.replace:
        fail("rqlite already holds tables; pass --replace only for a planned re-copy")
    with open(a.db, "rb") as f:
        body = f.read()
    res = json.loads(http(f"{url}/db/load", body, "application/octet-stream") or b"{}")
    if any("error" in r for r in res.get("results", [])):
        fail(f"load failed: {res}")
    out({"url": url, "loaded": a.db, "bytes": len(body)}, t0)


def fetch_backup(url: str, path: str, noleader: bool) -> None:
    # A stream error arrives as an HTTP trailer urllib ignores; checksum() runs
    # integrity_check on every backup, which rejects a truncated file.
    with open(path, "wb") as f:
        f.write(http(f"{url}/db/backup?fmt=delete" + ("&noleader" if noleader else "")))


def cmd_rqlite_verify(a) -> None:
    """Pull each node's own copy (noleader) and checksum it locally against the source.
    The node list must be exactly the cluster's voters, so no node is skipped."""
    t0 = time.monotonic()
    urls = [u.rstrip("/") for u in a.nodes.split(",")]
    voters = [n for n in json.loads(http(f"{urls[0]}/nodes")).values() if n.get("voter")]
    reached = sorted(str(json.loads(http(f"{u}/status"))["store"]["node_id"]) for u in urls)
    if reached != sorted(str(n["id"]) for n in voters) or not all(n.get("reachable") for n in voters):
        fail(f"--nodes reach node ids {reached}; must be each of the {len(voters)} reachable voters once")
    expect = load_manifest(a.expect)
    results = {}
    with tempfile.TemporaryDirectory() as tmp:
        for i, url in enumerate(urls):
            diffs = ["not checked"]
            for attempt in range(max(1, a.retries)):  # followers may lag the leader briefly
                path = os.path.join(tmp, f"node{i}-{attempt}.sqlite")
                fetch_backup(url, path, noleader=True)
                diffs = diff_manifests(expect, checksum(path))
                if not diffs:
                    break
                time.sleep(2)
            results[url] = diffs or "match"
    ok = all(v == "match" for v in results.values())
    out({"ok": ok, "nodes": results}, t0)
    if not ok:
        sys.exit(1)


def cmd_rqlite_backup(a) -> None:
    t0 = time.monotonic()
    if os.path.exists(a.out):
        fail(f"{a.out} exists; refusing to overwrite")
    fetch_backup(a.url.rstrip("/"), a.out, noleader=False)
    m = checksum(a.out)
    write_new(a.out + ".manifest.json", json.dumps(m, indent=1, sort_keys=True))
    out({"out": a.out, "bytes": os.path.getsize(a.out), "tables": len(m["tables"]),
         "rows": sum(t["rows"] for t in m["tables"].values())}, t0)


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)

    def d1(name, fn, help_):
        s = sub.add_parser(name, help=help_)
        s.add_argument("--db", required=True, help="D1 database name")
        s.add_argument("--config", required=True, help="wrangler config that binds --db")
        s.add_argument("--local", action="store_true", help="local (Miniflare) D1 instead of remote")
        s.add_argument("--wrangler", required=True,
                       help="'node <path>/wrangler.js' (never a .cmd/.bat shim)")
        s.add_argument("--production-go", default="", help="record of Beau's go; required for non-staging DBs")
        s.set_defaults(fn=fn)
        return s

    s = d1("d1-export", cmd_d1_export, "export a D1 database to SQL (refuses virtual tables)")
    s.add_argument("--out", required=True)
    s = d1("d1-rowids", cmd_d1_rowids, "save live rowids of tables the export renumbered")
    s.add_argument("--copy", required=True, help="SQLite built from this D1's export")
    s.add_argument("--out", required=True)
    s = d1("d1-counts", cmd_d1_counts, "live per-table row counts and rowids vs a manifest")
    s.add_argument("--expect")
    s = d1("d1-import", cmd_d1_import, "import d1-sql parts, in order, into an EMPTY D1")
    s.add_argument("--parts", required=True, help="<prefix>.parts.json written by d1-sql")

    s = sub.add_parser("build", help="D1 export SQL -> SQLite file + manifest")
    s.add_argument("dump"); s.add_argument("out")
    s.add_argument("--rowids", help="d1-rowids output for this export")
    s.set_defaults(fn=cmd_build)
    s = sub.add_parser("checksum", help="per-table row counts and SHA-256 of a SQLite file")
    s.add_argument("db"); s.add_argument("--out")
    s.set_defaults(fn=cmd_checksum)
    s = sub.add_parser("compare", help="compare two SQLite files or manifests")
    s.add_argument("a"); s.add_argument("b")
    s.add_argument("--report-only", action="store_true", help="list differences, exit 0")
    s.set_defaults(fn=cmd_compare)
    s = sub.add_parser("d1-sql", help="SQLite file -> numbered D1-importable SQL parts")
    s.add_argument("db"); s.add_argument("out", help="output prefix; writes <out>.001.sql ...")
    s.set_defaults(fn=cmd_d1_sql)
    s = sub.add_parser("rqlite-load", help="load a SQLite file into an rqlite cluster")
    s.add_argument("db"); s.add_argument("--url", required=True)
    s.add_argument("--replace", action="store_true")
    s.set_defaults(fn=cmd_rqlite_load)
    s = sub.add_parser("rqlite-verify", help="checksum every voter's copy against a manifest")
    s.add_argument("--nodes", required=True, help="comma-separated node URLs, every voter once")
    s.add_argument("--expect", required=True)
    s.add_argument("--retries", type=int, default=5)
    s.set_defaults(fn=cmd_rqlite_verify)
    s = sub.add_parser("rqlite-backup", help="consistent SQLite backup from the leader + manifest")
    s.add_argument("--url", required=True); s.add_argument("--out", required=True)
    s.set_defaults(fn=cmd_rqlite_backup)

    a = p.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
