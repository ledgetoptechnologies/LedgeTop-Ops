import { requestJson } from "./bulk-download";
import type { PortalCapabilities, PortalFile, PortalFilePage, PortalRequest, PortalWorkspace, PortalWorkspaceEntry } from "./portal-api";

export type NativeWorkspaceFeatureKey = "directory" | "deliveries" | "serviceRequests" | "feedback" | "models" | "team" | "billing";
export type NativeWorkspaceFeatureState = "available" | "not_in_access" | "not_supported" | "temporarily_unavailable";
export type NativeWorkspaceFeatureReason = "authorized_capability" | "resource_authorization_required" | "capability_not_granted" | "source_not_supported" | "backend_unavailable";
export interface NativeWorkspaceFeatureStatus { state: NativeWorkspaceFeatureState; reason: NativeWorkspaceFeatureReason }
export type NativeWorkspaceFeatureReadiness = Record<NativeWorkspaceFeatureKey, NativeWorkspaceFeatureStatus>;

export interface NativePortalContext {
  workspace: PortalWorkspace & { resourceMode: "native"; sourceId: string };
  contextVersion: string;
  capabilities: Partial<PortalCapabilities> & { directoryRead: boolean; deliveryView: boolean };
  features: NativeWorkspaceFeatureReadiness;
}
export interface NativePortalBootstrap extends NativePortalContext {
  resourceMode: "native";
  /** The person signed in (verified Access email from /api/client/session), never a workspace or CRM contact. */
  identity?: { email: string | null };
  capabilities: PortalCapabilities & { directoryRead: boolean; deliveryView: boolean };
  workspaces: PortalWorkspace[];
  selectedWorkspaceId: string;
}
export interface NativeEnvelope { workspaceId: string; sourceId: string; contextVersion: string }
export interface NativeHierarchy extends NativeEnvelope { entries: Array<PortalWorkspaceEntry & { parentType: string | null }>; page: { nextCursor: string | null } }
export interface NativeDeliveryTarget { id: string; displayName: string; owner: { type: string; publicId: string }; kind?: "folder" | "file" }
export interface NativeDeliveries extends NativeEnvelope { items: NativeDeliveryTarget[]; page: { nextCursor: string | null } }

const text = (value: unknown, maximum = 4096): value is string => typeof value === "string" && value.length > 0 && value.length <= maximum;
const nullableText = (value: unknown): value is string | null => value === null || text(value);
// responseInvalid marks a response this client rejected, as opposed to an HTTP error from the server.
const invalid = () => Object.assign(new Error("The client account response could not be verified. Refresh the portal."), { status: 409, responseInvalid: true });
const featureKeys: NativeWorkspaceFeatureKey[] = ["directory", "deliveries", "serviceRequests", "feedback", "models", "team", "billing"];
const exactFeature = (value: NativeWorkspaceFeatureStatus | undefined, state: NativeWorkspaceFeatureState, reason: NativeWorkspaceFeatureReason) =>
  !!value && value.state === state && value.reason === reason && Object.keys(value).length === 2;
