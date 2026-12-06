"""Offline dry run of the staging apply: structural checks on the rendered objects, no cluster needed.

  kubectl kustomize k3s/deploy/staging > b.yaml
  kubectl kustomize <E's k3s/d1-rqlite/manifests/staging> > rqlite.yaml       # optional, see below
  kubectl kustomize k3s/deploy/cloudflared > cf.yaml                          # optional add-on
  python3 -I k3s/deploy/check-render.py b.yaml [rqlite.yaml] [addon=cf.yaml] [fsync=<files-sync render>]

Each object's tier is the input it came from (addon=, fsync=, else the composition), never its labels or name.

Fails on:
- an object outside ltops-staging, or a Namespace/LimitRange/ResourceQuota (Hermes owns those);
- an image not pinned to a tag or digest, or a container without CPU and memory limits;
- a Deployment that may surge (needs maxSurge 0 or Recreate), or a StatefulSet that is not RollingUpdate/OnDelete;
- a Service, PDB or NetworkPolicy selecting no pod, or a Service targetPort no selected pod declares;
- a NetworkPolicy peer that is any pod or any namespace, or a rule with no peers or no ports;
- an address peer anywhere but the add-on's NetworkPolicy/cloudflared, whose address rules must be exactly: in from
  the NAS 192.168.50.80/32 on TCP 2000; out to Cloudflare's tunnel ranges 198.41.192.0/24 and 198.41.200.0/24 on
  TCP and UDP 7844 (no except, no endPort, no other peer in the rule);
- a LoadBalancer Service, or any NodePort but the add-on's Service/cloudflared-metrics: exactly one port, TCP 2000
  to the metrics port, nodePort 30820, externalTrafficPolicy Local;
- a flow between two rendered workloads that one side's policies allow and the other side's refuse;
- the peak (steady state plus the largest single rollout surge, C's renderer included) over the quota;
- the quota, in three tiers (COMPOSITION.md):
  1. the composition (no add-on, no files-sync): the recorded quota, 12 pods, 8 Services, 6 PVCs, 0 NodePorts,
     limits 6 CPU / 6 GiB;
  2. plus the cloudflared add-on (objects labelled app.kubernetes.io/name=cloudflared): the recorded quota with
     Hermes's 1-NodePort exception (8a0837f7, Beau c92a731f r2; applied only at bounded apply time);
  3. plus files-sync (when rendered) and E's #905 backup Job at the same time: E's PROPOSED, NOT APPLIED raise
     (956c6ef9: 15 pods, 7000m, 6656Mi), with the same NodePort exception;
  in every tier, at most 8 distinct Secrets referenced (the recorded quota), E's two counted when not rendered.
The model is PARTIAL: it counts pods, Services, PVCs, NodePorts, CPU/memory limits and referenced Secret names.
It does not count requests.*, requests.storage, ConfigMaps (old generated ones are kept for rollback) or objects
that controllers or other owners create; C and the Jobs are constants, and A/E too unless their render is given.
Stream A's rqlite objects are counted from the rqlite render when given (both StatefulSets, their PVCs and
Services, never twice), else from the constants below. C's renderer and one test Job are always constants.
Prints what `kubectl apply` would create, and each workload's replicas, requests, limits and update strategy.
Needs PyYAML.
"""
import sys

import yaml

