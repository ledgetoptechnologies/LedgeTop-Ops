'use strict';

const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const express=require('express');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {openDatabase}=require('../server/database');
const {ProcessingRepository}=require('../server/processingRepository');
const {mountGcpRoutes}=require('../server/gcpApi');
const {PERMISSIONS,createProcessingApi}=require('../server/processingApi');
const {ViewerRepository}=require('../server/repository');
const {hashToken}=require('../server/auth');

async function fixture(t,{realRouter=false}={}){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ltds-gcp-api-')),database=openDatabase(path.join(root,'viewer.sqlite'));
  const processing=new ProcessingRepository(database),project=processing.createProject({displayName:'Survey'}),relativePath=crypto.randomUUID();
  const dataset=processing.createDataset({projectId:project.id,displayName:'Flight',storageMode:'managed',rootKey:'datasets',relativePath});
  const imagePath=path.join(root,'datasets',relativePath,'photo.jpg'),imageBytes=Buffer.from('private-image');fs.mkdirSync(path.dirname(imagePath),{recursive:true});fs.writeFileSync(imagePath,imageBytes);
  const imageSha=crypto.createHash('sha256').update(imageBytes).digest('hex');processing.finalizeDataset(dataset.id,[{id:'image-one',relativePath:'photo.jpg',byteSize:imageBytes.length,sha256:imageSha,contentType:'image/jpeg'}],imageSha);
  const required=[];const app=express();app.use(express.json({limit:'3mb',verify:(req,_res,buffer)=>{req.rawBody=buffer;}}));const router=express.Router();
  const respond=(res,status,code,message=code)=>res.status(status).json({code,error:message});
  const authorize=(permission)=>(req,res,next)=>{required.push(permission);if(req.get('authorization')!=='Bearer admin')return respond(res,401,'unauthorized');req.actorId='ops:1';next();};
  const mutate=(req,res,next)=>req.get('idempotency-key')?next():respond(res,400,'idempotency_key_required');
  let token;
  const storage={resolve(_rootKey,relative){return path.join(root,'datasets',...relative.split('/'));}};
  if(realRouter){
    token=crypto.randomBytes(32).toString('base64url');
    processing.createAdminSession({tokenHash:hashToken(token),subject:'ops:synthetic',permissions:['viewer.gcp.read','viewer.gcp.write','viewer.processing.write'],expiresAt:'2099-01-01T00:00:00.000Z'});
    app.use(createProcessingApi({repository:new ViewerRepository(database),processing,storage}));
  }else{
    mountGcpRoutes(router,{repository:{audit(){}},processing,storage,authorize,mutate,error:respond});app.use(router);
  }
  const server=await new Promise((resolve)=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});
  const base=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{await new Promise((resolve)=>server.close(resolve));database.close();fs.rmSync(root,{recursive:true,force:true});});
  return {base,dataset,required,imagePath,database,token,processing};
}

test('GCP administrative routes enforce dedicated permissions, idempotency middleware, and private DTOs',async(t)=>{
  const {base,dataset,required,imagePath}=await fixture(t),route=`${base}/api/v1/datasets/${dataset.id}/gcp-sets`;
  assert.equal((await fetch(route)).status,401);
  const source='point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n',body={displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content:source};
  assert.equal((await fetch(`${route}/import`,{method:'POST',headers:{authorization:'Bearer admin','content-type':'application/json'},body:JSON.stringify(body)})).status,400);
  const imported=await fetch(`${route}/import`,{method:'POST',headers:{authorization:'Bearer admin','content-type':'application/json','idempotency-key':'import-1'},body:JSON.stringify(body)});
  assert.equal(imported.status,201);const payload=await imported.json();assert.equal(payload.points[0].externalId,'A');
  assert.equal(Object.hasOwn(payload.set,'sourceContent'),false);
  const listed=await fetch(route,{headers:{authorization:'Bearer admin'}});assert.equal(listed.status,200);
  assert.equal((await listed.json()).sets.length,1);
  assert.ok(required.includes('viewer.gcp.read'));assert.ok(required.includes('viewer.gcp.write'));
  assert.ok(PERMISSIONS.has('viewer.gcp.read'));assert.ok(PERMISSIONS.has('viewer.gcp.write'));
  assert.equal((await fetch(`${base}/api/v1/public/gcp-sets/${payload.set.id}`)).status,404);
  const imageRoute=`${base}/api/v1/datasets/${dataset.id}/gcp-images/image-one/content`;
  const original=await fetch(imageRoute,{headers:{authorization:'Bearer admin'}});assert.equal(original.status,200);assert.equal(original.headers.get('cache-control'),'private, no-store');await original.arrayBuffer();
  fs.writeFileSync(imagePath,'changed-image');
  const changed=await fetch(imageRoute,{headers:{authorization:'Bearer admin'}});assert.equal(changed.status,409);assert.equal((await changed.json()).code,'dataset_image_changed');
});