function validFeatureReadiness(value: unknown): value is NativeWorkspaceFeatureReadiness {
  if (!value || typeof value !== "object" || Object.keys(value).length !== featureKeys.length) return false;
  const features = value as Partial<NativeWorkspaceFeatureReadiness>;
  return (exactFeature(features.directory, "available", "authorized_capability") || exactFeature(features.directory, "not_in_access", "capability_not_granted")) &&
    (exactFeature(features.deliveries, "available", "resource_authorization_required") || exactFeature(features.deliveries, "temporarily_unavailable", "backend_unavailable")) &&
    (exactFeature(features.feedback, "available", "resource_authorization_required") || exactFeature(features.feedback, "not_in_access", "capability_not_granted") || exactFeature(features.feedback, "temporarily_unavailable", "backend_unavailable")) &&
    (exactFeature(features.serviceRequests, "available", "resource_authorization_required") || exactFeature(features.serviceRequests, "not_supported", "source_not_supported")) &&
    (exactFeature(features.models, "available", "resource_authorization_required") || exactFeature(features.models, "not_supported", "source_not_supported")) &&
    (["team", "billing"] as const).every(key => exactFeature(features[key], "not_supported", "source_not_supported"));
}
export function nativeWorkspaceBase(workspaceId: string): string { return `/api/client/v2/workspaces/${encodeURIComponent(workspaceId)}`; }
export async function loadNativePortalContext(workspace: PortalWorkspace, request: PortalRequest = requestJson, signal?: AbortSignal): Promise<NativePortalContext> {
  const value = await request<NativePortalContext>(`${nativeWorkspaceBase(workspace.id)}/context`, { signal });
  if (!value || value.workspace?.id !== workspace.id || value.workspace.resourceMode !== "native" || !text(value.workspace.sourceId, 128) ||
      value.workspace.sourceId !== workspace.sourceId || !text(value.workspace.displayName, 4000) || !text(value.workspace.rootPublicId, 256) ||
      value.workspace.rootType !== workspace.rootType || value.workspace.rootPublicId !== workspace.rootPublicId || !text(value.contextVersion) ||
      typeof value.capabilities?.directoryRead !== "boolean" || typeof value.capabilities?.deliveryView !== "boolean" ||
      typeof value.capabilities?.feedback !== "boolean" || (value.capabilities?.viewer !== undefined && typeof value.capabilities.viewer !== "boolean") ||
      !validFeatureReadiness(value.features) || (value.features.directory.state === "available") !== value.capabilities.directoryRead ||
      (value.features.deliveries.state === "available") !== value.capabilities.deliveryView ||
      (value.features.serviceRequests.state === "available") !== (value.capabilities.requestV2 === true) ||
      (value.features.feedback.state === "available") !== value.capabilities.feedback ||
      (value.features.models.state === "available") !== (value.capabilities.viewer === true)) throw invalid();
  return value;
}
function verifyEnvelope(value: NativeEnvelope, context: NativePortalContext): void {
  if (!value || value.workspaceId !== context.workspace.id || value.sourceId !== context.workspace.sourceId || value.contextVersion !== context.contextVersion) throw invalid();
}
function path(context: NativePortalContext, suffix: string, cursor?: string | null): string {
  const params = new URLSearchParams({ expectedContext: context.contextVersion });
  if (cursor) params.set("cursor", cursor);
  return `${nativeWorkspaceBase(context.workspace.id)}/${suffix}?${params}`;
}
export async function loadNativeHierarchy(context: NativePortalContext, signal: AbortSignal, cursor: string | null = null): Promise<NativeHierarchy> {
  const value = await requestJson<NativeHierarchy>(path(context, "hierarchy", cursor), { signal });
  verifyEnvelope(value, context);
  if (!Array.isArray(value.entries) || !value.page || !nullableText(value.page.nextCursor) || (cursor !== null && value.page.nextCursor === cursor) || value.entries.some(entry => !entry || !text(entry.type, 64) || !text(entry.publicId, 256) || !text(entry.displayName, 4000) || !nullableText(entry.parentPublicId) || !nullableText(entry.parentType))) throw invalid();
  return value;
}
export async function loadNativeDeliveries(context: NativePortalContext, cursor: string | null, signal: AbortSignal): Promise<NativeDeliveries> {
  const value = await requestJson<NativeDeliveries>(path(context, "deliveries", cursor), { signal });
  verifyEnvelope(value, context);
  if (!Array.isArray(value.items) || !value.page || !nullableText(value.page.nextCursor) || (cursor !== null && value.page.nextCursor === cursor) || value.items.some(item => !item || !text(item.id) || !text(item.displayName, 4000) || !text(item.owner?.type, 64) || !text(item.owner.publicId, 256) || (item.kind !== undefined && item.kind !== "folder" && item.kind !== "file"))) throw invalid();
  return value;
}
export async function loadNativeViewerModels(context:NativePortalContext,projectId:string,signal?:AbortSignal):Promise<import('./portal-api').PortalViewerModel[]>{
  const value=await requestJson<NativeEnvelope&{models:import('./portal-api').PortalViewerModel[]}>(path(context,`projects/${encodeURIComponent(projectId)}/models`),{signal});
  verifyEnvelope(value,context);
  if(!Array.isArray(value.models)||value.models.some(model=>!model||!text(model.associationId,128)||!text(model.title,240)||
    !text(model.provider,80)||!text(model.modelId,128)||!text(model.modelVersionId,128)||!text(model.updatedAt,64)||model.canShare!==false))throw invalid();
  return value.models;
}
export async function createNativeViewerSession(context:NativePortalContext,projectId:string,associationId:string,idempotency:string,
  displayUnits:'imperial'|'metric'):Promise<import('./portal-api').PortalViewerSession>{
  return requestJson(`${nativeWorkspaceBase(context.workspace.id)}/projects/${encodeURIComponent(projectId)}/models/${encodeURIComponent(associationId)}/session?expectedContext=${encodeURIComponent(context.contextVersion)}`,
    {method:'POST',headers:{'Idempotency-Key':idempotency},body:JSON.stringify({displayUnits})});
}
function mediaPath(value: unknown, context: NativePortalContext, fileId: string, suffix: "preview" | "download"): boolean {
  if (!text(value) || /[\\\u0000-\u001f\u007f]/.test(value)) return false;
  // The native API emits one exact encoded handle, with no query or alternate path.
  try { return value === `${nativeWorkspaceBase(context.workspace.id)}/files/${encodeURIComponent(fileId)}/${suffix}`; }
  catch { return false; }
}
function validFile(file: PortalFile, context: NativePortalContext): boolean {
  return !!file && text(file.id) && text(file.name, 4000) && Number.isFinite(file.size) && file.size >= 0 && typeof file.uploadedAt === "string" &&
    (file.contentType === null || typeof file.contentType === "string") && ["image", "video", "audio", "pdf", "text", "other"].includes(file.kind) &&
    (file.previewPath === null || mediaPath(file.previewPath, context, file.id, "preview")) && file.thumbnailPath === null && mediaPath(file.downloadPath, context, file.id, "download");
}
export async function loadNativeFolder(context: NativePortalContext, folderId: string, cursor: string | null, signal: AbortSignal): Promise<PortalFilePage> {
  const value = await requestJson<PortalFilePage & NativeEnvelope>(path(context, `folders/${encodeURIComponent(folderId)}`, cursor), { signal });
  verifyEnvelope(value, context);
  if (!Array.isArray(value.files) || value.files.some(file => !validFile(file, context)) || !nullableText(value.cursor) || (cursor !== null && value.cursor === cursor) || value.folderId !== folderId ||
      !Array.isArray(value.folders) || value.folders.some(folder => !folder || !text(folder.id) || !text(folder.name, 4000)) ||
      !Array.isArray(value.breadcrumbs) || value.breadcrumbs.some(crumb => !crumb || !nullableText(crumb.id) || !text(crumb.name, 4000))) throw invalid();
  return value;
}
export async function loadNativeFile(context: NativePortalContext, fileId: string, signal: AbortSignal): Promise<PortalFile> {
  const value = await requestJson<NativeEnvelope & { file: PortalFile }>(path(context, `files/${encodeURIComponent(fileId)}`), { signal });
  verifyEnvelope(value, context);
  if (!validFile(value.file, context) || value.file.id !== fileId) throw invalid();
  return value.file;
}

