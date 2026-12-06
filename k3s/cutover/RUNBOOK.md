# Ops cutover runbook: D1 to rqlite on K3s, and rollback

Hub task `209f352b` (k3s-production, stream E).

**Status:** rehearsed on this PC against real staging data (R5/R6), plus one remote
rollback drill into scratch staging D1s. After Hermes's review (`agent-bus`
`reviews/k3s-system/ae-source-assist-20261204.md`, section E) the gates below were
added. By default the rehearsal builds a synthetic source in local D1 from the migration
chain. With `SOURCE=remote` it reads the staging D1s, read only (the lead allowed this for
R7 and R9); every write goes to the local rehearsal stack only. The production run needs:
- Beau's explicit go, recorded in the Hub
- Hermes's sign-off on the host steps

Nothing in this runbook authorizes it.

**Scope.** One window moves all of these:
- the three Workers: `ledgetop-ops`, `ledgetop-clients` and `ledgetop-ops-sync`
- both D1 databases: `ltds-ops` and `client-data`

They share both databases and call each other through 13 service bindings. R2, Stream,
Turnstile stay on Cloudflare. Cloudflare Queues are retired: on K3s, file events and
thumbnail jobs go through the rqlite jobs table, and `BucketScanner` replaces R2 event
notifications (stream C, PR #900).

**Tool.** `k3s/cutover/cutover.py` (Python stdlib only). Run it as
`python -I k3s/cutover/cutover.py <cmd>`.

Every command prints one JSON line. A non-zero exit means **stop**.

D1 commands need `--wrangler "node <path>/wrangler.js"`, with an **absolute** path (the
scripts below `cd` into a run directory), quoted inside the spec if it has spaces:
`--wrangler "node \"$WJS\""`. The tool refuses `.cmd`/`.bat`
shims such as `npx.cmd`: cmd.exe would re-parse `--command` SQL, which carries client
data, so `&` or `%VAR%` in a row could run or expand on the operator PC.

Built-in guards. Each one fails closed:
- **Exact D1 target.**
  - Every D1 command needs `--database-id`, and `--config` must bind `--db` to that id.
  - It needs exactly one of `--local` or `--remote`. There is no default.
  - These need `--production-go "<who, when, Hub ref>"`:
    - a name without `staging`
    - an id bound in the repo's production configs (`apps/*/wrangler.jsonc`), whatever
      the name
- **Exact rqlite target.**
  - `rqlite-load` and `rqlite-verify` need `--voters`, the intended voter node ids.
  - Ids are per cluster (`ops-1..3`, `delivery-1..3`), so the wrong cluster fails.
  - The cluster's voters must be exactly those ids, all reachable.
  - `rqlite-verify` also asks each URL's `/status` for its node id, so an alias of one
    node cannot stand in for another.
- **Immutable, clean, verified input.**
  - Every manifest pins the file's SHA-256.
  - `build` fails on FK violations.
  - `compare` fails if either side has FK violations, even when the two match.
  - `d1-counts` reads live D1 back **row by row**. It compares every table's
    `(physical rowid, typed values)` with the copy.
    - Values are compared as exact typed bytes: storage class plus hex of TEXT/BLOB,
      decimal INTEGER, and REAL as the number.
    - It deletes any earlier receipt once its own preflight passes (a refused run id or
      fence record leaves another run's receipt alone). Only a passing check writes
      `<copy>.live.json`, bound to `--run-id` and to the SHA-256 of the operator's fence
      record (`--fence`).
  - `rqlite-load` independently re-checks the file against its manifest: integrity, FK
    violations, SHA-256, rollback journal with no WAL. It refuses the load unless:
    - the live receipt belongs to this run and this exact fence record
    - the receipt was written after the fence
    - the receipt is younger than `--max-age-min` (default 30; a longer window is the
      operator's call), checked again immediately before `/db/load` is sent
    - the receipt is not dated more than 120 s in the future (clock-skew limit)
    - `--voters` names at least 3 voters
  - The receipt is still **not** a writer fence. It shows that every live row read back
    after a recorded fence matched the copy: a scoped readback under the operator's fence,
    not a provider snapshot. The fence evidence itself is the operator's.
- **No blind replace.**
  - `rqlite-load` only loads an empty cluster. There is no `--replace`.
  - `d1-import` only imports into an empty D1, and fails unless the target's object
    list and row counts match `--source` (below).
  - A partial, failed or doubtful load or import means: discard that target, create a
    fresh one, reconcile, then copy again.
- **Every part checked before any is imported.**
  - `d1-import` reads the part list `d1-sql` wrote (`<prefix>.parts.json`).
  - The list must be complete: `count` matches, and parts are numbered 001..N in order.
  - It checks each part's SHA-256, encoding, the 100 kB statement cap, the `--command`
    size, and that there is no transaction control.
  - Only then does it import the first part, from private copies of the checked bytes,
    not the original paths.
  - The list must have been written from `--source`, the SQLite file `d1-sql` read
    (`source_file_sha256`). A list cut short but still numbered 001..N passes these
    checks, so after the import the target is compared with `--source`: the same tables,
    indexes, views and triggers, no `_cutover_stage` left, and the same row count per
    table. Otherwise it fails as incomplete, and the target is discarded.
  - `"complete": true` means only that: object names and types, and row counts. It is
    **not** full equivalence of values, DDL, rowids or sequences.
  - `--source` must be the closed, immutable backup from `rqlite-backup` (`fmt=delete`,
    no WAL beside it). A source still changing in a WAL can pass with different values.
  - The re-export and full compare after the import (Rollback B step 4) stay a
    **required** step before switching back.
- It never overwrites a file.

## What rehearsal found about D1 (why the tool looks like this)

1. **D1's own export is not a restorable remote backup for `ltds-ops`.** A remote import
   of staging's own export failed with `no such table: main.pa_connector_revisions`. The
   export inserts child rows before a parent table exists.

   So the original D1 must be restored with **Time Travel**, not by re-importing an
   export.
2. **D1's export drops rowids.** It writes column-listed INSERTs without `rowid`. Tables
   without an INTEGER PRIMARY KEY get renumbered, and any gaps close up. On staging,
   3 of the 525 such tables in `ltds-ops` were affected:
   - `client_hub_search_values`
   - `sua_reservations`
   - `role_permissions`

   App code reads `rowid` (audit timeline cursors and others), so the copy must keep it.
   - `d1-rowids` saves the live rowids and row content of every renumbered table.
   - `build --rowids` restores them, checking each row against live D1.
   - `d1-rowids` and `d1-counts` read every live row back with its rowid and compare the
     pairs exactly. Aggregates are not enough: Hermes showed that swapping two
     equal-length rows across rowids leaves count, max, sum and length-weighted sums
     unchanged. `build --rowids` refuses anything that is not a pure renumbering.
   - `x INTEGER PRIMARY KEY DESC` is **not** a rowid alias in SQLite. The tool tells
     aliases apart by the primary key's autoindex, not by the declared type.
   - D1's SQLite formats REALs differently from a current local SQLite: `quote()` and
     `printf('%!.17g')` both differ (`46.54975436` vs `46.549754360000001`). `quote()`
     also stops at an embedded NUL. So text renderings are not compared. Each column is
     read back as its storage class plus an exact value:
     - TEXT/BLOB: hex of the bytes
     - INTEGER: decimal text
     - REAL: the number, whose JSON form is the shortest round-trip
     - ±infinity: a word

     Known gap: JSON has no negative zero, so `-0.0` and `0.0` compare equal in the
     readback. The checksums still tell them apart.
   - Checksums and readback use the **physical** rowid. A table may have a column named
     `rowid`, which hides it. The tool then uses `_rowid_` or `oid`, and refuses the
     table if all three names are taken.
3. **D1's file import (`execute --file`) doesn't reliably honor
   `PRAGMA defer_foreign_keys`.** Rehearsal showed this three ways:
   - An 18 MB synthetic file with an FK cycle was rolled back:
     > D1 DB was reset and rolled back to its last known good state
   - A real 6.5 kB cyclic part failed the same way, even with the rows swapped.
   - Another 2.5 kB cyclic part passed.

   The same 6.5 kB SQL **passed through `execute --command`**, which is one query batch
   in one transaction. `ltds-ops` has six FK cycles and five self-referencing tables,
   for example `pa_connectors` ↔ `pa_connector_revisions`. `client-data` has none.

   So `d1-sql` never relies on deferral in a file:
   - tables load in FK order
   - FK parent names, column names and type words fold **ASCII** case only, as SQLite
     does (`REFERENCES PARENT` → `Parent`, but `PÄ` and `pä` are different tables)
   - inside a cycle, **rows** load in reference order, so a self-referencing tree loads
     parent first. SQLite itself matches child rows to parent rows. Each child value
     is first stored in a temp column declared with the parent key's **affinity**, worked
     out by SQLite's rules from the declared type. Only the fixed words INTEGER, TEXT,
     BLOB, REAL or NUMERIC go into that SQL, never the declared type itself (a legal
     `"TEXT WIDE!"` would break it). `ANY` in a STRICT table keeps values as given, so it
     is BLOB there. The value is then compared under the parent key's collation, as D1's FK
     check does. An INTEGER `2` matches TEXT `'2'`, not `'02'`. A `NOCASE` key such as
     `'A'` → `'a'` is ordered correctly.
   - only rows that truly reference each other go into a `.query.sql` part, which
     `d1-import` sends as one `--command` batch (capped at 24,000 characters by the
     Windows argv limit)

   Staging needs 2 such parts, both a few kB. The self-check replays every part
   statement by statement with FKs on, and only `.query.sql` parts get a transaction.
4. **100 kB statement cap.** 12 staging rows produce larger INSERTs. Their TEXT values
   are built in a temporary `_cutover_stage` table in ≤20,000-character chunks. The real
   row is then inserted once, so CHECK constraints see the whole value. The helper is
   dropped in the last part. An oversized BLOB still stops the tool; staging has none.
5. **Unique indexes must exist before the rows they guard.** D1 enforces FKs, and an FK
   whose parent key is only a UNIQUE INDEX fails with `foreign key mismatch` otherwise.
6. **No virtual tables exist** today; there are only VIRTUAL *generated columns*, which
   copy fine. D1 cannot export virtual tables, so the tool refuses them. If FTS5 is ever
   added, extend this runbook first.

## Write freeze: a hostname switch, not an app flag

The only freeze in code is `CLIENT_PORTAL_NOTIFICATION_MIGRATION_MAINTENANCE`. It covers a
few notification routes and nothing more.

A full app flag would have to cover every entry point in all three Workers: fetch,
scheduled, queue, Workflow steps and RPC. That is a cross-stream code change. Instead,
the freeze closes every way into the Workers:

| Writer path | Fence | Evidence |
|---|---|---|
| HTTP on the 10 hostnames: staff, portal, share links, `incoming`, PA → Sync, NAS broker, Viewer callbacks, Intel, OAuth callbacks | Detach the Worker custom domain and CNAME the host to the tunnel. Its ingress returns `http_status:503` until opening | `curl -sI` returns 503 on every host |
| `workers.dev` and preview URLs | Already off (`workers_dev: false` ×3). Confirm previews are off | Read-only config check |
| Crons: Ops has 10 live (9 in config, plus `6-51/15`), Client 2, Sync 1 | Deploy each Worker with `"triggers": {"crons": []}` from the **released commit**, after saving the live list | Cron events stop. Propagation takes up to 15 min |
| Queue consumers: `ltds-file-events`, `ltds-thumbnail-jobs`, `ltds-thumbnail-jobs-dlq` | First let the backlog drain to 0 (HTTP is already fenced), and record that UTC time as `T_events`. Then `wrangler queues consumer worker remove <queue> ledgetop-ops`. Later messages wait in the queue (4-day retention) and K3s never reads them; `BucketScanner` replaces them | `wrangler queues info`: backlog 0, no consumer |
| Workflows (6): `ltds-r2-crud`, `ltds-incoming-upload-lifecycle`, `ledgetop-incoming-rclone-promotion`, `ltds-dropbox-import`, `ltds-bulk-download`, `ltds-cloud-transfer` | Nothing new starts once HTTP and crons are off. Drain the running ones, or terminate them from a recorded list (they cannot resume on K3s) | No running, queued or paused instances |
| `ThumbnailRendererContainer` DO and its container | Reached only from Ops fetch and queue handlers, so it is fenced along with them. Check for DO alarms in prep | No DO requests in analytics |
| RPC between the three Workers | Fenced transitively: every caller is one of the three | — |
| Humans and agents with D1 API rights; CI (`production-auto-release.yml`) | `gh workflow disable`, plus a Hub broadcast | Workflow shows as disabled |
| **Anything missed** | — | See below: equal exports are a tripwire, not proof |

**What counts as frozen.** Two identical exports cannot prove that nothing wrote: a write
and its undo, or a write after export B, leave them equal. The copy may start only when:
1. **Every row above has its evidence recorded** in the Hub before export A, by the
   operator who checked it. The same evidence also goes into this run's **fence record**
   `fence.json`:
   ```json
   { "run_id": "<run>", "fenced_at": "<UTC, ...Z>", "dbs": ["ltds-ops", "client-data"],
     "hosts_503": ["<host: curl result>", "..."], "cron_deploys": ["<worker: version id>"],
     "queues_drained_at": "<T_events>", "workflows_running": 0,
     "release_workflow_disabled": true, "hub_ref": "<Hub record>" }
   ```
   The tool refuses a record with a missing or mistyped field (`dbs`, `hosts_503`,
   `cron_deploys` lists of strings; `workflows_running` the integer 0; `fenced_at` and
   `queues_drained_at` UTC times), running Workflows, an enabled release workflow,
   another run id, or a `fenced_at` more than 120 s in the future. `queues_drained_at` is
   only parsed: the tool checks neither its order against `fenced_at` nor whether it is
   in the future. It binds each database's live receipt to
   the record's exact bytes. Editing the record afterwards voids both receipts.
   - It **cannot** see Cloudflare. The record is the operator's attestation, checked by
     the second operator.
2. **The drain is complete**: queues at 0, Workflows finished or terminated.
3. **Exports A and B are equal** (the tripwire).
4. **`d1-counts` after export B** reads every live row back for **both** databases under
   the same run and fence record. Each matches its copy: a scoped readback under the
   operator's continuous fence, not an atomic snapshot. That writes the live receipts
   `rqlite-load` requires, which expire after `--max-age-min`.

If any of these fails, stop: "Join or abort" (step 2) first, with both shells settled and
every target accounted for, and the rollback it selects. Only then find the writer, fence
it, and start step 2 again: a new run directory, recreated empty clusters.

## Timings

Staging rehearsals R5 and R6 (2026-12-04, code at 72a25c1f8). Real staging D1 export on this PC,
local 3-node rqlite 10.8.1 in Docker, rollback into a fresh local D1. Seconds per step,
R5 / R6. `ltds-ops-staging` is 18.8 MB with 545 tables and 10,468 rows.
`client-data-staging` is 1.3 MB.

| Step | ops | delivery |
|---|---|---|
| `d1-export` (each of A and B) | 6.6–7.5 | 5.6–6.9 |
| freeze gap between A and B | 30 (production: ≥300) | 30 (production: ≥300) |
| `build` (each) | 1.7–1.9 | 0.3 |
| `d1-rowids` (live, 525 / all rowid tables) | 76 / 82 | 42 / 40 |
| `build --rowids` | 1.8 / 1.7 | 0.3 |
| `d1-counts` (live) | 75 / 82 | 57 / 44 |
| `rqlite-load` | 4.5 | 4.3 / 4.2 |
| `rqlite-verify` (3 voters) | 17 | 15 |
| **Forward copy and verify, wall clock** | **~3.6 min + gap** | **~2.5 min + gap** |
| `rqlite-backup` | 2.7 / 2.8 | 2.2 |
| `d1-sql` | 1.1 / 1.3 | 0.3 / 0.2 |
| `d1-import` (local D1) | 32 / 37 | 13 / 10 |
| `d1-import` (**remote** scratch D1, drill) | 22 | 16.5 |
| check: re-export, build, `d1-rowids`, build, compare | ~105 | ~53 |
| **Rollback B copy and verify, wall clock** | **~2.5 min** | **~1.2 min** |

Whole rehearsal script: 607 s (R5) and 605 s (R6), with 30 s freeze gaps.

Plan production as:
- freeze steps 1.1–1.5: ≥ 15 min of cron propagation, plus queue and Workflow drains
- step 2: about 15 min for both DBs, including the 5 min gaps
- opening

The live D1 checks (`d1-rowids`, `d1-counts`) dominate. R5/R6 measured them with
aggregate rowid sums, which Hermes showed can miss a swap. The final code reads every row
back instead; that was timed only against local D1. L9/L10, the exact typed readback, on a synthetic source from the migration
chain (ops 487 rows, delivery 185 rows):
- `d1-rowids`: 182–197 s (ops), 88–99 s (delivery)
- `d1-counts`: 183–203 s (ops), 94–96 s (delivery)
- L11/L12 (edb464 fixes): `d1-counts` 172–178 s / 96–99 s; `d1-import` with its check
  against `--source` 18–20 s / 13.5–14 s; whole script 916 / 954 s

The whole script took 959 s and 982 s. The typed per-column SQL is about 3× longer
than the earlier text form, so it needs more `--command` batches. The remote
time scales with data size as well as table count, and the production dry run (0.5) must
measure it before a window is planned.

Remote rollback drill (staging, real scratch D1s `rollback-*-staging-*`, deleted
afterwards): Ops imported 6 parts, including 2 `.query.sql`, in 22 s. Delivery imported
6 parts in 16.5 s. Re-export, rowid restore, live counts and checksums all matched.

## 0. Pre-checks (days before; read-only unless stated)

1. Beau's go is recorded in the Hub, covering the window, RPO/RTO and the rollback
   period. Hermes confirms the K3s target: two rqlite clusters, 3 voters each, with
   backups configured.
2. The K3s build is qualified on staging by streams A/B/C:
   - suites green on the rqlite binding
   - Access JWT checks
   - rate limiter
   - leased schedulers
   - file events and thumbnail jobs through the rqlite jobs table, plus `BucketScanner`
     for both buckets
   - `BucketScanner.init({ since })` from stream C PR #900 (cc412bfea) or later. It is
     one-shot. Objects with `LastModified >= since` are enqueued and older ones only go
     into the baseline. That covers presigned uploads that land in R2 during the freeze.
     It can't see deletes; step 3.3 handles those.

   **Writers on K3s start disabled.**
3. Record the rollback artifacts, with no secrets:
   - each Worker's deployed version ID
   - the full live cron lists
   - the queue consumer settings: file events batch 25; thumbnails batch 1,
     concurrency 4, 5 retries and the DLQ
   - custom-domain IDs, zone IDs, Access AUDs and the tunnel ID
4. **R2 object versions (gate from stream C; open).** Ops stores R2 `object.version` in
   D1 and compares it later, in `ltds-r2-crud` and elsewhere. Through the S3 API, R2 may
   not return the same version id.

   The copy keeps the stored values exactly; a mismatch would come from the new runtime.
   Design and test the remap or re-baseline on staging once there is a phase-2 storage
   target. Don't guess before then.
5. **Production dry run** (go recorded, read-only):
   1. `d1-export`, `build`, `d1-rowids`, `build --rowids` and `d1-counts` for each
      production DB.
   2. `d1-sql` on the copy, checking that no statement is oversized and that each `.query.sql` part stays under 24,000 characters.

   **A D1 export blocks the database while it runs** (staging: 6 s for 18.8 MB), so run
   this in a quiet hour.
6. Confirm by read-only call:
   - the custom-domain attach/detach API bodies
   - that the remotely managed tunnel `http_status:503` ingress applies without a restart
   - the Access app AUDs after an origin change (apps bind to hostnames)
   - how to list Workflow instances
7. Prepare the tunnel public hostnames for all 10 hosts, with ingress `http_status:503`,
   plus one **non-public smoke-test hostname** behind the same Access policy, pointed at
   the K3s Service. **Don't create the public DNS records yet**: a hostname cannot be a
   custom domain and a CNAME at once.

## Cutover dry run R7 (2026-12-05): step times and expected downtime

Run R7 used the code at a9f4398f1 and `rehearse.sh` with `SOURCE=remote`:
- **Source:** the real staging D1s, read only (export, `d1-rowids`, live readback). Nothing wrote to them.
  - `ltds-ops-staging`: 18.8 MB export, 545 tables, 10,468 rows.
  - `client-data-staging`: 1.3 MB export, 336 tables, 1,215 rows.
- **rqlite:** local 3-node clusters.
- **Rollback target:** fresh local D1s.

All gates passed:
- exports A and B equal;
- every voter matched;
- the reconcile list showed exactly the one simulated K3s write;
- rollback re-export and compare showed no differences.

Whole script: 2,239 s. **Measured** means R7's own `elapsed_s`. **Estimate** means an operator step that
was not run against staging Workers ("Not covered here"). Treat estimates as planning numbers, not results.

### Forward: freeze → export → import → verify → switch

| # | Step | ops | delivery | Kind |
|---|---|---|---|---|
| 1.1 | Hub broadcast, disable the release workflow | 2 min | | estimate |
| 1.2 | Deploy 3 Workers with `crons: []` | 5 min | | estimate |
| — | Cron propagation, runs alongside 1.3–1.5 | ≤ 15 min after 1.2 | | estimate |
| 1.3 | 10 hostnames → tunnel 503, one at a time, `curl -sI` each. **Downtime starts here** | 10 min | | estimate |
| 1.4 | Queue drain to 0, `T_events`, remove 3 consumers | 5 min | | estimate |
| 1.5 | Workflows drained or terminated; fence record and second-operator check | 5–15 min | | estimate |
| 2 | `d1-export` A | 14.8 s | 9.3 s | measured |
| 2 | Freeze-check gap | 300 s | 300 s | runbook |
| 2 | `d1-export` B | 10.7 s | 8.2 s | measured |
| 2 | `build` A + B, `compare` | 5.3 s | 1.1 s | measured |
| 2 | `d1-rowids` (live) | 341.5 s | 180.9 s | measured |
| 2 | `build --rowids` | 5.2 s | 0.8 s | measured |
| 2 | `d1-counts` (live, every row) | 425.7 s | 241.3 s | measured |
| 2 | `rqlite-load` | 8.8 s | 6.6 s | measured |
| 2 | `rqlite-verify` (3 voters) | 20.3 s | 15.3 s | measured |
| 2 | **Step 2 per DB** | **14.0 min + 5 min gap** | **7.9 min + 5 min gap** | measured + gap |
| 3.1 | Smoke host only: staff, portal, share link, `incoming` | 10 min | | estimate |
| 3.2 | 10 public hostnames → K3s Service. **Downtime ends** with the last one | 10 min | | estimate |
| 3.3 | Schedulers, `BucketScanner.init`, file-index reconciliation, remove R2 notifications | 10 min | | estimate, after downtime |

**Expected forward downtime**, from the first 503 (1.3) to the last host on K3s (3.2):

| Part | Minutes |
|---|---|
| Freeze 1.3–1.5 | 20–30 (the cron propagation ends inside it) |
| Step 2, both DBs one after the other | 22 measured + 10 gaps = **32** |
| Opening 3.1–3.2 | 20 |
| **Total** | **≈ 75–80 min** |

Plan a **2 h window**.

The two live checks take 90 % of the tool time: `d1-rowids` and `d1-counts`, 19.8 of 21.9 min. They are
remote reads whose cost grows mainly with table count and `wrangler` calls (see L13 below).
- Running the two DBs side by side (two shells, each with its own fence receipt) would make step 2
  max(14.0, 7.9) + 5 = **19 min** and the total ≈ 62–67 min. That is not rehearsed; the script runs them in
  turn.
- Production row counts differ from staging; 0.5's production dry run sizes the live checks before the
  window is booked.

R9 below runs the DBs side by side, with faster live checks.

### Roll back

| Step | ops | delivery | Kind |
|---|---|---|---|
| **A** (before any K3s write): undo 1.3, re-attach the 10 custom domains | 10 min | | estimate |
| **A**: redeploy recorded versions with saved crons; re-add consumers and R2 notifications | 10 min | | estimate |
| **A: added downtime** after the decision | **≈ 20 min** | | estimate |
| **B** 1: fence K3s (ingress 503, R2 notifications, scale to 0, two backups compared) | 10 min | | estimate |
| **B** 2: `rqlite-backup` + `compare` (reconcile list) | 4.0 s | 2.4 s | measured |
| **B** 3: reconcile side effects in `*_outbox`/`*_jobs`/... | 15–60 min | | estimate, human |
| **B** 4: `wrangler d1 create` ×2 | 2 min | | estimate |
| **B** 4: `d1-sql` | 3.0 s | 0.5 s | measured |
| **B** 4: `d1-import` (local D1; remote drill on 2026-12-04: 22 s / 16.5 s) | 114.8 s | 37.4 s | measured |
| **B** 4: re-export, build, `d1-rowids`, build, `compare` | 526.4 s | 215.4 s | measured |
| **B** 4: **copy and verify per DB** | **10.9 min** | **4.4 min** | measured |
| **B** 5: new `database_id`s PR (reviewed), deploy, hosts back, consumers, smoke | 35–50 min | | estimate |
| **B: downtime** from the decision to D1 serving again | **≈ 75–140 min** | | the reconcile is the spread |

B's copy and verify run one DB after the other. Run side by side, they would take max(10.9, 4.4) ≈ 11 min.

Local synthetic run L13 at 925e14052 on the same day: 2,442 s. It is no faster than R7 although it holds
far fewer rows (487 / 185). The live checks' cost there is per `wrangler` call and per table, not per row.

### R9 (2026-12-05): parallel reads, both DBs side by side. Supersedes R7's step 2 and totals

R7's live checks were about 90 sequential `wrangler d1 execute` calls each, at 4–5 s a call whatever the
call reads (R7: ops 18.8 MB at 4.7 s a call, delivery 1.3 MB at 5.0 s a call). So the time follows the call
count, not the rows. Code 42ca15d46 changed three things:
- `d1-rowids` and `d1-counts` run their batches 8 at a time (`--jobs`, 1–16, default 8; `--local` always
  runs 1, because local D1 gives SQLITE_BUSY under concurrent processes).
- `d1-rowids` reads the live rowids **inside the gap**, against the copy built from export A. D1 is frozen,
  and export B must equal A (the tripwire), so those rowids hold for B too.
- ops and delivery run side by side, in two shells. Rollback B's copies can also run side by side remotely.

R9 used the same source as R7 (real staging D1s, read only; same sizes, row counts and export hashes) and
`GAP=300`. All gates passed: exports equal, every voter matched, the reconcile list showed only the
simulated K3s write, and the rollback compare showed no differences.

| Step 2 (R9, measured) | ops | delivery |
|---|---|---|
| `d1-export` A + `build` | 8.5 + 2.4 s | 5.3 + 0.3 s |
| `d1-rowids` (live, in the gap) | 36.3 s (R7: 341.5) | 20.4 s (R7: 180.9) |
| rest of the gap | to 300 s from export A | to 300 s from export A |
| `d1-export` B + `build` + `compare` + `build --rowids` | 8.0 + 1.8 + 0.0 + 2.5 s | 6.1 + 0.3 + 0.0 + 0.3 s |
| `d1-counts` (live readback) | 33.8 s (R7: 425.7) | 18.0 s (R7: 241.3) |
| `rqlite-load` + `rqlite-verify` | 7.0 + 16.8 s | 6.4 + 15.1 s |
| **Step 2, wall clock** | **373 s** | **349 s** |

**Step 2 for both DBs: about 6.2 min with a 5 min gap** (R7: 32 min). It is the gap plus about 73 s.
- **Gap policy (Hermes, 2026-12-06): at least 300 s elapsed after export A completes successfully**, before
  export B starts. `build` and `d1-rowids` against A may overlap the gap, and must succeed before B. R9
  counted 300 s from the start of export A, so its 373 / 349 s are not this policy's timing: add about
  export A's own duration (5–9 s). 120 s and the start-to-start count are **not** approved.
- The gap is a tripwire, not the proof. The proof is the fence evidence (1.3–1.5, the second-operator
  check) plus the live readback after export B. A longer gap does not fence a writer.
- Rollback B, R9, local D1 (so one call at a time, DBs in turn): ops 246 s, of which `d1-rowids` 190.6 s.
  Remote it runs at `--jobs 8`; the remote import drill (2026-12-04) took 22 s / 16.5 s. Expect about
  1–2 min per DB remote, not measured.
- One local-only flake: delivery's rollback `d1-rowids` failed once on local D1 (empty wrangler error). The
  rerun passed (97.06 s, nothing renumbered) and the compare showed no differences. The script now stops
  that DB at the first failed step.

**Production size, estimated.** The Hub task gives production D1 about 36 MiB, about 1.8× staging's 20 MB
for both DBs. Production row counts are not known here, and production was not read.
- The live checks cost per call, not per MB, and the call count follows table count and row width. The
  schema, and so the table count, is the same, so expect about the same calls: + 0–50 %.
- Export: about 9 s plus 0.3 s per MB, so about +5 s.
- Step 2 in production: **about 7 min with the 300 s gap after A**. The 0.5 production dry run (read
  only, its own go) measures it before the window is booked.

**Expected forward downtime, revised (estimates except step 2):**

| Part | As written (1.2 after the decision) | With two operator changes |
|---|---|---|
| Cron deploy 1.2 + propagation | inside the freeze, 15 min | done ≥ 15 min **before** the first 503 |
| 10 hostnames → 503 (1.3) | 10 | **2**: scripted switch (not written yet; Cloudflare token is Beau's) |
| Queue drain, consumers off (1.4) | 5 | 3 |
| Fence record, second operator (1.5) | 5–15 | 5 |
| Step 2, both DBs side by side | 6–7 (gap ≥ 300 s after A) | 6–7 (same gap) |
| Smoke 3.1 | 10 | 5 |
| 10 hostnames → K3s (3.2) | 10 | **2**: same script |
| **Total** | **≈ 47–56 min** | **≈ 23–25 min** |

**Under 30 min needs both changes:** the cron deploy before the downtime starts, and a scripted, checked
hostname switch both ways. Without them, plan for about 1 h and book a 2 h window.

## 1. Freeze (T+0)

1. Hub broadcast. Disable the release workflow.
2. Deploy the three Workers with `crons: []`, from the released commit and changing
   nothing else. Wait out the 15 min propagation before step 2 starts.
3. Switch hostnames one at a time:
   1. Detach the custom domain.
   2. CNAME it to `<tunnel-id>.cfargotunnel.com`.
   3. `curl -sI` must return 503.

   Order:
   1. `ops.*` ×3
   2. `incoming.`
   3. `portal.*` ×3
   4. `delivery.`
   5. `client.`
   6. `ops-sync.`
4. Now that HTTP can no longer enqueue jobs, wait for each queue's backlog to reach 0
   and record `T_events`. Then remove the three queue consumers. **Keep the queues** for
   the rollback period: Rollback B parks R2 events in them.
5. Drain or terminate Workflows. Wait out the cron propagation.
6. External callers now get 503 and must retry: PA → Sync, the NAS broker, the Viewer
   and the processing hosts. In pre-checks, confirm both of these retry rather than
   drop work:
   - the PA outbox (PA's owner)
   - the NAS broker (Hermes)

## 2. Copy and verify (per DB: `ops` → `ltds-ops`, `delivery` → `client-data`)

Run it as a script, never by pasting lines: `set -euo pipefail` stops at the first
failed gate. Run the same script for delivery (`client-data`, its id, config, voters and
cluster) **at the same time in a second shell**, after the shared fence record exists. Each
shell stops only its own DB. Any failure in either → "Join or abort" below, then the
rollback it selects, for both.

Before releasing either shell, the designated operator creates a **fresh** shared run
directory (`mkdir run-<run>`, never reused: `mkdir` fails if it exists) and writes two
files in it **once**. Both shells work in it and require both files; neither writes them.
- `cron-not-before.txt`: `date -u +%FT%TZ`, written immediately before releasing both
  export A commands. It is the common release marker for the K3s `notBefore` (step 3.3),
  not a measurement of D1's first snapshot.
- `stop-deadline.txt`: the absolute stop / no-new-load time (Unix seconds), agreed before
  the window, with a rollback reserve. No shell starts a new step after it.
- `STOP` (absent at the start): the abort marker. A shell that fails creates it on exit;
  either operator may create it by hand. While it exists no shell starts a new step, and
  `rqlite-load` sends no load: it checks the deadline and `STOP` last, immediately before
  the POST.

The credential-bearing rqlite calls go only through the existing protected operator
transport: `kubectl port-forward` to loopback (or trusted direct https). `cutover.py`
refuses `RQLITE_USER`/`RQLITE_PASSWORD` over plain http to any other host, never
passes them to Wrangler, and ignores `HTTP(S)_PROXY`: every call goes direct. Forward each
member pod on its own port (`kubectl port-forward pod/rqlite-ops-0 <fwd-n1>:4001`, ...) and
the load target to one of them.

Start it from the repo checkout. Everything from the checkout (the tool, the configs) is
made absolute before the `cd`; every artifact (`fence.json`, exports, copies, markers) is
relative to the run directory.

```bash
set -euo pipefail
RUNDIR=<absolute path of the shared run-<run> directory>
trap '[ $? = 0 ] || touch "$RUNDIR/STOP"' EXIT                              # first: ANY failure from here stops the peer
REPO=$(git rev-parse --show-toplevel)                                        # the checkout, before the cd
P() { python -I "$REPO/k3s/cutover/cutover.py" "$@"; }
WJS=<absolute path>/wrangler.js                                              # one Wrangler for every call
case $WJS in /*|[A-Za-z]:/*) [ -f "$WJS" ] ;; *) false ;; esac || { echo "WJS must be an absolute wrangler.js"; exit 1; }
W=(--wrangler "node \"$WJS\""); CFG="$REPO/apps/operations/wrangler.jsonc"
# rqlite calls only, never exported or echoed; user `restore` has load, backup, query, nodes, status.
RQ() { RQLITE_USER=restore RQLITE_PASSWORD="$(cat <restore-password file>)" P "$@"; }
D1=(--db ltds-ops --database-id 6ebf7514-d306-4615-ae56-ad869c874dbd --remote
    --config "$CFG" "${W[@]}" --production-go "Beau <date> Hub <ref>")
V=ops-1,ops-2,ops-3                                                          # intended voters
RUN=(--run-id <run> --fence fence.json)                                      # this run's fence record
cd "$RUNDIR"                                                                 # the fresh shared run directory
[ -s cron-not-before.txt ] && [ -s stop-deadline.txt ] || { echo "release marker or deadline missing"; exit 1; }
DEADLINE=$(cat stop-deadline.txt)
before() { [ ! -e STOP ] && [ "$(date +%s)" -lt "$DEADLINE" ] || { echo "STOP or past the deadline: join or abort"; exit 1; }; }
GAP=300                    # seconds after export A completes; the adopted minimum, never less
before; P d1-export "${D1[@]}" --out ops-a.sql
sleep "$GAP" & gap=$!      # starts when A has completed; sleep counts elapsed time, not the wall clock
P build ops-a.sql ops-a.sqlite                                        # may overlap the gap,
before; P d1-rowids "${D1[@]}" --copy ops-a.sqlite --out ops-rowids.json  # and must succeed before B (--jobs 8)
wait $gap || exit 1        # the full gap, or no export B
before; P d1-export "${D1[@]}" --out ops-b.sql
P build ops-b.sql ops-b.sqlite
P compare ops-a.sqlite.manifest.json ops-b.sqlite.manifest.json             # tripwire: A must equal B,
before; CI=1 node "$WJS" d1 time-travel info ltds-ops --config "$CFG"  # so A's rowids hold for B; bookmark NOW
P build ops-b.sql ops-copy.sqlite --rowids ops-rowids.json
before; P d1-counts "${D1[@]}" --expect ops-copy.sqlite.manifest.json "${RUN[@]}"  # live readback -> receipt
before; RQ rqlite-load ops-copy.sqlite --url http://127.0.0.1:<fwd-n1> --voters $V "${RUN[@]}" \
   --deadline "$DEADLINE" --stop-file "$PWD/STOP"                            # fresh cluster only; checked again pre-POST
before; RQ rqlite-verify --nodes http://127.0.0.1:<fwd-n1>,http://127.0.0.1:<fwd-n2>,http://127.0.0.1:<fwd-n3> \
   --voters $V --expect ops-copy.sqlite.manifest.json                        # every intended voter, each forwarded directly
date -u +%FT%TZ > ops.done                                                   # this DB copied and verified
```

What each step proves:
- **`build`** creates triggers only after the rows, so nothing fires on copied data. It
  fails if there are FK violations.
- **`rqlite-load`** posts the binary file (`/db/load`). Raft replicates the file, so
  rqlite rewrites no `CURRENT_TIMESTAMP` or `RANDOM()`.
- **`rqlite-verify`** pulls each voter's own copy (`/db/backup?noleader`) and compares it
  with the manifest:
  - `integrity_check`
  - the schema hash
  - per table: rows, rowid stats and a SHA-256 over `rowid, *`, keeping storage class
    (`1`, `'1'` and `1.0` differ)

**Any failure → "Join or abort" first, then the rollback it selects.** Keep `ops-copy.sqlite`, its manifest and its live
receipt: they are the cutover baseline. A failed or interrupted `rqlite-load` leaves the
cluster doubtful. Do not reload it: recreate the cluster empty, prove its voters again,
and load once.

**Join or abort** (two operators and this checklist; no coordinator service):
- Open nothing, not even the smoke host (3.1), until **both** shells have finished with
  every intended voter verified: `ops.done` **and** `delivery.done` exist, and `STOP` does
  not. Each external admission (3.1 smoke, 3.2 public ingress, 3.3 schedulers and
  consumers) is a two-operator stop: both check the run directory (`STOP`), the deadline
  and each other's shell before it, and record the time it was admitted.
- If either shell fails, `STOP` appears, or the stop deadline passes, at any point before
  or during step 3: `STOP` exists (or create it); start no new step or admission.
  Then settle the other shell. A running read may finish or be stopped. A `rqlite-load`
  that is running, or whose outcome is unknown, is waited for or killed, and that cluster
  is marked doubtful (discard, recreate empty, never reload).
- Only when both shells have stopped and every target is accounted for, pick the rollback
  for both DBs:
  - **Rollback A** only if no K3s write can have happened: 3.1 was never admitted.
  - **Rollback B** once 3.1 was admitted, or if writes cannot be ruled out.

  Which B depends on how far step 3 actually got (check, don't assume):
  - `STOP` before 3.1: Rollback A.
  - After 3.1, before 3.3: Rollback B. The R2 notifications were never removed and
    `BucketScanner` never ran: B 1.2 and 1.3 say what that changes.
  - After 3.3 started: Rollback B with the recorded notification configuration and the
    scanner's actual progress.

  Never restore the D1 writers while either shell could still load. Starting step 2 again
  goes through this same accounting first.

## 3. Opening

1. Enable K3s reads and writes for the **non-public smoke-test hostname only**. Smoke
   test with real Access sessions:
   - a staff page
   - a portal page
   - a share link
   - an `incoming` page

   This writes to rqlite: last-seen, audit. **If it fails:** create `STOP` and go through
   "Join or abort" (step 2). Smoke was admitted, so it selects Rollback B, in full: the
   reconcile list, the copy back into a fresh D1 and the full `compare` before D1 resumes.
2. Point the 10 public hostnames' ingress at the K3s Service.
3. Enable the K3s schedulers and consumers with lease epoch 1, after the same
   two-operator stop ("Join or abort").
   - Set the `CronScheduler` `notBefore` (stream C, PR #900) so that no slot runs on both
     sides. Use `cron-not-before.txt`, the common release marker written once just before
     both shells' export A (step 2), not the end of the step 1.2 deploys: trigger removal
     can take up to 15 min to propagate, so Cloudflare may still fire after the deploy.
     - Anything Cloudflare ran before export A is already in the copy.
     - The fence evidence and drain (Write freeze, "What counts as frozen") show nothing
       wrote after export A; the live readback ties the copy to D1 after the fence.
     - K3s catches up the slots from export A onward exactly once.
     - Slots between the end of the step 1.2 deploys and export A run on **neither**
       side. List the cron slots in that window (it can be tens of minutes). Periodic
       sweeps catch up at their next slot; run any daily or one-off job from the list
       once by hand after opening (the 08:30 reconciliation is already run below).
   - Run `BucketScanner.init({ since: T_events - 5 min })` once for `client-data` and
     once for `ltds-incoming`. The 5 minutes cover clock skew between the pods and R2,
     and the idempotency key drops any overlap. Older objects only become the baseline,
     so nothing is replayed.
   - Straight after `init()`, run the **file-index reconciliation** job explicitly. It is
     normally the Ops cron at 08:30. The scanner can't see R2 deletes made during the
     freeze, and this job brings the file index into line with them. Don't wait for
     08:30.
   - **Only then** remove the R2 event notifications that feed `ltds-file-events`.
     Record their exact configuration first: Rollback A/B re-adds them.
4. Leave D1, the Worker code and the Time Travel bookmark untouched for the whole
   rollback period.

## 4. Rollback

### A. Before any K3s write (failure in step 2)

Undo step 1 in reverse:
1. Set the tunnel ingress to 503.
2. Delete the CNAMEs and re-attach the custom domains.
3. Redeploy the recorded versions with the saved cron lists. Ops has 10 crons, not the
   9 in config.
4. Re-add the R2 event notifications if step 3.3 removed them, and the queue consumers
   with the saved settings. The Worker then works through any messages that waited in
   the queues.
5. Re-enable the release workflow.

There is nothing to reconcile.

### B. After K3s writes (rehearsed end to end)

Run steps 1.5 to 4 in one rollback shell from the repo checkout. It is a new shell: the
step 2 script's functions ended with it, so define them again first.
```bash
set -euo pipefail
REPO=$(git rev-parse --show-toplevel)                                        # the checkout, before the cd
P() { python -I "$REPO/k3s/cutover/cutover.py" "$@"; }
WJS=<absolute path>/wrangler.js                                              # the same one as step 2
case $WJS in /*|[A-Za-z]:/*) [ -f "$WJS" ] ;; *) false ;; esac || { echo "WJS must be an absolute wrangler.js"; exit 1; }
W=(--wrangler "node \"$WJS\"")
RQ() { RQLITE_USER=restore RQLITE_PASSWORD="$(cat <restore-password file>)" P "$@"; }  # rqlite calls only
cd run-<run>                                                                 # step 2's run directory
```

1. **Fence K3s.**
   1. Set the ingress for all 10 hosts and the smoke host to `http_status:503`. That one
      change covers HTTP, the PA/NAS callbacks and Access logins.
   2. R2 event notifications, **per bucket and rule** (`client-data`, `ltds-incoming`), as
      each actually is:
      - Removed in 3.3: re-add exactly that rule, from the configuration recorded there,
        and record that UTC time as its `T_rb`.
      - Never removed (B before 3.3, or 3.3 stopped before it): leave it; its `T_rb` =
        `T_events`. Every event for it since the freeze is already in the queue.

      The queues have no consumer yet, so the events wait there (4-day retention) for
      the D1 Workers.
   3. Bump the lease epoch and scale the schedulers, job workers and `BucketScanner` to 0.
      Then account for the scanner's **actual** progress:
      - It never ran (B before 3.3): K3s handled no object; the queue holds them all.
      - It ran: its last handled object time does **not** prove that every earlier object
        was handled. So for each bucket and rule whose `T_rb` is after `T_events`, treat
        the whole window from the scanner's `since` (`T_events` - 5 min) to that `T_rb`
        as unknown: list every object in it from R2 and hand them all to the D1 consumer
        once after step 5. Do not skip an object because it is older than the newest
        one handled.

      Objects K3s already handled reach the D1 consumer again: its per-object-version
      idempotency (confirmed in pre-checks) drops them.
   4. RPC runs in-process, so it is fenced with the above.
   5. Check: two `RQ rqlite-backup` runs a few minutes apart give the same result
      (`compare`).
2. Back up and list what changed, with the rollback shell's `RQ` (user `restore`) over
   the same direct, proxy-free port-forward as step 2:
   ```bash
   RQ rqlite-backup --url http://127.0.0.1:<fwd-n1> --out ops-rollback.sqlite
   P compare ops-copy.sqlite.manifest.json ops-rollback.sqlite.manifest.json --report-only
   ```
   The `compare` output is the **reconciliation list**: every table K3s changed.
3. **Reconcile side effects** before D1 takes over. The rows copy back exactly, so the
   work is in the outside world.
   - For each `*_outbox`, `*_jobs`, `*_leases`, `*_claims`, `*_intents` or `*_attempts`
     table on the list (staging has 50 in Ops and 36 in Delivery), find the rows K3s
     claimed but did not finish: mail, R2, Dropbox and PA calls.
   - Mark each one under that table's own retry and idempotency rules. Rows with an
     unknown outcome go to their owner. Never replay blind.
4. **Copy into a fresh D1.** Never import into the original: its Time Travel is the
   last resort.
   ```bash
   P d1-sql ops-rollback.sqlite ops-rollback            # -> ops-rollback.001.sql, ...002.query.sql ...
   CI=1 node "$WJS" d1 create ltds-ops-rollback-<date>
   R=(--db ltds-ops-rollback-<date> --database-id <new-id> --remote --config <absolute path of a cfg with the new id>
      "${W[@]}" --production-go "...")
   P d1-import "${R[@]}" --parts ops-rollback.parts.json --source ops-rollback.sqlite
   P d1-export "${R[@]}" --out check.sql && P build check.sql check.sqlite
   P d1-rowids "${R[@]}" --copy check.sqlite --out check-rowids.json
   P build check.sql check-final.sqlite --rowids check-rowids.json
   P compare ops-rollback.sqlite.manifest.json check-final.sqlite.manifest.json   # required
   ```
   `--source` is the closed backup from step 2, unchanged. `d1-import`'s `complete`
   covers objects and row counts only; the final `compare` is the full check, and it
   must pass before step 5.

   `d1-import` checks every part before importing any. Each part is atomic, but the
   import as a whole is not. After any failure or ambiguous error:
   1. Treat the new database as partial and **never retry into it**.
   2. Read back what it holds, for the record.
   3. Delete it and create another fresh one.
   4. Re-check the reconciliation list (step 3).
   5. Import again.
5. **Switch back.**
   1. Commit the new `database_id`s to the repo through a reviewed PR.
   2. Deploy the recorded versions with only that change and the saved crons.
   3. Delete the tunnel CNAMEs, then re-attach the custom domains (a hostname cannot be
      both). Re-add the queue consumers; the Worker then works through the R2 events
      parked since `T_rb`. Check that the jobs table has nothing left in flight (step 3)
      so that nothing is processed twice. Run the file-index reconciliation once, for
      R2 deletes made while K3s ran.
   4. Smoke test.
   5. **Only then** re-enable the release workflow. Otherwise it could redeploy the old
      IDs and split the data.

## 5. Rehearsal procedure (this PC, local only)

```bash
WRANGLER_JS=<path>/wrangler.js k3s/cutover/rehearsal/rehearse.sh <workdir> <new-run-id>  # made absolute
# Real staging data, read only (R7, R9). The config names ltds-ops-staging and client-data-staging:
SOURCE=remote STAGING_CFG=apps/operations/wrangler.staging.json WRANGLER_JS=... rehearse.sh <workdir> <run-id>
# GAP=<seconds>: freeze-check gap after export A completes (default and minimum 300)
python -I k3s/cutover/test_cutover.py   # edge cases, plus D1 commands against fake_wrangler.py
```

The script writes only to local D1 and its own Docker clusters. It:
1. Builds a synthetic source in local D1 (state under the run's workdir) from the
   repo's migration chain. It deletes one `role_permissions` row so that the export
   renumbers a table.
2. Starts two 3-node rqlite 10.8.1 clusters, pinned by digest:
   - `cut-<run>-ops` on `BASE`+0/10/20, with voters `ops-1..3`
   - `cut-<run>-delivery` on `BASE`+100/110/120, with voters `delivery-1..3`

   The default `BASE` is 4201; stream A uses 4001–4021. The script removes only its own
   run's projects, when it exits.
3. Runs step 2 for both DBs: side by side with `SOURCE=remote`, one after the other
   with a local source (local D1 locks). Rollback starts only after both have passed.
4. Writes one simulated K3s row, and stops unless rqlite reports exactly one row written.
5. Runs Rollback B steps 2 and 4 into fresh local D1s, one DB after the other (local D1
   locks under concurrent processes).

It refuses a run id whose workdir already exists. With `SOURCE=remote` it reads the
staging D1s and writes nothing to them: no migrations, no row deletion, rollback into local
D1 only. cutover.py refuses a database without "staging" in its name or with a production id.
R5/R6, R7, R9 and the remote drill used real staging data; the lead allowed read-only exports for R7 and R9.

## Not covered here

- The fencing and opening steps themselves were **not run against staging Workers**:
  custom domains, tunnel, crons, consumers, Workflows. This stream was limited to repo
  work and this PC.
- rqlite on the K3s nodes: the network, the Longhorn latency, and a leader lost during
  the load.
- The rehearsal clusters run upstream rqlite 10.8.1 without auth, not A's pinned
  `10.6.6-rqpin4` image with its auth file. Basic auth (`RQLITE_USER`/`RQLITE_PASSWORD`) is
  covered by `test_cutover.py` against a local fake, and the restore drill (#905) ran
  `/db/load` and `/db/backup` against the pinned image with auth.
- The production sizes of the `.query.sql` parts and of the renumbered tables. The dry run
  (0.5) measures them.

## Known limits (Hermes recheck, 2026-12-04)

These stay open. The tool does not claim them.
- **The writer fence is attested, not observed.** The fence record and receipts bind the
  copy to one run and one fence record. Whether every writer was really fenced, and both
  databases drained together, rests on the operator's Cloudflare evidence and the
  second operator's check.
- **D1 target identity is read from the local config.** For `--remote`, compare the id
  with the account's own `wrangler d1 list` by hand. The tool does not read it back from
  the provider.
- **Ambiguous rqlite writes.**
  - A `/db/load` whose response is an error, `error_v2` or unreadable fails as "outcome
    unknown". The cluster is then discarded, never reloaded.
  - The app adapter's handling of writes with an unknown outcome is stream A's gate,
    not this tool's.
- **rqlite CDC must stay off** on both clusters. Stream A found that CDC hooks and the
  clock-pin extension conflict. This tool neither checks nor needs CDC.
- **Source and target pairing is the operator's.** `rqlite-load` checks that the
  receipt's database is in the fence record and that the cluster has the named voters.
  It does not know that `ltds-ops` belongs on the `ops-*` cluster: the step 2 script
  pairs them.
- **A self-referencing row** whose key needs affinity conversion (`'1'` → `1`) is
  rejected by SQLite's own FK enforcement, and so by D1, even though
  `foreign_key_check` passes. Such data cannot be imported as is.
