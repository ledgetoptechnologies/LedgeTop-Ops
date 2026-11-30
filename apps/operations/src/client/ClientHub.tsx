import { useEffect, useRef, useState, type ReactNode } from "react";
import { Card, Dialog, EmptyState, Loading, StatusPill, Skeleton } from "@ltds/ui";
import type { Permission } from "@ltds/shared";
import { api, ApiError } from "./api";
import { ClientRequestWorkflow } from "./ClientRequestWorkflow";
import { ClientInquiryQueue } from "./ClientInquiries";
import { ClientPortalAccessPanel, type PortalIdentityPage, type PortalRootAccess } from "./ClientPortalAccessPanel";
import { ClientExternalAccessRoster, type ExternalAccessResult } from "./ClientExternalAccessRoster";
import { ClientServiceAssignments, type ClientServiceAssignmentResult } from "./ClientServiceAssignments";
import { businessProjectHref } from "./business-project-route";
import { ClientDirectory, clientDirectoryReturnPath, clientPortalStatus, type ClientSummary, type ClientHubCapabilities, type ClientRootNamespace } from "./ClientDirectory";
import { ClientBusinessParty, SourceBusinessParty, type BusinessPartyReference } from "./ClientBusinessParty";
import { ClientBusinessActivity } from "./ClientBusinessActivity";
import { ClientAuditTimeline } from "./ClientAuditTimeline";
import { ClientFeedbackHistory } from "./ClientFeedbackHistory";
import { ClientInvitationPolicy } from "./ClientInvitationPolicy";
import { OrganizationOperationalContacts } from "./OrganizationOperationalContacts";
import { ClientInternalNotes } from "./ClientInternalNotes";
import type { InvitationAdministrationAccess } from "./invitation-administration-api";
import { ProjectAlphaContactRoles, type ProjectAlphaContactRolePage } from "./ProjectAlphaContactRoles";
import { isStagingNativeDirectoryProfilePreparationLocation, NativeDirectoryProfileEdit } from "./NativeDirectoryProfileEditor";
import { SharedDirectoryProfileEdit } from "./SharedDirectoryProfileEdit";
import { ReviewedImportEnrollment } from "./ReviewedImportEnrollment";
import { NativeDirectoryBindingRefresh } from "./NativeDirectoryBindingRefresh";
import { OpsServiceManagement } from "./OpsServiceManagement";
import { ProjectAlphaOperationalProjectAdoption } from "./ProjectAlphaOperationalProjectAdoption";
import { sourceDisplayName } from "./source-label";
import { OnboardClientButton } from "./OnboardClientButton";
import { ClientWebsitePreview, websitePreviewScope } from "./ClientWebsitePreview";

interface CollectionItem { row_key?: string }
interface ClientContact extends CollectionItem {
  contact_key?: string;
  record_type: "business_contact";
  public_id: string;
  display_name: string;
  email: string | null;
  phone: string | null;
}
interface ClientDetailResponse {
  client: ClientSummary;
  contacts: ClientContact[];
  accounts: Array<CollectionItem & { id: string; display_name: string; status: string }>;
  projects: Array<CollectionItem & { id: string; account_id?: string; project_name: string; client_name: string; active: number; can_request_service: number }>;
  requests: Array<CollectionItem & { id: string; title: string; status: string; project_name: string | null; created_at: string }>;
  deliveryGrants: Array<CollectionItem & { share_id: string; account_id?: string; label: string | null; r2_prefix: string; project_name: string; revoked_at: string | null; expires_at: string | null }>;
  authenticatedDeliveryGrants: Array<CollectionItem & { id: string; status: string; r2_prefix: string; audience_type: string; expires_at: string | null }>;
  viewerGrants: Array<CollectionItem & { id: string; status: string; scope_type: string; project_name: string; model_title: string | null; authorization_expires_at: string | null }>;
  capabilities: ClientHubCapabilities;
  contextVersion?: string;
  pages?: Partial<Record<ClientCollectionName, ClientCollectionPage>>;
  portalIdentities?: PortalIdentityPage;
  portalRootAccess?: PortalRootAccess;
  externalAccess?: ExternalAccessResult;
  serviceAssignments?: ClientServiceAssignmentResult;
  businessProjects?: BusinessProject[];
  businessParty?: BusinessPartyReference | null;
  canManageBusinessParties?: boolean;
  internalNotesAvailable?: boolean;
  organizationOperationalContactsAvailable?: boolean;
  projectManagementAvailable?: boolean;
  projectAdoptionAvailable?: boolean;
  businessActivityAvailable?: boolean;
  auditTimelineAvailable?: boolean;
  projectAlphaContactRolesAvailable?: boolean;
  projectAlphaContactRoles?: ProjectAlphaContactRolePage;
  nativeDirectoryProfile?: { recordId: string; kind: "organization" | "client" } | null;
  nativeDirectoryLinkedClients?: Array<{ recordId: string; name: string }>;
}
interface BusinessProject extends CollectionItem { id: string; origin: "pa" | "canonical"; name: string; description: string | null; status: string | null; start_date: string | null; end_date: string | null; manager_name: string | null; created_at: string | null }
interface ProjectManagementResult {
  canonicalRoot: CanonicalClientRoot;
  contextVersion: string;
  source: { sourceId: string; displayName: string; state: string };
  availability: { available: boolean; reason: string | null; explanation: string };
  action: null | { kind: "legacy_external_link"; label: "Create project in Project Alpha"; href: string; external: true }
    | { kind: "native_create"; label: "Create project"; prepareHref: string; submitHref: string; external: false;
      scopeOptions: Array<Array<{ scopeKind: "business_area" | "division"; businessAreaId: string; divisionId: string | null }>> };
  sync: { status: string; lastAttemptAt: string | null; lastSuccessAt: string | null; explanation: string;
    refresh: { label: string; href: string; method: "GET" };
    requestSync: null | { label: string; href: string; method: "POST" } };
}
type ClientCollectionName = "businessContacts" | "businessProjects" | "accounts" | "projects" | "requests" | "deliveryGrants" | "authenticatedDeliveryGrants" | "viewerGrants";
interface ClientCollectionPage {
  available: boolean;
  reason: null | "permission_required" | "workspace_unavailable" | "not_applicable";
  nextCursor: string | null;
  hasMore: boolean;
  returned: number;
  limit: number;
}
interface CanonicalClientRoot { sourceId: string; rootNamespace: ClientRootNamespace; kind: ClientSummary["kind"]; publicId: string }

function utcDate(value: string): Date {
  return new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value) ? `${value.replace(" ", "T")}Z` : value);
}
function date(value?: string | null): string {
  if (value === null || value === undefined) return "No expiry";
  const parsed = utcDate(value);
  return Number.isNaN(parsed.valueOf()) ? value || "Unknown date" : parsed.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function tone(status: string): "neutral" | "success" | "warning" | "danger" {
  return status === "active" || status === "accepted_linked" || status === "completed"
    ? "success"
    : status === "revoked" || status === "blocked" || status === "declined" || status === "cancelled"
      ? "danger"
      : status === "submitted" || status === "under_review" || status === "expired"
        ? "warning"
        : "neutral";
}

function GrantStatus({ status, expiresAt }: { status: string; expiresAt: string | null }) {
  const timestamp = expiresAt === null ? null : utcDate(expiresAt).valueOf();
  const current = status !== "active" || timestamp === null ? status
    : !Number.isFinite(timestamp) ? "expiry_unverified" : timestamp <= Date.now() ? "expired" : status;
  return <StatusPill tone={current === "expiry_unverified" ? "warning" : tone(current)}>{current === "expiry_unverified" ? "Expiry not verified" : current}</StatusPill>;
}

function useClientHub<T>(path: string | null) {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string }>({ path: null, data: null, error: "" });
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setState({ path, data: null, error: "" });
    if (!path) return () => { active = false; };
    void api<T>(path, { signal: controller.signal }).then(value => { if (active) setState({ path, data: value, error: "" }); })
      .catch(caught => { if (active) setState({ path, data: null, error: caught instanceof Error ? caught.message : "Client Hub could not be loaded" }); });
    return () => { active = false; controller.abort(); };
  }, [path]);
  return state.path === path ? state : { data: null, error: "" };
}