NS = "ltops-staging"
QUOTA = {"pods": 12, "services": 8, "pvcs": 6, "nodeports": 0, "cpu_m": 6000, "mem_mi": 6144}  # recorded (Hermes)
# Tier 2: the cloudflared add-on's NodePort 30820 is Hermes's exception (8a0837f7), applied only at bounded apply time.
ADDON_QUOTA = dict(QUOTA, nodeports=1)
# Tier 3: E's raise for files-sync and its concurrent backup Job (956c6ef9): PROPOSED, NOT APPLIED.
PROPOSED = {"pods": 15, "services": 8, "pvcs": 6, "nodeports": 1, "cpu_m": 7000, "mem_mi": 6656}
BACKUP_JOB = {"pods": 1, "services": 0, "pvcs": 0, "nodeports": 0, "cpu_m": 200, "mem_mi": 128}  # E #905, beside the test Job
# Not rendered here (staging-images.md): C = 1 renderer (limits 1 CPU / 1 GiB, Service thumbnail-renderer);
# one test Job at a time (limits 200m / 128Mi). A, only when its render is not given: 2 rqlite clusters of 3
# (limits 400m / 448Mi each, 1 PVC each, at most 4 Services).
C_AND_JOB = {"pods": 1 + 1, "services": 1, "pvcs": 0, "nodeports": 0, "cpu_m": 1000 + 200, "mem_mi": 1024 + 128}
# C's renderer rollout (not rendered here): its update strategy decides whether a rollout adds a pod. Kubernetes'
# default (RollingUpdate, maxSurge 25%) would add 1 pod at its full limits (1 CPU / 1Gi). C's staging overlay at
# #900 306d43f0a sets RollingUpdate maxSurge 0 / maxUnavailable 1, so a renderer rollout adds none.
RENDERER_SURGE = {"pods": 0, "services": 0, "pvcs": 0, "nodeports": 0, "cpu_m": 0, "mem_mi": 0}  # C @306d43f0a
A_CONST = {"pods": 6, "services": 4, "pvcs": 6, "nodeports": 0, "cpu_m": 6 * 400, "mem_mi": 6 * 448}
RQLITE = {"rqlite-ops", "rqlite-delivery"}
SECRETS_CAP = 8  # recorded quota (Hermes, live-staging-quota-readback); no tier raises it
E_SECRETS = {"rqlite-ops-auth", "rqlite-delivery-auth"}  # E @8cb75e73f, counted when E's render is not given
EXTERNAL_PEERS = {"cloudflared", "ltds-thumbnail-renderer", "rqlite-verify", "files-sync"}  # pods of workloads never rendered here


def cpu_m(v):
    v = str(v)
    return int(v[:-1]) if v.endswith("m") else int(float(v) * 1000)


def mem_mi(v):
    v = str(v)
    for suffix, scale in (("Gi", 1024), ("Mi", 1)):
        if v.endswith(suffix):
            return int(float(v[: -len(suffix)]) * scale)
    raise ValueError(f"memory {v}: use Mi or Gi")


def matches(sel, labels):
    """Label selector semantics: matchLabels and matchExpressions (In, NotIn, Exists, DoesNotExist)."""
    if not sel:
        return False  # empty or missing never counts as a match here: "any pod" is refused separately
    if any(labels.get(k) != v for k, v in (sel.get("matchLabels") or {}).items()):
        return False
    for e in sel.get("matchExpressions") or []:
        k, op, vals = e["key"], e["operator"], e.get("values") or []
        ok = {"In": labels.get(k) in vals, "NotIn": labels.get(k) not in vals,
              "Exists": k in labels, "DoesNotExist": k not in labels}[op]
        if not ok:
            return False
    return True


CLOUDFLARED = {"matchLabels": {"app.kubernetes.io/name": "cloudflared"}}
NAS = "192.168.50.80/32"  # C's Prometheus (the NAS scrape contract)
# Cloudflare's documented tunnel edge (region1/region2.v2.argotunnel.com), QUIC (UDP) and HTTP/2 (TCP) on 7844.
EDGE = {"198.41.192.0/24", "198.41.200.0/24"}
METRICS_PORTS = [{"name": "metrics", "port": 2000, "targetPort": "metrics", "nodePort": 30820}]


