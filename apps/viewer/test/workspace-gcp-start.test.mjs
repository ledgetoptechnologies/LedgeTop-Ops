import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {attachedSurveyFile,gcpStartBlock,gcpStartWarning,gcpSummary,settledRefusal} from '../workspace-gcp-start.mjs';

const points=[{id:'c1',label:'1a',role:'control'},{id:'c2',label:'2a',role:'control'},{id:'k1',label:'8a',role:'checkpoint'},{id:'off',label:'1',role:'control',included:false}];
test('Start waits until every included point has a mark, and names the ones without',()=>{
  assert.match(gcpStartBlock(undefined),/loading/);
  assert.equal(gcpStartBlock({points,correspondences:[{pointId:'c1'}]}),"Can't start: 2a and 8a are included but have no marks. Mark them, exclude them, or skip GCPs.");
  assert.equal(gcpStartBlock({points,correspondences:[{pointId:'c1'},{pointId:'c2'}]}),"Can't start: 8a is included but has no marks. Mark it, exclude it, or skip GCPs.");
  assert.equal(gcpStartBlock({points,correspondences:[{pointId:'c1'},{pointId:'c2'},{pointId:'k1'}]}),'','excluded points need no mark');
  assert.match(gcpStartBlock({points:[{id:'k1',role:'checkpoint'}],correspondences:[{pointId:'k1'}]}),/control point/);
  assert.match(gcpStartBlock({points:[],correspondences:[]}),/control point/);
  const many=Array.from({length:8},(_,i)=>({id:`p${i}`,label:`${i+1}a`,role:'control'}));
  assert.equal(gcpStartBlock({points:many,correspondences:[]}),"Can't start: 1a, 2a, 3a, 4a, 5a and 3 more are included but have no marks. Mark them, exclude them, or skip GCPs.");
  assert.match(gcpStartBlock({points:[{id:'x',externalId:'GCP9',role:'control'}],correspondences:[]}),/GCP9 is included/,'unlabelled points fall back to their file name');
});
test('fewer than 3 marks warns but does not block',()=>{
  const marks=[{pointId:'c1'},{pointId:'c1'},{pointId:'c1'},{pointId:'c2'},{pointId:'k1'},{pointId:'k1'},{pointId:'off'}];
  assert.equal(gcpStartBlock({points,correspondences:marks}),'');
  assert.equal(gcpStartWarning({points,correspondences:marks}),'2a and 8a have fewer than 3 marks. Processing can run, but accuracy may suffer.');
  assert.equal(gcpStartWarning({points:points.slice(0,1),correspondences:marks}),'');
  assert.equal(gcpStartWarning({points,correspondences:[]}),'','unmarked points are a block, not a warning');
  assert.equal(gcpStartWarning(undefined),'');
});
test('the summary counts included controls, checkpoints and their marks',()=>{
  const marks=[{pointId:'c1'},{pointId:'c2'},{pointId:'k1'},{pointId:'off'}];
  assert.deepEqual(gcpSummary({points,correspondences:marks}),{controls:2,checkpoints:1,marks:3,text:'2 controls, 1 checkpoint, 3 marks'});
  assert.equal(gcpSummary({points:[],correspondences:[]}).text,'0 controls, 0 checkpoints, 0 marks');
});
test('only an outcome the endpoint records for the request settles it',()=>{
  const server=(status,code)=>({serverResponse:true,status,code});
  for(const [endpoint,error] of [['include',server(409,'gcp_inclusion_superseded')],['include',server(404,'gcp_point_not_found')],['role',server(400,'invalid_gcp_point')],
    ['start',server(409,'attempt_in_progress')],['start',server(409,'gcp_points_untagged')],['start',server(409,'too_many_gcp_correspondences')],['start',server(409,'gcp_manual_input_conflict')],['markCreate',server(400,'gcp_pixel_out_of_bounds')],['markCreate',server(409,'correspondence_exists')],
    ['markDelete',server(404,'gcp_correspondence_not_found')],['importFile',server(409,'gcp_preview_confirmation_required')],['importSource',server(409,'gcp_source_changed')]])
    assert.equal(settledRefusal(error,endpoint),true,`${endpoint} ${JSON.stringify(error)}`);
  for(const [endpoint,error] of [['include',server(409,'something_new')],['start',server(409,'something_new')],['markMove',server(400,'something_new')],
    ['start',server(409,'gcp_inclusion_superseded')],['role',server(409,'gcp_inclusion_superseded')],['start',server(503,'processing_worker_unavailable')],
    ['include',server(503,'gcp_inclusion_receipt_unavailable')],['include',server(401,'authorization_required')],['include',server(403,'forbidden')],
    ['include',server(409,'idempotency_conflict')],['start',server(409,'idempotency_in_progress')],['include',{status:409,code:'gcp_inclusion_superseded'}],
    ['nowhere',server(409,'gcp_inclusion_superseded')],['include',new Error('offline')]])
    assert.equal(settledRefusal(error,endpoint),false,`${endpoint} ${JSON.stringify(error)}`);
});
// The shipped api() and New task sendStart() together: a refusal api() rewrites for display keeps the code sendStart needs.
test('the real api() keeps the server code of a rewritten Start refusal, so sendStart ends it; a pre-receipt 503 keeps it',async()=>{
  const projects=fs.readFileSync(new URL('../workspace-projects.js',import.meta.url),'utf8'),newTask=fs.readFileSync(new URL('../workspace-new-task.mjs',import.meta.url),'utf8');
  const apiAt=projects.indexOf('async function api('),apiSource=projects.slice(apiAt,projects.indexOf('\n}\n',apiAt)+2);
  const errorLine=projects.split('\n').find(line=>line.startsWith('function responseError('));
  const at=newTask.indexOf('async function sendStart(');let i=newTask.indexOf('{',newTask.indexOf(')',at)),depth=0;
  for(;i<newTask.length;i++){if(newTask[i]==='{')depth++;else if(newTask[i]==='}'&&--depth===0)break;}
  const sendStartSource=newTask.slice(at,i+1);
  for(const [status,payload,ends] of [[409,{code:'gcp_manual_input_conflict',error:'gcp_manual_input_conflict'},true],[503,{code:'processing_worker_unavailable',error:'processing_worker_unavailable'},false]]){
    const context=vm.createContext({settledRefusal,state:{token:'t',adminSession:{id:'session'}},crypto:{randomUUID:()=>'new-key'},workspaceRenewal:null,clearWorkspaceAuthorization(){},clientAccessDiagnostic:()=>({}),signal:{aborted:false},
      workspaceFetch:async()=>({ok:false,status,json:async()=>payload,headers:{get:()=>null}})});
    const controller=vm.runInContext(`${errorLine}\n${apiSource}\nlet pendingStart=null,attemptKey='original-key';\n${sendStartSource}\n({sendStart,set:value=>{pendingStart=value;},get:()=>({pendingStart,attemptKey})})`,context);
    const request={taskId:'task',key:'original-key',body:{providerId:'node',gcpStep:'start'}};controller.set(request);
    await assert.rejects(controller.sendStart(request),ends?/gcp_list\.txt conflicts/:/reply could not be read/);
    assert.equal(JSON.stringify(controller.get()),JSON.stringify(ends?{pendingStart:null,attemptKey:'new-key'}:{pendingStart:request,attemptKey:'original-key'}),`${status} ${payload.code}`);
  }
});
test('one survey-file rule for New task and the GCP editor',()=>{
  for(const row of [{importable:true},{importable:false,format:'emlid-all-columns-v1',errorCode:'gcp_units_required'},{importable:false,format:null,errorCode:'invalid_gcp_input'},{importable:false,format:null,errorCode:'gcp_units_required'}])
    assert.equal(attachedSurveyFile(row),true,JSON.stringify(row));
  for(const row of [{importable:false,format:null,error:null},{importable:false,format:null,errorCode:'unsupported_gcp_format'},{importable:false,format:null,errorCode:'gcp_input_too_large'},null])
    assert.equal(attachedSurveyFile(row),false,JSON.stringify(row));
  // Both modules use the shared rule, not a copy of it.
  for(const file of ['../workspace-new-task.mjs','../workspace-gcp-editor.mjs']){const source=fs.readFileSync(new URL(file,import.meta.url),'utf8');assert.match(source,/attachedSurveyFile/,file);assert.doesNotMatch(source,/\['gcp_units_required','invalid_gcp_input'\]\.includes/,file);}
});
test('Skip is a real skip: allowed only while the task has no marks',()=>{
  assert.equal(gcpStartBlock({points,correspondences:[]},true),'');
  assert.match(gcpStartBlock(undefined,true),/loading/);
  assert.match(gcpStartBlock({points,correspondences:[{pointId:'c1'}]},true),/marks/i);
  assert.equal(gcpStartBlock({sets:[]},true),'','no set imported means no marks');assert.match(gcpStartBlock({sets:[{id:'s'}]},true),/loading/);
});

