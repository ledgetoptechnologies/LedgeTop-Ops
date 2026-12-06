#!/usr/bin/env python3
"""Restore one rqlite backup (backup.sh's <stamp>.<week>.sqlite.gz) into a fresh 3-member cluster and prove it.

  RQLITE_USER=restore RQLITE_PASSWORD=... python -I restore-drill.py BACKUP.sqlite.gz m0,m1,m2 [--source X.sqlite]

1. The .gz matches its .sha256; the SQLite inside passes integrity_check and foreign_key_check.
2. The target is an isolated, fresh cluster, given as its 3 members' direct URLs: each is ready, the three
   report 3 different node ids, each sees the same 3 reachable voters (exactly those ids), and each member's
   own copy has no schema at all. Anything else stops the drill before any write.
3. POST /db/load (perm `load`), then GET /db/backup?noleader from every member: each member's own copy must
   have the backup's schema and, per table, the same row count and row checksum. --source also compares the
   backup itself with the database it was taken from.
Redirects are refused: a member's answer must come from that member. The whole run has one deadline
(DEADLINE_S, default 900 s) and every call is capped by what is left of it.
Prints one JSON report; exits 1 on any mismatch. Stdlib only. Never prints the password.
"""
import base64
import gzip
import hashlib
import http.client
import json
import os
import shutil
import sqlite3
import socket
import sys
import tempfile
import threading
import time
import urllib.request

SETTLE_S = 30  # followers apply the load through Raft; give them this long to match
DEADLINE_S = int(os.environ.get("DEADLINE_S", "900"))
deadline = time.monotonic() + DEADLINE_S  # reset in main()


def left(cap):
    """Seconds a call may take: capped, and never past the run's deadline."""
    rest = deadline - time.monotonic()
    if rest <= 1:
        raise SystemExit(f"deadline of {DEADLINE_S} s passed")
    return min(cap, rest)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise SystemExit(f"{req.full_url.split('?')[0]} redirected to another node: give direct member URLs")


class WallConn(http.client.HTTPConnection):
    """A hard wall for one call: once connected, a timer shuts the socket down when the call's time (its
    timeout, which left() caps at the run deadline) is up. A socket timeout bounds only each wait, so a peer
    that keeps sending (a dripping status line, headers, chunks or body) would otherwise never time out."""

    def connect(self):
        super().connect()
        sock = self.sock

        def cut():
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:  # already closed: the call finished
                pass
        self.wall = threading.Timer(min(self.timeout, deadline - time.monotonic()), cut)  # connect took time too
        self.wall.daemon = True
        self.wall.start()

    def getresponse(self):
        r = super().getresponse()
        r.wall = self.wall  # the body is read after urllib lets go of the connection
        return r


class WallHTTP(urllib.request.HTTPHandler):
    def http_open(self, req):
        return self.do_open(WallConn, req)


OPENER = urllib.request.build_opener(NoRedirect, urllib.request.ProxyHandler({}), WallHTTP)  # direct: no proxy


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
        try:
            with OPENER.open(req, timeout=left(timeout)) as r:
                try:
                    body = r.read()  # whole framing: a short Content-Length or chunked body raises IncompleteRead
                finally:
                    r.wall.cancel()
        except Exception:
            left(timeout)  # cut by the wall at the deadline: say so
            raise
        left(timeout)  # an answer completed after the deadline is never used
        return body

    def json(self, path, data=None):
        return json.loads(self.call(path, data, "application/json" if data is not None else None))


