import { buildSync } from "esbuild";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const built = buildSync({
  entryPoints: [fileURLToPath(new URL("./website-workspace-fixture.tsx", import.meta.url))], bundle: true, write: false,
  preserveSymlinks: true,
  outdir: "out", format: "iife", platform: "browser", jsx: "automatic", loader: { ".svg": "dataurl" },
  nodePaths: [fileURLToPath(new URL("../../node_modules", import.meta.url))],
  define: { "process.env.NODE_ENV": '"production"' },
});

async function render(page: Page, mode = "normal") {
  await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div>');
  await page.evaluate(value => { (window as Window & { websiteMode?: string }).websiteMode = value; }, mode);
  for (const file of built.outputFiles) if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
  for (const file of built.outputFiles) if (file.path.endsWith(".js")) await page.addScriptTag({ content: file.text });
}

const audits = new WeakMap<Page, { blocked: string[]; errors: string[] }>();
test.beforeEach(async ({ context, page }) => {
  const audit = { blocked: [] as string[], errors: [] as string[] };
  audits.set(page, audit);
  await context.route("**/*", route => {
    audit.blocked.push(`${route.request().method()} ${route.request().url()}`);
    return route.abort();
  });
  await context.routeWebSocket("**/*", async socket => {
    audit.blocked.push(`WebSocket ${socket.url()}`);
    await socket.close();
  });
  page.on("pageerror", error => audit.errors.push(error.message));
  await page.evaluate(() => {
    const attempts: string[] = [];
    Object.assign(window, { websiteWriteAttempts: attempts });
    const block = (action: string) => () => { attempts.push(action); throw new Error(`Unexpected fixture effect: ${action}`); };
    window.fetch = block("fetch");
    XMLHttpRequest.prototype.send = block("XHR.send");
    navigator.sendBeacon = block("beacon");
    Storage.prototype.setItem = block("storage.setItem");
    Storage.prototype.removeItem = block("storage.removeItem");
    Storage.prototype.clear = block("storage.clear");
    IDBFactory.prototype.open = block("indexedDB.open");
    HTMLFormElement.prototype.submit = block("form.submit");
  });
});

test.afterEach(async ({ page }, info) => {
  const { blocked, errors } = audits.get(page)!;
  const writes = await page.evaluate(() => (window as Window & { websiteWriteAttempts?: string[] }).websiteWriteAttempts);
  console.log(`${info.project.name}: ${info.title}; external requests=${blocked.length}, write/API attempts=${writes?.length}, page errors=${errors.length}`);
  expect(blocked).toEqual([]);
  expect(writes).toEqual([]);
  expect(errors).toEqual([]);
});

async function expectFits(page: Page, width: number) {
  const layout = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth }));
  expect(layout.viewport).toBe(width);
  expect(layout.content).toBeLessThanOrEqual(layout.viewport);
}

async function shot(page: Page, label: string) {
  if (process.env.CI_SHOTS) await page.screenshot({ path: join(process.env.CI_SHOTS, `worker-website-${label}-${test.info().project.name}.png`), fullPage: true });
}