test('point Include PATCH requires a boolean, write permission, request key and matching dataset/set/point',async(t)=>{
  const {base,dataset,required}=await fixture(t);
  const sets=`${base}/api/v1/datasets/${dataset.id}/gcp-sets`;
  const headers={authorization:'Bearer admin','content-type':'application/json','idempotency-key':'include-import'};
  const imported=await fetch(`${sets}/import`,{method:'POST',headers,body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content:'point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n'})});
  assert.equal(imported.status,201);
  const {set,points:[point]}=await imported.json(), detail=`${sets}/${set.id}`, route=`${detail}/points/${point.id}/inclusion`;
  assert.equal(point.included,true);
  let key=0;
  const patch=(url,body,overrides={})=>fetch(url,{method:'PATCH',headers:{...headers,'idempotency-key':`include-${++key}`,...overrides},body:JSON.stringify(body)});
  const read=async()=>{const response=await fetch(`${base}/api/v1/gcp-sets/${set.id}`,{headers});assert.equal(response.status,200);return (await response.json()).points[0];};
  required.length=0;
  assert.equal((await patch(route,{included:false},{authorization:'Bearer denied'})).status,401);
  assert.deepEqual(required,['viewer.gcp.write']);
  assert.equal((await patch(route,{included:false},{'idempotency-key':''})).status,400);
  for(const body of [{included:0},{included:'false'},{included:null},{},{included:false,role:'checkpoint'}])
    assert.equal((await patch(route,body)).status,400);
  for(const id of [dataset.id,set.id,point.id])
    assert.equal((await patch(route.replace(id,'other'),{included:false})).status,404);
  assert.deepEqual(await read(),point);
  const saved=await patch(route,{included:false});assert.equal(saved.status,200);
  assert.equal((await saved.json()).point.included,false);
  const off=await read();assert.deepEqual({...off,included:true,updatedAt:point.updatedAt},point);
  const role=await patch(`${base}/api/v1/gcp-points/${point.id}`,{role:'checkpoint'});
  assert.equal(role.status,200);
  assert.equal((await read()).included,false);
  assert.equal((await patch(route,{included:true})).status,200);
  assert.deepEqual([(await read()).included,(await read()).role],[true,'checkpoint']);
});

async function realInclude(t){
  const {base,dataset,database,token,processing}=await fixture(t,{realRouter:true});
  const auth={authorization:`Bearer ${token}`,'content-type':'application/json'};
  const sets=`${base}/api/v1/datasets/${dataset.id}/gcp-sets`;
  const send=(url,method,key,body)=>fetch(url,{method,headers:{...auth,'idempotency-key':key},body:JSON.stringify(body)});
  const imported=await send(`${sets}/import`,'POST','audit-test-import',{displayName:'Synthetic',format:'generic-csv-v1',fileName:'synthetic.csv',content:'point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n'});
  assert.equal(imported.status,201);
  const {set,points:[point]}=await imported.json();
  const route=`${sets}/${set.id}/points/${point.id}/inclusion`;
  const patch=(included,key)=>send(route,'PATCH',key,{included});
  const stored=()=>database.prepare('SELECT * FROM gcp_points WHERE id=?').get(point.id);
  const audit=()=>database.prepare("SELECT * FROM audit_events WHERE entity_id=? AND action='gcp.point_inclusion_updated' ORDER BY rowid").all(point.id);
  const read=async()=>{
    const response=await fetch(`${base}/api/v1/gcp-sets/${set.id}`,{headers:auth});
    assert.equal(response.status,200);return (await response.json()).points[0].included;
  };
  return {database,processing,dataset,point,patch,read,stored,audit,send,base,route,set,auth};
}

