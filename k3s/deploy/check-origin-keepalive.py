"""cloudflared must drop an idle origin connection to the Workers before workerd does.

  python3 -I k3s/deploy/check-origin-keepalive.py <rendered add-on manifest>      the check dry runs rely on
  python3 -I k3s/deploy/check-origin-keepalive.py --detached <cloudflared config.yaml>   an additional check only

A manifest is checked through what cloudflared actually reads: the Deployment cloudflared's `--config` path, the
volume mounted there, and that ConfigMap's key. Its ingress, in order, must be exactly INGRESS: cloudflared takes
the first rule that matches, so an extra, duplicated or reordered rule (say an earlier http_status:403 for a Workers
hostname) would change what a hostname reaches even with every expected rule present. --detached reads a config
file by itself, with no route contract: it never stands in for the manifest check.

workerd closes an idle HTTP connection after 5 s and has no setting to change that (its HttpOptions has none;
the smoke checks the 5 s). cloudflared keeps idle origin connections for originRequest.keepAliveTimeout,
1m30s by default. If cloudflared's is the longer, a request it sends on a connection workerd is closing fails
(a 502; Go retries only replayable requests). So every ingress rule whose service is ltds-ops-workers must
have an effective keepAliveTimeout above 0 and at most MAX_S (rule's own, else the top-level one, else the default).
Exits 1 if any does not, or if no rule names ltds-ops-workers. Needs PyYAML.
"""
import math
import re
import sys

import yaml

WORKERD_IDLE_CLOSE_S = 5.0
MAX_S = 4.0  # 1 s under workerd's close, so a request in flight does not meet the close
DEFAULT = "1m30s"  # cloudflared's default originRequest.keepAliveTimeout
# The add-on's whole ingress, in order (cloudflared/config.yaml), as (hostname, path, service); hostnames move with
# Hermes's and Beau's final names.
INGRESS = [("ops-k3s-staging.ledgetop.app", None, "http://ltds-ops-workers:8080"),
           ("incoming-k3s-staging.ledgetop.app", None, "http://ltds-ops-workers:8080"),
           ("portal-k3s-staging.ledgetop.app", None, "http://ltds-ops-workers:8081"),
           ("delivery-k3s-staging.ledgetop.app", None, "http://ltds-ops-workers:8081"),
           ("ops-sync-k3s-staging.ledgetop.app", None, "http://ltds-ops-workers:8082"),
           ("files-k3s-staging.ledgetop.app", None, "http://files-sync:8080"),
           (None, None, "http_status:404")]
UNITS = {"ns": 1e-9, "us": 1e-6, "µs": 1e-6, "ms": 1e-3, "s": 1.0, "m": 60.0, "h": 3600.0}


def seconds(value):
    """A Go duration ("4s", "1m30s", "4000ms"); a bare number is seconds. YAML booleans, NaN and infinities are not."""
    if isinstance(value, bool):
        raise ValueError(f"not a duration: {value!r}")
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            raise ValueError(f"not a finite duration: {value!r}")
        return float(value)
    parts = re.findall(r"(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h)", str(value).strip())
    if not parts or "".join(n + u for n, u in parts) != str(value).strip():
        raise ValueError(f"not a duration: {value!r}")
    return sum(float(n) * UNITS[u] for n, u in parts)


