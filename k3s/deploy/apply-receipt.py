"""The receipt of one staging apply attempt (apply-staging.sh). There is no automatic rollback: recovery is the
reconciliation report this prints and the manual forward fix in ACCEPTANCE.md section 7. Pure file work: kubectl
is called only by apply-staging.sh.

  capture RECEIPT SNAPSHOT LIVE [SNAPSHOT LIVE]   before the gate: the selected snapshots (sha256) and each object's
        identity then (LIVE: `kubectl get -o json --ignore-not-found -f SNAPSHOT`). Creates RECEIPT exclusively and
        privately; refuses if it exists. Refuses a Secret, an object named twice, a malformed object or identity,
        and a pre-read that names any object outside the snapshot.
  effects RECEIPT SNAPSHOT [SNAPSHOT]             after the attempt, whatever its outcome. Each started snapshot
        (SNAPSHOT.started, written only after the gate and every server dry run passed) is acknowledged only by its
        own apply response (SNAPSHOT.applied, `kubectl apply -o json`). A response that does not parse, or names an
        object outside its own snapshot, an object twice, or one without a usable identity (non-empty string uid;
        integer generation, else non-empty string resourceVersion; well-formed apiVersion, kind, name, namespace),
        acknowledges nothing: its whole snapshot is UNKNOWN. A valid response
        acknowledges the objects it names; any it leaves out are UNKNOWN (writes may be live). A snapshot never
        started is none (proven no write). Written once; the snapshots must be the recorded bytes. Exits 3 if any
        effect is unknown.
  report RECEIPT [LAST_GOOD]                      the reconciliation report: each acknowledged object with its uid,
        each UNKNOWN, each not applied, and the last fully acknowledged overlay (LAST_GOOD). It names no owner and
        proposes no deletion: those are a human decision after a second review.
"""
import hashlib
import json
import os
import re
import sys
import tempfile

import yaml

# Kubernetes' own shapes, checked before the key drops the version: a version (v1, v2beta1) and an API group (a
# lower-case DNS subdomain such as apps or networking.k8s.io).
VERSION = re.compile(r"v[1-9][0-9]*((alpha|beta)[1-9][0-9]*)?")
GROUP = re.compile(r"[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*")


def word(v):
    """A non-empty string with no surrounding or embedded whitespace."""
    return isinstance(v, str) and v != "" and v.split() == [v]


def key(o):
    """API group, kind, namespace and name: the object's identity within one snapshot. Refuses malformed parts."""
    if not isinstance(o, dict) or not isinstance(o.get("metadata"), dict):
        raise ValueError(f"not an object with metadata: {str(o)[:80]}")
    m, api = o["metadata"], o.get("apiVersion")
    parts = api.split("/") if isinstance(api, str) else []
    if not 1 <= len(parts) <= 2 or not VERSION.fullmatch(parts[-1]) or (len(parts) == 2 and not GROUP.fullmatch(parts[0])) \
            or not word(o.get("kind")) or not word(m.get("name")) or ("namespace" in m and not word(m["namespace"])):
        raise ValueError(f"malformed apiVersion, kind, name or namespace: {str(o)[:120]}")
    return f"{parts[0] if len(parts) == 2 else ''}/{o['kind']}/{m.get('namespace', '')}/{m['name']}"


def ident(o):
    """uid (a non-empty string) and fence: generation (a non-negative int) if present, else resourceVersion (a
    non-empty string). Anything else is no usable identity."""
    m, k = o["metadata"], key(o)
    uid, gen, rv = m.get("uid"), m.get("generation"), m.get("resourceVersion")
    if not word(uid):
        raise ValueError(f"{k}: no usable uid")
    if "generation" in m:
        if type(gen) is not int or gen < 0:
            raise ValueError(f"{k}: malformed generation")
        fence = gen
    elif word(rv):
        fence = rv
    else:
        raise ValueError(f"{k}: no usable generation or resourceVersion")
    if "resourceVersion" in m and not word(rv):
        raise ValueError(f"{k}: malformed resourceVersion")
    return {"uid": uid, "fence": fence}


def objects(path):
    """Objects in a `kubectl ... -o json` output (a List, one object, several documents, or nothing), by key.
    Refuses an object named twice."""
    with open(path, encoding="utf-8") as f:
        text = f.read()
    dec, i, items = json.JSONDecoder(), 0, []
    while i < len(text):
        if text[i].isspace():
            i += 1
            continue
        doc, i = dec.raw_decode(text, i)
        if not isinstance(doc, dict):
            raise ValueError("a document that is not an object")
        if doc.get("kind") == "List":
            if not isinstance(doc.get("items"), list):
                raise ValueError("a List without an items list")
            items += doc["items"]
        else:
            items.append(doc)
    out = {}
    for o in items:
        if key(o) in out:
            raise ValueError(f"{key(o)} named twice")
        out[key(o)] = o
    return out


def sha(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def load(receipt):
    with open(receipt, encoding="utf-8") as f:
        return json.load(f)


def write_new(receipt, rec):
    """Publish rec at receipt atomically, through a private temporary file beside it."""
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.abspath(receipt)), prefix=".receipt-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            json.dump(rec, f, indent=1)
        os.replace(tmp, receipt)
    except BaseException:
        os.unlink(tmp)
        raise


