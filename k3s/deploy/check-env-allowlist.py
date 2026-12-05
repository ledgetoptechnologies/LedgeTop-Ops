"""Gate 1: every env var the staging render gives a container must be on an explicit allowlist, exactly.

  kubectl kustomize k3s/deploy/staging | python3 -I k3s/deploy/check-env-allowlist.py - k3s/deploy/staging/env-allowlist.txt
  python3 -I k3s/deploy/check-env-allowlist.py --secrets k3s/deploy/base/generated/<worker>.secrets <env-file>

The first form expands every Deployment container's env and envFrom (ConfigMap data inlined, Secrets by
reference) into lines "<deployment>/<container> NAME=value" and fails on any line not in the allowlist and on
any allowlisted line the render lacks. The allowlist is reviewed by hand: regenerate it with --print only to
see the diff, never to bless it. Needs PyYAML.
The --secrets form checks a Secret env file before `kubectl create secret --from-env-file`: its names must be
exactly the image's secret names, and every value a synthetic 32-byte hex key. It never prints a value.
--secrets-subset is the same, except the names need only be some of the image's (production carries just the
names set in Cloudflare today; create-prod-secrets.test.sh checks its output with it).
"""
import json
import re
import sys


def env_lines(docs):
    cms = {d["metadata"]["name"]: d.get("data") or {} for d in docs if d.get("kind") == "ConfigMap"}
    out = set()
    for d in docs:
        if d.get("kind") not in ("Deployment", "StatefulSet", "DaemonSet", "Job"):
            continue
        spec = d["spec"]["template"]["spec"]
        for c in spec.get("initContainers", []) + spec.get("containers", []):
            who = f'{d["metadata"]["name"]}/{c["name"]}'
            for ef in c.get("envFrom", []):
                prefix = ef.get("prefix", "")
                if "configMapRef" in ef:
                    name = ef["configMapRef"]["name"]
                    if name not in cms:
                        sys.exit(f"{who}: envFrom ConfigMap {name} is not in the render")
                    out.update(f"{who} {prefix}{k}={v}" for k, v in cms[name].items())
                else:
                    out.add(f'{who} {prefix}*=secret:{ef["secretRef"]["name"]}')
            for e in c.get("env", []):
                if "value" in e or "valueFrom" not in e:
                    out.add(f'{who} {e["name"]}={e.get("value", "")}')
                elif "secretKeyRef" in e["valueFrom"]:
                    r = e["valueFrom"]["secretKeyRef"]
                    out.add(f'{who} {e["name"]}=secret:{r["name"]}/{r["key"]}{"?" if r.get("optional") else ""}')
                else:
                    out.add(f'{who} {e["name"]}=from:{json.dumps(e["valueFrom"], sort_keys=True)}')
    return out


def check_render(render, allowlist, print_only):
    import yaml
    docs = [d for d in yaml.safe_load_all(sys.stdin if render == "-" else open(render, encoding="utf-8")) if d]
    got = env_lines(docs)
    if print_only:
        print("\n".join(sorted(got)))
        return 0
    want = {l for l in (x.rstrip("\n") for x in open(allowlist, encoding="utf-8")) if l and not l.startswith("#")}
    extra, missing = sorted(got - want), sorted(want - got)
    for l in extra:
        print(f"NOT ALLOWLISTED: {l}")
    for l in missing:
        print(f"ALLOWLISTED BUT NOT RENDERED: {l}")
    if extra or missing:
        print(f"env allowlist: FAIL ({len(extra)} not allowlisted, {len(missing)} missing)")
        return 1
    print(f"env allowlist: ok ({len(got)} entries)")
    return 0


def check_secrets(names_file, env_file, subset=False):
    names = {l.strip() for l in open(names_file, encoding="utf-8") if l.strip() and not l.strip().startswith("#")}
    seen, bad = {}, []
    for n, raw in enumerate(open(env_file, encoding="utf-8"), 1):
        line = raw.rstrip("\r\n")
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep:
            bad.append(f"line {n}: not NAME=value")
            continue
        if key in seen:
            bad.append(f"{key}: set twice (lines {seen[key]} and {n})")
        seen[key] = n
        if not re.fullmatch(r"[0-9a-f]{64}", value):
            bad.append(f"{key}: value is not a synthetic 32-byte lowercase hex key")
    bad += [f"{k}: not one of the image's secret names" for k in sorted(set(seen) - names)]
    bad += [] if subset else [f"{k}: missing" for k in sorted(names - set(seen))]
    for b in bad:
        print(f"SECRET {b}")
    print(f"secrets: {'FAIL' if bad else 'ok'} ({len(seen)} names checked, values not shown)")
    return 1 if bad else 0


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) == 3 and a[0] in ("--secrets", "--secrets-subset"):
        sys.exit(check_secrets(a[1], a[2], a[0] == "--secrets-subset"))
    if len(a) == 2 and a[0] == "--print":
        sys.exit(check_render(a[1], None, True))
    if len(a) == 2:
        sys.exit(check_render(a[0], a[1], False))
    sys.exit(__doc__)