interface ClientRoute { kind: "organizations" | "standalone"; publicId: string; sourceId?: string; rootNamespace?: ClientRootNamespace }
function clientRoute(): ClientRoute | { invalid: true } | null {
  const parts = location.pathname.split("/").filter(Boolean);
  if (parts[0] !== "clients") return null;
  const sourced = parts[1] === "sources", namespaced = sourced && parts.length === 6;
  const kindIndex = sourced ? namespaced ? 4 : 3 : 1, kind = parts[kindIndex];
  if (!sourced && !["organizations", "standalone"].includes(kind || "")) return null;
  if (parts.length !== (sourced ? namespaced ? 6 : 5 : 3) || !["organizations", "standalone"].includes(kind || "")
    || (namespaced && !["business", "portal", "account"].includes(parts[3] || ""))) return { invalid: true };
  try {
    return { kind: kind as ClientRoute["kind"], publicId: decodeURIComponent(parts[kindIndex + 1]!),
      ...(namespaced ? { rootNamespace: parts[3] as ClientRootNamespace } : {}),
      ...(sourced ? { sourceId: decodeURIComponent(parts[2]!) } : {}) };
  } catch { return { invalid: true }; }
}

function collectionKey(collection: ClientCollectionName, item: CollectionItem): string {
  if (item.row_key) return item.row_key;
  const row = item as Record<string, unknown>;
  return JSON.stringify([collection, row.account_id || "", row.workspace_id || "", row.contact_key || row.id || row.share_id || row.public_id]);
}

function rootIdentity(root: CanonicalClientRoot): string {
  return JSON.stringify([root.sourceId, root.rootNamespace, root.kind, root.publicId]);
}
function syncDate(value: string | null): string {
  if (!value) return "Not yet";
  const parsed = utcDate(value);
  return Number.isNaN(parsed.valueOf()) ? "Unavailable" : parsed.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}
function syncStatusLabel(value: string): string {
  return value.replaceAll("_", " ").replace(/^./, first => first.toLocaleUpperCase());
}