/** One Viewer task shared directly with a client account (a project grant covers every published task in it). */
export interface NativeViewerWorkItem {
  grantId: string; workspaceId: string; taskId: string; scopeType: "project" | "task";
  title: string; projectName: string | null; businessName: string | null;
  sharedAt: string; updatedAt: string; expiresAt: string | null;
  permissions: { measure: boolean; cameras: boolean; download: boolean };
  /** Opaque per-account project grouping key; absent from older portals. Never an address. */
  projectKey?: string;
  /** Root-first folders above the task; absent from older portals, which keep the flat list. */
  folderPath?: Array<{ id: string; name: string }>;
}
export interface NativeViewerWorkPage { workspaceId: string; contextVersion: string; items: NativeViewerWorkItem[]; nextCursor: string | null }
const viewerId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const timestamp = (value: unknown): value is string => text(value, 64) && Number.isFinite(Date.parse(value));
/** A safe folder label: control characters (C0 and DEL) removed, trimmed, at most 160 characters, never empty. */
export function folderLabel(name: string): string {
  const label = name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 160).trim();
  return label || "Untitled folder";
}
/**
 * Structure is strict (at most 16 exact {id,name} entries, opaque ids, string names, no repeated folder): anything else
 * rejects the page. A name is only a label, so an unusual one is neutralized with folderLabel and the rest is kept.
 */
