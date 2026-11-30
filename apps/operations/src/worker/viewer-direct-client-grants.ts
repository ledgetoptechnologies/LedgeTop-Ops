import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {ViewerServiceError} from '@ltds/shared';
import {sqlScope} from './acl';
import {sha256} from './crypto';
import {portalRootAccessAllowedSql} from './client-portal-root-access';
import {viewerServiceClient} from './viewer-integration';
import {shareNoticeRequestStatement} from './viewer-direct-client-share-notifications';
import {portalProjectionSourceGuard,readPortalProjectionSourceProof} from '../../../client/src/worker/project-alpha-portal-authority';
import type {Env,StaffPrincipal} from './types';

const RESTRICTED_GRANT_EXPIRY = '1970-01-01T00:00:00.000Z';
const scopedId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const sortedIds = z.array(scopedId).max(128).refine(ids => ids.every((id, index) => index === 0 || ids[index - 1]! < id));
const MAX_SELECTION = 128;
const counted = (x: { folderIds: string[]; taskIds: string[] }) => x.folderIds.length + x.taskIds.length > 0 && x.folderIds.length + x.taskIds.length <= MAX_SELECTION;
/** One canonical form (sorted, unique ids). Anything else is refused, never repaired. */
const selectionSchema = z.object({ version: z.literal(1), mode: z.enum(['except', 'only']), folderIds: sortedIds, taskIds: sortedIds }).strict().refine(counted);
/** Receipt version 2 of the unreleased exclusions work: read as `except`, never written. */
const legacyExclusionsSchema = z.object({ version: z.literal(1), folderIds: sortedIds, taskIds: sortedIds }).strict().refine(counted);
type Selection = z.output<typeof selectionSchema>;
const opaque=z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const source=z.string().min(15).max(78).regex(/^project-alpha:[a-z0-9][a-z0-9_-]*$/);
const key=z.string().min(16).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
// Name-ordered picker cursor: "v1." + base64url(JSON [sortName, workspaceId]).
// The legacy picker cursor (a bare workspace id) has no dot, so the two never collide.
const clientCursor=z.string().min(4).max(1500).regex(/^v1\.[A-Za-z0-9_-]+$/);
export const directViewerClientGrantListQuerySchema=z.object({q:z.string().trim().max(120).optional(),cursor:z.union([clientCursor,opaque]).optional(),
 limit:z.coerce.number().int().min(1).max(50).default(25),viewerProjectId:opaque.optional(),
 include:z.enum(['all','clients','grants']).optional(),grantsCursor:opaque.optional()}).strict()
 // `include` selects the name-ordered picker; without it the legacy id-ordered picker is kept
 // so a Viewer deployed before this change keeps working until it is updated.
 .refine(query=>query.cursor===undefined||(query.include===undefined)===!query.cursor.startsWith('v1.'));
/** Grants returned per listing page. Listing pages instead of failing at any count. */
export const DIRECT_VIEWER_GRANT_PAGE_SIZE=100;
/** Effective shares per client; see readDirectViewerClientGrants for why this is a real limit. */
export const DIRECT_VIEWER_GRANTS_PER_CLIENT=100;
/** An effective grant: active, unrevoked and unexpired. The client-portal read, the create precheck,
 * the in-INSERT cap and the post-write diagnosis all use this one boundary, so expired rows (which never
 * change status) neither show nor count.
 * A grant with a selection keeps the fail-closed RESTRICTED_GRANT_EXPIRY sentinel on its row
 * for older readers; its real lifetime is in its single v2 or v3 creation receipt. Such a row is effective only
 * while that receipt matches the row and has not expired (restrictedReceiptLiveSql). A row whose receipt is
 * missing, duplicated or does not match neither counts nor issues (resolveRestrictedGrant also rejects it). */
function effectiveGrantSql(alias?:string){const c=alias?`${alias}.`:'';
 const table=alias??'viewer_direct_client_grants';
 return `${c}status='active' AND ${c}revoked_at IS NULL AND (((${c}authorization_expires_at IS NULL
   OR ${expiryJulianSql(`${c}authorization_expires_at`)}>julianday('now')) AND NOT ${selectionReceiptSql(table)})
  OR (${c}authorization_expires_at='${RESTRICTED_GRANT_EXPIRY}' AND ${restrictedReceiptLiveSql(table)}))`;}
/** Expiry instant (Julian day, UTC) of a stored expiry string, matching expiryMillis. New rows and receipts
 * store canonical UTC (`…Z`); rows written before that may carry any offset the create schema accepts
 * (±HH:MM up to ±23:59). SQLite's own parser rejects offsets above 14 hours, so the offset is applied here
 * by hand. A string with neither `Z` nor a ±HH:MM suffix yields NULL: it never counts as live, and
 * expiryMillis likewise refuses it, so it is never issued either. */
function expiryJulianSql(value:string){
 return `(CASE WHEN substr(${value},-1)='Z' THEN julianday(${value})
  WHEN substr(${value},-6,1) IN ('+','-') AND substr(${value},-3,1)=':' THEN julianday(substr(${value},1,length(${value})-6))
   -(CASE substr(${value},-6,1) WHEN '+' THEN 1 ELSE -1 END)*(CAST(substr(${value},-5,2) AS INTEGER)*60+CAST(substr(${value},-2,2) AS INTEGER))/1440.0
  END)`;}
const isoExpiry=z.iso.datetime({offset:true});
/** Milliseconds for an expiry the create schema accepts; NaN for anything else (treated as unusable). */
function expiryMillis(value:string){return isoExpiry.safeParse(value).success?Date.parse(value):Number.NaN;}
const CANONICAL_EXPIRY=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The one stored form of an expiry: canonical UTC ISO (`YYYY-MM-DDTHH:MM:SS.sssZ`), or undefined when that
 * instant has no such form. The schema accepts 9999-12-31T23:59:59-01:00, whose UTC instant falls in year
 * 10000 (`+010000-…`): the create schema, the Viewer's expiry check and SQLite would all reject or misread it. */
function canonicalExpiry(value:string|null):string|null|undefined{
 if(value===null)return null;
 const millis=expiryMillis(value);if(!Number.isFinite(millis))return undefined;
 const canonical=new Date(millis).toISOString();
 return CANONICAL_EXPIRY.test(canonical)&&isoExpiry.safeParse(canonical).success?canonical:undefined;
}
/** A create receipt that carries a selection belongs to a sentinel row only; on any other row it is a contradiction. */
function selectionReceiptSql(grantTable:string){return `EXISTS(SELECT 1 FROM viewer_direct_client_grant_mutation_receipts marked
  WHERE marked.grant_id=${grantTable}.id AND marked.action='grant.create' AND json_valid(marked.response_json)
   AND (json_extract(marked.response_json,'$.version') IN (2,3) OR json_type(marked.response_json,'$.exclusions') IS NOT NULL
    OR json_type(marked.response_json,'$.selection') IS NOT NULL))`;}
/** SQL form of the receipt checks in resolveRestrictedGrant. It is deliberately no stricter than that
 * function, so a grant the issuer would honour always counts toward the cap; a receipt it would reject
 * for a stricter reason can only be over-counted (never issued). */
function restrictedReceiptLiveSql(grantTable:string){const g=`${grantTable}.`,j=(path:string)=>`json_extract(receipt.response_json,'${path}')`;
 return `(SELECT count(*) FROM viewer_direct_client_grant_mutation_receipts receipt WHERE receipt.grant_id=${g}id AND receipt.action='grant.create')=1
  AND EXISTS(SELECT 1 FROM viewer_direct_client_grant_mutation_receipts receipt WHERE receipt.grant_id=${g}id AND receipt.action='grant.create'
   AND json_valid(receipt.response_json)
   AND ((${j('$.version')}=2 AND json_type(receipt.response_json,'$.exclusions')='object' AND json_type(receipt.response_json,'$.selection') IS NULL)
    OR (${j('$.version')}=3 AND json_type(receipt.response_json,'$.selection')='object' AND json_type(receipt.response_json,'$.exclusions') IS NULL))
   AND ${j('$.grant.grantId')}=${g}id AND ${j('$.grant.viewerProjectId')}=${g}viewer_project_id
   AND ${j('$.grant.scopeType')}='project' AND ${g}scope_type='project' AND ${j('$.grant.grantVersion')}=${g}grant_version
   AND ${j('$.grant.workspaceId')}=${g}workspace_id AND ${j('$.grant.sourceId')}=${g}source_id
   AND ${j('$.grant.permissions.measure')}=${g}can_measure AND ${j('$.grant.permissions.cameras')}=${g}can_view_cameras
   AND ${j('$.grant.permissions.download')}=${g}can_download
   AND ${j('$.recipientAuthorityPin.workspaceId')}=${g}workspace_id AND ${j('$.recipientAuthorityPin.sourceId')}=${g}source_id
   AND (json_type(receipt.response_json,'$.grant.expiresAt')='null'
    OR ${expiryJulianSql(j('$.grant.expiresAt'))}>julianday('now')))`;}
