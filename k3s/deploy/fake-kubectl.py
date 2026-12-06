"""A record-only kubectl for the rollback tests (apply-staging.test.sh): objects live in a JSON state file, keyed
kind/namespace/name, each with a write count. Supports exactly the verbs the staging scripts use against the cluster;
anything else (rollout undo, delete -k, delete -l, ...) is logged and fails. Not a model of real Kubernetes.
  fake-kubectl.py STATE CALLS kubectl-args...
"""
import json
import os
import sys

import yaml

state_path, calls_path, *args = sys.argv[1:]
with open(calls_path, "a", encoding="utf-8") as f:
    f.write(" ".join(args) + "\n")
with open(state_path, encoding="utf-8") as f:
    state = json.load(f)


def key(o):
    m = o["metadata"]
    return f"{o['kind']}/{m.get('namespace', '')}/{m['name']}"


def objs(path):
    with open(path, encoding="utf-8") as f:
        out = []
        for d in yaml.safe_load_all(f):
            if isinstance(d, dict):
                out += d["items"] if d.get("kind") == "List" else [d]
        return out


def write(o):
    """A write: a new object gets a new UID (each incarnation its own); every write a new resourceVersion; a
    Deployment's generation moves only when its spec does. A body carrying uid/resourceVersion is a precondition."""
    k, o, cur = key(o), json.loads(json.dumps(o)), state.get(key(o))
    m = o["metadata"]
    if cur and m.get("uid") not in (None, cur["obj"]["metadata"]["uid"]):
        sys.exit(f"conflict: {k} uid precondition")
    if cur and m.get("resourceVersion") not in (None, cur["obj"]["metadata"]["resourceVersion"]):
        sys.exit(f"conflict: {k} resourceVersion precondition")
    state["_rv"] = state.get("_rv", 0) + 1
    for f in ("uid", "resourceVersion", "generation"):
        m.pop(f, None)
    m.update(uid=cur["obj"]["metadata"]["uid"] if cur else f"uid-{state['_rv']}", resourceVersion=str(state["_rv"]))
    if o["kind"] == "Deployment":
        g = cur["obj"]["metadata"]["generation"] if cur else 0
        m["generation"] = g + (0 if cur and cur["obj"].get("spec") == o.get("spec") else 1)
        m.setdefault("annotations", {})["deployment.kubernetes.io/revision"] = str(m["generation"])
    state[k] = {"obj": o, "writes": (cur or {}).get("writes", 0) + 1}


def save():
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(state, f)


verb, f_path = args[0], args[-1] if "-f" in args else None
if verb == "get" and f_path:
    print(json.dumps({"apiVersion": "v1", "kind": "List", "items": [state[key(o)]["obj"] for o in objs(f_path) if key(o) in state]}))
elif verb == "apply" and f_path and "--dry-run=server" not in args:
    for o in objs(f_path):
        write(o)
    save()
elif verb == "delete" and f_path:
    for o in objs(f_path):
        state.pop(key(o), None)
    save()
elif verb == "replace" and f_path:
    for o in objs(f_path):
        if key(o) not in state:
            sys.exit(f"replace: {key(o)} not found")
        if not os.environ.get("FAKE_REPLACE_NOOP"):  # a replace that silently changes nothing: verify must catch it
            write(o)
    save()
elif verb == "create" and f_path:
    for o in objs(f_path):
        if key(o) in state:
            sys.exit(f"create: {key(o)} exists")
        write(o)
    save()
elif args[:1] == ["-n"] and args[2:4] == ["rollout", "status"]:
    if os.environ.get("FAKE_UNHEALTHY"):
        sys.exit(9)
elif verb == "_status":  # a controller's status update: resourceVersion moves, generation does not
    state["_rv"] = state.get("_rv", 0) + 1
    state[args[1]]["obj"]["metadata"]["resourceVersion"] = str(state["_rv"])
    save()
else:
    sys.exit(f"fake kubectl: unsupported call: {' '.join(args)}")
