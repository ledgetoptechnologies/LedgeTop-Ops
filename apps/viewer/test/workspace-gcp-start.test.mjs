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
  const note={textContent:''},opened=[],context=vm.createContext({gcpStartBlock,state:{tasks:[task],taskDetails:{[task.id]:{gcp}}},can:p=>permissions.includes(p),
    content:{querySelector:selector=>selector==='[data-gcp-start-status]'?note:null},reprocessTask:(id,start)=>opened.push([id,start])});
  for(const pattern of [/^const esc=.+$/m,/^const button=.+$/m,/^const gcpStarts=.+$/m,/^const gcpDraft=.+$/m,/^function gcpStartBar\(.+$/m])vm.runInContext(source.match(pattern)[0],context);
  vm.runInContext(source.slice(source.indexOf('function startGcpTask('),source.indexOf('function reprocessTask(')),context);
  return {context,note,opened};
}
test('a draft task shows Start and Skip on its GCP page; Start opens the run form only once points are tagged',()=>{
  const draft={id:'t',status:'draft'},points=[{id:'c1',role:'control'}];
  let w=workspace({task:draft,gcp:{sets:[{id:'s'}],points,correspondences:[]}});
  assert.match(w.context.gcpStartBar(draft),/data-action="gcp-start"[^>]*>Start processing<.*data-action="gcp-skip"[^>]*>Skip GCPs</);
  assert.equal(w.context.gcpStartBar({id:'t',status:'completed',latestAttempt:{id:'a'}}),'','started tasks have no start bar');
  assert.equal(workspace({task:draft,gcp:{},permissions:['viewer.gcp.write']}).context.gcpStartBar(draft),'');
  vm.runInContext("gcpStarts.set('t',{providerId:'node',options:{crop:0}})",w.context);
  w.context.startGcpTask('t',false);assert.equal(w.opened.length,0);assert.match(w.note.textContent,/1 included point needs a mark/);
  w.context.startGcpTask('t',true);assert.equal(JSON.stringify(w.opened),JSON.stringify([['t',{providerId:'node',options:{crop:0}}]]),'skip with no marks opens the run form with the New task settings');
  w=workspace({task:draft,gcp:{sets:[{id:'s'}],points,correspondences:[{pointId:'c1'}]}});
  w.context.startGcpTask('t',true);assert.equal(w.opened.length,0);assert.match(w.note.textContent,/saved marks/);
  w.context.startGcpTask('t',false);assert.equal(JSON.stringify(w.opened),JSON.stringify([['t',{}]]),'after a reload the form falls back to node defaults');assert.equal(w.note.textContent,'');
});