function object(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function safeHttpsExternal(href: unknown): string | null {
  if (typeof href !== "string" || href.length > 4096) return null;
  try {
    const value = new URL(href);
    return value.protocol === "https:" && !value.username && !value.password ? value.href : null;
  } catch { return null; }
}
function sameOriginAction(value: unknown, sourceId: string, method: "GET" | "POST", currentPath: string): string | null {
  if (!object(value) || value.method !== method || typeof value.href !== "string") return null;
  try {
    const candidate = new URL(value.href, location.origin);
    if (candidate.origin !== location.origin || candidate.hash || candidate.search) return null;
    const expected = method === "GET" ? currentPath
      : `/api/admin/integrations/project-alpha/connectors/${encodeURIComponent(sourceId)}/sync`;
    if (method === "POST" && sourceId === "project-alpha:primary"
      && candidate.pathname === "/api/admin/integrations/project-alpha/sync") return candidate.pathname;
    return candidate.pathname === expected ? candidate.pathname : null;
  } catch { return null; }
}
function verifiedProjectManagement(value: unknown, expectedRoot: CanonicalClientRoot, expectedContext: string, endpoint: string): ProjectManagementResult {
  if (!object(value) || !object(value.canonicalRoot) || rootIdentity(value.canonicalRoot as unknown as CanonicalClientRoot) !== rootIdentity(expectedRoot)
    || value.contextVersion !== expectedContext || !object(value.source) || value.source.sourceId !== expectedRoot.sourceId
    || typeof value.source.displayName !== "string" || !value.source.displayName || typeof value.source.state !== "string"
    || !object(value.availability) || typeof value.availability.available !== "boolean"
    || !(value.availability.reason === null || typeof value.availability.reason === "string")
    || typeof value.availability.explanation !== "string" || !object(value.sync) || typeof value.sync.status !== "string"
    || !(value.sync.lastAttemptAt === null || typeof value.sync.lastAttemptAt === "string")
    || !(value.sync.lastSuccessAt === null || typeof value.sync.lastSuccessAt === "string") || typeof value.sync.explanation !== "string")
    throw new ApiError("The Project Alpha project context changed. Refresh this client workspace.", 409, {});
  const refresh = sameOriginAction(value.sync.refresh, expectedRoot.sourceId, "GET", endpoint);
  const requestSync = value.sync.requestSync === null ? null : sameOriginAction(value.sync.requestSync, expectedRoot.sourceId, "POST", endpoint);
  if (!refresh || (value.sync.requestSync !== null && !requestSync))
    throw new Error("Project Alpha synchronization controls could not be verified. Refresh this client workspace.");
  if (value.action !== null) {
    if (!object(value.action) || value.availability.available !== true)
      throw new Error("The Project Alpha project link could not be verified. Refresh this client workspace.");
    if (value.action.kind === "legacy_external_link") {
      if (value.action.label !== "Create project in Project Alpha" || value.action.external !== true || !safeHttpsExternal(value.action.href))
        throw new Error("The Project Alpha project link could not be verified. Refresh this client workspace.");
    } else if (value.action.kind === "native_create") {
      const expectedBase = `${endpoint}/native-projects/`;
      if (value.action.label !== "Create project" || value.action.external !== false
        || value.action.prepareHref !== `${expectedBase}prepare` || value.action.submitHref !== `${expectedBase}submit`
        || !Array.isArray(value.action.scopeOptions) || !value.action.scopeOptions.length)
        throw new Error("The native Project Alpha destination could not be verified. Refresh this client workspace.");
    } else throw new Error("The Project Alpha project action is unsupported. Refresh this client workspace.");
  } else if (value.availability.available) throw new Error("The Project Alpha project link is incomplete. Refresh this client workspace.");
  return value as unknown as ProjectManagementResult;
}

function ProjectManagementRouting({ client, contextVersion, contextSignal, onInvalidated, onWorkspaceRefresh, updateTarget, onUpdateTargetConsumed }: {
  client: ClientSummary; contextVersion?: string; contextSignal: AbortSignal; onInvalidated: (message: string) => void; onWorkspaceRefresh: () => void;
  updateTarget?: Pick<BusinessProject,"id"|"name"|"description"|"start_date"|"end_date"> | null; onUpdateTargetConsumed: () => void;
}) {
  const exactRoot = client.source_id && client.root_namespace === "business" && contextVersion
    ? { sourceId: client.source_id, rootNamespace: "business" as const, kind: client.kind, publicId: client.public_id } : null;
  const endpoint = exactRoot ? `/api/client-hub/sources/${encodeURIComponent(exactRoot.sourceId)}/business/${client.route_kind}/${encodeURIComponent(exactRoot.publicId)}/project-management` : null;
  const [state, setState] = useState<{ data: ProjectManagementResult | null; busy: boolean; error: string; syncBusy: boolean }>({ data: null, busy: Boolean(endpoint), error: "", syncBusy: false });
  const pending = useRef<AbortController | null>(null), sequence = useRef(0), active = useRef(true);
  const [nativeForm, setNativeForm] = useState({ operation: "create" as "create"|"update", externalProjectId: "",
    name: "", description: "", start: "", end: "", scope: 0 });
  const [nativeAttempt, setNativeAttempt] = useState<{ request: unknown; sent: boolean; message: string } | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const emptyForm = { operation: "create" as "create"|"update", externalProjectId: "", name: "", description: "", start: "", end: "", scope: 0 };
  useEffect(() => {
    if (!updateTarget || nativeAttempt) return;
    setNativeForm(value => ({ ...value, operation: "update", externalProjectId: updateTarget.id, name: updateTarget.name,
      description: updateTarget.description ?? "", start: updateTarget.start_date ?? "", end: updateTarget.end_date ?? "" }));
    setFormOpen(true);
  }, [updateTarget, nativeAttempt]);
  const load = async (href = endpoint, refreshWorkspace = false) => {
    if (!endpoint || !exactRoot || !contextVersion || !href || contextSignal.aborted) return;
    pending.current?.abort(); const controller = new AbortController(), request = ++sequence.current; pending.current = controller;
    setState(value => ({ ...value, data: null, busy: true, error: "" }));
    try {
      const result = verifiedProjectManagement(await api<unknown>(href, { signal: controller.signal }), exactRoot, contextVersion, endpoint);
      if (!active.current || controller.signal.aborted || contextSignal.aborted || request !== sequence.current) return;
      setState({ data: result, busy: false, error: "", syncBusy: false });
      if (refreshWorkspace) onWorkspaceRefresh();
    } catch (caught) {
      if (!active.current || controller.signal.aborted || contextSignal.aborted || request !== sequence.current) return;
      const message = caught instanceof Error ? caught.message : "Project Alpha project creation is unavailable.";
      setState({ data: null, busy: false, error: message, syncBusy: false });
      if (caught instanceof ApiError && [401, 403, 404, 409].includes(caught.status)) onInvalidated(message);
    } finally { if (pending.current === controller) pending.current = null; }
  };
  useEffect(() => {
    active.current = true;
    const abort = () => { sequence.current += 1; pending.current?.abort(); };
    contextSignal.addEventListener("abort", abort);
    if (endpoint) void load(endpoint);
    return () => { active.current = false; contextSignal.removeEventListener("abort", abort); abort(); };
  }, [endpoint, contextVersion, contextSignal]);
  if (!endpoint || !exactRoot) return null;
  const requestSync = async () => {
    const action = state.data?.sync.requestSync;
    if (!action || state.busy || state.syncBusy || contextSignal.aborted) return;
    const href = sameOriginAction(action, exactRoot.sourceId, "POST", endpoint);
    if (!href || !window.confirm(`Request an immediate synchronization from ${state.data!.source.displayName}? Project Alpha remains the project owner.`)) return;
    const controller = new AbortController(), request = ++sequence.current; pending.current = controller;
    setState(value => ({ ...value, syncBusy: true, error: "" }));
    try {
      await api(href, { method: "POST", body: JSON.stringify({}), signal: controller.signal });
      if (!active.current || controller.signal.aborted || contextSignal.aborted || request !== sequence.current) return;
      await load(state.data!.sync.refresh.href, true);
    } catch (caught) {
      if (!active.current || controller.signal.aborted || contextSignal.aborted || request !== sequence.current) return;
      const message = caught instanceof Error ? caught.message : "Project Alpha synchronization could not be requested.";
      setState(value => ({ ...value, syncBusy: false, error: message }));
      if (caught instanceof ApiError && [401, 403, 404, 409].includes(caught.status)) onInvalidated(message);
    } finally { if (pending.current === controller) pending.current = null; }
  };
  const result = state.data, externalHref = result?.action?.kind === "legacy_external_link" ? safeHttpsExternal(result.action.href) : null;
  const nativeAction = result?.action?.kind === "native_create" ? result.action : null;
  const frozenRequest = nativeAttempt?.request as { operation?: unknown; command?: { commandId?: unknown; externalId?: unknown;
    project?: { name?: unknown; description?: unknown; estimatedStart?: unknown; estimatedEnd?: unknown } } } | undefined;
  const frozenOperation = frozenRequest?.operation === "update" ? "update" : "create";
  const prepareNative = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!nativeAction || !contextVersion || state.busy || nativeAttempt || !nativeForm.name.trim()) return;
    if (nativeForm.operation === "update" && (!updateTarget || updateTarget.id !== nativeForm.externalProjectId))
      return setState(value => ({ ...value, error: "Choose an existing canonical project before preparing an update." }));
    if (!window.confirm("Prepare this exact Project Alpha project request? Preparation does not create the project.")) return;
    setState(value => ({ ...value, syncBusy: true, error: "" }));
    try {
      const prepared = await api<unknown>(nativeAction.prepareHref, { method: "POST", body: JSON.stringify({
        expectedContextVersion: contextVersion, operation: nativeForm.operation, commandId: crypto.randomUUID(),
        externalProjectId: nativeForm.operation === "create" ? crypto.randomUUID() : nativeForm.externalProjectId.trim(),
        scopes: nativeAction.scopeOptions[nativeForm.scope]!, project: { name: nativeForm.name.trim(),
          description: nativeForm.description.trim() || null, estimatedStart: nativeForm.start || null, estimatedEnd: nativeForm.end || null },
      }), signal: contextSignal });
      if (!object(prepared) || prepared.status !== "prepared" || !object(prepared.request)) throw new Error("The native project request could not be prepared.");
      setNativeAttempt({ request: prepared.request, sent: false, message: `Prepared. Review the values, then ${nativeForm.operation} the project.` });
    } catch (caught) { setState(value => ({ ...value, error: caught instanceof Error ? caught.message : "Native project preparation failed." })); }
    finally { setState(value => ({ ...value, syncBusy: false })); }
  };
  const submitNative = async () => {
    if (!nativeAction || !contextVersion || !nativeAttempt || state.syncBusy) return;
    const request = nativeAttempt.request as { command?: { commandId?: unknown } };
    if (typeof request.command?.commandId !== "string") return setState(value => ({ ...value, error: "The prepared project reference is invalid." }));
    if (!nativeAttempt.sent && !window.confirm(`${frozenOperation === "create" ? "Create" : "Update"} this exact project in Project Alpha? After transmission, cancellation is not available.`)) return;
    setNativeAttempt(value => value && ({ ...value, sent: true, message: "Project request transmitted. Keep this reference until the outcome is confirmed." }));
    setState(value => ({ ...value, syncBusy: true, error: "" }));
    try {
      const outcome = await api<unknown>(nativeAction.submitHref, { method: "POST", headers: { "Idempotency-Key": request.command.commandId },
        body: JSON.stringify({ expectedContextVersion: contextVersion, request: nativeAttempt.request }), signal: contextSignal });
      if (!object(outcome) || typeof outcome.status !== "string") throw new Error("The native project outcome could not be verified. Retry the exact request.");
      if (outcome.status !== "activated") {
        setNativeAttempt(value => value && ({ ...value, sent: true, message: "Creation is not confirmed. Retry this exact request; do not prepare another project." }));
        throw new Error(`Project creation is not confirmed (${outcome.status}).`);
      }
      setNativeAttempt(null); setNativeForm(emptyForm); setFormOpen(false);
      onUpdateTargetConsumed(); onWorkspaceRefresh();
    } catch (caught) { setState(value => ({ ...value, error: caught instanceof Error ? caught.message : "Project creation is not confirmed." })); }
    finally { setState(value => ({ ...value, syncBusy: false })); }
  };
  // A prepared request that was not sent is discarded on close; a sent one is kept so it can be retried exactly.
  const openNewProject = () => {
    if (!nativeAttempt) { setNativeForm(emptyForm); onUpdateTargetConsumed(); }
    setFormOpen(true);
  };
  const closeForm = () => {
    if (state.syncBusy) return;
    if (!nativeAttempt?.sent) { setNativeAttempt(null); setNativeForm(emptyForm); onUpdateTargetConsumed(); }
    setFormOpen(false);
  };
  const formOperation = nativeAttempt ? frozenOperation : nativeForm.operation;
  return <section className="client-project-management" aria-label="Project creation" aria-busy={state.busy || state.syncBusy}>
    {state.busy && <Skeleton variant="list" rows={3} label="Loading Project Alpha project creation…" />}
    {state.error && <div role="alert"><p>{state.error}</p><button type="button" className="button-ghost" onClick={() => void load(endpoint)}>Retry project creation status</button></div>}
    {result && <>
      <div className="client-project-management-summary"><div><strong>Project creation</strong><p>{result.availability.explanation}</p></div>
        {externalHref && result.action?.kind === "legacy_external_link" && <a className="button button-orange" href={externalHref} target="_blank" rel="noopener noreferrer">{result.action.label}<span className="visually-hidden"> (opens in a new tab)</span></a>}</div>
      {externalHref && <p>Complete the project in {result.source.displayName}. It will appear here after Project Alpha synchronizes.</p>}
      {nativeAction && <div className="client-project-management-start">
        {nativeAttempt?.sent && !formOpen && <p role="status">A project request is waiting for confirmation.</p>}
        <button type="button" className="button button-orange" disabled={state.syncBusy} onClick={openNewProject}>{nativeAttempt?.sent ? "Review project request" : "New project"}</button>
      </div>}
      {nativeAction && <Dialog open={formOpen} onClose={closeForm} dismissible={!state.syncBusy} title={formOperation === "create" ? "New project" : "Update project"}
        description={`${result.source.displayName} keeps the project record. Ops prepares the request first and sends it only after you confirm.`}>
        {state.error && <div role="alert"><p>{state.error}</p></div>}
        <form className="client-project-management-form" onSubmit={event => void prepareNative(event)}>
        <label>Project name<input required maxLength={160} value={nativeForm.name}
        disabled={Boolean(nativeAttempt)} onChange={event => setNativeForm(value => ({ ...value, name: event.target.value }))} /></label>
        <label>Description<textarea maxLength={4000} value={nativeForm.description} disabled={Boolean(nativeAttempt)}
          onChange={event => setNativeForm(value => ({ ...value, description: event.target.value }))} /></label>
        <label>Estimated start<input type="date" value={nativeForm.start} disabled={Boolean(nativeAttempt)}
          onChange={event => setNativeForm(value => ({ ...value, start: event.target.value }))} /></label>
        <label>Estimated end<input type="date" value={nativeForm.end} disabled={Boolean(nativeAttempt)}
          onChange={event => setNativeForm(value => ({ ...value, end: event.target.value }))} /></label>
        {nativeAction.scopeOptions.length > 1 && <label>Project scope<select value={nativeForm.scope} disabled={Boolean(nativeAttempt)}
          onChange={event => setNativeForm(value => ({ ...value, scope: Number(event.target.value) }))}>{nativeAction.scopeOptions.map((option, index) =>
            <option key={index} value={index}>{option[0]?.divisionId ?? option[0]?.businessAreaId ?? "All permitted business scopes"}</option>)}</select></label>}
        {!nativeAttempt && <button className="button button-orange" disabled={state.syncBusy}>Prepare {nativeForm.operation === "create" ? "project" : "update"}</button>}
        {nativeAttempt && <div role="status"><p>{nativeAttempt.message}</p><p>Command reference: {String(frozenRequest?.command?.commandId ?? "unavailable")}</p>
          <p>Exact prepared project: {String(frozenRequest?.command?.project?.name ?? "unavailable")}</p>
          <p>Description: {typeof frozenRequest?.command?.project?.description === "string" ? frozenRequest.command.project.description : "Not set"}</p>
          <p>Estimated dates: {String(frozenRequest?.command?.project?.estimatedStart ?? "Not set")} – {String(frozenRequest?.command?.project?.estimatedEnd ?? "Not set")}</p>
          <button type="button" className="button button-orange" disabled={state.syncBusy} onClick={() => void submitNative()}>{nativeAttempt.sent ? "Retry exact request" : frozenOperation === "create" ? "Create project" : "Update project"}</button>
          {!nativeAttempt.sent && <button type="button" className="button-ghost" onClick={() => { setNativeAttempt(null);
            setNativeForm(emptyForm); onUpdateTargetConsumed(); setFormOpen(false); }}>Cancel prepared request</button>}</div>}
      </form></Dialog>}
      <dl><dt>Synchronization</dt><dd>{syncStatusLabel(result.sync.status)}</dd><dt>Last attempt</dt><dd>{syncDate(result.sync.lastAttemptAt)}</dd><dt>Last success</dt><dd>{syncDate(result.sync.lastSuccessAt)}</dd></dl>
      <p>{result.sync.explanation}</p>
      <div className="client-project-management-actions">
        <button type="button" className="button-ghost" disabled={state.syncBusy} onClick={() => void load(result.sync.refresh.href, true)}>{result.sync.refresh.label}</button>
        {result.sync.requestSync && <button type="button" className="button-ghost" disabled={state.syncBusy} onClick={() => void requestSync()}>{state.syncBusy ? "Requesting synchronization…" : result.sync.requestSync.label}</button>}
      </div>
    </>}
  </section>;
}