test('a survey file exclusion (via file) is recorded in its Include audit and read back; a manual change after it wins; a missing or foreign audit is never a file exclusion',async t=>{
  const {database,send,route,set,base,auth,stored,audit}=await realInclude(t);
  const flag=async()=>{const response=await fetch(`${base}/api/v1/gcp-sets/${set.id}`,{headers:auth});assert.equal(response.status,200);return (await response.json()).points[0].excludedByFile===true;};
  // Only an exclusion may carry via, and only the value file.
  for(const body of [{included:false,via:'manual'},{included:false,via:null},{included:true,via:'other'},{included:false,via:'file',extra:1}])
    assert.equal((await send(route,'PATCH',`via-invalid-${JSON.stringify(body).length}-${body.included}`,body)).status,400,JSON.stringify(body));
  assert.equal(await flag(),false);
  const off=await send(route,'PATCH','via-file-off-1',{included:false,via:'file'});assert.equal(off.status,200);
  assert.equal(stored().included,0);assert.equal(JSON.parse(audit().at(-1).details_json).via,'file');assert.equal(await flag(),true);
  // The same request again is its stored reply, with no second audit; the same key with a different via is a conflict.
  const events=audit().length;
  const replay=await send(route,'PATCH','via-file-off-1',{included:false,via:'file'});
  assert.equal(replay.status,200);assert.equal(replay.headers.get('Idempotency-Replayed'),'true');assert.equal(audit().length,events);
  const changed=await send(route,'PATCH','via-file-off-1',{included:false});
  assert.equal(changed.status,409);assert.equal((await changed.json()).code,'idempotency_conflict');assert.equal(audit().length,events);
  // An ordinary Include restores it; a manual exclusion after a file exclusion supersedes it.
  assert.equal((await send(route,'PATCH','via-manual-on-2',{included:true})).status,200);assert.equal(await flag(),false);
  assert.equal((await send(route,'PATCH','via-file-off-3',{included:false,via:'file'})).status,200);assert.equal(await flag(),true);
  assert.equal((await send(route,'PATCH','via-manual-off-4',{included:false})).status,200);assert.equal(await flag(),false,'the manual exclusion is the latest choice');
  // Back to a file exclusion, then damage its audit: missing, malformed or for another set is never a file exclusion.
  assert.equal((await send(route,'PATCH','via-manual-on-5',{included:true})).status,200);
  assert.equal((await send(route,'PATCH','via-file-off-6',{included:false,via:'file'})).status,200);assert.equal(await flag(),true);
  const head=audit().at(-1);
  database.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(head.details_json),setId:'another-set'}),head.id);assert.equal(await flag(),false,'another set');
  database.prepare('UPDATE audit_events SET details_json=? WHERE id=?').run('{not json',head.id);assert.equal(await flag(),false,'malformed');
  database.prepare("DELETE FROM audit_events WHERE entity_id=? AND action='gcp.point_inclusion_updated'").run(stored().id);assert.equal(await flag(),false,'missing');
  assert.equal(stored().included,0,'the exclusion itself is untouched');
});

test('a file switch never takes over a point excluded by hand, and a stale file restore cannot undo a manual exclusion',async t=>{
  const {send,route,set,base,auth,stored,audit}=await realInclude(t);
  const flag=async()=>(await (await fetch(`${base}/api/v1/gcp-sets/${set.id}`,{headers:auth})).json()).points[0].excludedByFile===true;
  // Excluded by hand, then a (stale) file Off arrives: the point is answered as it is, no audit, no file ownership.
  assert.equal((await send(route,'PATCH','stale-manual-off-1',{included:false})).status,200);
  let events=audit().length;
  const takeover=await send(route,'PATCH','stale-file-off-2',{included:false,via:'file'});
  assert.equal(takeover.status,200);const takeoverBody=await takeover.json();assert.equal(takeoverBody.unchanged,true);assert.equal(takeoverBody.point.included,false);
  assert.equal(audit().length,events,'no audit');assert.equal(await flag(),false,'still a manual exclusion');
  // A file On for it is refused the same way: it stays excluded.
  const restore=await send(route,'PATCH','stale-file-on-3',{included:true,via:'file'});
  assert.equal(restore.status,200);assert.equal((await restore.json()).unchanged,true);assert.equal(stored().included,0);assert.equal(audit().length,events);
  // Owned by the file, then excluded again by hand: the later manual choice wins, and a stale file On cannot undo it.
  assert.equal((await send(route,'PATCH','stale-manual-on-4',{included:true})).status,200);
  assert.equal((await send(route,'PATCH','stale-file-off-5',{included:false,via:'file'})).status,200);assert.equal(await flag(),true);
  assert.equal((await send(route,'PATCH','stale-manual-off-6',{included:false})).status,200);assert.equal(await flag(),false);
  events=audit().length;
  const stale=await send(route,'PATCH','stale-file-on-7',{included:true,via:'file'});
  assert.equal((await stale.json()).unchanged,true);assert.equal(stored().included,0,'the manual exclusion stands');assert.equal(audit().length,events);
  // A file On it does own restores it, as an audited file change.
  assert.equal((await send(route,'PATCH','stale-manual-on-8',{included:true})).status,200);
  assert.equal((await send(route,'PATCH','stale-file-off-9',{included:false,via:'file'})).status,200);
  const owned=await send(route,'PATCH','stale-file-on-10',{included:true,via:'file'});
  assert.equal(owned.status,200);assert.equal((await owned.json()).unchanged,undefined);assert.equal(stored().included,1);
  assert.deepEqual(JSON.parse(audit().at(-1).details_json).via,'file');
});

test('a file exclusion whose receipt cannot be written changes nothing, and its replay then completes it once',async t=>{
  const {database,send,route,set,base,auth,stored,audit}=await realInclude(t);
  const flag=async()=>(await (await fetch(`${base}/api/v1/gcp-sets/${set.id}`,{headers:auth})).json()).points[0].excludedByFile===true;
  const before=stored(),events=audit();
  database.exec(`CREATE TEMP TRIGGER abort_include_receipt BEFORE UPDATE ON main.admin_idempotency WHEN NEW.response_status IS NOT NULL BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END;`);
  const failed=await send(route,'PATCH','via-receipt-fault',{included:false,via:'file'});
  assert.equal(failed.status,503);assert.equal((await failed.json()).code,'gcp_inclusion_receipt_unavailable');
  assert.deepEqual(stored(),before);assert.deepEqual(audit(),events);assert.equal(await flag(),false);
  database.exec('DROP TRIGGER temp.abort_include_receipt');
  const retried=await send(route,'PATCH','via-receipt-fault',{included:false,via:'file'});assert.equal(retried.status,200);
  assert.equal(stored().included,0);assert.equal(audit().length,events.length+1);assert.equal(await flag(),true);
});