const MAX_REPLACED_GRANTS=100;
const REPLACEMENT_REVOCATION_BUDGET_MS=10_000;
/** The shares a new one takes the place of: exact ids and versions, unique. */
const replacesSchema=z.array(z.object({grantId:opaque,grantVersion:z.number().int().min(1)}).strict()).max(MAX_REPLACED_GRANTS)
 .refine(list=>new Set(list.map(item=>item.grantId)).size===list.length)
 .transform(list=>[...list].sort((left,right)=>left.grantId<right.grantId?-1:1));
export type DirectViewerReplaced={grantId:string;grantVersion:number};
/** Written to revoke_reason only by a replacement's own version-matching revocation; DELETE refuses the prefix. */
const REPLACED_PREFIX='replaced:';
const inputSchema=z.object({sourceId:source,workspaceId:opaque,viewerProjectId:opaque,taskId:opaque.nullable(),
 scopeType:z.enum(['project','task']),includeFuturePublished:z.boolean(),confirmedScope:z.literal(true),
 expiresAt:z.iso.datetime({offset:true}).nullable(),permissions:z.object({measure:z.boolean(),cameras:z.boolean(),download:z.boolean(),
  /** Model report download, chosen apart from other downloads. Left out: the share keeps the older rule (it follows download). */
  report:z.boolean().optional()}).strict(),selection:selectionSchema.optional(),replaces:replacesSchema.optional()}).strict()
 .refine(g=>g.scopeType==='project'?g.taskId===null&&g.includeFuturePublished:g.taskId!==null&&!g.includeFuturePublished&&g.selection===undefined&&g.replaces===undefined);
export class DirectViewerGrantError extends HTTPException {
 constructor(status:400|403|404|409|503,public readonly code:string,message:string,public readonly grantId?:string,
  /** For share_changed: the client's current shares in the project, for the next attempt. */
  public readonly grants?:DirectViewerReplaced[]){super(status,{message,cause:{code}});}
}
function fail(status:400|403|404|409|503,code:string,message:string):never{throw new DirectViewerGrantError(status,code,message);}
function db(env:Env){return env.DELIVERY_DB.withSession('first-primary');}
/** Operations shares Client's D1 authority table but only has its own
 * APPLICATION_KEY. Default this read path to the existing private-ingress pin;
 * explicit legacy mode/HMAC configuration retains the shared helper behavior. */
export function directViewerSourceProofEnvironment(env:Env):Env{
 const effective={...env};
 if(effective.PROJECT_ALPHA_PORTAL_APPLICATION_KEY===undefined)
  effective.PROJECT_ALPHA_PORTAL_APPLICATION_KEY=effective.APPLICATION_KEY;
 const hasExplicitMode=env.PROJECT_ALPHA_PORTAL_DIRECT_HTTP_ENABLED!==undefined;
 const hasLegacyHmacConfig=env.PROJECT_ALPHA_PORTAL_HMAC_KEY_ID!==undefined
  ||env.PROJECT_ALPHA_PORTAL_HMAC_SECRET!==undefined||env.PROJECT_ALPHA_PORTAL_PREVIOUS_HMAC_KEY_ID!==undefined
  ||env.PROJECT_ALPHA_PORTAL_PREVIOUS_HMAC_SECRET!==undefined;
 if(!hasExplicitMode&&!hasLegacyHmacConfig)effective.PROJECT_ALPHA_PORTAL_DIRECT_HTTP_ENABLED='false';
 return effective;
}
async function readDirectViewerSourceProof(env:Env,database:Pick<D1Database,'prepare'|'batch'>,sourceId:string){
 return readPortalProjectionSourceProof(directViewerSourceProofEnvironment(env),database,sourceId);
}
export async function readDirectViewerClientBusinessName(env:Env,sourceId:string):Promise<string>{
 const row=await env.OPS_DB.withSession('first-primary').prepare(`SELECT display_name FROM pa_connectors WHERE source_id=? AND read_visible=1`)
  .bind(sourceId).first<{display_name:string}>();
 return row?.display_name?.trim()||'Business';
}
/** Migration 0243 is applied: a share can keep its model report choice. Read each time; the answer can only change by a release. */
export async function directViewerGrantsStoreModelReport(env:Env):Promise<boolean>{
 return await db(env).prepare(`SELECT 1 present FROM pragma_table_info('viewer_direct_client_grants') WHERE name='can_download_report'`)
  .first<number>('present')===1;
}
export async function requireDirectViewerClientManage(env:Env,principal:StaffPrincipal){
 for(const permission of ['viewer.view','viewer.manage'] as const){const scope=await sqlScope(env,principal,permission);
  if(!scope.global||scope.deniedGlobal)fail(403,'forbidden','Global Viewer management permission required');}
}
export interface DirectViewerClientGrantRow {
 id:string;source_id:string;workspace_id:string;viewer_project_id:string;task_id:string|null;scope_type:'project'|'task';
 include_future_published:number;can_measure:number;can_view_cameras:number;can_download:number;authorization_expires_at:string|null;
 /** NULL, or absent before migration 0243: a share from before the model report choice. */
 can_download_report?:number|null;
 grant_version:number;status:'active'|'revoked';created_by_staff_id:string;created_at:string;updated_at:string;revoked_at:string|null;
 revoked_by_staff_id:string|null;revoke_reason:string|null;client_display_name?:string; selection?:Selection;
}
export type DirectViewerClientGrantPublicResult=ReturnType<typeof directViewerClientGrantView>;
export type DirectViewerClientRecipientAuthorityPin = Readonly<
 | {version:1;mode:'native_source';sourceId:string;workspaceId:string;sourceWorkspaceId:string;rootType:'organization'|'standalone_client';
    rootPublicId:string}
 | {version:1;mode:'operations_native';sourceId:string;workspaceId:string;sourceWorkspaceId:string;rootType:'organization'|'standalone_client';
    rootPublicId:string;authorityId:string;ownershipEpoch:number;claimOwnershipEpoch:number}>;
type CreateReceiptEnvelope = Readonly<{version:1;grant:unknown;recipientAuthorityPin:DirectViewerClientRecipientAuthorityPin}
 | {version:3;grant:unknown;recipientAuthorityPin:DirectViewerClientRecipientAuthorityPin;selection:Selection}>;
export function directViewerClientGrantView(r:DirectViewerClientGrantRow){return {grantId:r.id,sourceId:r.source_id,workspaceId:r.workspace_id,
 viewerProjectId:r.viewer_project_id,taskId:r.task_id,scopeType:r.scope_type,includeFuturePublished:!!r.include_future_published,
 permissions:{measure:!!r.can_measure,cameras:!!r.can_view_cameras,download:!!r.can_download,
  ...(r.can_download_report===0||r.can_download_report===1?{report:r.can_download_report===1}:{})},expiresAt:r.authorization_expires_at,
 grantVersion:r.grant_version,revokedAt:r.revoked_at,createdAt:r.created_at,clientDisplayName:r.client_display_name??null,...(r.selection?{selection:r.selection}:{})};}
function recipientSql(env:Env){return `SELECT w.id,w.project_alpha_source_id,mapping.source_workspace_id,root.display_name,w.root_type,
 COALESCE(w.pa_organization_public_id,w.pa_client_public_id) root_public_id,
 checkpoint.active_generation_id,checkpoint.source_sequence,root.source_version root_version,
 claim.client_authority_id claim_authority_id,claim.projection_source_id claim_source_id,
 claim.source_workspace_id claim_source_workspace_id,claim.ownership_epoch claim_ownership_epoch
 FROM portal_v2_workspaces w JOIN pa_portal_workspace_sources mapping ON mapping.workspace_id=w.id
 AND mapping.projection_source_id=w.project_alpha_source_id
 LEFT JOIN portal_client_authority_workspace_claims claim ON claim.workspace_id=w.id AND claim.state='active'
 JOIN portal_v2_directory_checkpoints checkpoint ON checkpoint.workspace_id=w.id
 JOIN portal_v2_directory_generations generation ON generation.id=checkpoint.active_generation_id
 AND generation.workspace_id=w.id AND generation.status='active' AND generation.complete=1
 JOIN portal_v2_directory_entities root ON root.workspace_id=w.id AND root.generation_id=generation.id
 AND root.entity_type=w.root_type AND root.public_id=COALESCE(w.pa_organization_public_id,w.pa_client_public_id) AND root.active=1
 WHERE w.status='active' AND w.legacy_account_id IS NULL AND ${portalRootAccessAllowedSql(env,'w')}`;}