function ClientCollection<T extends CollectionItem>({ collection, label, initial, page: initialPage, client, contextVersion,
  contextSignal, onInvalidated, emptyTitle, emptyDetail, children, requestParams }: {
  collection: ClientCollectionName; label: string; initial: T[]; page?: ClientCollectionPage; client: ClientSummary;
  contextVersion?: string; contextSignal: AbortSignal; onInvalidated: (message: string) => void; emptyTitle: string; emptyDetail: string;
  children: (items: T[]) => ReactNode;
  requestParams?: Record<string, string>;
}) {
  const [items, setItems] = useState(initial);
  const [page, setPage] = useState(initialPage);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [continued, setContinued] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const sequence = useRef(0);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    const abort = () => { sequence.current += 1; controller.current?.abort(); };
    contextSignal.addEventListener("abort", abort);
    return () => { active.current = false; abort(); contextSignal.removeEventListener("abort", abort); };
  }, [contextSignal]);
  const load = async () => {
    if (contextSignal.aborted || controller.current || !page?.available || !page.nextCursor || !client.source_id || !client.root_namespace || !contextVersion) return;
    const expectedRoot: CanonicalClientRoot = { sourceId: client.source_id, rootNamespace: client.root_namespace, kind: client.kind, publicId: client.public_id };
    const abort = new AbortController(), request = ++sequence.current;
    controller.current = abort;
    setBusy(true); setError("");
    try {
      const parameters = new URLSearchParams({ ...requestParams, limit: "25", cursor: page.nextCursor });
      const path = `/api/client-hub/sources/${encodeURIComponent(client.source_id)}/${client.root_namespace}/${client.route_kind}/${encodeURIComponent(client.public_id)}/collections/${collection}?${parameters}`;
      const result = await api<{ items: T[]; page: ClientCollectionPage; canonicalRoot: CanonicalClientRoot; contextVersion: string }>(path, { signal: abort.signal });
      if (!active.current || contextSignal.aborted || abort.signal.aborted || sequence.current !== request) return;
      if (!result.canonicalRoot || rootIdentity(result.canonicalRoot) !== rootIdentity(expectedRoot) || result.contextVersion !== contextVersion)
        throw new ApiError("The client context changed. Refresh this workspace before continuing.", 409, {});
      if (!result.page?.available) throw new ApiError("Access to this section changed. Refresh this workspace.", 403, {});
      if (!Array.isArray(result.items) || (result.page.hasMore && (!result.page.nextCursor || result.page.nextCursor === page.nextCursor)))
        throw new ApiError("This page could not be continued safely. Refresh the client workspace.", 409, {});
      setItems(previous => {
        const combined = new Map(previous.map(item => [collectionKey(collection, item), item]));
        for (const item of result.items) combined.set(collectionKey(collection, item), item);
        return [...combined.values()];
      });
      setPage(result.page);
      setContinued(true);
    } catch (caught) {
      if (!active.current || contextSignal.aborted || abort.signal.aborted || sequence.current !== request) return;
      const message = caught instanceof Error ? caught.message : "These records could not be loaded.";
      if (caught instanceof ApiError && [401, 403, 404, 409].includes(caught.status)) {
        setItems([]); setPage(undefined);
        onInvalidated(message);
      } else setError(message);
    } finally {
      if (active.current && !contextSignal.aborted && !abort.signal.aborted && sequence.current === request) {
        controller.current = null; setBusy(false);
      }
    }
  };
  if (page?.available === false) return <section className="client-hub-collection" aria-label={label}>
    <p className="muted">{page.reason === "permission_required" ? "Permission is required to view these records."
      : page.reason === "workspace_unavailable" ? "A verified portal workspace is required for these records."
        : "This collection does not apply to this client record."}</p>
  </section>;
  const canContinue = Boolean(page?.hasMore && page.nextCursor && client.source_id && client.root_namespace && contextVersion);
  return <section className="client-hub-collection" aria-label={label} aria-busy={busy}>
    {items.length ? children(items) : <EmptyState title={emptyTitle} detail={emptyDetail} />}
    <p className="client-hub-collection-status" role="status">{items.length.toLocaleString()} shown{busy ? " · Loading more…" : ""}</p>
    {error && <div className="client-hub-collection-error" role="alert"><p>{error}</p></div>}
    {(error || canContinue || continued) && <button type="button" className="button-ghost" aria-disabled={busy || !canContinue} onClick={() => { if (!busy && canContinue) void load(); }}>
      {busy ? `Loading ${label.toLowerCase()}…` : error ? `Retry ${label.toLowerCase()}` : canContinue ? `Load more ${label.toLowerCase()}` : `All ${label.toLowerCase()} loaded`}</button>}
    {page?.hasMore && !canContinue && <p className="muted">More records are available. Refresh the client workspace to continue.</p>}
  </section>;
}

