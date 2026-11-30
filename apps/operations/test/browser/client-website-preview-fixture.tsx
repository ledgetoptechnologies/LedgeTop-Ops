import { createRoot } from "react-dom/client";
import { ClientHub } from "../../src/client/ClientHub";
import type { Permission } from "@ltds/shared";
import "@ltds/ui/styles.css";
import "../../src/client/styles.css";

const source = "project-alpha:primary";
const detailPath = (id: string, sourceId = source) => `/clients/sources/${encodeURIComponent(sourceId)}/business/organizations/${id}`;
const pending = new Map<string, () => void>();
const audit = { reads: [] as string[], blocked: [] as string[], fileReads: [] as string[], settlements: [] as string[] };
const block = (action: string) => () => { audit.blocked.push(action); throw new Error(`Unexpected fixture effect: ${action}`); };
XMLHttpRequest.prototype.send = block("XHR.send");
navigator.sendBeacon = block("beacon");
Storage.prototype.setItem = block("storage.setItem");
Storage.prototype.removeItem = block("storage.removeItem");
Storage.prototype.clear = block("storage.clear");
IDBFactory.prototype.open = block("indexedDB.open");
IDBFactory.prototype.deleteDatabase = block("indexedDB.deleteDatabase");
HTMLFormElement.prototype.submit = block("form.submit");
HTMLFormElement.prototype.requestSubmit = block("form.requestSubmit");
document.addEventListener("submit", event => { event.preventDefault(); audit.blocked.push("form submission"); });

let mode = "valid";
let allowedRead: string | null = null;
window.fetch = async (input, init = {}) => {
  const path = String(input);
  const method = init.method ?? "GET";
  if (method !== "GET" || init.body != null || path !== allowedRead) return block(`${method} ${path}`)();
  allowedRead = null;
  audit.reads.push(path);
  if (mode === "unavailable") return Response.json({ error: "Synthetic workspace unavailable" }, { status: 404 });
  const parts = location.pathname.split("/");
  const id = parts.at(-1)!;
  const loadedSource = parts[2] === "sources" ? decodeURIComponent(parts[3]!) : source;
  return Response.json({
    client: { public_id: mode === "mismatched-root" ? "different-root" : id, kind: "organization", route_kind: "organizations", root_namespace: "business",
      source_id: mode === "missing-source" ? undefined : loadedSource, display_name: `Synthetic client ${id}`,
      detail_path: location.pathname, portal_status: "not_provisioned" },
    contacts: [], accounts: [], projects: [], requests: [], deliveryGrants: [], authenticatedDeliveryGrants: [], viewerGrants: [],
    capabilities: { directory: true, requests: false, delivery: false, viewer: false },
    contextVersion: mode === "missing-context" ? undefined : `context-${id}-${path.split("=").at(-1)}`,
  });
};
const originalText = File.prototype.text;
File.prototype.text = function () {
  audit.fileReads.push(this.name);
  if (!this.name.startsWith("deferred-")) return originalText.call(this);
  const file = this;
  return new Promise((resolve, reject) => pending.set(file.name, () => {
    void originalText.call(file).then(text => { audit.settlements.push(file.name); resolve(text); }, reject);
  }));
};

const root = createRoot(document.getElementById("root")!);
let permissions: Permission[] = ["team.view", "operations.manage"];
let actor = "synthetic-staff-a";
const render = () => root.render(<main className="ops-main" key={actor}><ClientHub mapToken={null} permissions={permissions} /></main>);
function route(path: string) {
  history.pushState({}, "", path);
  allowedRead = permissions.includes("team.view") ? `/api/client-hub${path.slice("/clients".length)}?revision=0` : null;
  dispatchEvent(new PopStateEvent("popstate"));
}
Object.assign(window, { websiteFixture: {
  audit,
  start(initialMode: string, initialPermissions: Permission[], qualified: boolean) {
    mode = initialMode; permissions = initialPermissions;
    route(qualified ? detailPath("root-a") : "/clients/organizations/root-a");
    render();
  },
  route(id: string, sourceId?: string) { route(detailPath(id, sourceId)); },
  refresh() { allowedRead = `/api/client-hub${location.pathname.slice("/clients".length)}?revision=1`; },
  permissions(next: Permission[]) { permissions = next; render(); },
  actor() { actor = "synthetic-staff-b"; allowedRead = `/api/client-hub${location.pathname.slice("/clients".length)}?revision=0`; render(); },
  settle(name: string) { const release = pending.get(name); if (!release) throw new Error(`Read is not pending: ${name}`); pending.delete(name); release(); },
} });
