'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {openDatabase}=require('../server/database');
const {ProcessingRepository}=require('../server/processingRepository');
const storageManager=require('../server/storageManager');
const {StorageManager}=storageManager;
const {processSubmit}=require('../server/processingWorker');

const PHOTOS=7;
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ltds-submit-verify-'));
  const directories=Object.fromEntries(['datasets','models','cache','trash'].map((name)=>[name,path.join(root,name)]));
  for(const directory of Object.values(directories))fs.mkdirSync(directory,{recursive:true});
  const database=openDatabase(path.join(root,'viewer.sqlite')),processing=new ProcessingRepository(database);
  const storage=new StorageManager({datasetsMount:directories.datasets,modelsMount:directories.models,cacheMount:directories.cache,trashMount:directories.trash,storageReserveBytes:0,storageReservePercent:0});
  storage.requireProcessingHeadroom=()=>({});
  t.after(()=>{database.close();fs.rmSync(root,{recursive:true,force:true});});
  const project=processing.createProject({displayName:'Survey'}),relativePath=crypto.randomUUID(),directory=path.join(directories.datasets,relativePath);
  const draft=processing.createDataset({projectId:project.id,displayName:'Flight',storageMode:'managed',rootKey:'datasets',relativePath});
  fs.mkdirSync(directory,{recursive:true});
  const files=Array.from({length:PHOTOS},(_,index)=>{const body=Buffer.from(`jpeg ${index}`),name=`DJI_${index}.JPG`;fs.writeFileSync(path.join(directory,name),body);
    return {id:`photo-${index}`,relativePath:name,byteSize:body.length,sha256:crypto.createHash('sha256').update(body).digest('hex'),contentType:'image/jpeg'};});
  processing.finalizeDataset(draft.id,files,crypto.createHash('sha256').update('manifest').digest('hex'));
  const task=processing.createTask({projectId:project.id,datasetId:draft.id,displayName:'Model'});
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'ODM',endpoint:'http://127.0.0.1:3000',enabled:true});
  const attempt=processing.createAttempt({taskId:task.id,providerId:provider.id,options:{}});
  return {database,processing,storage,directory,attempt};
}
// The provider is asked for the task only after every file is verified; stopping there isolates the verification pass.
const STOP=Object.assign(new Error('stop after verification'),{code:'test_stop'});
async function submitUntilProvider(c,adapter={status:async()=>{throw STOP;}}){
  const job=c.processing.claimJob('worker-verify');
  return processSubmit(job,{processing:c.processing,storage:c.storage,config:{},signal:new AbortController().signal,adapterFactory:()=>adapter});
}
const logs=(c,id)=>c.database.prepare('SELECT message FROM processing_logs WHERE attempt_id=? ORDER BY id').all(id).map(row=>row.message);
const events=(c,id)=>c.database.prepare('SELECT event_type FROM processing_events WHERE attempt_id=? ORDER BY created_at,rowid').all(id).map(row=>row.event_type);

test('the pre-upload check shows Verifying photos N of M and reads three files at a time',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let inFlight=0,most=0;
  storageManager.hashFile=async(...args)=>{inFlight++;most=Math.max(most,inFlight);await new Promise(resolve=>setTimeout(resolve,15));try{return await hash(...args);}finally{inFlight--;}};
  t.after(()=>{storageManager.hashFile=hash;});
  await assert.rejects(submitUntilProvider(c),{code:'test_stop'});
  const lines=logs(c,c.attempt.id);
  assert.equal(lines[0],`Verifying photos 0 of ${PHOTOS}`);
  assert.equal(lines.at(-1),`Verifying photos ${PHOTOS} of ${PHOTOS}`);
  assert.ok(events(c,c.attempt.id).includes('processing_attempt.verifying_photos'));
  assert.ok(events(c,c.attempt.id).includes('processing_attempt.photos_verified'));
  assert.equal(most,3,'three reads at a time');
});

test('a photo changed after import still fails the run before the provider is contacted',async(t)=>{
  const c=fixture(t);let contacted=false;
  fs.writeFileSync(path.join(c.directory,'DJI_3.JPG'),'jpeg X');
  await assert.rejects(submitUntilProvider(c,{status:async()=>{contacted=true;throw STOP;}}),{code:'dataset_source_changed'});
  assert.equal(contacted,false);
  assert.ok(!logs(c,c.attempt.id).includes(`Verifying photos ${PHOTOS} of ${PHOTOS}`));
});
