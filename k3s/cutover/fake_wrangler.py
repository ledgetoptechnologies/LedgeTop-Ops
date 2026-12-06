"""Test double for `wrangler d1 execute` (self-check only, no network): the database is
$FAKE_D1_DIR/<db>.sqlite. Strict like remote D1 was in rehearsal: FKs on, --file runs
statement by statement in autocommit, --command runs as one transaction."""
import json
import os
import sqlite3
import sys

args = sys.argv[1:]
assert args[:2] == ["d1", "execute"], args
db = next(a for a in args[2:] if not a.startswith("--") and args[args.index(a) - 1] not in
          ("--command", "--file", "--config", "--persist-to"))
conn = sqlite3.connect(os.path.join(os.environ["FAKE_D1_DIR"], db + ".sqlite"), isolation_level=None)
conn.execute("PRAGMA foreign_keys=ON")


def statements(text):
    buf = ""
    for ch in text:  # several statements may share a line
        buf += ch
        if ch == ";" and sqlite3.complete_statement(buf):
            yield buf
            buf = ""
    if buf.strip():
        yield buf


try:
    if "--file" in args:
        with open(args[args.index("--file") + 1], encoding="utf-8") as f:
            conn.executescript(f.read())
        print("[]")
    else:
        conn.execute("BEGIN")
        conn.row_factory = sqlite3.Row
        out = [{"results": [dict(r) for r in conn.execute(s).fetchall()], "success": True}
               for s in statements(args[args.index("--command") + 1])]
        conn.execute("COMMIT")
        print(json.dumps(out))
except sqlite3.Error as e:
    print(f"X [ERROR] {e}", file=sys.stderr)
    sys.exit(1)
