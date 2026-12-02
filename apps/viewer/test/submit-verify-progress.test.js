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
const {processOne,processSubmit}=require('../server/processingWorker');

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
async function submitUntilProvider(c,adapter={status:async()=>{throw STOP;}},controller=new AbortController(),config={}){
  const job=c.processing.claimJob('worker-verify');
  return processSubmit(job,{processing:c.processing,storage:c.storage,config,signal:controller.signal,adapterFactory:()=>adapter});
}
const logs=(c,id)=>c.database.prepare('SELECT message FROM processing_logs WHERE attempt_id=? ORDER BY id').all(id).map(row=>row.message);
const events=(c,id)=>c.database.prepare('SELECT event_type FROM processing_events WHERE attempt_id=? ORDER BY created_at,rowid').all(id).map(row=>row.event_type);

test('the pre-upload check shows Verifying files N of M and reads three files at a time',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let inFlight=0,most=0;
  storageManager.hashFile=async(...args)=>{inFlight++;most=Math.max(most,inFlight);await new Promise(resolve=>setTimeout(resolve,15));try{return await hash(...args);}finally{inFlight--;}};
  t.after(()=>{storageManager.hashFile=hash;});
  await assert.rejects(submitUntilProvider(c),{code:'test_stop'});
  const lines=logs(c,c.attempt.id);
  assert.equal(lines[0],`Verifying files 0 of ${PHOTOS}`);
  assert.equal(lines.at(-1),`Verifying files ${PHOTOS} of ${PHOTOS}`);
  assert.ok(events(c,c.attempt.id).includes('processing_attempt.verifying_files'));
  assert.ok(events(c,c.attempt.id).includes('processing_attempt.files_verified'));
  assert.equal(most,3,'three reads at a time');
});

test('a photo changed after import still fails the run before the provider is contacted',async(t)=>{
  const c=fixture(t);let contacted=false;
  fs.writeFileSync(path.join(c.directory,'DJI_3.JPG'),'jpeg X');
  await assert.rejects(submitUntilProvider(c,{status:async()=>{contacted=true;throw STOP;}}),{code:'dataset_source_changed'});
  assert.equal(contacted,false);
  assert.ok(!logs(c,c.attempt.id).includes(`Verifying files ${PHOTOS} of ${PHOTOS}`));
});

test('a lease turnover mid-verify stops the old claim: no further progress, no completion, no provider; a new claim verifies',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let started=0,release;const gate=new Promise(resolve=>{release=resolve;});
  // Hold every read until the lease has moved, so reads are still pending when another worker takes the job over.
  storageManager.hashFile=async(...args)=>{started++;await gate;return hash(...args);};
  t.after(()=>{storageManager.hashFile=hash;});
  let contacted=0;const adapter={status:async()=>{contacted++;throw STOP;}},controller=new AbortController();
  const first=submitUntilProvider(c,adapter,controller);
  while(started<3)await new Promise(resolve=>setImmediate(resolve));
  const before=logs(c,c.attempt.id).length;
  c.database.prepare("UPDATE processing_jobs SET lease_owner='worker-other',lease_expires_at=? WHERE attempt_id=?").run(new Date(Date.now()+60_000).toISOString(),c.attempt.id);
  controller.abort(); // what the job heartbeat does when it finds the lease gone
  release();
  await assert.rejects(first,{code:'lease_lost'});
  assert.equal(started,3,'no read started after the turnover, only the three already pending settled');
  assert.equal(logs(c,c.attempt.id).length,before,'the old claim wrote no progress after the turnover');
  assert.ok(!events(c,c.attempt.id).includes('processing_attempt.files_verified'),'and no completion');
  assert.equal(contacted,0,'and never reached the provider');
  // The lease expires and a new worker claims the job: it verifies every file.
  storageManager.hashFile=hash;
  c.database.prepare("UPDATE processing_jobs SET lease_expires_at=? WHERE attempt_id=?").run(new Date(Date.now()-1000).toISOString(),c.attempt.id);
  await assert.rejects(submitUntilProvider(c,adapter),{code:'test_stop'});
  assert.equal(logs(c,c.attempt.id).at(-1),`Verifying files ${PHOTOS} of ${PHOTOS}`);
  assert.equal(contacted,1);
});

test('an already-aborted claim starts no read and writes nothing',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let started=0;
  storageManager.hashFile=async(...args)=>{started++;return hash(...args);};
  t.after(()=>{storageManager.hashFile=hash;});
  const controller=new AbortController();controller.abort();
  let contacted=0;
  await assert.rejects(submitUntilProvider(c,{status:async()=>{contacted++;throw STOP;}},controller),{code:'lease_lost'});
  assert.equal(started,0,'zero reads');
  assert.deepEqual(logs(c,c.attempt.id),[],'no progress line');
  assert.ok(!events(c,c.attempt.id).includes('processing_attempt.verifying_files'));
  assert.equal(contacted,0);
});

