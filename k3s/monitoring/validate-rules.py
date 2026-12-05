"""Read-only check of a Prometheus rule file against a live Prometheus, for where promtool is not installed.

Usage: python -I k3s/monitoring/validate-rules.py <rules.yml> [http://192.168.50.80:30104]

Locally: every rule is a record or an alert with an expr; alerts carry severity critical|warning and a summary;
record names are used by name only. On the server: every expr is sent once as an instant query (GET
/api/v1/query, which only reads). The server parses it, so a syntax error or a type error (for example a
range vector where an instant one is needed) fails here exactly as it would when the rules load. It prints how
many series each expression returns now: 0 is normal for metrics that do not exist yet (rqlite, Workers,
kube-state-metrics, cloudflared before the staging deploy). promtool still has to run at install: this does
not check `for`, templates in annotations, or the unit tests.
"""
import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

import yaml


def main() -> int:
    path = sys.argv[1]
    prom = (sys.argv[2] if len(sys.argv) > 2 else "http://192.168.50.80:30104").rstrip("/")
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    problems = []
    rules = []
    for group in doc["groups"]:
        for r in group["rules"]:
            name = r.get("alert") or r.get("record")
            if not name or "expr" not in r:
                problems.append(f"{group['name']}: rule without alert/record name or expr: {r}")
                continue
            if "alert" in r:
                if r.get("labels", {}).get("severity") not in ("critical", "warning"):
                    problems.append(f"{name}: severity must be critical or warning")
                if not r.get("annotations", {}).get("summary"):
                    problems.append(f"{name}: no summary")
            rules.append((group["name"], name, str(r["expr"]).strip()))
    # A rule that reads a recorded series must come after its recording rule in the same group: groups run in no
    # fixed order, so a reader in another group sees the previous evaluation's value, or none (promtool flaked).
    records = {r["record"]: g["name"] for g in doc["groups"] for r in g["rules"] if "record" in r}
    for group in doc["groups"]:
        seen = set()
        for r in group["rules"]:
            for rec, home in records.items():
                if re.search(rf"(?<![\w:]){re.escape(rec)}(?![\w:])", str(r["expr"])) and rec not in seen:
                    problems.append(f"{r.get('alert') or r.get('record')}: reads {rec} from group {home}, not earlier in {group['name']}")
            if "record" in r:
                seen.add(r["record"])
    for group, name, expr in rules:
        url = f"{prom}/api/v1/query?" + urllib.parse.urlencode({"query": expr})
        try:
            with urllib.request.urlopen(url, timeout=10) as resp:
                body = json.load(resp)
        except urllib.error.HTTPError as e:  # 400/422 carry the parse error in the body
            body = json.load(e)
        except Exception as e:  # noqa: BLE001 - report and go on
            body = {"status": "error", "error": str(e)}
        if body.get("status") == "success":
            print(f"ok    {group:18} {name:28} {len(body['data']['result'])} series now")
        else:
            problems.append(f"{name}: {body.get('errorType', '')} {body.get('error')}")
            print(f"FAIL  {group:18} {name:28} {body.get('error')}")
    for p in problems:
        print("PROBLEM", p)
    print(f"{len(rules)} expressions, {len(problems)} problems")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
