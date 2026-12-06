"""The record of one staging apply attempt, and the plan that undoes exactly its effects. Pure file work: kubectl is
called only by the shell scripts (apply-staging.sh, rollback-staging.sh).

  capture RECORD SNAPSHOT LIVE [SNAPSHOT LIVE]   before the gate: the selected snapshots (sha256) and, for every
        object in them, its state and identity now (LIVE: `kubectl get -o json --ignore-not-found -f SNAPSHOT`).
        Creates RECORD; refuses if it exists. Refuses a Secret (never recorded).
  effects RECORD SNAPSHOT LIVE [SNAPSHOT LIVE]   after the attempt, whatever its outcome: each object's identity
        then, so each is classified created / changed / untouched / none, or unknown (gone, or another UID).
        The snapshots must be the recorded bytes; effects are written once.
  inventory RECORD OUT                           the objects as a kubectl List (names only)
  plan RECORD LIVE DIR                           decide, before any write, what undoes the effects (see below)
  verify RECORD LIVE                             exit 1 unless every undone object is back to its record

Identity fence: the UID, and the generation where the object has one (a Deployment: status updates move its
resourceVersion, spec writes move its generation), else the resourceVersion. plan acts on an object only while its
live identity is still the one this attempt left:
  created  -> delete, if the live object is that UID/fence; already gone is done
  changed  -> replace with the recorded state, fenced server-side by the live UID and resourceVersion just read;
              if it already equals the record (an earlier run restored it) nothing to write
  untouched, none -> left alone, whatever is there now (a later object with the same name is not this attempt's)
Anything else (unknown effect, no effects recorded, a later write, another UID, terminating) refuses the whole
rollback before any write, with a reconciliation report. PersistentVolumeClaims are never deleted or replaced:
they are reported (DIR/pvc.txt) for reconciliation by hand. Every changed Deployment is a health target on every
run (DIR/targets.txt), so a retry re-checks exactly the targets the first run restored.
"""
import hashlib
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


def ident(o):
    m = o["metadata"]
    return {"uid": m.get("uid"), "fence": m.get("generation", m.get("resourceVersion")), "rv": m.get("resourceVersion"),
            "terminating": "deletionTimestamp" in m}


def same(a, b):
    return a["uid"] == b["uid"] and a["fence"] == b["fence"]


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


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def write_list(path, objs):
    with open(path, "w", encoding="utf-8", newline="") as f:
        json.dump({"apiVersion": "v1", "kind": "List", "items": objs}, f, indent=1)


def load(record):
    with open(record, encoding="utf-8") as f:
        return json.load(f)


def save(record, rec):
    tmp = record + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="") as f:
        json.dump(rec, f, indent=1)
    os.replace(tmp, record)


def capture(record, pairs):
    rec = {"snapshots": {}, "objects": [], "effects": None}
    for snap, now_path in pairs:
        with open(snap, encoding="utf-8") as f:
            inv = [d for d in yaml.safe_load_all(f) if isinstance(d, dict)]
        if any(d.get("kind") == "Secret" for d in inv):
            sys.exit("rollback-record: a Secret is in the inventory; the record never holds Secret content")
        rec["snapshots"][os.path.basename(snap)] = sha(snap)
        now = live(now_path)
        rec["objects"] += [{"ref": ref(d), "pre": comparable(now[key(d)]) if key(d) in now else None,
                            "pre_id": ident(now[key(d)]) if key(d) in now else None} for d in inv]
    try:
        with open(record, "x", encoding="utf-8", newline="") as f:  # never overwrite another attempt's record
            json.dump(rec, f, indent=1)
    except FileExistsError:
        sys.exit(f"rollback-record: {record} already exists; each attempt needs its own record")
    new = sum(o["pre"] is None for o in rec["objects"])
    print(f"rollback record: {record} ({len(rec['objects'])} objects: {new} new, {len(rec['objects']) - new} existing)")


def effects(record, pairs):
    rec = load(record)
    if rec["effects"] is not None:
        sys.exit(f"rollback-record: {record} already has its effects")
    if {os.path.basename(s): sha(s) for s, _ in pairs} != rec["snapshots"]:
        sys.exit(f"rollback-record: the snapshots are not the ones {record} recorded")
    post = {}
    for _, p in pairs:
        post.update(live(p))
    eff, counts = {}, {}
    for o in rec["objects"]:
        k, pre = key(o["ref"]), o["pre_id"]
        now = ident(post[k]) if k in post else None
        e = ("none" if now is None else "created") if pre is None else \
            "unknown" if now is None or now["uid"] != pre["uid"] else "untouched" if same(now, pre) else "changed"
        eff[k] = {"effect": e, "post_id": now}
        counts[e] = counts.get(e, 0) + 1
    rec["effects"] = eff
    save(record, rec)
    print(f"rollback record effects: {', '.join(f'{n} {e}' for e, n in sorted(counts.items()))}")


