# rqlite determinism audit: LedgeTop-Ops schema and runtime SQL

Hub task 6ce3d62d (stream A), 2026-12-04. Branch `claude/k3s-rqlite-proof-e3ac27`, base `e6c1953a8`.

Tested on a local 3-node rqlite 10.8.1 (SQLite 3.54.1, image digest `sha256:3d01df31…caf0c`), started with `-fk`. Reproduce:
- `node k3s/d1-rqlite/scripts/probe-rewrite.mjs` checks the rewrite rules against a live cluster.
- `node k3s/d1-rqlite/scripts/audit-report.mjs k3s/d1-rqlite/audit` writes the full schema inventory to `audit/schema-inventory.json`: every column, trigger and view by name.

## Verdict
rqlite's statement rewriting works. Writes that put `'now'`, `CURRENT_*` or `random()`/`randomblob()` directly in the statement text come out the same on all three nodes.

**The schema is not deterministic under rqlite.** Every write that touches the objects below can store different values on different nodes, or pass on one node and RAISE on another. The fix has to be in place before rqlite can qualify (see Remediation).

## 1. What rqlite does, observed on a live 3-node cluster
Each expression was written once through `/db/request?transaction`, then read back from every node with `level=none`.

| Form | Result |
|---|---|
| `'now'` in any date function, incl. `'NOW'`, modifiers, `unixepoch('subsec')`, `timediff` | rewritten, SAME on all nodes |
| zero-argument `datetime()`, `date()`, `time()`, `julianday()`, `unixepoch()`, `strftime(fmt)` | rewritten, SAME |
| `CURRENT_TIMESTAMP`, `CURRENT_DATE`, `CURRENT_TIME` | rewritten, SAME |
| `random()`, `randomblob(N)` in the statement | rewritten, SAME |
| `->>`, UPSERT … RETURNING, CTE + INSERT, window functions, UPDATE … FROM, `IS NOT DISTINCT FROM`, `iif`, `format` | parsed and rewritten |
| column DEFAULT using `'now'`/`randomblob` | **DIVERGES** (each node uses its own clock) |
| trigger body using `'now'`/`randomblob` | **DIVERGES** |
| `strftime(?, ?)` with `'now'` bound as a parameter | **DIVERGES** |
| `INSERT … SELECT … ORDER BY RANDOM()` | **DIVERGES** |
| `INSERT … SELECT randomblob(16) FROM <n rows>` | **same value on every row** (16 rows gave 2 distinct values: one per statement). D1 gives n distinct values. |

Side effects:
- **Rewrites re-serialize SQL.** rqlite prints a rewritten statement back from its own AST, for example `IS NOT NULL` becomes `NOT NULL` and identifiers get quoted. Every statement it rewrites runs as rqlite printed it, so the suites have to cover them.
- **Transactions are all-or-nothing.** An error inside `?transaction` rolls back the whole request. The HTTP status is 200, with `error` on the failing result.

## 2. Schema inventory: final schema after all migrations
SQLite already rejects `'now'`/random in CHECK constraints, generated columns and index expressions. The scan found 0 of them (one false positive was fixed).

| | ltds-ops (OPS_DB), 238 migrations to 0248 | client-data (DELIVERY_DB), 164 migrations to 0245 |
|---|---|---|
| Objects | 548 tables, 1734 triggers, 96 views, 231 indexes | 327 tables, 585 triggers, 7 views, 289 indexes |
| Time DEFAULTs (columns / tables) | **453 / 374** | **382 / 268** |
| Random DEFAULTs | 0 | 0 |
| Triggers that use time/random directly | **140** | **36** |
| … with time in the WHEN guard | 121 | 16 |
| … that RAISE | 124 | 18 |
| … that write a time value | 15 | 18 |
| … that use `randomblob` | **3**: `business_party_lifecycle_history`, `business_party_lifecycle_history_insert`, `project_alpha_reviewed_standalone_client_display_after_seal` | 0 |
| Views that use time | 23 (19 read by 80 triggers) | 2 (read by 4 triggers) |