test("selects graph pages, inspects dated evidence and filters captured relationships", async ({ page, viewport, isMobile }) => {
  await render(page);
  await expect(page.getByText("Offline synthetic fixture · not live or production-authenticated")).toBeVisible();
  const map = page.getByRole("region", { name: "Site graph" });
  const selected = page.getByRole("region", { name: "Page inspector" });
  const services = map.getByRole("button", { name: "Inspect Services" });
  if (isMobile) await services.tap();
  else await services.click();
  await expect(selected.getByRole("heading", { name: "Services" })).toBeVisible();
  await expect(selected).toContainText("https://studio.example/services");
  await expect(selected).toContainText("HTTP 200");
  await expect(selected).toContainText("Unknown · Synthetic URL inspection");
  await expect(selected).toContainText("2026-11-29T19:30:00Z");
  await expect(selected).toContainText("Explain the service area on this page");
  await expect(selected).toContainText("Confirm the towns served");
  await expect(selected).toContainText("High priority");
  await expect(selected).toContainText("Proposed");
  await expect(selected).toContainText("Approved");
  await expect(selected.getByText("Incoming hyperlinks", { exact: true }).locator("xpath=following-sibling::dd[1]")).toHaveText("1");
  await expect(selected.getByText("Outgoing hyperlinks", { exact: true }).locator("xpath=following-sibling::dd[1]")).toHaveText("1");
  const connections = selected.getByRole("list", { name: "Visible relationships" });
  await expect(connections).toContainText("Path hierarchy · Inferred from URL paths");
  await expect(connections).toContainText("Canonical · Observed");
  await expect(map.locator(".react-flow__edge.ww-edge--canonical")).toHaveCount(1);
  await expect(map.locator(".react-flow__edge.ww-edge--redirect")).toHaveCount(1);
  await page.getByRole("checkbox", { name: "Canonical", exact: true }).uncheck();
  await expect(map.locator(".react-flow__edge.ww-edge--canonical")).toHaveCount(0);
  await expect(connections).not.toContainText("Canonical · Observed");
  await page.getByRole("checkbox", { name: "Canonical", exact: true }).check();
  await page.getByRole("checkbox", { name: "Focus on selected page" }).check();
  await expect(map.getByRole("button", { name: "Inspect Old gallery URL" })).toHaveCount(0);
  await expect(map.getByRole("button", { name: "Inspect Project gallery" })).toBeVisible();
  await page.getByRole("checkbox", { name: "Show global navigation links" }).check();
  await expect(map.getByRole("button", { name: "Inspect Contact" })).toBeVisible();
  await page.getByRole("checkbox", { name: "Focus on selected page" }).uncheck();
  const fit = map.getByRole("button", { name: "fit view", exact: true });
  await fit.click();
  const canvasViewport = map.locator(".react-flow__viewport");
  const transform = () => canvasViewport.evaluate(node => getComputedStyle(node).transform);
  const fitted = await transform();
  await map.getByRole("button", { name: "zoom in", exact: true }).click();
  await expect.poll(transform).not.toBe(fitted);
  await fit.click();
  await expect.poll(transform).toBe(fitted);
  if (!isMobile) {
    const bounds = await map.boundingBox();
    if (!bounds) throw new Error("Graph bounds unavailable");
    await page.mouse.move(bounds.x + 25, bounds.y + 25);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 80, bounds.y + 65, { steps: 5 });
    await page.mouse.up();
    await expect.poll(transform).not.toBe(fitted);
    await fit.click();
    await expect.poll(transform).toBe(fitted);
    const card = await services.boundingBox();
    if (!card) throw new Error("Service node bounds unavailable");
    const node = services.locator("xpath=..");
    const position = await node.evaluate(item => item.getAttribute("style"));
    await page.mouse.move(card.x + card.width / 2, card.y + card.height / 2);
    await page.mouse.down();
    await page.mouse.move(card.x + card.width / 2 + 40, card.y + card.height / 2 + 40, { steps: 5 });
    await page.mouse.up();
    expect(await node.evaluate(item => item.getAttribute("style"))).toBe(position);
  }
  await expectFits(page, viewport!.width);
  await shot(page, "map");
});

test("supports the searchable keyboard list and a printable capture-only report preview", async ({ page, viewport }) => {
  await render(page);
  const map = page.getByRole("region", { name: "Site graph" });
  const homeNode = map.getByRole("button", { name: "Inspect Home" });
  await homeNode.focus();
  await expect(homeNode).toBeFocused();
  await homeNode.press("Enter");
  await expect(homeNode).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("searchbox", { name: "Search pages" }).fill("contact");
  await page.getByRole("button", { name: "Page list", exact: true }).click();
  await expect(map).toHaveCount(0);
  const list = page.getByRole("region", { name: "Page list" });
  await expect(list.getByRole("button")).toHaveCount(1);
  const contact = list.getByRole("button", { name: "Inspect Contact" });
  await contact.focus();
  await contact.press("Enter");
  const selected = page.getByRole("region", { name: "Page inspector" });
  await expect(selected.getByRole("heading", { name: "Contact" })).toBeVisible();
  await expect(selected).toContainText("Completed");
  await expect(selected).toContainText("Not observed");
  const report = page.getByRole("region", { name: "Monthly website report preview" });
  await expect(report).toContainText("2026-10");
  await expect(report).toContainText("Unavailable");
  await expect(report).not.toContainText("synthetic-fixture");
  await expect(page.locator("#root")).not.toContainText("synthetic staff field not rendered");
  await expect(report.getByText("Sending disabled · capture only", { exact: true })).toBeVisible();
  const capture = report.getByText("Email capture details", { exact: true });
  await capture.click();
  await expect(report).toContainText("Plain text");
  await expect(report).toContainText("HTML source (escaped)");
  await expect(report.getByRole("button", { name: /send|schedule/i })).toHaveCount(0);
  await expect(page.locator("a[href^='mailto:']")).toHaveCount(0);
  await expectFits(page, viewport!.width);
  await shot(page, "report");
  await page.emulateMedia({ media: "print" });
  await expect(report).toBeVisible();
  await expect(capture).not.toBeVisible();
  await expect(page.getByRole("region", { name: "Website workspace" })).not.toBeVisible();
});

