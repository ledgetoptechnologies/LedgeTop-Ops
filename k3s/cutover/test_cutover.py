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
    hx = lambda v: ["text", v.encode().hex().upper()]  # d1-rowids' typed row format
    live = {"tables": {"r": [[5, [hx("a"), hx("x")]], [9, [hx("b"), hx("y")]]]}}
    open(j("rowids.json"), "w").write(json.dumps(live))
    run("build", j("r1.sql"), j("r3.sqlite"), "--rowids", j("rowids.json"))
    assert run("compare", j("r2.sqlite"), j("r3.sqlite"))["differences"] == []
    live["tables"]["r"][1][1] = [hx("b"), hx("changed")]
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
    fence = {"run_id": "t1", "fenced_at": "2026-12-04T00:00:00Z", "dbs": ["x-staging"],
             "hosts_503": ["test"], "cron_deploys": ["test"], "queues_drained_at": "2026-12-04T00:00:00Z",
             "workflows_running": 0, "release_workflow_disabled": True, "hub_ref": "test"}
    open(j("fence.json"), "w").write(json.dumps(fence))
    F = ("--run-id", "t1", "--fence", j("fence.json"))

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
    assert run("d1-counts", *X, *W, "--expect", j("sw.sqlite.manifest.json"), *F, ok=False)["differences"]
    assert not os.path.exists(j("sw.sqlite.live.json"))
    # A swap is not a renumbering the export could have caused: restoring refuses it.
    assert "differs from live" in run("build", j("sw.sql"), j("swx.sqlite"), "--rowids", j("sw-rowids.json"), ok=False)["error"]
    # A pure renumbering (same order, live rowids 5 and 9) is restored, then verified live.
    live = sqlite3.connect(os.path.join(fake, "x-staging.sqlite"))
    live.executescript("DELETE FROM sw; INSERT INTO sw(rowid,k,v) VALUES(5,'a','xx'),(9,'b','yy');")
    live.close()
    run("d1-rowids", *X, *W, "--copy", j("sw.sqlite"), "--out", j("sw-rowids2.json"))
    run("build", j("sw.sql"), j("sw2.sqlite"), "--rowids", j("sw-rowids2.json"))
    assert run("d1-counts", *X, *W, "--expect", j("sw2.sqlite.manifest.json"), *F)["ok"]

    # rqlite-load needs the exact verified bytes under this run's fence, freshly read back;
    # every refusal below happens before any network call.
    nowhere = ("--url", "http://127.0.0.1:9", "--voters", "ops-1,ops-2,ops-3", *F)
    assert "live.json missing" in run("rqlite-load", j("sw.sqlite"), *nowhere, ok=False)["error"]
    other = dict(fence, run_id="t0"); open(j("fence-old.json"), "w").write(json.dumps(other))
    assert "another run" in run("rqlite-load", j("sw2.sqlite"), *nowhere[:4], "--run-id", "t0",
                                "--fence", j("fence-old.json"), ok=False)["error"]
    assert "min old" in run("rqlite-load", j("sw2.sqlite"), *nowhere, "--max-age-min", "-1", ok=False)["error"]
    open(j("fence.json"), "w").write(json.dumps(dict(fence, hub_ref="edited")))  # fence changed after the readback
    assert "another run or fence" in run("rqlite-load", j("sw2.sqlite"), *nowhere, ok=False)["error"]
    open(j("fence.json"), "w").write(json.dumps(fence))
    assert "fence record" in run("d1-counts", *X, *W, "--expect", j("sw2.sqlite.manifest.json"),
                                 "--run-id", "t1", "--fence", j("fence-old.json"), ok=False)["error"]
    assert os.path.exists(j("sw2.sqlite.live.json"))  # a refused preflight leaves valid evidence
    for key, bad in (("dbs", "x-staging"), ("workflows_running", False), ("queues_drained_at", "soon"),
                     ("hosts_503", [1])):
        open(j("fence-bad.json"), "w").write(json.dumps(dict(fence, **{key: bad})))
        e = run("d1-counts", *X, *W, "--expect", j("sw2.sqlite.manifest.json"),
                "--run-id", "t1", "--fence", j("fence-bad.json"), ok=False)["error"]
        assert "fence record" in e or "not a UTC time" in e, (key, e)
    # A later failed readback invalidates the earlier receipt.
    live = sqlite3.connect(os.path.join(fake, "x-staging.sqlite"))
    live.execute("UPDATE sw SET v='xy' WHERE k='a'"); live.commit()
    run("d1-counts", *X, *W, "--expect", j("sw2.sqlite.manifest.json"), *F, ok=False)
    assert not os.path.exists(j("sw2.sqlite.live.json"))
    live.execute("UPDATE sw SET v='xx' WHERE k='a'"); live.commit(); live.close()
    run("d1-counts", *X, *W, "--expect", j("sw2.sqlite.manifest.json"), *F)
    conn = sqlite3.connect(j("sw2.sqlite")); conn.execute("UPDATE sw SET v='zz' WHERE k='a'"); conn.commit(); conn.close()
    assert "not the clean copy" in run("rqlite-load", j("sw2.sqlite"), *nowhere, ok=False)["error"]

    # Exact typed comparison (Hermes probe cases): text differing after an embedded NUL,
    # neighbouring REALs, and the physical rowid behind a user column named rowid.
    import importlib.util
    spec = importlib.util.spec_from_file_location("cutover", CUT)
    cut = importlib.util.module_from_spec(spec); spec.loader.exec_module(cut)

    def one(value, kind):
        c = sqlite3.connect(":memory:"); c.execute(f"CREATE TABLE t(v {kind})")
        c.execute("INSERT INTO t(v) VALUES (?)", (value,)); return c
    for kind, left, right in (("TEXT", "a\0b", "a\0c"), ("REAL", 1.0, 1.0000000000000002), ("BLOB", b"a\0b", b"a\0c")):
        assert cut.local_readback(one(left, kind), ["t"]) != cut.local_readback(one(right, kind), ["t"]), kind
    assert cut.local_readback(one(1, "BLOB"), ["t"]) != cut.local_readback(one("1", "BLOB"), ["t"])
    for n, physical in (("sh1.sqlite", 5), ("sh2.sqlite", 9)):
        c = sqlite3.connect(j(n)); c.execute("CREATE TABLE t(rowid TEXT PRIMARY KEY, value TEXT)")
        c.execute("INSERT INTO t(_rowid_, rowid, value) VALUES (?, 'key', 'x')", (physical,)); c.commit(); c.close()
    a1, a2 = sqlite3.connect(j("sh1.sqlite")), sqlite3.connect(j("sh2.sqlite"))
    assert cut.local_readback(a1, ["t"]) != cut.local_readback(a2, ["t"])
    a1.close(); a2.close()
    assert run("compare", j("sh1.sqlite"), j("sh2.sqlite"), ok=False)["differences"]
    shback, _ = roundtrip(j("sh2.sqlite"), "sh", j)
    assert run("compare", j("sh2.sqlite"), shback)["differences"] == []
    # The same cases through live readback: a NUL difference in live D1 is not accepted.
    open(j("nul.sql"), "w", encoding="utf-8").write(
        "CREATE TABLE nul(id INTEGER PRIMARY KEY, v TEXT, r REAL);\n"
        "INSERT INTO nul VALUES(1, CAST(X'610062' AS TEXT), 1.0);\n")
    run("build", j("nul.sql"), j("nul.sqlite"))
    for tbl in ("sw",):
        live = sqlite3.connect(os.path.join(fake, "x-staging.sqlite")); live.execute(f"DROP TABLE {tbl}"); live.commit(); live.close()
    live = sqlite3.connect(os.path.join(fake, "x-staging.sqlite"))
    live.executescript("CREATE TABLE nul(id INTEGER PRIMARY KEY, v TEXT, r REAL);")
    live.execute("INSERT INTO nul VALUES(1, CAST(X'610063' AS TEXT), 1.0)"); live.commit()
    assert run("d1-counts", *X, *W, "--expect", j("nul.sqlite.manifest.json"), *F, ok=False)["differences"]
    live.execute("UPDATE nul SET v=CAST(X'610062' AS TEXT), r=1.0000000000000002"); live.commit()
    assert run("d1-counts", *X, *W, "--expect", j("nul.sqlite.manifest.json"), *F, ok=False)["differences"]
    live.execute("UPDATE nul SET r=1.0"); live.commit(); live.close()
    assert run("d1-counts", *X, *W, "--expect", j("nul.sqlite.manifest.json"), *F)["ok"]

    # Reverse copy honours the parent key's affinity: child INTEGER 2 references TEXT '2'
    # only, not '02', so A('1'->2) and B('02'->1) are no false cycle; and a parent spelled
    # in another case still orders. (No row references itself: SQLite compares a
    # self-reference without affinity, so D1 would reject that row anyway.)
    open(j("aff.sql"), "w").write(
        "CREATE TABLE aff(id TEXT PRIMARY KEY, parent INTEGER REFERENCES aff(id));\n"
        "INSERT INTO aff(rowid,id,parent) VALUES(1,'1',2),(2,'02',1),(3,'2',NULL);\n"
        "CREATE TABLE Kid(id INTEGER PRIMARY KEY, p INTEGER REFERENCES PARENT(id));\n"
        "CREATE TABLE Parent(id INTEGER PRIMARY KEY);\n"
        "INSERT INTO Parent VALUES(1);\nINSERT INTO Kid VALUES(1,1);\n")
    run("build", j("aff.sql"), j("aff.sqlite"))
    affback, res = roundtrip(j("aff.sqlite"), "aff", j)
    assert res["query_parts"] == [], res
    assert d1_like_replay(res["parts"]).execute("SELECT count(*) FROM Kid").fetchone()[0] == 1
    assert run("compare", j("aff.sqlite"), affback)["differences"] == []

    # Hermes edb464: STRICT ANY keeps values as given (no false cycle, so a 25,000-char
    # row needs no --command), PÄ and pä are different tables (ASCII-only folding), and a
    # quoted declared type is never interpolated into SQL.
    for name, script in (
            ("sany", "CREATE TABLE t(id ANY PRIMARY KEY,p ANY REFERENCES t(id)) STRICT;"
                     "INSERT INTO t(rowid,id,p) VALUES(3,'02',NULL),(1,'1','02'),(2,2,'1');"),
            ("sanycap", "CREATE TABLE t(id ANY PRIMARY KEY,p ANY REFERENCES t(id),v TEXT) STRICT;"
                        "INSERT INTO t(rowid,id,p,v) VALUES(3,'02',NULL,''),(1,'1','02',printf('%025000d',0)),(2,2,'1','');"),
            ("ucase", 'CREATE TABLE Kid(id INTEGER PRIMARY KEY, p REFERENCES "P\u00c4"(id));'
                      'CREATE TABLE "P\u00c4"(id INTEGER PRIMARY KEY); CREATE TABLE "p\u00e4"(id INTEGER PRIMARY KEY);'
                      'INSERT INTO "P\u00c4" VALUES(1); INSERT INTO "p\u00e4" VALUES(2); INSERT INTO Kid VALUES(1,1);'),
            ("qtype", 'CREATE TABLE t(id "TEXT WIDE!" PRIMARY KEY, p TEXT REFERENCES t(id));'
                      "INSERT INTO t(rowid,id,p) VALUES(2,'a',NULL),(1,'b','a');")):
        c = sqlite3.connect(j(name + ".sqlite")); c.executescript("PRAGMA foreign_keys=ON;" + script); c.close()
        back, res = roundtrip(j(name + ".sqlite"), name, j)
        assert res["query_parts"] == [], (name, res)
        z = d1_like_replay(res["parts"]); assert z.execute("PRAGMA foreign_key_check").fetchall() == []; z.close()
        assert run("compare", j(name + ".sqlite"), back)["differences"] == [], name
    assert [cut.affinity(t, s) for t, s in (("ANY", True), ("ANY", False), ("TEXT WIDE!", False),
                                            ("\u0131nt", False), ("VARCHAR(9)", False), ("", False))] == \
        ["BLOB", "NUMERIC", "TEXT", "NUMERIC", "TEXT", "BLOB"]  # dotless i is not ASCII "int"

    # rqlite-load: a receipt dated beyond the skew limit is refused; one that expires
    # during the voter check is refused before /db/load; --max-age-min may extend the window.
    import contextlib, hashlib, io, time as T
    c = sqlite3.connect(j("gate.sqlite")); c.execute("CREATE TABLE g(v)"); c.commit(); c.close()
    run("checksum", j("gate.sqlite"), "--out", j("gate.sqlite.manifest.json"))
    stamp = lambda t: T.strftime("%Y-%m-%dT%H:%M:%SZ", T.gmtime(t))
    now = int(T.time())
    open(j("gfence.json"), "w").write(json.dumps(dict(fence, fenced_at=stamp(now - 4000))))
    def receipt(verified):
        open(j("gate.sqlite.live.json"), "w").write(json.dumps({
            "run_id": "t1", "fence_sha256": hashlib.sha256(open(j("gfence.json"), "rb").read()).hexdigest(),
            "fenced_at": stamp(now - 4000), "db": "x-staging", "database_id": X[3],
            "file_sha256": json.load(open(j("gate.sqlite.manifest.json")))["file_sha256"], "verified_at": stamp(verified)}))
    clock, posted = [float(now)], []
    def fake_http(url, data=None, ctype=None, timeout=600):
        if url.endswith("/nodes"):
            clock[0] += 5  # the voter check takes time
            return json.dumps({str(i): {"id": f"ops-{i}", "voter": True, "reachable": True} for i in (1, 2, 3)}).encode()
        if "/db/query" in url:
            return b'{"results":[{}]}'
        posted.append(url); return b"{}"
    def load(*extra):
        posted.clear(); old = (cut.http, T.time, sys.argv); cut.http, T.time = fake_http, lambda: clock[0]
        sys.argv = [CUT, "rqlite-load", j("gate.sqlite"), "--url", "http://ops", "--voters", "ops-1,ops-2,ops-3",
                    "--run-id", "t1", "--fence", j("gfence.json"), *extra]
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                cut.main()
            rc = 0
        except SystemExit as e:
            rc = e.code
        finally:
            cut.http, T.time, sys.argv = old
        return rc, json.loads(buf.getvalue().splitlines()[-1])
    clock[0] = now; receipt(now - 60); assert load()[0] == 0 and posted
    clock[0] = now; receipt(now + 3600); rc, r = load(); assert rc == 1 and "future" in r["error"] and not posted
    clock[0] = now; receipt(now + 60); assert load()[0] == 0 and posted  # within the skew limit
    clock[0] = now; receipt(now - 1799); rc, r = load(); assert rc == 1 and "min old" in r["error"] and not posted
    clock[0] = now; receipt(now - 1860); assert load("--max-age-min", "40")[0] == 0 and posted
    # The deadline and the abort marker are checked last, immediately before the POST: a preflight
    # that runs past the deadline (the voter check takes 5 s here) sends no load.
    clock[0] = now; receipt(now - 60); rc, r = load("--deadline", str(now + 3)); assert rc == 1 and "deadline" in r["error"] and not posted
    open(j("STOP"), "w").close()
    clock[0] = now; receipt(now - 60); rc, r = load("--stop-file", j("STOP")); assert rc == 1 and "STOP" in r["error"] and not posted
    os.remove(j("STOP"))
    clock[0] = now; receipt(now - 60); assert load("--deadline", str(now + 60), "--stop-file", j("STOP"))[0] == 0 and posted

    # d1-import checks every part before importing any, into an empty target only.
    RB = ("--db", "rb-staging", "--database-id", "33333333-3333-4333-8333-333333333333", "--source", j("fk.sqlite"))
    _, res = roundtrip(j("fk.sqlite"), "imp", j)
    with open(res["parts"][-1], "a", encoding="utf-8") as f:
        f.write("-- edited\n")
    assert "changed since" in run("d1-import", *RB, *W, "--parts", j("imp.parts.json"), ok=False)["error"]
    assert not os.path.exists(os.path.join(fake, "rb-staging.sqlite")) or not sqlite3.connect(
        os.path.join(fake, "rb-staging.sqlite")).execute("SELECT count(*) FROM sqlite_master").fetchone()[0]
    run("d1-sql", j("fk.sqlite"), j("imp2"))
    # The part list must be complete and numbered: dropping a middle part is refused.
    lst = json.load(open(j("imp2.parts.json")))
    gap = dict(lst, parts=lst["parts"][:1] + lst["parts"][2:], sha256=lst["sha256"][:1] + lst["sha256"][2:],
               count=lst["count"] - 1)
    open(j("gap.parts.json"), "w").write(json.dumps(gap))
    for prt in lst["parts"]:
        open(j("gap" + prt[4:]), "w", encoding="utf-8").write(open(j(prt), encoding="utf-8").read())
    gap["parts"] = ["gap" + x[4:] for x in gap["parts"]]; open(j("gap.parts.json"), "w").write(json.dumps(gap))
    assert "numbered" in run("d1-import", *RB, *W, "--parts", j("gap.parts.json"), ok=False)["error"]
    # A shortened list that is still self-consistent (001..N-1 of N) imports its parts,
    # then fails the check against --source; the target is left for discarding.
    short = dict(lst, parts=lst["parts"][:-1], sha256=lst["sha256"][:-1], count=lst["count"] - 1)
    open(j("imp2.parts.json"), "w").write(json.dumps(short))
    assert "incomplete" in run("d1-import", *RB, *W, "--parts", j("imp2.parts.json"), ok=False)["error"]
    os.remove(os.path.join(fake, "rb-staging.sqlite"))
    open(j("imp2.parts.json"), "w").write(json.dumps(lst))
    assert "--source" in run("d1-import", *RB[:4], "--source", j("aff.sqlite"), *W, "--parts",
                             j("imp2.parts.json"), ok=False)["error"]
    assert run("d1-import", *RB, *W, "--parts", j("imp2.parts.json"))["complete"]
    assert "not empty" in run("d1-import", *RB, *W, "--parts", j("imp2.parts.json"), ok=False)["error"]

