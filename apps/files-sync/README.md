# files-sync

The server for the LedgeTop Files Windows client. It runs in k3s with the Jobs dataset mounted at `/data` and
gives staff the folders Beau grants them. Standard library only.

- **Auth:** Cloudflare Access in front. Each request's `Cf-Access-Jwt-Assertion` is verified (RS256, configured
  issuer, audience and JWKS URL), then the email or subject must be active in Ops `staff_users` (rqlite, linearizable).
- **Grants:** `/data/.ledgetop/grants.json`. A grant on a folder gives read, write and delete below it. Owners
  (`ownerStaffIds`) have everything; the default for everyone else is nothing. Parent folders of a grant show
  only the names on the way to it.
- **API:** `GET /v1/me`, `GET /v1/list?path=`, `GET|HEAD /v1/file?path=` (Range), `PUT /v1/file?path=` with
  `If-Match: <etag>` or `If-None-Match: *`, `DELETE /v1/file?path=` (files need `If-Match`), `POST /v1/mkdir?path=`,
  `POST /v1/move?path=&to=` (never overwrites). A stale etag returns 412. Paths use `/`.
- **Hidden:** `.ledgetop`, `Thumbs.db`, `.DS_Store`, `.stfolder`, `.stignore` and upload temp files. Granted staff
  see everything else, Dump, Raw, Map, Proxy and Archive included; the R2 exclude list is for the client view only.

Config: see `files_sync/__main__.py`. Staging manifest: `deploy/staging.yaml`.

Tests (Linux; the store uses fd-relative calls):

```
apps/files-sync/build.sh && docker build -f Dockerfile.test --build-arg IMAGE=files-sync:<tag> -t files-sync-test . && docker run --rm files-sync-test
```
