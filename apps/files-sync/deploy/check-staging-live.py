"""Offline check of the live staging add-on (STAGING-LIVE.md): applies staging-live.patch.yaml to the files-sync
Deployment in staging.yaml and checks the result, the config template and the egress policy. Needs PyYAML.
    python3 apps/files-sync/deploy/check-staging-live.py [patch-file]   # a filled copy may be passed instead
"""
import copy
import ipaddress
import json
import os
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))


def walk(doc, path):
    keys = [k.replace("~1", "/").replace("~0", "~") for k in path.split("/")[1:]]
    for key in keys[:-1]:
        doc = doc[int(key)] if isinstance(doc, list) else doc[key]
    return doc, (int(keys[-1]) if isinstance(doc, list) else keys[-1])


def apply(doc, ops):
    """RFC 6902 test/replace/remove: the only ops the patch uses. An op on a missing path raises."""
    for op in ops:
        parent, key = walk(doc, op["path"])
        if op["op"] == "test":
            assert parent[key] == op["value"], f"test failed at {op['path']}: {parent[key]!r}"
        elif op["op"] == "replace":
            parent[key]  # must exist
            parent[key] = op["value"]
        elif op["op"] == "remove":
            del parent[key]
        else:
            raise AssertionError(f"unexpected op {op['op']}")
    return doc


def main():
    patch_file = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "staging-live.patch.yaml")
    docs = list(yaml.safe_load_all(open(os.path.join(HERE, "staging.yaml"), encoding="utf-8")))
    before = next(d for d in docs if d["kind"] == "Deployment")
    after = apply(copy.deepcopy(before), yaml.safe_load(open(patch_file, encoding="utf-8")))

    pod = after["spec"]["template"]["spec"]
    container = pod["containers"][0]
    volumes = {v["name"]: v for v in pod["volumes"]}
    mounts = {m["name"]: m for m in container["volumeMounts"]}
    assert sorted(volumes) == ["config", "data", "rqlite"], volumes
    assert sorted(mounts) == ["config", "data", "rqlite"], mounts
    data = volumes["data"]
    assert set(data) == {"name", "nfs"} and data["nfs"]["readOnly"] is True, data
    assert mounts["data"] == {"name": "data", "mountPath": "/data", "readOnly": True}, mounts["data"]
    assert "fsGroup" not in pod["securityContext"] and "fsGroupChangePolicy" not in pod["securityContext"]
    # Nothing else changes: same pod spec once the four touched fields are put back.
    old = before["spec"]["template"]["spec"]
    restored = copy.deepcopy(pod)
    restored["volumes"], restored["containers"][0]["volumeMounts"] = old["volumes"], old["containers"][0]["volumeMounts"]
    restored["securityContext"] = old["securityContext"]
    assert restored == old and after["metadata"] == before["metadata"]
    assert {k: v for k, v in after["spec"].items() if k != "template"} == \
        {k: v for k, v in before["spec"].items() if k != "template"}

    config = json.load(open(os.path.join(HERE, "staging-live.config.json"), encoding="utf-8"))
    assert "jwksFile" not in config and config["jwksUrl"] == config["issuer"] + "/cdn-cgi/access/certs", config
    assert config["dataRoot"] == "/data" and config["rqliteAuthFile"] == "/secrets/rqlite-auth", config
    assert config["rqliteUrl"] == "http://rqlite-ops:4001" and len(config["ownerStaffIds"]) == 1, config

    policy = yaml.safe_load(open(os.path.join(HERE, "staging-live-egress.yaml"), encoding="utf-8"))
    spec = policy["spec"]
    assert policy["metadata"]["namespace"] == "ltops-staging" and spec["policyTypes"] == ["Egress"], policy
    assert spec["podSelector"] == {"matchLabels": {"app.kubernetes.io/name": "files-sync"}}, spec
    assert len(spec["egress"]) == 1 and spec["egress"][0]["ports"] == [{"protocol": "TCP", "port": 443}], spec
    for peer in spec["egress"][0]["to"]:
        assert set(peer) == {"ipBlock"} and set(peer["ipBlock"]) == {"cidr"}, peer
        assert ipaddress.ip_network(peer["ipBlock"]["cidr"]).is_global, peer

    print(f"staging-live add-on OK ({os.path.basename(patch_file)}): /data NFS read-only, no fsGroup, no synthetic "
          f"issuer, rest of the Deployment unchanged; config uses jwksUrl; egress TCP 443 to "
          f"{len(spec['egress'][0]['to'])} public ranges only")


main()
