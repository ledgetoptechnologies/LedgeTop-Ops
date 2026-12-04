"""Self-check for cutover.py edge cases: python -I k3s/cutover/test_cutover.py"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
CUT = os.path.join(HERE, "cutover.py")


def run(*args, ok=True):
    r = subprocess.run([sys.executable, "-I", CUT, *args], capture_output=True, text=True)
    res = json.loads(r.stdout.strip().splitlines()[-1])
    assert (r.returncode == 0) == ok, (args, r.stdout, r.stderr)
    return res


def d1_like_replay(parts):
    """Replay d1-sql parts as strictly as remote D1 behaved in rehearsal: FKs on, file
    parts statement by statement (no deferral), only .query.sql parts in one transaction."""
    conn = sqlite3.connect(":memory:", isolation_level=None)
    conn.execute("PRAGMA foreign_keys=ON")
    for p in parts:
        text = open(p, encoding="utf-8").read()
        if p.endswith(".query.sql"):
            conn.executescript("BEGIN;\n" + text + "COMMIT;")
        else:
            conn.executescript(text)  # autocommit per statement
    return conn


def roundtrip(src, prefix, j):
    """SQLite -> d1-sql parts -> one dump -> build; returns rebuilt path and parts."""
    res = run("d1-sql", src, j(prefix))
    with open(j(prefix + ".all.sql"), "w", encoding="utf-8") as f:
        for p in res["parts"]:
            f.write(open(p, encoding="utf-8").read())
    run("build", j(prefix + ".all.sql"), j(prefix + ".back.sqlite"))
    return j(prefix + ".back.sqlite"), res


# A D1-export-shaped dump: deferred FKs, column lists, generated column, AUTOINCREMENT,
# real/blob/int-looking-text values, and a trigger placed BEFORE the data on purpose.
DUMP = """PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE p(id INTEGER PRIMARY KEY AUTOINCREMENT, j TEXT,
  k TEXT GENERATED ALWAYS AS (json_extract(j,'$.k')) VIRTUAL);
