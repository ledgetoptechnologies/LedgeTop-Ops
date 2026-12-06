# K3s platform bindings (stream C)

Replacements for the Cloudflare-only bindings that `ledgetop-ops`,
`ledgetop-clients` and `ledgetop-ops-sync` use. Target (Beau, 2026-12-04):
nothing on Cloudflare except DNS, Access, Tunnel and the email relay. R2 and
Stream stay as phase-1 backends behind these interfaces, then move in phase 2. Each adapter keeps the shape
the Worker code calls today, so the Worker code does not change. They are
built for staging proof only: nothing here is deployed, wired into a Worker,
or qualified yet. Hub task `ed8335f0-2026-4c0a-a580-a390111942f6`.

- Plain TypeScript on Web APIs (`fetch`, WebCrypto, streams), so the same
  code runs inside workerd (stream B) or Node.
- Durable state goes through a D1-shaped handle (`src/state.ts`). In K3s that
  handle is stream A's rqlite-backed D1 binding. It needs Linearizable reads,
  an atomic `batch()`, `meta.changes`, and `RETURNING`. Tests back the same
  shape with `node:sqlite`. The tables (`SCHEMA`) are bindings-owned
  (`k3s_*`). They do not belong to either D1 migration ledger. No default,
  CHECK or trigger reads a clock or calls `RANDOM()`: rqlite does not rewrite
  those.

```
node --test --test-concurrency=1 test/*.test.ts test/*.test.mjs     # Node >= 24 (type stripping); = npm test
# On Windows the renderer process-tree test skips; run it in Linux too, e.g. docker run --rm --init -v "$PWD:/b:ro" -w /b node:24-bookworm-slim node --test test/renderer-server.test.mjs
tsc --noEmit --strict --target es2023 --module nodenext --moduleResolution nodenext \
  --allowImportingTsExtensions --erasableSyntaxOnly --skipLibCheck --lib es2023,dom,dom.iterable \
  --types node src/*.ts test/*.ts                                    # TypeScript 5.9 + @types/node; must print nothing
```

The package installs no TypeScript, so the type check is a manual step: run it
with any `tsc` 5.9 that can see `@types/node` (for example the one in
`apps/ops-sync/node_modules`, adding `--typeRoots <that>/@types`).

## Binding map

| Today (wrangler) | K3s adapter | Notes |
|---|---|---|
| Queue `THUMBNAIL_QUEUE` → `ltds-thumbnail-jobs`, its consumer, and the `-dlq` consumer | `SqlQueue` + `deliverBatch` (`src/queue.ts`) | A jobs table in rqlite consumed by the workerd pods. `send()` resolves after the row commits. Leases, retries and a dead-letter queue, with settings from wrangler. `sendOnce()` adds idempotency keys for outbox writers. Cloudflare's ack/retry rules. |
| Queue `ltds-file-events` (fed by R2 event notifications) | `SqlQueue` fed by `ObjectEventLog` + `BucketScanner` (`src/object-events.ts`) | No Cloudflare Queue. See "File events" below. |
| 6 Workflows: Ops `R2_CRUD`, `INCOMING_LIFECYCLE`, `INCOMING_RCLONE_PROMOTION`, `DROPBOX_IMPORT`; Client `BULK_DOWNLOAD`, `CLOUD_TRANSFER` | `WorkflowBinding` + `WorkflowRunner` (`src/workflow.ts`) | `create({id, params})` rejects a duplicate id, `get(id)`, `status()`, `terminate()`. `step.do` (retries, backoff, timeout, `NonRetryableError`), `step.sleep` and `step.sleepUntil`. `pause`/`resume`/`restart`/`waitForEvent` throw, because no caller uses them. |
| Cron triggers (Ops 10, Client 2, Sync 1) | `CRON_MANIFEST` + `CronScheduler` (`src/cron.ts`) | Leader lease plus one claim row per slot. See "Crons" below. |
| 8 Client `ratelimits` | `SharedRateLimiter` (`src/rate-limit.ts`) | Same names and limits, read from `apps/client/wrangler.jsonc`. One shared counter per key and window. |
| `send_email` `NOTIFICATION_EMAIL` | `EmailServiceRestSender` (`src/send-email.ts`) | See "Email" below. |
| R2 `DATA_BUCKET`, `INCOMING_BUCKET` | `S3Bucket` (`src/r2-s3.ts`) | S3 API with SigV4. Phase 1 points at R2's S3 endpoint; phase 2 points at the NAS. **One cutover gate:** `object.version`. |
| `STREAM` | `streamBinding` (`src/stream.ts`) | Phase 1: Cloudflare Stream API behind this interface. Only `video(uid).generateToken()` was a binding call; Ops already uses the REST and TUS API for the rest. Phase 2: local HLS (see "Stream, phase 2"). |
| DO + Container `THUMBNAIL_RENDERER` | `thumbnailRendererNamespace` (`src/thumbnail-renderer.ts`) + `thumbnail-renderer/` image + `manifests/base/thumbnail-renderer.yaml` (staging overlay `manifests/staging/`: 1 replica in `ltops-staging`, RollingUpdate maxSurge 0 / maxUnavailable 1 so a rollout never adds a pod; `manifests/check-render.py` checks it) | Same image packages, plus a small HTTP server that does what the Container did through `exec()`. Called over cluster HTTP, with no Cloudflare Container and no token. One render per pod at a time: each render runs in its own process group, and a 300 s timeout stops the whole group (SIGTERM, SIGKILL after 2 s) before the next render starts. Only the Workers pods can reach it (NetworkPolicy), and it has no egress (the Container had `enableInternet=false`). The request and output checks are injected from `thumbnail-renderer-contract.ts`, so they stay the same. |