test('real Include audit abort rolls back the point and replays the same cached error without effects',async t=>{
  const {database,patch,read,stored,audit}=await realInclude(t);
  assert.equal((await patch(false,'audit-positive-off')).status,200);
  assert.equal((await patch(true,'audit-positive-on')).status,200);
  const before=stored(),events=audit();assert.equal(before.included,1);assert.equal(events.length,2);
  database.exec(`CREATE TEMP TRIGGER abort_include_audit BEFORE INSERT ON main.audit_events WHEN NEW.action='gcp.point_inclusion_updated' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END;`);
  const failed=await patch(false,'audit-refusal-key');assert.equal(failed.status,400);
  const payload=await failed.json();assert.equal(payload.code,'ERR_SQLITE_ERROR');
  assert.deepEqual(stored(),before);assert.deepEqual(audit(),events);
  database.exec('DROP TRIGGER temp.abort_include_audit');
  const replay=await patch(false,'audit-refusal-key');assert.equal(replay.status,400);
  assert.equal(replay.headers.get('Idempotency-Replayed'),'true');assert.deepEqual(await replay.json(),payload);
  assert.deepEqual(stored(),before);assert.deepEqual(audit(),events);
  assert.equal(await read(),true);
});

test('Include recovery receipt prevents late delivery of the original operation from overwriting a newer choice',async t=>{
  const {patch,read,stored,audit}=await realInclude(t);
  const key='held-original-key';
  let deliver;
  const original=new Promise(resolve=>{deliver=resolve;}).then(()=>patch(false,key));
  assert.equal(await read(),true);assert.equal(audit().length,0);
  const recovery=await patch(false,key);assert.equal(recovery.status,200);
  const receipt=await recovery.json();assert.equal(receipt.point.included,false);
  assert.equal(stored().included,0);assert.equal(audit().length,1);
  const newer=await patch(true,'newer-choice-key');assert.equal(newer.status,200);
  assert.equal((await newer.json()).point.included,true);assert.equal(stored().included,1);
  deliver();
  const late=await original;assert.equal(late.status,200);assert.equal(late.headers.get('Idempotency-Replayed'),'true');
  assert.deepEqual(await late.json(),receipt);
  assert.equal(await read(),true);
  assert.deepEqual(audit().map(event=>JSON.parse(event.details_json).included),[false,true]);
});

for(const phase of ['BEFORE','AFTER']) test(`real Include ${phase} receipt UPDATE fault rolls back the point and permits exact replay`,async t=>{
  const {database,patch,read,stored,audit}=await realInclude(t);
  const key='receipt-failure-key';
  const before=stored(),events=audit();
  database.exec(`CREATE TEMP TRIGGER abort_include_receipt ${phase} UPDATE ON main.admin_idempotency
    WHEN NEW.idempotency_key='receipt-failure-key' BEGIN SELECT RAISE(FAIL,'synthetic receipt failure'); END;`);
  const failed=await patch(false,key);
  assert.deepEqual(stored(),before,'receipt failure must roll back the point');
  assert.deepEqual(audit(),events,'receipt failure must roll back the audit');
  assert.equal(failed.status,503);
  const receiptStatus=()=>database.prepare('SELECT response_status FROM admin_idempotency WHERE idempotency_key=?').get(key).response_status;
  assert.equal(receiptStatus(),null,'even an AFTER UPDATE fault must leave no success receipt');
  assert.equal(await read(),true);
  database.exec('DROP TRIGGER temp.abort_include_receipt');
  const conflict=await patch(true,key);
  assert.equal(conflict.status,409);assert.equal((await conflict.json()).code,'idempotency_conflict');
  const retry=await patch(false,key);assert.equal(retry.status,200);
  const receipt=await retry.json();assert.equal(receipt.point.included,false);assert.equal(receiptStatus(),200);
  assert.equal(await read(),false);assert.equal(audit().length,1);
  assert.equal((await patch(true,'newer-choice-key')).status,200);
  const late=await patch(false,key);assert.equal(late.status,200);
  assert.equal(late.headers.get('Idempotency-Replayed'),'true');assert.deepEqual(await late.json(),receipt);
  assert.equal(await read(),true);
  assert.deepEqual(audit().map(event=>JSON.parse(event.details_json).included),[false,true]);
});

