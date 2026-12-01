# Current task: website / SEO workspace

Baseline main: `8d1057e12088f6d1cc6fd31bf8e79d220cd8f35f`.
Branch: `feat/website-seo-workspace-20261130`.

Read `docs/website-seo-workspace.md` for the bounded feature, reuse decision, existing EH plan, evidence and acceptance gates.

- Main owns this isolated checkout and outcome. No second implementation writer.
- Work branch only. No PR/merge/deployment or production data change is authorized here.
- Monthly report scheduling, client email, sender activation, legacy retirement and live crawl/automatic website edits stay OFF.
- `packages/ui/src/website/` owns the shared map/inspector and separate report/email capture. Operations Client Hub mounts a local file preview for staff with `team.view` and `operations.manage` on a loaded, source-qualified client root and context version. The website remains unverified against the selected client. Client keeps thin imports and an offline fixture; its tenant app does not mount this staff surface. The shared monthly DTO/parser is unchanged.
- The shared map opens on an inferred overview of observed pages. Explicit section controls drill into immediate children; breadcrumbs return to ancestors. Search spans the entire snapshot. Captured connections are opt-in and incident to the selected page; counts and detailed evidence remain available independently of the map. Redirect edges still require an explicit safe, dated HTTP target for each hop.
- Large snapshots open in the scoped page list with a compact Fit overview; global search temporarily pauses neighbor focus. Desktop bounds the evidence panel and mobile stacks it without a second inspector scroll area.
- Large-list and relationship selection reveal the top of the inspector after the selected neighborhood renders; reactivating an already-selected row still reveals it. Wrapped hierarchy connectors use the gaps between cards, and graph inspect names include compact path labels. The Operations business-project compatibility tests keep their persisted synthetic D1 fixtures in owned temporary directories, not the checkout.
- Next: Main independently reviews and reruns the branch. Any customer-facing runtime still needs an authoritative website binding, current membership and entitlement, publication/withdrawal revision checks, and a reviewed route policy before it can link to a report. Recipient consent, scheduler, sending, collector cutover and release remain separately gated and off.
- Source discovery/evidence: `/mnt/Share/Ai_Storage/Hermes/Research/Ops-Website-Workspace-20261130/`.

Status: branch-local Operations integration with offline mocked-auth coverage. No deployed or tenant-authorized website/report runtime is available from this work.
