'use strict';
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const util=require('node:util');
const {openDatabase}=require('../server/database');
const {ProcessingRepository}=require('../server/processingRepository');
const storageManager=require('../server/storageManager');
const {StorageManager}=storageManager;
const {processOne,processSubmit}=require('../server/processingWorker');

const PHOTOS=7;
function fixture(t,{extra=[]}={}){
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
  for(const [name,text] of extra){const body=Buffer.from(text);fs.writeFileSync(path.join(directory,name),body);files.push({id:name,relativePath:name,byteSize:body.length,sha256:crypto.createHash('sha256').update(body).digest('hex'),contentType:'application/octet-stream'});}
  processing.finalizeDataset(draft.id,files,crypto.createHash('sha256').update('manifest').digest('hex'));
  const task=processing.createTask({projectId:project.id,datasetId:draft.id,displayName:'Model'});
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'ODM',endpoint:'http://127.0.0.1:3000',enabled:true});
  const attempt=processing.createAttempt({taskId:task.id,providerId:provider.id,options:{}});
  return {database,processing,storage,directory,attempt};
}
// The provider is asked for the task only after every file is verified; stopping there isolates the verification pass.
const STOP=Object.assign(new Error('stop after verification'),{code:'test_stop'});
async function submitUntilProvider(c,adapter={status:async()=>{throw STOP;}},controller=new AbortController(),config={}){
  const job=c.processing.claimJob(`worker-verify:${crypto.randomUUID()}`); // a unique owner per claim, as processOne gives
  return processSubmit(job,{processing:c.processing,storage:c.storage,config,signal:controller.signal,adapterFactory:()=>adapter});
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
  assert.ok(events(c,c.attempt.id).includes('processing_attempt.verifying_files'));
  assert.ok(events(c,c.attempt.id).includes('processing_attempt.files_verified'));
  assert.equal(most,3,'three reads at a time');
});

