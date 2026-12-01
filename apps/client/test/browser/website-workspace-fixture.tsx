import { createRoot } from "react-dom/client";
import "@ltds/ui/styles.css";
import { WebsiteMonthlyReportPreview, WebsiteWorkspace } from "../../src/client/WebsiteWorkspace";

const checkedAt = "2026-11-29T19:30:00Z";
const root = "https://studio.example";
const snapshot = {
  site: { name: "Juniper Studio", origin: root }, sourceRevision: "synthetic-map-r3", checkedAt,
  pages: [
    { id: "home", title: "Home", url: `${root}/`, http: { status: 200, checkedAt }, canonical: { url: `${root}/`, checkedAt },
      index: { state: "indexed", scope: "Synthetic URL inspection", checkedAt } },
    { id: "services", title: "Services", url: `${root}/services`, http: { status: 200, checkedAt },
      index: { state: "pending", scope: "Synthetic URL inspection", checkedAt },
      recommendations: [{ title: "Explain the service area on this page", priority: "high", state: "proposed", ownerInput: "Confirm the towns served" },
        { title: "Review the estimate checklist", priority: "medium", state: "approved", ownerInput: "Checklist supplied in this fixture" }] },
    { id: "work", title: "Project gallery", url: `${root}/services/gallery`, http: { status: 200, checkedAt },
      canonical: { url: `${root}/services`, checkedAt } },
    { id: "grooving", title: "Barn Floor Grooving and Concrete Traction Services | Juniper Studio Regional Projects", url: `${root}/services/barn-floor-grooving`, http: { status: 200, checkedAt } },
    { id: "case", title: "North Barn Case Study", url: `${root}/services/gallery/north-barn`, http: { status: 200, checkedAt } },
    { id: "old", title: "Old gallery URL", url: `${root}/work`, http: { status: 301, checkedAt, redirectTarget: `${root}/services/gallery` } },
    { id: "legacy", title: "Original studio gallery", url: "https://legacy.example/projects", kind: "external", http: { status: 308, checkedAt, redirectTarget: `${root}/work` } },
    { id: "contact", title: "Contact", url: `${root}/contact`, http: { status: 200, checkedAt },
      recommendations: [{ title: "Clarify business hours", priority: "low", state: "completed", ownerInput: "None outstanding in this fixture" }],
      staffNotes: "synthetic staff field not rendered" },
    { id: "about", title: "About the studio", url: `${root}/about`, http: { status: 200, checkedAt } },
    { id: "directory", title: "Example directory", url: "https://directory.example/studio", kind: "external" },
  ],
  edges: [
    { kind: "hyperlink", source: "home", target: "services", checkedAt },
    { kind: "hyperlink", source: "services", target: "work", checkedAt },
    { kind: "hyperlink", source: "home", target: "work", checkedAt },
    { kind: "hyperlink", source: "work", target: "grooving", checkedAt },
    { kind: "hyperlink", source: "grooving", target: "case", checkedAt },
    { kind: "hyperlink", source: "case", target: "contact", checkedAt },
    { kind: "hyperlink", source: "services", target: "contact", checkedAt, placement: "global" },
    { kind: "hyperlink", source: "services", target: "contact", checkedAt, placement: "global" },
    { kind: "hyperlink", source: "directory", target: "home", checkedAt },
    { kind: "canonical", source: "work", target: "services", checkedAt },
    { kind: "canonical", source: "home", target: "home", checkedAt },
    { kind: "redirect", source: "old", target: "work", checkedAt },
    { kind: "redirect", source: "legacy", target: "old", checkedAt },
  ],
};
// A synthetic full calendar month, separate from the graph snapshot above.
const report = {
  protocolVersion: 1, reportId: "report:synthetic-october", websiteId: "website:synthetic-studio",
  websiteSourceRevision: "synthetic:site3", reportSourceRevision: "synthetic:report2", state: "published", publishedRevision: 2,
  publishedAt: "2026-11-04T16:00:00Z", withdrawnAt: null,
  period: { calendarMonth: "2026-10", timezone: "America/Chicago", startInclusive: "2026-10-01T00:00:00-05:00", endExclusive: "2026-11-01T00:00:00-05:00" },
  metrics: [
    { metricId: "visits.total", value: null, unit: "visits", sourceId: "analytics:synthetic-fixture", sourceRevision: "synthetic:2", collectedAt: "2026-11-02T12:00:00Z" },
    { metricId: "clicks.total", value: 18, unit: "clicks", sourceId: "search:synthetic-fixture", sourceRevision: "synthetic:4", collectedAt: "2026-11-03T12:00:00Z" },
  ],
  narrative: "Traffic totals are unavailable in this synthetic example. Search clicks are shown separately.",
};

const mode = (window as Window & { websiteMode?: string }).websiteMode;
const longRecommendations = ["Confirm seasonal service coverage", "Review the project estimate checklist", "Supply a recent project example",
  "Verify equipment and access details", "Check technical terminology", "Confirm who handles estimate requests"].map(title => ({
  title, priority: "medium", state: "proposed",
  ownerInput: "Provide the latest approved wording, explain exceptions for regional projects, and confirm who can verify this information before the next review.",
}));
const data = mode === "empty" ? { ...snapshot, pages: [], edges: [] }
  : mode === "review" ? {
    ...snapshot, sourceRevision: "synthetic-drilldown-review",
    pages: [
      ...snapshot.pages.map(page => page.id === "home" ? { ...page, title: "Juniper Studio | Regional Concrete Specialists" }
        : page.id === "services" || page.id === "work" ? { ...page, recommendations: longRecommendations } : page),
      ...["site-preparation", "surface-repair", "project-planning", "drainage"].map(path => ({
        id: path, title: path === "drainage" ? "Water Management for Agricultural Facilities" : path,
        url: `${root}/services/${path}`, http: { status: 200, checkedAt },
      })),
    ],
    edges: [...snapshot.edges, ...["site-preparation", "surface-repair", "project-planning", "drainage"].map(target => ({
      kind: "hyperlink", source: "services", target, checkedAt,
    }))],
  }
  : mode === "large" || mode === "focused-large" ? {
    ...snapshot, sourceRevision: mode === "large" ? "synthetic-same-depth-120" : "synthetic-focus-expansion-120",
    pages: Array.from({ length: 120 }, (_, index) => {
      const number = String(index + 1).padStart(3, "0");
      return { id: `page-${number}`, title: `Catalog page ${number}`, url: `${root}/catalog-${number}`, http: { status: 200, checkedAt } };
    }),
    // Page 002 connects to every other page; page 001 has only one neighbor.
    edges: mode === "focused-large" ? Array.from({ length: 119 }, (_, index) => ({
      kind: "hyperlink", source: "page-002", target: `page-${String(index === 0 ? 1 : index + 2).padStart(3, "0")}`, checkedAt,
    })) : [{ kind: "hyperlink", source: "page-120", target: "page-119", checkedAt }],
  }
  : mode === "invalid" ? { ...snapshot, pages: [{ ...snapshot.pages[0], url: "javascript:alert(1)" }] } : snapshot;
const publication = mode === "empty" ? null : mode === "invalid" ? { ...report, state: "withdrawn" } : report;
createRoot(document.getElementById("root")!).render(<main style={{ maxWidth: 1400, margin: "0 auto", padding: "clamp(12px, 2.2vw, 32px)" }}>
  <p className="ww-fixture-label">Offline synthetic fixture · not live or production-authenticated</p>
  <WebsiteWorkspace snapshot={data} />
  <WebsiteMonthlyReportPreview publication={publication} />
</main>);
