'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {openDatabase}=require('../server/database');
const {ProcessingRepository}=require('../server/processingRepository');

// The Viewer API and the processing worker share one SQLite file with a 5 s busy timeout. A reconcile
// that summed the attempt's whole log once per new output line held the write lock for seconds on large
// runs, so API writes (opening a model, the Ops overview) failed with 500 until the next try.
test('a reconcile output batch sums the attempt log once, not once per line, and keeps the end of the log under the byte cap',()=>{
  const db=openDatabase(':memory:');
  try{
    const processing=new ProcessingRepository(db,{logMaxBytes:1000});
    const project=processing.createProject({displayName:'Log batch'});
    const data=processing.createDataset({projectId:project.id,displayName:'Photos',storageMode:'managed',rootKey:'datasets',relativePath:'log-batch'});
    processing.finalizeDataset(data.id,[{relativePath:'photo.jpg',byteSize:1,sha256:'a'.repeat(64)}],'b'.repeat(64));
    const task=processing.createTask({projectId:project.id,datasetId:data.id,displayName:'Large run'});
    const provider=processing.upsertProvider({type:'nodeodm',displayName:'Fixture',endpoint:'http://127.0.0.1:3000',enabled:true});
    const attempt=processing.createAttempt({taskId:task.id,providerId:provider.id});
    db.prepare("UPDATE processing_jobs SET status='complete' WHERE attempt_id=?").run(attempt.id);
    db.prepare("UPDATE processing_attempts SET status='running' WHERE id=?").run(attempt.id);
    processing.enqueueJob(attempt.id,'reconcile');
    db.prepare("UPDATE processing_jobs SET available_at='2000' WHERE attempt_id=? AND job_type='reconcile'").run(attempt.id);
    const job=processing.claimJob('log-batch-owner');
    const prepare=db.prepare.bind(db);let sums=0;
    db.prepare=sql=>{if(/SUM\(byte_size\)/.test(sql))sums++;return prepare(sql);};
    const lines=Array.from({length:200},(_,index)=>`line ${String(index).padStart(3,'0')} ${'x'.repeat(10)}`);
    assert.equal(processing.persistReconcileObservation(job.id,job.lease_owner,attempt.id,{lines,nextLine:200}),true);
    assert.equal(sums,1,'one log size read per batch');
    db.prepare=prepare;
    const stored=processing.listLogs(attempt.id,2000);
    const total=stored.reduce((sum,row)=>sum+Buffer.byteLength(row.message),0);
    const fit=Math.floor(1000/Buffer.byteLength(lines[0]));
    assert.ok(total<=1000,'the byte cap holds');
    assert.deepEqual(stored.map(row=>row.message),lines.slice(-fit),'the newest whole lines are kept');
    assert.equal(processing.getAttempt(attempt.id).providerOutputCursor,200);
    // A later batch past the cap drops the oldest provider rows, so the end of the log is always kept.
    processing.appendLog(attempt.id,'error','worker note');
    assert.equal(processing.appendLogs(attempt.id,'provider',['RuntimeError: Accessing invalid ShotID']),1);
    const after=processing.listLogs(attempt.id,2000);
    assert.equal(after.at(-1).message,'RuntimeError: Accessing invalid ShotID');
    assert.ok(after.some(row=>row.message==='worker note'),'non-provider rows are not dropped');
    assert.ok(!after.some(row=>row.message===lines.at(-fit)),'the oldest provider line was dropped');
    assert.ok(after.reduce((sum,row)=>sum+Buffer.byteLength(row.message),0)<=1000);
  }finally{db.close();}
});

