# d1-rqlite: D1Database over rqlite

Stream A of the K3s move (Hub task 6ce3d62d). This folder holds:
- a D1-compatible database object that the Ops, Client and Sync Workers can use on K3s instead of Cloudflare D1;
- the determinism audit: [AUDIT.md](AUDIT.md);
- the harness that runs the apps' own test suites against a local 3-node rqlite.

**Status: proof only.** Not deployed anywhere. Production use waits on the go/no-go and Beau's approval.

## Interface (for stream B, workerd)
`src/d1-rqlite.ts` uses only `fetch`, so it runs in workerd and Node. It is erasable TypeScript, so Node 24 can run it directly, and esbuild and wrangler bundle it as is.

```ts
import { createRqliteD1 } from "../../k3s/d1-rqlite/src/d1-rqlite.ts";

const OPS_DB = createRqliteD1({
  url: env.RQLITE_OPS_URL,           // e.g. http://rqlite-ops.ops.svc:4001 (a Service over the 3 members)
  authorization: env.RQLITE_OPS_AUTH, // optional "Basic …" header when rqlite auth is on (a Secret)
  // readConsistency: "linearizable" (default) | "strong". "none"/"weak" are refused.
  // pinClock: true   only with the rq_pin SQLite extension loaded on every member (see AUDIT.md, remediation 1)
});
// Then pass it wherever the Worker's env.OPS_DB / env.DELIVERY_DB was used.
```

One instance per database: ltds-ops goes to OPS_DB and client-data to DELIVERY_DB, each on its own rqlite cluster. The instance is cheap and stateless apart from the last Raft index it has seen. Create it per isolate, or per request.

### What is supported
| D1 API | Behaviour over rqlite |
|---|---|
| `prepare(sql)` / `bind(...v)` | `bind` returns a new statement and validates types synchronously with D1's `D1_TYPE_ERROR` text. Booleans become 1/0. `ArrayBuffer`, views and byte arrays become blobs. **Numbers are bound as REAL, like D1.** |
| `all()` / `run()` | One `/db/request?transaction` call. Returns `{success, meta, results}`, and rows from RETURNING. `meta.changes` is rqlite's `rows_affected`; for RETURNING it is the number of rows returned. `last_row_id` is filled for plain writes. |
| `first(col?)` | Same as D1. A missing column gives `D1_COLUMN_NOTFOUND`. |
| `raw({columnNames})` | Arrays of values, with an optional header row. |
| `batch([...])` | **One atomic multi-statement request** (`?transaction`). Any failure rolls back the whole batch and throws D1's error. An empty batch throws `No SQL statements detected.` |
| `exec(sql)` | The SQL text goes as one atomic request. `count` comes from a trigger-aware statement splitter. |
| `withSession(c)` | Returns `{prepare, batch, getBookmark}`. Reads are linearizable, so every read already sees every committed write. `getBookmark()` returns `rqlite-<raft index>` after a write, or `null` for `first-primary`/`first-unconstrained` before any write. A bookmark passed in is kept and returned. The code calls `getBookmark` nowhere today. |
| `dump()` | Rejects. Use rqlite `/db/backup`. |

### Consistency
- **Reads** are `level=linearizable` on every request: ACL, leases, grants and revocation reads are confirmed with the Raft leader. `none` and `weak` are refused when the adapter is constructed.
- **Writes and batches** go through Raft as one transaction and are on a quorum when the call returns.
- rqlite forwards requests to the leader itself, so any member, or a Service over all three, works.

### Errors
Errors use D1's shape: `Error("D1_ERROR: <sqlite message>: SQLITE_<CODE> (extended: SQLITE_<EXT>)")`, with `cause` set to the message without the prefix. Checked against Miniflare's D1:
- `UNIQUE constraint failed: t.c: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`
- a trigger `RAISE(ABORT, 'x')` gives `x: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`
- FK, NOT NULL and CHECK errors, `no such table`, and wrong bind count (`Wrong number of parameter bindings for SQL query.`)
- more than 100 bound parameters gives `too many SQL variables`, as D1 caps it

Differences:
- Syntax errors lack D1's `at offset N`.
- A failed connection gives `D1_ERROR: Network connection lost. (<cause>)`, which the app already treats as retryable. A failed connection is never retried automatically, because the write may have been applied.
- An rqlite HTTP error gives `D1_ERROR: rqlite unavailable (HTTP <status>): …`.

### Known gaps (see AUDIT.md)
- **Schema determinism.** Time DEFAULTs, triggers and views evaluate on each node separately. **Not safe for production until remediation 1 (pinned clock) or an equivalent is in place.** The suite runs show this live: the per-node comparison finds differing timestamps.
- **Computed blobs.** rqlite 10.8.1 returns a blob that comes from an expression or an untyped column as raw text from the leader. Through a follower it fails (`read protobuf length: EOF`). Stored BLOB columns are fine, and the app returns no computed blobs today.
- **Per-connection PRAGMAs** such as `foreign_keys=OFF` and `legacy_alter_table` do not replicate reliably. Migrations 0005 (ops) and 0171 (client) use them, which is historic. New migrations must not.
- **Multi-statement `prepare()`.** D1 returns the last statement's rows; rqlite's behaviour differs. The app does not use it.

## Running the suites on rqlite (local, Docker)
```sh
sh k3s/d1-rqlite/scripts/clusters.sh up 4          # 4 clusters x 3 nodes on 127.0.0.1:5001..5321
sh k3s/d1-rqlite/scripts/run-suite.sh ops-sync rqlite /tmp/out
sh k3s/d1-rqlite/scripts/run-suite.sh ops-sync baseline /tmp/out   # same suite on Miniflare D1, for comparison
sh k3s/d1-rqlite/scripts/clusters.sh down 4
```
- `suites/vitest.rqlite.config.mts` wraps the app's own vitest config. `test/vitest-setup.ts` mocks the app's Miniflare, so that every `getD1Database()` returns this adapter on a freshly loaded, empty cluster (`/db/load`).
- After each test file, it reads every table from each of the 3 nodes with `level=none` and logs any difference to `<app>-compare.jsonl`.
