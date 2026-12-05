#!/usr/bin/env python3
"""Restore one rqlite backup (backup.sh's <stamp>.<week>.sqlite.gz) into a fresh 3-member cluster and prove it.

  RQLITE_USER=restore RQLITE_PASSWORD=... python -I restore-drill.py BACKUP.sqlite.gz m0,m1,m2 [--source X.sqlite]

1. The .gz matches its .sha256; the SQLite inside passes integrity_check and foreign_key_check.
2. The cluster is fresh: exactly 3 reachable voters and an empty schema. Anything else stops the drill.
3. POST /db/load (perm `load`), then GET /db/backup?noleader from every member: each member's own copy must
   have the backup's schema and, per table, the same row count and row checksum. --source also compares the
   backup itself with the database it was taken from.
Prints one JSON report; exits 1 on any mismatch. Stdlib only. Never prints the password.
"""
import base64
import gzip
import hashlib
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time
import urllib.request

SETTLE_S = 30  # followers apply the load through Raft; give them this long to match


def stats(path):
    """Schema roster and {table: [rows, sha256]} over every row, with its rowid and typed values."""
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        schema = sorted(c.execute("SELECT type, name, tbl_name, COALESCE(sql, '') FROM sqlite_master"))
        tables = {}
        for (name,) in c.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").fetchall():
            q = '"' + name.replace('"', '""') + '"'
            try:
                cur = c.execute(f"SELECT rowid, * FROM {q} ORDER BY rowid")
            except sqlite3.OperationalError:  # WITHOUT ROWID or virtual: order by every column instead
                n = len(c.execute(f"SELECT * FROM {q} LIMIT 0").description)
                cur = c.execute(f"SELECT * FROM {q} ORDER BY " + ", ".join(str(i + 1) for i in range(n)))
            h, rows = hashlib.sha256(), 0
            for row in cur:
                h.update(repr(tuple((type(v).__name__, v) for v in row)).encode() + b"\n")
                rows += 1
            tables[name] = [rows, h.hexdigest()]
        return {"schema": schema, "tables": tables}
    finally:
        c.close()


def check_file(path):
    c = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        ic = c.execute("PRAGMA integrity_check").fetchall()
        fk = c.execute("PRAGMA foreign_key_check").fetchall()
    finally:
        c.close()
    if ic != [("ok",)]:
        raise SystemExit(f"integrity_check failed: {ic[:5]}")
    if fk:
        raise SystemExit(f"foreign_key_check failed: {fk[:5]}")


def diff(want, got):
    out = []
    if want["schema"] != got["schema"]:
        out.append("schema differs")
    for t in sorted(set(want["tables"]) | set(got["tables"])):
        a, b = want["tables"].get(t), got["tables"].get(t)
        if a != b:
            out.append(f"{t}: want {a} got {b}")
    return out


class Rq:
    def __init__(self, base):
        self.base = base.rstrip("/")
        if "://" not in self.base:
            self.base = "http://" + self.base
        user, pw = os.environ.get("RQLITE_USER", "restore"), os.environ.get("RQLITE_PASSWORD", "")
        self.auth = "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode() if pw else None

    def call(self, path, data=None, ctype=None, timeout=120):
        req = urllib.request.Request(self.base + path, data=data, method="POST" if data is not None else "GET")
        if self.auth:
            req.add_header("Authorization", self.auth)
        if ctype:
            req.add_header("Content-Type", ctype)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()

    def json(self, path, data=None):
        return json.loads(self.call(path, data, "application/json" if data is not None else None))


def fresh(members):
    """Exactly 3 reachable voters, every member agreeing, and no schema at all."""
    for m in members:
        nodes = m.json("/nodes?nonvoters=false&ver=2")["nodes"]
        if len(nodes) != 3 or not all(n.get("reachable") and n.get("voter") for n in nodes):
            raise SystemExit(f"not a healthy 3-voter cluster from {m.base}: {[(n.get('id'), n.get('reachable'), n.get('voter')) for n in nodes]}")
    r = members[0].json("/db/query?level=strong", json.dumps(["SELECT count(*) FROM sqlite_master"]).encode())
    res = r["results"][0]
    if "error" in res or res["values"][0][0] != 0:
        raise SystemExit(f"cluster is not empty: {res}")