test('a photo changed after import still fails the run before the provider is contacted',async(t)=>{
  const c=fixture(t);let contacted=false;
  fs.writeFileSync(path.join(c.directory,'DJI_3.JPG'),'jpeg X');
  await assert.rejects(submitUntilProvider(c,{status:async()=>{contacted=true;throw STOP;}}),{code:'dataset_source_changed'});
  assert.equal(contacted,false);
  assert.ok(!logs(c,c.attempt.id).includes(`Verifying photos ${PHOTOS} of ${PHOTOS}`));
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
  assert.equal(logs(c,c.attempt.id).at(-1),`Verifying photos ${PHOTOS} of ${PHOTOS}`);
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
const progressEvents=(c,id)=>c.database.prepare("SELECT details_json FROM processing_events WHERE attempt_id=? AND event_type='processing_attempt.verifying_progress' ORDER BY created_at,rowid").all(id).map(row=>{const {claimKey,...counts}=JSON.parse(row.details_json);return counts;}); // claimKey: the private claim binding

test('a long file still shows steady counts: the count line and a structured count event repeat while it is read',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let release;const slow=new Promise(resolve=>{release=resolve;});
  storageManager.hashFile=async(file,...rest)=>{if(path.basename(file)==='DJI_0.JPG')await slow;return hash(file,...rest);};
  t.after(()=>{storageManager.hashFile=hash;release();});
  const run=submitUntilProvider(c,undefined,undefined,{processingVerifyProgressMs:20});
  for(const deadline=Date.now()+5000;Date.now()<deadline;){const counts=progressEvents(c,c.attempt.id);if(counts.length>=4&&counts.at(-1).verified===PHOTOS-1)break;await tick();}
  const stalled=progressEvents(c,c.attempt.id).filter(details=>details.verified===PHOTOS-1);
  assert.ok(stalled.length>=2,`count events kept coming while one file was still being read (got ${stalled.length})`);
  assert.ok(stalled.every(details=>details.photoCount===PHOTOS));
  assert.ok(logs(c,c.attempt.id).filter(line=>line===`Verifying photos ${PHOTOS-1} of ${PHOTOS}`).length>=2,'and the visible line repeats with the current count');
  release();
  await assert.rejects(run,{code:'test_stop'});
  assert.deepEqual(progressEvents(c,c.attempt.id).at(-1),{verified:PHOTOS,photoCount:PHOTOS},'final count event');
  assert.equal(logs(c,c.attempt.id).at(-1),`Verifying photos ${PHOTOS} of ${PHOTOS}`);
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

// Hermes probes (reviews/gcp883-85300cc4-main/focused-probe.append.js), as GREEN expectations.
const vm=require('node:vm');
const readJob=c=>({...c.database.prepare("SELECT status,lease_owner,lease_expires_at,error_code,available_at FROM processing_jobs WHERE attempt_id=? AND job_type='submit'").get(c.attempt.id)});
const until=async(predicate)=>{for(const deadline=Date.now()+3000;Date.now()<deadline;){if(predicate())return;await tick();}assert.fail('did not reach the intended state');};
const noProvider=()=>{const calls=[];return{calls,adapter:new Proxy({},{get:(_,key)=>async()=>{calls.push(key);throw STOP;}})};};

test('an expired lease with no new owner: reads cancelled, no provider, and no failure line, requeue or terminal change',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let started=0,cancelled=0;const p=noProvider();
  storageManager.hashFile=(_,{signal})=>new Promise((resolve,reject)=>{started++;signal.addEventListener('abort',()=>{cancelled++;reject(Object.assign(new Error('read cancelled'),{code:'lease_lost'}));},{once:true});});
  t.after(()=>{storageManager.hashFile=hash;});
  const run=processOne({processing:c.processing,storage:c.storage,config:{processingVerifyProgressMs:20},adapterFactory:()=>p.adapter},'expiry');
  await until(()=>started===3);
  const before=logs(c,c.attempt.id).length;
  c.database.prepare('UPDATE processing_jobs SET lease_expires_at=? WHERE attempt_id=?').run(new Date(Date.now()-1000).toISOString(),c.attempt.id);
  const expired=readJob(c);
  assert.equal(await run,true);
  assert.equal(cancelled,3);assert.deepEqual(p.calls,[]);
  assert.deepEqual(logs(c,c.attempt.id).slice(before),[],'no line from the expired claim');
  assert.deepEqual(readJob(c),expired,'job left exactly as it was, for the next claim');
  assert.equal(c.processing.getAttempt(c.attempt.id).status,'admitted');
  assert.ok(c.processing.claimJob('worker-next'),'a new worker can claim it');
});

test('a read error with a live lease queues a retry, and the task view says so instead of a running count',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let failRead;const p=noProvider();
  storageManager.hashFile=(file,...args)=>path.basename(file)==='DJI_0.JPG'?new Promise((_,reject)=>{failRead=reject;}):hash(file,...args);
  t.after(()=>{storageManager.hashFile=hash;});
  const run=processOne({processing:c.processing,storage:c.storage,config:{processingVerifyProgressMs:20},adapterFactory:()=>p.adapter},'retry');
  await until(()=>progressEvents(c,c.attempt.id).some(x=>x.verified===PHOTOS-1));
  const source=fs.readFileSync(path.join(__dirname,'../workspace-projects.js'),'utf8');
  const ctx=vm.createContext({state:{taskDetails:{}},LIVE_ATTEMPT_STATUSES:new Set(['admitted']),can:()=>true,esc:String});
  for(const name of ['taskOutputStage','logPanel'])vm.runInContext(source.split(/\r?\n/).find(line=>line.startsWith(`function ${name}(`)),ctx);
  const task=c.processing.getTask(c.attempt.taskId),stage=()=>{const attempt=c.processing.getAttempt(c.attempt.id);ctx.state.taskDetails[task.id]={attempt,verification:c.processing.submitVerificationState(attempt.id)};return ctx.logPanel(task,attempt,c.processing.listLogs(c.attempt.id,100)).match(/class="task-output-status" role="status"><strong>([^<]+)/)?.[1];};
  assert.equal(stage(),`Verifying photos ${PHOTOS-1} of ${PHOTOS}`,'while reading');
  failRead(Object.assign(new Error('controlled read error'),{code:'EIO'}));
  assert.equal(await run,true);
  const job=readJob(c);
  assert.equal(job.status,'pending');assert.equal(job.error_code,'EIO');assert.ok(Date.parse(job.available_at)>Date.now());
  assert.equal(c.processing.getAttempt(c.attempt.id).status,'admitted');
  assert.equal(stage(),'Waiting to retry','no longer shown as verifying');
  assert.ok(logs(c,c.attempt.id).includes(`Verifying photos ${PHOTOS-1} of ${PHOTOS}`),'the count stays in the log as history');
  assert.deepEqual(p.calls,[]);
});

// One live-claim boundary for submit (reviews/gcp883-8b75acb8-main lease-ui probes).
const expire=c=>c.database.prepare("UPDATE processing_jobs SET lease_expires_at=? WHERE attempt_id=? AND job_type='submit'").run(new Date(Date.now()-1000).toISOString(),c.attempt.id);
const jobRow=c=>({...c.database.prepare("SELECT * FROM processing_jobs WHERE attempt_id=? AND job_type='submit'").get(c.attempt.id)});

test('a live claim renews; an expired claim is never revived by its own heartbeat',t=>{
  const c=fixture(t),job=c.processing.claimJob('renew',5),before=jobRow(c);
  assert.equal(c.processing.heartbeatJob(job.id,job.lease_owner,60),true);
  assert.ok(jobRow(c).lease_expires_at>before.lease_expires_at);
  expire(c);const expired=jobRow(c);
  assert.equal(c.processing.heartbeatJob(job.id,job.lease_owner,60),false,'expired same-owner renewal refused');
  assert.deepEqual(jobRow(c),expired);
});

test('lease times are read after the writer lock: a lease that expires while waiting is refused, and renewal counts from that instant',t=>{
  const c=fixture(t);t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let wait=0;const exec=c.database.exec.bind(c.database);
  c.database.exec=sql=>{if(sql==='BEGIN IMMEDIATE')t.mock.timers.tick(wait);return exec(sql);}; // the clock moves while the lock is awaited
  const job=c.processing.claimJob('lock-wait',5);
  // Each check starts from its own live lease (5 s left when called), so only a post-lock read refuses it. Every
  // check runs and is reported by name.
  const failed=[],arm=()=>{c.database.prepare("UPDATE processing_jobs SET lease_expires_at=? WHERE id=?").run(new Date(Date.now()+5000).toISOString(),job.id);return jobRow(c);};
  const lease=()=>c.database.prepare('SELECT heartbeat_at,lease_expires_at FROM processing_jobs WHERE id=?').get(job.id);
  const releaseBack=()=>c.database.prepare("UPDATE processing_jobs SET status='leased',lease_owner=? WHERE id=?").run(job.lease_owner,job.id);
  const renewsFromLock=(name,call)=>{arm();wait=2000;const locked=Date.now()+wait,result=call(),row=lease();
    if(result!==true||row.heartbeat_at!==new Date(locked).toISOString()||row.lease_expires_at!==new Date(locked+60000).toISOString())failed.push(`${name} renewal not counted from the post-lock instant (${JSON.stringify(row)})`);};
  const expiresWhileWaiting=(name,call,refused)=>{const before=arm();wait=6000;let result;try{result=call();}catch(error){result=error.code||error.message;}
    if(result!==refused||!util.isDeepStrictEqual(jobRow(c),before)){failed.push(`${name} acted on a lease that expired during the lock wait (returned ${result})`);releaseBack();}};
  const retryAt=()=>new Date(Date.now()+60000).toISOString();
  renewsFromLock('heartbeatJob',()=>c.processing.heartbeatJob(job.id,job.lease_owner,60));
  expiresWhileWaiting('heartbeatJob',()=>c.processing.heartbeatJob(job.id,job.lease_owner,60),false);
  expiresWhileWaiting('setSubmissionStateForJob',()=>c.processing.setSubmissionStateForJob(job.id,job.lease_owner,'initializing',0),false);
  expiresWhileWaiting('setAttemptResultForJob',()=>c.processing.setAttemptResultForJob(job.id,job.lease_owner,'model','version'),null);
  expiresWhileWaiting('failJob',()=>c.processing.failJob(job.id,job.lease_owner,'storage_io','x',retryAt()),false);
  c.database.prepare("UPDATE processing_jobs SET job_type='reconcile' WHERE id=?").run(job.id);
  renewsFromLock('heartbeatReconcileJob',()=>c.processing.heartbeatReconcileJob(job.id,job.lease_owner,60));
  expiresWhileWaiting('heartbeatReconcileJob',()=>c.processing.heartbeatReconcileJob(job.id,job.lease_owner,60),false);
  c.database.prepare("UPDATE processing_jobs SET job_type='submit' WHERE id=?").run(job.id);
  assert.deepEqual(failed,[]);
  // Positive controls: the same writers with a short wait still act on the live lease.
  arm();wait=2000;assert.equal(c.processing.setSubmissionStateForJob(job.id,job.lease_owner,'initializing',0),true,'live phase write');
  arm();wait=2000;assert.equal(c.processing.failJob(job.id,job.lease_owner,'storage_io','x',retryAt()),true,'live retry');
  assert.equal(jobRow(c).status,'pending');
});

test('a reclaimed or cancelled old claim cannot renew, transition, record or hand off',t=>{
  const c=fixture(t),old=c.processing.claimJob('old');expire(c);
  const next=c.processing.claimJob('next');assert.equal(next.id,old.id);
  const r=c.processing,handoff={transition:{status:'queued_upstream',fields:{}}};
  assert.equal(r.heartbeatJob(old.id,old.lease_owner),false);
  assert.equal(r.transitionAttemptForJob(old.id,old.lease_owner,'initializing'),null);
  assert.equal(r.setSubmissionStateForJob(old.id,old.lease_owner,'initializing',0),false);
  assert.equal(r.recordSubmitVerification(old.id,old.lease_owner,{message:'x'}),false);
  assert.equal(r.completeAndEnqueueJob(old.id,old.lease_owner,c.attempt.id,'reconcile',undefined,handoff),false);
  assert.equal(jobRow(c).lease_owner,'next');
  r.cancelAttempt(c.attempt.id,'ops');
  assert.equal(r.transitionAttemptForJob(next.id,'next','initializing'),null,'cancelled attempt');
  assert.equal(r.getAttempt(c.attempt.id).status,'cancelled');
});

test('the upload shows Uploading photos N of M, from 0 to all, after verification',async(t)=>{
  const c=fixture(t),sent=[];
  const adapter={status:async()=>{throw Object.assign(new Error('not found'),{code:'provider_task_not_found'});},initialize:async({uuid})=>({uuid}),upload:async(_id,batch)=>{sent.push(batch.length);},commit:async()=>{}};
  await submitUntilProvider(c,adapter);
  const lines=logs(c,c.attempt.id),first=lines.indexOf(`Uploading photos 0 of ${PHOTOS}`);
  assert.ok(first>lines.indexOf(`Verifying photos ${PHOTOS} of ${PHOTOS}`),'upload progress follows verification');
  assert.equal(lines.at(-1),`Uploading photos ${PHOTOS} of ${PHOTOS}`);
  assert.deepEqual(sent,[PHOTOS]);
});

test('the final transition and the handoff commit together: an expiry at the handoff leaves neither',async(t)=>{
  const c=fixture(t),complete=c.processing.completeAndEnqueueJob.bind(c.processing);
  c.processing.completeAndEnqueueJob=(...args)=>{expire(c);return complete(...args);};
  const adapter={status:async()=>{throw Object.assign(new Error('not found'),{code:'provider_task_not_found'});},initialize:async({uuid})=>({uuid}),upload:async()=>{},commit:async()=>{}};
  await assert.rejects(submitUntilProvider(c,adapter),{code:'lease_lost'});
  assert.equal(c.processing.getAttempt(c.attempt.id).status,'committed','no final transition');
  assert.equal(jobRow(c).status,'leased','submit job not completed');
  assert.equal(c.database.prepare("SELECT COUNT(*) AS n FROM processing_jobs WHERE attempt_id=? AND job_type='reconcile'").get(c.attempt.id).n,0,'no reconcile enqueued');
});

test('photos are counted, but every original is hashed, three at a time, before the provider; a changed non-photo is refused',async(t)=>{
  const extra=[['gcp_list.txt','EPSG:4326\n'],['notes.json','{}']],c=fixture(t,{extra}),hash=storageManager.hashFile,hashed=[];let contacted=false,inFlight=0,most=0;
  storageManager.hashFile=async(file,...rest)=>{inFlight++;most=Math.max(most,inFlight);try{await tick();const digest=await hash(file,...rest);hashed.push(path.basename(file));return digest;}finally{inFlight--;}};
  t.after(()=>{storageManager.hashFile=hash;});
  await assert.rejects(submitUntilProvider(c,{status:async()=>{contacted=hashed.length;throw STOP;}}),{code:'test_stop'});
  assert.equal(contacted,PHOTOS+2,'all originals hashed before the first provider method');
  assert.equal(most,3);
  const lines=logs(c,c.attempt.id);
  assert.equal(lines[0],`Verifying photos 0 of ${PHOTOS}`);assert.equal(lines.at(-1),`Verifying photos ${PHOTOS} of ${PHOTOS}`);
  const changed=fixture(t,{extra});let reached=false;
  fs.writeFileSync(path.join(changed.directory,'notes.json'),'{"x":1}');
  await assert.rejects(submitUntilProvider(changed,{status:async()=>{reached=true;throw STOP;}}),{code:'dataset_source_changed'});
  assert.equal(reached,false);
});

// Verification snapshot contract (reviews/gcp883-verification-contract-main/CONTRACT.md).
const snapshot=c=>c.processing.submitVerificationState(c.attempt.id);
test('the snapshot follows the exact current claim: a new claim is not active before its own start, even after a completed earlier claim',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let release;const gate=new Promise(resolve=>{release=resolve;});
  storageManager.hashFile=async(file,...rest)=>{if(path.basename(file)==='DJI_0.JPG')await gate;return hash(file,...rest);};
  t.after(()=>{storageManager.hashFile=hash;release();});
  assert.equal(snapshot(c),null,'nothing before any claim');
  const run=submitUntilProvider(c,undefined,undefined,{processingVerifyProgressMs:20});
  await until(()=>snapshot(c)?.verified===PHOTOS-1);
  assert.deepEqual(snapshot(c),{state:'verifying',verified:PHOTOS-1,photoCount:PHOTOS});
  release();await assert.rejects(run,{code:'test_stop'});
  assert.deepEqual(snapshot(c),{state:'verified',photoCount:PHOTOS},'first claim completed, still holding its lease');
  expire(c);assert.deepEqual(snapshot(c),{state:'stalled'});
  assert.ok(c.processing.claimJob('successor'));
  assert.equal(snapshot(c),null,'the earlier claim\'s start and completion do not certify the successor');
});

