"""HTTP API for the Windows client. Every request carries the Access JWT that Cloudflare adds at the edge."""
from __future__ import annotations

import json
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from .admin import PAGE, FolderIndex
from .auth import AuthError, Jwks, StaffDirectory, verify_access_jwt
from .grants import EDIT, Grants, StaleGrant
from .store import Store, StoreError, parts_of

MAX_UPLOAD = 256 * 1024**3
MAX_THREADS = 64
BODY_ROUTES = {("PUT", "/v1/file"), ("PUT", "/v1/admin/grants")}  # the only routes that read a request body
RANGE = re.compile(r"bytes=(\d+)-(\d*)\Z")


class App:
    def __init__(self, store: Store, grants: Grants, directory: StaffDirectory, jwks: Jwks, issuer: str, audience: str):
        self.store, self.grants, self.directory = store, grants, directory
        self.jwks, self.issuer, self.audience = jwks, issuer, audience
        self.folders = FolderIndex(store.root)
        # Grant edits and folder deletes/moves take turns, so a delete never removes a folder granted after its check.
        # Order: this lock, then the store's and the grants' own locks.
        self.policy = threading.Lock()

    def owner(self, staff, headers):
        """Owner only, and only from this page: the custom header forces a CORS preflight, which is never allowed."""
        origin = headers.get("Origin")
        if staff.id not in self.grants.owners or headers.get("X-Files-Admin") != "1"                 or (origin is not None and origin != "https://" + headers.get("Host", "")):
            raise StoreError(403, "owner-only")

    def grant_rows(self):
        return [{"path": "/".join(path), "staff": sorted(staff)} for path, staff in self.grants.snapshot()]

    def set_grant(self, body):
        if not isinstance(body, dict):
            raise StoreError(400, "bad-grant")
        path, ids, base = body.get("path"), body.get("staff"), body.get("base")
        parts = parts_of(path)
        if not parts or not isinstance(ids, list) or not isinstance(base, list) or any(not isinstance(i, str) for i in base):
            raise StoreError(400, "bad-grant")
        active = {s.id for s in self.directory.all_active()}
        if any(not isinstance(i, str) or i not in active for i in ids):
            raise StoreError(400, "unknown-staff")
        with self.policy:
            if not self.store.info(parts)["dir"]:
                raise StoreError(400, "bad-grant")
            try:
                self.grants.set(parts, ids, base)
            except StaleGrant:
                raise StoreError(409, "stale")  # someone changed this folder since the page loaded it
        return self.grant_rows()

    def staff(self, headers):
        token = headers.get("Cf-Access-Jwt-Assertion")
        if not token:
            raise AuthError()
        claims = verify_access_jwt(token, self.jwks, self.issuer, self.audience)
        staff = self.directory.find(claims["sub"], claims["email"])
        if staff is None:
            raise AuthError(403, "not-staff")
        return staff

    def need(self, staff, parts, level=EDIT):
        access = self.grants.access(staff.id, parts)
        if access is None or (level == EDIT and access != EDIT):
            raise StoreError(404, "not-found")  # no difference between hidden and missing
        return access

    def need_removable(self, staff, parts):
        """Staff can't delete or move a granted folder or any folder that holds one (anyone's grant)."""
        self.need(staff, parts)
        if self.grants.protected(staff.id, parts):
            raise StoreError(403, "granted-folder")

    def list(self, staff, parts):
        access = self.need(staff, parts, level=None)
        entries = self.store.list(parts)
        if access != EDIT:
            entries = [e for e in entries if self.grants.access(staff.id, parts + (e["name"],)) is not None]
        for entry in entries:
            entry["access"] = EDIT if access == EDIT else self.grants.access(staff.id, parts + (entry["name"],))
        return {"path": "/".join(parts), "access": access, "entries": entries}


