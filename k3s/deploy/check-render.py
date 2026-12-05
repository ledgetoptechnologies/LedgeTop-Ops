"""Offline dry run of the staging apply: structural checks on the rendered objects, no cluster needed.

  kubectl kustomize k3s/deploy/staging | python3 -I k3s/deploy/check-render.py -

Fails on: an object outside ltops-staging, a Namespace/LimitRange/ResourceQuota (Hermes owns those), an image
that is not pinned to a tag, a container without CPU and memory limits, a Service or PDB selecting no pod, a
Service targetPort no pod declares, a NetworkPolicy peer that is any pod or any namespace, or the namespace
quota (12 pods, 8 Services, 6 PVCs, limits 6 CPU / 6 GiB) exceeded once A's and C's staging objects are added.
Prints what `kubectl apply` would create. Needs PyYAML.
"""
import sys

import yaml

NS = "ltops-staging"
QUOTA = {"pods": 12, "services": 8, "pvcs": 6, "cpu_m": 6000, "mem_mi": 6144}
# The rest of the namespace (staging-images.md): A = 2 rqlite clusters of 3 (limits 400m / 448Mi each, 1 PVC
# each, Services rqlite-{ops,delivery}[-peers]); C = 1 renderer (limits 1 CPU / 1 GiB, Service
# thumbnail-renderer); one test Job at a time (limits 200m / 128Mi).
OTHERS = {"pods": 6 + 1 + 1, "services": 4 + 1, "pvcs": 6, "cpu_m": 6 * 400 + 1000 + 200, "mem_mi": 6 * 448 + 1024 + 128}
EXTERNAL_PEERS = {"cloudflared", "ltds-thumbnail-renderer", "rqlite-ops", "rqlite-delivery"}  # others' pods


def cpu_m(v):
    v = str(v)
    return int(v[:-1]) if v.endswith("m") else int(float(v) * 1000)


def mem_mi(v):
    v = str(v)
    for suffix, scale in (("Gi", 1024), ("Mi", 1)):
        if v.endswith(suffix):
            return int(float(v[: -len(suffix)]) * scale)
    raise ValueError(f"memory {v}: use Mi or Gi")


def main(path):
    docs = [d for d in yaml.safe_load_all(sys.stdin if path == "-" else open(path, encoding="utf-8")) if d]
    errs, use = [], {"pods": 0, "services": 0, "pvcs": 0, "cpu_m": 0, "mem_mi": 0}
    workloads = [d for d in docs if d["kind"] in ("Deployment", "StatefulSet")]
    pod_labels = [(w["spec"]["template"]["metadata"].get("labels", {}), w) for w in workloads]

    def selects(sel):
        return [w for labels, w in pod_labels if sel and all(labels.get(k) == v for k, v in sel.items())]

    for d in docs:
        kind, name = d["kind"], d["metadata"]["name"]
        where = f"{kind}/{name}"
        print(f"would apply: {where}")
        if kind in ("Namespace", "LimitRange", "ResourceQuota"):
            errs.append(f"{where}: Hermes owns the namespace and its limits; B must not ship this")
        if d["metadata"].get("namespace") != NS:
            errs.append(f"{where}: namespace {d['metadata'].get('namespace')!r}, want {NS}")
        if kind == "Service":
            use["services"] += 1
            pods = selects(d["spec"].get("selector"))
            if not pods:
                errs.append(f"{where}: selects no pod")
            for p in d["spec"]["ports"]:
                ports = {cp.get("name") for w in pods for c in w["spec"]["template"]["spec"]["containers"] for cp in c.get("ports", [])}
                ports |= {cp["containerPort"] for w in pods for c in w["spec"]["template"]["spec"]["containers"] for cp in c.get("ports", [])}
                if p.get("targetPort", p["port"]) not in ports:
                    errs.append(f"{where}: targetPort {p.get('targetPort')} is not a port of the pods it selects")
        if kind == "PodDisruptionBudget" and not selects(d["spec"]["selector"].get("matchLabels")):
            errs.append(f"{where}: selects no pod")
        if kind == "PersistentVolumeClaim":
            use["pvcs"] += 1
        if kind == "NetworkPolicy":
            if not selects(d["spec"]["podSelector"].get("matchLabels")):
                errs.append(f"{where}: applies to no pod")
            rules = [p for r in d["spec"].get("ingress", []) for p in r.get("from", [])] + [p for r in d["spec"].get("egress", []) for p in r.get("to", [])]
            for r in d["spec"].get("ingress", []) + d["spec"].get("egress", []):
                if not r.get("from", r.get("to")):
                    errs.append(f"{where}: a rule with no peers allows every peer")
                if not r.get("ports"):
                    errs.append(f"{where}: a rule with no ports allows every port")
            for peer in rules:
                ps, ns = peer.get("podSelector"), peer.get("namespaceSelector")
                if "ipBlock" in peer or ps in (None, {}) or ns == {}:
                    errs.append(f"{where}: peer {peer} matches any pod, namespace or address")
                    continue
                names = set((ps.get("matchLabels") or {}).values()) | {v for e in ps.get("matchExpressions", []) for v in e.get("values", [])}
                if ns is None and not any(selects(ps.get("matchLabels"))) and not names <= EXTERNAL_PEERS:
                    errs.append(f"{where}: peer {ps} matches no pod here and no known external workload")
        if kind in ("Deployment", "StatefulSet"):
            replicas = d["spec"].get("replicas", 1)
            use["pods"] += replicas
            # maxSurge 0 / Recreate: a rollout never runs an extra pod; anything else needs headroom.
            strat = d["spec"].get("strategy", {})
            if not (strat.get("type") == "Recreate" or strat.get("rollingUpdate", {}).get("maxSurge") == 0):
                errs.append(f"{where}: a rollout may surge past the pod quota; use maxSurge 0 or Recreate")
            for c in d["spec"]["template"]["spec"]["containers"]:
                img = c["image"]
                if ":" not in img.rsplit("/", 1)[-1] and "@sha256:" not in img:
                    errs.append(f"{where}/{c['name']}: image {img} is not pinned")
                lim = c.get("resources", {}).get("limits", {})
                if "cpu" not in lim or "memory" not in lim:
                    errs.append(f"{where}/{c['name']}: needs CPU and memory limits")
                    continue
                use["cpu_m"] += replicas * cpu_m(lim["cpu"])
                use["mem_mi"] += replicas * mem_mi(lim["memory"])
    for k, q in QUOTA.items():
        total = use[k] + OTHERS[k]
        print(f"quota {k}: B {use[k]} + A/C/Job {OTHERS[k]} = {total} of {q}")
        if total > q:
            errs.append(f"quota {k}: {total} exceeds {q}")
    for e in errs:
        print(f"FAIL: {e}")
    print(f"render check: {'FAIL' if errs else 'ok'} ({len(docs)} objects)")
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]) if len(sys.argv) == 2 else __doc__)
