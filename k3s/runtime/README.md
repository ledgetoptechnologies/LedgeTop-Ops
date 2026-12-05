# Ops Workers on workerd (K3s stream B)

Runs `ledgetop-ops`, `ledgetop-clients` and `ledgetop-ops-sync` under
[workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source Workers runtime, as
container images for the K3s cluster. **Staging only.** No production image promotion without
Beau. Manifests are in [`../deploy`](../deploy).

## Design

- **One workerd process runs all three Workers.** Each pod holds one copy of every Worker, so
  the 14 Worker-to-Worker service bindings stay in-process JS RPC, as on Cloudflare. A K8s
  Service cannot carry `WorkerEntrypoint` RPC, so splitting the Workers into separate pods
  would mean rewriting those calls as HTTP APIs. Each pod is stateless, so scale is by replicas
  (3, one per node).
- **The config is generated, not hand-written.** [`gen-config.mjs`](gen-config.mjs) reads each
  Worker's *built* Wrangler output (the same `dist/*/wrangler.json` that production uploads) and
  writes `workerd.capnp`. A binding kind it does not know fails the build rather than being
  dropped.
- **Images build from one pinned commit.** [`build.sh`](build.sh) runs `git archive <commit>`,
  then `npm ci` from the lockfiles and each app's own `npm run build`. Base images are pinned by
  digest, and layer timestamps are set to the commit time. Tag: first 12 hex of the commit.
- **Sockets:** 8080 ops, 8081 clients, 8082 ops-sync. Every socket goes through a small front
  Worker ([`shims/assets-router.js`](shims/assets-router.js)). It sets the scheme to `https`,
  because TLS ends at Cloudflare and the Workers' host and origin checks expect `https://`.
  For Ops and Clients it also reproduces Cloudflare's static-asset routing (`run_worker_first`,
  SPA fallback).
- **Vars and secrets come from the environment.** Each binding is `fromEnvironment`, prefixed
  `OPS__`, `CLIENTS__` or `SYNC__` because two Workers share one process (both have an
  `EXPECTED_HOST`). K8s adds the prefix with `envFrom.prefix`.
  - workerd gives an unset variable the value `null`, where Cloudflare leaves it absent. The
    generated entry module ([`shims/null-env.js`](shims/null-env.js)) removes null bindings
    before the app, its RPC entrypoints, Durable Objects or Workflows see `env`.
- **Egress:** public internet only (`allow = ["public"]`), as on Cloudflare. Workers cannot
  reach cluster or LAN addresses.

## Binding map

| Worker | Binding | On workerd |
|---|---|---|
| all | `OPS_DB`, `DELIVERY_DB` (D1) | [`shims/d1.js`](shims/d1.js), backend chosen at start-up by `LTDS_D1_BACKEND`: `standin` (default; workerd's own D1 client to the stand-in, below) or `rqlite` (stream A's adapter, below). |
| ops → clients | 4 service bindings: `SHARED_PROFILE_PORTAL_AUTHORITY`, `OPERATIONS_PORTAL_NATIVE_DELIVERY_AUTHORITY`, `OPERATIONS_PORTAL_WORKSPACE_PUBLICATION`, `OPERATIONS_PORTAL_NATIVE_RECIPIENT_AUTHORITY` | in-process RPC to the named entrypoint |
| clients → ops | 7 service bindings: `SHARED_PROFILE_PORTAL`, `CLIENT_PORTAL_SERVICE_METADATA_READER`, `CLIENT_DELEGATED_SHARE_SIGNER`, `VIEWER_SESSION_ISSUER`, `CLIENT_PORTAL_NATIVE_FINANCIAL_READER`, `OPERATIONS_PORTAL_NATIVE_DELIVERY_AUTHORIZATION_READER`, `OPERATIONS_PORTAL_NATIVE_RECIPIENT_ENROLLMENT` | in-process RPC |
| sync → both | `CLIENT_PORTAL_PROJECTION_INGRESS` (clients), `OPERATIONS_DELIVERY_INTENT_INGRESS` (ops) | in-process RPC |
| ops, clients | `ASSETS` | [`shims/assets.js`](shims/assets.js) over a read-only disk service |
| clients | 8 rate limiters (`ACCESS_CODE_…`, `PUBLIC_SESSION_…`, `PUBLIC_MANIFEST_…`, `PUBLIC_MEDIA_…`, `PUBLIC_BULK_…`, `PUBLIC_THUMBNAIL_…`, `PUBLIC_DOWNLOAD_…`, `PUBLIC_STREAM_…`) | [`shims/ratelimit.js`](shims/ratelimit.js): the same `limit({key})` API, counted in the shared `ltds-ratelimit` service (namespace `<worker>:<namespace_id>`, 10 or 60 s). A store error returns `{success:false}` (Client 429), never allows. This is the one installed limiter; stream C's `SharedRateLimiter` is not installed. |
| ops | `THUMBNAIL_RENDERER` (DO + Container) | **Stream C's adapter** (PR #900, compiled in by `build.sh --bindings=<commit>`), through [`shims/thumbnail-renderer.js`](shims/thumbnail-renderer.js), with the Ops app's own `thumbnail-renderer-contract.ts` checks. It posts to the external service `ltds-thumbnail-renderer` (`thumbnail-renderer:80`). |
| ops | `DATA_BUCKET`, `INCOMING_BUCKET` (R2), `THUMBNAIL_QUEUE`, 4 Workflows, `NOTIFICATION_EMAIL`, `STREAM` | **stub** ([`shims/platform-stub.js`](shims/platform-stub.js)), stream C |
| clients | `DATA_BUCKET` (R2), 2 Workflows, `STREAM` | **stub**, stream C |

