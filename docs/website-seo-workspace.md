# Website / SEO workspace implementation checkpoint

Owner request: move website/SEO review and reporting into the existing Operations / Client product; provide an n8n-style page/link/redirect map and page-level recommendations. Work branch only; no PR, merge, deployment, recipient activation or monthly mail.

Inspected baseline: `8d1057e12088f6d1cc6fd31bf8e79d220cd8f35f` (fresh main, November 30, 2026).

## Existing work to reuse

- `packages/shared/src/website-monthly-report.ts`: strict provisional staff-draft/client-publication DTO. Its header explicitly says runtime routes are not wired. Do not call a valid DTO a working report publisher.
- Engineering Hub project `ledge-top-ops`, topic `projects-lead`, plan `client-seo-listings-and-monthly-website-reports`, version 1: existing listing/report strategy, entitlement, publication and mail boundaries. Extend this work, not a separate portal/registry/sender.
- P&D public crawl and verified November 29 audit can supply a **dated staff preview**, not a current live scan or an automatically approved client publication.

## Reuse decision

The map uses MIT-licensed React Flow (`@xyflow/react` 13.0.3) for selectable nodes and pan/zoom/fit. It lays out the section page beside its immediate children; larger projections use a compact wrapped layout. Snapshots over 24 pages open in the scoped page list. There is no layout engine, minimap, crawler or graph database in this slice.

Screaming Frog and Sitebulb already provide desktop crawl/directory diagrams, but neither is the Client portal's tenant-safe publishing workflow. Use their distinction between **path hierarchy** and **actual links**. The Next.js-specific `@neonwatty/nav-map` adds scanning/screenshot scope we do not need for this first slice.

References:
- https://reactflow.dev/index
- https://reactflow.dev/learn/advanced-use/accessibility
- https://reactflow.dev/learn/layouting/layouting
- https://www.screamingfrog.co.uk/seo-spider/tutorials/site-architecture-crawl-visualisations/
- https://support.sitebulb.com/en/articles/9887437-site-visualisations
- https://github.com/neonwatty/nav-map

## First useful visual

One selected website, with each map node representing an observed page or recorded reference. Show:
- The overview includes the recorded homepage, if present, and top-level observed pages. Descendants stay collapsed. Top-level redirect leaves are tucked away when other overview pages exist. **Open section** shows the section page and immediate children in inferred URL hierarchy; breadcrumbs navigate back. No synthetic homepage or folder appears when a path ancestor was not recorded.
- **Connections** is collapsed by default. Hyperlink, redirect and canonical overlays only show captured edges incident to the selected page; other-section endpoints are marked. The map omits self-canonical loops; the inspector retains the underlying evidence. External and legacy URLs are reachable by search and captured evidence rather than filling the initial map.
- HTTP redirects and canonical relationships with different edge types. A redirect edge is one recorded hop: the source needs a redirect status, a matching observation timestamp and an explicit safe `http.redirectTarget` that normalizes to the endpoint URL. A final destination does not stand in for intermediate hops. Redirect and canonical edge timestamps must match the exact observation string; equivalent timestamp spellings fail closed.
- External references only where captured; indexed/blocked candidates remain unverified.
- A selected-page inspector shows the original title and URL, recommendations and owner inputs first, with states as supplied. Expand **Technical evidence** or **Relationships** for observation dates and scope, unique captured link counts and all incident relationships regardless of overlay visibility. Counts do not describe links the snapshot did not record.
- Title, URL and short-label search spans the snapshot, including collapsed sections and external references. Results identify their containing section and offer direct navigation. Search temporarily pauses focused neighbors and their overlays.
- A keyboard-operable page list takes the user directly to the inspector, including when selecting a neighbor expands the list from two rows to 120. The inspector is focused and scrolled into view after the new selection renders; activating the already-selected row also returns to the inspector. Keyboard focus stays on the selected graph node when its neighborhood changes and moves to the current breadcrumb after a section action. Node dragging, connecting and deletion are disabled.

Keep public audit evidence distinct from internal research and client-approved publication. Do not invent live metrics, projects, tenant identities, completed work or backend endpoints to make a demo look integrated.

## Reporting foundation, disabled

`WebsiteMonthlyReportPreview` uses the unchanged shared client-published DTO parser. It renders a printable calendar-month report and a capture-only subject, plain text and escaped HTML source. Missing metrics are unavailable. Provider IDs, revisions and staff fields are not projected. The publication producer remains responsible for reviewing narrative and metric content; shape validation does not authorize delivery. No sender, SMTP/API call, recipient activation, cron, scheduler, automatic publish or backfill was added.

Narrative and string metrics are rendered as escaped publication text without auto-linking. This is not semantic secret filtering, editorial review, confirmation of current publication or proof of recipient rights.

