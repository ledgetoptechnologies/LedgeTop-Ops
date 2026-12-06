import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

from files_sync.auth import AuthError, Jwks, Staff, StaffDirectory, verify_access_jwt
from files_sync.grants import EDIT, TRAVERSE, Grants
from files_sync.server import App, BoundedServer, Handler, health_server
from files_sync import store as store_module
from files_sync.store import Store, StoreError, parts_of
from tests.helpers import AUDIENCE, ISSUER, KEY, jwks_document, keypair, sign, token

OWNER, KOLIN, BEN = "staff-owner", "staff-kolin", "staff-ben"


def jwks():
    return Jwks("https://synthetic/certs", fetch=lambda url: jwks_document(KEY))


class AuthTests(unittest.TestCase):
    def test_valid_token(self):
        self.assertEqual(verify_access_jwt(token(KEY), jwks(), ISSUER, AUDIENCE)["email"], "staff@example.test")

    def test_refusals(self):
        other = keypair()
        cases = [token(KEY, aud=["other"]), token(KEY, iss="https://other.test"), token(KEY, exp=int(time.time()) - 1),
                 token(KEY, nbf=int(time.time()) + 3600), token(KEY, kid="unknown"), token(other), token(KEY, sub=None),
                 token(KEY)[:-4] + "AAAA", "a.b", "", sign(KEY, {"alg": "none", "kid": "k1"}, {"iss": ISSUER})]
        for case in cases:
            with self.subTest(case=case[:40]), self.assertRaises(AuthError):
                verify_access_jwt(case, jwks(), ISSUER, AUDIENCE)

    def test_non_finite_times_are_refused(self):
        for claims in ({"exp": float("inf")}, {"nbf": float("nan")}, {"exp": True}):
            with self.subTest(claims=claims), self.assertRaises(AuthError):
                verify_access_jwt(token(KEY, **claims), jwks(), ISSUER, AUDIENCE)

    def test_jwks_failure_keeps_good_keys_backs_off_and_never_blocks(self):
        calls, gate, healthy = [], threading.Event(), [True]

        def fetch(url):
            calls.append(url)
            if not healthy[0]:
                raise OSError("unreachable")
            if len(calls) > 1:
                gate.wait(10)  # a slow refresh
            return jwks_document(KEY)

        keys = Jwks("https://synthetic/certs", ttl=600, fetch=fetch)
        good = token(KEY)
        verify_access_jwt(good, keys, ISSUER, AUDIENCE)
        keys.loaded -= 601  # keys are due for a refresh, and the backoff has passed
        keys.attempted -= 601
        refresher = threading.Thread(target=keys.key, args=("k1",))
        refresher.start()
        deadline = time.monotonic() + 10
        while len(calls) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(len(calls), 2)
        started = time.monotonic()
        verify_access_jwt(good, keys, ISSUER, AUDIENCE)  # served from the cached keys while the refresh hangs
        self.assertLess(time.monotonic() - started, 1)
        gate.set()
        refresher.join(10)
        healthy[0] = False
        keys.loaded -= 601
        keys.attempted -= 601
        for _ in range(5):
            verify_access_jwt(good, keys, ISSUER, AUDIENCE)  # a failed refresh keeps the last good keys
        self.assertEqual(len(calls), 3)  # and is not retried before the backoff
        with self.assertRaises(AuthError) as unavailable:
            verify_access_jwt(token(KEY, kid="rotated"), keys, ISSUER, AUDIENCE)
        self.assertEqual(unavailable.exception.status, 503)
        empty = Jwks("https://synthetic/certs", fetch=lambda url: (_ for _ in ()).throw(OSError("down")))
        with self.assertRaises(AuthError) as down:
            verify_access_jwt(good, empty, ISSUER, AUDIENCE)
        self.assertEqual(down.exception.status, 503)

    def test_a_malformed_jwks_keeps_the_good_keys_and_an_empty_one_withdraws_them(self):
        good = token(KEY)
        import base64
        n, e = KEY[0], KEY[1]  # the good key's numbers; each bad one below changes just one thing
        uint = lambda v: base64.urlsafe_b64encode(v.to_bytes((v.bit_length() + 7) // 8 or 1, "big")).rstrip(b"=").decode()
        rsa = lambda n, e: json.dumps({"keys": [{"kty": "RSA", "kid": "k1", "n": uint(n), "e": uint(e)}]}).encode()
        for bad in (b"{}", b'{"keys": "x"}', b'{"keys": [1]}', b'{"keys": [{"kty": "RSA", "kid": "k1"}]}', b"[]",
                    b'{"keys":[{"kty":"RSA","kid":"k1","n":"AA","e":"AA"}]}', rsa(0, e), rsa(n >> 1100, e),
                    rsa(n, 1), rsa(n, 65536), rsa(n, 0), b'{"keys": [{}]}', b'{"keys": [{"kty": null}]}',
                    b'{"keys": [{"kty": 7}]}', b'{"keys": [{"kty": ""}]}', b'{"keys": [{"kty": "RSA", "alg": null}]}',
                    b'{"keys": [{"kty": "RSA", "alg": 7}]}', b'{"keys": [{"kty": "RSA", "alg": ""}]}'):
            with self.subTest(document=bad):
                keys = jwks()
                verify_access_jwt(good, keys, ISSUER, AUDIENCE)
                keys.loaded -= 601
                keys.attempted -= 601
                keys.fetch = lambda url, bad=bad: bad
                verify_access_jwt(good, keys, ISSUER, AUDIENCE)  # still signed by the last good key
                self.assertTrue(keys.failed)
        # a real P-256 public key (generated with openssl, checked on the curve): the RSA key was rotated out for EC
        ec_only = json.dumps({"keys": [{"kty": "EC", "crv": "P-256", "kid": "ec-rotation", "alg": "ES256", "use": "sig",
                                        "x": "qTmhrYBmxtAC8inVkdfOgfLTkfIHvAb0ppMT5e3xMUw",
                                        "y": "sGpfLpvp1FYS3r0jLXhZVoVXRxB4qWsaqeIi-mlL4OE"}]}).encode()
        for withdrawal in (b'{"keys": []}', ec_only):
            with self.subTest(withdrawal=withdrawal):  # the issuer withdrew every RS256 key on purpose
                keys = jwks()
                verify_access_jwt(good, keys, ISSUER, AUDIENCE)
                keys.loaded -= 601
                keys.attempted -= 601
                keys.fetch = lambda url, w=withdrawal: w
                with self.assertRaises(AuthError) as withdrawn:
                    verify_access_jwt(good, keys, ISSUER, AUDIENCE)
                self.assertEqual(withdrawn.exception.status, 503)
                self.assertFalse(keys.failed)

    def test_staff_lookup_is_parameterized_and_cached(self):
        calls = []

        def post(url, body):
            calls.append(json.loads(body))
            return json.dumps({"results": [{"columns": ["id", "email", "display_name"],
                                            "values": [["staff-kolin", "k@example.test", "Kolin"]]}]}).encode()
        directory = StaffDirectory("http://rqlite:4001", None, post=post)
        self.assertEqual(directory.find("sub", "K@example.test"), Staff("staff-kolin", "k@example.test", "Kolin"))
        directory.find("sub", "k@example.test")
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0][0][1:], ["sub", "K@example.test"])


class GrantTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        os.makedirs(os.path.join(self.dir.name, ".ledgetop"))
        self.grants = Grants(os.path.join(self.dir.name, ".ledgetop", "grants.json"), frozenset({OWNER}))

    def tearDown(self):
        self.dir.cleanup()

    def test_default_is_owner_only(self):
        self.assertEqual(self.grants.access(OWNER, ("Clients", "A")), EDIT)
        self.assertIsNone(self.grants.access(KOLIN, ()))

    def test_inherits_down_and_traverses_up(self):
        self.grants.save([{"path": "Clients/A/Proj", "staff": [KOLIN]}, {"path": "Clients/B", "staff": []}])
        self.assertEqual(self.grants.access(KOLIN, ("Clients", "A", "Proj", "Raw Photos")), EDIT)
        self.assertEqual(self.grants.access(KOLIN, ("Clients",)), TRAVERSE)
        self.assertEqual(self.grants.access(KOLIN, ()), TRAVERSE)
        self.assertIsNone(self.grants.access(KOLIN, ("Clients", "A", "Other")))
        self.assertIsNone(self.grants.access(KOLIN, ("Clients", "A", "Proj2")))
        self.assertIsNone(self.grants.access(BEN, ("Clients", "A", "Proj")))
        self.assertEqual(len(self.grants.snapshot()), 1)  # empty staff lists are dropped

    def test_a_folder_holding_anyones_grant_is_protected(self):
        self.grants.save([{"path": "Clients/A", "staff": [KOLIN]}, {"path": "Clients/A/B/C", "staff": [BEN]}])
        for parts in (("Clients", "A"), ("Clients", "A", "B"), ("clients", "a", "b"), ("Clients", "A", "B", "C")):
            with self.subTest(parts=parts):
                self.assertTrue(self.grants.protected(KOLIN, parts))
        self.assertFalse(self.grants.protected(KOLIN, ("Clients", "A", "Other")))
        self.assertFalse(self.grants.protected(OWNER, ("Clients", "A", "B")))

    def test_root_and_invalid_grant_paths_grant_nothing(self):
        with open(self.grants.path, "w", encoding="utf-8") as handle:
            json.dump({"version": 1, "grants": [{"path": p, "staff": [KOLIN]} for p in ("", "/", "..", ".ledgetop", "a/../b")]}, handle)
        self.assertIsNone(self.grants.access(KOLIN, ("Clients",)))
        self.assertIsNone(self.grants.access(KOLIN, ()))


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = self.dir.name
        os.makedirs(os.path.join(self.root, "Clients", "A"))
        os.makedirs(os.path.join(self.root, ".ledgetop"))
        for name in ("photo.jpg", "Thumbs.db", ".DS_Store", "old.bak"):
            with open(os.path.join(self.root, "Clients", "A", name), "wb") as f:
                f.write(b"12345")
        os.symlink("/etc", os.path.join(self.root, "Clients", "link"))
        self.store = Store(self.root)

    def tearDown(self):
        self.dir.cleanup()

    def test_list_hides_junk_reserved_and_links(self):
        self.assertEqual([e["name"] for e in self.store.list(())], ["Clients"])
        self.assertEqual([e["name"] for e in self.store.list(("Clients",))], ["A"])
        self.assertEqual([e["name"] for e in self.store.list(("Clients", "A"))], ["old.bak", "photo.jpg"])

    def test_paths(self):
        for bad in ("..", "a/../b", "a//b", "/a", "a\\b", "a:b", "a\x00", "a ", "a."):
            with self.subTest(bad=bad), self.assertRaises(StoreError):
                parts_of(bad)
        for hidden in (".ledgetop/grants.json", "Clients/A/Thumbs.db"):
            with self.subTest(hidden=hidden), self.assertRaises(StoreError):
                parts_of(hidden)
        with self.assertRaises(StoreError):
            self.store.list(("Clients", "link"))
        with self.assertRaises(StoreError):
            self.store.open_read(("Clients", "link", "passwd"))

    def test_write_needs_matching_etag(self):
        path = ("Clients", "A", "photo.jpg")
        old = self.store.info(path)["etag"]
        with self.assertRaises(StoreError) as missing:
            self.store.write(path, io.BytesIO(b"new"), 3)
        self.assertEqual(missing.exception.status, 428)
        with self.assertRaises(StoreError) as exists:
            self.store.write(path, io.BytesIO(b"new"), 3, if_none_match="*")
        self.assertEqual(exists.exception.status, 412)
        new = self.store.write(path, io.BytesIO(b"new"), 3, if_match=old)
        with self.assertRaises(StoreError) as stale:
            self.store.write(path, io.BytesIO(b"again"), 5, if_match=old)
        self.assertEqual(stale.exception.status, 412)
        self.assertNotEqual(old, new)
        with self.assertRaises(StoreError):
            self.store.write(path, io.BytesIO(b"sh"), 5, if_match=new)  # short body
        handle, _ = self.store.open_read(path)
        with handle:
            self.assertEqual(handle.read(), b"new")
        self.assertEqual([e["name"] for e in self.store.list(path[:-1])], ["old.bak", "photo.jpg"])  # no temp left behind

    def test_create_move_delete(self):
        self.store.mkdir(("Clients", "A", "Edited"))
        tag = self.store.write(("Clients", "A", "Edited", "a.jpg"), io.BytesIO(b"a"), 1, if_none_match="*")
        with self.assertRaises(StoreError):
            self.store.move(("Clients", "A", "Edited", "a.jpg"), ("Clients", "A", "photo.jpg"), tag)  # no overwrite
        self.store.move(("Clients", "A", "Edited", "a.jpg"), ("Clients", "A", "b.jpg"), tag)
        with self.assertRaises(StoreError):
            self.store.delete(("Clients", "A", "b.jpg"), '"0-0"')
        self.store.delete(("Clients", "A", "b.jpg"), self.store.info(("Clients", "A", "b.jpg"))["etag"])
        self.store.delete(("Clients", "A", "Edited"))
        self.assertEqual([e["name"] for e in self.store.list(("Clients", "A"))], ["old.bak", "photo.jpg"])
        with self.assertRaises(StoreError):
            self.store.move(("Clients", "A"), ("Clients", "A", "inside"))