interface Recipient {id:string;project_alpha_source_id:string;source_workspace_id:string;display_name:string;root_type:'organization'|'standalone_client';
 root_public_id:string;active_generation_id:string;source_sequence:number;root_version:string;
 claim_authority_id:string|null;claim_source_id:string|null;claim_source_workspace_id:string|null;claim_ownership_epoch:number|null}
type OperationsWorkspaceAuthorityPin={targetId:string;targetRevision:number;ownershipEpoch:number};
async function readCurrentOperationsWorkspaceAuthority(env:Env,row:Recipient):Promise<OperationsWorkspaceAuthorityPin|null>{
 if(!row.claim_authority_id||!row.claim_ownership_epoch||row.claim_source_id!==row.project_alpha_source_id
   ||row.claim_source_workspace_id!==row.source_workspace_id)return null;
 try{return await db(env).prepare(`SELECT workspace.target_id targetId,workspace.target_revision targetRevision,
   workspace.ownership_epoch ownershipEpoch
  FROM portal_client_authority_workspace_claims claim
  JOIN operations_portal_native_workspace_authority_heads workspace
    ON workspace.client_authority_id=claim.client_authority_id AND workspace.workspace_id=claim.workspace_id
      AND workspace.state='active' AND workspace.root_kind=?
  JOIN operations_portal_workspace_publication_heads publication
    ON publication.target_id=workspace.target_id AND publication.target_revision=workspace.target_revision
      AND publication.client_authority_id=workspace.client_authority_id AND publication.workspace_id=workspace.workspace_id
      AND publication.root_kind=workspace.root_kind AND publication.root_record_id=workspace.root_record_id
  JOIN operations_portal_workspace_publication_snapshots snapshot
    ON snapshot.snapshot_id=publication.snapshot_id AND snapshot.operation_id=publication.latest_operation_id
      AND snapshot.target_id=publication.target_id AND snapshot.revision=publication.revision
      AND snapshot.source_sequence=publication.source_sequence AND snapshot.snapshot_sha256=publication.snapshot_sha256
  JOIN operations_portal_workspace_publication_receipts publication_receipt
    ON publication_receipt.operation_id=publication.latest_operation_id AND publication_receipt.target_id=publication.target_id
      AND publication_receipt.resulting_revision=publication.revision AND publication_receipt.source_sequence=publication.source_sequence
      AND publication_receipt.snapshot_id=snapshot.snapshot_id AND publication_receipt.snapshot_sha256=snapshot.snapshot_sha256
  JOIN operations_portal_workspace_publication_history publication_history
    ON publication_history.operation_id=publication_receipt.operation_id AND publication_history.target_id=publication.target_id
      AND publication_history.revision=publication.revision AND publication_history.source_sequence=publication.source_sequence
      AND publication_history.snapshot_id=snapshot.snapshot_id AND publication_history.snapshot_sha256=snapshot.snapshot_sha256
  WHERE claim.workspace_id=? AND claim.client_authority_id=? AND claim.projection_source_id=?
    AND claim.source_workspace_id=? AND claim.ownership_epoch=? AND claim.state='active'`)
   .bind(row.root_type,row.id,row.claim_authority_id,row.claim_source_id,row.claim_source_workspace_id,row.claim_ownership_epoch)
   .first<OperationsWorkspaceAuthorityPin>();}catch{return null;}
}
async function recipient(env:Env,sourceId:string,workspaceId:string){
 const database=db(env);const row=await database.prepare(`${recipientSql(env)} AND w.id=? AND w.project_alpha_source_id=?`)
 .bind(workspaceId,sourceId).first<Recipient>();
 const proof=row&&await readDirectViewerSourceProof(env,database,sourceId);
 if(!row||!proof)fail(409,'relationship_missing','Client connection is unavailable; refresh the client connection');
 if(row.claim_authority_id!==null&&(row.claim_source_id!==sourceId||row.claim_source_workspace_id!==row.source_workspace_id
  ||!Number.isSafeInteger(row.claim_ownership_epoch)||row.claim_ownership_epoch! < 1))
  fail(409,'relationship_missing','Client authority changed; refresh the client connection');
 const operationsAuthority=row.claim_authority_id===null?null:await readCurrentOperationsWorkspaceAuthority(env,row);
 if(row.claim_authority_id!==null&&!operationsAuthority)
  fail(409,'relationship_missing','Operations client authority is unavailable; refresh the client connection');
 const pin:DirectViewerClientRecipientAuthorityPin=row.claim_authority_id===null?{
  version:1,mode:'native_source',sourceId:row.project_alpha_source_id,workspaceId:row.id,sourceWorkspaceId:row.source_workspace_id,
  rootType:row.root_type,rootPublicId:row.root_public_id,
 }:{version:1,mode:'operations_native',sourceId:row.project_alpha_source_id,workspaceId:row.id,
  sourceWorkspaceId:row.source_workspace_id,rootType:row.root_type,rootPublicId:row.root_public_id,
  authorityId:row.claim_authority_id,ownershipEpoch:operationsAuthority!.ownershipEpoch,claimOwnershipEpoch:row.claim_ownership_epoch!};
 return {row,guard:portalProjectionSourceGuard(proof),pin,operationsAuthority};
}
/** Client-portal read: every active grant of ONE client, checked one by one and hashed into
 * the portal's paging scope. The per-client cap of 100 (enforced on create) bounds that
 * per-request work, so more than 100 here means the cap was bypassed and the read fails
 * closed. Staff listing pages instead (listDirectViewerClientGrantWorkspace). */
export async function readDirectViewerClientGrants(env:Env,input:{sourceId:string;workspaceId:string;grantId?:string}){
 const parsed=z.object({sourceId:source,workspaceId:opaque,grantId:opaque.optional()}).strict().safeParse(input);
 if(!parsed.success)fail(400,'invalid_request','Invalid client grant selector');
 const rows=await db(env).prepare(`SELECT * FROM viewer_direct_client_grants WHERE source_id=? AND workspace_id=?
 AND ${effectiveGrantSql()}
 ${input.grantId?'AND id=?':''} ORDER BY id LIMIT 101`).bind(input.sourceId,input.workspaceId,...(input.grantId?[input.grantId]:[])).all<DirectViewerClientGrantRow>();
 if(rows.results.length>100)fail(503,'grant_limit','Client Viewer grant limit exceeded');return (await resolveRestrictedGrants(env, rows.results)).filter(row => row !== null);
}
type PickerRecipient=Recipient&{sort_name?:string;workspace_display_name?:string;sign_in_ready?:number|null};
export interface DirectViewerPickerClient {sourceId:string;workspaceId:string;displayName:string;businessName:string;
 organizationName?:string|null;rootType?:'organization'|'standalone_client';signInReady?:boolean}
/** True when someone can sign in to the workspace: an active projected portal principal or an
 * active, unrevoked, unexpired member. A grant to a workspace without either reaches nobody. */
const SIGN_IN_READY_SQL=`(EXISTS(SELECT 1 FROM pa_portal_principals ready_principal WHERE ready_principal.workspace_id=w.id AND ready_principal.status='active')
 OR EXISTS(SELECT 1 FROM portal_v2_workspace_memberships ready_member WHERE ready_member.workspace_id=w.id AND ready_member.status='active'
  AND ready_member.revoked_at IS NULL AND (ready_member.expires_at IS NULL OR datetime(ready_member.expires_at)>datetime('now')))) sign_in_ready`;
function base64url(text:string){let binary='';for(const byte of new TextEncoder().encode(text))binary+=String.fromCharCode(byte);
 return btoa(binary).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');}
export function encodeDirectViewerClientCursor(sortName:string,workspaceId:string){return `v1.${base64url(JSON.stringify([sortName,workspaceId]))}`;}
export function decodeDirectViewerClientCursor(cursor:string):[string,string]{
 try{const encoded=cursor.slice(3).replace(/-/g,'+').replace(/_/g,'/');
  const binary=atob(encoded+'='.repeat((4-encoded.length%4)%4));
  const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(binary,character=>character.charCodeAt(0))));
  if(Array.isArray(value)&&value.length===2&&typeof value[0]==='string'&&value[0].length<=1000
   &&typeof value[1]==='string'&&opaque.safeParse(value[1]).success)return [value[0],value[1]];
 }catch{/* fall through to a safe invalid-request error */}
 fail(400,'invalid_request','Invalid client picker cursor');
}
const EMAIL_SEARCH_SCHEMA={pa_portal_principals:['workspace_id','identity_id','email_hint','status'],
 portal_v2_identities:['id','verified_email','status','revoked_at'],
 portal_v2_workspace_memberships:['workspace_id','identity_id','status','revoked_at','expires_at']} as const;