function ContactList({ contacts }: { contacts: ClientContact[] }) {
  if (!contacts.length) return <EmptyState title="No business contacts" detail="Business contact records will appear here after synchronization." />;
  return <div className="client-hub-contact-list">{contacts.map(contact => {
    return <article key={collectionKey("businessContacts", contact)}>
      <div>
        <strong>{contact.display_name}</strong>
        {contact.email && <small>Email: {contact.email}</small>}
        {contact.phone && <small>Phone: {contact.phone}</small>}
        {!contact.email && !contact.phone && <small>No contact details provided by Project Alpha</small>}
      </div>
      <StatusPill tone="neutral">contact</StatusPill>
      <small>Contact records do not grant portal access</small>
    </article>;
  })}</div>;
}

function BusinessProjects({ initial, page, client, contextVersion, contextSignal, onInvalidated, onWorkspaceRefresh, projectManagementAvailable, projectAdoptionAvailable }: {
  initial: BusinessProject[]; page?: ClientCollectionPage; client: ClientSummary; contextVersion?: string;
  contextSignal: AbortSignal; onInvalidated: (message: string) => void; onWorkspaceRefresh: () => void;
  projectManagementAvailable?: boolean;
  projectAdoptionAvailable?: boolean;
}) {
  const readFilter = () => {
    const value = new URLSearchParams(location.search).get("business_status");
    return value === "current" || value === "completed" || value === "cancelled" ? value : "all";
  };
  const [filter, setFilter] = useState(readFilter);
  const [updateTarget, setUpdateTarget] = useState<Pick<BusinessProject,"id"|"name"|"description"|"start_date"|"end_date"> | null>(null);
  const [state, setState] = useState({ filter: "all", items: initial, page, busy: false, error: "", revision: 0 });
  const pending = useRef<AbortController | null>(null), active = useRef(true), sequence = useRef(0);
  const initialConsumed = useRef(false);
  useEffect(() => {
    active.current = true;
    const abort = () => { sequence.current += 1; pending.current?.abort(); };
    const sync = () => setFilter(readFilter());
    addEventListener("popstate", sync);
    contextSignal.addEventListener("abort", abort);
    return () => { active.current = false; abort(); removeEventListener("popstate", sync); contextSignal.removeEventListener("abort", abort); };
  }, [contextSignal]);
  const load = async (next: string) => {
    if (contextSignal.aborted || !client.source_id || !client.root_namespace || !contextVersion) return;
    pending.current?.abort();
    const abort = new AbortController(), request = ++sequence.current;
    pending.current = abort;
    setState(value => ({ ...value, filter: next, items: [], page: undefined, busy: true, error: "" }));
    try {
      const parameters = new URLSearchParams({ filter: next, limit: "5" });
      const result = await api<{ items: BusinessProject[]; page: ClientCollectionPage; canonicalRoot: CanonicalClientRoot; contextVersion: string }>(
        `/api/client-hub/sources/${encodeURIComponent(client.source_id)}/${client.root_namespace}/${client.route_kind}/${encodeURIComponent(client.public_id)}/collections/businessProjects?${parameters}`, { signal: abort.signal });
      if (!active.current || contextSignal.aborted || abort.signal.aborted || sequence.current !== request) return;
      if (result.contextVersion !== contextVersion || !result.canonicalRoot || rootIdentity(result.canonicalRoot) !== rootIdentity({ sourceId: client.source_id, rootNamespace: client.root_namespace, kind: client.kind, publicId: client.public_id }))
        throw new ApiError("This client's business project context changed. Refresh the workspace.", 409, {});
      if (!result.page?.available) throw new ApiError("Access to business projects changed. Refresh this workspace.", 403, {});
      if (!Array.isArray(result.items) || (result.page.hasMore && !result.page.nextCursor))
        throw new ApiError("Business projects could not be loaded safely. Refresh this workspace.", 409, {});
      setState(value => ({ filter: next, items: result.items, page: result.page, busy: false, error: "", revision: value.revision + 1 }));
    } catch (error) {
      if (!active.current || contextSignal.aborted || abort.signal.aborted || sequence.current !== request) return;
      const message = error instanceof Error ? error.message : "Business projects could not be loaded.";
      if (error instanceof ApiError && [401, 403, 404, 409].includes(error.status)) onInvalidated(message);
      else setState(value => ({ ...value, busy: false, error: message }));
    }
  };
  useEffect(() => {
    if (page?.available === false) return;
    if (!initialConsumed.current && filter === "all") { initialConsumed.current = true; return; }
    initialConsumed.current = true;
    void load(filter);
  }, [filter]);
  const selectFilter = (next: string) => {
    const url = new URL(location.href);
    if (next === "all") url.searchParams.delete("business_status"); else url.searchParams.set("business_status", next);
    history.pushState({}, "", `${url.pathname}${url.search}${url.hash}`);
    setFilter(next);
  };
  const calendarDate = (value: string | null) => value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : value ? date(value) : "Not set";
  return <Card title="Business projects">
    <p>Projects recorded for this client in Project Alpha. This list does not grant portal or delivery access.</p>
    {projectAdoptionAvailable===true&&client.source_id&&client.root_namespace==="business"&&contextVersion&&<ProjectAlphaOperationalProjectAdoption
      root={{sourceId:client.source_id,rootNamespace:"business",kind:client.kind,publicId:client.public_id}}
      contextVersion={contextVersion} contextSignal={contextSignal} disabled={state.busy}
      onInvalidated={onInvalidated} onRefresh={onWorkspaceRefresh}/>}
    {projectManagementAvailable === true && <ProjectManagementRouting client={client} contextVersion={contextVersion} contextSignal={contextSignal}
      onInvalidated={onInvalidated} onWorkspaceRefresh={onWorkspaceRefresh} updateTarget={updateTarget} onUpdateTargetConsumed={() => setUpdateTarget(null)} />}
    {page?.available !== false && <label className="client-hub-business-filter">Project status<select value={filter} onChange={event => selectFilter(event.target.value)}>
      <option value="all">All projects</option><option value="current">Current projects</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option>
    </select></label>}
    {state.busy || (page?.available !== false && state.filter !== filter) ? <Skeleton variant="list" rows={3} label="Loading business projects…" /> : state.error ? <div role="alert"><p>{state.error}</p><button className="button-ghost" type="button" onClick={() => void load(filter)}>Retry business projects</button></div>
      : <ClientCollection key={`${state.filter}:${state.revision}`} collection="businessProjects" label="Business projects" initial={state.items} page={state.page}
        client={client} contextVersion={contextVersion} contextSignal={contextSignal} onInvalidated={onInvalidated} requestParams={{ filter }}
        emptyTitle="No matching business projects" emptyDetail="Try another status. Shared work and portal access are listed separately.">
        {items => <div className="simple-rows">{items.map(project => {
          const href = businessProjectHref(client, project.id, project.origin);
          return <div key={collectionKey("businessProjects", project)}><div>
          {href ? <a className="client-hub-project-link" href={href}><strong>{project.name}</strong></a> : <strong>{project.name}</strong>}
          <small>{project.manager_name ? `Manager: ${project.manager_name}` : "Manager not recorded"}</small>
          <small>Start: {calendarDate(project.start_date)} · End: {calendarDate(project.end_date)}</small>
          {project.created_at && <small>Project created: {date(project.created_at)}</small>}</div>
          <div><StatusPill tone={project.status === "overdue" ? "warning" : tone(project.status || "")}>{project.status?.replaceAll("_", " ") || "Status not recorded"}</StatusPill>
          {projectManagementAvailable === true && project.origin === "canonical" && <button type="button" className="button-ghost"
            onClick={() => setUpdateTarget({id:project.id,name:project.name,description:project.description,start_date:project.start_date,end_date:project.end_date})}>Update project</button>}</div></div>;
        })}</div>}
      </ClientCollection>}
  </Card>;
}

