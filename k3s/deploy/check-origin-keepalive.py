"""cloudflared must drop an idle origin connection to the Workers before workerd does.

  python3 -I k3s/deploy/check-origin-keepalive.py <cloudflared config.yaml, or a manifest with its ConfigMap>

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


def configs(path):
    """cloudflared configs in the file: the document itself, or the data values of a ConfigMap."""
    with open(path, encoding="utf-8") as f:
        for doc in yaml.safe_load_all(f):
            if not isinstance(doc, dict):
                continue
            if "ingress" in doc:
                yield doc
            elif doc.get("kind") == "ConfigMap":
                for text in (doc.get("data") or {}).values():
                    inner = yaml.safe_load(text)
                    if isinstance(inner, dict) and "ingress" in inner:
                        yield inner


def check(path):
    problems, checked = [], 0
    for cfg in configs(path):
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
    return problems


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    found = check(sys.argv[1])
    for p in found:
        print(f"FAIL: {p}")
    print("origin keep-alive: " + ("FAILED" if found else "ok"))
    sys.exit(1 if found else 0)