test('the newest provider line is kept whole after reserving space for staff rows, and clipping keeps valid UTF-8',()=>{
  const db=openDatabase(':memory:');
  try{
    const processing=new ProcessingRepository(db,{logMaxBytes:100});
    const project=processing.createProject({displayName:'Mixed log'});
    const data=processing.createDataset({projectId:project.id,displayName:'Photos',storageMode:'managed',rootKey:'datasets',relativePath:'mixed-log'});
    processing.finalizeDataset(data.id,[{relativePath:'photo.jpg',byteSize:1,sha256:'a'.repeat(64)}],'b'.repeat(64));
    const task=processing.createTask({projectId:project.id,datasetId:data.id,displayName:'Mixed run'});
    const provider=processing.upsertProvider({type:'nodeodm',displayName:'Fixture',endpoint:'http://127.0.0.1:3000',enabled:true});
    const attempt=processing.createAttempt({taskId:task.id,providerId:provider.id});
    db.prepare("UPDATE processing_jobs SET status='complete' WHERE attempt_id=?").run(attempt.id);
    db.prepare("UPDATE processing_attempts SET status='running' WHERE id=?").run(attempt.id);
    processing.enqueueJob(attempt.id,'reconcile');
    db.prepare("UPDATE processing_jobs SET available_at='2000' WHERE attempt_id=? AND job_type='reconcile'").run(attempt.id);
    const job=processing.claimJob('mixed-log-owner');
    const bytes=()=>processing.listLogs(attempt.id,2000).reduce((sum,row)=>sum+Buffer.byteLength(row.message),0);
    processing.appendLog(attempt.id,'info','s'.repeat(61)); // staff/system rows are never dropped: 39 bytes remain for provider output
    assert.equal(processing.persistReconcileObservation(job.id,job.lease_owner,attempt.id,{lines:['a'.repeat(30),'b'.repeat(30)],nextLine:2}),true);
    let logs=processing.listLogs(attempt.id,2000);
    assert.equal(logs.at(-1).message,'b'.repeat(30),'the newest provider line is whole');
    assert.ok(!logs.some(row=>row.message.startsWith('a')),'the older line that does not fit is skipped');
    assert.ok(bytes()<=100);
    // A newest line larger than the space left is clipped at a character boundary, never split mid-character.
    assert.equal(processing.persistReconcileObservation(job.id,job.lease_owner,attempt.id,{lines:['\u00e9'.repeat(30)],nextLine:3}),true);
    logs=processing.listLogs(attempt.id,2000);
    assert.equal(logs.at(-1).message,'\u00e9'.repeat(19),'39 bytes hold 19 two-byte characters');
    assert.ok(!logs.some(row=>row.message.includes('\ufffd')));
    assert.ok(logs.some(row=>row.message==='s'.repeat(61)));
    assert.ok(!logs.some(row=>row.message.startsWith('b')),'the older provider row was dropped');
    assert.ok(bytes()<=100);
    assert.equal(processing.getAttempt(attempt.id).providerOutputCursor,3);
    // Staging QA sequence: worker rows already exist, then one poll brings a provider batch far past the cap.
    processing.appendLog(attempt.id,'error','w'.repeat(9)); // the log is full, so this worker row is clipped to the 1 byte left
    const batch=Array.from({length:20},(_,index)=>`p${String(index).padStart(2,'0')}-xxxxxx`); // 20 lines of 10 bytes
    assert.equal(processing.persistReconcileObservation(job.id,job.lease_owner,attempt.id,{lines:batch,nextLine:23}),true);
    logs=processing.listLogs(attempt.id,2000);
    assert.deepEqual(logs.filter(row=>row.level==='provider').map(row=>row.message),batch.slice(-3),'the newest provider lines survive whole');
    assert.equal(logs.at(-1).message,batch.at(-1));
    assert.ok(logs.some(row=>row.level==='error'&&row.message==='w')&&logs.some(row=>row.message==='s'.repeat(61)),'worker rows are kept');
    assert.ok(bytes()<=100);
    assert.equal(processing.getAttempt(attempt.id).providerOutputCursor,23);
    // No room for even the first character: 1 byte left cannot hold a 2-byte character, 0 bytes hold nothing.
    db.prepare("DELETE FROM processing_logs WHERE attempt_id=? AND level='provider'").run(attempt.id);
    processing.appendLog(attempt.id,'info','f'.repeat(37)); // staff/system rows now 99 bytes
    assert.equal(processing.appendLogs(attempt.id,'provider',['éé']),0,'provider line with 1 byte of room');
    assert.equal(processing.appendLog(attempt.id,'warn','é'),false,'staff row with 1 byte of room');
    processing.appendLog(attempt.id,'info','g');
    assert.equal(bytes(),100);
    assert.equal(processing.appendLogs(attempt.id,'provider',['h','é']),0,'provider lines with 0 bytes of room');
    logs=processing.listLogs(attempt.id,2000);
    assert.ok(!logs.some(row=>row.level==='provider'||row.message.includes('�')));
    assert.equal(bytes(),100);
  }finally{db.close();}
});