test('the snapshot fails closed on a pruned start or malformed counts, and never shows a count above its total',async(t)=>{
  const c=fixture(t);
  await assert.rejects(submitUntilProvider(c),{code:'test_stop'});
  c.database.exec('DROP TRIGGER processing_events_no_update; DROP TRIGGER processing_events_no_delete'); // simulate retention pruning/corruption
  c.database.prepare("DELETE FROM processing_events WHERE attempt_id=? AND event_type='processing_attempt.files_verified'").run(c.attempt.id);
  assert.deepEqual(snapshot(c),{state:'verifying',verified:PHOTOS,photoCount:PHOTOS});
  const last=c.database.prepare("SELECT id FROM processing_events WHERE attempt_id=? AND event_type='processing_attempt.verifying_progress' ORDER BY rowid DESC LIMIT 1").get(c.attempt.id).id;
  for(const bad of ['{"verified":9,"photoCount":7}','{"verified":-1,"photoCount":7}','{"verified":1.5,"photoCount":7}','not json','{}']){
    c.database.prepare('UPDATE processing_events SET details_json=? WHERE id=?').run(bad,last);
    assert.equal(snapshot(c),null,bad);
  }
  c.database.prepare("DELETE FROM processing_events WHERE attempt_id=? AND event_type='processing_attempt.verifying_files'").run(c.attempt.id);
  assert.equal(snapshot(c),null,'pruned start');
});

