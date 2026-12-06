"""Check of the live staging add-on (STAGING-LIVE.md). Exit 0: OK. 1: a check failed. 2: an input couldn't be read.

    check-staging-live.py                       # the authored templates against staging.yaml (CI, offline)
    check-staging-live.py --filled --base <live Deployment JSON> --config <filled json> --patch <filled patch>

The patched Deployment must equal the base with exactly the intended edits: the data volume becomes read-only NFS,
its mount read-only, the issuer volume and mount go, fsGroup and fsGroupChangePolicy go. Anything else differs: fail.
--filled also requires concrete values (no REPLACE_WITH left, a real issuer/audience/owner/NFS binding).
"""
import argparse
import copy
import ipaddress
import json
import os
import re
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
FIXED = {"listen": "0.0.0.0:8080", "dataRoot": "/data", "rqliteUrl": "http://rqlite-ops:4001",
         "rqliteAuthFile": "/secrets/rqlite-auth"}


def walk(doc, path):
    keys = [k.replace("~1", "/").replace("~0", "~") for k in path.split("/")[1:]]
    for key in keys[:-1]:
        doc = doc[int(key)] if isinstance(doc, list) else doc[key]
    return doc, (int(keys[-1]) if isinstance(doc, list) else keys[-1])


def apply(doc, ops):
    """RFC 6902 test/replace/remove, the only ops allowed. A missing path fails."""
    for op in ops:
        assert set(op) <= {"op", "path", "value"} and op["op"] in ("test", "replace", "remove"), f"op not allowed: {op}"
        try:
            parent, key = walk(doc, op["path"])
            current = parent[key]
        except (KeyError, IndexError, TypeError, ValueError):
            raise AssertionError(f"patch path not found: {op['path']}")
        if op["op"] == "test":
            assert current == op["value"], f"test failed at {op['path']}: {current!r}"
        elif op["op"] == "replace":
            parent[key] = op["value"]
        else:
            del parent[key]
    return doc


def strings(node):
    if isinstance(node, dict):
        for value in node.values():
            yield from strings(value)
    elif isinstance(node, list):
        for value in node:
            yield from strings(value)
    elif isinstance(node, str):
        yield node


def expected_from(base, nfs):
    """The base with only the intended edits, made by name; everything else stays as it was."""
    want = copy.deepcopy(base)
    pod = want["spec"]["template"]["spec"]
    pod["volumes"] = [{"name": "data", "nfs": nfs} if v["name"] == "data" else v
                      for v in pod["volumes"] if v["name"] != "issuer"]
    container = pod["containers"][0]
    container["volumeMounts"] = [{"name": "data", "mountPath": "/data", "readOnly": True} if m["name"] == "data" else m
                                 for m in container["volumeMounts"] if m["name"] != "issuer"]
    del pod["securityContext"]["fsGroup"], pod["securityContext"]["fsGroupChangePolicy"]
    return want