def capture(receipt, pairs):
    rec = {"snapshots": {}, "objects": [], "effects": None}
    for snap, live in pairs:
        with open(snap, encoding="utf-8") as f:
            inv = [d for d in yaml.safe_load_all(f) if isinstance(d, dict)]
        if any(d.get("kind") == "Secret" for d in inv):
            sys.exit("apply-receipt: a Secret is in the inventory; the receipt never holds Secret content")
        try:
            keys = [key(d) for d in inv]
            if len(set(keys)) != len(keys):
                raise ValueError("an object is named twice")
            now = objects(live)
            foreign = set(now) - set(keys)
            if foreign:  # the pre-read must answer for exactly the snapshot's objects, never others
                raise ValueError(f"the pre-apply read names {', '.join(sorted(foreign))}, outside the snapshot")
            pre = {k: ident(o) for k, o in now.items()}
        except (OSError, ValueError, KeyError, TypeError) as e:
            sys.exit(f"apply-receipt: {snap}: refused, nothing recorded ({e})")
        rec["snapshots"][os.path.basename(snap)] = sha(snap)
        rec["objects"] += [{"key": k, "snapshot": os.path.basename(snap), "pre": pre.get(k)} for k in keys]
    try:
        with open(receipt, "x", encoding="utf-8", newline="") as f:  # never overwrite another attempt's receipt
            json.dump(rec, f, indent=1)
    except FileExistsError:
        sys.exit(f"apply-receipt: {receipt} already exists; each attempt needs its own receipt")
    print(f"apply receipt: {receipt} ({len(rec['objects'])} objects)")


def acks(snap, inventory):
    """The identities snap's own apply response acknowledges, or None if that response is unusable."""
    try:
        got = objects(snap + ".applied")
        foreign = set(got) - inventory
        if foreign:
            raise ValueError(f"names {', '.join(sorted(foreign))}, outside this snapshot")
        return {k: ident(o) for k, o in got.items()}
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        print(f"apply-receipt: {os.path.basename(snap)}: response not usable ({e}); all its objects are unknown")
        return None


def effects(receipt, snaps):
    rec = load(receipt)
    if rec["effects"] is not None:
        sys.exit(f"apply-receipt: {receipt} already has its effects")
    if {os.path.basename(s): sha(s) for s in snaps} != rec["snapshots"]:
        sys.exit(f"apply-receipt: the snapshots are not the ones {receipt} recorded")
    eff = {}
    for snap in snaps:
        name = os.path.basename(snap)
        mine = [o for o in rec["objects"] if o["snapshot"] == name]
        started = os.path.exists(snap + ".started")
        got = acks(snap, {o["key"] for o in mine}) if started else None
        for o in mine:
            k, pre = o["key"], o["pre"]
            if not started:
                eff[k] = {"effect": "none", "post": None}
            elif got is None or k not in got:
                eff[k] = {"effect": "unknown", "post": None}
            else:
                post = got[k]
                e = "absent-before" if pre is None else "other-uid" if post["uid"] != pre["uid"] \
                    else "changed" if post["fence"] != pre["fence"] else "unchanged"
                eff[k] = {"effect": e, "post": post}
    rec["effects"] = eff
    write_new(receipt, rec)
    unknown = sum(e["effect"] == "unknown" for e in eff.values())
    print(f"apply receipt effects recorded: {len(eff)} objects, {unknown} unknown")
    sys.exit(3 if unknown else 0)


SAY = {"absent-before": "absent before the attempt", "other-uid": "another uid before the attempt",
       "changed": "same uid, new generation/resourceVersion", "unchanged": "same uid and generation/resourceVersion"}


def report(receipt, last_good=None):
    out = [f"RECONCILIATION REPORT for {receipt}. No automatic rollback; see ACCEPTANCE.md section 7."]
    try:
        rec = load(receipt)
        objs, eff = rec["objects"], rec.get("effects")
    except (OSError, ValueError, KeyError, TypeError) as e:
        objs, eff = None, None
        out.append(f"  receipt unreadable ({e}): every selected object may have been written (writes may be live)")
    if objs is not None and eff is None:
        out.append("  effects NOT recorded: every object below may have been written (writes may be live):")
        out += [f"    UNKNOWN: {o['key']}" for o in objs]
    elif objs is not None:
        for o in objs:
            e = eff[o["key"]]
            if e["effect"] in SAY:
                out.append(f"  acknowledged: {o['key']} uid {e['post']['uid']} ({SAY[e['effect']]})")
        out += [f"  UNKNOWN, writes may be live: {o['key']}" for o in objs if eff[o["key"]]["effect"] == "unknown"]
        out += [f"  not applied (its apply never started): {o['key']}" for o in objs if eff[o["key"]]["effect"] == "none"]
    out.append("  An acknowledgement proves which object the server returned, not who created it or who owns it.")
    out.append("  Ownership and any deletion are a human decision after a second review (section 7).")
    try:
        with open(last_good, encoding="utf-8") as f:
            lines = [f"    {line.rstrip()}" for line in f if line.strip()]
        out.append("  last fully acknowledged overlay (a forward-fix candidate, not proof of a healthy release):")
        out += lines
    except (OSError, TypeError, ValueError) as e:
        out.append(f"  no last-good readable here ({type(e).__name__}): no recorded baseline; this does NOT mean a first deploy")
    print("\n".join(out), file=sys.stderr)
    if objs is None:
        sys.exit(1)


if __name__ == "__main__":
    os.umask(0o077)
    a = sys.argv[1:]
    if len(a) in (4, 6) and a[0] == "capture":
        capture(a[1], list(zip(a[2::2], a[3::2])))
    elif len(a) in (3, 4) and a[0] == "effects":
        effects(a[1], a[2:])
    elif len(a) in (2, 3) and a[0] == "report":
        report(*a[1:])
    else:
        sys.exit(__doc__)
