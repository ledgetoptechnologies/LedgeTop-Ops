"""Synthetic RSA keys and Access-style tokens for tests only."""
import base64
import hashlib
import json
import secrets
import time

from files_sync.auth import SHA256_PREFIX

ISSUER, AUDIENCE = "https://synthetic.cloudflareaccess.test", "synthetic-files-aud"


def _probable_prime(bits):
    while True:
        n = secrets.randbits(bits) | (1 << bits - 1) | 1
        if all(n % p for p in (3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37)) and all(
                pow(a, n - 1, n) == 1 for a in (2, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37)) and _miller_rabin(n):
            return n


def _miller_rabin(n, rounds=20):
    d, r = n - 1, 0
    while d % 2 == 0:
        d, r = d // 2, r + 1
    for _ in range(rounds):
        x = pow(secrets.randbelow(n - 3) + 2, d, n)
        if x in (1, n - 1):
            continue
        for _ in range(r - 1):
            x = pow(x, 2, n)
            if x == n - 1:
                break
        else:
            return False
    return True


def keypair():
    e = 65537
    while True:
        p, q = _probable_prime(1024), _probable_prime(1024)
        n, phi = p * q, (p - 1) * (q - 1)
        if p != q and n.bit_length() == 2048 and phi % e:
            return n, e, pow(e, -1, phi)


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def sign(key, header, claims):
    n, _, d = key
    k = (n.bit_length() + 7) // 8
    signing_input = f"{b64(json.dumps(header).encode())}.{b64(json.dumps(claims).encode())}"
    t = SHA256_PREFIX + hashlib.sha256(signing_input.encode()).digest()
    em = b"\x00\x01" + b"\xff" * (k - len(t) - 3) + b"\x00" + t
    return signing_input + "." + b64(pow(int.from_bytes(em, "big"), d, n).to_bytes(k, "big"))


def token(key, kid="k1", **overrides):
    claims = {"iss": ISSUER, "aud": [AUDIENCE], "sub": "subject-1", "email": "staff@example.test",
              "exp": int(time.time()) + 600, "iat": int(time.time())}
    claims.update(overrides)
    return sign(key, {"alg": "RS256", "kid": kid}, {k: v for k, v in claims.items() if v is not None})


def jwks_document(key, kid="k1"):
    n, e, _ = key
    return json.dumps({"keys": [{"kty": "RSA", "kid": kid, "alg": "RS256",
                                 "n": b64(n.to_bytes(256, "big")), "e": b64(e.to_bytes(3, "big"))}]}).encode()


KEY = keypair()
