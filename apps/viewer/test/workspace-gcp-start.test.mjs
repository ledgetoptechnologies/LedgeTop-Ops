import test from 'node:test';
import assert from 'node:assert/strict';
import {gcpStartBlock} from '../workspace-gcp-start.mjs';

const points=[{id:'c1',role:'control'},{id:'c2',role:'control'},{id:'k1',role:'checkpoint'},{id:'off',role:'control',included:false}];
test('Start waits until every included point of the set has a mark',()=>{
  assert.match(gcpStartBlock(undefined),/loading/);
  assert.match(gcpStartBlock({points,correspondences:[{pointId:'c1'}]}),/2 included points need a mark/);
  assert.match(gcpStartBlock({points,correspondences:[{pointId:'c1'},{pointId:'c2'}]}),/1 included point needs a mark/);
  assert.equal(gcpStartBlock({points,correspondences:[{pointId:'c1'},{pointId:'c2'},{pointId:'k1'}]}),'','excluded points need no mark');
  assert.match(gcpStartBlock({points:[{id:'k1',role:'checkpoint'}],correspondences:[{pointId:'k1'}]}),/control point/);
  assert.match(gcpStartBlock({points:[],correspondences:[]}),/control point/);
});
test('Skip is a real skip: allowed only while the task has no marks',()=>{
  assert.equal(gcpStartBlock({points,correspondences:[]},true),'');
  assert.match(gcpStartBlock(undefined,true),/loading/);
  assert.match(gcpStartBlock({points,correspondences:[{pointId:'c1'}]},true),/marks/i);
  assert.equal(gcpStartBlock({sets:[]},true),'','no set imported means no marks');assert.match(gcpStartBlock({sets:[{id:'s'}]},true),/loading/);
});

import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../workspace-projects.js',import.meta.url),'utf8');
function workspace({task,gcp,permissions=['viewer.processing.write','viewer.gcp.write']}){
  // gcp is what the server holds; startGcpTask reads it fresh through readGcpStartState.
  const note={textContent:''},opened=[],server={gcp},api=async url=>{
    if(url.endsWith('/gcp-sets'))return{sets:server.gcp.sets||[]};
    if(url.includes('/gcp-sets/'))return{points:server.gcp.points};
    if(url.endsWith('/gcp-correspondences'))return{correspondences:server.gcp.correspondences||[]};
    throw new Error('unexpected '+url);};
  const context=vm.createContext({gcpStartBlock,readGcpStartState,api,state:{tasks:[{datasetId:'d',...task}]},can:p=>permissions.includes(p),
    content:{querySelector:selector=>selector==='[data-gcp-start-status]'?note:null},reprocessTask:(id,start,check,gcpStep)=>opened.push([id,start,check,gcpStep])});
  for(const pattern of [/^const esc=.+$/m,/^const button=.+$/m,/^const gcpStarts=.+$/m,/^const gcpDraft=.+$/m,/^function gcpStartBar\(.+$/m])vm.runInContext(source.match(pattern)[0],context);
  vm.runInContext(source.slice(source.indexOf('// Checked on fresh, task-wide state'),source.indexOf('function reprocessTask(')),context);
  return {context,note,opened,server};
}
const shown=opened=>JSON.stringify(opened.map(([id,start])=>[id,start]));
test('a draft task shows Start and Skip on its GCP page; Start opens the run form only once points are tagged, and checks again at submit',async()=>{
  const draft={id:'t',status:'draft'},points=[{id:'c1',role:'control'}];
  let w=workspace({task:draft,gcp:{sets:[{id:'s'}],points,correspondences:[]}});
  assert.match(w.context.gcpStartBar(draft),/data-action="gcp-start"[^>]*>Start processing<.*data-action="gcp-skip"[^>]*>Skip GCPs</);
  assert.equal(w.context.gcpStartBar({id:'t',status:'completed',latestAttempt:{id:'a'}}),'','started tasks have no start bar');
  assert.equal(workspace({task:draft,gcp:{},permissions:['viewer.gcp.write']}).context.gcpStartBar(draft),'');
  vm.runInContext("gcpStarts.set('t',{providerId:'node',options:{crop:0}})",w.context);
  await w.context.startGcpTask('t',false);assert.equal(w.opened.length,0);assert.match(w.note.textContent,/1 included point needs a mark/);
  await w.context.startGcpTask('t',true);assert.equal(shown(w.opened),JSON.stringify([['t',{providerId:'node',options:{crop:0}}]]),'skip with no marks opens the run form with the New task settings');
  assert.equal(w.opened[0][3],'skip','the run carries the Skip decision to the server');
  w.server.gcp={...w.server.gcp,correspondences:[{pointId:'c1'}]};
  await assert.rejects(w.opened[0][2](),/saved marks/,'a mark saved after the form opened blocks the skipped run at submit');
  w=workspace({task:draft,gcp:{sets:[{id:'s'}],points,correspondences:[{pointId:'c1'}]}});
  await w.context.startGcpTask('t',true);assert.equal(w.opened.length,0);assert.match(w.note.textContent,/saved marks/);
  await w.context.startGcpTask('t',false);assert.equal(shown(w.opened),JSON.stringify([['t',{}]]),'after a reload the form falls back to node defaults');assert.equal(w.note.textContent,'');
  w.server.gcp={...w.server.gcp,points:[...points,{id:'c2',role:'control'}]};
  await assert.rejects(w.opened[0][2](),/1 included point needs a mark/,'Include turned on after the form opened blocks Start at submit');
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
  assert.match(gcpStartBlock(state),/1 included point needs a mark/,'set B is frozen too');
  state=await readGcpStartState({api:startApi([A,B],[{pointId:'a1'},{pointId:'b1'}]),taskId:'t',datasetId:'d'});
  assert.equal(gcpStartBlock(state),'');
  await assert.rejects(readGcpStartState({api:async()=>{throw new Error('offline');},taskId:'t',datasetId:'d'}),/offline/,'an unreadable state is not an empty one');
  await assert.rejects(readGcpStartState({api:async url=>url.endsWith('/gcp-sets')?{}:{correspondences:[]},taskId:'t',datasetId:'d'}),/could not be read/,'a missing collection is not an empty one');
  await assert.rejects(readGcpStartState({api:async url=>url.endsWith('/gcp-sets')?{sets:[{id:'A'}]}:url.includes('/gcp-sets/')?{}:{correspondences:[]},taskId:'t',datasetId:'d'}),/could not be read/);
});
test('Choose files offers CSVs next to photos',()=>{assert.match(TASK_PHOTO_ACCEPT,/\.jpg/);assert.match(TASK_PHOTO_ACCEPT,/\.csv/);});