const source=fs.readFileSync(new URL('../workspace-projects.js',import.meta.url),'utf8');
function workspace({task,gcp,permissions=['viewer.processing.write','viewer.gcp.write']}){
  // gcp is what the server holds; startGcpTask reads it fresh through readGcpStartState.
  const note={textContent:''},opened=[],server={gcp},api=async url=>{
    if(url.endsWith('/gcp-sets'))return{sets:server.gcp.sets||[]};
    if(url.includes('/gcp-sets/'))return{points:server.gcp.points};
    if(url.endsWith('/gcp-correspondences'))return{correspondences:server.gcp.correspondences||[]};
    throw new Error('unexpected '+url);};
  const context=vm.createContext({gcpStartBlock,gcpStartWarning,readGcpStartState,api,state:{tasks:[{datasetId:'d',...task}]},can:p=>permissions.includes(p),
    toast:text=>{note.textContent=text;},reprocessTask:(id,start,check,gcpStep)=>opened.push([id,start,check,gcpStep])});
  for(const pattern of [/^const gcpNotStarted=.+$/m])vm.runInContext(source.match(pattern)[0],context);
  vm.runInContext(source.slice(source.indexOf('// A task made for the GCP step but not started'),source.indexOf('function reprocessTask(')),context);
  return {context,note,opened,server};
}
const shown=opened=>JSON.stringify(opened.map(([id,start])=>[id,start]));
test('a task not started yet starts from its menu only once points are tagged, and checks again at submit',async()=>{
  const draft={id:'t',status:'draft'},points=[{id:'c1',label:'1a',role:'control'}];
  let w=workspace({task:draft,gcp:{sets:[{id:'s'}],points,correspondences:[]}});
  assert.equal(vm.runInContext('gcpNotStarted',w.context)(draft),true);
  assert.equal(vm.runInContext('gcpNotStarted',w.context)({id:'t',status:'completed',latestAttempt:{id:'a'}}),false,'started tasks are not offered a first start');
  await w.context.startGcpTask('t',false);assert.equal(w.opened.length,0);assert.match(w.note.textContent,/1a is included but has no marks/);
  await w.context.startGcpTask('t',true);assert.equal(shown(w.opened),JSON.stringify([['t',{}]]),'skip with no marks opens the run form with node defaults');
  assert.equal(w.opened[0][3],'skip','the run carries the Skip decision to the server');
  w.server.gcp={...w.server.gcp,correspondences:[{pointId:'c1'}]};
  await assert.rejects(w.opened[0][2](),/saved marks/,'a mark saved after the form opened blocks the skipped run at submit');
  w=workspace({task:draft,gcp:{sets:[{id:'s'}],points,correspondences:[{pointId:'c1'}]}});
  await w.context.startGcpTask('t',true);assert.equal(w.opened.length,0);assert.match(w.note.textContent,/saved marks/);
  await w.context.startGcpTask('t',false);assert.equal(shown(w.opened),JSON.stringify([['t',{}]]));assert.equal(w.note.textContent,'1a has fewer than 3 marks. Processing can run, but accuracy may suffer.','the menu Start warns below 3 marks too');
  w.server.gcp={...w.server.gcp,points:[...points,{id:'c2',label:'2a',role:'control'}]};
  await assert.rejects(w.opened[0][2](),/is included but has no marks/,'Include turned on after the form opened blocks Start at submit');
  assert.equal(w.opened[0][3],'start');
  w=workspace({task:draft,gcp:{sets:[{id:'s'}],points:undefined,correspondences:[]}});
  await w.context.startGcpTask('t',true);assert.equal(w.opened.length,0,'a set whose points cannot be read blocks even Skip');assert.match(w.note.textContent,/could not be read/);
});