async function principalEmailSearchReady(database:Pick<D1Database,'prepare'>):Promise<boolean>{
 for(const [table,required] of Object.entries(EMAIL_SEARCH_SCHEMA)){
  const columns=await database.prepare(`SELECT name FROM pragma_table_info(?)`).bind(table).all<{name:string}>().catch(()=>({results:[]}));
  const names=new Set(columns.results.map(column=>column.name));
  if(!required.every(name=>names.has(name)))return false;
 }
 return true;
}
/** Staff picker search. Matching is literal (instr, never LIKE) and case-insensitive (ASCII
 * case folding, as SQLite lower()) over the client's directory name, its workspace
 * (business/organisation) name and the email of a current member of that same workspace,
 * using the Client Hub contact-search rules: active principal, active unrevoked identity and an
 * active, unrevoked, unexpired membership. Emails are matched only, never returned. */
async function pickerRows(env:Env,database:Pick<D1Database,'prepare'>,q:z.infer<typeof directViewerClientGrantListQuerySchema>){
 const search=q.q??'';
 if(q.include===undefined)return database.prepare(`${recipientSql(env)} AND w.id>? AND (?='' OR instr(lower(root.display_name),lower(?))>0)
 ORDER BY w.id LIMIT ?`).bind(q.cursor??'',search,search,q.limit+1).all<PickerRecipient>();
 const after=q.cursor?decodeDirectViewerClientCursor(q.cursor):null,schemaReady=await principalEmailSearchReady(database),email=search!==''&&schemaReady;
 return database.prepare(`SELECT * FROM (SELECT recipient.*,lower(recipient.display_name) sort_name FROM (
 ${recipientSql(env).replace('SELECT w.id,',`SELECT w.id,w.display_name workspace_display_name,${schemaReady?SIGN_IN_READY_SQL:'NULL sign_in_ready'},`)}
 AND (?='' OR instr(lower(root.display_name),lower(?))>0 OR instr(lower(w.display_name),lower(?))>0
 ${email?`OR EXISTS(SELECT 1 FROM pa_portal_principals principal
  JOIN portal_v2_identities identity ON identity.id=principal.identity_id AND identity.status='active' AND identity.revoked_at IS NULL
  JOIN portal_v2_workspace_memberships membership ON membership.workspace_id=w.id AND membership.identity_id=identity.id
   AND membership.status='active' AND membership.revoked_at IS NULL
   AND (membership.expires_at IS NULL OR membership.expires_at>datetime('now'))
  WHERE principal.workspace_id=w.id AND principal.status='active'
   AND (instr(lower(principal.email_hint),lower(?))>0 OR instr(lower(COALESCE(identity.verified_email,'')),lower(?))>0))`:''})) recipient)
 WHERE (? IS NULL OR sort_name>? OR (sort_name=? AND id>?)) ORDER BY sort_name,id LIMIT ?`)
 .bind(search,search,search,...(email?[search,search]:[]),after?.[0]??null,after?.[0]??null,after?.[0]??null,after?.[1]??'',q.limit+1)
 .all<PickerRecipient>();
}
/** The list as the Viewer's signed bridge sends it: the Viewer refuses any client key it does not know, so signInReady (Ops Quick share only) stays here. */
export function viewerWorkspaceClientList<T extends {clients:Array<{signInReady?:boolean}>}>(list:T):T{
 return {...list,clients:list.clients.map(({signInReady:_signInReady,...client})=>client)};
}
export async function listDirectViewerClientGrantWorkspace(env:Env,principal:StaffPrincipal,query:unknown={}){
 await requireDirectViewerClientManage(env,principal);const parsed=directViewerClientGrantListQuerySchema.safeParse(query);
 if(!parsed.success)fail(400,'invalid_request','Invalid client picker query');const q=parsed.data,database=db(env);
 const picker=q.include===undefined?'legacy':'named',wantClients=q.include!=='grants',wantGrants=q.include!=='clients';
 const clients:DirectViewerPickerClient[]=[];let clientsNextCursor:string|null=null;
 if(wantClients){
  const rows=await pickerRows(env,database,q);
  const page=rows.results.slice(0,q.limit),businessNames=new Map<string,string>(),sourceReadiness=new Map<string,boolean>();
  for(const row of page){
   if(row.claim_authority_id!==null&&!await readCurrentOperationsWorkspaceAuthority(env,row))continue;
   if(!sourceReadiness.has(row.project_alpha_source_id))sourceReadiness.set(row.project_alpha_source_id,
    !!await readDirectViewerSourceProof(env,database,row.project_alpha_source_id));
   if(!sourceReadiness.get(row.project_alpha_source_id))continue;
   if(!businessNames.has(row.project_alpha_source_id))businessNames.set(row.project_alpha_source_id,await readDirectViewerClientBusinessName(env,row.project_alpha_source_id));
   const base={sourceId:row.project_alpha_source_id,workspaceId:row.id,displayName:row.display_name,
    businessName:businessNames.get(row.project_alpha_source_id)!};
   if(picker==='legacy'){clients.push(base);continue;}
   const organization=row.workspace_display_name?.trim()||'';
   clients.push({...base,rootType:row.root_type,...(row.sign_in_ready===null||row.sign_in_ready===undefined?{}:{signInReady:row.sign_in_ready===1}),
    organizationName:organization&&organization.toLowerCase()!==row.display_name.trim().toLowerCase()?organization:null});}
  // The cursor follows the last row read, so rows skipped above never cause a gap or repeat.
  const last=page.at(-1);
  if(rows.results.length>q.limit&&last)clientsNextCursor=picker==='legacy'?last.id:encodeDirectViewerClientCursor(last.sort_name!,last.id);
 }
 let grants:DirectViewerClientGrantRow[]=[],grantsNextCursor:string|null=null;
 if(wantGrants){
  const rows=await database.prepare(`SELECT grant_row.*,w.display_name client_display_name FROM viewer_direct_client_grants grant_row
  JOIN portal_v2_workspaces w ON w.id=grant_row.workspace_id AND w.project_alpha_source_id=grant_row.source_id
  WHERE grant_row.status='active' AND (? IS NULL OR grant_row.viewer_project_id=?) AND grant_row.id>? ORDER BY grant_row.id LIMIT ?`)
  .bind(q.viewerProjectId??null,q.viewerProjectId??null,q.grantsCursor??'',DIRECT_VIEWER_GRANT_PAGE_SIZE+1).all<DirectViewerClientGrantRow>();
  // A caller that does not page (no `include`) keeps the old visible failure instead of a silently short list.
  if(picker==='legacy'&&q.grantsCursor===undefined&&rows.results.length>DIRECT_VIEWER_GRANT_PAGE_SIZE)
   fail(503,'grant_limit','Filter Viewer grants by project');
  grants=rows.results.slice(0,DIRECT_VIEWER_GRANT_PAGE_SIZE);
  if(rows.results.length>DIRECT_VIEWER_GRANT_PAGE_SIZE)grantsNextCursor=grants.at(-1)!.id;
 }
 return {clients,clientsNextCursor,grantsNextCursor,...(q.include==='clients'?{}:{capabilities:{replaces:true}}),
  // Beside the list, not in capabilities: a Viewer from before it drops unknown list keys but refuses unknown capabilities.
  ...(q.include!=='clients'&&await directViewerGrantsStoreModelReport(env)?{modelReport:true as const}:{}),
  grants:(await resolveRestrictedGrants(env, grants, true)).map((row, index) => directViewerClientGrantView(row
   // A row whose receipt contradicts it gives no access: staff see it as ended, never as a whole project.
   ?? { ...grants[index]!, authorization_expires_at: RESTRICTED_GRANT_EXPIRY }))};
}
/** The selection an exact v2 or v3 envelope carries; null when the envelope is neither. Mixed or extra keys are neither. */
function envelopeSelection(envelope: Record<string, unknown>): Selection | null {
 const shape = Object.keys(envelope).sort().join(',');
 if (envelope.version === 3 && shape === 'grant,recipientAuthorityPin,selection,version') {
  const parsed = selectionSchema.safeParse(envelope.selection);
  return parsed.success ? parsed.data : null;
 }
 if (envelope.version === 2 && shape === 'exclusions,grant,recipientAuthorityPin,version') {
  const parsed = legacyExclusionsSchema.safeParse(envelope.exclusions);
  return parsed.success ? { version: 1, mode: 'except', folderIds: parsed.data.folderIds, taskIds: parsed.data.taskIds } : null;
 }
 return null;
}
function validCreateReceiptEnvelope(envelope: Record<string, unknown>): boolean {
 if (envelope.version === 1) return Object.keys(envelope).sort().join(',') === 'grant,recipientAuthorityPin,version';
 return envelopeSelection(envelope) !== null;
}

