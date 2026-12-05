"""HTTP API for the Windows client. Every request carries the Access JWT that Cloudflare adds at the edge."""
from __future__ import annotations

import json
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

from .auth import AuthError, Jwks, StaffDirectory, verify_access_jwt
from .grants import EDIT, Grants
from .store import Store, StoreError, parts_of

MAX_UPLOAD = 256 * 1024**3
RANGE = re.compile(r"bytes=(\d+)-(\d*)\Z")


class App:
    def __init__(self, store: Store, grants: Grants, directory: StaffDirectory, jwks: Jwks, issuer: str, audience: str):
        self.store, self.grants, self.directory = store, grants, directory
        self.jwks, self.issuer, self.audience = jwks, issuer, audience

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

    def log_message(self, format, *args):  # paths and names are not logged
        pass

    def reply(self, status, body=None, headers=()):
        data = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        for name, value in headers:
            self.send_header(name, value)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data and self.command != "HEAD":
            self.wfile.write(data)

    def handle_any(self):
        url = urlsplit(self.path)
        query = {k: v[0] for k, v in parse_qs(url.query, keep_blank_values=True).items()}
        try:
            if url.path == "/health" and self.command == "GET":
                return self.reply(200, {"ok": True})
            staff = self.app.staff(self.headers)
            route = (self.command, url.path)
            parts = parts_of(query.get("path", ""))
            if route == ("GET", "/v1/me"):
                return self.reply(200, {"id": staff.id, "email": staff.email, "name": staff.name})
            if route == ("GET", "/v1/list"):
                return self.reply(200, self.app.list(staff, parts))
            if route in (("GET", "/v1/file"), ("HEAD", "/v1/file")):
                self.app.need(staff, parts)
                return self.send_file(parts)
            if route == ("PUT", "/v1/file"):
                self.app.need(staff, parts)
                length = int(self.headers.get("Content-Length", "-1"))
                if not 0 <= length <= MAX_UPLOAD:
                    raise StoreError(411, "length-required")
                tag = self.app.store.write(parts, self.rfile, length, self.headers.get("If-Match"), self.headers.get("If-None-Match"))
                return self.reply(200, {"etag": tag}, [("ETag", tag)])
            if route == ("DELETE", "/v1/file"):
                self.app.need_removable(staff, parts)
                self.app.store.delete(parts, self.headers.get("If-Match"))
                return self.reply(204)
            if route == ("POST", "/v1/mkdir"):
                self.app.need(staff, parts)
                self.app.store.mkdir(parts)
                return self.reply(204)
            if route == ("POST", "/v1/move"):
                target = parts_of(query.get("to", ""))
                self.app.need_removable(staff, parts)
                self.app.need(staff, target)
                self.app.store.move(parts, target, self.headers.get("If-Match"))
                return self.reply(204)
            return self.reply(404, {"error": "unknown-route"})
        except (AuthError, StoreError) as error:
            self.close_connection = self.command == "PUT"  # an unread upload body can't be reused
            return self.reply(error.status, {"error": error.code})
        except ValueError:
            self.close_connection = True
            return self.reply(400, {"error": "bad-request"})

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


def serve(app: App, host: str, port: int):
    handler = type("BoundHandler", (Handler,), {"app": app})
    server = ThreadingHTTPServer((host, port), handler)
    server.daemon_threads = True
    server.serve_forever()
