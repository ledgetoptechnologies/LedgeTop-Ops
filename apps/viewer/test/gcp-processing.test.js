'use strict';

const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const test=require('node:test');
const {openDatabase}=require('../server/database');
const {ProcessingRepository}=require('../server/processingRepository');
const {GcpRepository}=require('../server/gcpRepository');
const {StorageManager}=require('../server/storageManager');
const {processSubmit}=require('../server/processingWorker');

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ltds-gcp-submit-'));
  const directories=Object.fromEntries(['datasets','models','cache','trash'].map((name)=>[name,path.join(root,name)]));
  for(const directory of Object.values(directories))fs.mkdirSync(directory,{recursive:true});
  const database=openDatabase(path.join(root,'viewer.sqlite')),processing=new ProcessingRepository(database),gcp=new GcpRepository(database);
  const storage=new StorageManager({datasetsMount:directories.datasets,modelsMount:directories.models,cacheMount:directories.cache,
    trashMount:directories.trash,storageReserveBytes:0,storageReservePercent:0});
  t.after(()=>{database.close();fs.rmSync(root,{recursive:true,force:true});});
  return {root,directories,database,processing,gcp,storage};
}

test('submit uploads the immutable attempt GCP snapshot as a private auxiliary gcp_list.txt',async(t)=>{
  const c=fixture(t),{draft,task,provider,manual}=flight(c);
  const point=mark(c,draft,task,'control');
  const attempt=c.processing.createAttempt({taskId:task.id,providerId:provider.id,options:{}});
  c.gcp.setPointInclusion({datasetId:draft.id,setId:point.setId,pointId:point.id,included:false});
  const uploads=await submit(c);
  assert.equal(uploads.length,2);
  assert.equal(uploads[0][0].relativePath,'photo.jpg');
  assert.equal(uploads[1][0].relativePath,'gcp_list.txt');
  assert.ok(Buffer.isBuffer(uploads[1][0].buffer));
  assert.equal(uploads[1][0].buffer.toString('utf8'),'EPSG:4326\n-88.1 44.5 250 25 75 photo.jpg A\n');
  assert.equal(c.processing.getAttemptSubmission(attempt.id).submissionPhase,'committed');
  assert.equal(fs.readFileSync(manual,'utf8'),MANUAL);
});

const MANUAL='EPSG:4326\n-88 44 251 5 7 photo.jpg Manual\n';
function flight(c){
  const project=c.processing.createProject({displayName:'Survey'}),relativePath=crypto.randomUUID();
  const draft=c.processing.createDataset({projectId:project.id,displayName:'Flight',storageMode:'managed',rootKey:'datasets',relativePath});
  const body=Buffer.from('jpeg bytes'),directory=path.join(c.directories.datasets,relativePath);fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,'photo.jpg'),body);
  const sha256=crypto.createHash('sha256').update(body).digest('hex');
  const manual=path.join(directory,'survey','GCP_LIST.TXT');fs.mkdirSync(path.dirname(manual));fs.writeFileSync(manual,MANUAL);
  c.processing.finalizeDataset(draft.id,[{id:'photo',relativePath:'photo.jpg',byteSize:body.length,sha256,contentType:'image/jpeg',metadata:{width:100,height:100,gps:{latitude:44.5,longitude:-88.1}}},
    {id:'manual',relativePath:'survey/GCP_LIST.TXT',processingRole:'provider_input',byteSize:Buffer.byteLength(MANUAL),sha256:crypto.createHash('sha256').update(MANUAL).digest('hex')}],sha256);
  const task=c.processing.createTask({projectId:project.id,datasetId:draft.id,displayName:'Model'});
  const provider=c.processing.upsertProvider({type:'nodeodm',displayName:'ODM',endpoint:'http://127.0.0.1:3000',enabled:true});
  return {draft,task,provider,manual};
}

function mark(c,draft,task,role){
  const source='point_id,label,latitude,longitude,elevation_m\nA,A,44.5,-88.1,250\n';
  const set=c.gcp.importSet({datasetId:draft.id,displayName:'Control',sourceFormat:'generic-csv-v1',sourceSha256:crypto.createHash('sha256').update(source).digest('hex'),sourceContent:source,
    crs:'EPSG:4326',elevationUnits:'m',points:[{externalId:'A',label:'A',latitude:44.5,longitude:-88.1,elevationM:250,description:null,role}]});
  c.gcp.createCorrespondence({taskId:task.id,pointId:set.points[0].id,imageFileId:'photo',pixelX:25,pixelY:75,createdBy:'ops:1'});
  return set.points[0];
}