def ipblock_problem(policy, direction, rule, tier):
    """The only address rules: the add-on's NetworkPolicy/cloudflared, in from the NAS alone on TCP 2000, out to
    Cloudflare's tunnel ranges alone on TCP and UDP 7844. The whole tuple is checked; anything else is refused."""
    peers = rule.get("from", rule.get("to", []))
    blocks = [p.get("ipBlock") for p in peers]
    ports = {(p.get("protocol", "TCP"), p.get("port")) for p in rule.get("ports", [])}
    if tier != "addon" or policy["metadata"]["name"] != "cloudflared" or policy["spec"]["podSelector"] != CLOUDFLARED:
        return "is allowed only on cloudflared's policy (the add-on input)"
    if None in blocks or any(set(b) - {"cidr"} for b in blocks) or any(set(p) - {"protocol", "port"} for p in rule["ports"]):
        return "must be address peers alone, with no except, other peer or endPort"
    cidrs = sorted(b["cidr"] for b in blocks)
    if direction == "egress":
        if cidrs != sorted(EDGE):
            return f"must be exactly Cloudflare's tunnel ranges {sorted(EDGE)}"
        return None if ports == {("TCP", 7844), ("UDP", 7844)} else "may carry port 7844 only, TCP and UDP (the Cloudflare edge)"
    if cidrs != [NAS]:
        return f"must be the NAS alone ({NAS})"
    return None if ports == {("TCP", 2000)} else "may carry port 2000 only, TCP (metrics)"


def secret_refs(d):
    """Names of the Secrets a workload's pods reference (env, envFrom, volumes, projected volumes)."""
    spec = d["spec"]["template"]["spec"]
    out = set()
    for c in spec.get("initContainers", []) + spec.get("containers", []):
        out |= {e["valueFrom"]["secretKeyRef"]["name"] for e in c.get("env", []) if "secretKeyRef" in (e.get("valueFrom") or {})}
        out |= {e["secretRef"]["name"] for e in c.get("envFrom", []) if "secretRef" in e}
    for v in spec.get("volumes", []):
        if "secret" in v:
            out.add(v["secret"]["secretName"])
        out |= {s["secret"]["name"] for s in (v.get("projected") or {}).get("sources", []) if "secret" in s}
    return out


