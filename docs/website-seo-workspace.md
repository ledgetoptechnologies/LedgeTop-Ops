# Website / SEO workspace implementation checkpoint

Owner request: move website/SEO review and reporting into the existing Operations / Client product; provide an n8n-style page/link/redirect map and page-level recommendations. Work branch only; no PR, merge, deployment, recipient activation or monthly mail.

Inspected baseline: `8d1057e12088f6d1cc6fd31bf8e79d220cd8f35f` (fresh main, November 30, 2026).

## Existing work to reuse

- `packages/shared/src/website-monthly-report.ts`: strict provisional staff-draft/client-publication DTO. Its header explicitly says runtime routes are not wired. Do not call a valid DTO a working report publisher.
- Engineering Hub project `ledge-top-ops`, topic `projects-lead`, plan `client-seo-listings-and-monthly-website-reports`, version 1: existing listing/report strategy, entitlement, publication and mail boundaries. Extend this work, not a separate portal/registry/sender.
- P&D public crawl and verified November 29 audit can supply a **dated staff preview**, not a current live scan or an automatically approved client publication.

## Reuse decision

The map uses MIT-licensed React Flow (`@xyflow/react` 13.0.3) for selectable nodes and pan/zoom/fit. It uses deterministic path-depth placement and open-source controls. Snapshots over 24 pages open in the searchable list; their graph uses a compact wrapped overview with separate depth groups. Use search, neighbor focus or zoom to inspect details. There is no layout engine, minimap, crawler or graph database in this slice.

Screaming Frog and Sitebulb already provide desktop crawl/directory diagrams, but neither is the Client portal's tenant-safe publishing workflow. Use their distinction between **path hierarchy** and **actual links**. The Next.js-specific `@neonwatty/nav-map` adds scanning/screenshot scope we do not need for this first slice.

References:
- https://reactflow.dev/index
- https://reactflow.dev/learn/advanced-use/accessibility
- https://reactflow.dev/learn/layouting/layouting
- https://www.screamingfrog.co.uk/seo-spider/tutorials/site-architecture-crawl-visualisations/
- https://support.sitebulb.com/en/articles/9887437-site-visualisations
- https://github.com/neonwatty/nav-map

## First useful visual

One selected website, with a node per observed page/alias/external source. Show:
- Page/subpage hierarchy, clearly labeled as inferred URL structure.
- Observed internal hyperlinks separately from hierarchy.
- HTTP redirects and canonical relationships with different edge types. A redirect edge is one recorded hop: the source needs a redirect status, a matching observation timestamp and an explicit safe `http.redirectTarget` that normalizes to the endpoint URL. A final destination does not stand in for intermediate hops.
- External references only where captured; indexed/blocked candidates remain unverified.
- A selected-page inspector: URL, response/index/canonical observation, evidence date, incoming/outgoing links, prioritized recommendations, owner information required and proposed/approved/completed state.
- Filters and focused neighbors rather than an unreadable web of repeated global navigation links. If search excludes the selected page, focus temporarily pauses and the retained inspector selection is explained by the visible status.
- A keyboard-operable page list. Graph actions inspect only; node dragging, connections and deletion are disabled.

Keep public audit evidence distinct from internal research and client-approved publication. Do not invent live metrics, projects, tenant identities, completed work or backend endpoints to make a demo look integrated.

## Reporting foundation, disabled

`WebsiteMonthlyReportPreview` uses the unchanged shared client-published DTO parser. It renders a printable calendar-month report and a capture-only subject, plain text and escaped HTML source. Missing metrics are unavailable. Provider IDs, revisions and staff fields are not projected. The publication producer remains responsible for reviewing narrative and metric content; shape validation does not authorize delivery. No sender, SMTP/API call, recipient activation, cron, scheduler, automatic publish or backfill was added.

Report and email previews work without a link and refuse all supplied `portalUrl` values, including configured-origin URLs. A separate reviewed route policy must bind any future report link to the current publication and its authorized audience. No report URL is constructed or verified here.

Future runtime acceptance must prove current tenant membership, website scope and website/SEO entitlement on read, publication/withdrawal revision and opt-in before send. Website-only, SEO-only and combined clients must work; access is not email consent. A missing backend must be labeled unavailable, not filled with fixture data in production.

## Safe migration sequence

1. Inspect source, Engineering Hub work and legacy writers/schedules. Do not import/start the old dashboard application to inspect it.
2. Implement/test the bounded reusable map and staff preview on this branch using recorded input; capture screenshot and actual behavior.
3. Implement preview/publication/tenant-safe reads using the existing Ops authority, not a second editable site registry.
4. Verify report rendering, synthetic authorization denials and capture-only email behavior. Monthly mail stays off.
5. Reconcile legacy collectors and publishers before proposing a later cutover. Retirement, real sends and production release are separate owner decisions.

## Current status and evidence

The standalone offline synthetic fixture mounts the actual map and report components. The graph uses one supplied site snapshot with dated observations, not a live crawl. It accepts up to 120 pages, 1,200 supplied relationships and 12 recommendations per page. Duplicate observations are condensed by type and direction; global-only links are hidden by default. The inspector counts captured hyperlinks regardless of filters. Graph URLs are shown as text and limited to HTTP(S) paths without credentials, queries or fragments. The browser regression checks node geometry after Fit at the 120-page cap on desktop and mobile, then narrows the map and inspects a page using search and focus.

Run `npm --prefix apps/client run test:website:unit` and `npm --prefix apps/client run test:website:browser`. The browser suite uses an in-memory bundle with no server, supports `PLAYWRIGHT_CHROMIUM_EXECUTABLE`, and captures desktop/mobile screenshots when `CI_SHOTS` names an external evidence directory.

Neither component is mounted in the production app. Main owns scope and source custody. Independent review and rerun precede source publication. Tenant-authorized runtime mounting, snapshot provenance and entitlement, publication/withdrawal checks, and any future opt-in or delivery are separate gates.

Full audit, original and owner checklist are on SMB:
`Ai_Storage/Hermes/Research/PD-Organic-Deep-Dive-20261129/`.
Supporting integration evidence:
`Ai_Storage/Hermes/Research/Ops-Website-Workspace-20261130/`.