async function submit(c){
  const job=c.processing.claimJob('worker-gcp');
  const uploads=[];c.storage.requireProcessingHeadroom=()=>({});
  const adapter={
    async status(){throw Object.assign(new Error('missing'),{code:'provider_task_not_found'});},async initialize(){},
    async upload(_uuid,files){uploads.push(files);},async commit(){},async remove(){},
  };
  await processSubmit(job,{processing:c.processing,storage:c.storage,config:{},signal:new AbortController().signal,adapterFactory:()=>adapter});
  return uploads;
}

for(const mode of ['all-off','checkpoint-only'])test(`manual GCP input conflicts with ${mode} Viewer selection before queuing`,t=>{
  const c=fixture(t),{draft,task,provider,manual}=flight(c),point=mark(c,draft,task,mode==='all-off'?'control':'checkpoint');
  if(mode==='all-off')c.gcp.setPointInclusion({datasetId:draft.id,setId:point.setId,pointId:point.id,included:false});
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id}),error=>error.code==='gcp_manual_input_conflict');
  assert.equal(c.processing.getTask(task.id).activeAttemptId,null);
  assert.equal(c.processing.claimJob('worker-gcp'),null);
  assert.equal(fs.readFileSync(manual,'utf8'),MANUAL);
});

test('delayed manual-only submission still uploads its original input after subsequent Viewer edits',async t=>{
  const c=fixture(t),{draft,task,provider,manual}=flight(c);
  const attempt=c.processing.createAttempt({taskId:task.id,providerId:provider.id});
  const point=mark(c,draft,task,'control');
  c.gcp.setPointInclusion({datasetId:draft.id,setId:point.setId,pointId:point.id,included:false});
  const uploads=await submit(c);
  assert.equal(c.processing.getAttemptGcpSnapshot(attempt.id),null);
  assert.equal(uploads[1][0].relativePath,'survey/GCP_LIST.TXT');
  assert.equal(uploads[1][0].absolutePath,manual);
  assert.equal(fs.readFileSync(manual,'utf8'),MANUAL);
});

// New task GCP step: the first start of a draft task carries gcpStep, enforced where the run is frozen.
function extraSet(c,draft,role='control'){
  const source=`point_id,label,latitude,longitude,elevation_m\nB-${role},B,44.5,-88.1,251\n`;
  return c.gcp.importSet({datasetId:draft.id,displayName:`Second ${role}`,sourceFormat:'generic-csv-v1',sourceSha256:crypto.createHash('sha256').update(source).digest('hex'),sourceContent:source,
    crs:'EPSG:4326',elevationUnits:'m',points:[{externalId:`B-${role}`,label:'B',latitude:44.5,longitude:-88.1,elevationM:251,description:null,role}]}).points[0];
}
test('Skip GCPs on a first start truly omits a manual GCP_LIST.TXT and records the decision',async t=>{
  const c=fixture(t),{task,provider,manual}=flight(c);
  const attempt=c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'skip'});
  const submission=c.processing.getAttemptProvenance(attempt.id).submission;
  assert.equal(submission.gcpSkipped,true);
  assert.deepEqual(submission.inputFiles.map(file=>file.relativePath),['photo.jpg']);
  const uploads=await submit(c);
  assert.deepEqual(uploads.flat().map(file=>file.relativePath),['photo.jpg'],'the node gets no GCP list at all');
  assert.equal(fs.readFileSync(manual,'utf8'),MANUAL,'the original stays untouched');
});
test('Skip GCPs is refused once the task has marks',t=>{
  const c=fixture(t),{draft,task,provider}=flight(c);mark(c,draft,task,'control');
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'skip'}),error=>error.code==='gcp_skip_has_marks');
  assert.equal(c.processing.claimJob('worker-gcp'),null);
});
test('Start on a first start needs every included point of every set marked and an included control',t=>{
  const c=fixture(t),{draft,task,provider}=flight(c);mark(c,draft,task,'control');
  const other=extraSet(c,draft);
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'start'}),error=>error.code==='gcp_points_untagged','set B is frozen too');
  c.gcp.setPointInclusion({datasetId:draft.id,setId:other.setId,pointId:other.id,included:false});
  const attempt=c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'start'});
  assert.match(c.processing.getAttemptGcpSnapshot(attempt.id).content,/photo\.jpg A/);
  c.database.prepare("UPDATE processing_attempts SET status='failed' WHERE id=?").run(attempt.id);c.database.prepare("UPDATE processing_tasks SET status='failed' WHERE id=?").run(task.id);
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'start'}),error=>error.code==='gcp_step_not_first_start');
  assert.ok(c.processing.createAttempt({taskId:task.id,providerId:provider.id}).id,'Reprocess without gcpStep is unchanged');
});
test('Start refuses a checkpoint-only selection; ordinary Reprocess without gcpStep is unchanged',t=>{
  const c=fixture(t),{draft,task,provider}=flight(c);mark(c,draft,task,'checkpoint');
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'start'}),error=>error.code==='gcp_no_control');
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id}),error=>error.code==='gcp_manual_input_conflict','the existing manual-list rule still applies without gcpStep');
});