The task brief said 11 service bindings. The wrangler configs have 13 (4 + 7 + 2). The production deploy
profile (`scripts/production-deploy-profile-v5.json`) adds a 14th, Clients to Ops
`CLIENT_ONBOARDING_RECIPIENT_BRIDGE`. `gen-config.mjs` installs the union, fails if the two disagree, and
checks that every entrypoint is exported by its target Worker.

**Configs in the image:** `workerd.capnp` (default command; public egress only), `workerd-staging.capnp`
(isolated staging: synthetic Access JWKS from `SMOKE_ISSUER_HOST`/`SMOKE_JWKS`, every other outbound request
blocked) and `workerd-smoke.capnp` (the staging config plus the RPC probe on :8089, local tests only).
`bindings.json` in the image lists every binding, var count and secret name for each Worker.

**Stubs.** A stubbed binding exists, so feature checks still see it. Any call on it throws
`<kind> binding <NAME> is not available on the K3s runtime yet (stream C)`. Stream C replaces
a stub by pointing the binding's `wrapped` module at a real implementation. The Worker code
does not change.

**Not wired here (stream C):**
- workerd does not schedule. The 9 Ops crons, 2 Clients crons and 1 Sync cron do not run.
- The 3 Ops queue consumers (`ltds-file-events`, `ltds-thumbnail-jobs`, its DLQ) do not run.
- The `scheduled` and `queue` handlers are exported and can be driven through a service binding
  once a durable scheduler or lease exists (see the HA assessment, section 3).

## D1 and rate limits: the stand-in

[`standin/server.mjs`](standin/server.mjs) is a single Node process on built-in `node:sqlite`.
- **D1:** it speaks workerd's D1 fetcher protocol. `POST /query` or `/execute` takes one
  `{sql, params}` or an array; an array runs as one transaction.
  - The `resultsFormat` query parameter is honoured, and responses include `meta.changes` and
    `last_row_id`.
  - The header `x-ltds-d1-database: ops|delivery` selects the database.
  - It applies both migration chains in filename order on start (all 238 + 164 apply cleanly).
- **Rate limits:** `POST /ratelimit {namespace,key,limit,period}` returns `{success}`. Counts
  are fixed per window and shared by every replica.

**Not HA** (one pod, one RWO volume). Stream C replaces its rate limits by implementing the same
protocol, or by starting workerd with `-eltds-ratelimit=<host:port>`.

## D1 on rqlite (stream A)

`LTDS_D1_BACKEND=rqlite` switches both databases to stream A's adapter, vendored unchanged as
[`vendor/d1-rqlite.ts`](vendor/d1-rqlite.ts) (branch `claude/k3s-rqlite-proof-e3ac27` @ `5b942e762`).
- `gen-config.mjs` strips its types into `shims/d1-rqlite.js`; no Worker code changes.
- It reaches the external services `rqlite-ops:4001` and `rqlite-delivery:4001` (override with
  `-erqlite-ops=<host:port>`). Optional `LTDS_RQLITE_OPS_AUTH` / `LTDS_RQLITE_DELIVERY_AUTH` hold an
  `Authorization` value.
- Reads are linearizable; writes are committed by a Raft quorum.
- **Proof only.** Stream A's determinism gap (time and random DEFAULTs, triggers, views evaluate per node) is
  open, so this is not for production.
- **Failover finding.** After a member is killed, a Worker request already using a connection to it stalls
  until the adapter's 30 s timeout and fails as `D1_ERROR: Network connection lost`. rqlite itself takes writes
  again within about 5 s. Use a ClusterIP Service (one stable address) in front of each cluster, not a headless one.

## Process memory: no durable state

Durable state lives outside the workerd process:
- sessions are signed tokens or cookies;
- staff and portal ACL, bindings and grants are read from D1 on every request;
- rate limits use the shared service.

The smoke test checks these across two replicas. Module-level state found in the Worker source:

| Where | What | Verdict |
|---|---|---|
| `operations/src/worker/access-jwks.ts` `resolvers`, `project-alpha-delivery-intents.ts` `registeredAccessJwksResolvers` | Access JWKS key-set cache per issuer (public keys) | Fine: cache of public data, refetched by jose |
| `operations/src/worker/logs-directory-routes.ts` `windows` | **Per-isolate request budget** for the Logs directory machine identity | In-memory rate limit. Stated as defence in depth (Access admits only one identity). With 3 replicas the effective budget is up to 3×. **Owner decision:** accept, or move to the shared limiter. |
| `client/src/worker/client-portal/native-feedback-authority.ts`, `native-request-authority.ts` | Schema-readiness cache (`checkedAt`, `ready`) per env | Fine: a migration probe with a TTL, not authority |
| `client/src/worker/client-portal/repository.ts` `handleKeyCache` | Imported `CryptoKey`s derived from secrets | Fine: derived from config |
| `WeakMap`s keyed by request/response objects (PA v2 validators, financial witnesses) | Per-request evidence | Fine: dies with the request |
| constant `Set`s / `Map`s | allow-lists | Fine: immutable config |