function parseFolderPath(value: unknown): Array<{ id: string; name: string }> | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 16) return null;
  const seen = new Set<string>(), path: Array<{ id: string; name: string }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).sort().join(",") !== "id,name") return null;
    const { id, name } = entry as { id: unknown; name: unknown };
    if (typeof id !== "string" || !viewerId.test(id) || seen.has(id) || typeof name !== "string" || name.length > 4096) return null;
    seen.add(id); path.push({ id, name: folderLabel(name) });
  }
  return path;
}
const projectKeyPattern = /^[A-Za-z0-9_-]{16,128}$/;
function validViewerWorkItem(item: NativeViewerWorkItem, workspaceId: string): boolean {
  const permissions = item?.permissions;
  return !!item && typeof item === "object" && item.workspaceId === workspaceId && typeof item.grantId === "string" && viewerId.test(item.grantId) &&
    typeof item.taskId === "string" && viewerId.test(item.taskId) && (item.scopeType === "project" || item.scopeType === "task") &&
    text(item.title, 400) && (item.projectName === null || text(item.projectName, 400)) && (item.businessName === null || text(item.businessName, 400)) &&
    timestamp(item.sharedAt) && timestamp(item.updatedAt) && (item.expiresAt === null || timestamp(item.expiresAt)) &&
    !!permissions && typeof permissions === "object" && typeof permissions.measure === "boolean" && typeof permissions.cameras === "boolean" && typeof permissions.download === "boolean" &&
    parseFolderPath(item.folderPath) !== null && (item.projectKey === undefined || (typeof item.projectKey === "string" && projectKeyPattern.test(item.projectKey)));
}
/** Lists 3D work shared directly with one exact client account. The cursor belongs to that account only. */
export async function loadNativeViewerWork(workspaceId: string, cursor: string | null, signal?: AbortSignal, request: PortalRequest = requestJson): Promise<NativeViewerWorkPage> {
  const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
  const value = await request<NativeViewerWorkPage>(`${nativeWorkspaceBase(workspaceId)}/viewer${query}`, { signal });
  if (!value || value.workspaceId !== workspaceId || !text(value.contextVersion) || !Array.isArray(value.items) || !nullableText(value.nextCursor) ||
      (cursor !== null && value.nextCursor === cursor) || value.items.some(item => !validViewerWorkItem(item, workspaceId))) throw invalid();
  // Folder names are rendered only in their neutralized form.
  return { ...value, items: value.items.map(item => item.folderPath === undefined ? item : { ...item, folderPath: parseFolderPath(item.folderPath)! }) };
}
/** Issues (or renews, with a fresh key) a Viewer session for one task under the exact grant that listed it. */
export async function openNativeViewerTaskSession(workspaceId: string, grantId: string, taskId: string, displayUnits: "imperial" | "metric",
  idempotencyKey: string, signal?: AbortSignal, request: PortalRequest = requestJson): Promise<import("./portal-api").PortalViewerSession & { modelId: string }> {
  const value = await request<import("./portal-api").PortalViewerSession & { modelId: string }>(
    `${nativeWorkspaceBase(workspaceId)}/viewer/${encodeURIComponent(grantId)}/tasks/${encodeURIComponent(taskId)}/session`,
    { method: "POST", headers: { "Idempotency-Key": idempotencyKey, "Content-Type": "application/json" }, body: JSON.stringify({ displayUnits }), signal });
  if (!value || !text(value.grant) || !timestamp(value.grantExpiresAt) || !Number.isFinite(value.sessionTtlSeconds) || value.sessionTtlSeconds <= 0 ||
      !text(value.redeemUrl) || !text(value.embedUrl) || !text(value.modelId, 128)) throw invalid();
  return value;
}