def surge_pods(d):
    """Extra pods a rollout of this workload runs at once: maxSurge of a RollingUpdate Deployment (int, or a
    percentage of replicas rounded up, default 25%); 0 for Recreate and for StatefulSets."""
    if d["kind"] != "Deployment":
        return 0
    strat = d["spec"].get("strategy", {})
    if strat.get("type") == "Recreate":
        return 0
    ms = strat.get("rollingUpdate", {}).get("maxSurge", "25%")
    if isinstance(ms, str) and ms.endswith("%"):
        return -(-d["spec"].get("replicas", 1) * int(ms[:-1]) // 100)
    return int(ms)


def main(args):
    tiered = [(a.split("=", 1) if a.split("=", 1)[0] in ("addon", "fsync") else ("base", a)) for a in args]
    docs, tier_of = [], {}
    for t, p in tiered:
        for d in yaml.safe_load_all(open(p, encoding="utf-8")):
            if d:
                docs.append(d); tier_of[id(d)] = t
    errs, base, addon, fsync = [], dict.fromkeys(QUOTA, 0), dict.fromkeys(QUOTA, 0), dict.fromkeys(QUOTA, 0)
    secrets = {"base": set(), "addon": set(), "fsync": set()}
    surges = {"Deployment/thumbnail-renderer (C, constant)": RENDERER_SURGE}  # rollouts run one at a time
    workloads = [d for d in docs if d["kind"] in ("Deployment", "StatefulSet")]
    labels_of = {id(w): w["spec"]["template"]["metadata"].get("labels", {}) for w in workloads}
    policies = [d for d in docs if d["kind"] == "NetworkPolicy"]
    rq_rendered = {w["metadata"]["name"] for w in workloads if w["kind"] == "StatefulSet"} & RQLITE
    if rq_rendered and rq_rendered != RQLITE:
        errs.append(f"rqlite render has {sorted(rq_rendered)}, want both of {sorted(RQLITE)}")
    external = EXTERNAL_PEERS | (set() if rq_rendered else RQLITE)

    def selects(sel):
        return [w for w in workloads if matches(sel, labels_of[id(w)])]

    def names(w):
        return f'{w["kind"]}/{w["metadata"]["name"]}'

    for d in docs:
        kind, name = d["kind"], d["metadata"]["name"]
        where = f"{kind}/{name}"
        print(f"would apply: {where}")
        tier = tier_of[id(d)]
        use = {"base": base, "addon": addon, "fsync": fsync}[tier]
        if kind in ("Namespace", "LimitRange", "ResourceQuota"):
            errs.append(f"{where}: Hermes owns the namespace and its limits; streams must not ship this")
        if d["metadata"].get("namespace") != NS:
            errs.append(f"{where}: namespace {d['metadata'].get('namespace')!r}, want {NS}")
        if kind == "Service":
            use["services"] += 1
            typ = d["spec"].get("type", "ClusterIP")
            if typ == "NodePort":
                use["nodeports"] += len(d["spec"]["ports"])
                if d["spec"].get("externalTrafficPolicy") != "Local":
                    errs.append(f"{where}: NodePort needs externalTrafficPolicy Local (keeps the NAS source for the policy)")
                if tier != "addon":
                    errs.append(f"{where}: type NodePort: only the cloudflared add-on may (ltops-staging's recorded NodePort quota is 0)")
                elif name != "cloudflared-metrics" or [dict(p, protocol=p.get("protocol", "TCP")) for p in d["spec"]["ports"]] != [dict(m, protocol="TCP") for m in METRICS_PORTS]:
                    errs.append(f"{where}: the add-on's only NodePort is Service/cloudflared-metrics {METRICS_PORTS} (TCP)")
            elif typ != "ClusterIP":
                errs.append(f"{where}: type {typ}: use ClusterIP")
            pods = selects({"matchLabels": d["spec"].get("selector")})
            if not pods:
                errs.append(f"{where}: selects no pod")
            declared = {x for w in pods for c in w["spec"]["template"]["spec"]["containers"] for cp in c.get("ports", []) for x in (cp.get("name"), cp["containerPort"])}
            for p in d["spec"]["ports"]:
                if p.get("targetPort", p["port"]) not in declared:
                    errs.append(f"{where}: targetPort {p.get('targetPort')} is not a port of the pods it selects")
        if kind == "PodDisruptionBudget" and not selects(d["spec"]["selector"]):
            errs.append(f"{where}: selects no pod")
        if kind == "PersistentVolumeClaim":
            use["pvcs"] += 1
        if kind == "NetworkPolicy":
            if not selects(d["spec"]["podSelector"]):
                errs.append(f"{where}: applies to no pod")
            rules = d["spec"].get("ingress", []) + d["spec"].get("egress", [])
            for r in rules:
                if not r.get("from", r.get("to")):
                    errs.append(f"{where}: a rule with no peers allows every peer")
                if not r.get("ports"):
                    errs.append(f"{where}: a rule with no ports allows every port")
            peers = [(dirn, r, p) for dirn in ("ingress", "egress") for r in d["spec"].get(dirn, []) for p in r.get("from", r.get("to", []))]
            for dirn in ("ingress", "egress"):
                for r in d["spec"].get(dirn, []):
                    if any("ipBlock" in p for p in r.get("from", r.get("to", []))):
                        bad = ipblock_problem(d, dirn, r, tier)
                        if bad:
                            errs.append(f"{where}: {dirn} address rule {r.get('from', r.get('to'))} {bad}")
            for dirn, r, peer in peers:
                ps, ns = peer.get("podSelector"), peer.get("namespaceSelector")
                if "ipBlock" in peer:
                    continue
                if ps in (None, {}) or ns == {}:
                    errs.append(f"{where}: peer {peer} matches any pod, namespace or address")
                    continue
                named = set((ps.get("matchLabels") or {}).values()) | {v for e in ps.get("matchExpressions", []) for v in e.get("values", [])}
                if ns is None and not selects(ps) and not named <= external:
                    errs.append(f"{where}: peer {ps} matches no rendered pod and no known external workload")
        if kind in ("Deployment", "StatefulSet"):
            replicas = d["spec"].get("replicas", 1)
            use["pods"] += replicas
            secrets[tier] |= secret_refs(d)
            use["pvcs"] += replicas * len(d["spec"].get("volumeClaimTemplates", []))
            if kind == "Deployment":  # maxSurge 0 / Recreate: a rollout never runs an extra pod
                strat = d["spec"].get("strategy", {})
                if not (strat.get("type") == "Recreate" or strat.get("rollingUpdate", {}).get("maxSurge") == 0):
                    errs.append(f"{where}: a rollout may surge past the pod quota; use maxSurge 0 or Recreate")
            else:  # a StatefulSet replaces pods in place and never surges; more than one at a time loses quorum
                strat = d["spec"].get("updateStrategy", {"type": "RollingUpdate"})
                if strat.get("type") not in ("RollingUpdate", "OnDelete") or strat.get("rollingUpdate", {}).get("maxUnavailable", 1) != 1:
                    errs.append(f"{where}: updateStrategy must be RollingUpdate (one pod at a time) or OnDelete")
            req_cpu = req_mem = lim_cpu = lim_mem = 0
            for c in d["spec"]["template"]["spec"]["containers"]:
                rq, lm = c.get("resources", {}).get("requests", {}), c.get("resources", {}).get("limits", {})
                req_cpu += cpu_m(rq.get("cpu", lm.get("cpu", 0))); req_mem += mem_mi(rq.get("memory", lm.get("memory", "0Mi")))
                lim_cpu += cpu_m(lm.get("cpu", 0)); lim_mem += mem_mi(lm.get("memory", "0Mi"))
            upd = d["spec"].get("strategy" if kind == "Deployment" else "updateStrategy", {})
            print(f"workload: {where} replicas={replicas} requests={req_cpu}m/{req_mem}Mi limits={lim_cpu}m/{lim_mem}Mi "
                  f"update={upd.get('type', 'RollingUpdate')}{' ' + str(upd['rollingUpdate']) if 'rollingUpdate' in upd else ''}")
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
            extra = surge_pods(d)
            if extra:
                surges[where] = {"pods": extra, "services": 0, "pvcs": 0, "nodeports": 0,
                                 "cpu_m": extra * lim_cpu, "mem_mi": extra * lim_mem}

    # Both ends of every in-namespace flow between rendered workloads: a policy that lets X send to Y on p is
    # useless (and hides a mistake) if Y's policies refuse X on p, and the other way round.
    def allowed(pols, direction, peer_w, port):
        key = "from" if direction == "Ingress" else "to"
        rel = [p for p in pols if direction in p["spec"].get("policyTypes", ["Ingress"])]
        if not rel:
            return True  # no policy of that type on this side: the namespace default decides, not this check
        return any(any(pr.get("namespaceSelector") is None and matches(pr.get("podSelector"), labels_of[id(peer_w)]) for pr in r.get(key, []))
                   and any(pt.get("port") == port for pt in r.get("ports", []))
                   for p in rel for r in p["spec"].get(direction.lower(), []))

    def pols_on(w):
        return [p for p in policies if matches(p["spec"]["podSelector"], labels_of[id(w)])]

    for p in policies:
        for direction, key, other in (("Egress", "to", "Ingress"), ("Ingress", "from", "Egress")):
            if direction not in p["spec"].get("policyTypes", ["Ingress"]):
                continue
            for r in p["spec"].get(direction.lower(), []):
                ports = [pt.get("port") for pt in r.get("ports", [])]
                for pr in r.get(key, []):
                    if pr.get("namespaceSelector") is not None:
                        continue
                    for x in selects(p["spec"]["podSelector"]):
                        for y in selects(pr.get("podSelector")):
                            if x is y:
                                continue
                            for port in ports:
                                if not allowed(pols_on(y), other, x, port):
                                    src, dst = (x, y) if direction == "Egress" else (y, x)
                                    errs.append(f"NetworkPolicy/{p['metadata']['name']}: {names(src)} -> {names(dst)} :{port} "
                                                f"is allowed on one side but {names(y)}'s policies refuse it")

    others = {k: C_AND_JOB[k] + (0 if rq_rendered else A_CONST[k]) for k in QUOTA}
    label = "C/Job" if rq_rendered else "A(constant)/C/Job"
    # Peak: steady state plus the largest single rollout surge (one rollout at a time, COMPOSITION.md).
    peak = {k: max(sv[k] for sv in surges.values()) for k in QUOTA}
    who = ", ".join(w for w, sv in surges.items() if any(sv.values())) or "none"

    def tier(name, totals, q, note):
        for k in QUOTA:
            if totals[k] > q[k]:
                errs.append(f"{name} {k}: {totals[k]} exceeds {q[k]}{note}")
            elif peak[k] and totals[k] + peak[k] > q[k]:  # with no surge the steady check already says it
                errs.append(f"{name} peak {k}: {totals[k] + peak[k]} exceeds {q[k]} during a rollout that surges ({who}){note}")

    t1 = {k: base[k] + others[k] for k in QUOTA}
    for k, q in QUOTA.items():
        print(f"quota {k}: rendered {base[k]} + {label} {others[k]} = {t1[k]} of {q}")
        print(f"quota peak {k}: steady {t1[k]} + rollout surge {peak[k]} = {t1[k] + peak[k]} of {q}")
    tier("quota", t1, QUOTA, "")
    print("quota model: PARTIAL (pods, Services, PVCs, NodePorts, CPU/memory limits, Secret names; not requests.*, "
          "requests.storage, ConfigMaps or controller-created objects" + ("" if rq_rendered else "; A/E from constants, not their render") + ")")

    def secret_tier(name, sets):
        names = set().union(*sets) | (set() if rq_rendered else E_SECRETS)
        print(f"quota secrets{name}: {len(names)} distinct of {SECRETS_CAP}: {' '.join(sorted(names))}")
        if len(names) > SECRETS_CAP:
            errs.append(f"quota secrets{name}: {len(names)} distinct Secrets exceed {SECRETS_CAP}")
    secret_tier("", [secrets["base"]])
    if any(addon.values()):
        secret_tier(" with cloudflared add-on", [secrets["base"], secrets["addon"]])
    if any(fsync.values()):
        secret_tier(" with files-sync", [secrets["base"], secrets["addon"], secrets["fsync"]])
    t2 = {k: t1[k] + addon[k] for k in QUOTA}
    if any(addon.values()):
        for k, q in ADDON_QUOTA.items():
            print(f"quota with cloudflared add-on {k}: {t1[k]} + add-on {addon[k]} = {t2[k]} of {q} (recorded + NodePort exception)")
        tier("quota with cloudflared add-on", t2, ADDON_QUOTA, " (recorded + NodePort exception)")
    if any(fsync.values()):
        t3 = {k: t2[k] + fsync[k] + BACKUP_JOB[k] for k in QUOTA}
        for k, q in PROPOSED.items():
            print(f"quota with files-sync and E's backup Job {k}: {t2[k]} + files-sync {fsync[k]} + backup Job {BACKUP_JOB[k]}"
                  f" = {t3[k]} of {q} (PROPOSED, NOT APPLIED)")
        tier("quota with files-sync and E's backup Job", t3, PROPOSED, " (E's PROPOSED, NOT APPLIED raise)")
    for e in errs:
        print(f"FAIL: {e}")
    print(f"render check: {'FAIL' if errs else 'ok'} ({len(docs)} objects{', rqlite rendered' if rq_rendered else ''})")
    return 1 if errs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]) if len(sys.argv) >= 2 else __doc__)