`src/host.ts` runs the background loops in each replica: queue consumers
call the Worker's own `queue()`, workflow runners, and the cron ticker.
`stop()` is the SIGTERM path.

## File events

R2 event notifications into a Cloudflare Queue are replaced by two K3s
producers. Both write the same body `consumeFileEvents` already reads
(`{action, bucket, object: {key, size, eTag}, eventTime}`) into the
`ltds-file-events` `SqlQueue`, deduplicated by an idempotency key built from
bucket, key, etag and upload second.

- **`ObjectEventLog`:** every put, multipart completion and delete made
  through `S3Bucket` is announced right after the storage call succeeds. If
  the event write fails, the storage write still succeeds and the scanner
  catches the change.
- **`BucketScanner`:** under a lease (one scanner per bucket), it pages
  through the bucket and compares each object with `k3s_object_index`. It
  announces new or changed objects, and at the end of each full pass the
  objects that disappeared. This covers writes the adapter never sees:
  presigned browser uploads, NAS rclone writes and lifecycle deletes. A
  handover resumes at the saved cursor.
- **Cutover:** `init({ since: T_events })` makes the first pass a silent
  baseline, so existing objects are not replayed, except objects with
  LastModified at or after T_events. Those are announced, because presigned
  uploads keep landing in R2 between the Worker consumer's removal and
  `init()` (which can only run after the rqlite load).
  - T_events is when the file-events backlog reached 0 and the consumer was
    removed. Pass it a little early for clock skew; duplicates are dropped by
    idempotency key.
  - Deletes in that window are not visible to the scanner (the key is just
    absent). Cover them with the existing file-index reconciliation, or keep
    deletes frozen until `init()`.
- **Latency:** changes made outside the adapter now arrive within one scan
  pass rather than seconds. That is a cost of R2 listing calls (Class A),
  roughly bucket objects ÷ 1000 per pass. Gate below.

## Crons: one source of truth

`CRON_MANIFEST` is the list. It holds every slot installed live today, and a
test pins it to the repo:

- **Ops has 10.** The production deploy profiles
  (`scripts/production-deploy-profile*.json`) install
  `6-51/15 * * * *` (native Directory reconciliation).
- **`apps/operations/wrangler.jsonc` lists 9 on purpose.**
  `scripts/staging-config-scaffold.test.mjs` asserts it. The handler is gated
  by `PROJECT_ALPHA_DIRECTORY_RECONCILIATION_ENABLED`.
- **Decision:** K3s keeps all 10 installed slots, so the move switches
  nothing on or off. Whether 6-51/15 should exist is a separate owner
  question.

**Single writer:**

- Every replica ticks, but only the holder of the `cron:<worker>` lease
  fires.
- Each `(cron, minute)` slot is claimed by one insert, and that insert is
  fenced by the lease epoch. So a deposed leader cannot claim new slots.
- After a failover, a missed slot runs once, late, if it is within
  `catchUpMs` (10 min). Older slots are skipped and logged. Cloudflare never
  replays missed slots.
- Slots before `notBefore` never fire. At cutover, set it to the time the
  Cloudflare triggers were removed, so no slot runs on both platforms.
- A slot that was already claimed is not re-run if its pod dies mid-handler.
  The handlers' own leases and outboxes cover that, as they do on Cloudflare
  today.

