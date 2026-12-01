import { describe, expect, it } from "vitest";
import { parseWebsiteSnapshot, projectWebsiteGraph } from "../src/client/website-workspace";

const checkedAt = "2026-11-29T20:15:00Z";
const base = {
  site: { name: "Example Studio", origin: "https://studio.example" }, sourceRevision: "synthetic:1", checkedAt,
  pages: [
    { id: "home", title: "Home", url: "https://studio.example/", http: { status: 200, checkedAt }, index: { state: "indexed", checkedAt, scope: "Synthetic URL inspection" } },
    { id: "work", title: "Work", url: "https://studio.example/work", index: { state: "pending", checkedAt, scope: "Synthetic URL inspection" },
      canonical: { url: "https://studio.example/", checkedAt }, recommendations: [{ title: "Review target", priority: "high", state: "proposed", ownerInput: "Confirm preferred URL" }] },
    { id: "alias", title: "Alias", url: "https://studio.example/work/old", http: { status: 301, checkedAt, redirectTarget: "https://studio.example/work" } },
    { id: "outside", title: "Directory", url: "https://directory.example/studio", kind: "external" },
  ],
  edges: [
    { kind: "hyperlink", source: "home", target: "work", checkedAt, placement: "global" },
    { kind: "hyperlink", source: "home", target: "work", checkedAt, placement: "global" },
    { kind: "hyperlink", source: "outside", target: "home", checkedAt },
    { kind: "canonical", source: "work", target: "home", checkedAt },
    { kind: "redirect", source: "alias", target: "work", checkedAt },
  ],
};

