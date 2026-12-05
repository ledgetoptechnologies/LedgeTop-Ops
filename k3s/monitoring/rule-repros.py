"""Hermes's 7c31 rule counterexamples as a runnable check, for where promtool is not installed.

Usage: python -I k3s/monitoring/rule-repros.py [http://192.168.50.80:30104]

Takes the exact expression of a rule from ltops-k3s.rules.yml, swaps its metric selectors for synthetic
vectors (label_replace on vector()), and evaluates it as one instant query (GET /api/v1/query, read-only;
nothing is written to Prometheus). Checks the result against what the rule must say. This exercises the
PromQL operators only: not `for`, not templates, not rule loading (promtool test rules covers those).
"""
import json
import sys
import urllib.parse
import urllib.request

import yaml

PROM = (sys.argv[1] if len(sys.argv) > 1 else "http://192.168.50.80:30104").rstrip("/")
RULES = [r for g in yaml.safe_load(open(__file__.rsplit("rule-repros.py", 1)[0] + "ltops-k3s.rules.yml", encoding="utf-8"))["groups"] for r in g["rules"]]
FRESH = "ltops_k3s:fresh"


def expr(alert):
    (r,) = [r for r in RULES if r.get("alert") == alert]
    return " ".join(str(r["expr"]).split())


def vec(samples):
    """samples: [(value, {label: value})] -> a PromQL instant vector with exactly those series."""
    parts = []
    for value, labels in samples:
        q = f"vector({value})"
        for k, v in labels.items():
            q = f'label_replace({q}, "{k}", "{v}", "", "")'
        parts.append(q)
    return "(" + " or ".join(parts) + ")"


def query(q):
    with urllib.request.urlopen(f"{PROM}/api/v1/query?" + urllib.parse.urlencode({"query": q}), timeout=10) as r:
        body = json.load(r)
    assert body["status"] == "success", body
    return sorted((tuple(sorted(s["metric"].items())), s["value"][1]) for s in body["data"]["result"])


FRESH_BOTH = vec([(1, {"instance": "192.168.70.20:9100"}), (1, {"instance": "192.168.70.21:9100"})])


def member(v, cluster, m, inst, host):
    return (v, {"job": "k3s-nodes", "cluster": cluster, "member": m, "instance": inst, "host": host})


def pod(v, name, inst):
    return (v, {"job": "k3s-nodes", "pod": name, "instance": inst})


A, B = ("192.168.70.20:9100", "prod1"), ("192.168.70.21:9100", "prod2")
RQ = 'ltops_rqlite_readyz_ok{job="k3s-nodes"}'
REN = 'ltops_renderer_health_ok{job="k3s-nodes"}'
CASES = [
    # (name, alert, selector -> synthetic samples, expected [(labels, value)])
    ("same member failing on two nodes counts once", "RqliteClusterNotReady",
     {RQ: [member(0, "rqlite-ops", "rqlite-ops-0", *A), member(0, "rqlite-ops", "rqlite-ops-0", *B)]},
     [((("cluster", "rqlite-ops"),), "1")]),
    ("a member failing on one node and passing on another is not its own peer", "RqliteMemberNotReady",
     {RQ: [member(0, "rqlite-ops", "rqlite-ops-0", *A), member(1, "rqlite-ops", "rqlite-ops-0", *B)]},
     []),
    ("... nor a cluster with no passing member", "RqliteClusterNotReady",
     {RQ: [member(0, "rqlite-ops", "rqlite-ops-0", *A), member(1, "rqlite-ops", "rqlite-ops-0", *B)]},
     []),
    ("control: a different passing member is a peer", "RqliteMemberNotReady",
     {RQ: [member(0, "rqlite-ops", "rqlite-ops-0", *A), member(1, "rqlite-ops", "rqlite-ops-1", *B)]},
     [((("cluster", "rqlite-ops"), ("host", "prod1"), ("member", "rqlite-ops-0")), "0")]),
    ("renderer: one fresh 0 plus one UNKNOWN -1 counts 1 (the summary claims only that)", "RendererUnhealthy",
     {REN: [pod(0, "r-a", A[0]), pod(-1, "r-b", B[0])]},
     [((), "1")]),
    ("renderer: one pod reported by two writers counts once", "RendererUnhealthy",
     {REN: [pod(0, "r-a", A[0]), pod(0, "r-a", B[0])]},
     [((), "1")]),
]


def main():
    bad = 0
    for name, alert, subs, want in CASES:
        q = expr(alert)
        for sel, samples in subs.items():
            assert sel in q, (alert, sel)
            q = q.replace(sel, vec(samples))
        assert FRESH in q
        got = query(q.replace(FRESH, FRESH_BOTH))
        ok = got == want
        bad += not ok
        print(f"{'ok  ' if ok else 'FAIL'} {alert:22} {name}" + ("" if ok else f"\n     want {want}\n     got  {got}"))
    summary = {r["alert"]: r["annotations"]["summary"] for r in RULES if r.get("alert") == "RendererUnhealthy"}["RendererUnhealthy"]
    if "queue is not measured" not in summary or "wait in the queue" in summary:
        bad += 1; print("FAIL RendererUnhealthy summary claims queue impact")
    else:
        print("ok   RendererUnhealthy      summary claims no queue impact")
    print(f"{len(CASES) + 1} checks, {bad} failed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
