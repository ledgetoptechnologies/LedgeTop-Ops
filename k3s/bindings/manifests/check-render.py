"""Render check for the renderer overlays: a rollout must never run an extra pod in ltops-staging.

Usage: python -I k3s/bindings/manifests/check-render.py
Renders staging/ and base/ with `kubectl kustomize` (read-only, local). staging/ must pass: every Deployment
uses Recreate or RollingUpdate with maxSurge 0, and has CPU and memory limits. base/ (Kubernetes' default
strategy) must fail the surge check, so the check is proven to catch the gap Hermes found (bus 54551a85).
Prints each Deployment's replicas, limits, strategy and the peak it can reach during a rollout.
"""
import pathlib
import subprocess
import sys

import yaml

HERE = pathlib.Path(__file__).resolve().parent


def cpu_m(v):
    v = str(v)
    return int(v[:-1]) if v.endswith("m") else int(float(v) * 1000)


def mem_mi(v):
    v = str(v)
    units = {"Mi": 1, "Gi": 1024}
    return int(v[:-2]) * units[v[-2:]]


def check(overlay):
    out = subprocess.run(["kubectl", "kustomize", str(HERE / overlay)], capture_output=True, text=True, check=True).stdout
    errs = []
    for d in yaml.safe_load_all(out):
        if not d or d.get("kind") != "Deployment":
            continue
        name, spec = d["metadata"]["name"], d["spec"]
        n = spec.get("replicas", 1)
        strat = spec.get("strategy", {})
        surge = 0 if strat.get("type") == "Recreate" or strat.get("rollingUpdate", {}).get("maxSurge") == 0 else 1
        if surge:
            errs.append(f"{overlay}: {name}: a rollout may surge past the pod quota; use maxSurge 0 or Recreate")
        cpu = mem = 0
        for c in spec["template"]["spec"]["containers"]:
            lim = c.get("resources", {}).get("limits", {})
            if "cpu" not in lim or "memory" not in lim:
                errs.append(f"{overlay}: {name}/{c['name']}: needs CPU and memory limits")
                continue
            cpu += cpu_m(lim["cpu"])
            mem += mem_mi(lim["memory"])
        peak = n + surge  # with a surge of at most one pod (the default 25% rounds up to 1 here)
        print(f"{overlay:8} {name}: replicas {n}, limits {cpu}m/{mem}Mi per pod, strategy {strat or 'default'},"
              f" rollout peak {peak} pods {peak * cpu}m/{peak * mem}Mi")
    return errs


def main():
    staging = check("staging")
    base = check("base")
    for e in staging:
        print("PROBLEM", e)
    if not any("surge" in e for e in base):
        print("PROBLEM control: base/ (default strategy) was not caught by the surge check")
        return 1
    print(f"control: base/ caught as expected ({len(base)} problem(s))")
    print(f"staging: {len(staging)} problem(s)")
    return 1 if staging else 0


if __name__ == "__main__":
    sys.exit(main())
