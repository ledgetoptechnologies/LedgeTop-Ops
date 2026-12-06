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
import ipaddress
import json
import os
import shutil
import sqlite3
import socket
import sys
import tempfile
import threading
import time
import urllib.parse

SETTLE_S = 30  # followers apply the load through Raft; give them this long to match
DEADLINE_S = int(os.environ.get("DEADLINE_S", "900"))
deadline = time.monotonic() + DEADLINE_S  # reset in main()


def left(cap):
    """Seconds a call may take: capped, and never past the run's deadline."""
    rest = deadline - time.monotonic()
    if rest <= 1:
        raise SystemExit(f"deadline of {DEADLINE_S} s passed")
    return min(cap, rest)


class CutSocket(socket.socket):
    """Every wait (connect, send, each read of status line, headers and body) is capped by what is left until
    the call's absolute cutoff, and none starts after it: progress cannot extend the call."""

    def rest(self):
        r = self.cut - time.monotonic()
        if r <= 0:
            raise TimeoutError("the call's cutoff passed")
        self.settimeout(r)

    def recv_into(self, *a):
        self.rest()
        return super().recv_into(*a)

    def sendall(self, *a):
        self.rest()
        return super().sendall(*a)


class CutConn(http.client.HTTPConnection):
    """Plain http to one member over a CutSocket: no proxy, no redirects followed, nothing sent once the call's
    cutoff has passed (a slow connect). The host is a numeric address (Rq maps `localhost`), so no name lookup
    can block outside the cutoff."""

    def __init__(self, host, port, cut):
        super().__init__(host, port, timeout=max(0.001, cut - time.monotonic()))
        self.cut = cut
        self._create_connection = self.cut_connection  # http.client's own hook for making the socket

    def cut_connection(self, address, timeout, source_address=None):
        s = CutSocket(socket.AF_INET6 if ":" in address[0] else socket.AF_INET, socket.SOCK_STREAM)
        s.cut = self.cut
        try:
            s.rest()
            s.connect(address)
        except BaseException:
            s.close()
            raise
        return s

    def connect(self):
        super().connect()
        if time.monotonic() >= self.cut:
            raise TimeoutError("connected only after the call's cutoff: nothing sent")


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
        """One absolute cutoff per call: now + timeout, never past the run deadline. It covers connect, send,
        status line, headers and body (CutSocket), and an answer (or an EOF) that completes at or after it is
        refused, whatever its framing."""
        cut = time.monotonic() + left(timeout)
        u = urllib.parse.urlsplit(self.base)
        if u.scheme != "http":
            raise SystemExit(f"{self.base}: only http:// member URLs (a port-forward); https is not supported")
        host = "127.0.0.1" if u.hostname == "localhost" else u.hostname
        try:
            if not host or "%" in host:  # none, or a scoped IPv6 literal (native resolver): refused like a name
                raise ValueError
            ipaddress.ip_address(host)
        except ValueError:
            raise SystemExit(f"{self.base}: give numeric member addresses (port-forwards on 127.0.0.1)") from None
        conn = CutConn(host, u.port or 80, cut)
        headers = {"Content-Type": ctype} if ctype else {}
        if self.auth:
            headers["Authorization"] = self.auth
        try:
            conn.request("POST" if data is not None else "GET", u.path + path, body=data, headers=headers)
            with conn.getresponse() as r:  # closed on any error too: a will-close response holds the socket
                body = r.read()  # a short Content-Length, or a chunked body that ends early, raises IncompleteRead
        except Exception as e:
            if time.monotonic() >= cut:
                raise SystemExit(f"{path}: cut off at the call limit ({timeout} s) or the run deadline") from e
            raise
        finally:
            conn.close()
        if time.monotonic() >= cut:  # incl. a close-delimited body ended by the cutoff itself
            raise SystemExit(f"{path}: answered only at the call limit ({timeout} s) or the run deadline")
        if 300 <= r.status < 400:
            raise SystemExit(f"{self.base}{path.split('?')[0]} redirected to another node: give direct member URLs")
        if r.status != 200:
            raise SystemExit(f"{self.base}{path.split('?')[0]}: HTTP {r.status} {body[:200]!r}")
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
    out = json.dumps(report)  # serialized first: the guard below covers all of the work
    if time.monotonic() > deadline:  # a result finished after the deadline is not reported as one
        raise SystemExit(f"deadline of {DEADLINE_S} s passed")
    print(out)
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

    # The call's own limit (0.2 s here, run deadline 10 s) is absolute too: a close-delimited body still
    # arriving at it is refused, and a slow connect does not restart it (Hermes probe E905-4e93e0a94).
    class Cap(socketserver.BaseRequestHandler):
        def handle(self):
            self.request.recv(8192)
            try:
                if self.server.mode == "control":
                    self.request.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                    return
                self.request.sendall(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
                for _ in range(16):
                    self.request.sendall(b"x"); time.sleep(0.05)
            except OSError:
                pass
    original = http.client.HTTPConnection.connect

    def slow(self):
        time.sleep(0.12); original(self)
    for mode in ("control", "call-cap-eof", "delayed-connect"):
        srv = socketserver.TCPServer(("127.0.0.1", 0), Cap); srv.mode = mode
        t = threading.Thread(target=srv.handle_request, daemon=True); t.start()
        http.client.HTTPConnection.connect = slow if mode == "delayed-connect" else original
        start = time.monotonic(); deadline = start + 10
        try:
            got = Rq(f"http://127.0.0.1:{srv.server_address[1]}").call("/readyz", timeout=0.2)
            assert mode == "control" and got == b"ok", (mode, got)
        except SystemExit as e:
            assert mode != "control" and time.monotonic() - start < 0.25, (mode, str(e), time.monotonic() - start)
        finally:
            http.client.HTTPConnection.connect = original
            t.join(2); srv.server_close()
    try:
        Rq("https://127.0.0.1:1").call("/readyz")
        raise AssertionError("https accepted")
    except SystemExit as e:
        assert "https is not supported" in str(e)

    # No name lookup inside a call (Hermes probe E905-032b0a36): a slow resolver cannot delay it, and a name
    # other than localhost is refused before any connect.
    original_gai = socket.getaddrinfo

    def slow_gai(*a, **kw):
        time.sleep(0.12); return original_gai(*a, **kw)
    socket.getaddrinfo = slow_gai
    try:
        for url in ("http://127.0.0.1:9", "http://localhost:9"):
            start = time.monotonic(); deadline = start + 10
            try:
                Rq(url).call("/readyz", timeout=0.05)
            except (SystemExit, OSError):
                pass
            assert time.monotonic() - start < 0.09, (url, time.monotonic() - start)
        for url in ("http://member.example:4001", "http://[fe80::1%25eth0]:4001", "http://[fe80::1%eth0]:4001",
                    "http://:4001"):
            try:
                Rq(url).call("/readyz")
                raise AssertionError(f"{url} was accepted")
            except SystemExit as e:
                assert "numeric" in str(e), (url, e)
    finally:
        socket.getaddrinfo = original_gai
    print("self-test ok")


if __name__ == "__main__":
    if sys.argv[1:] == ["--self-test"]:
        self_test()
    else:
        sys.exit(main(sys.argv[1:]))