// An older reader sees an ended grant. A v2 or v3 receipt must prove the exact immutable creation before the
// effective expiry is restored or the selection applied; on a row without the sentinel it is a contradiction.
async function resolveRestrictedGrants(env: Env, rows: DirectViewerClientGrantRow[], includeExpired = false) {
 if (!rows.length) return [];
 // One read for the whole page: every row needs its receipts, and a read per row would be a hundred of them.
 const found = await db(env).prepare(`SELECT grant_id,response_json FROM viewer_direct_client_grant_mutation_receipts
   WHERE action='grant.create' AND grant_id IN (SELECT value FROM json_each(?))`)
  .bind(JSON.stringify(rows.map(row => row.id))).all<{grant_id:string;response_json:string}>();
 const receipts = new Map<string, string[]>();
 for (const item of found.results) receipts.set(item.grant_id, [...receipts.get(item.grant_id) ?? [], item.response_json]);
 return rows.map(row => resolveRestrictedGrant(row, receipts.get(row.id) ?? [], includeExpired));
}
function resolveRestrictedGrant(row: DirectViewerClientGrantRow, receipts: string[], includeExpired: boolean): DirectViewerClientGrantRow | null {
 if (row.authorization_expires_at !== RESTRICTED_GRANT_EXPIRY) return receipts.some(carriesSelection) ? null : row;
 if (receipts.length !== 1) return null;
 let envelope: Record<string, unknown>;
 try { envelope = JSON.parse(receipts[0]!); } catch { return null; }
 const selection = envelope && typeof envelope === 'object' && !Array.isArray(envelope) ? envelopeSelection(envelope) : null;
 if (!selection || !validRecipientAuthorityPin(envelope.recipientAuthorityPin)) return null;
 const grant = envelope.grant;
 if (!validCreateReceiptGrant(grant) || grant.grantId !== row.id || grant.viewerProjectId !== row.viewer_project_id
   || grant.scopeType !== 'project' || row.scope_type !== 'project' || grant.grantVersion !== row.grant_version
   || grant.workspaceId !== row.workspace_id || grant.sourceId !== row.source_id
   || grant.permissions.measure !== (row.can_measure === 1) || grant.permissions.cameras !== (row.can_view_cameras === 1)
   || grant.permissions.download !== (row.can_download === 1)
   || (grant.permissions.report === undefined ? null : grant.permissions.report ? 1 : 0) !== (row.can_download_report ?? null)
   || envelope.recipientAuthorityPin.workspaceId !== row.workspace_id
   || envelope.recipientAuthorityPin.sourceId !== row.source_id) return null;
 if (grant.expiresAt !== null && (!Number.isFinite(expiryMillis(grant.expiresAt))
   || (!includeExpired && expiryMillis(grant.expiresAt) <= Date.now()))) return null;
 // A receipt written before canonical storage keeps its original string if it has no canonical form.
 return { ...row, authorization_expires_at: canonicalExpiry(grant.expiresAt) ?? grant.expiresAt, selection };
}
/** Deliberately loose: any sign of a selection, however malformed. */
function carriesSelection(responseJson: string): boolean {
 try {
  const value = JSON.parse(responseJson) as Record<string, unknown> | null;
  return !!value && typeof value === 'object' && (value.version === 2 || value.version === 3 || 'exclusions' in value || 'selection' in value);
 } catch { return false; }
}

async function receipt(env:Env,actor:string,idempotencyKey:string,fingerprint:string){
 const row=await db(env).prepare(`SELECT request_fingerprint,grant_id,response_json FROM viewer_direct_client_grant_mutation_receipts
 WHERE actor_staff_id=? AND idempotency_key=?`).bind(actor,idempotencyKey).first<{request_fingerprint:string;grant_id:string;response_json:string}>();
 if(row&&row.request_fingerprint!==fingerprint)fail(409,'idempotency_conflict','Idempotency key already used for another request');
 return row?{grantId:row.grant_id,response:JSON.parse(row.response_json)}:null;
}
function createReceiptGrant(value:unknown,expectedGrantId:string,selection?:Selection):DirectViewerClientGrantPublicResult {
 if(value&&typeof value==='object'&&!Array.isArray(value)&&('recipientAuthorityPin' in value||'version' in value)){
  const envelope=value as Record<string,unknown>,grant=envelope.grant;
  if(!validCreateReceiptEnvelope(envelope)||!('grant'in envelope)||!('recipientAuthorityPin'in envelope)
    ||JSON.stringify(selection??null)!==JSON.stringify(envelopeSelection(envelope))
    ||!validRecipientAuthorityPin(envelope.recipientAuthorityPin)||!validCreateReceiptGrant(grant)
    ||grant.grantId!==expectedGrantId||grant.workspaceId!==envelope.recipientAuthorityPin.workspaceId
    ||grant.sourceId!==envelope.recipientAuthorityPin.sourceId)
   fail(503,'grant_receipt_unavailable','Viewer share receipt is unavailable; contact support');
  return grant;
 }
 if(selection!==undefined||!validCreateReceiptGrant(value)||value.grantId!==expectedGrantId)
  fail(503,'grant_receipt_unavailable','Viewer share receipt is unavailable; contact support');
 return value;
}
function createReceiptAuthorityPin(value:unknown):DirectViewerClientRecipientAuthorityPin|null{
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const envelope=value as Record<string,unknown>;
 return validCreateReceiptEnvelope(envelope)&&validRecipientAuthorityPin(envelope.recipientAuthorityPin)?envelope.recipientAuthorityPin:null;
}
async function workspaceHasClaimHistory(env:Env,workspaceId:string):Promise<boolean>{
 const database=db(env);
 const present=await database.prepare(`SELECT 1 present FROM sqlite_master WHERE type='table'
   AND name='portal_client_authority_workspace_claims'`).first<number>('present');
 if(present!==1)return false;
 return !!await database.prepare(`SELECT 1 FROM portal_client_authority_workspace_claims WHERE workspace_id=? LIMIT 1`)
  .bind(workspaceId).first();
}
function validCreateReceiptGrant(value:unknown):value is DirectViewerClientGrantPublicResult{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const grant=value as Record<string,unknown>,keys=['grantId','sourceId','workspaceId','viewerProjectId','taskId','scopeType',
  'includeFuturePublished','permissions','expiresAt','grantVersion','revokedAt','createdAt','clientDisplayName'];
 if(Object.keys(grant).length!==keys.length||Object.keys(grant).some(key=>!keys.includes(key)))return false;
 const permissions=grant.permissions;
 if(!permissions||typeof permissions!=='object'||Array.isArray(permissions))return false;
 const permission=permissions as Record<string,unknown>;
 return typeof grant.grantId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(grant.grantId)
  &&typeof grant.sourceId==='string'&&/^project-alpha:[a-z0-9][a-z0-9_-]{0,63}$/.test(grant.sourceId)
  &&typeof grant.workspaceId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(grant.workspaceId)
  &&typeof grant.viewerProjectId==='string'&&typeof grant.scopeType==='string'
  &&(grant.scopeType==='task'?typeof grant.taskId==='string'&&grant.includeFuturePublished===false
    :grant.scopeType==='project'&&grant.taskId===null&&grant.includeFuturePublished===true)
  &&Object.keys(permission).every(key=>['measure','cameras','download','report'].includes(key))
  &&typeof permission.measure==='boolean'&&typeof permission.cameras==='boolean'
  &&typeof permission.download==='boolean'&&(permission.report===undefined||typeof permission.report==='boolean')&&(grant.expiresAt===null||typeof grant.expiresAt==='string')
  &&grant.grantVersion===1&&grant.revokedAt===null&&typeof grant.createdAt==='string'
  &&(grant.clientDisplayName===null||typeof grant.clientDisplayName==='string');
}
function validRecipientAuthorityPin(value:unknown):value is DirectViewerClientRecipientAuthorityPin {
 if(!value||typeof value!=='object'||Array.isArray(value))return false;
 const pin=value as Record<string,unknown>;
 const common=['version','mode','sourceId','workspaceId','sourceWorkspaceId','rootType','rootPublicId'];
 const expected=pin.mode==='native_source'?common:pin.mode==='operations_native'?[...common,'authorityId','ownershipEpoch','claimOwnershipEpoch']:[];
 if(expected.length===0||Object.keys(pin).length!==expected.length||Object.keys(pin).some(key=>!expected.includes(key)))return false;
 return pin.version===1&&(pin.mode==='native_source'||pin.mode==='operations_native')
  &&typeof pin.sourceId==='string'&&/^project-alpha:[a-z0-9][a-z0-9_-]{0,63}$/.test(pin.sourceId)
  &&typeof pin.workspaceId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(pin.workspaceId)
  &&typeof pin.sourceWorkspaceId==='string'&&pin.sourceWorkspaceId.length>0&&pin.sourceWorkspaceId.length<=200
  &&(pin.rootType==='organization'||pin.rootType==='standalone_client')
  &&typeof pin.rootPublicId==='string'&&pin.rootPublicId.length>0&&pin.rootPublicId.length<=191
  &&(pin.mode==='native_source'||(typeof pin.authorityId==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(pin.authorityId)
    &&Number.isSafeInteger(pin.ownershipEpoch)&&Number(pin.ownershipEpoch)>0
    &&Number.isSafeInteger(pin.claimOwnershipEpoch)&&Number(pin.claimOwnershipEpoch)>0));
}
export async function readDirectViewerClientGrantAuthorityPin(env:Env,grantId:string):Promise<DirectViewerClientRecipientAuthorityPin|null>{
 const rows=await db(env).prepare(`SELECT response_json FROM viewer_direct_client_grant_mutation_receipts
  WHERE grant_id=? AND action='grant.create' ORDER BY created_at LIMIT 2`).bind(grantId).all<{response_json:string}>();
 if(rows.results.length===0)return null;
 if(rows.results.length!==1)throw new Error('direct-viewer-grant-authority-receipt-ambiguous');
 let value:unknown;
 try{value=JSON.parse(rows.results[0]!.response_json);}catch{throw new Error('direct-viewer-grant-authority-receipt-invalid');}
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('direct-viewer-grant-authority-receipt-invalid');
 const envelope=value as Record<string,unknown>;
 // Existing raw public-result receipts remain identifiable as legacy. Anything
 // claiming to be a versioned envelope must validate fully or deny the read.
 if(!('recipientAuthorityPin'in envelope)&&!('version'in envelope))return null;
 if(!validCreateReceiptEnvelope(envelope)||!('grant'in envelope)||!('recipientAuthorityPin'in envelope))
  throw new Error('direct-viewer-grant-authority-receipt-invalid');
 const grant=envelope.grant,pin=envelope.recipientAuthorityPin;
 if(!validCreateReceiptGrant(grant)||grant.grantId!==grantId||!validRecipientAuthorityPin(pin)
  ||grant.workspaceId!==pin.workspaceId||grant.sourceId!==pin.sourceId)
  throw new Error('direct-viewer-grant-authority-receipt-invalid');
 return pin;
}
export function directViewerGrantMatchesRecipientAuthority(pin:DirectViewerClientRecipientAuthorityPin|null,
 context:{mode:'native'|'operations_native';sourceId:string;workspaceId:string;sourceWorkspaceId:string;rootType:'organization'|'standalone_client';
  rootPublicId:string;authorityId?:string;ownershipEpoch?:number;authorityOwnershipEpoch?:number}):boolean{
 if(!pin||pin.version!==1||pin.mode!==(context.mode==='native'?'native_source':'operations_native')
  ||pin.sourceId!==context.sourceId||pin.workspaceId!==context.workspaceId||pin.sourceWorkspaceId!==context.sourceWorkspaceId
  ||pin.rootType!==context.rootType||pin.rootPublicId!==context.rootPublicId)return false;
 return pin.mode==='native_source'||(pin.authorityId===context.authorityId&&pin.ownershipEpoch===context.authorityOwnershipEpoch
  &&pin.claimOwnershipEpoch===context.ownershipEpoch);
}
function mutationStatements(database:Pick<D1Database,'prepare'>,principal:StaffPrincipal,idempotencyKey:string,fingerprint:string,id:string,
 action:string,response:unknown,now:string,storedResponse:unknown=response){return [
 database.prepare(`INSERT INTO viewer_direct_client_grant_mutation_receipts VALUES(?,?,?,?,?,?,?)`)
 .bind(principal.id,idempotencyKey,action,fingerprint,id,JSON.stringify(storedResponse),now),
 database.prepare(`INSERT INTO viewer_direct_client_grant_audit VALUES(?,?,?,?,?,?,?)`)
 .bind(crypto.randomUUID(),id,action,principal.id,idempotencyKey,JSON.stringify(response),now)];}
