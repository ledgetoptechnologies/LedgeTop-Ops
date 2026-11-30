# Current task: website / SEO workspace

Baseline main: `8d1057e12088f6d1cc6fd31bf8e79d220cd8f35f`.
Branch: `feat/website-seo-workspace-20261130`.

Read `docs/website-seo-workspace.md` for the bounded feature, reuse decision, existing EH plan, evidence and acceptance gates.

- Main owns this isolated checkout and outcome. No second implementation writer.
- Work branch only. No PR/merge/deployment or production data change is authorized here.
- Monthly report scheduling, client email, sender activation, legacy retirement and live crawl/automatic website edits stay OFF.
- `apps/client/src/client/WebsiteWorkspace.tsx` implements a read-only staff map/inspector and a separate client-published report presentation with capture-only email. The standalone offline synthetic browser fixture mounts the actual components. Neither is mounted in the Client app; the shared monthly DTO/parser remains unchanged.
- Redirect edges require an explicit safe, dated HTTP target for each hop. Large snapshots open in the searchable list with a compact Fit overview; the UI reports when search pauses neighbor focus.
- Next: independent review and rerun, then separately scope a staff route and tenant-authorized source/read integration using existing Ops authority. Establish website scope, membership and entitlement, and bind report reads to the current publication/withdrawal revision. Report/email previews are link-free until a separately reviewed publication-bound route policy exists. Recipient consent, scheduler, sending and release remain separately gated and off.
- Source discovery/evidence: `/mnt/Share/Ai_Storage/Hermes/Research/Ops-Website-Workspace-20261130/`.

Status: local component and test fixture implemented. No deployed Client map or report runtime is available from this work.