def plan(record, now_path, out):
    rec, now = load(record), live(now_path)
    if rec.get("effects") is None:
        sys.exit("rollback: REFUSED, the record has no effects (the attempt's outcome was never read); nothing "
                 "written. Reconcile by hand: compare each object in the record with the cluster.")
    delete, replace, targets, pvcs, refuse, report = [], [], [], [], [], []
    for o in rec["objects"]:
        k = key(o["ref"])
        e, post = rec["effects"][k]["effect"], rec["effects"][k]["post_id"]
        cur = now.get(k)
        cid = ident(cur) if cur else None
        if e in ("none", "untouched"):
            report.append(f"left alone ({e} by this attempt): {k}")
            continue
        if e == "unknown":
            refuse.append(f"{k}: after the attempt it was gone or another UID; this attempt's effect is unknown")
            continue
        if o["ref"]["kind"] == "PersistentVolumeClaim":
            pvcs.append(f"{k}: {e} by this attempt; rollback never deletes or replaces a PVC")
            continue
        if cid and cid["terminating"]:
            refuse.append(f"{k}: terminating now")
        elif e == "created":
            if cur is None:
                report.append(f"already gone: {k}")
            elif same(cid, post):
                delete.append(o["ref"])
                report.append(f"delete (created by this attempt, uid {post['uid']}): {k}")
            else:
                refuse.append(f"{k}: created by this attempt as uid {post['uid']} fence {post['fence']}, now uid "
                              f"{cid['uid']} fence {cid['fence']} (a later write or another object)")
        else:  # changed
            if cur is None or cid["uid"] != post["uid"]:
                refuse.append(f"{k}: changed by this attempt (uid {post['uid']}), now {'gone' if cur is None else 'uid ' + cid['uid']}")
                continue
            if comparable(cur) == o["pre"]:
                report.append(f"already restored: {k}")
            elif same(cid, post):
                body = json.loads(json.dumps(o["pre"]))
                body["metadata"].update(uid=cid["uid"], resourceVersion=cid["rv"])  # server-side fence on the write
                replace.append(body)
                report.append(f"replace with the recorded state (uid {post['uid']}): {k}")
            else:
                refuse.append(f"{k}: changed again since the attempt (fence {post['fence']} -> {cid['fence']})")
                continue
            if o["ref"]["kind"] == "Deployment":
                targets.append(f"{o['ref']['metadata']['namespace']} {o['ref']['metadata']['name']}")
    if refuse:
        print("rollback: REFUSED before any write. Reconciliation report:")
        for line in refuse + pvcs:
            print(f"  {line}")
        for line in report:
            print(f"  (would have) {line}")
        sys.exit(1)
    for line in report + pvcs:
        print(line)
    if delete:
        write_list(os.path.join(out, "delete.json"), delete)
    if replace:
        write_list(os.path.join(out, "replace.json"), replace)
    for name, lines in (("targets.txt", targets), ("pvc.txt", pvcs)):
        with open(os.path.join(out, name), "w", encoding="utf-8", newline="") as f:
            f.writelines(line + "\n" for line in lines)


def verify(record, now_path):
    rec, now, bad = load(record), live(now_path), []
    for o in rec["objects"]:
        k = key(o["ref"])
        e = rec["effects"][k]["effect"]
        if o["ref"]["kind"] == "PersistentVolumeClaim" or e not in ("created", "changed"):
            continue
        if e == "created" and k in now and ident(now[k])["uid"] == rec["effects"][k]["post_id"]["uid"]:
            bad.append(f"{k} still exists")
        elif e == "changed" and (k not in now or comparable(now[k]) != o["pre"]):
            bad.append(f"{k} does not match its record")
    if bad:
        sys.exit("rollback: NOT restored: " + "; ".join(bad))
    print("rollback: every object this attempt created is gone and every one it changed matches its record")


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) in (4, 6) and a[0] in ("capture", "effects"):
        (capture if a[0] == "capture" else effects)(a[1], list(zip(a[2::2], a[3::2])))
    elif len(a) == 3 and a[0] == "inventory":
        write_list(a[2], [o["ref"] for o in load(a[1])["objects"]])
    elif len(a) == 4 and a[0] == "plan":
        plan(*a[1:])
    elif len(a) == 3 and a[0] == "verify":
        verify(*a[1:])
    else:
        sys.exit(__doc__)