test('real Include original cannot apply for the first time after a newer choice was acknowledged',async t=>{
  const {database,patch,read,stored,audit}=await realInclude(t);
  const key='receipt-failure-key';
  database.exec(`CREATE TEMP TRIGGER abort_include_receipt BEFORE UPDATE ON main.admin_idempotency
    WHEN NEW.idempotency_key='receipt-failure-key' BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END;`);
  assert.equal((await patch(false,key)).status,503);
  database.exec('DROP TRIGGER temp.abort_include_receipt');
  assert.equal((await patch(true,'newer-choice-key')).status,200);
  const before=stored(),events=audit();assert.equal(events.length,1);
  const late=await patch(false,key);assert.equal(late.status,409);
  assert.equal((await late.json()).code,'gcp_inclusion_superseded');
  assert.deepEqual(stored(),before);assert.deepEqual(audit(),events);assert.equal(await read(),true);
});

test('HTTP retry refuses a previous dataset that no longer matches the enabled GCP marks',async t=>{
  const {base,dataset,database,processing,point,send}=await realInclude(t);
  const other=processing.createDataset({projectId:dataset.projectId,displayName:'Other',storageMode:'managed',rootKey:'datasets',relativePath:crypto.randomUUID()});
  processing.finalizeDataset(other.id,[{id:'other-photo',relativePath:'photo.jpg',byteSize:1,sha256:'b'.repeat(64),contentType:'image/jpeg'}],'b'.repeat(64));
  const task=processing.createTask({projectId:dataset.projectId,datasetId:dataset.id,displayName:'Synthetic'});
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'Synthetic',endpoint:'http://127.0.0.1:3000',enabled:true});
  const previous=processing.createAttempt({taskId:task.id,datasetId:other.id,providerId:provider.id});
  assert.equal(processing.cancelAttempt(previous.id).status,'cancelled');
  const marked=await send(`${base}/api/v1/tasks/${task.id}/gcp-correspondences`,'POST','retry-mark-key',{pointId:point.id,imageFileId:'image-one',pixelX:0,pixelY:0});
  assert.equal(marked.status,201);
  const counts=()=>['attempts','jobs','attempt_gcp_snapshots','attempt_gcp_checkpoints'].map(s=>database.prepare(`SELECT COUNT(*) n FROM processing_${s}`).get().n);
  const before=counts(),retry=await send(`${base}/api/v1/attempts/${previous.id}/retry`,'POST','retry-refusal-key',{});
  assert.equal(retry.status,409);assert.equal((await retry.json()).code,'gcp_dataset_mismatch');assert.deepEqual(counts(),before);
});

test('HTTP retry of a skipped run is refused with 409 once marks were added',async t=>{
  const {base,dataset,database,processing,point,send}=await realInclude(t);
  const task=processing.createTask({projectId:dataset.projectId,datasetId:dataset.id,displayName:'Skipped'});
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'Synthetic',endpoint:'http://127.0.0.1:3000',enabled:true});
  const previous=processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'skip'});
  assert.equal(processing.cancelAttempt(previous.id).status,'cancelled');
  const marked=await send(`${base}/api/v1/tasks/${task.id}/gcp-correspondences`,'POST','skip-mark-key',{pointId:point.id,imageFileId:'image-one',pixelX:0,pixelY:0});
  assert.equal(marked.status,201);
  const attempts=()=>database.prepare('SELECT COUNT(*) n FROM processing_attempts').get().n,before=attempts();
  const retry=await send(`${base}/api/v1/attempts/${previous.id}/retry`,'POST','skip-retry-key',{});
  assert.equal(retry.status,409);assert.equal((await retry.json()).code,'gcp_decision_changed');assert.equal(attempts(),before);
});

