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
  // One URL per member, so the client itself moves off a dead or leaderless member (failover, below). A single
  // Service URL also works, but then a dead pod is only skipped once Kubernetes takes it out of the Service.
  url: [env.RQLITE_OPS_URL_0, env.RQLITE_OPS_URL_1, env.RQLITE_OPS_URL_2], // e.g. http://rqlite-ops-0.rqlite-ops.ops.svc:4001
  // timeoutMs: 30000 (whole call, retries included), attemptTimeoutMs: 2000 (one HTTP attempt)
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
- A read is retried on the next member while the call's `timeoutMs` (default 30 s) lasts: after a failed connection, an attempt over `attemptTimeoutMs` (default 2 s), an HTTP 5xx, unparseable JSON, or rqlite saying it has no leader. If none answers in time it gives `D1_ERROR: Network connection lost. (<cause>)`, which the app treats as retryable.
- **Lost write responses are resolved, never left silent** (production gate 1). A request that writes (including `batch()` with any write, and `exec()`) ends, inside its own transaction, with an insert of a fresh random id as key `d1rq.wo.<id>` into `_cf_KV`, D1's own internal table, in D1's shape (`key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID`, created on first use; value = the write's time; ids older than a day are pruned). It uses `_cf_KV` because the app's schema snapshots skip exactly `_cf_KV` and `_cf_METADATA` and count everything else (`scripts/native-staff-bootstrap-d1.mjs`): an adapter table of its own added one object and failed `native-staff-cutover-v1` on rqlite. If the request gets no well-formed answer after it was sent (lost or cut-off response, attempt timeout, HTTP 5xx, unparseable JSON, "no leader"), the adapter **fences** it: on any member, it inserts the same key with a negative value (a fence) in a transaction of its own and reads it back. Raft applies both in one order on every member, so exactly one insert takes the id:
  - **not applied** (the fence took it): the write did not commit and never can, since its own insert would now fail and roll it back. The adapter sends it again (a new attempt with a new id) on the next member while `timeoutMs` lasts, so the caller just sees success. If no attempt is left, `D1_ERROR: Network connection lost. (rqlite write not applied: <cause>)`, `code: "RQLITE_WRITE_NOT_APPLIED"`: the app's existing retryable error, and safe to retry.
  - **applied** (the write took it): it committed but its result was lost. `D1_ERROR: rqlite write applied but its result was lost (<cause>); do not retry it, read back instead`, `code: "RQLITE_WRITE_APPLIED_RESULT_LOST"`. Never retried; a caller that needs the result reads it back.
  - **no member could be asked** before the deadline: `D1_ERROR: rqlite write outcome unknown (<cause>); the write may have been applied, read back before retrying`, `code: "RQLITE_WRITE_OUTCOME_UNKNOWN"`. Only when the whole cluster is unreachable for the call's time.
  A write is never sent twice without a fence in between. A 4xx (refused before it ran) stays `rqlite unavailable (HTTP n)`. Tests: `test/adapter.test.ts` (lost before and after commit, late arrival, fence unreachable) and `scripts/failover.mjs` (every reported outcome checked against the table after a leader loss).
- **Failover** (production gate 2). With one URL per member, a call moves to the next member when the current one does not answer: each time `attemptTimeoutMs` (default 2 s) passes without an answer, the adapter checks the member's `/readyz`. A member that is not ready (hung, or a follower that has lost its leader) is given up at once; a ready one is waited on, so a slow but healthy request is kept, for at most 2.5 x `attemptTimeoutMs` (5 s), because a follower still forwarding to a hung old leader reports ready once a new leader is elected. A write moves only after its fence (above). rqlite's forwarding errors ("dial tcp … no such host", connection refused) count as "no leader here" and move on too. Measured on a local 3-node cluster (`scripts/failover.mjs`, 3 writers and a reader, the leader container paused (hung, like a dead host) or killed, default rqlite Raft timeouts), 6 runs: longest call **30 s** with the old adapter (`timed out after 30000 ms`, writes left outcome-unknown), **4 to 9 s** now, with **0** writes whose reported outcome disagreed with the table. Worst case is about 2.5 x `attemptTimeoutMs` on a forwarding follower, plus one attempt and a 1 s probe on the hung leader. An earlier version without the readiness wait gave 2 to 4 s, but gave up on slow healthy writes under load (an app suite then failed with "applied but its result was lost"); the wait trades that for the longer bound. Lowering rqlite's Raft timeouts was not needed.
- **Member readiness** (`staging/rq-ready.sh`, the image's readiness probe). A member is ready only when rqlite knows a leader, `/readyz?sync` passes (it waits up to 3 s for this node's Raft commit index to reach the leader's), and `/status` shows this node has applied every committed SQL command it knows (`db_applied_index` ≥ `raft.transport.command_commit_index`) and Raft has handed every committed entry to SQLite (`applied_index` ≥ `commit_index`, `fsm_pending` 0), and `rq_pin_version()` is 4. Before, a restarted member was ready while still replaying its log (stream E's finding). The first fix compared `db_applied_index` with `commit_index` and so never passed on a fresh cluster: its first 2 entries are config and no-op, which never reach SQLite (E again). Drill `FRESH=1 WRITES=200 scripts/ready-replay.mjs`: a fresh cluster is ready on all 3 members with zero writes; a follower restarted after 200 writes is ready exactly when replayed (0.8 s), never before. Drill `scripts/ready-replay.mjs` (60k-row backlog, follower restarted, idle and under writes): old script ready at 0.6 s, backlog replayed at 1.5 to 4.3 s, new script ready exactly then, never before. Unit test `staging/rq-ready.test.mjs` (fake wget). With rqlite auth on, the probe user needs the `status` perm as well as `ready` and `query`. Worst case about 7 s, inside the 8 s probe timeout.
- With `pinClock`, a write whose `rq_pin` did not apply gives `D1_ERROR: rq_pin was not applied to a write …` (a sanity check; rqlite always runs writes inside the pinned transaction).
- An rqlite HTTP error gives `D1_ERROR: rqlite unavailable (HTTP <status>): …`.

### Pinned clock and random (`ext/rqpin.c`, AUDIT.md remediation 1)
Stock rqlite evaluates time DEFAULTs, triggers and views on each node separately, and the nodes diverge (the suites show it live). The `rq_pin` SQLite extension fixes that:
- The adapter starts every request with `SELECT rq_pin(<Date.now()>, '<256-bit random key, hex>')` and sets `norwtime&norwrandom`. Both values are literals in the Raft entry, so every node, including one that replays the log later, uses the same clock and seed.
- For the rest of that transaction, every `'now'` is the pinned time, including the time-values `'subsec'`/`'subsecond'` (SQLite 3.42+ reads them as 'now' with fractional seconds: `unixepoch('subsec')`). `random()`/`randomblob()` come from ChaCha20 keyed by the pin, so each row still gets its own unpredictable value.
- **Reads are pinned too (v4).** Every request, read or write, carries the pin, so a statement and its 'now' come from the calling worker's clock: one caller's reads and writes agree (**same-caller parity**). Different worker pods are different clocks; on D1 every 'now' came from one clock. Cross-caller skew is a deployment requirement, not something rq_pin fixes (see the go/no-go: bounded NTP skew, and the app checks that are sensitive to it). Before v4 reads used the rqlite node's clock, and a worker clock just 100 ms ahead of the nodes failed the Ops invite-mail acceptance test (`scripts/skew-regression.sh` runs it with the app clock 100 ms behind and ahead; both must pass). A pin result other than 1 fails the request (`rq_pin was not applied to a read|write`), so a node with an older rq_pin is refused, not answered on another clock.
- The pin is per connection: each connection (rqlite's writer and its pool of readers) has its own, so a pin never reaches another request. It ends with its transaction:
  - writer: rq_pin writes a TEMP marker row, so every pinned transaction (even SELECT-only) fires the commit/rollback hook that clears the pin;
  - readers: rqlite opens them `mode=ro` with `query_only`, where even TEMP cannot be written and a read transaction fires no hook. A statement trace hook clears the pin at the start of every statement that runs outside a transaction (the next `BEGIN`, or any autocommit statement). rq_pin on a reader is refused if the trace hook has not run since that connection's last pin. This is a narrow check, not a guard: if the hook is replaced after a statement inside a transaction, one untraced pin is accepted and a pin can outlive its transaction.
  - A second `rq_pin` in one transaction is an error.
- Inside a write transaction, unpinned `'now'` or `random()`/`randomblob()` raise `rq_pin: … in a write without rq_pin`, so a writer that bypasses the adapter fails the same way on every node. Unpinned reads keep the live clock and stock random.
- **rqlite query logging must stay off; a deployment constraint, not something rq_pin enforces.** Logging sets its own statement trace on every connection and replaces rq_pin's reader hook. Depending on the order, reader pins are refused, or accepted with the pin outliving its transaction; a logger installed before the extension loads is replaced instead. There is no fail-closed protection against a trace conflict.
- **rqlite CDC must stay off; this is a deployment constraint, not something rq_pin enforces.** rq_pin installs its commit/rollback hooks once, at load, on the writer. SQLite cannot chain hooks, so loading **replaces** any hook already set: that hook stops firing, and every later `rq_pin` is refused. A hook installed after load replaces rq_pin's. That is noticed only when a later `rq_pin` finds a pin still set, and an autocommit read in between clears that state, so pins can be accepted again with the commit hook gone. There is no fail-closed protection against a hook conflict.
- Read and write expiry are covered by tests: a lease expiring at T is live for a pin of T−1 ms and expired for T+1 ms on every node (ext/test_rqpin.c), reads during a long pinned write see the live clock, and pinned reads see the pinned time at ±100 ms and ±100 s client skew (determinism.test.ts).
- **D1 limits:** rq_pin sets D1's compound-SELECT limit (5 terms) on every connection, so SQL that D1 refuses (`too many terms in compound SELECT`) is refused here too.
- Build: `sh ext/build.sh` (Alpine/musl, `-z nodelete`). Load it with env `CUSTOM_SQLITE_EXTENSIONS_PATH` (see `compose.pin.yaml`; the data dir must allow exec).
- **Readiness (per member, before the pod takes traffic):** `GET /db/query?level=none&q=SELECT rq_pin_version()` on each member must return `4`. A member without the extension would fail every replicated write locally while the leader reports success.
- **Proof on a cluster:** `node scripts/verify-members.mjs <m1,m2,m3> [...]` (one argument per cluster). It fails closed: no clusters, a cluster that is not exactly 3 distinct URLs, a URL given twice, two URLs that report the same member ID (`/status` `store.node_id`), or a cluster given twice (its run-named probe table is already there) all fail. Per member, bound to that member's reported ID: version 4, SQLite 3.53.4, FK on. Per cluster: the 3 member IDs are exactly the 3 reachable voters, with a leader; an unpinned clock write is refused; and a pinned probe write of 'now' and randomblob() reads back identically, at exactly the pinned time, from every member; pinned reads (10 concurrent linearizable ones, and one `level=none` read per member, which always runs on a query_only reader) return exactly the pinned time. Basic auth via `RQLITE_USER`/`RQLITE_PASSWORD` (needs query, execute and status).
- The pinned time is the calling pod's clock. Keep the nodes and pods NTP-synced. A skewed pod writes skewed timestamps, as it would on D1 with its own `Date.now()`.

### Known gaps (see AUDIT.md)
- **rqlite version: 10.6.6 (SQLite 3.53.4), pinned in compose.yaml.** rqlite 10.7.1 and later ship SQLite 3.54.1, which no longer carries the JSON subtype out of a scalar subquery. `json_object('m', (SELECT json_object(…)))` then nests a *string*, where D1 today nests an object. The Client app's authority proofs rely on it (`project-invitation-delegation.ts` and others). Before moving to a newer rqlite, or when D1 itself moves to SQLite 3.54, wrap those subqueries in `json(…)`. The differential test "nested JSON from scalar subqueries" catches it.
- **rqlite's own SQL parser** decides whether a write returns rows. It rejects a CTE inside a scalar subquery (`(WITH x AS (VALUES (?)) SELECT …)`), and a write it cannot parse runs **without its RETURNING rows**. The adapter checks every RETURNING write once with `/db/sql` and refuses an unparseable one before sending it: `D1_ERROR: rqlite cannot parse this RETURNING statement … nothing was written`. The refusal stays as a safety net. **App inventory** (production gate 3): of the 43 RETURNING statements in `apps/*/src`, only the three in Client `request-attachments.ts` (part-ticket reuse and issue, completion claim) embed such a CTE (the native request guard's recursive lineage and policy reads). Those now run as an atomic `batch([write, read])`, where the read selects the one written row `WHERE changes()=1 AND <key>`: the same row RETURNING gave, on D1 and rqlite alike. No RETURNING statement in the apps is refused now. Unparseable statements also skip rqlite's 'now'/random rewriting, which the pin makes irrelevant.
- **`exec()`** uses `/db/execute`: rqlite routes a multi-statement element by its first statement, so `PRAGMA …; CREATE …` on one line would otherwise go to the read-only connection.
- **Pinned writes need `pinClock: true` on every writer**, including migration tooling. Plain rqlite clients that write time or random values through DEFAULTs or triggers are refused (random) or diverge (time).
- **Computed blobs.** rqlite 10.8.1 returns a blob that comes from an expression or an untyped column as raw text from the leader. Through a follower it fails (`read protobuf length: EOF`). Stored BLOB columns are fine, and the app returns no computed blobs today.
- **Per-connection PRAGMAs** such as `foreign_keys=OFF` and `legacy_alter_table` do not replicate reliably. Migrations 0005 (ops) and 0171 (client) use them, which is historic. New migrations must not.
- **Multi-statement `prepare()`.** D1 returns the last statement's rows; rqlite's behaviour differs. The app does not use it.

## Running the suites on rqlite (local, Docker)
```sh
sh k3s/d1-rqlite/ext/build.sh                      # rqpin.so, needed by PIN=1
PIN=1 sh k3s/d1-rqlite/scripts/clusters.sh up 4    # 4 pinned clusters x 3 nodes on 127.0.0.1:5001..5321 (the adapter pins by default)
sh k3s/d1-rqlite/scripts/run-suite.sh ops-sync rqlite /tmp/out
sh k3s/d1-rqlite/scripts/run-suite.sh ops-sync baseline /tmp/out   # same suite on Miniflare D1, for comparison
sh k3s/d1-rqlite/scripts/clusters.sh down 4
```
- `suites/vitest.rqlite.config.mts` wraps the app's own vitest config. `test/vitest-setup.ts` mocks the app's Miniflare: every D1 database a Miniflare declares gets its own freshly loaded, empty cluster (`/db/load`), allocated lazily on its first request, so files that declare many databases (48, 24) run on a few clusters; a database whose cluster was taken back fails loudly (`evicted`). Only an idle cluster is taken back (no request forwarding on it, no reset running); if none is idle the claim fails with `pool exhausted` (`node --test k3s/d1-rqlite/test/pool.test.ts`). Inside the Workers the binding becomes a wrapped binding onto a `__d1rq` worker that runs this adapter in workerd, so app code reaches rqlite the same way as from `getD1Database()`. Pinned unless `D1_RQLITE_PIN=0` (needs rq_pin on every member).
- After each test file, and before a cluster is reused, it reads every table from each of the 3 nodes with `level=none`. Any difference fails the file on a pinned run; `D1_RQLITE_COMPARE=<file>` also logs it per file. `run-suite.sh` prints PASS/FAIL per test file and a `SUITE <name> PASS|FAIL` verdict (`scripts/suite-summary.mjs`, saved as `<name>.summary.txt`). The verdict (printed, saved and as the exit status) is PASS only if vitest exited 0 **and** the report shows every file passed, at least one test ran, and no test was skipped, pending or cancelled unless it is listed in `suites/known-skips.txt`; a missing or empty report is FAIL. An exit code alone is not a passing suite. Self-check: `node --test k3s/d1-rqlite/test/suite-verdict.test.mjs`.
- The node comparison skips `sqlite_sequence`, implicit rowids, storage class and indexes. `setOptions()` is not rewritten (no suite uses it).
