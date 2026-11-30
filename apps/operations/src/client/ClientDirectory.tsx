import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Card, EmptyState, Skeleton, StatusPill } from "@ltds/ui";
import { api, ApiError } from "./api";
import { sourceDisplayName } from "./source-label";
import { NativeDirectoryProfileCreate } from "./NativeDirectoryProfileEditor";

export type ClientKind = "organization" | "standalone_client";
export type ClientRootNamespace = "business" | "portal" | "account" | "review";
export interface ClientSummary {
  workspace_id: string | null;
  kind: ClientKind;
  route_kind: "organizations" | "standalone";
  public_id: string;
  display_name: string;
  status: string;
  portal_status: string;
  account_count: number;
  project_count: number;
  request_count: number;
  contact_count?: number;
  contacts?: unknown[];
  detail_path?: string;
  source_id?: string;
  source_name?: string;
  root_namespace?: ClientRootNamespace;
  pa_public_id?: string | null;
  business_party_id?: string | null;
  business_party_name?: string | null;
  business_party_member_count?: number;
  meaningful_activity_at?: string | null;
  portal_access_state?: "active" | "revoked";
  /** The business contact a search matched, when the match was a person. */
  matched_contact?: string | null;
}
export interface ClientHubCapabilities {
  directory: boolean;
  requests: boolean;
  delivery: boolean;
  viewer: boolean;
}
interface DirectoryResponse {
  clients: ClientSummary[];
  sources?: Array<{ source_id: string; display_name: string }>;
  nextCursor?: string | null;
  indexUpdatedAt?: string | null;
  activityAsOf?: string;
  activityCoverage?: "project_alpha_business_records";
  searchCapabilities?: { businessContacts: boolean; portalContacts: boolean; portalContactMinimumQueryLength?: number };
  capabilities: ClientHubCapabilities;
}
interface DirectoryQuery { q: string; kind: ClientKind | "all"; source: string; sort: "recent" | "name" }
const FILTERS: Array<{ kind: DirectoryQuery["kind"]; label: string }> = [
  { kind: "all", label: "All" },
  { kind: "organization", label: "Organizations" },
  { kind: "standalone_client", label: "Individual Clients" },
];

// Notification links use ?source=inquiries to land on the general-request queue. It's that queue's marker, not a
// client source, so the directory lists every source for it.
const INQUIRIES_MARKER = "inquiries";

function readQuery(search = location.search): DirectoryQuery {
  const parameters = new URLSearchParams(search), kind = parameters.get("kind"), source = parameters.get("source");
  return { q: (parameters.get("q") || "").trim(),
    kind: kind === "organization" || kind === "standalone_client" ? kind : "all", source: source && source !== INQUIRIES_MARKER ? source : "",
    sort: parameters.get("sort") === "name" ? "name" : "recent" };
}

function queryString(query: DirectoryQuery): string {
  const parameters = new URLSearchParams();
  if (query.q) parameters.set("q", query.q);
  if (query.kind !== "all") parameters.set("kind", query.kind);
  if (query.source) parameters.set("source", query.source);
  if (query.sort === "name") parameters.set("sort", query.sort);
  const value = parameters.toString();
  return value ? `?${value}` : "";
}

export function clientDirectoryReturnPath(): string {
  return `/clients${queryString(readQuery())}`;
}

function detailPath(client: ClientSummary, query: DirectoryQuery): string {
  const sourcePath = client.source_id ? `sources/${encodeURIComponent(client.source_id)}/${client.root_namespace ? `${client.root_namespace}/` : ""}` : "";
  const fallback = `/clients/${sourcePath}${client.route_kind}/${encodeURIComponent(client.public_id)}`;
  let pathname = fallback;
  if (client.detail_path) {
    try {
      const candidate = new URL(client.detail_path, location.origin);
      if (candidate.origin === location.origin && candidate.pathname.startsWith("/clients/"))
        pathname = candidate.pathname;
    } catch { /* Fall back to the existing, encoded client route. */ }
  }
  return `${pathname}${queryString(query)}`;
}

function clientKey(client: ClientSummary): string {
  if (client.business_party_id) return JSON.stringify(["party", client.business_party_id]);
  return JSON.stringify([client.source_id || "", client.root_namespace || "", client.kind, client.public_id]);
}