## Delivery and side effects (no exactly-once claims)

- **Queues.**
  - At-least-once delivery.
  - A message is leased for `visibilityMs` when it is pulled, and its
    `attempts` count rises then. If the pod is killed, the message reappears
    after the lease and counts as an attempt.
  - Ack, retry and DLQ moves only apply while the lease is current and
    unexpired, so a stale consumer changes nothing, even before another pod
    re-pulls the message.
  - The consumer renews the lease every third of `visibilityMs` while the
    handler runs, so a long batch is not delivered twice.
  - An explicit `ack()` is written at once, not at the end of the batch, so
    a pod lost later in the batch does not redeliver it.
  - `ctx.waitUntil()` work finishes before the batch settles; until then
    the messages stay leased and come back if the pod dies.
  - A message whose every allowed delivery ended in a pod crash goes to the
    DLQ on its next claim, as Cloudflare would; it is not redelivered forever.
  - The retry limit and DLQ come from one `ConsumerConfig` (wrangler values).
  - Handlers must stay idempotent. Ops already dedupes on key, ETag and
    version.
- **Workflows.**
  - Each run replays from the start. Journaled steps return their stored
    result.
  - Every journal write, heartbeat and finish is fenced by the instance
    lease token and its expiry. A killed, paused or expired runner cannot
    overwrite a newer runner's work.
  - Each step attempt is journaled under that fence before the callback
    runs. A runner whose lease has expired starts no callback, and attempts
    lost with their pod count toward `retries.limit`, so a step never runs
    more than `limit + 1` times.
  - A sleep, a retry backoff or a lost lease never throws into `run()`. Bulk
    download, Dropbox import and cloud transfer wrap whole runs in try/catch
    that marks the job failed, so the pending step call simply never settles
    and the runner stops waiting on it.
  - Each replica advances up to `concurrency` (default 4) instances of each
    Workflow class at once.
  - A step that times out cannot be cancelled. The runner keeps the lease
    until the callback settles, so its retry never overlaps it. If it has not
    settled within `leaseMs`, the step fails (NonRetryableError) rather than
    run twice. A callback that succeeds late is kept as the step result; one
    that fails late is retried as usual.
  - A step whose function finished but was never journaled runs again. That
    is Cloudflare's contract too, so side-effect steps (R2, mail, Dropbox,
    PA) rely on their existing idempotency keys and reconciliation jobs.
- **Rate limits.** The counter is shared by every replica and every node.
  Same contract as stream B's `shims/ratelimit.js`: namespace
  `<worker>:<namespace_id>`, period 10 or 60 s, and a store failure denies
  with `{ success: false }` (Client 429), never throws. Install either this
  limiter or B's `/ratelimit` service, never both: two counters would each
  allow the full budget.
- **Crons.** A slot left `running` by a leader that lost its lease is
  reclaimed once by the next leader while it is within `catchUpMs`. A
  deposed leader's handler cannot be stopped: its outcome write is fenced,
  and `k3s.cron.lease_lost_in_flight` is logged, but its own app writes
  must be idempotent.
- **File-event scanner.** Every index, event and delete write carries the
  scan lease guard, checked as it lands, and the lease is renewed per page.
  A scanner that stalls and loses its lease writes nothing.
- **Outbox reconciliation.** The bindings add no second outbox. Provider
  calls stay behind the apps' own outboxes: onboarding records an attempt
  before sending and never retries an ambiguous send, and the incoming
  rclone and Client job boundaries keep their own keys. Reconciliation with
  R2 is the bucket scanner. Email has no provider-side lookup, so an
  ambiguous send stays `NotificationMailDeliveryUncertain`.
- **Email.** Cloudflare's REST send has no idempotency key. A timeout or 5xx
  can hide a send that was accepted. Any failure throws, which `mailer.ts`
  turns into `NotificationMailDeliveryUncertain`, and its existing outbox
  claims stay authoritative.

## Step idempotency obligations (Workflows are at-least-once)

The runner records each attempt before its callback runs, and keeps a step
that succeeds after its timeout instead of retrying it. Some cases still run
a step's effect more than once:
- a pod lost while the callback runs;
- a lease lost to a pause or partition while the callback keeps going;
- a callback that fails after its effect landed;
- code outside `step.do()`, which every replay re-runs.

Cloudflare Workflows make the same promise. Each step with an external
effect therefore has to be safe to repeat. These are the obligations and the
current callers that rely on them. Checking that each caller meets its
obligation is an open gate (staging); nothing here proves it.