CREATE TABLE c(id INTEGER PRIMARY KEY, p_id INTEGER REFERENCES p(id), r REAL, b BLOB, t TEXT);
CREATE TABLE audit(n INTEGER);
CREATE TRIGGER c_audit AFTER INSERT ON c BEGIN INSERT INTO audit VALUES (NEW.id); END;
INSERT INTO "c" ("id","p_id","r","b","t") VALUES(1,1,0.1,X'00ff','1');
INSERT INTO "c" ("id","p_id","r","b","t") VALUES(2,1,1.0,NULL,'multi
line;text');
INSERT INTO "p" ("id","j") VALUES(1,'{"k":"v"}');
DELETE FROM sqlite_sequence;
INSERT INTO "sqlite_sequence" ("name","seq") VALUES('p',7);
CREATE INDEX c_p ON c(p_id);
"""

with tempfile.TemporaryDirectory() as d:
    j = lambda n: os.path.join(d, n)
    open(j("dump.sql"), "w", encoding="utf-8").write(DUMP)
    b = run("build", j("dump.sql"), j("a.sqlite"))
    assert b["triggers"] == 1 and b["fk_violations"] == 0, b
    conn = sqlite3.connect(j("a.sqlite"))
    assert conn.execute("SELECT count(*) FROM audit").fetchone()[0] == 0, "trigger fired during copy"
    assert conn.execute("SELECT k FROM p").fetchone()[0] == "v"
    conn.close()

    # Reverse: parts carry no transaction control or generated columns, replay like D1,
    # and rebuild to an identical file (types, sqlite_sequence, schema).
    back, res = roundtrip(j("a.sqlite"), "a", j)
    allsql = open(j("a.all.sql"), encoding="utf-8").read()
    assert "BEGIN TRANSACTION" not in allsql and '"k"' not in allsql.split('INSERT INTO "p"')[1].split("VALUES")[0]
    assert d1_like_replay(res["parts"]).execute("SELECT count(*) FROM audit").fetchone()[0] == 0
    assert run("compare", j("a.sqlite"), back)["differences"] == []

    # A changed value with the same row count is caught as a content difference.
    conn = sqlite3.connect(back); conn.execute("UPDATE c SET r=0.1000001 WHERE id=1"); conn.commit(); conn.close()
    assert run("compare", j("a.sqlite"), back, ok=False)["differences"] == ["c: 2 rows -> 2 rows (content or rowid)"]
    # Storage class matters: integer 1 vs text '1' (BLOB column has no affinity).
    run("build", j("dump.sql"), j("c.sqlite"))
    for name, v in (("a.sqlite", 1), ("c.sqlite", "1")):
        conn = sqlite3.connect(j(name)); conn.execute("UPDATE c SET b=? WHERE id=2", (v,)); conn.commit(); conn.close()
    assert run("compare", j("a.sqlite"), j("c.sqlite"), ok=False)["differences"]

    # Rowids: a table without INTEGER PRIMARY KEY keeps its gaps through d1-sql, and the
    # checksum sees a renumbered copy. TEXT with an embedded NUL survives exactly.
    open(j("r.sql"), "w", encoding="utf-8").write(
        "CREATE TABLE r(k TEXT PRIMARY KEY, v TEXT);\n"
        "INSERT INTO r(rowid,k,v) VALUES(5,'a','x'),(9,'b',CAST(X'610062' AS TEXT));\n")
    run("build", j("r.sql"), j("r.sqlite"))
    rback, _ = roundtrip(j("r.sqlite"), "r", j)
    conn = sqlite3.connect(rback)
    assert conn.execute("SELECT rowid, v FROM r ORDER BY rowid").fetchall() == [(5, "x"), (9, "a\x00b")]
    conn.close()
    assert run("compare", j("r.sqlite"), rback)["differences"] == []
    open(j("r1.sql"), "w").write("CREATE TABLE r(k TEXT PRIMARY KEY, v TEXT);\n"
                                 "INSERT INTO r(k,v) VALUES('a','x'),('b','y');\n")
    open(j("r2.sql"), "w").write("CREATE TABLE r(k TEXT PRIMARY KEY, v TEXT);\n"
                                 "INSERT INTO r(rowid,k,v) VALUES(5,'a','x'),(9,'b','y');\n")
    run("build", j("r1.sql"), j("r1.sqlite")); run("build", j("r2.sql"), j("r2.sqlite"))
    assert run("compare", j("r1.sqlite"), j("r2.sqlite"), ok=False)["differences"]
    # build --rowids restores live rowids (as D1's export drops them), checking content.
    live = {"tables": {"r": [[5, "'a','x'"], [9, "'b','y'"]]}}
    open(j("rowids.json"), "w").write(json.dumps(live))
    run("build", j("r1.sql"), j("r3.sqlite"), "--rowids", j("rowids.json"))
    assert run("compare", j("r2.sqlite"), j("r3.sqlite"))["differences"] == []
    live["tables"]["r"][1][1] = "'b','changed'"
    open(j("rowids-bad.json"), "w").write(json.dumps(live))
    assert "differs from live" in run("build", j("r1.sql"), j("r4.sqlite"), "--rowids", j("rowids-bad.json"), ok=False)["error"]

    # FKs as D1 enforces them: a UNIQUE INDEX parent key, a child table sorting first,
    # a two-table cycle and a self-reference all replay part by part.
    open(j("fk.sql"), "w").write(
        "CREATE TABLE a_child(id INTEGER PRIMARY KEY, code TEXT REFERENCES z_parent(code));\n"
        "CREATE TABLE z_parent(id INTEGER PRIMARY KEY, code TEXT);\n"
        "CREATE UNIQUE INDEX z_parent_code ON z_parent(code);\n"
        "CREATE TABLE ca(id INTEGER PRIMARY KEY, b INTEGER NOT NULL REFERENCES cb(id));\n"
        "CREATE TABLE cb(id INTEGER PRIMARY KEY, a INTEGER NOT NULL REFERENCES ca(id));\n"
        "CREATE TABLE tree(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES tree(id));\n"
        "CREATE TABLE leaf(id INTEGER PRIMARY KEY, a INTEGER NOT NULL REFERENCES ca(id));\n"
        "INSERT INTO z_parent VALUES(1,'p');\nINSERT INTO a_child VALUES(1,'p');\n"
        "INSERT INTO ca VALUES(1,1);\nINSERT INTO cb VALUES(1,1);\nINSERT INTO leaf VALUES(1,1);\n"
        "INSERT INTO tree VALUES(1,2);\nINSERT INTO tree VALUES(2,NULL);\n")
    run("build", j("fk.sql"), j("fk.sqlite"))
    fkback, res = roundtrip(j("fk.sqlite"), "fk", j)
    # Only the ca/cb rows need one transaction; the tree rows are ordered parent first.
    assert [os.path.basename(p) for p in res["parts"] if p.endswith(".query.sql")] == ["fk.002.query.sql"], res
    # d1-import reads this list, so no glob can drop the .query.sql part.
    assert json.load(open(j("fk.parts.json")))["parts"] == [os.path.basename(p) for p in res["parts"]]
    conn = d1_like_replay(res["parts"])
    assert conn.execute("SELECT count(*) FROM leaf").fetchone()[0] == 1
    assert run("compare", j("fk.sqlite"), fkback)["differences"] == []

    # D1's 100 kB statement limit: big TEXT (here JSON under a CHECK, with quotes and
    # multi-byte chars) is staged in chunks and round-trips; a big BLOB fails loudly.
    big = '{"k":"' + ("é'x" * 60_000) + '"}'
    open(j("big.sql"), "w", encoding="utf-8").write(
        "CREATE TABLE big(id INTEGER PRIMARY KEY, j TEXT CHECK (json_valid(j)));\n"
        f"INSERT INTO big VALUES(1, '{big.replace(chr(39), chr(39) * 2)}');\n")
    run("build", j("big.sql"), j("big.sqlite"))
    bigback, res = roundtrip(j("big.sqlite"), "big", j)
    assert res["staged_values"] == 1
    assert max(len(l.encode()) for p in res["parts"] for l in open(p, encoding="utf-8")) < 100_000
    assert run("compare", j("big.sqlite"), bigback)["differences"] == []
    conn = sqlite3.connect(j("a.sqlite")); conn.execute("UPDATE c SET b=? WHERE id=2", (b"x" * 100_001,)); conn.commit(); conn.close()
    assert "100 kB" in run("d1-sql", j("a.sqlite"), j("blob"), ok=False)["error"]

    # Virtual tables are refused, not half-copied.
    open(j("v.sql"), "w").write(DUMP + "CREATE VIRTUAL TABLE f USING fts5(t);\n")
    assert "virtual table" in run("build", j("v.sql"), j("v.sqlite"), ok=False)["error"]
    conn = sqlite3.connect(j("v2.sqlite")); conn.execute("CREATE VIRTUAL TABLE f USING fts5(t)"); conn.close()
    assert "virtual table" in run("d1-sql", j("v2.sqlite"), j("v2"), ok=False)["error"]

    # Name filters are exact prefixes: 'scf_x' is copied ('_' is a LIKE wildcard).
    open(j("n.sql"), "w").write("CREATE TABLE scf_x(a);\nINSERT INTO scf_x VALUES(1);\n")
    run("build", j("n.sql"), j("n.sqlite"))
    assert "scf_x" in json.load(open(j("n.sqlite.manifest.json")))["tables"]

    # Dangling references stop the build (manifest still written for diagnosis).
    open(j("dangle.sql"), "w").write("CREATE TABLE pp(id INTEGER PRIMARY KEY);\n"
                                     "CREATE TABLE cc(id INTEGER PRIMARY KEY, p INTEGER REFERENCES pp(id));\n"
                                     "INSERT INTO cc VALUES(1, 9);\n")
    assert run("build", j("dangle.sql"), j("dangle.sqlite"), ok=False)["fk_violations"] == 1

    # INTEGER PRIMARY KEY DESC is not a rowid alias: its rowid is real, kept and checked.
    open(j("desc.sql"), "w").write("CREATE TABLE dz(x INTEGER PRIMARY KEY DESC, y TEXT);\n"
                                   "INSERT INTO dz(rowid,x,y) VALUES(7,1,'a'),(3,2,'b');\n")
    run("build", j("desc.sql"), j("desc.sqlite"))
    assert "max_rowid" in json.load(open(j("desc.sqlite.manifest.json")))["tables"]["dz"]
    dback, _ = roundtrip(j("desc.sqlite"), "desc", j)
    conn = sqlite3.connect(dback)
    assert conn.execute("SELECT rowid,x FROM dz ORDER BY rowid").fetchall() == [(3, 2), (7, 1)]
    conn.close()

    # compare refuses matching manifests whose databases have FK violations.
    for n in ("fa.sqlite", "fb.sqlite"):
        conn = sqlite3.connect(j(n))
        conn.executescript("CREATE TABLE pp(id INTEGER PRIMARY KEY);"
                           "CREATE TABLE cc(id INTEGER PRIMARY KEY, p INTEGER REFERENCES pp(id));"
                           "INSERT INTO cc VALUES(1, 9);")
        conn.close()
    assert "FK violations" in run("compare", j("fa.sqlite"), j("fb.sqlite"), ok=False)["differences"][0]

    # A NOCASE parent key: the child row ('b' -> 'A') sorts first by rowid but must load
    # after its parent 'a', as D1 matches FKs with the parent's collation.
    open(j("nc.sql"), "w").write(
        "CREATE TABLE nc(code TEXT PRIMARY KEY COLLATE NOCASE, parent TEXT REFERENCES nc(code));\n"
        "INSERT INTO nc VALUES('b','A');\nINSERT INTO nc VALUES('a',NULL);\n")
    run("build", j("nc.sql"), j("nc.sqlite"))
    ncback, res = roundtrip(j("nc.sqlite"), "nc", j)
    assert d1_like_replay(res["parts"]).execute("SELECT count(*) FROM nc").fetchone()[0] == 2
    assert run("compare", j("nc.sqlite"), ncback)["differences"] == []

    # D1 commands against a fake D1 (fake_wrangler.py, local SQLite files).
    fake = os.path.join(d, "d1"); os.mkdir(fake); os.environ["FAKE_D1_DIR"] = fake
    open(j("cfg.json"), "w").write(json.dumps({"d1_databases": [
        {"binding": "A", "database_name": "x-staging", "database_id": "11111111-1111-4111-8111-111111111111"},
        {"binding": "B", "database_name": "client-data", "database_id": "22222222-2222-4222-8222-222222222222"},
        {"binding": "C", "database_name": "y-staging", "database_id": "6ebf7514-d306-4615-ae56-ad869c874dbd"},
        {"binding": "D", "database_name": "rb-staging", "database_id": "33333333-3333-4333-8333-333333333333"}]}))
    W = ("--wrangler", f'"{sys.executable}" -I "{os.path.join(HERE, "fake_wrangler.py")}"', "--config", j("cfg.json"), "--local")
    X = ("--db", "x-staging", "--database-id", "11111111-1111-4111-8111-111111111111")

    # Exact target: production names, production ids under a staging name, a wrong id,
    # and a missing --local/--remote are all refused; so are .cmd shims.
    err = lambda *a: run("d1-export", *a, "--out", j("never.sql"), ok=False)["error"]
    assert "not a staging" in err("--db", "client-data", "--database-id", "22222222-2222-4222-8222-222222222222", *W)
    assert "not a staging" in err("--db", "y-staging", "--database-id", "6ebf7514-d306-4615-ae56-ad869c874dbd", *W)
    assert "not --database-id" in err("--db", "x-staging", "--database-id", "22222222-2222-4222-8222-222222222222", *W)
    assert "exactly one of" in err(*X, *W[:-1])
    for bad in ("npx.cmd wrangler", '"C:/Program Files/x/wrangler.CMD"'):
        assert "run node directly" in err(*X, "--wrangler", bad, *W[2:])

    # Two equal-length rows swapped across rowids: every aggregate matches, the
    # (rowid, row) readback does not.
    open(j("sw.sql"), "w").write("CREATE TABLE sw(k TEXT PRIMARY KEY, v TEXT);\n"
                                 "INSERT INTO sw(rowid,k,v) VALUES(1,'a','xx'),(2,'b','yy');\n")
    run("build", j("sw.sql"), j("sw.sqlite"))
    live = sqlite3.connect(os.path.join(fake, "x-staging.sqlite"))
    live.executescript("CREATE TABLE sw(k TEXT PRIMARY KEY, v TEXT);"
                       "INSERT INTO sw(rowid,k,v) VALUES(1,'b','yy'),(2,'a','xx');")
    live.close()
    assert run("d1-rowids", *X, *W, "--copy", j("sw.sqlite"), "--out", j("sw-rowids.json"))["renumbered_by_export"] == ["sw"]
    assert run("d1-counts", *X, *W, "--expect", j("sw.sqlite.manifest.json"), ok=False)["differences"]
    assert not os.path.exists(j("sw.sqlite.live.json"))
    # A swap is not a renumbering the export could have caused: restoring refuses it.
    assert "differs from live" in run("build", j("sw.sql"), j("swx.sqlite"), "--rowids", j("sw-rowids.json"), ok=False)["error"]
    # A pure renumbering (same order, live rowids 5 and 9) is restored, then verified live.
    live = sqlite3.connect(os.path.join(fake, "x-staging.sqlite"))
    live.executescript("DELETE FROM sw; INSERT INTO sw(rowid,k,v) VALUES(5,'a','xx'),(9,'b','yy');")
    live.close()
    run("d1-rowids", *X, *W, "--copy", j("sw.sqlite"), "--out", j("sw-rowids2.json"))
    run("build", j("sw.sql"), j("sw2.sqlite"), "--rowids", j("sw-rowids2.json"))
    assert run("d1-counts", *X, *W, "--expect", j("sw2.sqlite.manifest.json"))["ok"]

    # rqlite-load needs the exact verified bytes: no receipt, or a changed file, is refused
    # before any network call.
    nowhere = ("--url", "http://127.0.0.1:9", "--voters", "ops-1,ops-2,ops-3")
    assert "live.json missing" in run("rqlite-load", j("sw.sqlite"), *nowhere, ok=False)["error"]
    conn = sqlite3.connect(j("sw2.sqlite")); conn.execute("UPDATE sw SET v='zz' WHERE k='a'"); conn.commit(); conn.close()
    assert "not the copy" in run("rqlite-load", j("sw2.sqlite"), *nowhere, ok=False)["error"]

    # d1-import checks every part before importing any, into an empty target only.
    RB = ("--db", "rb-staging", "--database-id", "33333333-3333-4333-8333-333333333333")
    _, res = roundtrip(j("fk.sqlite"), "imp", j)
    with open(res["parts"][-1], "a", encoding="utf-8") as f:
        f.write("-- edited\n")
    assert "changed since" in run("d1-import", *RB, *W, "--parts", j("imp.parts.json"), ok=False)["error"]
    assert not os.path.exists(os.path.join(fake, "rb-staging.sqlite")) or not sqlite3.connect(
        os.path.join(fake, "rb-staging.sqlite")).execute("SELECT count(*) FROM sqlite_master").fetchone()[0]
    run("d1-sql", j("fk.sqlite"), j("imp2"))
    assert run("d1-import", *RB, *W, "--parts", j("imp2.parts.json"))["imported"]
    assert "not empty" in run("d1-import", *RB, *W, "--parts", j("imp2.parts.json"), ok=False)["error"]

print("ok")
