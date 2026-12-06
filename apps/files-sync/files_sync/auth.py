"""Cloudflare Access JWT verification (RS256, standard library) and the Ops staff lookup."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import math
import threading
import time
import urllib.request
from dataclasses import dataclass


class AuthError(Exception):
    def __init__(self, status=401, code="unauthenticated"):
        self.status, self.code = status, code
        super().__init__(code)


def b64url(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


# DER prefix of DigestInfo for SHA-256 (RFC 8017 section 9.2, note 1).
SHA256_PREFIX = bytes.fromhex("3031300d060960864801650304020105000420")


def rsa_pkcs1_sha256_verify(n: int, e: int, message: bytes, signature: bytes) -> bool:
    """Verify by building the expected encoded block and comparing it whole, never by parsing the decrypted one."""
    k = (n.bit_length() + 7) // 8
    if len(signature) != k or k < 256:  # Access keys are 2048-bit or larger
        return False
    s = int.from_bytes(signature, "big")
    if s >= n:
        return False
    em = pow(s, e, n).to_bytes(k, "big")
    t = SHA256_PREFIX + hashlib.sha256(message).digest()
    expected = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return hmac.compare_digest(em, expected)


def parse_jwks(document) -> dict[str, tuple[int, int]]:
    """RS256 keys by kid. Raises ValueError (the last good keys stay) unless it is {"keys": [...]} with every RS256 key
    sound: n of 2048 bits or more, e odd and above 1. Other key types and algorithms are skipped, so a set with none
    left (like {"keys": []}) is a valid withdrawal of every key."""
    if not isinstance(document, dict) or not isinstance(document.get("keys"), list):
        raise ValueError("not a JWKS")
    keys = {}
    for k in document["keys"]:
        if not isinstance(k, dict) or not isinstance(k.get("kty"), str) or not k["kty"]:
            raise ValueError("bad key")
        if k["kty"] == "RSA" and "alg" in k and not (isinstance(k["alg"], str) and k["alg"]):
            raise ValueError("bad alg")  # absent alg is fine; a present one must say something
        if k["kty"] != "RSA" or k.get("alg", "RS256") != "RS256":
            continue
        kid, n, e = k.get("kid"), k.get("n"), k.get("e")
        if not all(isinstance(v, str) and v for v in (kid, n, e)):
            raise ValueError("incomplete RSA key")
        n, e = int.from_bytes(b64url(n), "big"), int.from_bytes(b64url(e), "big")  # Base64urlUInt
        if n.bit_length() < 2048 or e <= 1 or e % 2 == 0:
            raise ValueError("unusable RSA key")
        keys[kid] = (n, e)
    return keys


class Jwks:
    """Public keys by kid. Refetched every `ttl` seconds and on an unknown kid, at most once per `backoff` seconds and
    never under the lock: other requests keep using the last good keys meanwhile. With no key for the kid and a
    failed fetch, requests get 503. Staging and production mount the JWKS as a file unless egress to the issuer is open."""

    def __init__(self, url: str, ttl=600, fetch=None, backoff=30):
        self.url, self.ttl, self.backoff = url, ttl, backoff
        self.fetch = fetch or (lambda u: urllib.request.urlopen(u, timeout=10).read())
        self.keys: dict[str, tuple[int, int]] = {}
        self.loaded = self.attempted = -math.inf
        self.fetching = self.failed = False
        self.lock = threading.Lock()

    def key(self, kid: str):
        with self.lock:
            now = time.monotonic()
            due = kid not in self.keys or now - self.loaded > self.ttl
            go = due and not self.fetching and now - self.attempted >= self.backoff
            if go:
                self.fetching, self.attempted = True, now
        if go:
            try:
                keys = parse_jwks(json.loads(self.fetch(self.url)))
            except Exception:
                keys = None  # unreachable or malformed: the last good keys stay
            with self.lock:
                self.fetching, self.failed = False, keys is None
                if keys is not None:
                    self.keys, self.loaded = keys, now
        with self.lock:
            found = self.keys.get(kid)
            if found is None and (self.failed or not self.keys):
                raise AuthError(503, "keys-unavailable")
            return found


def verify_access_jwt(token: str, jwks: Jwks, issuer: str, audience: str, now=None) -> dict:
    try:
        header_b64, payload_b64, signature_b64 = token.split(".")
        header = json.loads(b64url(header_b64))
        claims = json.loads(b64url(payload_b64))
        signature = b64url(signature_b64)
    except (ValueError, TypeError):
        raise AuthError()
    if not isinstance(header, dict) or header.get("alg") != "RS256" or not isinstance(claims, dict):
        raise AuthError()
    key = jwks.key(str(header.get("kid", "")))
    if key is None or not rsa_pkcs1_sha256_verify(*key, f"{header_b64}.{payload_b64}".encode(), signature):
        raise AuthError()
    now = time.time() if now is None else now
    audiences = claims.get("aud") if isinstance(claims.get("aud"), list) else [claims.get("aud")]
    exp, nbf = claims.get("exp"), claims.get("nbf", 0)
    finite = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)
    if claims.get("iss") != issuer or audience not in audiences or not finite(exp) \
            or exp < now or not finite(nbf) or nbf > now + 60:
        raise AuthError()
    if not isinstance(claims.get("sub"), str) or not claims["sub"] or not isinstance(claims.get("email"), str):
        raise AuthError()
    return claims


@dataclass(frozen=True)
class Staff:
    id: str
    email: str
    name: str


# shortcut: reads rqlite directly with a query-only user that can read every Ops table; before production, switch to a
# narrow Ops staff endpoint or a per-table proxy (Lead decision, production gate with Hermes).
STAFF_QUERY = ("SELECT id, email, display_name FROM staff_users WHERE status = 'active' "
               "AND (access_subject = ? OR (access_subject IS NULL AND lower(email) = lower(?)))")


class StaffDirectory:
    """Active Ops staff, read from the Ops rqlite database with linearizable reads. Cached briefly per subject."""

    def __init__(self, url: str, authorization: str | None, ttl=60, post=None):
        self.url = url.rstrip("/") + "/db/query?level=linearizable"
        self.authorization, self.ttl = authorization, ttl
        self.post = post or self._post
        self.cache: dict[tuple[str, str], tuple[float, Staff | None]] = {}
        self.lock = threading.Lock()

    def _post(self, url, body):
        request = urllib.request.Request(url, data=body, method="POST", headers={"Content-Type": "application/json"})
        if self.authorization:
            request.add_header("Authorization", self.authorization)
        return urllib.request.urlopen(request, timeout=10).read()

    def _query(self, sql, *args):
        result = json.loads(self.post(self.url, json.dumps([[sql, *args]]).encode()))["results"][0]
        if "error" in result:
            raise AuthError(503, "directory-unavailable")
        return [dict(zip(result["columns"], row)) for row in result.get("values") or []]

    def find(self, subject: str, email: str) -> Staff | None:
        key = (subject, email.lower())
        with self.lock:
            hit = self.cache.get(key)
            if hit and time.monotonic() - hit[0] < self.ttl:
                return hit[1]
        rows = self._query(STAFF_QUERY, subject, email)
        staff = Staff(rows[0]["id"], rows[0]["email"], rows[0]["display_name"] or rows[0]["email"]) if len(rows) == 1 else None
        with self.lock:
            self.cache[key] = (time.monotonic(), staff)
        return staff

    def all_active(self) -> list[Staff]:
        rows = self._query("SELECT id, email, display_name FROM staff_users WHERE status = 'active' ORDER BY display_name")
        return [Staff(r["id"], r["email"], r["display_name"] or r["email"]) for r in rows]