| Step effect | Obligation | Current callers |
|---|---|---|
| D1 status writes | Write by job id or key to a target state (`UPDATE … WHERE id = ?`), never increment blindly | All seven classes (`finalize-job`, `mark-*`, `persist-*`, `record-exhausted-retries`) |
| R2 put to a fixed key | Same key and same bytes on repeat, so the overwrite is harmless | Bulk download `snapshot-selection` (manifest), R2 CRUD `r2-operation-*` (`processJob` and its own job lease) |
| R2 multipart | Re-uploading a part replaces it. A repeated `complete` must accept "already completed" (NoSuchUpload) as done. A repeated `create` must not orphan the first upload | Bulk download `create-one-pass-multipart-upload`, `write-one-pass-part-*`, `complete-one-pass-multipart-upload` |
| R2 delete or expiry | Deleting a missing key is a no-op | Incoming `expire-incomplete-upload`, `expire-quarantined-upload`; bulk download `expire-cached-download` |
| Child workflow create | A duplicate instance id ("already exists") counts as success | Bulk download `spawn-part-*` |
| Provider copy (Dropbox, cloud transfer) | Per-item destination key from the job and ordinal; the item row records completion before the next attempt starts | Dropbox import `import-<ordinal>-<attempt>`; cloud transfer `transfer-<ordinal>-<attempt>` |
| Outbox drain | Claims in the app's outbox decide; a repeated drain re-claims nothing that is done | Incoming rclone `drain-next-segment` (`drainIncomingRcloneOutbox`) |
| External API (Project Alpha) | The provider call must be keyed or checked before acting | Project Alpha `<action>-project-alpha-catalog` |
| Mail | Never retried ambiguously: the app outbox records the attempt first (onboarding) | Not in a workflow today; queue and cron callers use `mailer.ts` |

**Residual limits:**
- **Queue:** an early `ack()` can commit before the batch's `waitUntil`
  work finishes, as on Cloudflare. A pod lost before the ack commits
  redelivers the message. A rejected `waitUntil` is logged, not retried.
- **Cron:**
  - Only the newest missed slot per cron fires late.
  - A slot is reclaimed at most once. After that, or past catch-up, it is
    closed as `abandoned`.
  - A deposed handler cannot be stopped.
  - `k3s_cron_runs.attempts` has no upgrade path for older state. None
    exists anywhere: this was never deployed.
- **Scanner:**
  - Lease expiry is judged against the caller's clock, so lease TTLs must be
    far larger than clock skew.
  - An S3 write and its event are not atomic.
  - ETag plus upload second is not the provider's own version id (gate 1).

**Staging scope:** in ltops-staging only `THUMBNAIL_RENDERER` is composed
(stream B). The host, queue consumers, workflow runners, cron scheduler,
bucket scanner, `SharedRateLimiter`, and the R2, email and Stream adapters
all stay off until each is composed and accepted.

## Email

**What it relays through today:** `NOTIFICATION_EMAIL` is a `send_email`
binding using the structured form
(`send({to, from:{email,name}, subject, text, html})`). It sends through
**Cloudflare Email Service (Email Sending)** from
`delivery@ledgetopdroneservices.com`.

**Replacement:**

- The same provider, through
  `POST /accounts/{id}/email/sending/send`, with a token scoped to
  "Email Sending Write". This keeps the sender domain, SPF/DKIM and
  suppression lists.
- `allowed_sender_addresses` is enforced client-side.
- `mailer.ts` also has a dormant SMTP mode (`SMTP_NOTIFICATIONS_ENABLED`). It
  uses `cloudflare:sockets`, so it works under workerd. Choosing it instead
  is an owner decision, because it changes the provider.
- The token is a new credential and needs Beau's go.

## Stream, phase 2 (design only, not built)

Not small enough for this change, so it is a phase-2 gate next to R2.
Nothing in the repo does HLS today (`apps/proxy-generator` makes Resolve
proxies only).

- **Ingest:** Ops keeps accepting uploads as now. Instead of TUS to Stream, a
  Workflow step enqueues a transcode job (`SqlQueue`) for the source object.
- **Transcode:** a K3s Deployment (ffmpeg, the renderer image pattern: no
  egress except the NAS store) writes an HLS ladder (for example 1080p,
  720p, 480p; 6-second segments; `.m3u8` plus `.ts` or fMP4) to
  `media/<uid>/` in the NAS-backed object store. It reports status back
  through the job row, which replaces Stream's processing-status polling.