# Parallel live reads (--jobs): many batches, results identical to one call at a time,
# and a renumbered table in a late batch is still found.
with tempfile.TemporaryDirectory() as d:
    j = lambda n: os.path.join(d, n)
    fake = os.path.join(d, "d1"); os.mkdir(fake); os.environ["FAKE_D1_DIR"] = fake
    open(j("cfg.json"), "w").write(json.dumps({"d1_databases": [
        {"binding": "P", "database_name": "par-staging", "database_id": "44444444-4444-4444-8444-444444444444"}]}))
    W = ("--wrangler", f'"{sys.executable}" -I "{os.path.join(HERE, "fake_wrangler.py")}"', "--config", j("cfg.json"), "--remote")  # --local runs one call at a time
    P = ("--db", "par-staging", "--database-id", "44444444-4444-4444-8444-444444444444")
    cols = ", ".join(f"column_with_a_rather_long_name_{i:02d}" for i in range(8))
    ddl = "".join(f"CREATE TABLE t{n:03d}({cols});\n" for n in range(120))
    rows = "".join(f"INSERT INTO t{n:03d}(rowid, column_with_a_rather_long_name_00) VALUES({r}, {n * 10 + r});\n"
                   for n in range(120) for r in (1, 2))
    open(j("par.sql"), "w").write(ddl + rows)
    run("build", j("par.sql"), j("par.sqlite"))
    live = sqlite3.connect(os.path.join(fake, "par-staging.sqlite"))
    live.executescript(ddl + rows.replace("INSERT INTO t117(rowid, column_with_a_rather_long_name_00) VALUES(2,",
                                          "INSERT INTO t117(rowid, column_with_a_rather_long_name_00) VALUES(7,"))
    live.close()
    conn = sqlite3.connect(j("par.sqlite")); meta = cut.tables(conn)
    assert sum(len(cut.readback_sql(conn, n, meta[n])) for n in meta) > 3 * 24_000, "need several batches"
    conn.close()
    one = run("d1-rowids", *P, *W, "--jobs", "1", "--copy", j("par.sqlite"), "--out", j("r1.json"))
    many = run("d1-rowids", *P, *W, "--copy", j("par.sqlite"), "--out", j("r8.json"))
    assert one["renumbered_by_export"] == many["renumbered_by_export"] == ["t117"], (one, many)
    assert open(j("r1.json")).read() == open(j("r8.json")).read()

    # Wrangler children never inherit the rqlite credentials (Hermes child-env probe).
    import argparse, contextlib, io
    conn = sqlite3.connect(j("par.sqlite"))
    qs = [cut.readback_sql(conn, n, meta[n]) for n in meta]; conn.close()
    ns = argparse.Namespace(wrangler=W[1], db="par-staging", config=j("cfg.json"), local=False, remote=True, jobs=8)
    envs, real = [], cut.subprocess.run
    cut.subprocess.run = lambda cmd, **k: envs.append(k["env"]) or real(cmd, **k)
    os.environ.update(RQLITE_USER="restore", RQLITE_PASSWORD="dummy-pw")
    try:
        assert cut.d1_batched(ns, qs)
    finally:
        cut.subprocess.run = real; os.environ.pop("RQLITE_USER"); os.environ.pop("RQLITE_PASSWORD")
    assert len(envs) > 3 and not any(k in e for e in envs for k in ("RQLITE_USER", "RQLITE_PASSWORD")), "rqlite env reached wrangler"

    # A bad --wrangler or a missing executable across many batches: exactly one JSON error,
    # from the caller, not one per worker.
    for spec, want in (("wrangler.cmd", "node directly"), ('"' + j("no-such-node.exe") + '" w.js', "cannot run"),
                       ('"node w.js', "cannot be parsed")):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            try:
                cut.d1_batched(argparse.Namespace(**dict(vars(ns), wrangler=spec)), qs)
            except SystemExit as e:
                assert e.code == 1
        lines = buf.getvalue().splitlines()
        assert len(lines) == 1 and want in json.loads(lines[0])["error"], (spec, lines)

