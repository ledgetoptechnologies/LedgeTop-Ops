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
    k = key(o)
    o = json.loads(json.dumps(o))
    n = state.get(k, {}).get("writes", 0) + 1
    o["metadata"].update(resourceVersion=str(n), uid=f"uid-{k}")
    if o["kind"] == "Deployment":
        o["metadata"].setdefault("annotations", {})["deployment.kubernetes.io/revision"] = str(n)
    state[k] = {"obj": o, "writes": n}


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
    pass
else:
    sys.exit(f"fake kubectl: unsupported call: {' '.join(args)}")
