import {readFileSync,readdirSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
vi.mock('cloudflare:workers',()=>({WorkerEntrypoint:class {},WorkflowEntrypoint:class {},DurableObject:class {}}));
import {splitD1MigrationStatements} from '../../client/test/helpers/d1-migrations';
import {parsePortalProjectionDelivery} from '../../client/src/worker/project-alpha-portal';
import {ingestOpsSyncPortalProjection} from '../../client/src/worker/ops-sync-portal-entrypoint';
import {createClientPortalRouter} from '../../client/src/worker/client-portal/routes';
import {d1ClientPortalRepository} from '../../client/src/worker/client-portal/repository';
import {createPrimaryWorkspaceBinding,searchPrimaryWorkspaceBindingTargets} from '../src/worker/primary-delivery-workspace-bindings';
import {createAuthenticatedDeliveryGrant,listAuthenticatedDeliveryGrants,previewAuthenticatedDeliveryGrant,resolveFileGrantTarget,
  restoreAuthenticatedDeliveryGrant,revokeAuthenticatedDeliveryGrant,FILE_GRANTS_PER_BINDING} from '../src/worker/authenticated-delivery-grants';
import {saveAuthenticatedDeliveryNotificationPolicy} from '../src/worker/authenticated-delivery-change-notifications';
import {searchClientShareRecipients} from '../src/worker/client-share-recipients';
import type {Env as ClientEnv} from '../../client/src/worker/types';
import type {Env as OpsEnv,StaffPrincipal} from '../src/worker/types';

// Hub 2496ea83 step B2: staff grant one file from Ops; the client sees only that file.
// Full canonical databases, trusted OpsSync ingestion, the supported Ops binding/preview/create path.
describe('Ops single-file client grants',()=>{
 let mf:Miniflare,ops:D1Database,db:D1Database,bucket:R2Bucket,env:ClientEnv,opsEnv:OpsEnv,workspace:string,bindingId:string;
 const org='a'.repeat(32),client='b'.repeat(32),person='c'.repeat(32),app='ops-file-grant-test';
 const principal={issuer:'https://access.test',subject:'file-grant-person',email:'client@example.test'};
 let actor=principal;
 const staff:StaffPrincipal={id:'file-grant-staff',email:'staff@example.test',displayName:'Staff',accessSubject:'staff-subject',projectAlphaUserId:null};
 const folder='Jobs/Clients/_synthetic-file-grant/';
 const common={schemaVersion:3,applicationKey:app,occurredAt:'2026-10-01T00:00:00.000Z',sourceGeneration:'file-source',workspaceId:'file-upstream'};
 async function ingest(sequence:number,payload:Record<string,unknown>){
  const deliveryId=`file-${sequence}-${String(payload.kind)}`;
  parsePortalProjectionDelivery({...common,sourceSequence:sequence,deliveryId,...payload},app,true);
  expect(await ingestOpsSyncPortalProjection(env,{protocolVersion:1,sourceId:'project-alpha:primary',applicationKey:app,deliveryId,projectionKind:'portal',body:JSON.stringify({...common,sourceSequence:sequence,deliveryId,...payload})})).toMatchObject({ok:true,status:'completed'});
 }
 const request=(path:string,method='GET')=>createClientPortalRouter({resolvePrincipal:async()=>actor,repository:d1ClientPortalRepository}).request('https://client.test'+path,{method,headers:path==='/session'?{}:{'X-LTDS-Workspace-ID':workspace}},env);
 const put=async(relative:string,text:string)=>{
  const key=folder+relative,object=await bucket.put(key,text,{httpMetadata:{contentType:'text/plain'}});
  await db.prepare('INSERT INTO file_index(r2_key,etag,size,uploaded_at,content_type,media_kind) VALUES(?,?,?,?,?,?)').bind(key,object!.etag,text.length,new Date().toISOString(),'text/plain','text').run();
 };
 const deliveries=async()=>{const r=await request(`/v2/workspaces/${workspace}/deliveries`);expect(r.status,await r.clone().text()).toBe(200);
  return (await r.json() as {items:Array<{id:string;displayName:string;kind?:string}>}).items;};
 const operation=(objectPath:string)=>({folderBindingId:bindingId,objectPath,audienceType:'principal' as const,audiencePublicId:person,reasonCode:'client_delivery_access'});
 const create=async(objectPath:string,key:string)=>{
  const preview=await previewAuthenticatedDeliveryGrant(opsEnv,staff,operation(objectPath));
  return createAuthenticatedDeliveryGrant(opsEnv,staff,{...operation(objectPath),expectedContextVersion:preview.contextVersion},key);
 };
 const status=async(work:Promise<unknown>)=>{try{await work;return 200;}catch(error){return (error as {status?:number}).status??500;}};

 beforeAll(async()=>{
  mf=new Miniflare({modules:true,compatibilityDate:'2026-08-06',script:"export default {fetch(){return new Response('ok')}}",d1Databases:['OPS','CLIENT'],r2Buckets:['FILES']});
  ops=await mf.getD1Database('OPS') as unknown as D1Database;db=await mf.getD1Database('CLIENT') as unknown as D1Database;bucket=await mf.getR2Bucket('FILES') as unknown as R2Bucket;
  for(const [database,url] of [[ops,new URL('../migrations/',import.meta.url)],[db,new URL('../../client/migrations/',import.meta.url)]] as const)
   for(const name of readdirSync(url).filter(n=>/^\d+.*\.sql$/.test(n)).sort())await database.batch(splitD1MigrationStatements(readFileSync(new URL(name,url),'utf8')).map(sql=>database.prepare(sql)));
  env={DELIVERY_DB:db,DATA_BUCKET:bucket,CLIENT_PORTAL_ENABLED:'true',CLIENT_PORTAL_ORIGIN:'https://client.test',PROJECT_ALPHA_PORTAL_SYNC_ENABLED:'true',PROJECT_ALPHA_PORTAL_DIRECT_HTTP_ENABLED:'false',PROJECT_ALPHA_PORTAL_APPLICATION_KEY:app,CLIENT_PORTAL_HIERARCHY_V2_ENABLED:'true',CLIENT_PORTAL_HIERARCHY_RELATIONS_ENABLED:'true',CLIENT_PORTAL_PA_IDENTITY_AUTO_ELIGIBILITY_ENABLED:'true',CLIENT_PORTAL_IDENTITY_DENYLIST_ENABLED:'true',CLIENT_PORTAL_DENY_POLICY_MANAGEMENT_ENABLED:'true',CLIENT_PORTAL_ROOT_ACCESS_POLICY_ENABLED:'true',AUTHENTICATED_DELIVERY_GRANTS_ENABLED:'true',DELIVERY_SESSION_SECRET:'ops-file-grant-session-secret-at-least-32-bytes',ENVIRONMENT:'development'} as ClientEnv;
  opsEnv={OPS_DB:ops,DELIVERY_DB:db,DATA_BUCKET:bucket,CLIENT_PORTAL_HIERARCHY_V2_ENABLED:'true',CLIENT_PORTAL_HIERARCHY_RELATIONS_ENABLED:JSON.parse(readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8')).vars.CLIENT_PORTAL_HIERARCHY_RELATIONS_ENABLED,AUTHENTICATED_DELIVERY_GRANTS_ENABLED:'true',PROJECT_ACCESS_AUTHORITY_MUTATIONS_ENABLED:'true',AUTHENTICATED_DELIVERY_CREATION_ENABLED:'true',AUTHENTICATED_DELIVERY_NOTIFICATIONS_ENABLED:'true'} as OpsEnv;
  await ops.batch([
   ops.prepare("INSERT INTO staff_users(id,email,display_name,access_subject,status) VALUES(?,?,?,?,'active')").bind(staff.id,staff.email,staff.displayName,staff.accessSubject),
   ops.prepare("INSERT INTO divisions(id,name,code,active) VALUES('file-division','File division','FILE',1)"),
   ...['delivery.share.create','delivery.share.revoke'].map(permission=>ops.prepare("INSERT INTO staff_permission_overrides(id,staff_id,permission_key,effect,scope,scope_key,created_by) VALUES(?,?,?,'allow','global','global',?)").bind(permission,staff.id,permission,staff.id)),
  ]);
  const entitlements=[{capability:'workspace.view',scopeType:'workspace',scopePublicId:'file-upstream'},{capability:'directory.read',scopeType:'client',scopePublicId:client},{capability:'delivery.view',scopeType:'client',scopePublicId:client}].map((x,i)=>({publicId:`file-intent-${i}`,principalPublicId:person,...x,effect:'allow',sourceVersion:'intent-v1',active:true,validFrom:'2026-01-01T00:00:00.000Z',expiresAt:null}));
  await ingest(1,{kind:'snapshot.page',snapshotHash:'e'.repeat(64),pageCount:1,recordCount:7,pageNumber:1,
   workspace:{publicId:'file-upstream',rootType:'organization',rootPublicId:org,displayName:'File QA organization',sourceVersion:'root-v1',active:true},
   entities:[{type:'organization',publicId:org,parentPublicId:null,displayName:'File QA organization',sourceVersion:'root-v1',active:true,primaryContact:false},{type:'client',publicId:client,parentPublicId:org,displayName:'File QA client',sourceVersion:'client-v1',active:true,primaryContact:false}],
   projectLifecycles:[],relations:[{publicId:'file-relation',relationType:'contains',from:{type:'organization',publicId:org},to:{type:'client',publicId:client},sourceVersion:'relation-v1',active:true}],
   principals:[{publicId:person,emailHint:principal.email,displayName:'Client',sourceVersion:'principal-v1',active:true}],entitlements});
  await ingest(1,{kind:'snapshot.activate',snapshotHash:'e'.repeat(64),pageCount:1,recordCount:7});
  workspace=(await db.prepare("SELECT workspace_id FROM pa_portal_workspace_sources WHERE projection_source_id='project-alpha:primary' AND source_workspace_id='file-upstream'").first<string>('workspace_id'))!;
  const session=await request('/session');expect(session.status,await session.clone().text()).toBe(200);
  const target=(await searchPrimaryWorkspaceBindingTargets(opsEnv,staff,folder,'File QA client',{divisionId:'file-division'})).targets.find(x=>x.ownerPublicId===client)!;
  const bound=await createPrimaryWorkspaceBinding(opsEnv,staff,folder,{folderRef:'file-grant-folder',workspaceId:workspace,ownershipMode:'explicit_workspace',divisionId:'file-division',ownerScopeType:'client',ownerPublicId:client,reasonCode:'client_workspace_link',expectedContextVersion:target.contextVersion},'file-grant-bind-once');
  bindingId=bound.binding!.bindingId;
  for(const name of ['p/a.pdf','p/a.pdf.bak','p/b.pdf','q/a.pdf'])await put(name,`bytes of ${name}`);
 },180_000);
 afterAll(async()=>mf?.dispose());

 it('resolves a file to its nearest linked folder and refuses anything that is not a live file there',async()=>{
  expect(await resolveFileGrantTarget(opsEnv,folder+'p/a.pdf')).toEqual({folderBindingId:bindingId,objectPath:'p/a.pdf'});
  // No automatic linking: a file with no linked ancestor needs its folder linked first.
  await bucket.put('Jobs/Clients/_synthetic-unlinked/x.pdf','unlinked');
  expect(await status(resolveFileGrantTarget(opsEnv,'Jobs/Clients/_synthetic-unlinked/x.pdf'))).toBe(409);
  for(const key of [folder+'p/missing.pdf',folder+'p/',folder,folder+'p'])expect(await status(resolveFileGrantTarget(opsEnv,key)),key).toBe(404);
 },60_000);

 it('creates a file grant the client sees as exactly that file',async()=>{
  const created=await create('p/a.pdf','file-grant-create-a');
  expect(created.grant).toMatchObject({objectPath:'p/a.pdf',folderBindingId:bindingId,status:'active'});
  expect(await db.prepare('SELECT object_path FROM portal_v2_authenticated_delivery_grants WHERE id=?').bind(created.grant.id).first('object_path')).toBe('p/a.pdf');
  const audit=await db.prepare('SELECT details_json FROM portal_v2_authenticated_delivery_grant_audit WHERE grant_id=?').bind(created.grant.id).first<string>('details_json');
  expect(JSON.parse(audit!)).toMatchObject({objectPath:'p/a.pdf'});
  const items=await deliveries();
  expect(items.map(item=>({name:item.displayName,kind:item.kind}))).toEqual([{name:'a.pdf',kind:'file'}]);
  const download=await request(`/v2/workspaces/${workspace}/files/${encodeURIComponent(items[0]!.id)}/download`);
  expect(download.status).toBe(200);expect(await download.text()).toBe('bytes of p/a.pdf');
  expect([403,404]).toContain((await request(`/v2/workspaces/${workspace}/folders/${encodeURIComponent(items[0]!.id)}`)).status);
  // Same idempotency key, different file: refused, not replayed onto the wrong file.
  const preview=await previewAuthenticatedDeliveryGrant(opsEnv,staff,operation('p/b.pdf'));
  expect(await status(createAuthenticatedDeliveryGrant(opsEnv,staff,{...operation('p/b.pdf'),expectedContextVersion:preview.contextVersion},'file-grant-create-a'))).toBe(409);
  const listed=await listAuthenticatedDeliveryGrants(opsEnv,staff,folder);
  expect(listed.grants.map(grant=>grant.objectPath)).toEqual(['p/a.pdf']);
 },120_000);

 it('refuses unsafe paths, folder-only options and notifications for a file grant',async()=>{
  for(const objectPath of ['','p/','/p/a.pdf','p//a.pdf','p/../p/b.pdf','./p/a.pdf','p\\a.pdf','_ltds/x.pdf','p/.previews/a.pdf','p/a.pdf\u0000'])
   expect(await status(previewAuthenticatedDeliveryGrant(opsEnv,staff,operation(objectPath))),JSON.stringify(objectPath)).toBe(400);
  expect(await status(previewAuthenticatedDeliveryGrant(opsEnv,staff,operation('p/missing.pdf')))).toBe(404);
  expect(await status(createAuthenticatedDeliveryGrant(opsEnv,staff,{...operation('p/b.pdf'),accessTerms:{kind:'collaborator',expiresAt:null} as never},'file-grant-terms'))).toBe(400);
  // The database refuses it too, whatever the Worker does.
  await expect(db.prepare("INSERT INTO portal_v2_authenticated_delivery_grants(id,logical_grant_id,grant_version,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,reason_code,created_by_staff_id,object_path,access_terms_id) SELECT 'terms-file','terms-file',1,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,'test','test','p/b.pdf','terms' FROM portal_v2_authenticated_delivery_grants WHERE object_path='p/a.pdf'").run()).rejects.toThrow(/file grants cannot carry access terms/);
  const grant=await db.prepare("SELECT g.id,r.identity_id FROM portal_v2_authenticated_delivery_grants g JOIN portal_v2_authenticated_delivery_grant_recipients r ON r.grant_id=g.id WHERE g.object_path='p/a.pdf'").first<{id:string;identity_id:string}>();
  await expect(saveAuthenticatedDeliveryNotificationPolicy(opsEnv,staff.id,{grantId:grant!.id,identityId:grant!.identity_id,expectedPolicyVersion:null,accessNoticeEnabled:true,changeMode:'both',idempotencyKey:'file-grant-policy-once'})).rejects.toThrow(/grant-unavailable/);
 },120_000);

 it('caps live file grants per folder',async()=>{
  const live=Number(await db.prepare("SELECT count(*) n FROM portal_v2_authenticated_delivery_grants WHERE folder_binding_id=? AND object_path IS NOT NULL AND status='active'").bind(bindingId).first('n'));
  const template="SELECT ?,?,1,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,'test','test',? FROM portal_v2_authenticated_delivery_grants WHERE object_path='p/a.pdf' AND status='active'";
  await db.batch(Array.from({length:FILE_GRANTS_PER_BINDING-live},(_,i)=>db.prepare(`INSERT INTO portal_v2_authenticated_delivery_grants(id,logical_grant_id,grant_version,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,reason_code,created_by_staff_id,object_path) ${template}`).bind(`cap-${i}`,`cap-${i}`,`cap/${i}.pdf`)));
  expect(await status(create('p/b.pdf','file-grant-over-cap'))).toBe(409);
  await db.batch(Array.from({length:FILE_GRANTS_PER_BINDING-live},(_,i)=>db.prepare("UPDATE portal_v2_authenticated_delivery_grants SET status='revoked',revoked_at=datetime('now'),revoked_by_staff_id='test',revoke_reason_code='test' WHERE id=?").bind(`cap-${i}`)));
  expect((await listAuthenticatedDeliveryGrants(opsEnv,staff,folder)).grants.map(grant=>grant.objectPath).filter(Boolean)).toEqual(['p/a.pdf']);
 },120_000);

 it('revokes and restores the same file, and keeps folder grants separate',async()=>{
  const listed=(await listAuthenticatedDeliveryGrants(opsEnv,staff,folder)).grants.find(grant=>grant.objectPath==='p/a.pdf'&&grant.status==='active')!;
  await revokeAuthenticatedDeliveryGrant(opsEnv,staff,listed.grantId,listed.version,'test_cleanup','file-grant-revoke');
  expect(await deliveries()).toEqual([]);
  // Ended file grants leave the folder's access list, so they can't fill its row limit.
  expect((await listAuthenticatedDeliveryGrants(opsEnv,staff,folder)).grants.filter(grant=>grant.objectPath!==null)).toEqual([]);
  const restored=await restoreAuthenticatedDeliveryGrant(opsEnv,staff,listed.grantId,listed.version,'client_delivery_access',null,'file-grant-restore');
  expect(restored.grant.objectPath).toBe('p/a.pdf');
  expect((await deliveries()).map(item=>item.displayName)).toEqual(['a.pdf']);
  const folderGrant=await createAuthenticatedDeliveryGrant(opsEnv,staff,{folderBindingId:bindingId,audienceType:'principal',audiencePublicId:person,reasonCode:'client_delivery_access'},'file-grant-folder-too');
  expect(folderGrant.grant.objectPath).toBeNull();
  expect((await deliveries()).map(item=>item.kind).sort()).toEqual(['file','folder']);
 },120_000);

 // Hub 2496ea83 step B3: the file Share panel and broken-grant status.
 it('searches a file\'s recipients through its linked folder, never a connected workspace',async()=>{
  const result=await searchClientShareRecipients(opsEnv,staff,'file-ref',folder+'p/b.pdf','Client',undefined,true);
  expect(result.primary).toBe('ready');expect(result.native).toBe('unavailable');
  expect(result.recipients.find(r=>r.publicId===person)).toMatchObject({backend:'primary',folderBindingId:bindingId});
  expect((await searchClientShareRecipients(opsEnv,staff,'file-ref','Jobs/Clients/_synthetic-unlinked/x.pdf','Client',undefined,true)).primary).toBe('unavailable');
 },60_000);

 it('lists one file\'s grants for its Share panel and keeps a grant whose file is gone, marked broken',async()=>{
  const file=await listAuthenticatedDeliveryGrants(opsEnv,staff,folder+'p/a.pdf',{file:true});
  expect(file).toMatchObject({folderBindingId:bindingId,objectPath:'p/a.pdf'});
  expect(file.grants.map(grant=>[grant.objectPath,grant.fileAvailable])).toEqual([['p/a.pdf',true]]);
  expect((await listAuthenticatedDeliveryGrants(opsEnv,staff,folder+'p/b.pdf',{file:true})).grants).toEqual([]);
  const all=(await listAuthenticatedDeliveryGrants(opsEnv,staff,folder)).grants;
  expect(all.map(grant=>`${grant.objectPath}:${grant.fileAvailable}`).sort()).toEqual(['null:undefined','p/a.pdf:true']);
  // A folder read as a file, or a file read as a folder, fails closed.
  expect(await status(listAuthenticatedDeliveryGrants(opsEnv,staff,folder,{file:true}))).toBe(404);
  expect(await status(listAuthenticatedDeliveryGrants(opsEnv,staff,folder+'p/a.pdf'))).toBe(404);
  // Moved or deleted: still listed (never silently gone), marked broken; the client sees only the folder.
  await bucket.delete(folder+'p/a.pdf');await db.prepare('DELETE FROM file_index WHERE r2_key=?').bind(folder+'p/a.pdf').run();
  expect((await listAuthenticatedDeliveryGrants(opsEnv,staff,folder)).grants.find(grant=>grant.objectPath==='p/a.pdf')).toMatchObject({status:'active',fileAvailable:false});
  expect((await deliveries()).map(item=>item.kind)).toEqual(['folder']);
 },120_000);
});
