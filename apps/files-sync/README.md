# files-sync

The server for the LedgeTop Files Windows client. It runs in k3s with the Jobs dataset mounted at `/data` and
gives staff the folders Beau grants them. Standard library only.

- **Auth:** Cloudflare Access in front. Each request's `Cf-Access-Jwt-Assertion` is verified (RS256, configured
  issuer, audience and JWKS URL), then the email or subject must be active in Ops `staff_users` (rqlite, linearizable).
- **Grants:** `/data/.ledgetop/grants.json`. A grant on a folder gives read, write and delete below it. Owners
  (`ownerStaffIds`) have everything; the default for everyone else is nothing. Parent folders of a grant show
  only the names on the way to it. Beau edits them at `/admin` (owners only): each save sends the people the page
  showed, and a change made elsewhere in the meantime returns 409 and reloads the page.
- **API:** `GET /v1/me`, `GET /v1/list?path=`, `GET|HEAD /v1/file?path=` (Range), `PUT /v1/file?path=` with
  `If-Match: <etag>` or `If-None-Match: *`, `DELETE /v1/file?path=` (files need `If-Match`), `POST /v1/mkdir?path=`,
  `POST /v1/move?path=&to=` (never overwrites). A stale etag returns 412, and a file etag never matches a folder;
  a folder delete sends no `If-Match`. The server keeps no conflict copies: on a 412 the Windows client keeps the
  local file under a conflict name. Paths use `/`.
- **Requests:** every PUT, DELETE and POST outside `/v1/admin/` needs `X-Files-Client: 1` (cross-site forms can't
  send it). A body is read only by the two PUT routes; any other request with a body gets its reply and then the
  connection is closed, and `Transfer-Encoding` is refused. Staff can't delete or move a folder that holds a grant.
- **Keys:** the Access JWKS is fetched from `jwksUrl` or read from `jwksFile`. A failed fetch keeps the last good
  keys and is retried after 30 s; with no usable key, requests get 503. Staging has no egress to
  `cloudflareaccess.com`, so it mounts the file; production needs the same, or an egress rule to the issuer.
- **Connections:** the API takes at most 64 connections at once, idle keep-alive ones included. Set cloudflared's
  `originRequest.keepAliveConnections` for this service below 64 (for example 32). kubelet probes use their own
  port, 8081, so a full API can't fail them and restart the pod mid-upload.
- **Production mount:** `fsGroupChangePolicy: OnRootMismatch` still re-owns the whole dataset once if the root's
  group doesn't match. Before the NAS mount, drop `fsGroup` and set the dataset's ownership on the NAS instead.
- **Known limits:** a grant names a path, so a granted folder that is moved or deleted gives its grant to any new
  folder later made at the same path; no per-user quota; names are not Unicode-normalized (NFC and NFD forms are different files);
  one replica (store and grant locks are in-process); stale upload temp files from a killed process are not swept.
- **Hidden:** `.ledgetop`, `Thumbs.db`, `.DS_Store`, `.stfolder`, `.stignore` and upload temp files. Granted staff
  see everything else, Dump, Raw, Map, Proxy and Archive included; the R2 exclude list is for the client view only.

Config: see `files_sync/__main__.py`. Staging manifest: `deploy/staging.yaml`; the live staging setup (real Access app,
Jobs read-only, read-only rqlite user): `deploy/STAGING-LIVE.md`.

Tests (Linux; the store uses fd-relative calls), then the grant page script under Node's built-in runner:

```
apps/files-sync/build.sh && docker build -f Dockerfile.test --build-arg IMAGE=files-sync:<tag> -t files-sync-test . && docker run --rm files-sync-test
node --test apps/files-sync/tests/admin_page.test.cjs
```
