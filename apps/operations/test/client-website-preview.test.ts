import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { readWebsitePreviewFile, websitePreviewScope } from "../src/client/ClientWebsitePreview";

const route = { sourceId: "project-alpha:primary", rootNamespace: "business", kind: "organizations", publicId: "root-a" } as const;
const root = { source_id: route.sourceId, root_namespace: route.rootNamespace, kind: "organization", route_kind: route.kind, public_id: route.publicId } as const;
const active = () => true;
const file = (text: string) => new File([text], "synthetic.json");

describe("local website preview admission", () => {
  it("keys the preview by the full loaded source root and context, not labels", () => {
    expect(JSON.parse(websitePreviewScope(route, root, "context-a")!)).toEqual([route.sourceId, "business", "organization", "root-a", "context-a"]);
    expect(websitePreviewScope(route, root, "context-b")).not.toBe(websitePreviewScope(route, root, "context-a"));
    for (const candidate of [{ ...root, public_id: "root-b" }, { ...root, source_id: "project-alpha:secondary" },
      { ...root, root_namespace: "portal" }, { ...root, kind: "standalone_client" }, { ...root, route_kind: "standalone" }] as const) {
      expect(websitePreviewScope(route, candidate, "context-a")).toBeNull();
    }
    for (const version of [" ", undefined, 42]) expect(websitePreviewScope(route, root, version)).toBeNull();
    expect(websitePreviewScope({ ...route, sourceId: undefined }, root, "context-a")).toBeNull();
  });

  it("caps before reading, handles unreadable/invalid JSON and discards a stale settlement", async () => {
    const text = vi.fn(() => Promise.resolve("{}"));
    expect(await readWebsitePreviewFile("snapshot", { size: 1024 * 1024 + 1, text }, active)).toEqual({ status: "error", message: expect.stringContaining("1 MiB") });
    expect(text).not.toHaveBeenCalled();
    expect(await readWebsitePreviewFile("snapshot", { size: 1, text: async () => { throw new Error("private failure detail"); } }, active))
      .toEqual({ status: "error", message: "Could not read the selected file." });
    expect(await readWebsitePreviewFile("snapshot", file("{"), active)).toEqual({ status: "error", message: expect.stringContaining("valid JSON") });
    let live = true;
    const pending = readWebsitePreviewFile("snapshot", { size: 1, text: async () => { live = false; return "{}"; } }, () => live);
    expect(await pending).toBeNull();
    const snapshot = { site: { name: "Example site", origin: "https://studio.example" }, sourceRevision: "synthetic", checkedAt: "2026-11-29T19:30:00Z", pages: [], edges: [] };
    expect(await readWebsitePreviewFile("snapshot", file(JSON.stringify(snapshot)), active)).toEqual({ status: "ready", value: snapshot });
    expect(await readWebsitePreviewFile("report", file(JSON.stringify(snapshot)), active)).toEqual({ status: "error", message: expect.stringContaining("client-published") });
  });

  it("keeps the real ClientHub surface within the actor-keyed provider", () => {
    const source = readFileSync(new URL("../src/client/OperationsApp.tsx", import.meta.url), "utf8");
    expect(source).toMatch(/<ClientOnboardingDialogProvider key=\{session\.user\.id\} actorId=\{session\.user\.id\}>((?!<\/ClientOnboardingDialogProvider>)[\s\S])*?<ClientHubSurface session=\{session\} \/>/);
  });
});
