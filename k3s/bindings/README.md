# K3s platform bindings (stream C)

Replacements for the Cloudflare-only bindings that `ledgetop-ops`,
`ledgetop-clients` and `ledgetop-ops-sync` use. Each adapter keeps the shape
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
node --test test/*.test.ts test/*.test.mjs     # Node >= 24 (type stripping)
```

## Binding map

| Today (wrangler) | K3s adapter | Notes |
|---|---|---|
| Queue `THUMBNAIL_QUEUE` → `ltds-thumbnail-jobs`, its consumer, and the `-dlq` consumer | `SqlQueue` + `deliverBatch` (`src/queue.ts`) | `send()` resolves after the row commits. Settings come from wrangler: batch size, max_retries, DLQ, max_concurrency. Uses Cloudflare's ack/retry rules. |
| Queue `ltds-file-events` (fed by R2 event notifications) | `CloudflarePullSource` (`src/cf-queue-pull.ts`) + `deliverBatch` | Phase 1 keeps R2, so its events stay on the Cloudflare Queue and K3s pulls over HTTP. Cloudflare keeps retries and the DLQ. Switching the queue to a pull consumer is a cutover step (stream E). |
| 6 Workflows: Ops `R2_CRUD`, `INCOMING_LIFECYCLE`, `INCOMING_RCLONE_PROMOTION`, `DROPBOX_IMPORT`; Client `BULK_DOWNLOAD`, `CLOUD_TRANSFER` | `WorkflowBinding` + `WorkflowRunner` (`src/workflow.ts`) | `create({id, params})` rejects a duplicate id, `get(id)`, `status()`, `terminate()`. `step.do` (retries, backoff, timeout, `NonRetryableError`), `step.sleep` and `step.sleepUntil`. `pause`/`resume`/`restart`/`waitForEvent` throw, because no caller uses them. |
| Cron triggers (Ops 10, Client 2, Sync 1) | `CRON_MANIFEST` + `CronScheduler` (`src/cron.ts`) | Leader lease plus one claim row per slot. See "Crons" below. |
| 8 Client `ratelimits` | `SharedRateLimiter` (`src/rate-limit.ts`) | Same names and limits, read from `apps/client/wrangler.jsonc`. One shared counter per key and window. |
| `send_email` `NOTIFICATION_EMAIL` | `EmailServiceRestSender` (`src/send-email.ts`) | See "Email" below. |
| R2 `DATA_BUCKET`, `INCOMING_BUCKET` | `S3Bucket` (`src/r2-s3.ts`) | S3 API with SigV4. Phase 1 points at R2's S3 endpoint; phase 2 points at the NAS. **One cutover gate:** `object.version`. |
| `STREAM` | `streamBinding` (`src/stream.ts`) | Only `video(uid).generateToken()` was a binding call. Ops already uses the REST and TUS API for everything else. |
| DO + Container `THUMBNAIL_RENDERER` | `thumbnailRendererNamespace` (`src/thumbnail-renderer.ts`) + `thumbnail-renderer/` image + `manifests/thumbnail-renderer.yaml` | Same image packages, plus a small HTTP server that does what the Container did through `exec()`. One render per pod at a time. Only Ops pods can reach it (NetworkPolicy), and it has no egress (the Container had `enableInternet=false`). The request and output checks are injected from `thumbnail-renderer-contract.ts`, so they stay the same. |

`src/host.ts` runs the background loops in each replica: queue consumers
call the Worker's own `queue()`, workflow runners, and the cron ticker.
`stop()` is the SIGTERM path.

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
  - Ack, retry and DLQ moves only apply while the lease is current, so a
    stale consumer changes nothing.
  - A message whose every allowed delivery ended in a pod crash goes to the
    DLQ on its next claim, as Cloudflare would; it is not redelivered forever.
  - The retry limit and DLQ come from one `ConsumerConfig` (wrangler values).
  - Handlers must stay idempotent. Ops already dedupes on key, ETag and
    version.
- **Workflows.**
  - Each run replays from the start. Journaled steps return their stored
    result.
  - Every journal write is fenced by the instance lease token. A killed or
    paused runner cannot overwrite a newer runner's work.
  - A sleep, a retry backoff or a lost lease never throws into `run()`. Bulk
    download, Dropbox import and cloud transfer wrap whole runs in try/catch
    that marks the job failed, so the pending step call simply never settles
    and the runner stops waiting on it.
  - Each replica advances up to `concurrency` (default 4) instances of each
    Workflow class at once.
  - A step that times out is not cancelled; its retry can overlap it, as on
    Cloudflare.
  - A step whose function finished but was never journaled runs again. That
    is Cloudflare's contract too, so side-effect steps (R2, mail, Dropbox,
    PA) rely on their existing idempotency keys and reconciliation jobs.
- **Rate limits.** The counter is shared by every replica and every node. A
  store error propagates, and the routes then fail the request (fail closed).
- **Email.** Cloudflare's REST send has no idempotency key. A timeout or 5xx
  can hide a send that was accepted. Any failure throws, which `mailer.ts`
  turns into `NotificationMailDeliveryUncertain`, and its existing outbox
  claims stay authoritative.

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
3. **Pull-consumer API shapes** for `ltds-file-events` (body encoding,
   `lease_id`), checked against a staging queue.
4. **Stream A's D1-over-rqlite handle:** `RETURNING`, `meta.changes`,
   Linearizable reads, atomic `batch()`. Run this suite against it.
5. **Pod-kill and partition tests on staging** (acceptance: no double side
   effects). The unit tests cover the logic with a manual clock, not real
   failures.
6. **Credentials:** an R2 S3 key pair, the Email Sending token, a Stream token
   for Ops, the Queues pull token, and the renderer shared token. Each needs
   Beau's explicit go. None is created or read here.
7. **Wiring each Worker's `env`** to these adapters is stream B's runtime
   work. The renderer namespace takes `validateContainerThumbnailRequest`
   and `validWebp` from `thumbnail-renderer-contract.ts` at that point.

## Known shortcuts (each also marked in code)

- **Queue bodies are JSON only.** Ops sends plain objects.
- **R2 `put` buffers stream bodies**, because S3 needs a length up front.
- **`delete([...])` sends one request per key.**
- **`list({include})` makes one HEAD per object.**
- **Cron syntax:** no names, `L`/`W`/`#`, or day-of-month/day-of-week OR
  rule. No installed schedule uses them.
- **Keys with `.` or `..` path segments are rejected,** because HTTP URL
  parsing would collapse them.