Report and email previews work without a link and refuse all supplied `portalUrl` values, including configured-origin URLs. A separate reviewed route policy must bind any future report link to the current publication and its authorized audience. No report URL is constructed or verified here.

Future runtime acceptance must prove current tenant membership, website scope and website/SEO entitlement on read, publication/withdrawal revision and opt-in before send. Website-only, SEO-only and combined clients must work; access is not email consent. A missing backend must be labeled unavailable, not filled with fixture data in production.

## Safe migration sequence

1. Inspect source, Engineering Hub work and legacy writers/schedules. Do not import/start the old dashboard application to inspect it.
2. Implement/test the bounded reusable map and staff preview on this branch using recorded input; capture screenshot and actual behavior.
3. Implement preview/publication/tenant-safe reads using the existing Ops authority, not a second editable site registry.
4. Verify report rendering, synthetic authorization denials and capture-only email behavior. Monthly mail stays off.
5. Reconcile legacy collectors and publishers before proposing a later cutover. Retirement, real sends and production release are separate owner decisions.

## Current status and evidence

In this branch, Operations Client Hub offers **Local website preview** only with current `team.view` and `operations.manage`, a loaded root matching the selected source, namespace, kind and ID, and a current context version. It starts empty. The files are never uploaded, stored or used to authorize a client's access. A route, principal, permission or context change clears the preview. Refresh calls the existing Client Hub read and discards local files and in-flight results. No service-assignment or hostname inference is used. The Ops panel and Client's offline fixture consume the same graph and report from the narrow `@ltds/ui/website-workspace` subpaths. Each consumer owns its pinned React Flow install; unrelated UI imports do not require it.

Supported local inputs, at most 1 MiB each:

- **Dated snapshot JSON:** `{ site: { name, origin }, sourceRevision, checkedAt, pages, edges }`. A page has `id`, `title`, `url` and optional `kind`, dated `http`, `index`, `canonical` and `recommendations`. Edges use `source`, `target`, `kind` and `checkedAt`; observed kinds are `hyperlink`, `redirect` and `canonical`. Limits are 120 pages, 1,200 supplied relationships and 12 recommendations per page. Use UTC timestamps. The map shows captured evidence, not live scan health. Supply only reviewed, recorded public observations: URL checks reject unsafe lexical forms but do not establish that opaque paths are public or that the website belongs to the selected client.
- **Optional monthly report JSON:** the unchanged `WebsiteMonthlyReportClientPublishedV1` publication DTO with a full calendar month in its declared timezone, publication and source revisions, and dated metrics. Staff drafts, withdrawn publications and invalid periods are refused. Shape acceptance is not approval to send, link to or make a report available to a client.

Verification commands, with `NODE_OPTIONS=--max-old-space-size=4096` scoped to each command:

- Client: `npm --prefix apps/client run test:website:unit`, `npm --prefix apps/client run test:website:browser`, `npm --prefix apps/client run check`, `npm --prefix apps/client run build`. The build also production-bundles the shared preview without emitting it into the Client app's deployment assets. The unit script includes the unchanged monthly contract; browser checks retain the original 120-node Fit geometry and search-focus announcement.
- Operations: `npm --prefix apps/operations run test:website:unit`, `npm --prefix apps/operations run test:website:browser`, `npm --prefix apps/operations run check`, `npm --prefix apps/operations run build`. The unit script also runs `client-hub-workspace.test.ts`, `client-hub-business-project-detail.test.ts` and `client-hub-source-error-route.test.ts` with their existing assertions. The business-project detail suite persists each synthetic D1 fixture in its own directory under Node's `os.tmpdir()` and removes it after closing the runtime.
- Both browser suites use offline in-memory bundles, support `PLAYWRIGHT_CHROMIUM_EXECUTABLE` and write desktop/mobile screenshots outside the repo when `CI_SHOTS` points there. The Operations suite mounts the real Client Hub with mocked initial and refresh reads, audits transport/write attempts and exercises deferred `File.text()` through actual file inputs. Refresh covers abort together with workspace revision replacement, not an isolated signal or context-version change. The actor-remount test mirrors the existing actor-keyed provider and the unit suite checks its source; this is not a production sign-in or deployment acceptance.

Main owns scope and source custody. Independent review and rerun precede source publication. The Client tenant app does not mount the preview. Tenant runtime requires a reviewed site/source binding and current membership and entitlement; authorized publication/withdrawal and any link policy are separate gates. Collector and legacy sender parity, opt-in, scheduling and any delivery or retirement still require separate review and approval.

Full audit, original and owner checklist are on SMB:
`Ai_Storage/Hermes/Research/PD-Organic-Deep-Dive-20261129/`.
Supporting integration evidence:
`Ai_Storage/Hermes/Research/Ops-Website-Workspace-20261130/`.