/** Every listed share, and no other, was revoked by this very batch, and no other share of this client in this project is
 * active. Bound as: marker, count, marker, source, workspace, project, listed, count, source, workspace, project. */
const REPLACEMENT_PROOF_SQL=`
 AND (SELECT count(*) FROM viewer_direct_client_grants marked WHERE marked.revoke_reason=?)=?
 AND (SELECT count(*) FROM viewer_direct_client_grants marked WHERE marked.revoke_reason=? AND marked.status='revoked'
  AND marked.source_id=? AND marked.workspace_id=? AND marked.viewer_project_id=?
  AND EXISTS(SELECT 1 FROM json_each(?) item WHERE json_extract(item.value,'$.grantId')=marked.id AND json_extract(item.value,'$.grantVersion')=marked.grant_version))=?
 AND NOT EXISTS(SELECT 1 FROM viewer_direct_client_grants other WHERE other.source_id=? AND other.workspace_id=? AND other.viewer_project_id=? AND other.status='active')`;
type ShareTarget={sourceId:string;workspaceId:string;viewerProjectId:string};
async function requireCurrentShares(database:Pick<D1Database,'prepare'>,g:ShareTarget,replaces:DirectViewerReplaced[]){
 const rows=(await database.prepare(`SELECT id grantId,grant_version grantVersion FROM viewer_direct_client_grants
  WHERE source_id=? AND workspace_id=? AND viewer_project_id=? AND status='active' ORDER BY id LIMIT ?`)
  .bind(g.sourceId,g.workspaceId,g.viewerProjectId,MAX_REPLACED_GRANTS+1).all<DirectViewerReplaced>()).results;
 if(rows.length>MAX_REPLACED_GRANTS)
  fail(409,'share_replacement_limit',`This client has more than ${MAX_REPLACED_GRANTS} shares in this project. Revoke shares they no longer need one at a time, then try again.`);
 const current=rows.map(row=>({grantId:row.grantId,grantVersion:row.grantVersion}));
 if(JSON.stringify(current.sort((left,right)=>left.grantId<right.grantId?-1:1))!==JSON.stringify(replaces))
  throw new DirectViewerGrantError(409,'share_changed','This client’s shares in the project changed. Check them and try again',undefined,current);
}
async function remainingShares(database:Pick<D1Database,'prepare'>,g:ShareTarget,listed:string){
 return await database.prepare(`SELECT count(*) n FROM viewer_direct_client_grants WHERE source_id=? AND workspace_id=? AND ${effectiveGrantSql()}
  AND id NOT IN (SELECT json_extract(item.value,'$.grantId') FROM json_each(?) item)`).bind(g.sourceId,g.workspaceId,listed).first<number>('n')??0;
}
/** Deliver what can be delivered now; the rest stays queued for the existing drain, and is said to be pending. */
async function drainReplaced(env:Env,replaces:DirectViewerReplaced[]){
 const listed=JSON.stringify(replaces);
 if(replaces.length)await drainDirectViewerClientGrantRevocations(env,{
  limit:25,grantIds:replaces.map(item=>item.grantId),deadlineAt:Date.now()+REPLACEMENT_REVOCATION_BUDGET_MS,
 });
 const open=await db(env).prepare(`SELECT count(*) n FROM viewer_direct_client_grant_revocations WHERE status<>'complete'
  AND EXISTS(SELECT 1 FROM json_each(?) item WHERE json_extract(item.value,'$.grantId')=grant_id AND json_extract(item.value,'$.grantVersion')=grant_version)`)
  .bind(listed).first<number>('n');
 return {pending:(open??0)>0,revokedGrants:replaces.length};
}
/** notifyClient asks for the client email. Only a new share asks; a replay or a refusal never does. */
export async function createDirectViewerClientGrant(input:{env:Env;principal:StaffPrincipal;grant:unknown;idempotencyKey:string;request:Request;notifyClient?:boolean})
 :Promise<{grant:DirectViewerClientGrantPublicResult;replayed:boolean;sessionRevocation?:{pending:boolean;revokedGrants:number}}>{
 const {env,principal}=input;await requireDirectViewerClientManage(env,principal);const parsed=inputSchema.safeParse(input.grant);
 if(!parsed.success||!key.safeParse(input.idempotencyKey).success)fail(400,'invalid_request','Invalid Viewer sharing request');
 const {replaces,...g}=parsed.data,fingerprint=await sha256(JSON.stringify(replaces?['direct.replace',g,replaces]:['direct.create',g]));
 const readCommittedResult=async()=>{
  const prior=await receipt(env,principal.id,input.idempotencyKey,fingerprint);
  if(!prior)return null;
  const priorPin=createReceiptAuthorityPin(prior.response),current=await recipient(env,g.sourceId,g.workspaceId);
  // Pre-pin receipts cannot establish that a share was created for a later Operations owner.
  if((priorPin&&JSON.stringify(priorPin)!==JSON.stringify(current.pin))
   ||(!priorPin&&(current.pin.mode==='operations_native'||await workspaceHasClaimHistory(env,g.workspaceId))))
   fail(409,'relationship_missing','Client authority changed; refresh the client connection');
  const grant=createReceiptGrant(prior.response,prior.grantId,g.selection);
  return {grant,replayed:true,...(replaces?{sessionRevocation:await drainReplaced(env,replaces)}:{})};
 };
 const prior=await readCommittedResult();if(prior)return prior;
 // After the replay check, so an already committed request still replays; before any read or write.
 const expiresAt=canonicalExpiry(g.expiresAt);
 if(expiresAt===undefined)fail(400,'expired_at_invalid','Expiration is outside the supported range');
 if(expiresAt!==null&&Date.parse(expiresAt)<=Date.now())fail(400,'expired_at_invalid','Expiration must be in the future');
 // A database from before migration 0243 cannot keep the choice: refuse it rather than drop it.
 const report=g.permissions.report;
 if(report!==undefined&&!await directViewerGrantsStoreModelReport(env))
  fail(409,'model_report_unsupported','Operations must be updated before a share can set the model report. Nothing was shared.');
 // Names for the client email, read from the catalog this share was checked against.
 let shareNames:{projectName:string;taskName:string|null}={projectName:'',taskName:null};
 try{
  const catalog=await viewerServiceClient(env).clientDeliveryCatalog({projectId:g.viewerProjectId,...(g.taskId?{taskId:g.taskId}:{}),...(g.selection?{selection:g.selection,validateSelection:true}:{})});
  if(catalog.project.id!==g.viewerProjectId)fail(409,'task_not_in_project','Viewer project does not match');
  if(g.taskId&&(catalog.tasks.length!==1||catalog.tasks[0]?.id!==g.taskId))fail(409,'task_not_published','Task is not published in this project');
  shareNames={projectName:catalog.project.displayName,taskName:g.taskId?catalog.tasks[0]?.displayName??null:null};
 }catch(error){
  // A competing replacement can commit while this request waits for the Viewer.
  if(replaces){const replay=await readCommittedResult();if(replay)return replay;}
  if(error instanceof ViewerServiceError){
   if(error.code==='unsupported')fail(409,'selection_unsupported','The Viewer must be updated before it can share part of a project');
   if(error.code==='not_found')fail(409,g.taskId?'task_not_published':g.selection?'selection_not_in_project':'relationship_missing',g.taskId
    ?'This task is not currently published in the selected Viewer project':g.selection?'A chosen folder or task is no longer in this Viewer project':'This Viewer project is unavailable');
   fail(503,'viewer_unavailable','Viewer is temporarily unavailable. Please try again.');
  }
  throw error;
 }
 // Recheck recipient authority after the remote catalog request, then pin it in the INSERT itself.
 const {row,guard,operationsAuthority,pin}=await recipient(env,g.sourceId,g.workspaceId),database=db(env),id=crypto.randomUUID(),now=new Date().toISOString();
 const listed=JSON.stringify(replaces??[]),marker=`${REPLACED_PREFIX}${id}`;
 // A replacement checks inside the try below: the other request under this key may have committed while this one waited
 // for the Viewer, and its receipt then decides before any conflict does.
 if(!replaces){
  const duplicate=await database.prepare(`SELECT id FROM viewer_direct_client_grants WHERE source_id=? AND workspace_id=? AND viewer_project_id=?
  AND scope_type=? AND task_id IS ? AND status='active'`).bind(g.sourceId,g.workspaceId,g.viewerProjectId,g.scopeType,g.taskId).first<{id:string}>();
  if(duplicate)throw new DirectViewerGrantError(409,'duplicate_active_grant','Client already has this share',duplicate.id);
 }
 // Real limit, not a listing artefact: the client portal reads all of one client's grants per request.
 // Checked here for a clear early answer and again inside the INSERT so concurrent creates cannot pass it.
 const requireRoom=async()=>{if(await remainingShares(database,g,listed)>=DIRECT_VIEWER_GRANTS_PER_CLIENT)fail(409,'grant_limit','Client Viewer grant limit reached');};
 if(!replaces)await requireRoom();
 const result={grantId:id,sourceId:g.sourceId,workspaceId:g.workspaceId,viewerProjectId:g.viewerProjectId,taskId:g.taskId,scopeType:g.scopeType,
 includeFuturePublished:g.includeFuturePublished,permissions:g.permissions,expiresAt,grantVersion:1,revokedAt:null,createdAt:now,clientDisplayName:row.display_name};
 try{if(replaces){await requireCurrentShares(database,g,replaces);await requireRoom();}
 await database.batch([
 // A replacement is one batch. The marker names this attempt's fresh id and is written only where id, version, client,
 // project and active status all match; the immutability trigger keeps a revoked row, and so the marker, as it is.
 ...(replaces?[
  database.prepare(`UPDATE viewer_direct_client_grants SET status='revoked',revoked_at=?,revoked_by_staff_id=?,revoke_reason=?,updated_at=?
   WHERE source_id=? AND workspace_id=? AND viewer_project_id=? AND status='active'
   AND EXISTS(SELECT 1 FROM json_each(?) item WHERE json_extract(item.value,'$.grantId')=viewer_direct_client_grants.id
    AND json_extract(item.value,'$.grantVersion')=viewer_direct_client_grants.grant_version)`)
   .bind(now,principal.id,marker,now,g.sourceId,g.workspaceId,g.viewerProjectId,listed),
  database.prepare(`INSERT OR IGNORE INTO viewer_direct_client_grant_revocations(grant_id,grant_version,created_at)
   SELECT id,grant_version,? FROM viewer_direct_client_grants WHERE revoke_reason=? AND status='revoked'`).bind(now,marker),
 ]:[]),
 database.prepare(`INSERT INTO viewer_direct_client_grants(id,source_id,workspace_id,viewer_project_id,task_id,scope_type,include_future_published,
 can_measure,can_view_cameras,can_download,${report===undefined?'':'can_download_report,'}authorization_expires_at,grant_version,status,created_by_staff_id,created_at,updated_at)
 SELECT ?,?,?,?,?,?,?,?,?,?,${report===undefined?'':'?,'}?,1,'active',?,?,? WHERE (${guard.sql})${replaces?REPLACEMENT_PROOF_SQL:''}
 AND (SELECT count(*) FROM viewer_direct_client_grants cap WHERE cap.source_id=? AND cap.workspace_id=? AND ${effectiveGrantSql('cap')})<?
 AND EXISTS(${recipientSql(env)} AND w.id=? AND w.project_alpha_source_id=?
 AND checkpoint.active_generation_id=? AND checkpoint.source_sequence=? AND root.source_version=?
 AND claim.client_authority_id IS ? AND claim.projection_source_id IS ? AND claim.source_workspace_id IS ? AND claim.ownership_epoch IS ?
 ${operationsAuthority?`AND EXISTS(SELECT 1 FROM operations_portal_native_workspace_authority_heads authority
   JOIN operations_portal_workspace_publication_heads publication ON publication.target_id=authority.target_id
     AND publication.target_revision=authority.target_revision AND publication.client_authority_id=authority.client_authority_id
     AND publication.workspace_id=authority.workspace_id AND publication.root_kind=authority.root_kind
     AND publication.root_record_id=authority.root_record_id
   JOIN operations_portal_workspace_publication_snapshots snapshot ON snapshot.snapshot_id=publication.snapshot_id
     AND snapshot.operation_id=publication.latest_operation_id AND snapshot.target_id=publication.target_id
     AND snapshot.revision=publication.revision AND snapshot.source_sequence=publication.source_sequence
     AND snapshot.snapshot_sha256=publication.snapshot_sha256
   JOIN operations_portal_workspace_publication_receipts receipt ON receipt.operation_id=publication.latest_operation_id
     AND receipt.target_id=publication.target_id AND receipt.resulting_revision=publication.revision
     AND receipt.source_sequence=publication.source_sequence AND receipt.snapshot_id=snapshot.snapshot_id
     AND receipt.snapshot_sha256=snapshot.snapshot_sha256
   JOIN operations_portal_workspace_publication_history history ON history.operation_id=receipt.operation_id
     AND history.target_id=publication.target_id AND history.revision=publication.revision
     AND history.source_sequence=publication.source_sequence AND history.snapshot_id=snapshot.snapshot_id
     AND history.snapshot_sha256=snapshot.snapshot_sha256
   WHERE authority.client_authority_id=claim.client_authority_id AND authority.workspace_id=w.id AND authority.state='active'
     AND authority.target_id=? AND authority.target_revision=? AND authority.ownership_epoch=? AND authority.root_kind=w.root_type)`:''})`)
 .bind(id,g.sourceId,g.workspaceId,g.viewerProjectId,g.taskId,g.scopeType,+g.includeFuturePublished,+g.permissions.measure,+g.permissions.cameras,+g.permissions.download,
 ...(report===undefined?[]:[+report]),g.selection?RESTRICTED_GRANT_EXPIRY:result.expiresAt,principal.id,now,now,...guard.bindings,
 ...(replaces?[marker,replaces.length,marker,g.sourceId,g.workspaceId,g.viewerProjectId,listed,replaces.length,g.sourceId,g.workspaceId,g.viewerProjectId]:[]),
 g.sourceId,g.workspaceId,DIRECT_VIEWER_GRANTS_PER_CLIENT,
 g.workspaceId,g.sourceId,row.active_generation_id,row.source_sequence,row.root_version,
 row.claim_authority_id,row.claim_source_id,row.claim_source_workspace_id,row.claim_ownership_epoch,
 ...(operationsAuthority?[operationsAuthority.targetId,operationsAuthority.targetRevision,operationsAuthority.ownershipEpoch]:[])),
 ...mutationStatements(database,principal,input.idempotencyKey,fingerprint,id,'grant.create',result,now,
   (g.selection ? {version:3,grant:result,recipientAuthorityPin:pin,selection:g.selection}
    : {version:1,grant:result,recipientAuthorityPin:pin}) satisfies CreateReceiptEnvelope),
  // A replacement edits an existing share, which never emails.
  ...(input.notifyClient===true&&!replaces?[shareNoticeRequestStatement(database,{grantId:id,staffId:principal.id,idempotencyKey:input.idempotencyKey,now,
   ...shareNames})]:[]),
 ...(replaces?[database.prepare(`INSERT INTO viewer_direct_client_grant_audit(id,grant_id,action,actor_staff_id,idempotency_key,details_json,created_at)
  SELECT lower(hex(randomblob(16))),id,'grant.revoke',?,?,json_object('success',json('true'),'replacedBy',?),? FROM viewer_direct_client_grants WHERE revoke_reason=?`)
  .bind(principal.id,input.idempotencyKey,id,now,marker)]:[])]);
 }catch(error){
  const replay=await readCommittedResult();if(replay)return replay;
  if(replaces){
   // This request changed nothing. A conflict seen before the batch stands: the receipt was read after it. Otherwise say
   // why by reading again, in this order, then read the receipt once more; anything else is not guessed.
   if(error instanceof DirectViewerGrantError)throw error;
   let reason:unknown=error;
   try{
    await requireCurrentShares(database,g,replaces);
    const current=await recipient(env,g.sourceId,g.workspaceId);
    if(JSON.stringify([current.pin,current.row])!==JSON.stringify([pin,row]))fail(409,'relationship_missing','Client connection changed; refresh before sharing');
    await requireRoom();
   }catch(conflict){reason=conflict;}
   const late=await readCommittedResult();if(late)return late;
   throw reason;
  }
  const duplicate=await database.prepare(`SELECT id FROM viewer_direct_client_grants WHERE source_id=? AND workspace_id=? AND viewer_project_id=?
   AND scope_type=? AND task_id IS ? AND status='active'`).bind(g.sourceId,g.workspaceId,g.viewerProjectId,g.scopeType,g.taskId).first<{id:string}>();
  if(duplicate)throw new DirectViewerGrantError(409,'duplicate_active_grant','Client already has this share',duplicate.id);
  const active=await database.prepare(`SELECT count(*) n FROM viewer_direct_client_grants WHERE source_id=? AND workspace_id=? AND ${effectiveGrantSql()}`)
   .bind(g.sourceId,g.workspaceId).first<number>('n');
  if((active??0)>=DIRECT_VIEWER_GRANTS_PER_CLIENT)fail(409,'grant_limit','Client Viewer grant limit reached');
  if(error instanceof Error&&/FOREIGN KEY|direct-viewer-recipient-invalid/.test(error.message))fail(409,'relationship_missing','Client connection changed; refresh before sharing');
  throw error;}
 return {grant:result,replayed:false,...(replaces?{sessionRevocation:await drainReplaced(env,replaces)}:{})};
}
export async function drainDirectViewerClientGrantRevocations(env:Env,options:{limit?:number;grantId?:string;grantIds?:string[];deadlineAt?:number}={}){
 const database=db(env),limit=Math.min(100,Math.max(1,options.limit??25));const rows=await database.prepare(`SELECT grant_id,grant_version FROM viewer_direct_client_grant_revocations
 WHERE status='pending' AND (? IS NULL OR grant_id=?) AND (? IS NULL OR grant_id IN (SELECT value FROM json_each(?))) ORDER BY created_at,grant_id LIMIT ?`)
 .bind(options.grantId??null,options.grantId??null,options.grantIds?1:null,JSON.stringify(options.grantIds??[]),limit).all<{grant_id:string;grant_version:number}>();
 for(const row of rows.results){
  // The durable outbox retains work beyond the request's shared delivery budget.
  if(options.deadlineAt!==undefined&&Date.now()>=options.deadlineAt)break;
  try{await viewerServiceClient(env).revokePublishedSessionSourceAuthorization({
   sourceAuthorization:{type:'direct_client_grant',id:row.grant_id,version:row.grant_version},idempotencyKey:`direct-revoke:${row.grant_id}:${row.grant_version}`,deadlineAt:options.deadlineAt});
  await database.prepare(`UPDATE viewer_direct_client_grant_revocations SET status='complete',attempts=attempts+1,last_error=NULL,completed_at=?
   WHERE grant_id=? AND grant_version=? AND status='pending'`).bind(new Date().toISOString(),row.grant_id,row.grant_version).run();
 }catch{await database.prepare(`UPDATE viewer_direct_client_grant_revocations SET attempts=attempts+1,last_error='viewer_unavailable'
  WHERE grant_id=? AND grant_version=? AND status='pending'`).bind(row.grant_id,row.grant_version).run();}}
 return {attempted:rows.results.length};
}
export async function revokeDirectViewerClientGrant(input:{env:Env;principal:StaffPrincipal;grantId:string;reason:string;idempotencyKey:string;request:Request}){
 const {env,principal}=input;await requireDirectViewerClientManage(env,principal);
 if(!opaque.safeParse(input.grantId).success||!key.safeParse(input.idempotencyKey).success||!z.string().trim().min(1).max(240).safeParse(input.reason).success
  ||input.reason.trim().toLowerCase().startsWith(REPLACED_PREFIX))
  fail(400,'invalid_request','Invalid Viewer revocation');
 const fingerprint=await sha256(JSON.stringify(['direct.revoke',input.grantId,input.reason]));
 const prior=await receipt(env,principal.id,input.idempotencyKey,fingerprint),database=db(env);
 const row=await database.prepare(`SELECT * FROM viewer_direct_client_grants WHERE id=?`).bind(input.grantId).first<DirectViewerClientGrantRow>();
 if(!row)fail(404,'not_found','Viewer share not found');let replayed=!!prior||row.status==='revoked';
 if(!prior&&row.status==='active'){const now=new Date().toISOString();try{await database.batch([
  database.prepare(`UPDATE viewer_direct_client_grants SET status='revoked',revoked_at=?,revoked_by_staff_id=?,revoke_reason=?,updated_at=? WHERE id=? AND status='active'`)
   .bind(now,principal.id,input.reason,now,row.id),
  database.prepare(`INSERT OR IGNORE INTO viewer_direct_client_grant_revocations(grant_id,grant_version,created_at) VALUES(?,?,?)`).bind(row.id,row.grant_version,now),
  ...mutationStatements(database,principal,input.idempotencyKey,fingerprint,row.id,'grant.revoke',{success:true},now)]);
 }catch(error){if(!await receipt(env,principal.id,input.idempotencyKey,fingerprint))throw error;replayed=true;}}
 await drainDirectViewerClientGrantRevocations(env,{limit:1,grantId:row.id});
 const delivery=await database.prepare(`SELECT status FROM viewer_direct_client_grant_revocations WHERE grant_id=? AND grant_version=?`)
 .bind(row.id,row.grant_version).first<{status:string}>();
 return {success:true as const,replayed,sessionRevocation:{pending:delivery?.status!=='complete'}};
}
