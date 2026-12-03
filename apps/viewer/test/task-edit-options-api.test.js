'use strict';
// Edit options on a failed or cancelled run: the normal attempts POST, bound to the run the operator opened.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),test=require('node:test'),express=require('express');
const {hashToken}=require('../server/auth');const {config}=require('../server/config');const {openDatabase}=require('../server/database');
const {createProcessingApi}=require('../server/processingApi');const {ProcessingRepository}=require('../server/processingRepository');const {ViewerRepository}=require('../server/repository');

async function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ltds-edit-options-')),database=openDatabase(path.join(root,'viewer.sqlite')),processing=new ProcessingRepository(database);
  let server;t.after(async()=>{if(server?.listening)await new Promise(resolve=>server.close(resolve));database.close();fs.rmSync(root,{recursive:true,force:true});});
  const project=processing.createProject({displayName:'Synthetic project'});
  const dataset=processing.createDataset({projectId:project.id,displayName:'Synthetic photos',storageMode:'managed',rootKey:'datasets',relativePath:'synthetic'});
  processing.finalizeDataset(dataset.id,[{relativePath:'a.jpg',byteSize:5,sha256:crypto.createHash('sha256').update('photo').digest('hex')}],'c'.repeat(64));
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'Synthetic node',endpoint:'http://synthetic-odm.invalid',enabled:true});
  processing.updateProviderCapabilities(provider.id,{capabilities:{options:['pc-ept','gltf','3d-tiles'].map(name=>({name,type:'bool'})).concat([{name:'matcher-neighbors',type:'int'}])},fingerprint:'f'.repeat(64),health:'healthy'});
  processing.recordWorkerHeartbeat('synthetic-worker',{meshDerivatives:config.meshDerivativesEnabled});
  const token=crypto.randomBytes(32).toString('base64url');
  processing.createAdminSession({tokenHash:hashToken(token),subject:'ops:synthetic',permissions:['viewer.processing.read','viewer.processing.write'],expiresAt:new Date(Date.now()+300_000).toISOString()});
  const deny=()=>{throw new Error('unexpected outbound service call');},app=express();
  app.use(express.json({verify:(req,_res,bytes)=>{req.rawBody=Buffer.from(bytes);}}));
  app.use(createProcessingApi({repository:new ViewerRepository(database),processing,storage:{resolve:()=>root},providerFetch:deny,clientGrantFetch:deny}));
  await new Promise(resolve=>{server=app.listen(0,'127.0.0.1',resolve);});
  const base=`http://127.0.0.1:${server.address().port}`;
  async function request(route,{method='GET',body}={}){
    const headers={authorization:`Bearer ${token}`};if(method!=='GET'){headers['Idempotency-Key']=crypto.randomUUID();headers['Content-Type']='application/json';}
    const response=await fetch(`${base}${route}`,{method,headers,body:body&&JSON.stringify(body)});return{status:response.status,body:await response.json()};
  }
  const task=processing.createTask({projectId:project.id,datasetId:dataset.id,displayName:'Synthetic task'});
  const count=()=>database.prepare('SELECT COUNT(*) n FROM processing_attempts WHERE task_id=?').get(task.id).n;
  return{processing,provider,task,request,count};
}

test('Run again from a failed run creates a new run with the edited options and keeps the old run as it was',async t=>{
  const f=await fixture(t),first=f.processing.createAttempt({taskId:f.task.id,providerId:f.provider.id,options:{'matcher-neighbors':8}});
  f.processing.transitionAttempt(first.id,'failed',{errorCode:'synthetic_failure',errorMessage:'Synthetic failure'});
  const created=await f.request(`/api/v1/tasks/${f.task.id}/attempts`,{method:'POST',body:{providerId:f.provider.id,options:{'matcher-neighbors':12},sourceAttemptId:first.id}});
  assert.equal(created.status,202,JSON.stringify(created.body));assert.equal(created.body.attempt.options['matcher-neighbors'],12);
  const old=(await f.request(`/api/v1/attempts/${first.id}`)).body.attempt,next=(await f.request(`/api/v1/attempts/${created.body.attempt.id}`)).body.attempt;
  assert.deepEqual([old.status,old.options['matcher-neighbors'],old.attemptNumber],['failed',8,1]);
  assert.deepEqual([next.attemptNumber,next.options['matcher-neighbors']],[2,12]);
});

test('a dialog opened on a run that is no longer the latest is refused and creates nothing',async t=>{
  const f=await fixture(t),first=f.processing.createAttempt({taskId:f.task.id,providerId:f.provider.id,options:{'matcher-neighbors':8}});
  f.processing.transitionAttempt(first.id,'failed');
  const retried=f.processing.retryAttempt(first.id,'ops:other');f.processing.transitionAttempt(retried.id,'cancelled');
  const before=f.count(),stale=await f.request(`/api/v1/tasks/${f.task.id}/attempts`,{method:'POST',body:{providerId:f.provider.id,options:{'matcher-neighbors':12},sourceAttemptId:first.id}});
  assert.equal(stale.status,409);assert.equal(stale.body.code,'attempt_superseded');assert.match(stale.body.error,/latest run/);assert.equal(f.count(),before);
  const invalid=await f.request(`/api/v1/tasks/${f.task.id}/attempts`,{method:'POST',body:{providerId:f.provider.id,sourceAttemptId:42}});
  assert.equal(invalid.status,400);assert.equal(f.count(),before);
});

test('an earlier explicit GCP Skip carries over to Run again, as it does for Restart provider run',async t=>{
  const f=await fixture(t),first=f.processing.createAttempt({taskId:f.task.id,providerId:f.provider.id,gcpStep:'skip'});
  f.processing.cancelAttempt(first.id);
  const created=await f.request(`/api/v1/tasks/${f.task.id}/attempts`,{method:'POST',body:{providerId:f.provider.id,options:{'matcher-neighbors':12},sourceAttemptId:first.id}});
  assert.equal(created.status,202,JSON.stringify(created.body));
  assert.equal(f.processing.getAttemptProvenance(created.body.attempt.id)?.submission?.gcpSkipped,true);
});

test('a stale dialog while the successor is still live gets attempt_in_progress first, then attempt_superseded once it ends',async t=>{
  const f=await fixture(t),first=f.processing.createAttempt({taskId:f.task.id,providerId:f.provider.id,options:{'matcher-neighbors':8}});
  f.processing.transitionAttempt(first.id,'failed');
  const successor=f.processing.retryAttempt(first.id,'ops:other'),before=f.count(),body={providerId:f.provider.id,options:{'matcher-neighbors':12},sourceAttemptId:first.id};
  const live=await f.request(`/api/v1/tasks/${f.task.id}/attempts`,{method:'POST',body});
  assert.equal(live.status,409);assert.equal(live.body.code,'attempt_in_progress');assert.equal(f.count(),before);
  f.processing.cancelAttempt(successor.id);
  const ended=await f.request(`/api/v1/tasks/${f.task.id}/attempts`,{method:'POST',body});
  assert.equal(ended.status,409);assert.equal(ended.body.code,'attempt_superseded');assert.equal(f.count(),before);
});