test('unexpected repository details are not reflected in GCP responses',async(t)=>{
  const {base,dataset}=await fixture(t),source='point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n';
  const response=await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import`,{method:'POST',headers:{authorization:'Bearer admin','content-type':'application/json','idempotency-key':'bad-source'},
    body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',sourceFileId:'missing-file',content:source})});
  assert.equal(response.status,400);const payload=await response.json();assert.equal(payload.code,'invalid_source_file');assert.doesNotMatch(payload.error,/SELECT|constraint|sqlite/i);
});

test('auto candidates adapt to camera spacing, accuracy and footprint metadata without claiming visibility',async(t)=>{
  const {base,dataset,database}=await fixture(t),headers={authorization:'Bearer admin','content-type':'application/json','idempotency-key':'rank-import'};
  const imported=await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import`,{method:'POST',headers,body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content:'point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n'})});
  const pointId=(await imported.json()).points[0].id,timestamp=new Date().toISOString(),sha='a'.repeat(64);
  const insert=database.prepare(`INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,metadata_json,created_at,mime_type,latitude,longitude)
    VALUES (?,?,?,?,?,?,'{}',?,?,?,?)`);
  for(let index=0;index<15;index+=1)insert.run(`rank-${index}`,dataset.id,`rank-${index}.jpg`,1,sha,'image/jpeg',timestamp,'image/jpeg',44.5+(index+1)*0.00001,-88.1);
  const route=`${base}/api/v1/datasets/${dataset.id}/gcp-images?pointId=${pointId}&mode=auto&limit=20`,auth={authorization:'Bearer admin'};
  const dense=await (await fetch(route,{headers:auth})).json();
  assert.equal(dense.ranking.reason,'adaptive_camera_spacing');assert.equal(dense.ranking.visibilityConfirmed,false);
  database.prepare("UPDATE dataset_files SET latitude=44.5+(CAST(substr(id,6) AS INTEGER)+1)*0.001 WHERE id LIKE 'rank-%'").run();
  const sparse=await (await fetch(route,{headers:auth})).json();
  assert.ok(sparse.ranking.radiusM>dense.ranking.radiusM);
  const metadata=database.prepare(`INSERT INTO gcp_image_ranking_metadata(dataset_file_id,horizontal_accuracy_m,source,updated_at) VALUES (?,50,'test',?)`);
  for(let index=0;index<15;index+=1)metadata.run(`rank-${index}`,timestamp);
  const accurate=await (await fetch(route,{headers:auth})).json();assert.ok(accurate.ranking.radiusM>sparse.ranking.radiusM);
  database.prepare('UPDATE gcp_image_ranking_metadata SET footprint_radius_m=1').run();
  const footprint=await (await fetch(route,{headers:auth})).json();
  assert.equal(footprint.ranking.reason,'median_camera_footprint_metadata');assert.equal(footprint.ranking.mode,'nearest_fallback');
  assert.equal(footprint.images.length,12);assert.equal(footprint.ranking.visibilityConfirmed,false);
});

test('omitted GCP search settings use 50 feet and never silently expand for fewer candidates',async(t)=>{
  const {base,dataset,database}=await fixture(t),headers={authorization:'Bearer admin','content-type':'application/json','idempotency-key':'fixed-control'};
  const imported=await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import`,{method:'POST',headers,
    body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content:'point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n'})});
  const pointId=(await imported.json()).points[0].id,timestamp=new Date().toISOString(),sha='a'.repeat(64);
  const insert=database.prepare(`INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,metadata_json,created_at,mime_type,latitude,longitude)
    VALUES (?,?,?,?,?,?,'{}',?,?,?,?)`);
  insert.run('near-camera',dataset.id,'near.jpg',1,sha,'image/jpeg',timestamp,'image/jpeg',44.5001,-88.1);
  insert.run('far-camera',dataset.id,'far.jpg',1,sha,'image/jpeg',timestamp,'image/jpeg',44.5002,-88.1);
  const route=`${base}/api/v1/datasets/${dataset.id}/gcp-images?pointId=${pointId}`,auth={authorization:'Bearer admin'};
  const defaults=await (await fetch(route,{headers:auth})).json();
  assert.equal(defaults.ranking.mode,'radius');assert.equal(defaults.ranking.radiusM,15.24);
  assert.equal(defaults.ranking.basis,'camera_proximity');assert.equal(defaults.ranking.visibilityConfirmed,false);
  assert.deepEqual(defaults.images.map(image=>image.id),['near-camera']);
  assert.equal(defaults.ranking.warnings.length,1);
  const fixed=await (await fetch(`${route}&mode=radius`,{headers:auth})).json();
  assert.deepEqual(fixed.images.map(image=>image.id),['near-camera']);assert.equal(fixed.ranking.radiusM,15.24);
  const custom=await (await fetch(`${route}&mode=radius&radiusM=30.48`,{headers:auth})).json();
  assert.deepEqual(custom.images.map(image=>image.id),['near-camera','far-camera']);
  const nearest=await (await fetch(`${route}&mode=nearest`,{headers:auth})).json();
  assert.equal(nearest.images.length,2);
  const adaptive=await (await fetch(`${route}&mode=auto`,{headers:auth})).json();
  assert.equal(adaptive.ranking.mode,'nearest_fallback');assert.equal(adaptive.images.length,2);
  for(const radius of ['0','-1','NaN','Infinity','100001']) {
    const response=await fetch(`${route}&radiusM=${radius}`,{headers:auth});assert.equal(response.status,400);
  }
});

test('a radius read lists every photo within the radius, past the 200 nearest, a page at a time with no overall cap',async(t)=>{
  const {base,dataset,database}=await fixture(t),headers={authorization:'Bearer admin','content-type':'application/json','idempotency-key':'radius-control'};
  const imported=await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import`,{method:'POST',headers,
    body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content:'point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n'})});
  const pointId=(await imported.json()).points[0].id,timestamp=new Date().toISOString(),sha='a'.repeat(64);
  const insert=database.prepare(`INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,metadata_json,created_at,mime_type,latitude,longitude)
    VALUES (?,?,?,?,?,?,'{}',?,?,?,?)`);
  // 250 cameras within about 10 m of the point; one 40 m east; one 60 m north.
  for(let index=0;index<250;index+=1)insert.run(`near-${index}`,dataset.id,`near-${index}.jpg`,1,sha,'image/jpeg',timestamp,'image/jpeg',44.5+((index%16)-8)*0.000005,-88.1+(Math.floor(index/16)-8)*0.000007);
  insert.run('oblique',dataset.id,'oblique.jpg',1,sha,'image/jpeg',timestamp,'image/jpeg',44.5,-88.1+40/(111195*Math.cos(44.5*Math.PI/180)));
  insert.run('beyond',dataset.id,'beyond.jpg',1,sha,'image/jpeg',timestamp,'image/jpeg',44.5+60/111195,-88.1);
  const route=`${base}/api/v1/datasets/${dataset.id}/gcp-images?pointId=${pointId}`,auth={authorization:'Bearer admin'};
  const read=async(query)=>{const images=[],cursors=[];for(let cursor=null;;){const page=await (await fetch(`${route}&${query}${cursor?`&cursor=${cursor}`:''}`,{headers:auth})).json();images.push(...page.images);if(!page.nextCursor)return {images,pages:cursors.length+1};cursors.push(cursor=page.nextCursor);}};
  const whole=await (await fetch(`${route}&mode=radius&radiusM=45&limit=1000`,{headers:auth})).json();
  assert.equal(whole.images.length,251,'every camera within 45 m, not just the 200 nearest');assert.equal(whole.nextCursor,null);
  assert.equal(whole.images.at(-1).id,'oblique');assert.ok(whole.images.every(image=>image.distanceM<=45));
  assert.deepEqual(whole.images.map(image=>image.distanceM),[...whole.images.map(image=>image.distanceM)].sort((a,b)=>a-b),'nearest first');
  const paged=await read('mode=radius&radiusM=45&limit=60');
  assert.equal(paged.pages,5);assert.deepEqual(paged.images.map(image=>image.id).sort(),whole.images.map(image=>image.id).sort(),'pages hold every photo once');
  const narrow=await read('mode=radius&radiusM=30&limit=100');
  assert.equal(narrow.images.length,250);assert.ok(!narrow.images.some(image=>image.id==='oblique'));
  for(const query of ['mode=radius&radiusM=45&limit=1001','mode=radius&radiusM=45&cursor=bad','mode=nearest&cursor='+Buffer.from(JSON.stringify({rank:0,id:'near-0'})).toString('base64url')])
    assert.equal((await fetch(`${route}&${query}`,{headers:auth})).status,400,query);
  const nearest=await (await fetch(`${route}&mode=nearest&limit=1000`,{headers:auth})).json();
  assert.equal(nearest.images.length,200,'the other modes still rank the 200 nearest');assert.equal(nearest.nextCursor,null);
});