def mounted_config(path):
    """The config the Deployment cloudflared reads: its --config path, the volume mounted over it, that ConfigMap's key."""
    with open(path, encoding="utf-8") as f:
        docs = [d for d in yaml.safe_load_all(f) if isinstance(d, dict)]
    deps = [d for d in docs if d.get("kind") == "Deployment" and d["metadata"]["name"] == "cloudflared"]
    if len(deps) != 1:
        raise ValueError(f"want exactly one Deployment cloudflared, found {len(deps)}")
    spec = deps[0]["spec"]["template"]["spec"]
    (c,) = [c for c in spec["containers"] if c["name"] == "cloudflared"]
    args = c.get("args", [])
    if args.count("--config") != 1:
        raise ValueError("container cloudflared must have one --config")
    cfg_path = args[args.index("--config") + 1]
    mounts = [m for m in c.get("volumeMounts", []) if cfg_path.startswith(m["mountPath"].rstrip("/") + "/")]
    if len(mounts) != 1:
        raise ValueError(f"--config {cfg_path} is under {len(mounts)} volume mounts, want 1")
    rel = cfg_path[len(mounts[0]["mountPath"].rstrip("/")) + 1:]
    (vol,) = [v for v in spec.get("volumes", []) if v["name"] == mounts[0]["name"]]
    if "configMap" not in vol:
        raise ValueError(f"volume {vol['name']} is not a ConfigMap")
    items = {i["path"]: i["key"] for i in vol["configMap"].get("items", [])}
    key = items.get(rel, rel if not items else None)
    cms = [d for d in docs if d.get("kind") == "ConfigMap" and d["metadata"]["name"] == vol["configMap"]["name"]]
    if len(cms) != 1 or key not in (cms[0].get("data") or {}):
        raise ValueError(f"ConfigMap {vol['configMap']['name']} key {key} (mounted at {cfg_path}) is not in the manifest")
    print(f"config: {cfg_path} = ConfigMap {vol['configMap']['name']} key {key}")
    return yaml.safe_load(cms[0]["data"][key])


def check(path, detached=False):
    problems, checked = [], 0
    try:
        if detached:
            with open(path, encoding="utf-8") as f:
                cfgs = [yaml.safe_load(f)]
        else:
            cfgs = [mounted_config(path)]
    except (ValueError, KeyError, TypeError, yaml.YAMLError) as e:
        return [f"cannot find the config cloudflared reads: {e}"]
    for cfg in cfgs:
        if not isinstance(cfg, dict):
            return ["the config is not a mapping"]
        top = (cfg.get("originRequest") or {}).get("keepAliveTimeout", DEFAULT)
        for rule in cfg.get("ingress") or []:
            if "ltds-ops-workers" not in str(rule.get("service", "")):
                continue
            checked += 1
            value = (rule.get("originRequest") or {}).get("keepAliveTimeout", top)
            name = f"{rule.get('hostname', '(no hostname)')} -> {rule['service']}"
            try:
                s = seconds(value)
            except ValueError as e:
                problems.append(f"{name}: {e}")
                continue
            if not 0 < s:  # 0 or negative is not a timeout cloudflared honours as "close before workerd"
                problems.append(f"{name}: keepAliveTimeout {value} ({s:g} s) must be above 0 s and at most {MAX_S:g} s")
            elif s > MAX_S:
                problems.append(f"{name}: keepAliveTimeout {value} ({s:g} s) must be at most {MAX_S:g} s "
                                f"(workerd closes idle connections at {WORKERD_IDLE_CLOSE_S:g} s)")
            else:
                print(f"ok: {name}: keepAliveTimeout {value}")
    if not checked:
        problems.append("no ingress rule has service ltds-ops-workers; nothing was checked")
    elif not detached:
        got = [(r.get("hostname"), r.get("path"), r.get("service")) for r in cfgs[0].get("ingress") or []]
        if got != INGRESS:  # first match wins: compare the ordered list, not a set of pairs
            problems.append(f"ingress is not the approved ordered routes: got {got}, want {INGRESS}")
    return problems


if __name__ == "__main__":
    a = sys.argv[1:]
    if not (len(a) == 1 or (len(a) == 2 and a[0] == "--detached")):
        sys.exit(__doc__)
    found = check(a[-1], detached=len(a) == 2)
    for p in found:
        print(f"FAIL: {p}")
    print("origin keep-alive: " + ("FAILED" if found else "ok"))
    sys.exit(1 if found else 0)