Main default forms:
- `strftime('%Y-%m-%dT%H:%M:%fZ','now')`: 433 columns
- `datetime('now')`: 392
- `unixepoch()*1000`: 3
- `now` with an offset (`+5 minutes`, `+15 minutes`, `-1 second`): 7

### Risk
- **Time DEFAULTs and time-writing triggers:** timestamps differ between nodes by the gap between the nodes applying the entry. That gap is milliseconds normally. It can be minutes or hours when a node replays its Raft log after an outage.
- **Time in a trigger WHEN guard, or a guard that reads a time view (~220 triggers):** a guard can pass on the leader and RAISE on a follower that applies the entry later, or the other way round. The row then exists on some nodes only. This is permanent divergence, and it is not detected.
- **`randomblob` triggers (3):** these write different ids on each node.

## 3. Runtime SQL (apps/operations, apps/client, apps/ops-sync, packages)
The ~466 `batch()` and ~827 `withSession()` call sites all go through the D1 API. The audit covered the SQL text they run:
- **1938 literal `'now'` uses.** Writes are rewritten. Reads are evaluated on the leader at read time, which matches D1. **OK.**
- **7 sites bind a modifier** (`"+0 seconds"`, etc.) next to a literal `'now'`. The modifier is constant, so these are **OK**. No site binds `'now'` itself.
- **`ORDER BY RANDOM()`:** none.
- **`randomblob` in a multi-row INSERT … SELECT: 2 sites, a behaviour change.**
  - `apps/operations/src/worker/viewer-integration.ts:484` uses `INSERT OR IGNORE INTO viewer_session_revocation_outbox … SELECT lower(hex(randomblob(16))) …`. With more than one active association, rqlite gives every row the same id, and **all but the first revocation row are silently ignored**. This is security-relevant: viewer sessions would not be revoked.
  - `apps/operations/src/worker/viewer-direct-client-grants.ts:661` has the same pattern on the audit insert. With more than one matching grant it hits a UNIQUE violation, and the batch fails.
  - **Fix (app code, not done here):** bind a per-statement `crypto.randomUUID()` prefix and derive row ids from it, e.g. `? || ':' || association.id`. The fix is valid on D1 too.
- **Migrations applied after cutover:** their DML fires the defaults and triggers above. So migrations must run through the same remediation, then be checked with the multi-node compare.

## Remediation options (decision for the go/no-go)
1. **Pinned-clock SQLite extension (recommended to prototype).** rqlite loads extensions on every node (`-extensions-path`; the official image supports `CUSTOM_SQLITE_EXTENSIONS_PATH`).
   - A small extension wraps the default VFS's `xCurrentTimeInt64`. It also overrides `random`/`randomblob` with a PRNG seeded per request.
   - The adapter starts every write request with `SELECT rq_pin(<time>, <seed>)`, a literal replicated through Raft, and sends `norwtime&norwrandom`.
   - This makes defaults, triggers, views, `CURRENT_*`, the bound-`'now'` case and per-row `randomblob` behave as on D1, including Raft-log replay. It needs no schema change, and it removes rqlite's SQL re-serialization from the write path.
   - Cost: about 100 lines of C, plus a build step for linux/amd64.
2. **Clock table plus schema migration.** Rewrite 176+84 triggers and 25 views to read time from a replicated `rq_clock` row. DEFAULTs cannot hold subqueries, so the 835 default columns need either table rebuilds or an adapter that adds explicit values to every INSERT. That INSERT rewriting needs an SQL parser, and it cannot reach INSERTs that run inside triggers. This is large and fragile.
3. **Postgres (CloudNativePG).** Physical replication, so none of this applies. Full port of 402 migrations, ~2300 triggers and the runtime SQL.
4. **dqlite**, which replicates SQLite WAL frames physically and so is deterministic by construction. Not evaluated here; it has no HTTP SQL server, so one would need building.