import {readGcpStartState} from '../workspace-gcp-start.mjs';
import {TASK_PHOTO_ACCEPT} from '../workspace-task-upload.mjs';
const startApi=(sets,marks,files=[])=>async url=>{
  if(url==='/api/v1/datasets/d/gcp-sets')return{sets:sets.map(({id})=>({id}))};
  if(url.startsWith('/api/v1/gcp-sets/'))return{points:sets.find(set=>url.endsWith('/'+set.id)).points};
  if(url==='/api/v1/tasks/t/gcp-correspondences')return{correspondences:marks};
  throw new Error('unexpected '+url);};
test('the start gate reads every set the run will freeze, fresh from the server',async()=>{
  const A={id:'A',points:[{id:'a1',role:'control'}]},B={id:'B',points:[{id:'b1',role:'control'},{id:'b2',role:'control',included:false}]};
  let state=await readGcpStartState({api:startApi([A,B],[{pointId:'a1'}]),taskId:'t',datasetId:'d'});
  assert.match(gcpStartBlock(state),/b1 is included but has no marks/,'set B is frozen too');
  state=await readGcpStartState({api:startApi([A,B],[{pointId:'a1'},{pointId:'b1'}]),taskId:'t',datasetId:'d'});
  assert.equal(gcpStartBlock(state),'');
  await assert.rejects(readGcpStartState({api:async()=>{throw new Error('offline');},taskId:'t',datasetId:'d'}),/offline/,'an unreadable state is not an empty one');
  await assert.rejects(readGcpStartState({api:async url=>url.endsWith('/gcp-sets')?{}:{correspondences:[]},taskId:'t',datasetId:'d'}),/could not be read/,'a missing collection is not an empty one');
  await assert.rejects(readGcpStartState({api:async url=>url.endsWith('/gcp-sets')?{sets:[{id:'A'}]}:url.includes('/gcp-sets/')?{}:{correspondences:[]},taskId:'t',datasetId:'d'}),/could not be read/);
});
test('Choose files offers CSVs next to photos',()=>{assert.match(TASK_PHOTO_ACCEPT,/\.jpg/);assert.match(TASK_PHOTO_ACCEPT,/\.csv/);});
