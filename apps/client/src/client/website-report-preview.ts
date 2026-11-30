import { parseWebsiteMonthlyReportClientPublishedV1 } from "../../../../packages/shared/src/website-monthly-report";
import { publicWebsiteUrl } from "./website-workspace";

// Mirrors CLIENT_PORTAL_ORIGINS in apps/client/wrangler.jsonc. Delivery and retired portal origins are excluded.
const PORTAL_ORIGINS: ReadonlySet<string> = new Set(["https://portal.ledgetop.app"]);
const clientMetricLabels = new Map([["visits.total", "Visits"], ["clicks.total", "Clicks"], ["impressions.total", "Impressions"]]);
const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => entities[char]!);

/** Projects an already client-published DTO. Does not check authorization, publication currency or link existence. */
export function createWebsiteReportPreview(publication: unknown, portalUrl?: unknown) {
  const report = parseWebsiteMonthlyReportClientPublishedV1(publication);
  if (!report) return null;
  const url = portalUrl === undefined ? null : publicWebsiteUrl(portalUrl);
  if (portalUrl !== undefined && (!url || !PORTAL_ORIGINS.has(url.origin) || url.pathname === "/")) return null;

  const { calendarMonth, timezone } = report.period;
  const metrics = report.metrics.map(({ metricId, value, unit, collectedAt }, index) => ({
    label: clientMetricLabels.get(metricId) ?? `Reported metric ${index + 1}`,
    displayValue: value === null || (typeof value === "string" && !value.trim()) ? "Unavailable"
      : `${typeof value === "boolean" ? (value ? "Yes" : "No") : value}${unit ? ` ${unit}` : ""}`,
    collectedAt,
  }));
  const subject = `Website report · ${calendarMonth}`;
  const period = `Calendar month: ${calendarMonth} (${timezone})`;
  const capture = "Capture only. Sending disabled. This preview does not verify publication access or report link availability.";
  const lines = metrics.map(metric => `${metric.label}: ${metric.displayValue} (collected ${metric.collectedAt})`);
  const narrative = report.narrative;
  const href = url?.href;
  const text = [capture, period, narrative, lines.length ? lines.join("\n") : "Metrics unavailable.",
    href ? `Supplied portal report link: ${href}` : ""].filter(Boolean).join("\n\n");
  const html = [`<h1>${escapeHtml(subject)}</h1>`, `<p>${escapeHtml(capture)}</p>`, `<p>${escapeHtml(period)}</p>`,
    narrative ? `<p>${escapeHtml(narrative)}</p>` : "",
    lines.length ? `<ul>${lines.map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : "<p>Metrics unavailable.</p>",
    href ? `<p><a href="${escapeHtml(href)}">Supplied portal report link</a></p>` : ""].join("\n");
  return { calendarMonth, timezone, metrics, narrative, email: { mode: "capture-only" as const, subject, text, html } };
}
