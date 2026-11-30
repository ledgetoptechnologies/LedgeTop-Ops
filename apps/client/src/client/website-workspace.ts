export const websiteEdgeKinds = ["hierarchy", "hyperlink", "redirect", "canonical"] as const;
export type WebsiteEdgeKind = typeof websiteEdgeKinds[number];
type Placement = "global" | "content";
type Recommendation = {
  title: string;
  priority: "low" | "medium" | "high";
  state: "proposed" | "approved" | "completed";
  ownerInput: string;
};

export type WebsitePage = {
  id: string;
  title: string;
  url: string;
  kind: "page" | "external";
  http: { status: number; checkedAt: string; redirectTarget?: string } | null;
  index: { state: "indexed" | "not-indexed" | "unknown"; checkedAt: string; scope: string } | null;
  canonical: { url: string; checkedAt: string } | null;
  recommendations: Recommendation[];
};

type WebsiteEdge = { source: string; target: string } & (
  { kind: "hierarchy"; checkedAt: null }
  | { kind: "hyperlink"; checkedAt: string; placement: Placement }
  | { kind: "redirect" | "canonical"; checkedAt: string }
);

type WebsiteSnapshot = {
  site: { name: string; origin: string };
  sourceRevision: string;
  checkedAt: string;
  pages: WebsitePage[];
  edges: WebsiteEdge[];
};

type ParseResult = { ok: true; snapshot: WebsiteSnapshot } | { ok: false; error: string };
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max && value.trim().length > 0;
const id = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
const missing = (value: unknown) => value === null || value === undefined;
const redirectStatuses = new Set([300, 301, 302, 303, 307, 308]);

function timestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Only public, path-only references. Queries, fragments and credential-bearing URL forms are out of scope. */
export function publicWebsiteUrl(value: unknown): URL | null {
  if (!text(value, 2048) || !/^https?:\/\/[^/@?#]+(?:\/|$)/i.test(value) || /[\s\u0000-\u001f\u007f\\?#]/.test(value)) return null;
  try {
    const url = new URL(value);
    const rawPath = value.replace(/^https?:\/\/[^/]+/i, "");
    const path = decodeURIComponent(rawPath);
    if (url.username || url.password || /[%@?#\\\u0000-\u001f\u007f]/.test(path)
      || /(?:^|[\/;])(?:[\w-]*(?:token|secret|signature|credential)|password|api[-_]?key|auth|session(?:id)?)(?:[\/;=]|$)/i.test(path)) return null;
    return url;
  } catch {
    return null;
  }
}

function pathHierarchy(pages: WebsitePage[]): WebsiteEdge[] {
  const paths = new Map<string, string | null>();
  const pathOf = (page: WebsitePage) => new URL(page.url).pathname.replace(/\/+$/, "");
  const internal = pages.filter(page => page.kind === "page");
  for (const page of internal) {
    const path = pathOf(page);
    paths.set(path, paths.has(path) ? null : page.id);
  }
  const edges: WebsiteEdge[] = [];
  for (const page of internal) {
    let path = pathOf(page);
    while (path) {
      path = path.slice(0, path.lastIndexOf("/"));
      const parent = paths.get(path);
      if (parent) {
        edges.push({ kind: "hierarchy", source: parent, target: page.id, checkedAt: null });
        break;
      }
    }
  }
  return edges;
}

export function parseWebsiteSnapshot(value: unknown): ParseResult {
  const fail = (error: string): ParseResult => ({ ok: false, error });
  if (!record(value) || !record(value.site) || !text(value.site.name, 120)) return fail("Missing website identity.");
  const siteUrl = publicWebsiteUrl(value.site.origin);
  if (!siteUrl || siteUrl.pathname !== "/") return fail("Invalid website origin URL.");
  if (!text(value.sourceRevision, 160)) return fail("Missing source revision.");
  if (!timestamp(value.checkedAt)) return fail("Invalid snapshot checkedAt (expected UTC timestamp).");
  const checkedAt = value.checkedAt;
  const dated = (date: unknown): date is string => timestamp(date) && Date.parse(date) <= Date.parse(checkedAt);
  if (!Array.isArray(value.pages) || !Array.isArray(value.edges)) return fail("Missing page or edge array.");
  if (value.pages.length > 120 || value.edges.length > 1200) return fail("Snapshot exceeds the page or edge limit.");

  const pages = new Map<string, WebsitePage>();
  const urls = new Set<string>();
  for (const item of value.pages) {
    if (!record(item) || !id(item.id) || !text(item.title, 160)) return fail("Invalid page ID or title.");
    const kind = item.kind ?? "page";
    if (kind !== "page" && kind !== "external") return fail("Invalid page type.");
    const url = publicWebsiteUrl(item.url);
    if (!url || (url.origin === siteUrl.origin) !== (kind === "page")) return fail("Invalid or out-of-scope page URL.");
    if (pages.has(item.id)) return fail("Duplicate page ID.");
    if (urls.has(url.href)) return fail("Duplicate page URL.");
    const page: WebsitePage = { id: item.id, title: item.title, kind, url: url.href, http: null, index: null, canonical: null, recommendations: [] };
    if (!missing(item.http)) {
      const http = item.http;
      if (!record(http) || typeof http.status !== "number" || !Number.isInteger(http.status) || http.status < 100 || http.status > 599
        || !dated(http.checkedAt)) return fail("Invalid dated HTTP observation.");
      page.http = { status: http.status, checkedAt: http.checkedAt };
      if (http.redirectTarget !== undefined) {
        const target = publicWebsiteUrl(http.redirectTarget);
        if (!target || !redirectStatuses.has(http.status)) return fail("Invalid HTTP redirect target observation.");
        page.http.redirectTarget = target.href;
      }
    }
    if (!missing(item.index)) {
      const index = item.index;
      if (!record(index) || !text(index.state, 100) || !text(index.scope, 160) || !dated(index.checkedAt)) return fail("Invalid dated index observation or scope.");
      const state = index.state === "indexed" || index.state === "not-indexed" ? index.state : "unknown";
      page.index = { state, scope: index.scope, checkedAt: index.checkedAt };
    }
    if (!missing(item.canonical)) {
      const canonical = item.canonical;
      if (!record(canonical) || !dated(canonical.checkedAt)) return fail("Invalid dated canonical observation.");
      const target = publicWebsiteUrl(canonical.url);
      if (!target) return fail("Invalid canonical URL.");
      page.canonical = { url: target.href, checkedAt: canonical.checkedAt };
    }
    const recommendations = item.recommendations ?? [];
    if (!Array.isArray(recommendations) || recommendations.length > 12) return fail("Invalid recommendation list or limit.");
    for (const rec of recommendations) {
      if (!record(rec) || !text(rec.title, 500) || !text(rec.ownerInput, 500)
        || (rec.priority !== "low" && rec.priority !== "medium" && rec.priority !== "high")
        || (rec.state !== "proposed" && rec.state !== "approved" && rec.state !== "completed")) return fail("Invalid recommendation or required owner information.");
      page.recommendations.push({ title: rec.title, ownerInput: rec.ownerInput, priority: rec.priority, state: rec.state });
    }
    pages.set(page.id, page);
    urls.add(page.url);
  }

  const edges = new Map<string, WebsiteEdge>();
  const externalEvidence = new Set<string>();

  for (const item of value.edges) {
    if (!record(item) || !id(item.source) || !id(item.target)) return fail("Invalid edge endpoints.");
    const source = pages.get(item.source), target = pages.get(item.target);
    if (!source || !target) return fail("Dangling edge endpoint.");
    if (source.kind === "external" && target.kind === "external") return fail("Edge must reference this website.");
    const kind = item.kind;
    if (kind !== "hyperlink" && kind !== "canonical" && kind !== "redirect") return fail("Invalid observed edge type.");
    if (!dated(item.checkedAt)) return fail("Invalid edge observation date.");
    const relation = { source: source.id, target: target.id, checkedAt: item.checkedAt };
    let edge: WebsiteEdge;
    if (kind === "hyperlink") {
      const placement = item.placement ?? "content";
      if (placement !== "global" && placement !== "content") return fail("Invalid hyperlink placement.");
      edge = { ...relation, kind, placement };
    } else {
      if (kind === "canonical" && (source.canonical?.url !== target.url || source.canonical.checkedAt !== item.checkedAt)) return fail("Canonical edge has no matching dated observation.");
      // Each edge is one captured hop, backed by the source's single dated HTTP response.
      if (kind === "redirect" && (!source.http || !redirectStatuses.has(source.http.status)
        || source.http.checkedAt !== item.checkedAt || source.http.redirectTarget !== target.url)) {
        return fail("Redirect edge has no matching dated HTTP target observation.");
      }
      edge = { ...relation, kind };
    }
    const key = `${kind}:${source.id}:${target.id}`;
    const prior = edges.get(key);
    // Keep one edge per type/direction. A captured body link survives hiding global navigation.
    const preferPrior = prior?.kind === "hyperlink" && edge.kind === "hyperlink" && prior.placement !== edge.placement
      ? prior.placement === "content" : prior && Date.parse(prior.checkedAt!) >= Date.parse(edge.checkedAt!);
    if (!preferPrior) edges.set(key, edge);
    if (source.kind === "external") externalEvidence.add(source.id);
    if (target.kind === "external") externalEvidence.add(target.id);
  }
  const pageList = [...pages.values()];
  if (pageList.some(page => page.kind === "external" && !externalEvidence.has(page.id))) return fail("External reference lacks captured relationship evidence.");
  return { ok: true, snapshot: { site: { name: value.site.name, origin: siteUrl.origin }, sourceRevision: value.sourceRevision, checkedAt,
    pages: pageList, edges: [...pathHierarchy(pageList), ...edges.values()] } };
}

export function projectWebsiteGraph(snapshot: WebsiteSnapshot, options: {
  selectedId: string | undefined; focused: boolean; kinds: readonly WebsiteEdgeKind[]; showGlobal: boolean; query: string;
}) {
  const { selectedId, focused, kinds, showGlobal } = options;
  const query = options.query.trim().toLowerCase();
  const matching = snapshot.pages.filter(page => !query || `${page.title}\n${page.url}`.toLowerCase().includes(query));
  const selected = matching.find(page => page.id === selectedId);
  const edges = snapshot.edges.filter(edge => kinds.includes(edge.kind) && (showGlobal || edge.kind !== "hyperlink" || edge.placement !== "global"));
  const neighbors = new Set<string>();
  if (focused && selected) {
    neighbors.add(selected.id);
    for (const edge of edges) {
      if (edge.source === selected.id) neighbors.add(edge.target);
      if (edge.target === selected.id) neighbors.add(edge.source);
    }
  }
  const pages = matching.filter(page => !neighbors.size || neighbors.has(page.id));
  const visible = new Set(pages.map(page => page.id));
  const links = { incoming: 0, outgoing: 0 };
  for (const edge of snapshot.edges) {
    if (edge.kind !== "hyperlink") continue;
    if (edge.source === selectedId) links.outgoing++;
    if (edge.target === selectedId) links.incoming++;
  }
  const focusPaused = focused && !!query && selectedId !== undefined && !selected;
  return { pages, edges: edges.filter(edge => visible.has(edge.source) && visible.has(edge.target)), links, focusPaused };
}
