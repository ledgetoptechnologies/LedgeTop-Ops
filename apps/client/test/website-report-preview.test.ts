import { expect, it, vi } from "vitest";
import { createWebsiteReportPreview } from "../src/client/website-report-preview";

const period = { calendarMonth: "2026-03", timezone: "America/Chicago",
  startInclusive: "2026-03-01T00:00:00-06:00", endExclusive: "2026-04-01T00:00:00-05:00" };
const provenance = { sourceId: "analytics:synthetic-provider-property", sourceRevision: "synthetic:metric-rev", collectedAt: "2026-04-02T12:00:00Z" };
const publication = {
  protocolVersion: 1, reportId: "report:synthetic-03", websiteId: "website:synthetic-site",
  websiteSourceRevision: "synthetic:website-rev", reportSourceRevision: "synthetic:report-rev", period,
  metrics: [{ ...provenance, metricId: "visits.total", value: null, unit: "visits" },
    { ...provenance, metricId: "provider.private-metric-id", value: 0, unit: null }],
  narrative: "<img src=x onerror='alert(1)'> & \"notes\"", state: "published",
  publishedRevision: 4, publishedAt: "2026-04-03T12:00:00Z", withdrawnAt: null,
};

it("captures only the client-safe projection, retaining unknown versus reported zero and escaping HTML", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  try {
    const preview = createWebsiteReportPreview(publication);
    expect(preview).toMatchObject({ calendarMonth: "2026-03", timezone: "America/Chicago", metrics: [
      { label: "Visits", displayValue: "Unavailable", collectedAt: provenance.collectedAt },
      { label: "Reported metric 2", displayValue: "0", collectedAt: provenance.collectedAt },
    ], email: { mode: "capture-only", subject: "Website report · 2026-03" } });
    expect(preview?.email.text).toContain(publication.narrative);
    expect(preview?.email.text).not.toContain("https://portal.ledgetop.app");
    expect(preview?.email.html).toContain("&lt;img src=x onerror=&#39;alert(1)&#39;&gt; &amp; &quot;notes&quot;");
    expect(preview?.email.html).not.toContain("<img");
    expect(preview?.email.html).not.toContain("href=");
    expect(preview?.email.text).toContain("does not verify");
    const projection = JSON.stringify(preview);
    for (const secret of [publication.reportId, publication.websiteId, publication.websiteSourceRevision,
      publication.reportSourceRevision, provenance.sourceId, provenance.sourceRevision, "provider.private-metric-id", "recipient"]) {
      expect(projection).not.toContain(secret);
    }

    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([
  { state: "draft" }, { state: "withdrawn", withdrawnAt: "2026-04-04T12:00:00Z" }, { withdrawnAt: "2026-04-04T12:00:00Z" },
  { staffNotes: "Not for clients" }, { visibility: { organizationalUnitId: "org:synthetic" } },
  { period: { ...period, startInclusive: "2026-03-04T00:00:00-06:00" } }, { publishedRevision: 0 },
])("refuses non-client and invalid reports %#", patch => {
  expect(createWebsiteReportPreview({ ...publication, ...patch })).toBeNull();
});

it.each(["javascript:alert(1)", "data:text/html,hi", "https://portal.ledgetop.app.evil.example/report",
  "https://delivery.ledgetop.app/report", "https://portal.ledgetopdroneservices.com/report", "http://portal.ledgetop.app/report",
  "https://user@portal.ledgetop.app/report", "https://portal.ledgetop.app/report?%74oken=value",
  "https://portal.ledgetop.app/report#value", "https://portal.ledgetop.app/auth/secret", "https://portal.ledgetop.app:444/report",
  "https://portal.ledgetop.app/", "/report", ""])("refuses supplied non-admitted report URL %s", url => {
  expect(createWebsiteReportPreview(publication, url)).toBeNull();
});

it.each(["https://portal.ledgetop.app/settings", "https://portal.ledgetop.app/r/a8Z7bC6dE5fG4hJ3kL2mN1pQ",
  "https://portal.ledgetop.app/synthetic-fixture/report", null])("refuses supplied links without a publication-bound route policy: %s", url => {
  expect(createWebsiteReportPreview(publication, url)).toBeNull();
});
