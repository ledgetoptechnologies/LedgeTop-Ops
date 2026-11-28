import {readFileSync,readdirSync} from 'node:fs';
import {Miniflare} from 'miniflare';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
vi.mock('cloudflare:workers',()=>({WorkerEntrypoint:class {},WorkflowEntrypoint:class {}}));
import {Hono} from 'hono';
import {deliverySecurityHeaders} from '../src/worker/index';
import {ingestOpsSyncPortalProjection} from '../src/worker/ops-sync-portal-entrypoint';
import {createClientPortalRouter} from '../src/worker/client-portal/routes';
import {d1ClientPortalRepository} from '../src/worker/client-portal/repository';
import {decodeNativePortalHandle,encodeNativePortalHandle,type NativePortalHandle} from '../src/worker/client-portal/native-portal-handles';
import type {Env} from '../src/worker/types';
import {splitD1MigrationStatements} from './helpers/d1-migrations';

// Hub 2496ea83 step B: a grant on one file (object_path) shows that file and nothing else.
// Real migrations, D1, R2 and routes; forged handles are encrypted with the real key, so
// only the server's grant checks stand between a handle and a sibling file.
const PREFIX='clients/file-grant/',GRANTED='p/ré.pdf';
const SIBLINGS=['p/ré.pdf.bak','p/ré.pdfx','p/ré.pdf/inner','p/b.pdf','p/RÉ.pdf','p/ré.pdf','q/ré.pdf','ré.pdf'];
const TRAVERSAL=['p/../p/ré.pdf','q/../p/ré.pdf','p/./ré.pdf','p//ré.pdf','p/%2e%2e/p/ré.pdf','p/r%C3%A9.pdf','p\\ré.pdf','/p/ré.pdf','p/ré.pdf/'];