test("keeps empty and rejected inputs out of the map and report", async ({ page }) => {
  await render(page, "empty");
  await expect(page.getByText("No pages in this snapshot")).toBeVisible();
  await expect(page.getByText("No client report preview available")).toBeVisible();
  await render(page, "invalid");
  await expect(page.getByRole("alert")).toContainText("Invalid or out-of-scope page URL");
  await expect(page.getByRole("region", { name: "Site graph" })).toHaveCount(0);
  await expect(page.getByText("No client report preview available")).toBeVisible();
  await expect(page.getByText("Email capture details")).toHaveCount(0);
});

test("fits all 120 same-depth nodes and supports inspecting and focusing from search", async ({ page, viewport }) => {
  await render(page, "large");
  const list = page.getByRole("region", { name: "Page list" });
  await expect(list.getByRole("button")).toHaveCount(120);
  await expect(page.getByText(/Large snapshot: use the page list or search/)).toBeVisible();
  await page.getByRole("button", { name: "Graph", exact: true }).click();
  const map = page.getByRole("region", { name: "Site graph" });
  const cards = map.getByRole("button", { name: /^Inspect Catalog page/ });
  await expect(cards).toHaveCount(120);
  await map.getByRole("button", { name: "fit view" }).click();
  await expect.poll(() => map.evaluate(canvas => {
    const bounds = canvas.getBoundingClientRect();
    return [...canvas.querySelectorAll(".ww-node")].filter(node => {
      const rect = node.getBoundingClientRect();
      return rect.width >= 16 && rect.height >= 8 && rect.left >= bounds.left && rect.right <= bounds.right &&
        rect.top >= bounds.top && rect.bottom <= bounds.bottom;
    }).length;
  }), { timeout: 2000 }).toBe(120);
  await expectFits(page, viewport!.width);
  await shot(page, "large-fit");

  const search = page.getByRole("searchbox", { name: "Search pages" });
  await search.fill("120");
  await map.getByRole("button", { name: "Inspect Catalog page 120" }).click();
  const inspector = page.getByRole("region", { name: "Page inspector" });
  await expect(inspector).toContainText("https://studio.example/catalog-120");
  await page.getByRole("checkbox", { name: "Focus on selected page" }).check();
  await search.clear();
  await expect(cards).toHaveCount(2);
  await page.getByRole("button", { name: "Page list", exact: true }).click();
  await expect(list.getByRole("button")).toHaveCount(2);
  await list.getByRole("button", { name: "Inspect Catalog page 119" }).press("Enter");
  await expect(inspector.getByRole("heading", { name: "Catalog page 119" })).toBeVisible();
});