class Handler(BaseHTTPRequestHandler):
    app: App
    protocol_version = "HTTP/1.1"
    server_version = "files-sync"
    timeout = 120  # seconds of socket silence before a connection is dropped

    def version_string(self):  # no Python version in the Server header
        return self.server_version

    def send_response(self, *args, **kwargs):
        self.started = True
        super().send_response(*args, **kwargs)

    def log_message(self, format, *args):  # paths and names are not logged
        pass

    def reply(self, status, body=None, headers=()):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        if self.close_connection:
            self.send_header("Connection", "close")
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data and self.command != "HEAD":
            self.wfile.write(data)

    def handle_any(self):
        url = urlsplit(self.path)
        self.started = False
        try:
            # A body this route doesn't read would be parsed as the next request on a reused connection, so such a
            # connection is closed after the reply. Chunked bodies are refused outright.
            route = (self.command, url.path)
            if self.headers.defects:  # a line the parser couldn't read would hide every header after it
                self.close_connection = True
                raise StoreError(400, "bad-header")
            if "Transfer-Encoding" in self.headers:
                self.close_connection = True
                raise StoreError(400, "transfer-encoding")
            lengths = self.headers.get_all("Content-Length") or []
            declared = lengths[0] if lengths else None
            if len(lengths) > 1 or (declared is not None and not (declared.isascii() and declared.isdigit())):  # repeated: which one frames the body?
                self.close_connection = True
                raise StoreError(400, "bad-length")
            length = None if declared is None else int(declared)
            if declared not in (None, "0") and route not in BODY_ROUTES:
                self.close_connection = True
            query = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
            if url.path == "/health" and self.command == "GET":
                return self.reply(200, {"ok": True})
            staff = self.app.staff(self.headers)
            parts = parts_of(query.get("path", ""))
            # Cross-site forms can't set custom headers, and the preflight they'd need is never answered.
            if self.command not in ("GET", "HEAD") and not url.path.startswith("/v1/admin/") \
                    and self.headers.get("X-Files-Client") != "1":
                raise StoreError(403, "client-header-required")
            if route == ("GET", "/admin"):
                if staff.id not in self.app.grants.owners:
                    raise StoreError(403, "owner-only")
                return self.send_page()
            if url.path.startswith("/v1/admin/"):
                self.app.owner(staff, self.headers)
                if route == ("GET", "/v1/admin/search"):
                    return self.reply(200, self.app.folders.search(query.get("q", "")))
                if route == ("GET", "/v1/admin/staff"):
                    return self.reply(200, [{"id": s.id, "name": s.name, "owner": s.id in self.app.grants.owners}
                                            for s in self.app.directory.all_active()])
                if route == ("GET", "/v1/admin/grants"):
                    return self.reply(200, self.app.grant_rows())
                if route == ("PUT", "/v1/admin/grants"):
                    if length is None or not 0 < length <= 65536:
                        raise StoreError(400, "bad-grant")
                    body = self.rfile.read(length)
                    if len(body) != length:  # the client stopped early: nothing is decided on part of a body
                        self.close_connection = True
                        raise StoreError(400, "short-body")
                    return self.reply(200, self.app.set_grant(json.loads(body)))
            if route == ("GET", "/v1/me"):
                return self.reply(200, {"id": staff.id, "email": staff.email, "name": staff.name})
            if route == ("GET", "/v1/list"):
                return self.reply(200, self.app.list(staff, parts))
            if route in (("GET", "/v1/file"), ("HEAD", "/v1/file")):
                self.app.need(staff, parts)
                return self.send_file(parts)
            if route == ("PUT", "/v1/file"):
                self.app.need(staff, parts)
                if length is None or not 0 <= length <= MAX_UPLOAD:
                    raise StoreError(411, "length-required")
                tag = self.app.store.write(parts, self.rfile, length, self.headers.get("If-Match"), self.headers.get("If-None-Match"))
                return self.reply(200, {"etag": tag}, [("ETag", tag)])
            if route == ("DELETE", "/v1/file"):
                with self.app.policy:
                    self.app.need_removable(staff, parts)
                    self.app.store.delete(parts, self.headers.get("If-Match"))
                return self.reply(204)
            if route == ("POST", "/v1/mkdir"):
                self.app.need(staff, parts)
                self.app.store.mkdir(parts)
                return self.reply(204)
            if route == ("POST", "/v1/move"):
                target = parts_of(query.get("to", ""))
                with self.app.policy:
                    self.app.need_removable(staff, parts)
                    self.app.need(staff, target)
                    self.app.store.move(parts, target, self.headers.get("If-Match"))
                return self.reply(204)
            return self.reply(404, {"error": "unknown-route"})
        except (AuthError, StoreError) as error:
            self.close_connection = self.close_connection or self.command == "PUT"  # an unread upload body can't be reused
            return self.reply(error.status, {"error": error.code})
        except ValueError:
            self.close_connection = True
            return self.reply(400, {"error": "bad-request"})
        except Exception as error:  # no traceback to the client; a reply already under way is cut off instead
            self.close_connection = True
            print(f"files-sync: {self.command} failed: {type(error).__name__}", file=sys.stderr)
            if not self.started:
                try:
                    self.reply(500, {"error": "internal"})
                except OSError:
                    pass

    def send_page(self):
        data = PAGE.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, parts):
        handle, st = self.app.store.open_read(parts)
        with handle:
            start, end = 0, st.st_size - 1
            ranged = self.headers.get("Range")
            if ranged:
                match = RANGE.match(ranged)
                if not match or int(match[1]) >= st.st_size:
                    return self.reply(416, None, [("Content-Range", f"bytes */{st.st_size}")])
                start, end = int(match[1]), min(int(match[2]) if match[2] else st.st_size - 1, st.st_size - 1)
                if end < start:
                    return self.reply(416, None, [("Content-Range", f"bytes */{st.st_size}")])
            tag = f'"{st.st_size:x}-{st.st_mtime_ns:x}"'
            self.send_response(206 if ranged else 200)
            self.send_header("ETag", tag)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(end - start + 1 if st.st_size else 0))
            if ranged:
                self.send_header("Content-Range", f"bytes {start}-{end}/{st.st_size}")
            self.end_headers()
            if self.command == "GET" and st.st_size:
                handle.seek(start)
                remaining = end - start + 1
                while remaining:
                    chunk = handle.read(min(1024 * 1024, remaining))
                    if not chunk:
                        self.close_connection = True  # the file shrank mid-read; the client sees a short body
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

    do_GET = do_HEAD = do_PUT = do_DELETE = do_POST = handle_any


class BoundedServer(ThreadingHTTPServer):
    """At most MAX_THREADS connections at once; more are closed straight away."""
    slots = threading.BoundedSemaphore(MAX_THREADS)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


class HealthHandler(BaseHTTPRequestHandler):
    """kubelet probes only, on their own port: idle proxy connections filling the API's slots can't fail them."""
    server_version = "files-sync"
    timeout = 5

    def version_string(self):
        return self.server_version

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        ok = self.path == "/health"
        data = b'{"ok": true}' if ok else b""
        self.send_response(200 if ok else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def health_server(host: str, port: int) -> ThreadingHTTPServer:
    server = ThreadingHTTPServer((host, port), HealthHandler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def serve(app: App, host: str, port: int, health=None):
    if health:
        health_server(*health)
    handler = type("BoundHandler", (Handler,), {"app": app})
    server = BoundedServer((host, port), handler)
    server.daemon_threads = True
    server.serve_forever()