test('a retry is shown from the job even when the log is full and holds no error line',async(t)=>{
  const c=fixture(t),hash=storageManager.hashFile;let failRead;
  storageManager.hashFile=(file,...args)=>path.basename(file)==='DJI_0.JPG'?new Promise((_,reject)=>{failRead=reject;}):hash(file,...args);
  t.after(()=>{storageManager.hashFile=hash;});
  const run=processOne({processing:c.processing,storage:c.storage,config:{processingVerifyProgressMs:20},adapterFactory:()=>noProvider().adapter},'capped');
  await until(()=>snapshot(c)?.verified===PHOTOS-1);
  c.processing.logMaxBytes=c.database.prepare('SELECT SUM(byte_size) AS n FROM processing_logs WHERE attempt_id=?').get(c.attempt.id).n;
  failRead(Object.assign(new Error('controlled read error'),{code:'EIO'}));assert.equal(await run,true);
  assert.ok(!logs(c,c.attempt.id).includes('controlled read error'),'no error line (log full)');
  const job=jobRow(c);assert.deepEqual(snapshot(c),{state:'retry_wait',retryAt:new Date(job.available_at).toISOString()});
});

test('verified waits for every original: a non-photo still being read keeps it at verifying',async(t)=>{
  const c=fixture(t,{extra:[['notes.json','{}']]}),hash=storageManager.hashFile;let release;const gate=new Promise(resolve=>{release=resolve;});
  storageManager.hashFile=async(file,...rest)=>{if(path.basename(file)==='notes.json')await gate;return hash(file,...rest);};
  t.after(()=>{storageManager.hashFile=hash;release();});
  const run=submitUntilProvider(c,undefined,undefined,{processingVerifyProgressMs:20});
  await until(()=>snapshot(c)?.verified===PHOTOS);
  await tick();await tick();
  assert.deepEqual(snapshot(c),{state:'verifying',verified:PHOTOS,photoCount:PHOTOS},'all photos done, one non-photo pending');
  release();await assert.rejects(run,{code:'test_stop'});
  assert.deepEqual(snapshot(c),{state:'verified',photoCount:PHOTOS});
});