class FakeDirectory:
    def __init__(self):
        self.people = {"owner@example.test": Staff(OWNER, "owner@example.test", "Owner"),
                       "kolin@example.test": Staff(KOLIN, "kolin@example.test", "Kolin")}

    def find(self, subject, email):
        return self.people.get(email)

    def all_active(self):
        return list(self.people.values())


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        root = self.dir.name
        os.makedirs(os.path.join(root, "Clients", "A", "Proj"))
        os.makedirs(os.path.join(root, "Clients", "B"))
        with open(os.path.join(root, "Clients", "A", "Proj", "v.mp4"), "wb") as f:
            f.write(bytes(range(256)) * 10)
        grants = Grants(os.path.join(root, ".ledgetop", "grants.json"), frozenset({OWNER}))
        grants.save([{"path": "Clients/A/Proj", "staff": [KOLIN]}])
        app = self.app = App(Store(root), grants, FakeDirectory(), jwks(), ISSUER, AUDIENCE)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), type("H", (Handler,), {"app": app}))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.dir.cleanup()

    def call(self, method, path, who="kolin@example.test", body=None, headers=None, client=True):
        extra = {"X-Files-Client": "1"} if client and method not in ("GET", "HEAD") else {}
        request = urllib.request.Request(self.base + path, data=body, method=method, headers={**extra, **(headers or {})})
        if who:
            request.add_header("Cf-Access-Jwt-Assertion", token(KEY, email=who))
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, response.read(), response.headers
        except urllib.error.HTTPError as error:
            return error.code, error.read(), error.headers

    def test_auth_required(self):
        self.assertEqual(self.call("GET", "/v1/list", who=None)[0], 401)
        self.assertEqual(self.call("GET", "/v1/list", who="stranger@example.test")[0], 403)
        self.assertEqual(self.call("GET", "/health", who=None)[0], 200)

    def test_staff_see_only_their_grants(self):
        status, body, _ = self.call("GET", "/v1/list?path=Clients")
        listing = json.loads(body)
        self.assertEqual((status, listing["access"], [e["name"] for e in listing["entries"]]), (200, "traverse", ["A"]))
        self.assertEqual(self.call("GET", "/v1/list?path=Clients/B")[0], 404)
        self.assertEqual([e["name"] for e in json.loads(self.call("GET", "/v1/list?path=Clients", who="owner@example.test")[1])["entries"]], ["A", "B"])

    def test_read_range_and_write(self):
        status, data, headers = self.call("GET", "/v1/file?path=Clients/A/Proj/v.mp4", headers={"Range": "bytes=10-19"})
        self.assertEqual((status, data, headers["Content-Range"]), (206, bytes(range(10, 20)), "bytes 10-19/2560"))
        status, body, _ = self.call("PUT", "/v1/file?path=Clients/A/Proj/new.txt", body=b"hello", headers={"If-None-Match": "*"})
        self.assertEqual(status, 200)
        tag = json.loads(body)["etag"]
        self.assertEqual(self.call("PUT", "/v1/file?path=Clients/A/Proj/new.txt", body=b"x", headers={"If-Match": '"1-1"'})[0], 412)
        self.assertEqual(self.call("PUT", "/v1/file?path=Clients/A/Proj/new.txt", body=b"bye", headers={"If-Match": tag})[0], 200)
        self.assertEqual(self.call("PUT", "/v1/file?path=Clients/B/x.txt", body=b"x", headers={"If-None-Match": "*"})[0], 404)
        self.assertEqual(self.call("POST", "/v1/move?path=Clients/A/Proj/v.mp4&to=Clients/B/v.mp4")[0], 404)
        self.assertEqual(self.call("DELETE", "/v1/file?path=Clients/A/Proj")[0], 403)
        self.assertEqual(self.call("POST", "/v1/move?path=Clients/A/Proj&to=Clients/A/Gone")[0], 403)
        self.assertEqual(self.call("POST", "/v1/mkdir?path=Clients/A/Proj/Edited")[0], 204)
        self.assertEqual(self.call("DELETE", "/v1/file?path=Clients/A/Proj/Edited")[0], 204)

    def raw(self, data: bytes) -> bytes:
        """Sends raw bytes on one connection and reads until the server closes it (or 3 s of silence)."""
        with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=3) as sock:
            sock.sendall(data)
            received = b""
            try:
                while chunk := sock.recv(65536):
                    received += chunk
            except socket.timeout:
                pass
            return received

    def test_an_unread_body_is_never_a_second_request(self):
        smuggled = b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n"
        jwt = token(KEY, email="kolin@example.test").encode()
        for head in (b"POST /v1/mkdir?path=Clients/A/Proj/n HTTP/1.1\r\nHost: x\r\n",  # refused before routing (401)
                     b"GET /v1/list?path=Clients/A/Proj HTTP/1.1\r\nHost: x\r\nCf-Access-Jwt-Assertion: " + jwt + b"\r\n",
                     b"GET /nowhere HTTP/1.1\r\nHost: x\r\nCf-Access-Jwt-Assertion: " + jwt + b"\r\n"):
            with self.subTest(head=head[:30]):
                reply = self.raw(head + b"Content-Length: %d\r\n\r\n" % len(smuggled) + smuggled)
                self.assertEqual(reply.count(b"HTTP/1.1 "), 1, reply)
                self.assertIn(b"Connection: close", reply)
        reply = self.raw(b"PUT /v1/file?path=Clients/A/Proj/t.txt HTTP/1.1\r\nHost: x\r\nX-Files-Client: 1\r\n"
                         b"Cf-Access-Jwt-Assertion: " + jwt + b"\r\nTransfer-Encoding: chunked\r\nIf-None-Match: *\r\n\r\n"
                         b"5\r\nhello\r\n0\r\n\r\n" + smuggled)
        self.assertTrue(reply.startswith(b"HTTP/1.1 400"), reply)
        self.assertEqual(reply.count(b"HTTP/1.1 "), 1, reply)
        self.assertFalse(os.path.exists(os.path.join(self.dir.name, "Clients", "A", "Proj", "t.txt")))
        # a body-less request keeps its connection: two requests, two replies
        self.assertEqual(self.raw(smuggled + smuggled).count(b"HTTP/1.1 200"), 2)

    def test_an_unreadable_header_line_is_refused_and_closes(self):
        smuggled = b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n"
        reply = self.raw(b"GET /health HTTP/1.1\r\nHost: x\r\nMalformedHeader\r\nContent-Length: %d\r\n\r\n" % len(smuggled) + smuggled)
        self.assertTrue(reply.startswith(b"HTTP/1.1 400"), reply)
        self.assertEqual(reply.count(b"HTTP/1.1 "), 1, reply)
        self.assertIn(b"Connection: close", reply)
        reply = self.raw(b"GET /health HTTP/1.1\r\nHost: x\r\nContent-Length: \xb2\r\n\r\n")  # a non-ASCII digit
        self.assertTrue(reply.startswith(b"HTTP/1.1 400"), reply)

    def test_a_short_admin_body_changes_nothing(self):
        before = self.app.grant_rows()
        body = json.dumps({"path": "Clients/A/Proj", "staff": [], "base": [KOLIN]}).encode()
        with socket.create_connection(("127.0.0.1", self.server.server_port), timeout=3) as sock:
            sock.sendall(b"PUT /v1/admin/grants HTTP/1.1\r\nHost: x\r\nX-Files-Admin: 1\r\nCf-Access-Jwt-Assertion: "
                         + token(KEY, email="owner@example.test").encode() + b"\r\nContent-Length: %d\r\n\r\n" % (len(body) + 20) + body)
            sock.shutdown(socket.SHUT_WR)  # the client stops 20 bytes short
            reply = b""
            while chunk := sock.recv(65536):
                reply += chunk
        self.assertTrue(reply.startswith(b"HTTP/1.1 400"), reply)
        self.assertEqual(self.app.grant_rows(), before)

    def test_a_grant_and_a_delete_of_its_parent_take_turns(self):
        """Both orders, with both callers really concurrent: each finishes, nothing 500s, and the outcome is one of
        the two serial ones (delete first: the grant is refused; grant first: the delete is refused)."""
        owner = {"X-Files-Admin": "1"}
        for first in ("delete", "grant"):
            with self.subTest(first=first):
                parent = f"Clients/A/Proj/Race-{first}"
                child = parent + "/Cut"
                os.makedirs(os.path.join(self.dir.name, child))
                with open(os.path.join(self.dir.name, child, "keep.txt"), "w") as handle:
                    handle.write("kept")
                inside, release, results = threading.Event(), threading.Event(), {}
                delete, set_grant = self.app.store.delete, self.app.grants.set

                def held(original):  # the first caller waits inside its step until the second is already waiting
                    def run(*args):
                        inside.set()
                        self.assertTrue(release.wait(5))
                        return original(*args)
                    return run
                if first == "delete":
                    self.app.store.delete = held(delete)
                else:
                    self.app.grants.set = held(set_grant)
                calls = {"delete": lambda: self.call("DELETE", "/v1/file?path=" + parent)[0],
                         "grant": lambda: self.call("PUT", "/v1/admin/grants", who="owner@example.test", headers=owner,
                                                    body=json.dumps({"path": child, "staff": [KOLIN], "base": []}).encode())[0]}
                second = "grant" if first == "delete" else "delete"
                threads = {name: threading.Thread(target=lambda name=name: results.__setitem__(name, calls[name]()))
                           for name in calls}
                threads[first].start()
                self.assertTrue(inside.wait(3))
                threads[second].start()
                time.sleep(0.3)
                self.assertNotIn(second, results)  # waiting its turn, not racing
                release.set()
                for thread in threads.values():
                    thread.join(10)
                    self.assertFalse(thread.is_alive())
                self.app.store.delete, self.app.grants.set = delete, set_grant
                granted = any(g["path"] == child for g in self.app.grant_rows())
                exists = os.path.isfile(os.path.join(self.dir.name, child, "keep.txt"))
                if first == "delete":
                    self.assertEqual((results["delete"], results["grant"], granted, exists), (204, 404, False, False))
                else:
                    self.assertEqual((results["grant"], results["delete"], granted, exists), (200, 403, True, True))

    def test_repeated_length_headers_are_refused_and_close(self):
        smuggled = b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n"
        jwt = token(KEY, email="kolin@example.test").encode()
        for head in (b"GET /health HTTP/1.1\r\nHost: x\r\n",
                     b"GET /v1/list?path=Clients/A/Proj HTTP/1.1\r\nHost: x\r\nCf-Access-Jwt-Assertion: " + jwt + b"\r\n",
                     b"PUT /v1/file?path=Clients/A/Proj/d.txt HTTP/1.1\r\nHost: x\r\nX-Files-Client: 1\r\nCf-Access-Jwt-Assertion: " + jwt + b"\r\n"):
            for lengths in ((b"0", b"%d" % len(smuggled)), (b"%d" % len(smuggled),) * 2):
                with self.subTest(head=head[:30], lengths=lengths):
                    reply = self.raw(head + b"".join(b"Content-Length: " + n + b"\r\n" for n in lengths) + b"\r\n" + smuggled)
                    self.assertTrue(reply.startswith(b"HTTP/1.1 400"), reply)
                    self.assertEqual(reply.count(b"HTTP/1.1 "), 1, reply)
                    self.assertIn(b"Connection: close", reply)
        self.assertFalse(os.path.exists(os.path.join(self.dir.name, "Clients", "A", "Proj", "d.txt")))
        reply = self.raw(b"GET /health HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nTransfer-Encoding: identity\r\n\r\n" + smuggled)
        self.assertTrue(reply.startswith(b"HTTP/1.1 400"), reply)
        self.assertEqual(reply.count(b"HTTP/1.1 "), 1, reply)

    def test_state_changes_need_the_client_header(self):
        self.call("POST", "/v1/mkdir?path=Clients/A/Proj/Keep")
        for method, path in (("POST", "/v1/move?path=Clients/A/Proj/Keep&to=Clients/A/Proj/Moved"),
                             ("POST", "/v1/mkdir?path=Clients/A/Proj/New"), ("DELETE", "/v1/file?path=Clients/A/Proj/Keep"),
                             ("PUT", "/v1/file?path=Clients/A/Proj/f.txt")):
            with self.subTest(method=method, path=path):
                status, body, _ = self.call(method, path, body=b"x" if method == "PUT" else None,
                                            headers={"If-None-Match": "*", "Origin": "https://evil.test"}, client=False)
                self.assertEqual((status, json.loads(body)["error"]), (403, "client-header-required"))
        self.assertEqual(sorted(os.listdir(os.path.join(self.dir.name, "Clients", "A", "Proj"))), ["Keep", "v.mp4"])

    def test_folders_holding_other_grants_cannot_be_deleted_or_moved(self):
        os.makedirs(os.path.join(self.dir.name, "Clients", "A", "Proj", "Ben", "Cut"))
        self.app.grants.save([{"path": "Clients/A/Proj", "staff": [KOLIN]}, {"path": "Clients/A/Proj/Ben/Cut", "staff": [BEN]}])
        self.assertEqual(self.call("DELETE", "/v1/file?path=Clients/A/Proj/Ben")[0], 403)
        self.assertEqual(self.call("POST", "/v1/move?path=Clients/A/Proj/Ben&to=Clients/A/Proj/Gone")[0], 403)
        self.assertTrue(os.path.isdir(os.path.join(self.dir.name, "Clients", "A", "Proj", "Ben", "Cut")))
        self.assertEqual(self.call("POST", "/v1/mkdir?path=Clients/A/Proj/Mine")[0], 204)
        self.assertEqual(self.call("DELETE", "/v1/file?path=Clients/A/Proj/Mine")[0], 204)

    def test_unexpected_errors_are_500_without_detail(self):
        with mock.patch.object(Store, "list", side_effect=RuntimeError("secret detail /data/Clients")):
            status, body, _ = self.call("GET", "/v1/list?path=Clients/A/Proj")
        self.assertEqual((status, json.loads(body)), (500, {"error": "internal"}))

    def test_probes_answer_while_the_api_is_full(self):
        api = BoundedServer(("127.0.0.1", 0), type("H", (Handler,), {"app": self.app}))
        api.daemon_threads = True
        api.slots = threading.BoundedSemaphore(1)
        threading.Thread(target=api.serve_forever, daemon=True).start()
        probes = health_server("127.0.0.1", 0)
        try:
            with socket.create_connection(("127.0.0.1", api.server_port), timeout=3) as idle:
                idle.sendall(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
                self.assertIn(b"200", idle.recv(4096))  # kept alive, holding the only slot
                with socket.create_connection(("127.0.0.1", api.server_port), timeout=3) as extra:
                    extra.sendall(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
                    self.assertEqual(extra.recv(4096), b"")  # the API is full
                with urllib.request.urlopen(f"http://127.0.0.1:{probes.server_port}/health", timeout=3) as response:
                    self.assertEqual((response.status, json.loads(response.read())), (200, {"ok": True}))
                    self.assertEqual(response.headers["Server"], "files-sync")
        finally:
            api.shutdown()
            api.server_close()
            probes.shutdown()
            probes.server_close()
        self.assertEqual(self.call("GET", "/health", who=None)[2]["Server"], "files-sync")  # no Python version

    def test_owner_grant_page(self):
        admin = {"X-Files-Admin": "1"}
        self.assertEqual(self.call("GET", "/admin")[0], 403)
        self.assertEqual(self.call("GET", "/admin", who="owner@example.test")[0], 200)
        self.assertEqual(self.call("GET", "/v1/admin/grants", headers=admin)[0], 403)
        self.assertEqual(self.call("GET", "/v1/admin/grants", who="owner@example.test")[0], 403)
        self.assertEqual(self.call("GET", "/v1/admin/grants", who="owner@example.test", headers={**admin, "Origin": "https://evil.test"})[0], 403)
        status, body, _ = self.call("GET", "/v1/admin/search?q=client%20b", who="owner@example.test", headers=admin)
        self.assertEqual((status, json.loads(body)), (200, ["Clients/B"]))
        put = lambda body: self.call("PUT", "/v1/admin/grants", who="owner@example.test", body=json.dumps(body).encode(),
                                     headers={**admin, "Content-Type": "application/json"})
        self.assertEqual(put({"path": "Clients/B", "staff": ["nobody"], "base": []})[0], 400)
        self.assertEqual(put({"path": "Clients/Missing", "staff": [KOLIN], "base": []})[0], 404)
        self.assertEqual(put([1])[0], 400)
        status, body, _ = put({"path": "Clients/B", "staff": [KOLIN], "base": []})
        self.assertEqual((status, len(json.loads(body))), (200, 2))
        self.assertEqual(self.call("GET", "/v1/list?path=Clients/B")[0], 200)
        put({"path": "Clients/B", "staff": [], "base": [KOLIN]})
        self.assertEqual(self.call("GET", "/v1/list?path=Clients/B")[0], 404)


class EntrypointTests(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("FILES_SYNC_IMAGE_TEST"), "runs inside the built image (Dockerfile.test)")
    def test_isolated_module_entrypoint_imports(self):
        """Regression: the image's `python -I -m files_sync` must import the package from any working directory."""
        result = subprocess.run([sys.executable, "-I", "-m", "files_sync", "--config", "/nonexistent/files-sync.json"],
                                cwd="/", capture_output=True, text=True, timeout=30)
        self.assertNotIn("No module named", result.stderr)
        self.assertIn("FileNotFoundError", result.stderr)  # got as far as reading the config


class RaceTests(unittest.TestCase):
    """Regressions from Hermes's review of 872a31e8. Real filesystem, two threads, no sleeps for ordering."""

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.root = self.dir.name
        os.makedirs(os.path.join(self.root, "Clients", "A", "Proj"))
        os.makedirs(os.path.join(self.root, "Clients", "B"))
        self.store = Store(self.root)

    def tearDown(self):
        self.dir.cleanup()

    def test_write_returns_its_own_committed_etag(self):
        """A commits; right after A leaves the store lock, B commits over it; A must still return its own etag."""
        path = ("Clients", "A", "f.txt")
        first = self.store.write(path, io.BytesIO(b"0"), 1, if_none_match="*")
        a_thread, committed, b_result = [], {}, {}
        real_rename, inner = os.rename, self.store.lock

        def rename(src, dst, **kw):
            real_rename(src, dst, **kw)
            if threading.current_thread() in a_thread and dst == "f.txt":
                committed["a"] = store_module.etag(os.stat(dst, dir_fd=kw["dst_dir_fd"], follow_symlinks=False))

        class PausingLock:  # the store's lock; B runs to completion the moment A releases it after its commit
            def __enter__(self):
                inner.acquire()

            def __exit__(self, *exc):
                inner.release()
                if threading.current_thread() in a_thread and "a" in committed and "etag" not in b_result:
                    b_result["etag"] = None
                    writer = threading.Thread(target=lambda: b_result.update(etag=self_store.write(
                        path, io.BytesIO(b"bbbbbb"), 6, if_match=committed["a"])))
                    writer.start()
                    writer.join(10)

            def locked(self):
                return inner.locked()

        self_store = self.store
        self.store.lock = PausingLock()
        with mock.patch("os.rename", rename):
            result = {}
            worker = threading.Thread(target=lambda: result.update(etag=self.store.write(path, io.BytesIO(b"aa"), 2, if_match=first)))
            a_thread.append(worker)
            worker.start()
            worker.join(10)
        self.assertTrue(b_result.get("etag"), "B must have committed after A")
        self.assertEqual(self.store.info(path)["etag"], b_result["etag"])
        self.assertEqual(result["etag"], committed["a"])
        self.assertNotEqual(result["etag"], b_result["etag"])

    def test_stale_file_delete_spares_a_folder_that_replaced_it(self):
        path = ("Clients", "A", "x")
        tag = self.store.write(path, io.BytesIO(b"file"), 4, if_none_match="*")
        os.unlink(os.path.join(self.root, *path))
        self.store.mkdir(path)
        self.store.write(path + ("keep.txt",), io.BytesIO(b"new"), 3, if_none_match="*")
        with self.assertRaises(StoreError) as refused:
            self.store.delete(path, tag)
        self.assertEqual(refused.exception.status, 412)
        with self.assertRaises(StoreError):
            self.store.move(path, ("Clients", "A", "y"), tag)
        self.assertEqual([e["name"] for e in self.store.list(path)], ["keep.txt"])

    def app(self):
        grants = Grants(os.path.join(self.root, ".ledgetop", "grants.json"), frozenset({OWNER}))
        grants.save([{"path": "Clients/A/Proj", "staff": [KOLIN]}])
        return App(self.store, grants, FakeDirectory(), jwks(), ISSUER, AUDIENCE)

    def test_concurrent_owner_edits_keep_a_revoke(self):
        """An unrelated grant for Clients/B is being written while Proj is revoked; both edits must survive."""
        app = self.app()
        first, outcome, started, real_dump = [], {}, threading.Event(), json.dump

        def run(name, body):
            try:
                outcome[name] = app.set_grant(body)
            except Exception as error:  # recorded, so the assertions below show it
                outcome[name] = error

        def dump(*args, **kw):
            if threading.current_thread() in first and not started.is_set():
                started.set()
                revoker = threading.Thread(target=run, args=("revoke", {"path": "Clients/A/Proj", "staff": [], "base": [KOLIN]}))
                revoker.start()
                revoker.join(2)  # old code: finishes here, inside B's write; serialized code: waits for B
                first.append(revoker)
            return real_dump(*args, **kw)

        with mock.patch("json.dump", dump):
            worker = threading.Thread(target=run, args=("grant", {"path": "Clients/B", "staff": [KOLIN], "base": []}))
            first.append(worker)
            worker.start()
            worker.join(10)
            first[1].join(10)
        self.assertTrue(started.is_set())
        self.assertIsInstance(outcome.get("grant"), list, outcome)
        self.assertIsInstance(outcome.get("revoke"), list, outcome)
        self.assertEqual(app.grant_rows(), [{"path": "Clients/B", "staff": [KOLIN]}])
        self.assertIsNone(app.grants.access(KOLIN, ("Clients", "A", "Proj", "v.mp4")))
        self.assertEqual(app.grants.access(KOLIN, ("Clients", "B")), EDIT)
        self.assertEqual([n for n in os.listdir(os.path.join(self.root, ".ledgetop")) if n != "grants.json"], [])

    def test_stale_grant_page_save_is_refused(self):
        app = self.app()
        app.set_grant({"path": "Clients/A/Proj", "staff": [], "base": [KOLIN]})  # another tab revoked Kolin
        with self.assertRaises(StoreError) as stale:
            app.set_grant({"path": "Clients/A/Proj", "staff": [KOLIN, OWNER], "base": [KOLIN]})
        self.assertEqual(stale.exception.status, 409)
        self.assertIsNone(app.grants.access(KOLIN, ("Clients", "A", "Proj")))


if __name__ == "__main__":
    unittest.main()