const tick=()=>new Promise(resolve=>setTimeout(resolve,5));
const progressEvents=(c,id)=>c.database.prepare("SELECT details_json FROM processing_events WHERE attempt_id=? AND event_type='processing_attempt.verifying_progress' ORDER BY created_at,rowid").all(id).map(row=>JSON.parse(row.details_json));

test('a long file still shows steady counts: the count line and a structured count event repeat while it is read',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let release;const slow=new Promise(resolve=>{release=resolve;});
  storageManager.hashFile=async(file,...rest)=>{if(path.basename(file)==='DJI_0.JPG')await slow;return hash(file,...rest);};
  t.after(()=>{storageManager.hashFile=hash;release();});
  const run=submitUntilProvider(c,undefined,undefined,{processingVerifyProgressMs:20});
  for(const deadline=Date.now()+5000;Date.now()<deadline;){const counts=progressEvents(c,c.attempt.id);if(counts.length>=4&&counts.at(-1).verified===PHOTOS-1)break;await tick();}
  const stalled=progressEvents(c,c.attempt.id).filter(details=>details.verified===PHOTOS-1);
  assert.ok(stalled.length>=2,`count events kept coming while one file was still being read (got ${stalled.length})`);
  assert.ok(stalled.every(details=>details.fileCount===PHOTOS));
  assert.ok(logs(c,c.attempt.id).filter(line=>line===`Verifying files ${PHOTOS-1} of ${PHOTOS}`).length>=2,'and the visible line repeats with the current count');
  release();
  await assert.rejects(run,{code:'test_stop'});
  assert.deepEqual(progressEvents(c,c.attempt.id).at(-1),{verified:PHOTOS,fileCount:PHOTOS},'final count event');
  assert.equal(logs(c,c.attempt.id).at(-1),`Verifying files ${PHOTOS} of ${PHOTOS}`);
});

test('a lost lease stops verification by itself, with no manual abort: pending reads are cancelled, nothing more is written',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let started=0,cancelled=0,release;const gate=new Promise(resolve=>{release=resolve;});
  // Reads never finish on their own; only the signal handed to the read can end them.
  storageManager.hashFile=(file,{signal}={})=>new Promise((resolve,reject)=>{started++;gate.then(()=>hash(file,{signal})).then(resolve,reject);
    signal?.addEventListener('abort',()=>{cancelled++;reject(Object.assign(new Error('file operation cancelled'),{code:'lease_lost'}));},{once:true});});
  t.after(()=>{storageManager.hashFile=hash;release();});
  let contacted=0;
  const run=submitUntilProvider(c,{status:async()=>{contacted++;throw STOP;}},new AbortController(),{processingVerifyProgressMs:20});
  while(started<3)await tick();
  c.database.prepare("UPDATE processing_jobs SET lease_owner='worker-other',lease_expires_at=? WHERE attempt_id=?").run(new Date(Date.now()+60_000).toISOString(),c.attempt.id);
  const before=logs(c,c.attempt.id).length;
  const outcome=await Promise.race([run.then(()=>'finished',error=>error.code),new Promise(resolve=>setTimeout(()=>resolve('still running after 3s'),3000))]);
  assert.equal(outcome,'lease_lost');
  assert.equal(cancelled,3,'the three pending reads were cancelled');
  assert.equal(started,3,'no read started after the loss');
  assert.equal(logs(c,c.attempt.id).length,before,'no progress written after the loss');
  assert.ok(!events(c,c.attempt.id).includes('processing_attempt.files_verified'));
  assert.equal(contacted,0);
});

test('a worker whose lease is gone does not write its failure into the log',async(t)=>{
  const c=fixture(t);
  const adapter={status:async()=>{
    c.database.prepare("UPDATE processing_jobs SET lease_owner='worker-other',lease_expires_at=? WHERE attempt_id=?").run(new Date(Date.now()+60_000).toISOString(),c.attempt.id);
    throw new Error('stale worker failure');}};
  assert.equal(await processOne({processing:c.processing,storage:c.storage,config:{},adapterFactory:()=>adapter},'worker-stale'),true);
  assert.ok(!logs(c,c.attempt.id).some(line=>line.includes('stale worker failure')),'no line from the stale worker');
  const job=c.database.prepare('SELECT status,lease_owner FROM processing_jobs WHERE attempt_id=?').get(c.attempt.id);
  assert.deepEqual({...job},{status:'leased',lease_owner:'worker-other'},'the new claim is untouched');
});