def main(argv):
    args = list(argv)
    source = None
    if "--source" in args:
        i = args.index("--source")
        source = args[i + 1]
        del args[i:i + 2]
    if len(args) != 2:
        raise SystemExit(__doc__)
    backup, members = args[0], [Rq(m) for m in args[1].split(",")]
    if len(members) != 3:
        raise SystemExit("give exactly 3 members")
    t0 = time.monotonic()
    report = {"backup": os.path.basename(backup), "members": [m.base for m in members]}

    expect = open(backup + ".sha256").read().split()[0]
    got = hashlib.sha256(open(backup, "rb").read()).hexdigest()
    if got != expect:
        raise SystemExit(f"sha256 mismatch: file {got}, .sha256 {expect}")
    report["sha256"] = got

    with tempfile.TemporaryDirectory() as tmp:
        db = os.path.join(tmp, "backup.sqlite")
        with gzip.open(backup, "rb") as src, open(db, "wb") as dst:
            shutil.copyfileobj(src, dst)
        check_file(db)
        want = stats(db)
        report["tables"] = len(want["tables"])
        report["rows"] = sum(r for r, _ in want["tables"].values())
        if source:
            d = diff(stats(source), want)
            if d:
                raise SystemExit(f"backup differs from --source: {d[:10]}")
            report["matches_source"] = True

        fresh(members)
        t1 = time.monotonic()
        members[0].call("/db/load", open(db, "rb").read(), "application/octet-stream", timeout=600)
        report["load_s"] = round(time.monotonic() - t1, 2)

        problems = {}
        for i, m in enumerate(members):
            copy = os.path.join(tmp, f"member{i}.sqlite")
            deadline = time.monotonic() + SETTLE_S
            while True:
                with open(copy, "wb") as f:
                    f.write(m.call("/db/backup?noleader"))
                d = diff(want, stats(copy))
                if not d or time.monotonic() > deadline:
                    break
                time.sleep(1)
            if d:
                problems[m.base] = d[:10]
        report["ok"] = not problems
        if problems:
            report["problems"] = problems
        report["seconds"] = round(time.monotonic() - t0, 2)
    print(json.dumps(report))
    return 0 if report["ok"] else 1


def self_test():
    """stats() sees a changed value, a changed type, a moved rowid and a missing row; diff() names the table."""
    with tempfile.TemporaryDirectory() as tmp:
        def make(name, rows, without_rowid=False):
            p = os.path.join(tmp, name)
            c = sqlite3.connect(p)
            c.execute("CREATE TABLE t (a, b)")
            c.execute("CREATE TABLE w (k PRIMARY KEY, v)" + (" WITHOUT ROWID" if without_rowid else ""))
            c.executemany("INSERT INTO t (rowid, a, b) VALUES (?, ?, ?)", rows)
            c.executemany("INSERT INTO w VALUES (?, ?)", [("x", 1), ("y", b"\x00")])
            c.commit()
            c.close()
            return stats(p)
        base = make("a", [(1, 1, "x"), (2, 2.5, None)], True)
        assert diff(base, make("b", [(1, 1, "x"), (2, 2.5, None)], True)) == []
        d = diff(base, make("c", [(1, 1, "y"), (2, 2.5, None)], True))
        assert len(d) == 1 and d[0].startswith("t: "), d
        assert diff(base, make("d", [(1, "1", "x"), (2, 2.5, None)], True))  # 1 vs '1'
        assert diff(base, make("e", [(1, 1, "x"), (3, 2.5, None)], True))  # rowid moved
        assert diff(base, make("f", [(1, 1, "x")], True))  # row missing
        assert diff(base, make("g", [(1, 1, "x"), (2, 2.5, None)], False))[0] == "schema differs"
    print("self-test ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    else:
        sys.exit(main(sys.argv[1:]))
