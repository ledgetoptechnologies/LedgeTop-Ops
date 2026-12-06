"""The receipt of one staging apply attempt (apply-staging.sh). There is no automatic rollback: recovery is the
reconciliation report this prints and the manual forward-fix in ACCEPTANCE.md section 7. Pure file work: kubectl
is called only by apply-staging.sh.

  capture RECEIPT SNAPSHOT LIVE [SNAPSHOT LIVE]   before the gate: the selected snapshots (sha256) and each object's
        identity then (LIVE: `kubectl get -o json --ignore-not-found -f SNAPSHOT`). Creates RECEIPT; refuses if it
        exists. Refuses a Secret.
  effects RECEIPT SNAPSHOT [SNAPSHOT]             after the attempt, whatever its outcome. Effects come only from
        acknowledged responses to mutating calls: SNAPSHOT.started marks that its apply began (written only after the
        gate and every server dry run passed), SNAPSHOT.applied holds that apply's `-o json` response. An object in a
        response is created / changed / untouched (by its identity before); an object of a started snapshot that no
        response acknowledges is UNKNOWN (writes may be live); a snapshot never started is none (proven no write).
        Written once; the snapshots must be the recorded bytes. Exits 3 if any effect is unknown.
  report RECEIPT [LAST_GOOD]                      the reconciliation report: what was applied, what is unknown, and
        the last good pinned overlay to forward-fix to (LAST_GOOD, written by apply-staging.sh after a clean apply).
"""
import hashlib
import json
import os
import sys

import yaml


def key(o):
    m = o["metadata"]
    return f"{o['kind']}/{m.get('namespace', '')}/{m['name']}"


def ident(o):
    m = o.get("metadata") or {}
    if not m.get("uid"):
        raise ValueError(f"{key(o)}: no uid")
    return {"uid": m["uid"], "fence": m.get("generation", m.get("resourceVersion"))}


def objects(path):
    """Objects in a `kubectl ... -o json` output (a List, one object, several documents, or nothing), by key."""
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


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def load(receipt):
    with open(receipt, encoding="utf-8") as f:
        return json.load(f)


def capture(receipt, pairs):
    rec = {"snapshots": {}, "objects": [], "effects": None}
    for snap, live in pairs:
        with open(snap, encoding="utf-8") as f:
            inv = [d for d in yaml.safe_load_all(f) if isinstance(d, dict)]
        if any(d.get("kind") == "Secret" for d in inv):
            sys.exit("apply-receipt: a Secret is in the inventory; the receipt never holds Secret content")
        rec["snapshots"][os.path.basename(snap)] = sha(snap)
        now = objects(live)
        rec["objects"] += [{"key": key(d), "snapshot": os.path.basename(snap),
                            "pre": ident(now[key(d)]) if key(d) in now else None} for d in inv]
    try:
        with open(receipt, "x", encoding="utf-8", newline="") as f:  # never overwrite another attempt's receipt
            json.dump(rec, f, indent=1)
    except FileExistsError:
        sys.exit(f"apply-receipt: {receipt} already exists; each attempt needs its own receipt")
    print(f"apply receipt: {receipt} ({len(rec['objects'])} objects)")


def effects(receipt, snaps):
    rec = load(receipt)
    if rec["effects"] is not None:
        sys.exit(f"apply-receipt: {receipt} already has its effects")
    if {os.path.basename(s): sha(s) for s in snaps} != rec["snapshots"]:
        sys.exit(f"apply-receipt: the snapshots are not the ones {receipt} recorded")
    started, acked = set(), {}
    for snap in snaps:
        if os.path.exists(snap + ".started"):
            started.add(os.path.basename(snap))
            try:
                acked.update({k: ident(o) for k, o in objects(snap + ".applied").items()})
            except (OSError, ValueError, KeyError) as e:  # no, partial or malformed response: nothing acknowledged
                print(f"apply-receipt: {os.path.basename(snap)}: response not usable ({e}); its objects are unknown")
    eff = {}
    for o in rec["objects"]:
        k, pre = o["key"], o["pre"]
        if o["snapshot"] not in started:
            eff[k] = {"effect": "none", "post": None}
        elif k not in acked:
            eff[k] = {"effect": "unknown", "post": None}
        else:
            post = acked[k]
            e = "created" if pre is None else "changed" if post["uid"] != pre["uid"] or post["fence"] != pre["fence"] \
                else "untouched"
            eff[k] = {"effect": e, "post": post}
    rec["effects"] = eff
    tmp = receipt + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as f:
        json.dump(rec, f, indent=1)
    os.replace(tmp, receipt)
    unknown = sum(e["effect"] == "unknown" for e in eff.values())
    print(f"apply receipt effects recorded: {len(eff)} objects, {unknown} unknown")
    sys.exit(3 if unknown else 0)


def report(receipt, last_good=None):
    rec = load(receipt)
    out = [f"RECONCILIATION REPORT for {receipt}. No automatic rollback; see ACCEPTANCE.md section 7."]
    if rec.get("effects") is None:
        out.append("  effects NOT recorded: every object below may have been written (writes may be live):")
        out += [f"    unknown: {o['key']}" for o in rec["objects"]]
    else:
        by = {}
        for o in rec["objects"]:
            by.setdefault(rec["effects"][o["key"]]["effect"], []).append(o["key"])
        for e, say in (("created", "applied, created"), ("changed", "applied, changed"),
                       ("untouched", "applied, unchanged"), ("unknown", "UNKNOWN, writes may be live"),
                       ("none", "not applied (its apply never started)")):
            out += [f"  {say}: {k}" for k in by.get(e, [])]
    if last_good and os.path.exists(last_good):
        with open(last_good, encoding="utf-8") as f:
            out.append("  last good pinned overlay (forward-fix to it after review):")
            out += [f"    {line.rstrip()}" for line in f if line.strip()]
    else:
        out.append("  no earlier good apply is recorded here: treat this as a first deploy (section 7)")
    print("\n".join(out), file=sys.stderr)


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) in (4, 6) and a[0] == "capture":
        capture(a[1], list(zip(a[2::2], a[3::2])))
    elif len(a) in (3, 4) and a[0] == "effects":
        effects(a[1], a[2:])
    elif len(a) in (2, 3) and a[0] == "report":
        report(*a[1:])
    else:
        sys.exit(__doc__)
