"""python -m files_sync --config /config/files-sync.json

Config (no secrets inline): {"listen": "0.0.0.0:8080", "dataRoot": "/data", "issuer": "https://<team>.cloudflareaccess.com",
"audience": "<Access AUD>", "jwksUrl": "<issuer>/cdn-cgi/access/certs", "rqliteUrl": "http://rqlite-ops:4001",
"rqliteAuthFile": "/secrets/rqlite-auth", "ownerStaffIds": ["<Beau's staff id>"]}
Isolated staging, which has no reachable JWKS URL: "jwksFile": "/issuer/jwks" instead of "jwksUrl".
kubelet probes use "healthListen" (default 0.0.0.0:8081), apart from the API's connection cap.
"""
import argparse
import json
import os

from .auth import Jwks, StaffDirectory
from .grants import Grants
from .server import App, serve
from .store import RESERVED, Store


def jwks(config):
    if config.get("jwksFile"):
        path = config["jwksFile"]
        return Jwks(path, fetch=lambda _: open(path, "rb").read())
    return Jwks(config["jwksUrl"])


def main():
    parser = argparse.ArgumentParser(prog="files_sync")
    parser.add_argument("--config", required=True)
    config = json.load(open(parser.parse_args().config, encoding="utf-8"))
    owners = frozenset(config["ownerStaffIds"])
    if not owners or not os.path.isdir(config["dataRoot"]):
        raise SystemExit("files_sync: ownerStaffIds and an existing dataRoot are required")
    authorization = None
    if config.get("rqliteAuthFile"):
        authorization = open(config["rqliteAuthFile"], encoding="utf-8").read().strip()
    app = App(Store(config["dataRoot"]), Grants(os.path.join(config["dataRoot"], RESERVED, "grants.json"), owners),
              StaffDirectory(config["rqliteUrl"], authorization), jwks(config), config["issuer"], config["audience"])
    host, port = config.get("listen", "0.0.0.0:8080").rsplit(":", 1)
    health_host, health_port = config.get("healthListen", "0.0.0.0:8081").rsplit(":", 1)
    serve(app, host, int(port), health=(health_host, int(health_port)))


main()