test('GET /api/v1/attempts/:id adds only verification, exposes no claim data, and needs read permission',async(t)=>{
  const c=fixture(t),express=require('express'),auth=require('../server/auth'),{ViewerRepository}=require('../server/repository'),{createProcessingApi}=require('../server/processingApi');
  const session=(permissions)=>{const token=crypto.randomUUID();c.processing.createAdminSession({tokenHash:auth.hashToken(token),subject:'ops:reader',permissions,expiresAt:new Date(Date.now()+60_000).toISOString()});return`Bearer ${token}`;};
  const app=express();app.use(createProcessingApi({repository:new ViewerRepository(c.database),processing:c.processing,storage:{}}));
  const server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const job=c.processing.claimJob('api-owner');
  c.processing.recordSubmitVerification(job.id,job.lease_owner,{eventType:'processing_attempt.verifying_files',details:{fileCount:PHOTOS,photoCount:PHOTOS}});
  c.processing.recordSubmitVerification(job.id,job.lease_owner,{message:`Verifying photos 2 of ${PHOTOS}`,eventType:'processing_attempt.verifying_progress',details:{verified:2,photoCount:PHOTOS}});
  const url=`http://127.0.0.1:${server.address().port}/api/v1/attempts/${c.attempt.id}`;
  const denied=await fetch(url);assert.equal(denied.status,401);assert.ok(!('verification' in await denied.json()));
  const forbidden=await fetch(url,{headers:{authorization:session(['viewer.processing.write'])}});assert.equal(forbidden.status,403);assert.ok(!('verification' in await forbidden.json()));
  const response=await fetch(url,{headers:{authorization:session(['viewer.processing.read'])}}),text=await response.text(),body=JSON.parse(text);
  assert.equal(response.status,200);
  assert.deepEqual(Object.keys(body),['attempt','logs','verification']);
  assert.deepEqual(body.verification,{state:'verifying',verified:2,photoCount:PHOTOS});
  for(const secret of [job.lease_owner,job.id])assert.ok(!text.includes(secret),'no claim owner or job id in the response');
  const key=JSON.parse(c.database.prepare("SELECT details_json FROM processing_events WHERE attempt_id=? AND event_type='processing_attempt.verifying_files'").get(c.attempt.id).details_json).claimKey;
  assert.match(key,/^[0-9a-f]{64}$/);
  const diagnostics=await fetch(`${url}/diagnostics`,{headers:{authorization:session(['viewer.processing.read'])}}),diagnosticText=await diagnostics.text(),report=JSON.parse(diagnosticText).diagnostics;
  assert.equal(diagnostics.status,200);
  assert.ok(!diagnosticText.includes(key)&&!diagnosticText.includes('claimKey'),'the private claim binding is never serialized');
  const verificationEvents=report.events.filter(event=>event.type.startsWith('processing_attempt.verif'));
  assert.equal(verificationEvents.length,2);
  for(const event of verificationEvents){for(const name of ['claimKey','photoCount','fileCount'])assert.ok(!(name in event.details),`${name} is not public (the base allowlist is unchanged)`);assert.doesNotMatch(event.id,new RegExp(key.slice(0,8)));}
});