test("explains that search excluding the selected page suspends neighbor focus", async ({ page }) => {
  await render(page);
  const map = page.getByRole("region", { name: "Site graph" });
  const inspector = page.getByRole("region", { name: "Page inspector" });
  await map.getByRole("button", { name: "Inspect Services" }).click();
  const focus = page.getByRole("checkbox", { name: "Focus on selected page" });
  const search = page.getByRole("searchbox", { name: "Search pages" });
  await focus.check();
  await expect(map.getByRole("button", { name: "Inspect Old gallery URL" })).toHaveCount(0);
  await search.fill("Old gallery URL");
  await expect(focus).toBeChecked();
  await expect(inspector.getByRole("heading", { name: "Services" })).toBeVisible();
  await expect(map.getByRole("button", { name: "Inspect Old gallery URL" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Focus paused: search excludes the selected page." })).toBeVisible({ timeout: 2000 });
  await search.clear();
  await expect(map.getByRole("button", { name: "Inspect Old gallery URL" })).toHaveCount(0);
  await expect(page.getByText("Focus paused:", { exact: false })).toHaveCount(0);
  await search.fill("Old gallery URL");
  await map.getByRole("button", { name: "Inspect Old gallery URL" }).click();
  await expect(inspector).toContainText("HTTP 301");
  await expect(inspector.getByText("HTTP redirect target", { exact: true }).locator("xpath=following-sibling::dd[1]"))
    .toHaveText("https://studio.example/services/gallery");
});

test("keeps keyboard focus on the selected graph node when neighbor IDs change", async ({ page }) => {
  await render(page);
  const map = page.getByRole("region", { name: "Site graph" });
  const home = map.getByRole("button", { name: "Inspect Home" });
  await home.focus();
  await page.keyboard.press("Enter");
  await expect(home).toBeFocused(); // Non-focused graph control.
  await page.getByRole("checkbox", { name: "Focus on selected page" }).check();
  const gallery = map.getByRole("button", { name: "Inspect Project gallery" });
  await expect(gallery).toHaveCount(0);
  const services = map.getByRole("button", { name: "Inspect Services" });
  await services.focus();
  await page.keyboard.press("Enter");
  await expect(gallery).toBeVisible();
  await expect(services).toHaveAttribute("aria-pressed", "true");
  await expect(services).toBeFocused({ timeout: 1500 });
});

test("reaches the inspector from an unfiltered 120-page list without scrolling through the rows", async ({ page }) => {
  await render(page, "large");
  const list = page.getByRole("region", { name: "Page list" });
  await expect(list.getByRole("button")).toHaveCount(120);
  const first = list.getByRole("button", { name: "Inspect Catalog page 001" });
  await first.focus();
  await page.keyboard.press("Enter");
  const heading = page.getByRole("region", { name: "Page inspector" }).getByRole("heading", { name: "Catalog page 001" });
  await expect(heading).toBeInViewport({ timeout: 1500 });
});

test("reveals the focused inspector after a neighbor selection expands the list from 2 to 120 rows", async ({ page, viewport }) => {
  await render(page, "focused-large");
  const list = page.getByRole("region", { name: "Page list" });
  const peripheral = list.getByRole("button", { name: "Inspect Catalog page 001", exact: true });
  const central = list.getByRole("button", { name: "Inspect Catalog page 002", exact: true });
  await peripheral.click();
  await page.getByRole("checkbox", { name: "Focus on selected page" }).check();
  await expect(list.getByRole("button")).toHaveCount(2);
  const inspector = page.getByRole("region", { name: "Page inspector" });
  // The browser must focus the new evidence, even if scroll anchoring would
  // make the eventual heading visible after focusing the previous evidence.
  await inspector.evaluate(element => element.addEventListener("focus", () => {
    element.setAttribute("data-heading-at-focus", element.querySelector("h2")?.textContent ?? "");
  }, { once: true }));
  await central.click();
  await expect(list.getByRole("button")).toHaveCount(120);
  await expect(central).toHaveAttribute("aria-pressed", "true");
  const heading = inspector.getByRole("heading", { name: "Catalog page 002", exact: true });
  await expect(inspector).toBeFocused();
  await expect(heading).toBeInViewport({ timeout: 1500 });
  await expect(inspector).toHaveAttribute("data-heading-at-focus", "Catalog page 002", { timeout: 1500 });

  // Activating an already-selected row must still return to its inspector.
  await central.press("Enter");
  await expect(inspector).toBeFocused();
  await expect(heading).toBeInViewport({ timeout: 1500 });
  await expectFits(page, viewport!.width);
  if (process.env.CI_SHOTS) await page.screenshot({ path: join(process.env.CI_SHOTS, `worker-website-focus-expansion-${test.info().project.name}.png`) });
});