describe("website snapshot", () => {
  it("separates URL inference, captured relations and unknown observations", () => {
    const parsed = parseWebsiteSnapshot(base);
    expect(parsed).toMatchObject({ ok: true, snapshot: { checkedAt, sourceRevision: "synthetic:1", pages: [
      { index: { state: "indexed", scope: "Synthetic URL inspection", checkedAt } },
      { http: null, index: { state: "unknown", checkedAt }, canonical: { url: "https://studio.example/", checkedAt } },
      { index: null }, { kind: "external" },
    ] } });
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.snapshot.edges).toHaveLength(6);
    expect(parsed.snapshot.edges).toContainEqual(expect.objectContaining({ kind: "hierarchy", source: "work", target: "alias", checkedAt: null }));
    expect(parsed.snapshot.edges).toContainEqual(expect.objectContaining({ kind: "hyperlink", source: "home", target: "work", checkedAt, placement: "global" }));
    expect(parsed.snapshot.pages[1]?.recommendations[0]).toMatchObject({ priority: "high", state: "proposed", ownerInput: "Confirm preferred URL" });
  });

  it.each(["javascript:alert(1)", "data:text/html,hello", "//studio.example/", "https://user:secret@studio.example/", "https://@studio.example/",
    "https://studio.example/?%74oken=value", "https://studio.example/#access_token=secret", "https://studio.example/%2574oken/secret",
    "https://studio.example\\@directory.example/work"])("rejects unsafe page and canonical URL %s", url => {
    expect(parseWebsiteSnapshot({ ...base, pages: [{ ...base.pages[0], url }], edges: [] })).toMatchObject({ ok: false, error: expect.stringMatching(/URL/i) });
    expect(parseWebsiteSnapshot({ ...base, pages: [{ ...base.pages[0], canonical: { url, checkedAt } }], edges: [] })).toMatchObject({ ok: false });
  });

  it.each([
    [{ pages: [...base.pages, { ...base.pages[0], url: "https://studio.example/duplicate" }] }, /duplicate.*id/i],
    [{ pages: [...base.pages, { ...base.pages[0], id: "duplicate-url" }] }, /duplicate.*url/i],
    [{ edges: [{ ...base.edges[0], target: "missing" }] }, /dangling/i],
    [{ edges: [{ ...base.edges[0], kind: "hierarchy" }] }, /edge type/i],
    [{ edges: [{ ...base.edges[4], source: "home" }] }, /redirect/i],
    [{ edges: [{ ...base.edges[3], target: "alias" }] }, /canonical/i],
    [{ edges: [] }, /external/i],
    [{ pages: Array(121).fill(base.pages[0]) }, /limit/i],
    [{ edges: Array(1201).fill(base.edges[0]) }, /limit/i],
    [{ checkedAt: "2026-02-30T12:00:00Z" }, /checkedAt/i],
    [{ pages: [{ ...base.pages[1], recommendations: [{ title: "Review target", priority: "high", state: "approved" }] }], edges: [] }, /owner/i],
  ])("rejects malformed or unsubstantiated snapshots %#", (patch, error) => {
    expect(parseWebsiteSnapshot({ ...base, ...patch })).toMatchObject({ ok: false, error: expect.stringMatching(error) });
  });

  it.each([
    ["missing target", { status: 301, checkedAt }, {}],
    ["different endpoint", { status: 301, checkedAt, redirectTarget: "https://studio.example/" }, {}],
    ["non-redirect status", { status: 200, checkedAt, redirectTarget: "https://studio.example/work" }, {}],
    ["not modified response", { status: 304, checkedAt, redirectTarget: "https://studio.example/work" }, {}],
    ["unsafe target", { status: 301, checkedAt, redirectTarget: "https://studio.example/work?token=redacted" }, {}],
    ["stale edge date", base.pages[2]!.http, { checkedAt: "2026-11-29T19:00:00Z" }],
    ["future observation", { status: 301, checkedAt: "2026-11-30T00:00:00Z", redirectTarget: "https://studio.example/work" }, {}],
  ])("rejects redirect evidence with %s", (_name, http, edgePatch) => {
    const pages = base.pages.map(page => page.id === "alias" ? { ...page, http } : page);
    const edges = base.edges.map(edge => edge.kind === "redirect" ? { ...edge, ...edgePatch } : edge);
    expect(parseWebsiteSnapshot({ ...base, pages, edges })).toMatchObject({ ok: false, error: expect.stringMatching(/redirect|HTTP/i) });
  });

  it("preserves separately evidenced redirect hops and refuses competing or collapsed edges", () => {
    const pages = base.pages.map(page => page.id === "work"
      ? { ...page, http: { status: 307, checkedAt, redirectTarget: "https://STUDIO.example:443" } } : page);
    const edges = [...base.edges, { kind: "redirect", source: "work", target: "home", checkedAt }];
    const parsed = parseWebsiteSnapshot({ ...base, pages, edges });
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.snapshot.pages.find(page => page.id === "work")?.http?.redirectTarget).toBe("https://studio.example/");
    expect(parsed.snapshot.edges.filter(edge => edge.kind === "redirect")).toEqual(edges.filter(edge => edge.kind === "redirect"));
    const collapsed = { kind: "redirect", source: "alias", target: "home", checkedAt };
    expect(parseWebsiteSnapshot({ ...base, pages, edges: [...edges, collapsed] })).toMatchObject({ ok: false, error: expect.stringMatching(/redirect/i) });
    expect(parseWebsiteSnapshot({ ...base, pages, edges: [...edges.filter(edge => edge.source !== "alias"), collapsed] })).toMatchObject({ ok: false, error: expect.stringMatching(/redirect/i) });
  });

  it("filters focused neighbors by enabled types without changing unique captured link counts", () => {
    const parsed = parseWebsiteSnapshot(base);
    expect(parsed).toMatchObject({ ok: true });
    if (!parsed.ok) throw new Error(parsed.error);
    const graph = projectWebsiteGraph(parsed.snapshot, { selectedId: "home", focused: true, kinds: ["hyperlink"], showGlobal: true, query: "" });
    expect(graph.pages.map(page => page.id)).toEqual(["outside", "home", "work"]);
    expect(graph.edges.map(edge => edge.kind)).toEqual(["hierarchy", "hyperlink", "hyperlink"]);
    expect(graph.links).toEqual({ incoming: 1, outgoing: 1 });
    const quiet = projectWebsiteGraph(parsed.snapshot, { selectedId: "home", focused: true, kinds: ["hyperlink"], showGlobal: false, query: "" });
    expect(quiet.pages.map(page => page.id)).toEqual(["outside", "home"]);
    expect(quiet.links).toEqual(graph.links);
    const results = projectWebsiteGraph(parsed.snapshot, { selectedId: "home", focused: true, kinds: ["hierarchy"], showGlobal: true, query: "Old" });
    expect(results.pages.map(page => page.id)).toEqual(["alias"]);
    expect(results.edges).toEqual([]);
  });

  it("uses only observed ancestors and shows no overlays by default", () => {
    const parsed = parseWebsiteSnapshot({ ...base, pages: [base.pages[1], base.pages[2], {
      id: "orphan", title: "Case history", url: "https://studio.example/unrecorded/case-history",
    }, {
      id: "nested", title: "Deep work", url: "https://studio.example/work/unrecorded/deep",
    }], edges: [base.edges[4]] });
    if (!parsed.ok) throw new Error(parsed.error);
    const options = { focused: false, kinds: [], showGlobal: false, query: "" };
    const overview = projectWebsiteGraph(parsed.snapshot, options);
    expect(overview.pages.map(page => page.id)).toEqual(["orphan", "work"]);
    expect(overview.anchor).toBeUndefined();
    expect(overview.edges).toEqual([]);
    const section = projectWebsiteGraph(parsed.snapshot, { ...options, sectionId: "work" });
    expect(section.pages.map(page => page.id)).toEqual(["work", "alias", "nested"]);
    expect(section.edges.map(edge => [edge.kind, edge.source, edge.target])).toEqual([
      ["hierarchy", "work", "alias"], ["hierarchy", "work", "nested"],
    ]);
  });
});
