# Website / SEO workspace implementation checkpoint

Owner request: move website/SEO review and reporting into the existing Operations / Client product; provide an n8n-style page/link/redirect map and page-level recommendations. Work branch only; no PR, merge, deployment, recipient activation or monthly mail.

Inspected baseline: `8d1057e12088f6d1cc6fd31bf8e79d220cd8f35f` (fresh main, November 30, 2026).

## Existing work to reuse

- `packages/shared/src/website-monthly-report.ts`: strict provisional staff-draft/client-publication DTO. Its header explicitly says runtime routes are not wired. Do not call a valid DTO a working report publisher.
- Engineering Hub project `ledge-top-ops`, topic `projects-lead`, plan `client-seo-listings-and-monthly-website-reports`, version 1: existing listing/report strategy, entitlement, publication and mail boundaries. Extend this work, not a separate portal/registry/sender.
- P&D public crawl and verified November 29 audit can supply a **dated staff preview**, not a current live scan or an automatically approved client publication.

## Reuse decision

Choose the MIT-licensed React Flow library (`@xyflow/react`) for selectable nodes, pan/zoom, minimap and keyboard support. It is a native fit for the existing React apps. Use its open-source controls, not paid Pro examples. Start with deterministic hierarchy placement; do not add ELK/Dagre or a graph database unless the resulting map actually needs them.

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
- HTTP redirects and canonical relationships with different edge types.
- External references only where captured; indexed/blocked candidates remain unverified.
- A selected-page inspector: URL, response/index/canonical observation, evidence date, incoming/outgoing links, prioritized recommendations, owner information required and proposed/approved/completed state.
- Filters and focused neighbors rather than an unreadable web of repeated global navigation links.
- An accessible list/table alternative. Graph actions inspect and propose; moving a node never edits a live website or redirect.

Keep public audit evidence distinct from internal research and client-approved publication. Do not invent live metrics, projects, tenant identities, completed work or backend endpoints to make a demo look integrated.

## Reporting foundation, disabled

Reuse the existing monthly-report DTO and existing authorization/notification patterns after source discovery. Prepare staff preview and an HTML/print presentation before a sender. Any email preview is capture-only, with no SMTP/API call or recipient activation. No cron, scheduler, automatic publish, backfill, or legacy re-mail changes.

Future runtime acceptance must prove current tenant membership, website scope and website/SEO entitlement on read, publication/withdrawal revision and opt-in before send. Website-only, SEO-only and combined clients must work; access is not email consent. A missing backend must be labeled unavailable, not filled with fixture data in production.

## Safe migration sequence

1. Inspect source, Engineering Hub work and legacy writers/schedules. Do not import/start the old dashboard application to inspect it.
2. Implement/test the bounded reusable map and staff preview on this branch using recorded input; capture screenshot and actual behavior.
3. Implement preview/publication/tenant-safe reads using the existing Ops authority, not a second editable site registry.
4. Verify report rendering, synthetic authorization denials and capture-only email behavior. Monthly mail stays off.
5. Reconcile legacy collectors and publishers before proposing a later cutover. Retirement, real sends and production release are separate owner decisions.

## Current status and evidence

Planning/source-discovery checkpoint only at this commit. No map UI or report runtime is claimed implemented. Main owns scope and source custody; native Coding and independent Review are the implementation/review route. Disjoint read-only discovery workers may inspect but must not edit this checkout.

Full audit, original and owner checklist are on SMB:
`Ai_Storage/Hermes/Research/PD-Organic-Deep-Dive-20261129/`.
Supporting integration evidence:
`Ai_Storage/Hermes/Research/Ops-Website-Workspace-20261130/`.