describe('single-file client grant on the native portal',()=>{
 let mf:Miniflare,db:D1Database,bucket:R2Bucket,env:Env;
 const source='project-alpha:primary',applicationKey='file-grant-native-test';
 const actor={issuer:'https://access.test',subject:'file-grant-person',email:'file@example.test'};
 let currentActor=actor,workspace='',identity='';
 const common={schemaVersion:3,applicationKey,occurredAt:'2026-10-01T00:00:00.000Z',sourceGeneration:'file-generation',workspaceId:'file-upstream'};
 const router=()=>new Hono<{Bindings:Env}>().use('*',deliverySecurityHeaders).route('/api/client',createClientPortalRouter({resolvePrincipal:async()=>currentActor,repository:d1ClientPortalRepository}));
 const request=(path:string,init:RequestInit={})=>router().request('https://client.test/api/client'+path,{...init,headers:{...(path==='/session'?{}:{'X-LTDS-Workspace-ID':workspace}),...init.headers}},env);
 const ingest=async(sequence:number,payload:Record<string,unknown>)=>{
  const deliveryId=`file-delivery-${sequence}-${String(payload.kind)}`;
  expect(await ingestOpsSyncPortalProjection(env,{protocolVersion:1,sourceId:source,applicationKey,deliveryId,projectionKind:'portal',body:JSON.stringify({...common,sourceSequence:sequence,deliveryId,...payload})})).toMatchObject({ok:true,status:'completed'});
 };
 const deliveries=async()=>{const r=await request(`/v2/workspaces/${workspace}/deliveries`);expect(r.status,await r.clone().text()).toBe(200);
  return (await r.json() as {items:Array<{id:string;displayName:string;kind?:string}>}).items;};
 const fileRoute=(id:string,suffix='')=>request(`/v2/workspaces/${workspace}/files/${encodeURIComponent(id)}${suffix}`);
 const folderRoute=(id:string)=>request(`/v2/workspaces/${workspace}/folders/${encodeURIComponent(id)}`);
 const etags=new Map<string,string>();
 const put=async(relative:string,body:string)=>{
  const key=PREFIX+relative,object=await bucket.put(key,body,{httpMetadata:{contentType:'application/pdf'}});etags.set(relative,object!.etag);
  await db.prepare('INSERT INTO file_index(r2_key,etag,size,uploaded_at,content_type,media_kind) VALUES(?,?,?,?,?,?)').bind(key,object!.etag,body.length,new Date().toISOString(),'application/pdf','pdf').run();
 };
 const granted=async()=>{const items=await deliveries();expect(items).toHaveLength(1);
  const handle=(await decodeNativePortalHandle(env,items[0]!.id))!;expect(handle).not.toBeNull();return {id:items[0]!.id,handle};};
 const forge=(base:NativePortalHandle,change:Partial<NativePortalHandle>)=>encodeNativePortalHandle(env,{...base,...change});

 beforeAll(async()=>{
  mf=new Miniflare({modules:true,compatibilityDate:'2026-08-06',script:"export default {fetch(){return new Response('ok')}}",d1Databases:{DELIVERY_DB:'file-grant-native'},r2Buckets:{DATA_BUCKET:'file-grant-native'}});
  db=await mf.getD1Database('DELIVERY_DB') as unknown as D1Database;
  bucket=await mf.getR2Bucket('DATA_BUCKET') as unknown as R2Bucket;
  const directory=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(directory).filter(n=>/^\d+.*\.sql$/.test(n)).sort())await db.batch(splitD1MigrationStatements(readFileSync(new URL(name,directory),'utf8')).map(sql=>db.prepare(sql)));
  env={DELIVERY_DB:db,DATA_BUCKET:bucket,CLIENT_PORTAL_ENABLED:'true',CLIENT_PORTAL_ORIGIN:'https://client.test',PROJECT_ALPHA_PORTAL_SYNC_ENABLED:'true',PROJECT_ALPHA_PORTAL_DIRECT_HTTP_ENABLED:'false',PROJECT_ALPHA_PORTAL_APPLICATION_KEY:applicationKey,CLIENT_PORTAL_HIERARCHY_V2_ENABLED:'true',CLIENT_PORTAL_HIERARCHY_RELATIONS_ENABLED:'true',CLIENT_PORTAL_PA_IDENTITY_AUTO_ELIGIBILITY_ENABLED:'true',CLIENT_PORTAL_IDENTITY_DENYLIST_ENABLED:'true',CLIENT_PORTAL_DENY_POLICY_MANAGEMENT_ENABLED:'true',CLIENT_PORTAL_ROOT_ACCESS_POLICY_ENABLED:'true',AUTHENTICATED_DELIVERY_GRANTS_ENABLED:'true',DELIVERY_SESSION_SECRET:'file-grant-native-session-secret-at-least-32-bytes',ENVIRONMENT:'development'} as Env;
  const grants=['workspace.view','delivery.view'].map((capability,i)=>({publicId:`file-entitlement-${i}`,principalPublicId:'file-person',capability,effect:'allow',scopeType:'workspace',scopePublicId:'file-upstream',sourceVersion:'entitlement-v1',active:true,validFrom:'2026-01-01T00:00:00.000Z',expiresAt:null}));
  await ingest(1,{kind:'snapshot.page',snapshotHash:'c'.repeat(64),pageCount:1,recordCount:7,pageNumber:1,
   workspace:{publicId:'file-upstream',rootType:'organization',rootPublicId:'file-org',displayName:'File organization',sourceVersion:'root-v1',active:true},
   entities:[{type:'organization',publicId:'file-org',parentPublicId:null,displayName:'Organization',sourceVersion:'root-v1',active:true,primaryContact:false},{type:'project',publicId:'file-project',parentPublicId:'file-org',displayName:'Project',sourceVersion:'project-v1',active:true,primaryContact:false}],
   relations:[{publicId:'file-relation',relationType:'contains',from:{type:'organization',publicId:'file-org'},to:{type:'project',publicId:'file-project'},sourceVersion:'relation-v1',active:true}],
   projectLifecycles:[{projectPublicId:'file-project',status:'active',completedAt:null,sourceVersion:'lifecycle-v1'}],
   principals:[{publicId:'file-person',emailHint:actor.email,displayName:'Person',sourceVersion:'person-v1',active:true}],entitlements:grants});
  await ingest(1,{kind:'snapshot.activate',snapshotHash:'c'.repeat(64),pageCount:1,recordCount:7});
  workspace=(await db.prepare('SELECT workspace_id FROM pa_portal_workspace_sources WHERE projection_source_id=? AND source_workspace_id=?').bind(source,'file-upstream').first<string>('workspace_id'))!;
  { const session=await request('/session'); expect(session.status,await session.clone().text()).toBe(200); }
  identity=(await db.prepare('SELECT identity_id FROM pa_portal_principals WHERE workspace_id=? AND public_id=?').bind(workspace,'file-person').first<string>('identity_id'))!;
  expect(identity).toBeTruthy();
  // Creation opens in step B2 (Ops); until then the closed trigger is lifted only in this fixture.
  await db.prepare('DROP TRIGGER portal_v2_authenticated_delivery_grants_file_scope_closed').run();
  await db.batch([
   db.prepare("INSERT INTO portal_v2_folder_bindings(id,workspace_id,owner_scope_type,owner_public_id,r2_prefix,source_type,source_version,status) VALUES('file-binding',?,'project','file-project',?,'project_alpha','project-v1','active')").bind(workspace,PREFIX),
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grants(id,logical_grant_id,grant_version,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,reason_code,created_by_staff_id,object_path) VALUES('file-grant','file-logical',1,?,'file-binding','project-v1','principal','file-person','person-v1','test','test-staff',?)").bind(workspace,GRANTED),
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grant_recipients(grant_id,workspace_id,principal_public_id,identity_id,principal_source_version) VALUES('file-grant',?,'file-person',?,'person-v1')").bind(workspace,identity),
  ]);
  await put(GRANTED,'granted bytes');
  for(const sibling of SIBLINGS)await put(sibling,'sibling bytes');
 },180_000);
 afterAll(async()=>mf?.dispose());

 it('lists exactly the granted file, not its folder',async()=>{
  const items=await deliveries();
  expect(items.map(item=>({name:item.displayName,kind:item.kind}))).toEqual([{name:'ré.pdf',kind:'file'}]);
  const handle=(await decodeNativePortalHandle(env,items[0]!.id))!;
  expect(handle).toMatchObject({kind:'file',path:GRANTED,grantId:'file-grant',etag:etags.get(GRANTED)});
 },60_000);

 it('reads, previews and downloads the granted file',async()=>{
  const {id}=await granted();
  const meta=await fileRoute(id);expect(meta.status,await meta.clone().text()).toBe(200);
  expect((await meta.json() as {file:{name:string}}).file.name).toBe('ré.pdf');
  const download=await fileRoute(id,'/download');expect(download.status).toBe(200);expect(await download.text()).toBe('granted bytes');
 },60_000);

 it('never opens the binding folder or any subfolder from a file grant',async()=>{
  const {id,handle}=await granted();
  expect([403,404]).toContain((await folderRoute(id)).status);
  for(const path of ['','p/','q/','p/ré.pdf/'])
   expect([403,404],path).toContain((await folderRoute(await forge(handle,{kind:'folder',path,etag:undefined}))).status);
 },60_000);

 it('denies every sibling, case, normalization and traversal variant, even with a valid key and etag',async()=>{
  const {handle}=await granted();
  for(const path of SIBLINGS){
   const forged=await forge(handle,{path,etag:etags.get(path)});
   for(const suffix of ['','/download','/preview'])expect([403,404],`${path}${suffix}`).toContain((await fileRoute(forged,suffix)).status);
  }
  for(const path of TRAVERSAL){
   const forged=await forge(handle,{path,etag:etags.get(GRANTED)});
   expect([400,403,404],path).toContain((await fileRoute(forged,'/download')).status);
  }
 },120_000);

 it('denies another person holding the same handle',async()=>{
  const {id}=await granted();
  currentActor={...actor,subject:'someone-else'};
  try{expect([403,404]).toContain((await fileRoute(id,'/download')).status);}finally{currentActor=actor;}
 },60_000);

 it('keeps a folder grant and a file grant on the same binding distinct',async()=>{
  await db.batch([
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grants(id,logical_grant_id,grant_version,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,reason_code,created_by_staff_id) VALUES('folder-grant','folder-logical',1,?,'file-binding','project-v1','principal','file-person','person-v1','test','test-staff')").bind(workspace),
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grant_recipients(grant_id,workspace_id,principal_public_id,identity_id,principal_source_version) VALUES('folder-grant',?,'file-person',?,'person-v1')").bind(workspace,identity),
  ]);
  try{
   const items=await deliveries();
   expect(items.map(item=>item.kind??'folder').sort()).toEqual(['file','folder']);
   const file=items.find(item=>item.kind==='file')!,handle=(await decodeNativePortalHandle(env,file.id))!;
   // The file grant's handle still cannot reach a sibling, though the same person holds the folder.
   const forged=await forge(handle,{path:'p/b.pdf',etag:etags.get('p/b.pdf')});
   expect([403,404]).toContain((await fileRoute(forged,'/download')).status);
  }finally{
   await db.prepare("UPDATE portal_v2_authenticated_delivery_grants SET status='revoked',revoked_at=datetime('now'),revoked_by_staff_id='test-staff',revoke_reason_code='test' WHERE id='folder-grant'").run();
  }
 },60_000);

 it('lists nothing while the granted file is missing, and the grant row is unchanged',async()=>{
  await db.prepare('DELETE FROM file_index WHERE r2_key=?').bind(PREFIX+GRANTED).run();
  try{expect(await deliveries()).toEqual([]);}
  finally{await db.prepare('INSERT INTO file_index(r2_key,etag,size,uploaded_at,content_type,media_kind) VALUES(?,?,?,?,?,?)').bind(PREFIX+GRANTED,etags.get(GRANTED),13,new Date().toISOString(),'application/pdf','pdf').run();}
  expect(await db.prepare("SELECT object_path FROM portal_v2_authenticated_delivery_grants WHERE id='file-grant'").first('object_path')).toBe(GRANTED);
 },60_000);

 it('skips a malformed stored path without hiding the other deliveries',async()=>{
  await db.batch([
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grants(id,logical_grant_id,grant_version,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,reason_code,created_by_staff_id,object_path) VALUES('bad-grant','bad-logical',1,?,'file-binding','project-v1','principal','file-person','person-v1','test','test-staff','p/../p/b.pdf')").bind(workspace),
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grant_recipients(grant_id,workspace_id,principal_public_id,identity_id,principal_source_version) VALUES('bad-grant',?,'file-person',?,'person-v1')").bind(workspace,identity),
  ]);
  try{expect((await deliveries()).map(item=>item.displayName)).toEqual(['ré.pdf']);}
  finally{await db.prepare("UPDATE portal_v2_authenticated_delivery_grants SET status='revoked',revoked_at=datetime('now'),revoked_by_staff_id='test-staff',revoke_reason_code='test' WHERE id='bad-grant'").run();}
 },60_000);

 it('stops serving between requests once the grant is revoked or expires',async()=>{
  const {id}=await granted();
  expect((await fileRoute(id,'/download')).status).toBe(200);
  await db.prepare("UPDATE portal_v2_authenticated_delivery_grants SET status='revoked',revoked_at=datetime('now'),revoked_by_staff_id='test-staff',revoke_reason_code='test' WHERE id='file-grant'").run();
  expect([403,404]).toContain((await fileRoute(id,'/download')).status);
  expect(await deliveries()).toEqual([]);
  // Expiry is immutable on a grant, so a fresh grant on the same file runs out mid-stream.
  await db.batch([
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grants(id,logical_grant_id,grant_version,workspace_id,folder_binding_id,binding_source_version,audience_type,audience_public_id,audience_source_version,reason_code,created_by_staff_id,object_path,expires_at) VALUES('expiring-grant','expiring-logical',1,?,'file-binding','project-v1','principal','file-person','person-v1','test','test-staff',?,datetime('now','+20 seconds'))").bind(workspace,GRANTED),
   db.prepare("INSERT INTO portal_v2_authenticated_delivery_grant_recipients(grant_id,workspace_id,principal_public_id,identity_id,principal_source_version) VALUES('expiring-grant',?,'file-person',?,'person-v1')").bind(workspace,identity),
  ]);
  const insertedAt=Date.now(),expiring=await granted();
  expect((await fileRoute(expiring.id,'/download')).status).toBe(200);
  await new Promise(resolve=>setTimeout(resolve,Math.max(0,insertedAt+21_000-Date.now())));
  expect([403,404]).toContain((await fileRoute(expiring.id,'/download')).status);
  expect(await deliveries()).toEqual([]);
 },120_000);
});