test('a claim that reuses an earlier owner string is not certified by that earlier claim\'s events',t=>{
  const c=fixture(t),first=c.processing.claimJob('same-owner'),start={eventType:'processing_attempt.verifying_files',details:{fileCount:PHOTOS,photoCount:PHOTOS}};
  assert.equal(c.processing.recordSubmitVerification(first.id,first.lease_owner,start),true);
  c.processing.recordSubmitVerification(first.id,first.lease_owner,{eventType:'processing_attempt.verifying_progress',details:{verified:3,photoCount:PHOTOS}});
  assert.deepEqual(snapshot(c),{state:'verifying',verified:3,photoCount:PHOTOS});
  expire(c);const again=c.processing.claimJob('same-owner');assert.equal(again.lease_owner,'same-owner');
  assert.equal(snapshot(c),null,'not active before its own start');
  assert.equal(c.processing.recordSubmitVerification(again.id,again.lease_owner,start),true,'its own start');
  assert.equal(snapshot(c),null,'and no count until its own progress');
  c.processing.recordSubmitVerification(again.id,again.lease_owner,{eventType:'processing_attempt.verifying_progress',details:{verified:0,photoCount:PHOTOS}});
  assert.deepEqual(snapshot(c),{state:'verifying',verified:0,photoCount:PHOTOS});
});