test('a GCP draft needs a decision at its first start; plain tasks are unchanged',t=>{
  const c=fixture(t),{draft,provider}=flight(c);
  const {task}=c.processing.createTaskDraft({subject:'ops:1',submissionId:crypto.randomUUID(),requestHash:'h',projectId:draft.projectId,datasetId:draft.id,displayName:'GCP draft',gcpDecision:true});
  assert.equal(task.metadata.gcpDecisionRequired,true);
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id}),error=>error.code==='gcp_decision_required','no bypass by leaving gcpStep out');
  assert.ok(c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'skip'}).id);
  const plain=c.processing.createTaskDraft({subject:'ops:1',submissionId:crypto.randomUUID(),requestHash:'h2',projectId:draft.projectId,datasetId:draft.id,displayName:'Plain draft'}).task;
  assert.equal(plain.metadata.gcpDecisionRequired,undefined);
});
test('Retry keeps a Skip decision, and refuses once marks were added after it',async t=>{
  const c=fixture(t),{draft,task,provider}=flight(c);
  const skipped=c.processing.createAttempt({taskId:task.id,providerId:provider.id,gcpStep:'skip'});
  c.database.prepare("UPDATE processing_attempts SET status='failed' WHERE id=?").run(skipped.id);c.database.prepare("UPDATE processing_tasks SET status='failed' WHERE id=?").run(task.id);
  const retried=c.processing.retryAttempt(skipped.id,'ops:1');
  const submission=c.processing.getAttemptProvenance(retried.id).submission;
  assert.equal(submission.gcpSkipped,true);assert.deepEqual(submission.inputFiles.map(file=>file.relativePath),['photo.jpg']);
  c.database.prepare("UPDATE processing_attempts SET status='failed' WHERE id=?").run(retried.id);
  mark(c,draft,task,'control');
  assert.throws(()=>c.processing.retryAttempt(retried.id,'ops:1'),error=>error.code==='gcp_decision_changed');
});

test('an ordinary metadata update cannot clear a GCP draft\'s pending decision',t=>{
  const c=fixture(t),{draft,provider}=flight(c);
  const {task}=c.processing.createTaskDraft({subject:'ops:1',submissionId:crypto.randomUUID(),requestHash:'h',projectId:draft.projectId,datasetId:draft.id,displayName:'GCP draft',gcpDecision:true});
  c.processing.updateTaskMetadata(task.id,{metadata:{note:'renamed in Ops'}});
  c.processing.updateTaskMetadata(task.id,{metadata:{gcpDecisionRequired:false}});
  const updated=c.processing.getTask(task.id);
  assert.equal(updated.metadata.gcpDecisionRequired,true);assert.equal(updated.metadata.note,undefined,'other metadata is replaced as before');
  assert.throws(()=>c.processing.createAttempt({taskId:task.id,providerId:provider.id}),error=>error.code==='gcp_decision_required');
  const plain=c.processing.createTask({projectId:draft.projectId,datasetId:draft.id,displayName:'Plain'});
  c.processing.updateTaskMetadata(plain.id,{metadata:{gcpDecisionRequired:true}});
  assert.equal(c.processing.getTask(plain.id).metadata.gcpDecisionRequired,undefined,'only New task sets it');
});