## Build, test, run

```bash
k3s/runtime/build.sh <commit>            # images ltds-ops-workers:<tag> and ltds-ops-standin:<tag>
k3s/runtime/build.sh --dev               # HEAD's app source + this folder from the working tree
node --test k3s/runtime/shims.test.mjs k3s/runtime/standin/server.test.mjs
node k3s/runtime/smoke/smoke.mjs <tag>   # Docker: 2 smoke replicas + 1 production-config container + stand-in
node k3s/runtime/smoke/smoke.mjs <tag> --d1 rqlite   # the same, with D1 on two local 3-node rqlite clusters
```

**What the smoke test covers.** It uses the image's `workerd-smoke.capnp`. That config differs
from production only in egress: it serves Access JWKS for a synthetic issuer and blocks and
reports every other outbound request. It also adds an RPC probe on :8089. The checks:
- **Staff login:** refused with no token, the wrong audience, a foreign key or an unknown
  person. Accepted on both replicas. The first sign-in binds the subject in D1, and the other
  replica then refuses a different subject.
- **Portal:** the shell is served, the API refuses without a token, and an ungranted client
  is refused.
- **Shared rate limit:** 22 requests alternating between the replicas give 20 × 404, then 429.
- **Sync:** its Access-verified `/health` reads D1 on both replicas.
- **RPC:** all 14 entrypoints are called through the same designators the Workers use, and each
  answers with its own structured rejection.
- **Production config:** a third container runs the image's default command
  (`workerd.capnp`, as K8s does) and its Ops and Clients `/health` must answer 200.
- **Renderer:** the probe calls `THUMBNAIL_RENDERER` exactly as Ops does; a fake renderer answers exit code 20,
  and the adapter must map it to `invalid_input`.
- **Staging config:** a container runs `workerd-staging.capnp`; a staff member signs in through the synthetic
  issuer, and the RPC probe port is closed.
- **Egress:** the run fails if any outbound request was attempted.
- **rqlite (`--d1 rqlite`):** the migrated SQLite files are loaded into each cluster. Every check runs against
  rqlite, and then the leader of each cluster is killed (SIGKILL). A new staff member is written, signs in on
  both replicas (a Worker write), and Sync reads D1. Recovery time is reported.

## Known limits

- **Stubbed platform bindings.** R2, Queues, Workflows, email, Stream, the thumbnail DO and
  Container are stubs (stream C). Any feature that uses them fails with the stub error.
- **No crons or queue consumers** run (stream C).
- **The D1 stand-in is not HA**, and its semantics are SQLite's rather than proven equal to D1. The rqlite
  backend is HA but is still a proof (above).
  The tests cover batch atomicity and the result shape. Stream A owns the D1-parity proof.
- **`request.cf` is empty.** The Workers read the client IP from `CF-Connecting-IP`, which the
  tunnel forwards. The NetworkPolicy admits only pods labelled
  `app.kubernetes.io/name: cloudflared`, so nothing else in the cluster can forge it.
- **Stand-in parity fixes:** whole numbers bind as INTEGER, errors end `: SQLITE_<CODE>` like
  D1, and a second statement in one prepare is rejected.
- **Not done (review nits):** no ETag/304 or `html_handling` redirects in the assets shim;
  images are referenced by tag, not digest; amd64 only.
- **No load test yet.** The 256 MiB request is sized from about 120 MiB idle per replica.
- **The 6-51/15 native-directory cron drift** noted in the migration plan is untouched.
- **Concurrent first sign-in** (inherited app behaviour, `apps/operations/src/worker/auth.ts`): two first
  sign-ins racing to bind different Access subjects to one staff row are not covered; the smoke test only checks
  them one after the other. A gap for concurrent acceptance, not new here.
- **rqlite clock pin** (`LTDS_RQLITE_PIN_CLOCK=true`) is on in `components/d1-rqlite`. It needs stream A's
  `rq_pin` extension on every member; the local smoke runs stock rqlite with the pin off.
  The vendored adapter (A @5bcac2417) pins reads too, so it needs **rq_pin v4** (`rqpin4-c261a611ea54`);
  an older member refuses every read. That gives **same-caller parity only**: two worker pods are two clocks
  (cross-caller bound pending Beau). rqlite **query logging and CDC must stay off** (they replace rq_pin's hooks).
- **Stream C is partly composed.** The thumbnail renderer is wired. R2, queues, workflows, email and Stream
  are still stubs: wiring them needs a ticker for C's background loops (workerd runs code only inside
  requests), a home for its `k3s_*` state tables, and provider endpoints the DNS-only sandbox cannot reach.