- **Playback:** Ops mints short-lived signed URLs (HMAC over uid, expiry and
  viewer scope, active and previous key ids like the share cookies), so
  `video(uid).generateToken()` keeps its shape. A small segment server
  checks the signature on every playlist and segment request and supports
  Range. Players switch from Stream's player to an HLS player (hls.js).
- **Migration:** existing Stream uids must be re-transcoded from originals or
  downloaded, then `file_index` stream ids remapped. A file copy is not a
  Stream migration.
- **Gates:** NAS write path and capacity, transcode CPU within the N-1
  memory budget, player change in Ops and Client, segment cache and
  bandwidth through the Tunnel.

## R2 custom metadata

S3 returns metadata names lowercased; the Workers read camelCase keys. Objects
written by the adapter record their exact key names in
`x-amz-meta-ltds-key-case`. Objects written earlier by the binding are restored
from `KNOWN_METADATA_KEYS` (the keys the Workers use today). Non-ASCII values
are RFC 2047 encoded. A new camelCase key read from a binding-written object
must be added to that list.

## Gates before any cutover (not done here)

1. **R2 `object.version`.**
   - Ops stores binding versions in D1 and compares them later (`r2-crud.ts`
     and others).
   - The S3 API returns `x-amz-version-id` only if the provider sends it.
     Otherwise the adapter synthesizes `s3:<etag>:<last-modified seconds>`,
     which will not equal stored values.
   - Confirm R2's behavior on staging. If needed, add a reconciliation (or
     dual-accept) plan with streams A and E.
2. **R2 metadata round trip:** how R2's S3 API returns metadata that the
   binding wrote (key case, non-ASCII values).
3. **File-event latency and listing cost:** measure scan-pass time and Class
   A calls on the staging bucket. Check whether any Ops flow needs an event
   sooner than one pass after a presigned upload.
4. **Stream A's D1-over-rqlite handle:** `RETURNING`, `meta.changes`,
   Linearizable reads, atomic `batch()`. **Passed locally 2026-12-04** against
   stream A @ 5b942e762 on a 3-node rqlite 10.8.1: 49/49, plus probes (follower
   reads never stale in 200 tries, a failing batch rolls back). Rerun with
   `K3S_STATE_RQLITE_URL=http://… K3S_STATE_RQLITE_ADAPTER=<path to d1-rqlite.ts> npm test`
   (the package script runs files one at a time; the suite
   drops and recreates the `k3s_*` tables, so use a scratch cluster). Staging
   rerun still due.
5. **Pod-kill and partition tests on staging** (acceptance: no double side
   effects). The unit tests cover the logic with a manual clock, not real
   failures.
6. **Credentials** (each needs Beau's explicit go; none is created or read
   here):
   - R2 S3 key pair: phase 1 only, retired when storage moves to the NAS.
   - Email Sending token ("Email Sending Write"): stays, email remains on the
     Cloudflare relay.
   - Stream API token: phase 1 only. Ops already has the `STREAM_API_TOKEN`
     secret (reuse it if its scope covers token minting). Client has none and
     needs one, because it also mints playback tokens.
   - No Queues token (no Cloudflare Queues) and no renderer token (cluster
     NetworkPolicy instead).
7. **Wiring each Worker's `env`** to these adapters is stream B's runtime
   work. The renderer namespace takes `validateContainerThumbnailRequest`
   and `validWebp` from `thumbnail-renderer-contract.ts` at that point.
8. **Renderer NetworkPolicy on K3s:** confirm kube-router lets kubelet probes
   reach the pods. The manifest follows stream B: namespace `ltops-staging`,
   callers `app.kubernetes.io/name: ltds-ops-workers`, plus an egress policy
   for Workers to the renderer on 8080. B's workerd config must give
   `THUMBNAIL_RENDERER` an internal service binding as its `fetch`; the
   global outbound is public-only.
9. **Phase 2:** R2 to the NAS S3 endpoint, and the local Stream backend above.

## Known shortcuts (each also marked in code)

- **Queue bodies are JSON only.** Ops sends plain objects.
- **Idempotency keys** are kept 30 days (`pruneQueueKeys`).
- **R2 `put` buffers stream bodies**, because S3 needs a length up front.
- **`delete([...])` sends one request per key.**
- **`list({include})` makes one HEAD per object.**
- **Cron syntax:** no names, `L`/`W`/`#`, or day-of-month/day-of-week OR
  rule. No installed schedule uses them.
- **Keys with `.` or `..` path segments are rejected,** because HTTP URL
  parsing would collapse them.