function number(value: number): string {
  return Number.isFinite(value) ? value.toLocaleString() : "0";
}

function refreshedTime(value: string | null | undefined): string | null {
  if (!value) return null;
  // Database UTC timestamps may omit the ISO separator and timezone.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? `${value.replace(" ", "T")}Z` : value;
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Accept explicit ISO instants or database UTC timestamps, never guessed locale dates. */
export function businessTimestamp(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const sql = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,3})?$/.test(value);
  const normalized = sql ? `${value.replace(" ", "T")}Z` : value;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(normalized);
  if (!match || match[0] !== normalized || Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59) return null;
  const calendar = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (!Number.isFinite(calendar.valueOf()) || calendar.toISOString().slice(0, 10) !== `${match[1]}-${match[2]}-${match[3]}`) return null;
  const date = new Date(normalized);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}
function ClientBusinessUpdate({ value, asOf }: { value?: string | null; asOf: string | null }) {
  const timestamp = businessTimestamp(value), observedAt = businessTimestamp(asOf);
  const verified = timestamp && (asOf === null || (observedAt && timestamp <= observedAt)) ? timestamp : null;
  return <dl className="client-directory-update"><dt>Last business update</dt><dd>{verified
    ? <time dateTime={verified}>{new Date(verified).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time>
    : value === null || value === undefined ? "No business update recorded" : "Business update unavailable"}</dd></dl>;
}

function statusTone(status: string): "neutral" | "success" | "warning" | "danger" {
  return status === "active" ? "success" : ["blocked", "revoked", "closed"].includes(status)
    ? "danger" : status === "suspended" ? "warning" : "neutral";
}

export function clientPortalStatus(client: ClientSummary): { label: string; tone: "neutral" | "success" | "warning" | "danger"; description?: string } {
  if (client.root_namespace === "review") return { label: "Reviewed record", tone: "neutral",
    description: "This Project Alpha record is available for staff review only. It does not create portal, workspace, delivery, or public-link access." };
  const isProjectAlphaBusiness = client.root_namespace === "business" && client.source_id?.startsWith("project-alpha:");
  const unlinkedProjectAlphaWorkspace = {
    label: "Portal workspace not linked", tone: "warning" as const,
    description: "No exact source-owned portal workspace is linked to this Project Alpha client. Eligible Project Alpha clients are provisioned automatically; no manual invitation is needed. Check Project Alpha synchronization status.",
  };
  if (client.portal_access_state === "revoked")
    return { label: "Portal access revoked", tone: "danger" as const,
      description: "An administrator disabled this client's portal root. Workspace records and sharing history are preserved for a controlled restore." };
  if (client.portal_status === "not_supported" && isProjectAlphaBusiness)
    return unlinkedProjectAlphaWorkspace;
  if (client.portal_status === "not_supported")
    return { label: "Portal unavailable for this source", tone: "neutral" as const };
  if (client.portal_status === "mapping_conflict")
    return { label: "Portal link needs review", tone: "warning" as const };
  if (client.root_namespace === "business" && !client.pa_public_id && !client.workspace_id)
    return { label: "Client ID sync incomplete", tone: "warning" as const,
      description: "Operations has not received an exact Project Alpha client identifier yet. Refresh the Project Alpha business sync." };
  if (client.portal_status === "mapping_unavailable" && isProjectAlphaBusiness)
    return unlinkedProjectAlphaWorkspace;
  if (client.portal_status === "mapping_unavailable")
    return { label: "Workspace sync pending", tone: "warning" as const,
      description: "Project Alpha synced this client, but its automatic portal workspace has not reached Client Delivery yet. No approval is required." };
  if (client.portal_status === "projection_pending")
    return { label: "Workspace update processing", tone: "warning" as const,
      description: "Client Delivery received this workspace update and is validating it before activation." };
  if (client.portal_status === "not_provisioned" && isProjectAlphaBusiness)
    return unlinkedProjectAlphaWorkspace;
  if (client.portal_status === "no_sign_in")
    return { label: "No portal sign-in", tone: "warning" as const,
      description: "Project Alpha has no portal login for this client yet, so nobody can open shared work. The Portal access card on the client in Project Alpha shows why." };
  return { label: client.portal_status === "active" ? "Portal ready"
    : client.portal_status === "not_provisioned" ? "Portal not set up" : client.portal_status.replaceAll("_", " "),
    tone: statusTone(client.portal_status) };
}

function ClientPortalStatusPill({ client }: { client: ClientSummary }) {
  const portal = clientPortalStatus(client);
  return <span className="client-directory-portal-state"
    aria-label={portal.description ? `${portal.label}. ${portal.description}` : portal.label}
    title={portal.description}><StatusPill tone={portal.tone}>{portal.label}</StatusPill>
    {portal.description && <small>{portal.description}</small>}</span>;
}

export function ClientDirectory({ nativeDirectoryProfileWrites = false }: { nativeDirectoryProfileWrites?: boolean }) {
  const [query, setQuery] = useState(readQuery);
  const [draft, setDraft] = useState(query.q);
  const [clients, setClients] = useState<ClientSummary[]>([]);
  const [sources, setSources] = useState<NonNullable<DirectoryResponse["sources"]>>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [indexUpdatedAt, setIndexUpdatedAt] = useState<string | null>(null);
  const [activityAsOf, setActivityAsOf] = useState<string | null>(null);
  const [searchCapabilities, setSearchCapabilities] = useState({ businessContacts: true, portalContacts: false,
    portalContactMinimumQueryLength: 3 });
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState<"initial" | "more" | null>("initial");
  const [error, setError] = useState("");
  const [staleCursor, setStaleCursor] = useState(false);
  const failedCursor = useRef<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const requestNumber = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);

  const load = useCallback(async (selection: DirectoryQuery, cursor: string | null) => {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const request = ++requestNumber.current;
    setLoading(cursor ? "more" : "initial");
    setError("");
    setStaleCursor(false);
    if (!cursor) { setClients([]); setNextCursor(null); setIndexUpdatedAt(null); setActivityAsOf(null); setLoaded(false); }
    const parameters = new URLSearchParams(queryString(selection));
    parameters.set("limit", "24");
    parameters.set("sort", selection.sort);
    if (cursor) parameters.set("cursor", cursor);
    try {
      const result = await api<DirectoryResponse>(`/api/client-hub?${parameters}`, { signal: abort.signal });
      if (abort.signal.aborted || request !== requestNumber.current) return;
      if (!result.capabilities.directory) throw new ApiError("Client-directory access is no longer available for your account.", 403, {});
      setClients(previous => {
        const combined = new Map((cursor ? previous : []).map(client => [clientKey(client), client]));
        for (const client of result.clients) combined.set(clientKey(client), client);
        return [...combined.values()];
      });
      setNextCursor(result.nextCursor || null);
      setSources(result.sources || []);
      setIndexUpdatedAt(refreshedTime(result.indexUpdatedAt));
      setActivityAsOf(result.activityAsOf ?? null);
      const portalMinimum = result.searchCapabilities?.portalContactMinimumQueryLength;
      setSearchCapabilities({ businessContacts: result.searchCapabilities?.businessContacts ?? true,
        portalContacts: result.searchCapabilities?.portalContacts === true,
        portalContactMinimumQueryLength: Number.isSafeInteger(portalMinimum) && portalMinimum! >= 1 && portalMinimum! <= 200
          ? portalMinimum! : 3 });
      setLoaded(true);
      failedCursor.current = null;
    } catch (caught) {
      if (abort.signal.aborted || request !== requestNumber.current) return;
      const contextChanged = caught instanceof ApiError && caught.status === 409;
      if (caught instanceof ApiError && [401, 403, 404, 409].includes(caught.status)) {
        setClients([]); setSources([]); setNextCursor(null); setIndexUpdatedAt(null); setActivityAsOf(null); setLoaded(false);
        cursor = null;
      }
      const stale = contextChanged;
      failedCursor.current = stale ? null : cursor;
      setStaleCursor(stale);
      setError(caught instanceof Error ? caught.message : "The client directory could not be loaded.");
    } finally {
      if (!abort.signal.aborted && request === requestNumber.current) setLoading(null);
    }
  }, []);

  useEffect(() => {
    void load(query, null);
    return () => { controller.current?.abort(); requestNumber.current += 1; };
  }, [query.q, query.kind, query.source, query.sort, load]);
  useEffect(() => {
    const restore = () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
      const restored = readQuery();
      setQuery(restored);
      setDraft(restored.q);
    };
    addEventListener("popstate", restore);
    return () => removeEventListener("popstate", restore);
  }, []);

  const changeQuery = useCallback((selection: DirectoryQuery, historyMode: "push" | "replace" = "push") => {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const normalized = { ...selection, q: selection.q.trim() };
    const href = `/clients${queryString(normalized)}`;
    if (`${location.pathname}${location.search}` !== href)
      history[historyMode === "replace" ? "replaceState" : "pushState"](history.state, "", href);
    // Mid-composition (IME) text is not a search yet: keep the field as typed.
    if (!composingRef.current) setDraft(normalized.q);
    setQuery(normalized);
  }, []);
  useEffect(() => {
    if (composing || draft.trim() === query.q) return;
    searchTimer.current = setTimeout(() => {
      searchTimer.current = null;
      changeQuery({ ...query, q: draft }, "replace");
    }, 250);
    return () => {
      if (searchTimer.current) clearTimeout(searchTimer.current);
      searchTimer.current = null;
    };
  }, [draft, query, changeQuery, composing]);
  const search = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!composingRef.current) changeQuery({ ...query, q: draft });
  };
  /** Source, sort and type changes carry the typed search along instead of dropping a pending draft. */
  const changeFilters = (change: Partial<Omit<DirectoryQuery, "q">>) =>
    changeQuery({ ...query, q: composingRef.current ? query.q : draft, ...change });
  const setComposition = (value: boolean) => { composingRef.current = value; setComposing(value); };

  return <section className="client-directory-workspace" aria-label="Client directory">
    {/* One compact row: search (Enter or a pause searches), source, sort, type tabs, then Add client profile. */}
    <div className="client-directory-toolbar">
      <form className="client-directory-search" role="search" onSubmit={search}>
        <label className="client-directory-cue" htmlFor="client-directory-query"><span aria-hidden="true">Search</span><span className="visually-hidden">Search clients</span></label>
        <input id="client-directory-query" type="search" value={draft} maxLength={200} enterKeyHint="search"
          placeholder={searchCapabilities.businessContacts ? "Client, contact or project" : "Client or project"}
          aria-describedby="client-directory-search-help" autoComplete="off"
          onChange={event => setDraft(event.target.value)}
          onCompositionStart={() => setComposition(true)}
          onCompositionEnd={event => { setComposition(false); setDraft(event.currentTarget.value); }}
          onKeyDown={event => { if (event.key === "Enter" && (event.nativeEvent.isComposing || composingRef.current)) event.preventDefault(); }} />
        {(draft || query.q) && <button type="button" className="button-ghost"
          onClick={() => changeQuery({ ...query, q: "" })}>Clear search</button>}
        <small id="client-directory-search-help" className="visually-hidden">
          Search by client name{searchCapabilities.businessContacts ? ", business contact name, email or phone" : ""} or project.
          {searchCapabilities.portalContacts
            && ` Portal contacts are included after ${searchCapabilities.portalContactMinimumQueryLength} characters.`}
        </small>
      </form>
      {(sources.length > 0 || query.source) && <label className="client-directory-source" htmlFor="client-directory-source">
        <span className="client-directory-cue" aria-hidden="true">Source</span><span className="visually-hidden">Client source</span>
        <select id="client-directory-source" value={query.source}
          onChange={event => changeFilters({ source: event.target.value })}>
          <option value="">All available sources</option>
          {query.source && !sources.some(source => source.source_id === query.source) && <option value={query.source} disabled>Unavailable source</option>}
          {sources.map(source => <option key={source.source_id} value={source.source_id}>{sourceDisplayName(source.display_name, source.source_id)}</option>)}
        </select>
      </label>}
      <label className="client-directory-sort" htmlFor="client-directory-sort">
        <span className="client-directory-cue" aria-hidden="true">Sort</span><span className="visually-hidden">Sort clients</span>
        <select id="client-directory-sort" value={query.sort} onChange={event => changeFilters({ sort: event.target.value === "name" ? "name" : "recent" })}>
          <option value="recent">Recent business updates</option><option value="name">Name (A–Z)</option>
        </select>
      </label>
      <div className="client-directory-filters ltds-segmented" role="group" aria-label="Client type">
        {FILTERS.map(filter => <button key={filter.kind} type="button" className="button-ghost"
          aria-pressed={query.kind === filter.kind}
          onClick={() => changeFilters({ kind: filter.kind })}>{filter.label}</button>)}
      </div>
      {nativeDirectoryProfileWrites && <NativeDirectoryProfileCreate />}
    </div>
    <div className="client-directory-meta">
      <p className="client-directory-status" role="status" aria-live="polite">
        {loading === "initial" ? "Loading clients…" : loaded
          ? `${number(clients.length)} client${clients.length === 1 ? "" : "s"} shown${query.q ? ` matching “${query.q}”` : ""}${loading === "more" ? " · Loading more…" : ""}`
          : "Client directory could not be loaded."}
      </p>
      {loaded && <p className="client-directory-status client-directory-freshness">
        {indexUpdatedAt ? <>Directory refreshed <time dateTime={indexUpdatedAt}>{new Date(indexUpdatedAt).toLocaleString()}</time></>
          : "Directory refreshed periodically."}
      </p>}
    </div>
    {error && <Card><div role="alert"><strong>{clients.length ? "More clients could not be loaded" : "Client directory unavailable"}</strong><p>{error}</p></div>
      <button type="button" className="button-orange" disabled={Boolean(loading)}
        onClick={() => void load(query, failedCursor.current)}>{staleCursor ? "Refresh clients" : "Retry clients"}</button>
    </Card>}
    <div className="client-directory-grid" aria-busy={Boolean(loading)}>
      {loading === "initial" && !clients.length && Array.from({ length: 3 }, (_, index) =>
        <div key={`skeleton-${index}`} className="client-directory-skeleton" aria-hidden="true">
          <Skeleton variant="card" lines={3} label="Loading clients…" /></div>)}
      {clients.map(client => client.root_namespace === "review" ? <div className="client-directory-card" key={clientKey(client)}
        aria-label={`${client.display_name} reviewed Project Alpha record`}>
        <div className="client-directory-card-header"><small>Individual client · review only</small><ClientPortalStatusPill client={client} /></div>
        <h3>{client.display_name}</h3>{client.source_name && <small>{sourceDisplayName(client.source_name, client.source_id)}</small>}
        <p className="client-directory-status">Display-only staging projection. No client workspace or access has been created.</p>
      </div> : <a className="client-directory-card" key={clientKey(client)}
        href={detailPath(client, query)} aria-label={`Open ${client.business_party_name || client.display_name} client workspace`}>
        <div className="client-directory-card-header"><small>{client.kind === "organization" ? "Organization" : "Individual client"}</small>
          {!client.business_party_id && <ClientPortalStatusPill client={client} />}</div>
        <h3>{client.business_party_name || client.display_name}</h3>
        {client.business_party_id ? <small>Linked customer · {number(client.business_party_member_count || 0)} business records</small>
          : client.source_name && <small>{sourceDisplayName(client.source_name, client.source_id)}</small>}
        {!client.business_party_id && client.root_namespace === "portal" && <small>Portal workspace · business link pending</small>}
        {client.matched_contact && client.matched_contact !== client.display_name
          && <small className="client-directory-match">Contact: {client.matched_contact}</small>}
        <ClientBusinessUpdate value={client.meaningful_activity_at} asOf={activityAsOf} />
        {!client.business_party_id && <dl className="client-directory-card-counts">
          <div><dt>Shared projects</dt><dd>{number(client.project_count)}</dd></div>
          <div><dt>Contact records</dt><dd>{number(client.contact_count ?? client.contacts?.length ?? 0)}</dd></div>
          <div><dt>Requests</dt><dd>{number(client.request_count)}</dd></div>
        </dl>}
      </a>)}
    </div>
    {loaded && !loading && !error && !clients.length && <Card>
      <EmptyState title={query.q || query.kind !== "all" || query.source ? "No matching clients" : "No clients yet"}
        detail={query.q || query.kind !== "all" || query.source ? "Try another search, client type, or source." : "Clients will appear after they have synchronized."} />
      {(query.q || query.kind !== "all" || query.source) && <button type="button" className="button-ghost"
        onClick={() => changeQuery({ q: "", kind: "all", source: "", sort: query.sort })}>Reset filters</button>}
    </Card>}
    {nextCursor && !error && <div className="client-directory-more"><button type="button" className="button-ghost"
      disabled={Boolean(loading)} onClick={() => void load(query, nextCursor)}>{loading === "more" ? "Loading more…" : "Load more clients"}</button></div>}
  </section>;
}