def check(args):
    base = args.base or os.path.join(HERE, "staging.yaml")
    docs = list(yaml.safe_load_all(open(base, encoding="utf-8")))
    deployments = [d for d in docs if d and d.get("kind") == "Deployment"]
    assert len(deployments) == 1, f"{base}: expected one Deployment"
    before = deployments[0]
    assert before["metadata"]["name"] == "files-sync" and before["metadata"]["namespace"] == "ltops-staging", before["metadata"]
    patch = yaml.safe_load(open(args.patch, encoding="utf-8"))
    config = json.load(open(args.config, encoding="utf-8"))
    policy = yaml.safe_load(open(args.egress, encoding="utf-8"))

    assert isinstance(patch, list), "the patch must be a list of ops"
    after = apply(copy.deepcopy(before), patch)
    pod = after["spec"]["template"]["spec"]
    nfs = next((v.get("nfs") for v in pod["volumes"] if v["name"] == "data"), None)
    assert isinstance(nfs, dict) and set(nfs) == {"server", "path", "readOnly"} and nfs["readOnly"] is True, nfs
    assert after == expected_from(before, nfs), "the patch changes more than the intended fields"
    # The safety properties themselves, whatever the base held.
    container = pod["containers"][0]
    mounts = {m["name"]: m for m in container["volumeMounts"]}
    assert mounts["config"] == {"name": "config", "mountPath": "/config", "readOnly": True}, mounts["config"]
    assert mounts["data"] == {"name": "data", "mountPath": "/data", "readOnly": True}, mounts["data"]
    assert pod["securityContext"].get("runAsNonRoot") is True and "fsGroup" not in pod["securityContext"], pod["securityContext"]
    assert container["securityContext"].get("readOnlyRootFilesystem") is True, container["securityContext"]
    assert container["securityContext"].get("allowPrivilegeEscalation") is False, container["securityContext"]

    assert set(config) == set(FIXED) | {"issuer", "audience", "jwksUrl", "ownerStaffIds"}, sorted(config)
    assert all(config[k] == v for k, v in FIXED.items()), config
    assert "jwksFile" not in config and config["jwksUrl"] == config["issuer"] + "/cdn-cgi/access/certs", config
    owners = config["ownerStaffIds"]
    assert isinstance(owners, list) and len(owners) == 1 and isinstance(owners[0], str) and owners[0].strip(), owners

    spec = policy["spec"]
    assert policy["kind"] == "NetworkPolicy" and policy["metadata"] == {"name": "files-sync-access-keys", "namespace": "ltops-staging"}
    assert spec["policyTypes"] == ["Egress"] and "ingress" not in spec, spec
    assert spec["podSelector"] == {"matchLabels": {"app.kubernetes.io/name": "files-sync"}}, spec
    assert len(spec["egress"]) == 1 and spec["egress"][0]["ports"] == [{"protocol": "TCP", "port": 443}], spec
    peers = spec["egress"][0]["to"]
    assert 1 <= len(peers) <= 32, f"{len(peers)} egress ranges"
    for peer in peers:
        assert set(peer) == {"ipBlock"} and set(peer["ipBlock"]) == {"cidr"}, peer
        network = ipaddress.ip_network(peer["ipBlock"]["cidr"])
        assert network.version == 4 and network.is_global and network.prefixlen >= 12, peer

    if args.filled:
        left = [s for s in list(strings(patch)) + list(strings(config)) if "REPLACE_WITH" in s]
        assert not left, f"placeholders left: {left}"
        assert re.fullmatch(r"https://[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com", config["issuer"]), config["issuer"]
        assert re.fullmatch(r"[0-9a-f]{64}", config["audience"]), "audience must be the app's 64-hex AUD tag"
        assert re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", owners[0]), owners
        server = ipaddress.ip_address(nfs["server"])
        assert server.version == 4 and server.is_private and not server.is_loopback, nfs["server"]
        assert re.fullmatch(r"/[A-Za-z0-9_./ -]+", nfs["path"]) and ".." not in nfs["path"].split("/"), nfs["path"]
    return f"OK ({'filled' if args.filled else 'templates'}): only the intended Deployment fields change; config, NFS " \
           f"binding and {len(peers)} egress ranges checked"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--filled", action="store_true")
    parser.add_argument("--base")
    parser.add_argument("--patch", default=os.path.join(HERE, "staging-live.patch.yaml"))
    parser.add_argument("--config", default=os.path.join(HERE, "staging-live.config.json"))
    parser.add_argument("--egress", default=os.path.join(HERE, "staging-live-egress.yaml"))
    args = parser.parse_args()
    try:
        print("staging-live check " + check(args))
    except AssertionError as error:
        print(f"staging-live check FAILED: {error}", file=sys.stderr)
        sys.exit(1)
    except Exception as error:  # unreadable or malformed input: not a pass, and not a check result either
        print(f"staging-live check ERROR: {type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(2)


main()