test('the snapshot rejects malformed or conflicting evidence of the current claim instead of falling through',t=>{
  const c=fixture(t),job=c.processing.claimJob('evidence'),record=(eventType,details)=>c.processing.recordSubmitVerification(job.id,job.lease_owner,{eventType,details});
  record('processing_attempt.verifying_files',{fileCount:PHOTOS,photoCount:PHOTOS});record('processing_attempt.verifying_progress',{verified:4,photoCount:PHOTOS});
  assert.deepEqual(snapshot(c),{state:'verifying',verified:4,photoCount:PHOTOS},'well-formed control');
  c.database.exec('DROP TRIGGER processing_events_no_update; DROP TRIGGER processing_events_no_delete');
  const row=type=>c.database.prepare('SELECT id,details_json FROM processing_events WHERE attempt_id=? AND event_type=? ORDER BY rowid DESC LIMIT 1').get(c.attempt.id,type);
  const set=(id,value)=>c.database.prepare('UPDATE processing_events SET details_json=? WHERE id=?').run(value,id);
  const key=JSON.parse(row('processing_attempt.verifying_files').details_json).claimKey;
  // A completion whose body is null, a falsy primitive, unreadable, or for another claim is not "no completion".
  record('processing_attempt.files_verified',{fileCount:PHOTOS,photoCount:PHOTOS});const done=row('processing_attempt.files_verified');
  assert.deepEqual(snapshot(c),{state:'verified',photoCount:PHOTOS});
  for(const bad of ['null','0','false','""','[]','not json',JSON.stringify({photoCount:PHOTOS}),JSON.stringify({claimKey:'0'.repeat(64),photoCount:PHOTOS}),JSON.stringify({claimKey:key,photoCount:PHOTOS+1})]){
    set(done.id,bad);assert.equal(snapshot(c),null,`completion ${bad}`);}
  c.database.prepare('DELETE FROM processing_events WHERE id=?').run(done.id);
  assert.deepEqual(snapshot(c),{state:'verifying',verified:4,photoCount:PHOTOS},'with no completion, live progress stays visible');
  // Progress or a start that disagree with the claim's start are conflicts.
  const progress=row('processing_attempt.verifying_progress');
  set(progress.id,JSON.stringify({claimKey:key,verified:4,photoCount:PHOTOS-1}));assert.equal(snapshot(c),null,'progress total differs from the start');
  set(progress.id,JSON.stringify({claimKey:key,verified:4,photoCount:PHOTOS}));
  const start=row('processing_attempt.verifying_files');set(start.id,JSON.stringify({claimKey:key,fileCount:PHOTOS,photoCount:'7'}));assert.equal(snapshot(c),null,'malformed start count');
  set(start.id,start.details_json);assert.deepEqual(snapshot(c),{state:'verifying',verified:4,photoCount:PHOTOS});
});

test('the snapshot read is bounded: it walks the attempt index newest-first and a start beyond the bound reads as unknown',t=>{
  const c=fixture(t),job=c.processing.claimJob('bounded'),record=(eventType,details)=>c.processing.recordSubmitVerification(job.id,job.lease_owner,{eventType,details});
  const plan=c.database.prepare('EXPLAIN QUERY PLAN SELECT rowid AS seq,event_type,details_json FROM processing_events WHERE attempt_id=? ORDER BY created_at DESC,id DESC LIMIT ?').all('a',2048).map(row=>row.detail).join(' | ');
  assert.match(plan,/processing_events_attempt_idx/);assert.doesNotMatch(plan,/TEMP B-TREE/,'no sort over the attempt\'s whole history');
  record('processing_attempt.verifying_files',{fileCount:PHOTOS,photoCount:PHOTOS});
  record('processing_attempt.verifying_progress',{verified:1,photoCount:PHOTOS});
  assert.deepEqual(snapshot(c),{state:'verifying',verified:1,photoCount:PHOTOS},'inside the bound');
  const later=Date.now()+1000;
  for(let index=0;index<2048;index++)c.processing.recordProcessingEvent({attemptId:c.attempt.id,eventType:'processing_attempt.note',createdAt:new Date(later+index).toISOString()});
  assert.equal(snapshot(c),null,'start pushed past the newest 2048 events');
});