def fresh(members):
    """Three distinct direct members of one healthy 3-voter cluster, each ready and each with no schema."""
    if len({m.base for m in members}) != 3:
        raise SystemExit("give 3 different member URLs")
    ids = []
    for m in members:
        m.call("/readyz", timeout=10)
        ids.append(str(m.json("/status")["store"]["node_id"]))
    if len(set(ids)) != 3:
        raise SystemExit(f"the 3 URLs are not 3 different members: node ids {ids}")
    for m in members:
        nodes = m.json("/nodes?nonvoters=false&ver=2")["nodes"]
        if sorted(str(n.get("id")) for n in nodes) != sorted(ids) or not all(n.get("reachable") and n.get("voter") for n in nodes):
            raise SystemExit(f"{m.base} does not see exactly these 3 reachable voters {sorted(ids)}: "
                             f"{[(n.get('id'), n.get('reachable'), n.get('voter')) for n in nodes]}")
        r = m.json("/db/query?level=none", json.dumps(["SELECT count(*) FROM sqlite_master"]).encode())
        res = r["results"][0]
        if "error" in res or res["values"][0][0] != 0:
            raise SystemExit(f"{m.base} is not empty: {res}")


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
    global deadline
    t0 = time.monotonic()
    deadline = t0 + DEADLINE_S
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
        body = open(db, "rb").read()
        left(600)  # checks and preflight count too: no load starts after the deadline
        t1 = time.monotonic()
        try:
            members[0].call("/db/load", body, "application/octet-stream", timeout=600)
        except BaseException as e:  # incl. the deadline: the load may still have applied
            raise SystemExit(f"load outcome unknown ({e}): discard this target cluster; never reload it")
        report["load_s"] = round(time.monotonic() - t1, 2)

        problems = {}
        for i, m in enumerate(members):
            copy = os.path.join(tmp, f"member{i}.sqlite")
            settle = time.monotonic() + SETTLE_S
            while True:
                with open(copy, "wb") as f:
                    f.write(m.call("/db/backup?noleader"))
                d = diff(want, stats(copy))
                left(1)  # processing counts against the deadline, not only the reads
                if not d or time.monotonic() > settle:
                    break
                time.sleep(1)
            if d:
                problems[m.base] = d[:10]
        report["ok"] = not problems
        if problems:
            report["problems"] = problems
        report["seconds"] = round(time.monotonic() - t0, 2)
    if time.monotonic() > deadline:  # a result finished after the deadline is not reported as one
        raise SystemExit(f"deadline of {DEADLINE_S} s passed")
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

    # fresh() refuses a repeated or mixed target before any write (no /db/load is ever sent).
    class Fake(Rq):
        def __init__(self, base, node, roster, empty=True):
            super().__init__(base); self.node, self.roster, self.empty, self.calls = node, roster, empty, []
        def call(self, path, data=None, ctype=None, timeout=120):
            self.calls.append(path.split("?")[0]); return b"ok"
        def json(self, path, data=None):
            self.call(path)
            if path.startswith("/status"):
                return {"store": {"node_id": self.node}}
            if path.startswith("/nodes"):
                return {"nodes": [{"id": i, "reachable": True, "voter": True} for i in self.roster]}
            return {"results": [{"values": [[0 if self.empty else 5]]}]}
    roster = ["r1", "r2", "r3"]
    def refused(ms):
        try:
            fresh(ms)
        except SystemExit as e:
            assert not any("/db/load" in c for m in ms for c in m.calls)
            return str(e)
        raise AssertionError("accepted")
    same = Fake("http://a:1", "r1", roster)
    assert "different" in refused([same, same, same])
    assert "different members" in refused([Fake("http://a:1", "r1", roster), Fake("http://b:1", "r1", roster), Fake("http://c:1", "r2", roster)])
    assert "exactly these" in refused([Fake("http://a:1", "r1", roster), Fake("http://b:1", "r2", roster), Fake("http://c:1", "r3", ["r3", "x", "y"])])
    assert "not empty" in refused([Fake("http://a:1", "r1", roster), Fake("http://b:1", "r2", roster), Fake("http://c:1", "r3", roster, empty=False)])
    fresh([Fake("http://a:1", "r1", roster), Fake("http://b:1", "r2", roster), Fake("http://c:1", "r3", roster)])

    # The run deadline bounds a whole call: a body or headers that keep dripping are cut off, not returned
    # late, and a body shorter than its Content-Length is refused (Hermes probes E905-4b5e1188c, E905-d2e481240).
    import http.server
    global deadline

    class Drip(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_GET(self):
            self.send_response(200); self.send_header("Content-Length", "12"); self.end_headers()
            try:
                for _ in range(12):
                    self.wfile.write(b"x"); self.wfile.flush(); time.sleep(0.2)
            except OSError:
                pass
    srv = http.server.HTTPServer(("127.0.0.1", 0), Drip)
    t = threading.Thread(target=srv.handle_request, daemon=True); t.start()
    start = time.monotonic(); deadline = start + 1.3
    try:
        Rq(f"http://127.0.0.1:{srv.server_port}").call("/drip")
        raise AssertionError("a dripping body was returned past the deadline")
    except SystemExit as e:
        assert "deadline" in str(e) and time.monotonic() - start < 1.45, (str(e), time.monotonic() - start)
    finally:
        t.join(4); srv.server_close()

    import socketserver

    class Raw(socketserver.BaseRequestHandler):
        def handle(self):
            self.request.recv(8192)
            try:
                if self.server.mode == "truncated":
                    self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\nok")
                else:
                    self.request.sendall(b"HTTP/1.1 200 OK\r\nX-Slow: ")
                    for _ in range(18):
                        self.request.sendall(b"x"); time.sleep(0.12)
                    self.request.sendall(b"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            except OSError:
                pass
    for mode in ("truncated", "slow-headers"):
        srv = socketserver.TCPServer(("127.0.0.1", 0), Raw); srv.mode = mode
        t = threading.Thread(target=srv.handle_request, daemon=True); t.start()
        start = time.monotonic(); deadline = start + 1.3
        try:
            Rq(f"http://127.0.0.1:{srv.server_address[1]}").call("/readyz")
            raise AssertionError(f"{mode}: returned")
        except (SystemExit, http.client.HTTPException, OSError):
            assert time.monotonic() - start < 1.45, (mode, time.monotonic() - start)
        finally:
            t.join(4); srv.server_close()
    print("self-test ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    else:
        sys.exit(main(sys.argv[1:]))
