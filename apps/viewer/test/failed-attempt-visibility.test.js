'use strict';
const assert=require('node:assert/strict');
const express=require('express');
const test=require('node:test');
const auth=require('../server/auth');
const {openDatabase}=require('../server/database');
const {createProcessingApi}=require('../server/processingApi');
const {ProcessingRepository}=require('../server/processingRepository');
const {createProjectShareApi}=require('../server/projectShareApi');
const {ViewerRepository}=require('../server/repository');
const {processOne}=require('../server/processingWorker');

// The detailed ODM failure is staff diagnostics: readable with viewer.processing.read, never in shared/client views.
test('the ODM failure detail reaches staff attempt routes only, not other sessions or project share links',async t=>{
  const database=openDatabase(':memory:'),processing=new ProcessingRepository(database),repository=new ViewerRepository(database);
  const project=processing.createProject({displayName:'Shared project'});
  const dataset=processing.createDataset({projectId:project.id,displayName:'Photos',storageMode:'managed',rootKey:'datasets',relativePath:'visibility'});
  processing.finalizeDataset(dataset.id,[{relativePath:'photo.jpg',byteSize:1,sha256:'a'.repeat(64)}],'b'.repeat(64));
  const task=processing.createTask({projectId:project.id,datasetId:dataset.id,displayName:'Failed flight'});
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'ODM',endpoint:'http://127.0.0.1:3000',enabled:true});
  const attempt=processing.createAttempt({taskId:task.id,providerId:provider.id,options:{}});
  database.prepare("UPDATE processing_jobs SET status='complete' WHERE attempt_id=?").run(attempt.id);
  database.prepare("UPDATE processing_attempts SET status='running' WHERE id=?").run(attempt.id);
  processing.enqueueJob(attempt.id,'reconcile');
  database.prepare("UPDATE processing_jobs SET available_at='2000' WHERE attempt_id=? AND job_type='reconcile'").run(attempt.id);
  const lines=['[INFO]    Running opensfm stage','RuntimeError: Accessing invalid ShotID <img src=x onerror=alert(1)>'];
  await processOne({processing,config:{},adapterFactory:()=>({status:async()=>({status:'failed',statusCode:30,progress:0.4}),output:async()=>({lines,nextLine:2})})},'visibility-worker');
  const detail='RuntimeError: Accessing invalid ShotID';
  assert.match(processing.getAttempt(attempt.id).errorMessage,/^ODM processing failed in the opensfm stage: RuntimeError: Accessing invalid ShotID/);

  const staff='failed-visibility-staff-token-0000000000',other='failed-visibility-other-token-0000000000';
  const expiresAt=new Date(Date.now()+600000).toISOString();
  processing.createAdminSession({tokenHash:auth.hashToken(staff),subject:'ops:staff',permissions:['viewer.processing.read'],displayUnits:'imperial',expiresAt});
  processing.createAdminSession({tokenHash:auth.hashToken(other),subject:'ops:other',permissions:['viewer.shares.read'],displayUnits:'imperial',expiresAt});
  const publicToken=auth.newShareToken().token;
  repository.createProjectShare({projectId:project.id,publicIdHash:auth.hashToken(publicToken),passwordHash:null,permissions:{view:true,measure:true,cameras:false,download:false},label:'Client review'});

  const app=express();app.use(express.json());
  app.use((req,_res,next)=>{req.cookies={};next();});
  app.use(createProjectShareApi({repository,processing}));
  app.use(createProcessingApi({repository,processing,storage:{}}));
  const server=await new Promise(resolve=>{const value=app.listen(0,'127.0.0.1',()=>resolve(value));});
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));database.close();});
  const base=`http://127.0.0.1:${server.address().port}`;
  const get=async(route,token)=>{const response=await fetch(`${base}${route}`,token?{headers:{authorization:`Bearer ${token}`}}:{});return{status:response.status,text:await response.text()};};

  for(const route of [`/api/v1/attempts/${attempt.id}`,`/api/v1/attempts/${attempt.id}/diagnostics`]){
    const seen=await get(route,staff);
    assert.equal(seen.status,200,route);assert.ok(seen.text.includes(detail),`${route} shows staff the ODM error`);
    const denied=await get(route,other);
    assert.equal(denied.status,403,route);assert.ok(!denied.text.includes(detail),`${route} hides it from sessions without viewer.processing.read`);
  }
  for(const [route,status] of [[`/api/project-share/${publicToken}`,200],[`/api/project-share/${publicToken}/tasks/${task.id}`,404]]){
    const shared=await get(route);assert.equal(shared.status,status,route);
    assert.ok(!shared.text.includes(detail)&&!shared.text.includes('opensfm'),`${route} never carries the failure detail (status ${shared.status})`);
  }
});
