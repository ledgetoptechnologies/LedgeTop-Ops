"""The pre-apply record a staging rollback restores. Pure file work: kubectl is called only by the shell scripts.

  rollback-record.py capture RECORD SNAPSHOT LIVE [SNAPSHOT LIVE]   apply-staging.sh, before the gate: every object
        in the snapshots about to be applied (the exact inventory) with its live state (LIVE: `kubectl get -o json
        --ignore-not-found -f SNAPSHOT`), or none when it does not exist yet
  rollback-record.py inventory RECORD OUT        the inventory as a kubectl List (names only), for `kubectl get -f`
  rollback-record.py plan RECORD LIVE DIR        what restores the record from LIVE: DIR/delete.json (objects the
        attempt created), DIR/replace.json (ones it changed: their recorded state), DIR/create.json (recorded ones now
        gone), each only when non-empty, and DIR/deployments.txt (namespace name of each Deployment to wait for)
  rollback-record.py verify RECORD LIVE          exit 1 unless every object is back to its record

An object the attempt never reached matches its record and is left alone. Nothing outside the inventory appears in
any file. Secrets are refused at capture: the record never holds Secret content.
"""
import json
import os
import sys

import yaml

VOLATILE_META = ("resourceVersion", "uid", "creationTimestamp", "managedFields", "generation", "selfLink")
VOLATILE_ANN = ("deployment.kubernetes.io/revision",)  # the controller bumps it on every rollout, a restore's too


def key(o):
    m = o["metadata"]
    return f"{o['kind']}/{m.get('namespace', '')}/{m['name']}"


def ref(o):
    return {"apiVersion": o["apiVersion"], "kind": o["kind"],
            "metadata": {k: o["metadata"][k] for k in ("name", "namespace") if k in o["metadata"]}}


def live(path):
    """Objects in a `kubectl get -o json` output (a List, one object, several documents, or nothing), by key."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    dec, i, items = json.JSONDecoder(), 0, []
    while i < len(text):
        if text[i].isspace():
            i += 1
            continue
        doc, i = dec.raw_decode(text, i)
        items += doc.get("items", []) if doc.get("kind") == "List" else [doc]
    return {key(o): o for o in items}


def comparable(o):
    o = json.loads(json.dumps(o))
    o.pop("status", None)
    m = o.setdefault("metadata", {})
    for k in VOLATILE_META:
        m.pop(k, None)
    ann = m.get("annotations") or {}
    for k in VOLATILE_ANN:
        ann.pop(k, None)
    if "annotations" in m and not ann:
        m.pop("annotations")
    return o


def write_list(path, objs):
    with open(path, "w", encoding="utf-8", newline="") as f:
        json.dump({"apiVersion": "v1", "kind": "List", "items": objs}, f, indent=1)


def capture(record, pairs):
    rec = []
    for snap, now_path in pairs:
        with open(snap, encoding="utf-8") as f:
            inv = [d for d in yaml.safe_load_all(f) if isinstance(d, dict)]
        if any(d.get("kind") == "Secret" for d in inv):
            sys.exit("rollback-record: a Secret is in the inventory; the record never holds Secret content")
        now = live(now_path)
        rec += [{"ref": ref(d), "pre": comparable(now[key(d)]) if key(d) in now else None} for d in inv]
    with open(record, "w", encoding="utf-8", newline="") as f:
        json.dump(rec, f, indent=1)
    new = sum(r["pre"] is None for r in rec)
    print(f"rollback record: {record} ({len(rec)} objects: {new} new, {len(rec) - new} existing)")


def load(record):
    with open(record, encoding="utf-8") as f:
        return json.load(f)


def plan(record, now_path, out):
    rec, now = load(record), live(now_path)
    delete = [r["ref"] for r in rec if r["pre"] is None and key(r["ref"]) in now]
    replace = [r["pre"] for r in rec if r["pre"] is not None and key(r["pre"]) in now and comparable(now[key(r["pre"])]) != r["pre"]]
    create = [r["pre"] for r in rec if r["pre"] is not None and key(r["pre"]) not in now]
    for name, objs in (("delete", delete), ("replace", replace), ("create", create)):
        for o in objs:
            print(f"{name}: {key(o)}")
        if objs:
            write_list(os.path.join(out, f"{name}.json"), objs)
    print(f"left alone (unchanged): {len(rec) - len(delete) - len(replace) - len(create)}")
    with open(os.path.join(out, "deployments.txt"), "w", encoding="utf-8", newline="") as f:
        f.writelines(f"{o['metadata']['namespace']} {o['metadata']['name']}\n" for o in replace + create if o["kind"] == "Deployment")


def verify(record, now_path):
    rec, now, bad = load(record), live(now_path), []
    for r in rec:
        k = key(r["ref"])
        if r["pre"] is None and k in now:
            bad.append(f"{k} still exists")
        elif r["pre"] is not None and (k not in now or comparable(now[k]) != r["pre"]):
            bad.append(f"{k} does not match its record")
    if bad:
        sys.exit("rollback: NOT restored: " + "; ".join(bad))
    print(f"rollback: all {len(rec)} recorded objects match their pre-apply state")


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) in (4, 6) and a[0] == "capture":
        capture(a[1], list(zip(a[2::2], a[3::2])))
    elif len(a) == 3 and a[0] == "inventory":
        write_list(a[2], [r["ref"] for r in load(a[1])])
    elif len(a) == 4 and a[0] == "plan":
        plan(*a[1:])
    elif len(a) == 3 and a[0] == "verify":
        verify(*a[1:])
    else:
        sys.exit(__doc__)
