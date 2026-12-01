import { buildSync } from "esbuild";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

type Audit = { reads: string[]; blocked: string[]; fileReads: string[]; settlements: string[] };
type Fixture = { audit: Audit; start(mode: string, permissions: string[], qualified: boolean): void;
  route(id: string, sourceId?: string): void; refresh(): void; permissions(next: string[]): void; actor(): void; settle(name: string): void };
declare global { interface Window { websiteFixture: Fixture } }
const bundle = buildSync({ entryPoints: [fileURLToPath(new URL("./client-website-preview-fixture.tsx", import.meta.url))],
  bundle: true, write: false, outdir: "out", format: "iife", platform: "browser", jsx: "automatic", preserveSymlinks: true,
  loader: { ".svg": "dataurl", ".woff2": "dataurl" }, define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" } });
const staff = ["team.view", "operations.manage"];
const panel = (page: Page) => page.getByRole("region", { name: "Local website preview" });
const graph = (page: Page) => panel(page).getByRole("region", { name: "Website workspace" });
const report = (page: Page) => panel(page).getByRole("region", { name: "Monthly website report preview" });
const checkedAt = "2026-11-29T19:30:00Z", origin = "https://studio.example";
const snapshot = (name = "Synthetic site", url = `${origin}/services`) => ({
  site: { name, origin }, sourceRevision: "synthetic-r1", checkedAt,
  pages: [{ id: "home", title: "Home", url: `${origin}/`, http: { status: 200, checkedAt } },
    { id: "services", title: "Services", url, http: { status: 200, checkedAt },
      recommendations: [{ title: "Explain estimates", priority: "high", state: "proposed", ownerInput: "Confirm service area" },
        { title: "Update hours", priority: "low", state: "completed", ownerInput: "Hours confirmed" }] },
    { id: "gallery", title: "Gallery", url: `${origin}/services/gallery`, http: { status: 200, checkedAt } },
    { id: "barn", title: "North Barn project", url: `${origin}/services/gallery/north-barn`, http: { status: 200, checkedAt } },
    { id: "estimates", title: "Estimates questionnaire", url: `${origin}/services/estimates` },
    { id: "contact", title: "Contact", url: `${origin}/contact` },
    { id: "about", title: "About the studio", url: `${origin}/about` }],
  edges: [{ kind: "hyperlink", source: "home", target: "services", checkedAt },
    { kind: "hyperlink", source: "services", target: "gallery", checkedAt },
    { kind: "hyperlink", source: "gallery", target: "contact", checkedAt },
    { kind: "hyperlink", source: "about", target: "home", checkedAt },
    { kind: "hyperlink", source: "estimates", target: "contact", checkedAt },
    { kind: "hyperlink", source: "barn", target: "gallery", checkedAt }],
});
const publication = {
  protocolVersion: 1, reportId: "report:synthetic-month", websiteId: "website:synthetic-studio",
  websiteSourceRevision: "synthetic:r1", reportSourceRevision: "synthetic:r2", state: "published", publishedRevision: 2,
  publishedAt: "2026-11-04T16:00:00Z", withdrawnAt: null,
  period: { calendarMonth: "2026-10", timezone: "America/Chicago", startInclusive: "2026-10-01T00:00:00-05:00", endExclusive: "2026-11-01T00:00:00-05:00" },
  metrics: [{ metricId: "visits.total", value: null, unit: "visits", sourceId: "analytics:synthetic", sourceRevision: "synthetic:2", collectedAt: "2026-11-02T12:00:00Z" }],
  narrative: "Recorded data only: <example> https://studio.example/report",
};
const audit = (page: Page) => page.evaluate(() => window.websiteFixture.audit);
async function render(page: Page, mode = "valid", permissions = staff, qualified = true) {
  await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div>');
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
  }
  await page.evaluate(([mode, permissions, qualified]) => window.websiteFixture.start(mode, permissions, qualified), [mode, permissions, qualified] as const);
}
async function file(page: Page, kind: "snapshot" | "report", contents: unknown, name = `${kind}.json`, raw = false) {
  await panel(page).getByLabel(kind === "snapshot" ? "Dated snapshot JSON" : "Monthly report JSON")
    .setInputFiles({ name, mimeType: "application/json", buffer: Buffer.from(raw ? String(contents) : JSON.stringify(contents)) });
}
async function settle(page: Page, name: string) {
  await page.evaluate(name => window.websiteFixture.settle(name), name);
  await expect.poll(async () => (await audit(page)).settlements).toContain(name);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
const barriers = new WeakMap<Page, string[]>();
test.beforeEach(async ({ context, page }) => {
  const blocked: string[] = [];
  barriers.set(page, blocked);
  await context.route("**/*", route => {
    const request = route.request();
    if (request.isNavigationRequest() && request.url() === "https://offline-website.test/") return route.fulfill({ body: "", contentType: "text/html" });
    blocked.push(`${request.method()} ${request.url()}`);
    return route.abort();
  });
  await context.routeWebSocket("**/*", async socket => { blocked.push(`WebSocket ${socket.url()}`); await socket.close(); });
  page.on("download", download => blocked.push(`Download ${download.url()}`));
  page.on("pageerror", error => blocked.push(`Page error: ${error.message}`));
  await page.goto("https://offline-website.test/");
});
test.afterEach(async ({ page }, info) => {
  const result = await audit(page);
  console.log(`${info.project.name}: ${info.title}; mocked reads=${result.reads.join(", ")}; external/API/write attempts=${[...barriers.get(page)!, ...result.blocked].length}`);
  expect(barriers.get(page)).toEqual([]);
  expect(result.blocked).toEqual([]);
});

test("loads the shared graph and link-free report inside actual ClientHub without extra requests", async ({ page, viewport }) => {
  await render(page);
  await expect(page.getByRole("heading", { name: "Synthetic client root-a" })).toBeVisible();
  await expect(panel(page)).toContainText(/unverified against the selected client/i);
  await expect(graph(page)).toHaveCount(0);
  await expect(report(page)).toHaveCount(0);
  await file(page, "snapshot", snapshot());
  const canvas = graph(page).getByRole("region", { name: "Site graph" });
  await expect(canvas.locator(".ww-edge--hierarchy")).toHaveCount(3);
  await expect(canvas.locator(".ww-edge--hyperlink")).toHaveCount(0);
  const gallery = canvas.getByRole("button", { name: "Inspect Gallery" });
  await expect(gallery).toHaveCount(0);
  if (process.env.CI_SHOTS) await page.screenshot({ path: join(process.env.CI_SHOTS, `worker-operations-overview-${test.info().project.name}.png`), fullPage: true });
  const home = canvas.getByRole("button", { name: "Inspect Home" });
  await home.focus();
  await page.keyboard.press("Enter");
  await expect(home).toBeFocused();
  const connections = graph(page).getByText("Connections", { exact: true });
  await connections.click();
  await graph(page).getByRole("checkbox", { name: "Hyperlink", exact: true }).check();
  const focus = graph(page).getByRole("checkbox", { name: "Focus on selected page" });
  await focus.check();
  await expect(gallery).toHaveCount(0);
  const servicesNode = canvas.getByRole("button", { name: "Inspect Services" });
  await servicesNode.focus();
  await page.keyboard.press("Enter");
  await expect(gallery).toBeVisible();
  await expect(servicesNode).toBeFocused();
  await focus.uncheck();
  await graph(page).getByRole("checkbox", { name: "Hyperlink", exact: true }).uncheck();
  await connections.click();
  await canvas.getByRole("button", { name: "Open section: Services" }).press("Enter");
  const crumbs = graph(page).getByRole("navigation", { name: "Website breadcrumbs" });
  await expect(crumbs.getByText("Services", { exact: true })).toBeFocused();
  await expect(canvas.locator(".ww-edge--hierarchy")).toHaveCount(2);
  await expect(canvas.getByRole("button", { name: "Inspect North Barn project" })).toHaveCount(0);
  if (process.env.CI_SHOTS) await page.screenshot({ path: join(process.env.CI_SHOTS, `worker-operations-section-${test.info().project.name}.png`), fullPage: true });
  await canvas.getByRole("button", { name: "Open section: Gallery" }).click();
  await expect(canvas.getByRole("button", { name: "Inspect North Barn project" })).toBeVisible();
  await crumbs.getByRole("button", { name: "Services", exact: true }).press("Enter");
  await servicesNode.click();
  if (process.env.CI_SHOTS) await page.screenshot({ path: join(process.env.CI_SHOTS, `worker-operations-inspector-${test.info().project.name}.png`), fullPage: true });
  await graph(page).getByRole("button", { name: "Page list", exact: true }).click();
  const services = graph(page).getByRole("region", { name: "Page list" }).getByRole("button", { name: "Inspect Services" });
  await services.focus();
  await page.keyboard.press("Enter");
  const inspector = graph(page).getByRole("region", { name: "Page inspector" });
  await expect(inspector).toContainText("Confirm service area");
  await expect(inspector).toContainText("Proposed");
  await expect(inspector).toContainText("Completed");
  await expect(inspector.locator("details[open]")).toHaveCount(0);
  await file(page, "report", publication);
  await expect(report(page)).toContainText("Unavailable");
  await expect(report(page)).toContainText("Sending disabled · capture only");
  await report(page).getByText("Email capture details").click();
  await expect(report(page)).toContainText("&lt;example&gt;");
  await expect(panel(page).locator("a, [download], iframe")).toHaveCount(0);
  await expect(panel(page).getByRole("button", { name: /send|publish|schedule|download/i })).toHaveCount(0);
  expect(await page.evaluate(() => ({ actual: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth })))
    .toEqual({ actual: viewport!.width, viewport: viewport!.width });
  expect((await audit(page)).reads).toEqual(["/api/client-hub/sources/project-alpha%3Aprimary/business/organizations/root-a?revision=0"]);
  if (process.env.CI_SHOTS) await page.screenshot({ path: join(process.env.CI_SHOTS, `worker-operations-preview-${test.info().project.name}.png`), fullPage: true });
});

for (const [mode, permissions, qualified, heading, readCount] of [
  ["valid", ["operations.manage"], true, "Client unavailable", 0],
  ["valid", ["team.view"], true, "Synthetic client root-a", 1],
  ["valid", staff, false, "Synthetic client root-a", 1],
  ["missing-source", staff, true, "Synthetic client root-a", 1],
  ["missing-context", staff, true, "Synthetic client root-a", 1],
  ["mismatched-root", staff, true, "Synthetic client root-a", 1],
  ["unavailable", staff, true, "Client workspace unavailable", 1],
] as const) {
  test(`withholds preview for ${mode}/${permissions.join("+")}/${qualified ? "qualified" : "legacy"}`, async ({ page }) => {
    await render(page, mode, [...permissions], qualified);
    // Existing EmptyState renders its title as strong text, not a heading.
    await expect(page.getByText(heading, { exact: true })).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    expect((await audit(page)).reads).toHaveLength(readCount);
  });
}

test("rejects malformed, unsafe and oversized replacements and non-published reports", async ({ page }) => {
  await render(page);
  await file(page, "snapshot", snapshot());
  await expect(graph(page)).toContainText("Synthetic site");
  await file(page, "snapshot", snapshot("Unsafe", "javascript:alert(1)"));
  await expect(graph(page)).toHaveCount(0);
  await expect(panel(page).getByRole("alert")).toContainText("Invalid or out-of-scope page URL");
  await file(page, "snapshot", "{ broken", "malformed.json", true);
  await expect(panel(page).getByRole("alert")).toContainText("valid JSON");
  await file(page, "snapshot", " ".repeat(1024 * 1024 + 1), "oversized.json", true);
  await expect(panel(page).getByRole("alert")).toContainText("1 MiB");
  expect((await audit(page)).fileReads).not.toContain("oversized.json");
  for (const invalid of [{ ...publication, state: "withdrawn" }, { ...publication, state: "staff" },
    { ...publication, period: { ...publication.period, endExclusive: "2026-10-31T00:00:00-05:00" } }]) {
    await file(page, "report", publication);
    await expect(report(page)).toBeVisible();
    await file(page, "report", invalid);
    await expect(report(page)).toHaveCount(0);
    await expect(panel(page).getByRole("alert").filter({ hasText: "client-published" })).toBeVisible();
  }
  expect((await audit(page)).reads).toHaveLength(1);
});

test("newer file wins and clearing or replacing hides the previous graph immediately", async ({ page }) => {
  await render(page);
  await file(page, "snapshot", snapshot("Previous site"));
  await expect(graph(page)).toContainText("Previous site");
  await graph(page).getByRole("button", { name: "Open section: Services" }).click();
  await graph(page).getByRole("region", { name: "Site graph" }).getByRole("button", { name: "Inspect Gallery" }).click();
  await file(page, "snapshot", snapshot("Late site A"), "deferred-a.json");
  await expect(panel(page).getByRole("status")).toHaveText(/Reading.*snapshot/i);
  await expect(graph(page)).toHaveCount(0);
  await file(page, "snapshot", snapshot("Latest site B"));
  await expect(graph(page)).toContainText("Latest site B");
  await expect(graph(page).getByRole("navigation", { name: "Website breadcrumbs" })).toHaveText("Website overview");
  await expect(graph(page).getByRole("region", { name: "Page inspector" })).toContainText("Select a page");
  await settle(page, "deferred-a.json");
  await expect(graph(page)).toContainText("Latest site B");
  await panel(page).getByLabel("Dated snapshot JSON").setInputFiles([]);
  await expect(graph(page)).toHaveCount(0);
  expect((await audit(page)).reads).toHaveLength(1);
});

test("moves directly from the unfiltered 120-page list to the focused inspector", async ({ page }) => {
  await render(page);
  await file(page, "snapshot", { ...snapshot(), edges: [], pages: Array.from({ length: 120 }, (_, index) => ({
    id: `page-${index}`, title: `Catalog page ${index + 1}`, url: `${origin}/catalog-${index + 1}`,
  })) });
  const list = graph(page).getByRole("region", { name: "Page list" });
  await expect(list.getByRole("button")).toHaveCount(120);
  await list.getByRole("button", { name: "Inspect Catalog page 1", exact: true }).focus();
  await page.keyboard.press("Enter");
  const inspector = graph(page).getByRole("region", { name: "Page inspector" });
  await expect(inspector).toBeFocused();
  await expect(inspector.getByRole("heading", { name: "Catalog page 1", exact: true })).toBeInViewport();
  expect((await audit(page)).reads).toHaveLength(1);
});

for (const change of ["route", "source", "refresh", "permissions", "actor"] as const) {
  test(`drops local data and ignores late File.text after ${change}`, async ({ page }) => {
    await render(page);
    await file(page, "snapshot", snapshot("Old site"));
    await expect(graph(page)).toContainText("Old site");
    await file(page, "report", publication);
    await expect(report(page)).toBeVisible();
    const pendingGraph = change === "refresh" || change === "permissions";
    const deferred = pendingGraph ? "deferred-graph.json" : "deferred-report.json";
    if (pendingGraph) await file(page, "snapshot", snapshot("Late site"), deferred);
    else await file(page, "report", publication, deferred);
    await expect(panel(page).getByRole("status").filter({ hasText: pendingGraph ? "Reading dated website snapshot" : "Reading monthly report" })).toBeVisible();
    await page.evaluate(change => {
      const fixture = window.websiteFixture;
      if (change === "route") fixture.route("root-b");
      else if (change === "source") fixture.route("root-a", "project-alpha:secondary");
      else if (change === "permissions") fixture.permissions(["team.view"]);
      else fixture[change]();
    }, change);
    if (change === "refresh") await panel(page).getByRole("button", { name: "Refresh client workspace" }).click();
    await expect(graph(page)).toHaveCount(0);
    await expect(report(page)).toHaveCount(0);
    if (change === "permissions") await expect(panel(page)).toHaveCount(0);
    else await expect(panel(page).getByLabel("Dated snapshot JSON")).toBeVisible();
    await settle(page, deferred);
    await expect(report(page)).toHaveCount(0);
    if (change === "permissions") {
      await page.evaluate(() => window.websiteFixture.permissions(["team.view", "operations.manage"]));
      await expect(panel(page)).toBeVisible();
    }
    await expect(graph(page)).toHaveCount(0);
    await expect(report(page)).toHaveCount(0);
    expect((await audit(page)).reads).toHaveLength(change === "permissions" ? 1 : 2);
  });
}
