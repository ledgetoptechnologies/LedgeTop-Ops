import { parseWebsiteMonthlyReportClientPublishedV1 } from "../../../../packages/shared/src/website-monthly-report";

const clientMetricLabels = new Map([["visits.total", "Visits"], ["clicks.total", "Clicks"], ["impressions.total", "Impressions"]]);
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => entities[char]!);

/** Projects an already client-published DTO. Does not check authorization or publication currency. */
export function createWebsiteReportPreview(publication: unknown, portalUrl?: unknown) {
  // An allowed origin alone cannot bind a URL to a current report publication.
  if (portalUrl !== undefined) return null;
  const report = parseWebsiteMonthlyReportClientPublishedV1(publication);
  if (!report) return null;

  const { calendarMonth, timezone } = report.period;
  const metrics = report.metrics.map(({ metricId, value, unit, collectedAt }, index) => ({
    label: clientMetricLabels.get(metricId) ?? `Reported metric ${index + 1}`,
    displayValue: value === null || (typeof value === "string" && !value.trim()) ? "Unavailable"
      : `${typeof value === "boolean" ? (value ? "Yes" : "No") : value}${unit ? ` ${unit}` : ""}`,
    collectedAt,
  }));
  const subject = `Website report · ${calendarMonth}`;
  const period = `Calendar month: ${calendarMonth} (${timezone})`;
  const capture = "Capture only. Sending disabled. This preview does not verify publication access and contains no report link.";
  const lines = metrics.map(metric => `${metric.label}: ${metric.displayValue} (collected ${metric.collectedAt})`);
  const narrative = report.narrative;
  const text = [capture, period, narrative, lines.length ? lines.join("\n") : "Metrics unavailable."].filter(Boolean).join("\n\n");
  const html = [`<h1>${escapeHtml(subject)}</h1>`, `<p>${escapeHtml(capture)}</p>`, `<p>${escapeHtml(period)}</p>`,
    narrative ? `<p>${escapeHtml(narrative)}</p>` : "",
    lines.length ? `<ul>${lines.map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : "<p>Metrics unavailable.</p>"].join("\n");
  return { calendarMonth, timezone, metrics, narrative, email: { mode: "capture-only" as const, subject, text, html } };
}