function ClientWorkspace({ route, canReviewFeedback, canPreviewWebsite, invitationAccess, nativeDirectoryProfileWrites, nativeDirectorySharedProfiles, reviewedImportEnrollment, nativeDirectoryBindingRefresh,nativeDirectoryBindingRefreshRecovery }: { route: ClientRoute; canReviewFeedback: boolean; canPreviewWebsite: boolean; invitationAccess?: InvitationAdministrationAccess; nativeDirectoryProfileWrites: boolean; nativeDirectorySharedProfiles: boolean; reviewedImportEnrollment: boolean; nativeDirectoryBindingRefresh: boolean;nativeDirectoryBindingRefreshRecovery:boolean }) {
  const [revision, setRevision] = useState(0);
  const [invalidated, setInvalidated] = useState("");
  const [portalFeedback, setPortalFeedback] = useState("");
  const [linkedClientRecordId, setLinkedClientRecordId] = useState("");
  const contextController = useRef<AbortController | null>(null);
  if (!contextController.current) contextController.current = new AbortController();
  const refresh = () => {
    contextController.current?.abort();
    contextController.current = new AbortController();
    setInvalidated("");
    setRevision(value => value + 1);
  };
  const invalidate = (message: string) => {
    // Invalidate every in-flight section immediately, before React removes the old workspace.
    contextController.current?.abort();
    setPortalFeedback("");
    setInvalidated(message);
  };
  const sourcePath = route.sourceId ? `sources/${encodeURIComponent(route.sourceId)}/${route.rootNamespace ? `${route.rootNamespace}/` : ""}` : "";
  const state = useClientHub<ClientDetailResponse>(invalidated ? null : `/api/client-hub/${sourcePath}${route.kind}/${encodeURIComponent(route.publicId)}?revision=${revision}`);
  useEffect(() => {
    if (!state.data || !/^#client-(?:business-(?:contacts|projects)|portal-access|delivery-access|audit)$/.test(location.hash)) return;
    const targetId = location.hash.slice(1);
    const frame = requestAnimationFrame(() => document.getElementById(targetId)?.scrollIntoView({ block: "start" }));
    return () => cancelAnimationFrame(frame);
  }, [state.data, revision]);
  if (invalidated) return <Card><div role="alert"><EmptyState title="Client workspace needs refreshing" detail={invalidated} /></div>
    <button type="button" className="button-orange" onClick={refresh}>Refresh client workspace</button>
    <a className="button-ghost" href={clientDirectoryReturnPath()}>Back to Client Hub</a>
  </Card>;
  if (!state.data && !state.error) return <Loading />;
  if (!state.data) return <Card><EmptyState title="Client workspace unavailable" detail={state.error} />
    <button type="button" className="button-orange" onClick={refresh}>Retry client workspace</button>
    <a className="button-ghost" href={clientDirectoryReturnPath()}>Back to Client Hub</a>
  </Card>;
  const data = state.data;
  const portalStatus = clientPortalStatus({ ...data.client,
    portal_access_state: data.portalRootAccess?.state === "revoked" ? "revoked" : data.client.portal_access_state });
  const collectionProps = { client: data.client, contextVersion: data.contextVersion, contextSignal: contextController.current.signal, onInvalidated: invalidate };
  const websiteScope = canPreviewWebsite && data.capabilities.directory === true
    ? websitePreviewScope(route, data.client, data.contextVersion) : null;
  const portalBasePath = data.client.source_id && data.client.root_namespace
    ? `/api/client-hub/sources/${encodeURIComponent(data.client.source_id)}/${data.client.root_namespace}/${data.client.route_kind}/${encodeURIComponent(data.client.public_id)}` : null;
  return <>
    <a className="button-ghost button-small client-hub-back" href={clientDirectoryReturnPath()}>← Client Hub</a>
    <div className="client-hub-title">
      <div><small>{data.client.kind === "organization" ? "Organization" : "Standalone client"}</small><h2>{data.client.display_name}</h2>
        {data.client.source_name && <p>{sourceDisplayName(data.client.source_name, data.client.source_id)}</p>}
        {data.client.root_namespace === "portal" && <p>Portal workspace · business link pending</p>}</div>
      <div className="client-hub-title-status"><StatusPill tone={portalStatus.tone}>{portalStatus.label}</StatusPill>
        {portalStatus.description && <small>{portalStatus.description}</small>}</div>
    </div>
    {nativeDirectoryProfileWrites && data.nativeDirectoryProfile
      && (nativeDirectorySharedProfiles ? <SharedDirectoryProfileEdit kind={data.nativeDirectoryProfile.kind} recordId={data.nativeDirectoryProfile.recordId}
        allowPreparedAttempt={isStagingNativeDirectoryProfilePreparationLocation(window.location)} /> : <NativeDirectoryProfileEdit kind={data.nativeDirectoryProfile.kind} recordId={data.nativeDirectoryProfile.recordId}
        allowPreparedAttempt={isStagingNativeDirectoryProfilePreparationLocation(window.location)} />)}
    {reviewedImportEnrollment && data.nativeDirectoryProfile
      && <ReviewedImportEnrollment enabled kind={data.nativeDirectoryProfile.kind} recordId={data.nativeDirectoryProfile.recordId} onChanged={refresh} />}
    {nativeDirectoryBindingRefresh && data.nativeDirectoryProfile && data.client.source_id
      && <NativeDirectoryBindingRefresh enabled recoveryEnabled={nativeDirectoryBindingRefreshRecovery} recordId={data.nativeDirectoryProfile.recordId} sourceId={data.client.source_id} />}
    {(nativeDirectoryProfileWrites || reviewedImportEnrollment) && data.client.kind === "organization" && (data.nativeDirectoryLinkedClients?.length ?? 0) > 0 && <Card title={nativeDirectoryProfileWrites ? "Edit linked client profile" : "Enroll linked clients"}>
      <p>Select a currently linked client. Client Hub verifies its exact Project Alpha mapping and organization relationship on every refresh.</p>
      <label htmlFor="native-directory-linked-client">Linked client<select id="native-directory-linked-client" value={linkedClientRecordId}
        onChange={event => setLinkedClientRecordId(event.target.value)}>
        <option value="">Choose a linked client</option>
        {data.nativeDirectoryLinkedClients!.map(client => <option key={client.recordId} value={client.recordId}>{client.name}</option>)}
      </select></label>
      {linkedClientRecordId && data.nativeDirectoryLinkedClients!.some(client => client.recordId === linkedClientRecordId)
        && <>{nativeDirectoryProfileWrites && (nativeDirectorySharedProfiles ? <SharedDirectoryProfileEdit kind="client" recordId={linkedClientRecordId}
          allowPreparedAttempt={isStagingNativeDirectoryProfilePreparationLocation(window.location)} /> : <NativeDirectoryProfileEdit kind="client" recordId={linkedClientRecordId}
          allowPreparedAttempt={isStagingNativeDirectoryProfilePreparationLocation(window.location)} />)}
          {reviewedImportEnrollment && <ReviewedImportEnrollment enabled kind="client" recordId={linkedClientRecordId} onChanged={refresh} />}
          {nativeDirectoryBindingRefresh && data.client.source_id
            && <NativeDirectoryBindingRefresh enabled recoveryEnabled={nativeDirectoryBindingRefreshRecovery} recordId={linkedClientRecordId} sourceId={data.client.source_id} />}
        </>}
    </Card>}
    <SourceBusinessParty key={revision} client={data.client} party={data.businessParty} canManage={data.canManageBusinessParties}
      contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} onRefresh={refresh} />
    <p className="client-hub-inventory-note">{data.businessProjects ? "Business projects are separate from the work shared with this client and their portal access." : "These sections show work shared with this client. Full business project history is separate."}</p>
    <div className="client-hub-detail-stack" key={revision}>
      {websiteScope && <ClientWebsitePreview key={websiteScope} contextSignal={collectionProps.contextSignal} onRefresh={refresh} />}
      <div className="dashboard-grid client-hub-detail-grid client-hub-overview-band" aria-label="Client overview">
      <div id="client-business-contacts" className="client-hub-primary-panel">
      <Card title="Business contacts">
        <ClientCollection {...collectionProps} collection="businessContacts" label="Business contacts" initial={data.contacts.filter(contact => contact.record_type === "business_contact")} page={data.pages?.businessContacts}
          emptyTitle="No business contacts" emptyDetail="Synchronized business contact records will appear here. They do not grant login access.">
          {items => <ContactList contacts={items} />}
        </ClientCollection>
      </Card>
      </div>
      {data.projectAlphaContactRolesAvailable === true && data.projectAlphaContactRoles && portalBasePath
        && data.client.source_id && data.client.root_namespace === "business" && data.contextVersion && <div className="client-hub-primary-panel">
        <ProjectAlphaContactRoles initial={data.projectAlphaContactRoles} basePath={portalBasePath}
          root={{ sourceId: data.client.source_id, rootNamespace: "business", kind: data.client.kind, publicId: data.client.public_id }}
          contextVersion={data.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} /></div>}
      {data.organizationOperationalContactsAvailable === true && data.client.source_id && data.client.root_namespace === "business" && data.client.kind === "organization" && data.contextVersion &&
        <div className="client-hub-primary-panel"><OrganizationOperationalContacts root={{ sourceId: data.client.source_id, rootNamespace: "business", kind: "organization", publicId: data.client.public_id }}
          contextVersion={data.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} /></div>}
      {data.businessProjects && <div id="client-business-projects" className="client-hub-primary-panel"><BusinessProjects {...collectionProps} initial={data.businessProjects} page={data.pages?.businessProjects}
        onWorkspaceRefresh={refresh} projectManagementAvailable={data.projectManagementAvailable} projectAdoptionAvailable={data.projectAdoptionAvailable} /></div>}
      </div>
      <div className="dashboard-grid client-hub-detail-grid client-hub-work-band" aria-label="Client work and delivery">
      <Card title="Shared projects" className="client-hub-primary-panel"><ClientCollection {...collectionProps} collection="projects" label="Shared projects" initial={data.projects} page={data.pages?.projects}
        emptyTitle="No project access" emptyDetail="Projects remain unavailable until explicitly granted.">
        {items => <div className="simple-rows">{items.map(project => <div key={collectionKey("projects", project)}><div><strong>{project.project_name}</strong><small>{project.client_name} · {project.can_request_service ? "Requests allowed" : "View access only"}</small></div><StatusPill tone={project.active ? "success" : "neutral"}>{project.active ? "active" : "inactive"}</StatusPill></div>)}</div>}
      </ClientCollection></Card>
      {data.capabilities.requests && <Card title="Request history" className="client-hub-primary-panel"><ClientCollection {...collectionProps} collection="requests" label="Requests" initial={data.requests} page={data.pages?.requests}
        emptyTitle="No requests" emptyDetail="This client has not submitted a service request.">
        {items => <div className="simple-rows">{items.map(request => <a key={collectionKey("requests", request)} href={`/clients/requests/${encodeURIComponent(request.id)}`}><div><strong>{request.title}</strong><small>{request.project_name || "Account request"} · {date(request.created_at)}</small></div><StatusPill tone={tone(request.status)}>{request.status.replaceAll("_", " ")}</StatusPill></a>)}</div>}
      </ClientCollection></Card>}
      {data.capabilities.delivery && <div id="client-delivery-access" className="client-hub-primary-panel"><Card title="Delivery access">
        <h3 className="client-hub-subheading">Delivery links</h3>
        <ClientCollection {...collectionProps} collection="deliveryGrants" label="Delivery links" initial={data.deliveryGrants} page={data.pages?.deliveryGrants}
          emptyTitle="No delivery links" emptyDetail="Folders and files remain unavailable until explicitly shared.">
          {items => <div className="simple-rows">{items.map(grant => <div key={collectionKey("deliveryGrants", grant)}><div><strong>{grant.label || grant.project_name}</strong><small>{grant.r2_prefix} · {date(grant.expires_at)}</small></div><GrantStatus status={grant.revoked_at ? "revoked" : "active"} expiresAt={grant.expires_at} /></div>)}</div>}
        </ClientCollection>
        <h3 className="client-hub-subheading">Client portal deliveries</h3>
        <ClientCollection {...collectionProps} collection="authenticatedDeliveryGrants" label="Client portal deliveries" initial={data.authenticatedDeliveryGrants} page={data.pages?.authenticatedDeliveryGrants}
          emptyTitle="No client portal deliveries" emptyDetail="No delivery content has been shared through this client's portal.">
          {items => <div className="simple-rows">{items.map(grant => <div key={collectionKey("authenticatedDeliveryGrants", grant)}><div><strong>{grant.r2_prefix}</strong><small>{grant.audience_type} audience · {date(grant.expires_at)}</small></div><GrantStatus status={grant.status} expiresAt={grant.expires_at} /></div>)}</div>}
        </ClientCollection>
      </Card></div>}
      {data.nativeDirectoryProfile?.kind === "client" && <OpsServiceManagement customerRecordId={data.nativeDirectoryProfile.recordId} />}
      {data.capabilities.viewer && <Card title="Shared models"><ClientCollection {...collectionProps} collection="viewerGrants" label="Shared models" initial={data.viewerGrants} page={data.pages?.viewerGrants}
        emptyTitle="No Viewer access" emptyDetail="Models remain unavailable until explicitly granted.">
        {items => <div className="simple-rows">{items.map(grant => <div key={collectionKey("viewerGrants", grant)}><div><strong>{grant.model_title || grant.project_name}</strong><small>{grant.scope_type} access · {date(grant.authorization_expires_at)}</small></div><GrantStatus status={grant.status} expiresAt={grant.authorization_expires_at} /></div>)}</div>}
      </ClientCollection></Card>}
      <Card title="Accounts"><ClientCollection {...collectionProps} collection="accounts" label="Accounts" initial={data.accounts} page={data.pages?.accounts}
        emptyTitle="No accounts" emptyDetail="No linked portal account is active.">
        {items => <div className="simple-rows">{items.map(account => <div key={collectionKey("accounts", account)}><div><strong>{account.display_name}</strong><small>Explicit account record</small>{canReviewFeedback && <a href={`/clients/feedback?accountId=${encodeURIComponent(account.id)}`}>View client feedback</a>}</div><StatusPill tone={tone(account.status)}>{account.status}</StatusPill></div>)}</div>}
      </ClientCollection></Card>
      {data.internalNotesAvailable === true && data.client.source_id && data.client.root_namespace && data.contextVersion && <div className="client-hub-wide-panel">
        <ClientInternalNotes
          root={{ sourceId: data.client.source_id, rootNamespace: data.client.root_namespace, kind: data.client.kind, publicId: data.client.public_id }}
          contextVersion={data.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} />
      </div>}
      {data.businessActivityAvailable === true && data.client.root_namespace === "business" && data.client.source_id && data.contextVersion && <ClientBusinessActivity
        root={{ sourceId: data.client.source_id, rootNamespace: "business", kind: data.client.kind, publicId: data.client.public_id }}
        contextVersion={data.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} />}
      {data.client.workspace_id && data.client.source_id === "project-alpha:primary" && (invitationAccess?.enabled && invitationAccess.canManagePolicy ? <ClientInvitationPolicy key={`${data.client.source_id}:${data.client.workspace_id}:${revision}`} workspaceId={data.client.workspace_id} sourceId={data.client.source_id} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} /> : invitationAccess?.error ? <Card title="Invitation policy"><p role="alert">{invitationAccess.error}</p></Card> : null)}
      </div>
      <div className="dashboard-grid client-hub-detail-grid client-hub-audit-band" aria-label="Client history and administration">
      {data.externalAccess && portalBasePath && data.client.source_id && data.client.root_namespace && <div className="client-hub-audit-panel">
        <ClientExternalAccessRoster initialPage={data.externalAccess} basePath={portalBasePath}
          contextVersion={data.contextVersion || data.externalAccess.contextVersion}
          canonicalRoot={{ sourceId: data.client.source_id, rootNamespace: data.client.root_namespace, kind: data.client.kind, publicId: data.client.public_id }}
          contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} />
      </div>}
      {data.serviceAssignments && portalBasePath && data.client.source_id && data.client.root_namespace && <div id="client-service-assignments" className="client-hub-audit-panel">
        <ClientServiceAssignments initialPage={data.serviceAssignments} basePath={portalBasePath}
          contextVersion={data.contextVersion || data.serviceAssignments.contextVersion}
          canonicalRoot={{ sourceId: data.client.source_id, rootNamespace: data.client.root_namespace, kind: data.client.kind,
            publicId: data.client.public_id }} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} />
      </div>}
      {canReviewFeedback&&data.client.source_id&&data.client.root_namespace==="business"&&data.contextVersion&&<div className="client-hub-audit-panel">
        <ClientFeedbackHistory root={{sourceId:data.client.source_id,rootNamespace:"business",kind:data.client.kind,publicId:data.client.public_id}}
          contextVersion={data.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate}/>
      </div>}
      {data.auditTimelineAvailable === true && data.client.source_id && data.client.root_namespace && data.contextVersion && <div id="client-audit" className="client-hub-audit-panel"><ClientAuditTimeline
        root={{ sourceId: data.client.source_id, rootNamespace: data.client.root_namespace, kind: data.client.kind, publicId: data.client.public_id }}
        contextVersion={data.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate} /></div>}
      </div>
      <section id="client-portal-access" className="client-hub-danger-zone" aria-labelledby="client-hub-danger-heading">
        <header><p className="eyebrow">Access and security</p><h3 id="client-hub-danger-heading">Portal access controls</h3>
          <p>Review or restrict sign-in only when needed. Revocation controls stay at the end of the workspace to reduce accidental changes.</p></header>
        {data.portalIdentities ? portalBasePath ? <ClientPortalAccessPanel initialPage={data.portalIdentities} basePath={portalBasePath}
          rootAccess={data.portalRootAccess}
          contextVersion={data.contextVersion || data.portalIdentities.contextVersion} contextSignal={collectionProps.contextSignal} onInvalidated={invalidate}
          feedback={portalFeedback} onChanged={message => { if (!collectionProps.contextSignal.aborted) { setPortalFeedback(message); refresh(); } }} />
          : <Card title="Portal logins"><p>Refresh this client workspace before viewing portal logins.</p></Card>
          : <Card title="Portal logins"><p>Portal login information is unavailable. Refresh this client workspace to try again.</p></Card>}
      </section>
    </div>
  </>;
}