# rqlite Basic auth: RQLITE_USER / RQLITE_PASSWORD on every request, never in output or URLs.
import base64, http.server, threading
seen = []
with tempfile.TemporaryDirectory() as d:
    c = sqlite3.connect(os.path.join(d, "s.sqlite")); c.execute("CREATE TABLE t(a)"); c.execute("INSERT INTO t VALUES (1)"); c.commit(); c.close()
    BODY = open(os.path.join(d, "s.sqlite"), "rb").read()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        seen.append(self.headers.get("Authorization"))
        ok = self.headers.get("Authorization") == "Basic " + base64.b64encode(b"backup:s3cret-pw").decode()
        self.send_response(200 if ok else 401); self.end_headers()
        self.wfile.write(BODY if ok else b"unauthorized")
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
u = f"http://127.0.0.1:{srv.server_port}"
with tempfile.TemporaryDirectory() as d:
    outs = iter(os.path.join(d, f"b{i}.sqlite") for i in range(9))
    def env_run(env, *args):
        old = dict(os.environ)
        os.environ.pop("RQLITE_USER", None); os.environ.pop("RQLITE_PASSWORD", None); os.environ.update(env)
        try:
            r = subprocess.run([sys.executable, "-I", CUT, *args], capture_output=True, text=True)
        finally:
            os.environ.clear(); os.environ.update(old)
        assert "s3cret-pw" not in r.stdout + r.stderr, "password printed"
        assert r.stdout.strip(), (args, r.stderr[-800:])
        return r.returncode, json.loads(r.stdout.strip().splitlines()[-1])
    rc, res = env_run({}, "rqlite-backup", "--url", u, "--out", next(outs))
    assert rc and "401" in res["error"] and seen[-1] is None, (res, seen)
    rc, res = env_run({"RQLITE_USER": "backup", "RQLITE_PASSWORD": "s3cret-pw"}, "rqlite-backup", "--url", u, "--out", next(outs))
    assert seen[-1] == "Basic " + base64.b64encode(b"backup:s3cret-pw").decode(), seen
    assert rc == 0 and res["rows"] == 1, res
    n = len(seen)
    rc, res = env_run({"RQLITE_USER": "backup"}, "rqlite-backup", "--url", u, "--out", next(outs))
    assert rc and "both" in res["error"] and len(seen) == n, res
    rc, res = env_run({}, "rqlite-backup", "--url", f"http://backup:s3cret-pw@127.0.0.1:{srv.server_port}", "--out", next(outs))
    assert rc and "credentials in a URL" in res["error"] and len(seen) == n, res
    # Credentials only over https or loopback: plain http to any other host is refused before connecting.
    rc, res = env_run({"RQLITE_USER": "backup", "RQLITE_PASSWORD": "s3cret-pw"}, "rqlite-backup",
                      "--url", "http://rqlite-ops.invalid:4001", "--out", next(outs))
    assert rc and "loopback" in res["error"] and len(seen) == n, res
srv.shutdown()

print("ok")