test('a verification event keeps its numeric count out of diagnostics; verified keeps its boolean meaning elsewhere',t=>{
  const c=fixture(t),job=c.processing.claimJob('diagnostic');
  c.processing.recordSubmitVerification(job.id,job.lease_owner,{eventType:'processing_attempt.verifying_files',details:{fileCount:PHOTOS,photoCount:PHOTOS}});
  c.processing.recordSubmitVerification(job.id,job.lease_owner,{message:`Verifying photos 3 of ${PHOTOS}`,eventType:'processing_attempt.verifying_progress',details:{verified:3,photoCount:PHOTOS}});
  c.processing.recordProcessingEvent({attemptId:c.attempt.id,eventType:'processing_attempt.output_checked',details:{verified:true}});
  const shown=type=>c.processing.processingEvent(c.database.prepare('SELECT * FROM processing_events WHERE attempt_id=? AND event_type=?').get(c.attempt.id,type)).details;
  assert.ok(!('verified' in shown('processing_attempt.verifying_progress')),'no numeric count on the diagnostic channel');
  assert.deepEqual(shown('processing_attempt.output_checked'),{verified:true},'the older boolean use is unchanged');
  assert.deepEqual(snapshot(c),{state:'verifying',verified:3,photoCount:PHOTOS},'the attempt GET still has the count');
  assert.ok(logs(c,c.attempt.id).includes(`Verifying photos 3 of ${PHOTOS}`),'and the log line');
});

test('every retained progress row is checked before a completion counts; sparse but consistent evidence still completes',t=>{
  const run=(steps,{start={fileCount:PHOTOS,photoCount:PHOTOS},edit=null}={})=>{
    const c=fixture(t),job=c.processing.claimJob(`proof:${crypto.randomUUID()}`),record=(eventType,details)=>c.processing.recordSubmitVerification(job.id,job.lease_owner,{eventType,details});
    record('processing_attempt.verifying_files',start);
    for(const step of steps)step==='done'?record('processing_attempt.files_verified',{fileCount:PHOTOS,photoCount:PHOTOS}):record('processing_attempt.verifying_progress',{verified:step,photoCount:PHOTOS});
    if(edit){c.database.exec('DROP TRIGGER processing_events_no_update');const row=c.database.prepare('SELECT id,details_json FROM processing_events WHERE attempt_id=? AND event_type=? ORDER BY rowid LIMIT 1').get(c.attempt.id,edit.type);
      c.database.prepare('UPDATE processing_events SET details_json=? WHERE id=?').run(JSON.stringify({...JSON.parse(row.details_json),...edit.details}),row.id);}
    return snapshot(c);
  };
  const verified={state:'verified',photoCount:PHOTOS};
  assert.deepEqual(run([4,'done']),verified,'a sparse 4 of 7 then a valid completion is not a contradiction');
  assert.deepEqual(run([4,4,PHOTOS,PHOTOS,'done']),verified,'equal repeated samples are normal');
  assert.deepEqual(run([4,PHOTOS]),{state:'verifying',verified:PHOTOS,photoCount:PHOTOS},'a live M of M stays verifying until completion');
  assert.equal(run([5,3,'done']),null,'a falling count');
  assert.equal(run([4,'done','done']),null,'a second completion');
  assert.equal(run([4,'done',PHOTOS]),null,'progress after the completion');
  for(const bad of [null,'4',-1,PHOTOS+1,2**53])
    assert.equal(run([4,'done'],{edit:{type:'processing_attempt.verifying_progress',details:{verified:bad}}}),null,`an observed count of ${JSON.stringify(bad)} is checked even with a completion`);
  assert.equal(run([4,'done'],{start:{fileCount:PHOTOS-1,photoCount:PHOTOS}}),null,'a start file total below its photos');
  for(const bad of [PHOTOS+1,'7',null])
    assert.equal(run([4,'done'],{edit:{type:'processing_attempt.files_verified',details:{fileCount:bad}}}),null,`a completion file total of ${JSON.stringify(bad)} that does not match the start`);
});