export function ClientHub({ mapToken, permissions, feedbackEnabled=false, invitationAccess, nativeDirectoryProfileWrites=false, nativeDirectorySharedProfiles=false, reviewedImportEnrollment=false, nativeDirectoryBindingRefresh=false,nativeDirectoryBindingRefreshRecovery=false }: { mapToken: string | null; permissions: Permission[]; feedbackEnabled?: boolean; invitationAccess?: InvitationAdministrationAccess; nativeDirectoryProfileWrites?: boolean; nativeDirectorySharedProfiles?: boolean; reviewedImportEnrollment?: boolean; nativeDirectoryBindingRefresh?: boolean;nativeDirectoryBindingRefreshRecovery?:boolean }) {
  const [, setLocationRevision] = useState(0);
  useEffect(() => {
    const sync = () => setLocationRevision(value => value + 1);
    addEventListener("popstate", sync);
    return () => removeEventListener("popstate", sync);
  }, []);
  const selectedRequest = location.pathname.startsWith("/clients/requests/") || location.pathname.startsWith("/operations/client-requests/");
  const route = clientRoute();
  const canReview = permissions.includes("operations.manage");
  const canViewDirectory = permissions.includes("team.view");
  if (location.pathname.startsWith("/clients/parties/")) {
    let partyId = "";
    try { const parts = location.pathname.split("/").filter(Boolean); if (parts.length === 3) partyId = decodeURIComponent(parts[2]!); } catch { /* Invalid encoded routes fail closed. */ }
    return canViewDirectory && partyId ? <ClientBusinessParty key={partyId} partyId={partyId} />
      : <Card><EmptyState title="Linked customer unavailable" detail={canViewDirectory ? "This customer link is invalid." : "Client-directory access is required."} /><a href={clientDirectoryReturnPath()}>Back to Client Hub</a></Card>;
  }
  if (selectedRequest)
    return canReview ? <ClientRequestWorkflow mapToken={mapToken} basePath="/clients/requests" /> : <Card><EmptyState title="Request unavailable" detail="Request-review access is required." /></Card>;
  if (route && "invalid" in route) return <Card><EmptyState title="Client workspace unavailable" detail="This client link is invalid." /><a href={clientDirectoryReturnPath()}>Back to Client Hub</a></Card>;
  if (route) return canViewDirectory ? <ClientWorkspace key={JSON.stringify([route.sourceId || "", route.rootNamespace || "", route.kind, route.publicId])} route={route} canReviewFeedback={feedbackEnabled} canPreviewWebsite={canReview} invitationAccess={invitationAccess} nativeDirectoryProfileWrites={nativeDirectoryProfileWrites} nativeDirectorySharedProfiles={nativeDirectorySharedProfiles} reviewedImportEnrollment={reviewedImportEnrollment} nativeDirectoryBindingRefresh={nativeDirectoryBindingRefresh} nativeDirectoryBindingRefreshRecovery={nativeDirectoryBindingRefreshRecovery} /> : <Card><EmptyState title="Client unavailable" detail="Client-directory access is required." /></Card>;
  return <>
    {canReview && <section className="client-hub-queue"><ClientRequestWorkflow mapToken={mapToken} basePath="/clients/requests" pendingOnly hideWhenEmpty={canViewDirectory} /></section>}
    {canReview && <ClientInquiryQueue hideWhenEmpty={canViewDirectory} />}
    {canViewDirectory && <section>
      <div className="client-hub-section-heading"><div><h2>Clients</h2><p>Organizations and standalone clients with their contacts, access, and shared work.</p></div>
        <OnboardClientButton /></div>
      <ClientDirectory nativeDirectoryProfileWrites={nativeDirectoryProfileWrites} />
    </section>}
  </>;
}