// Fictional open-water positions. far-a is nearer than near-b on a flat map scaled at the point, but farther on the sphere.
const radiusPhotos=async(t,point,photos)=>{
  const {base,dataset,database}=await fixture(t),headers={authorization:'Bearer admin','content-type':'application/json','idempotency-key':'radius-edge'};
  const imported=await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import`,{method:'POST',headers,
    body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content:`point_id,label,latitude,longitude,elevation_m\nA,A,${point[0]},${point[1]},10\n`})});
  const pointId=(await imported.json()).points[0].id,timestamp=new Date().toISOString(),sha='a'.repeat(64);
  const insert=database.prepare(`INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,metadata_json,created_at,mime_type,latitude,longitude)
    VALUES (?,?,?,?,?,?,'{}',?,?,?,?)`);
  for(const [id,latitude,longitude] of photos)insert.run(id,dataset.id,`${id}.jpg`,1,sha,'image/jpeg',timestamp,'image/jpeg',latitude,longitude);
  return `${base}/api/v1/datasets/${dataset.id}/gcp-images?pointId=${pointId}`;
};

test('radius pages are in sphere-distance order across pages, not only within each page',async(t)=>{
  const route=await radiusPhotos(t,[60,-30],[['far-a',59.6,-28.8],['near-b',60.7215,-30]]),auth={authorization:'Bearer admin'},ids=[],distances=[];
  for(let cursor=null;;){const page=await (await fetch(`${route}&mode=radius&radiusM=90000&limit=1${cursor?`&cursor=${cursor}`:''}`,{headers:auth})).json();
    ids.push(...page.images.map(image=>image.id));distances.push(...page.images.map(image=>image.distanceM));if(!(cursor=page.nextCursor))break;}
  assert.deepEqual(ids,['near-b','far-a']);assert.ok(distances[0]<distances[1]);
});

test('a radius read finds a photo across the ±180° meridian',async(t)=>{
  const route=await radiusPhotos(t,[10,179.9999],[['across',10,-179.9999]]);
  const read=await (await fetch(`${route}&mode=radius&radiusM=50`,{headers:{authorization:'Bearer admin'}})).json();
  assert.deepEqual(read.images.map(image=>image.id),['across']);assert.ok(read.images[0].distanceM<30);
});

test('attempt checkpoint report waits for output, then compares the DSM with surveyed NAVD88 elevations',async(t)=>{
  const {base,dataset,database,imagePath}=await fixture(t),processing=new ProcessingRepository(database),auth={authorization:'Bearer admin'};
  const content='point_id,label,latitude,longitude,elevation_m,role\nA,A,44.5,-89.5,250,control\nCHK,CHK,44.50001,-89.50001,249.9,checkpoint\n';
  const imported=await (await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import`,{method:'POST',headers:{...auth,'content-type':'application/json','idempotency-key':'roles'},
    body:JSON.stringify({displayName:'Control',format:'generic-csv-v1',fileName:'control.csv',content})})).json();
  const task=processing.createTask({projectId:processing.getDataset(dataset.id).projectId,datasetId:dataset.id,displayName:'Model'});
  const gcp=new (require('../server/gcpRepository').GcpRepository)(database);
  for(const point of imported.points)gcp.createCorrespondence({taskId:task.id,pointId:point.id,imageFileId:'image-one',pixelX:1,pixelY:1});
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'ODM',endpoint:'http://127.0.0.1:3000',enabled:true});
  const attempt=processing.createAttempt({taskId:task.id,providerId:provider.id,options:{}}),route=`${base}/api/v1/attempts/${attempt.id}/gcp-checkpoints`;
  assert.equal((await fetch(route)).status,401);
  const waiting=await (await fetch(route,{headers:auth})).json();
  assert.equal(waiting.reportStatus,'awaiting_output');assert.equal(waiting.report,null);
  assert.deepEqual(waiting.checkpoints.map(point=>point.externalId),['CHK']);
  // A run that failed or was cancelled without output is final, so an open editor stops re-reading it.
  const statusBefore=database.prepare('SELECT status FROM processing_attempts WHERE id=?').get(attempt.id).status;
  for(const ended of ['failed','cancelled']){
    database.prepare('UPDATE processing_attempts SET status=? WHERE id=?').run(ended,attempt.id);
    const final=await (await fetch(route,{headers:auth})).json();
    assert.equal(final.reportStatus,'no_output',ended);assert.equal(final.report,null);assert.deepEqual(final.checkpoints.map(point=>point.externalId),['CHK']);
  }
  database.prepare('UPDATE processing_attempts SET status=? WHERE id=?').run(statusBefore,attempt.id);
  const at=new Date().toISOString(),dsmRelative=`${crypto.randomUUID()}/dsm.tif`;
  database.prepare("INSERT INTO models(id,provider,provider_model_id,display_name,status,created_at,updated_at) VALUES ('m1','local','m1','Model','ready',?,?)").run(at,at);
  database.prepare("INSERT INTO model_versions(id,model_id,provider_version_id,source_locator_json,status,created_at,updated_at) VALUES ('v1','m1','v1','{}','ready',?,?)").run(at,at);
  database.prepare("INSERT INTO model_assets(id,version_id,kind,root_key,relative_path,format,created_at) VALUES ('a1','v1','dsm','datasets',?,'tif',?)").run(dsmRelative,at);
  processing.setAttemptResult(attempt.id,'m1','v1');
  // The fixture's storage resolves every path under <root>/datasets; the DSM file does not exist yet.
  const dsmFile=path.join(path.dirname(path.dirname(imagePath)),...dsmRelative.split('/'));
  const {writeArrayBuffer}=await import('geotiff'),{createUtmProjection}=await import('../utm-conversion.mjs');
  const [e,n]=createUtmProjection({zoneLon0Deg:-87}).latLonToUtm(44.50001,-89.50001);
  fs.mkdirSync(path.dirname(dsmFile),{recursive:true});
  fs.writeFileSync(dsmFile,Buffer.from(writeArrayBuffer(new Float32Array(36).fill(250),{width:6,height:6,ModelPixelScale:[1,1,0],ModelTiepoint:[0,0,0,e-3,n+3,0],ProjectedCSTypeGeoKey:32616,GTModelTypeGeoKey:1,GTRasterTypeGeoKey:1})));
  const ready=await (await fetch(route,{headers:auth})).json();
  assert.equal(ready.reportStatus,'ready');
  assert.equal(ready.report.points[0].externalId,'CHK');
  assert.ok(Math.abs(ready.report.points[0].dzM-0.1)<1e-4,JSON.stringify(ready.report.points[0]));
  assert.ok(Math.abs(ready.report.summary.rmseZM-0.1)<1e-4);
  const none=processing.createTask({projectId:processing.getDataset(dataset.id).projectId,datasetId:dataset.id,displayName:'No marks'});
  const plain=processing.createAttempt({taskId:none.id,providerId:provider.id,options:{}});
  assert.equal((await (await fetch(`${base}/api/v1/attempts/${plain.id}/gcp-checkpoints`,{headers:auth})).json()).reportStatus,'no_checkpoints');
  assert.equal((await fetch(`${base}/api/v1/attempts/missing/gcp-checkpoints`,{headers:auth})).status,404);
});
