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
  // readConsistency: "linearizable" (default) | "strong". Anything else is refused.
  pinClock: true,   // required in production: needs the rq_pin extension on every member (below)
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
| `exec(sql)` | Like workerd, each line is one statement (a line may hold several, trigger bodies included). All lines go as one atomic request; `count` is the number of lines. Errors are `D1_EXEC_ERROR: Error in line N: …`. |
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
- A timeout (`timeoutMs`, default 30 s) gives `D1_ERROR: rqlite request timed out after N ms; a write may have been applied`. It is deliberately not "Network connection lost", so the app does not retry a write that may have committed.
- With `pinClock`, a write whose `rq_pin` did not apply gives `D1_ERROR: rq_pin was not applied to a write …` (a sanity check; rqlite always runs writes inside the pinned transaction).
- An rqlite HTTP error gives `D1_ERROR: rqlite unavailable (HTTP <status>): …`.

### Pinned clock and random (`ext/rqpin.c`, AUDIT.md remediation 1)
Stock rqlite evaluates time DEFAULTs, triggers and views on each node separately, and the nodes diverge (the suites show it live). The `rq_pin` SQLite extension fixes that:
- The adapter starts every request with `SELECT rq_pin(<Date.now()>, '<256-bit random key, hex>')` and sets `norwtime&norwrandom`. Both values are literals in the Raft entry, so every node, including one that replays the log later, uses the same clock and seed.
- For the rest of that transaction, every `'now'` is the pinned time. `random()`/`randomblob()` come from ChaCha20 keyed by the pin, so each row still gets its own unpredictable value.
- The pin ends with its transaction (commit/rollback hook). On the writable connection, `random()`/`randomblob()` outside a pin raise `rq_pin: … in a write without rq_pin`, so a writer that bypasses the adapter fails the same way on every node. Unpinned `'now'` stays live, because the VFS clock is process-wide.
- `rq_pin` refuses to run if rqlite has its own commit hook (CDC enabled): SQLite cannot chain hooks.
- Build: `sh ext/build.sh` (Alpine/musl, `-z nodelete`). Load it with env `CUSTOM_SQLITE_EXTENSIONS_PATH` (see `compose.pin.yaml`; the data dir must allow exec).
- **Readiness (per member, before the pod takes traffic):** `GET /db/query?level=none&q=SELECT rq_pin_version()` on each member must return `2`. A member without the extension would fail every replicated write locally while the leader reports success.
- The pinned time is the calling pod's clock. Keep the nodes and pods NTP-synced. A skewed pod writes skewed timestamps, as it would on D1 with its own `Date.now()`.

### Known gaps (see AUDIT.md)
- **rqlite version: 10.6.6 (SQLite 3.53.4), pinned in compose.yaml.** rqlite 10.7.1 and later ship SQLite 3.54.1, which no longer carries the JSON subtype out of a scalar subquery. `json_object('m', (SELECT json_object(…)))` then nests a *string*, where D1 today nests an object. The Client app's authority proofs rely on it (`project-invitation-delegation.ts` and others). Before moving to a newer rqlite, or when D1 itself moves to SQLite 3.54, wrap those subqueries in `json(…)`. The differential test "nested JSON from scalar subqueries" catches it.
- **rqlite's own SQL parser** decides whether a write returns rows. It rejects a CTE inside a scalar subquery (`(WITH x AS (VALUES (?)) SELECT …)`), and a write it cannot parse runs **without its RETURNING rows**. The adapter checks every RETURNING write once with `/db/sql` and refuses an unparseable one before sending it: `D1_ERROR: rqlite cannot parse this RETURNING statement … nothing was written`. The Client app has such statements (native request attachment tickets, `request-attachments.ts`). They need rewriting (a join, or a CTE at statement level) before cutover. Unparseable statements also skip rqlite's 'now'/random rewriting, which the pin makes irrelevant.
- **`exec()`** uses `/db/execute`: rqlite routes a multi-statement element by its first statement, so `PRAGMA …; CREATE …` on one line would otherwise go to the read-only connection.
- **Pinned writes need `pinClock: true` on every writer**, including migration tooling. Plain rqlite clients that write time or random values through DEFAULTs or triggers are refused (random) or diverge (time).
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
- After each test file, and before a cluster is reused within a file, it reads every table from each of the 3 nodes with `level=none` and logs any difference to `<app>-compare.jsonl`, together with how many databases the file allocated.
- **Coverage limit:** only `getD1Database()` is swapped. A D1 binding used *inside* a Miniflare Worker (`dispatchFetch`, RPC) still runs on Miniflare's D1. A file with `allocations: 0` never touched rqlite. The node comparison skips `sqlite_sequence`, implicit rowids, storage class and indexes.
