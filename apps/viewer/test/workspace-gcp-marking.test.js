'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const searchPolicy = require('../server/gcpSearchPolicy.mjs');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'workspace-projects.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'workspace-management.css'), 'utf8');

function storedFixture() {
  const requests = [], region = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  const task = { id: 'task', projectId: 'project', datasetId: 'dataset', status: 'draft' };
  const state = { section: 'dashboard', taskPage: 'gcp', selectedProjectId: 'project', expandedTaskId: 'task', token: 'synthetic',
    adminSession: { id: 'session', subject: 'synthetic', permissions: ['viewer.gcp.read', 'viewer.gcp.write'], displayUnits: 'imperial' },
    projects: [{ id: 'project', status: 'active' }], tasks: [task], datasets: [{ id: 'dataset', projectId: 'project', status: 'finalized' }],
    taskDetails: { task: { gcp: { sets: [], points: [] } } }, gcpWorkspaces: {} };
  const context = vm.createContext({ ...searchPolicy, state, AbortController, crypto: require('node:crypto').webcrypto, URLSearchParams,
    content: { querySelector: selector => selector==='[data-stored-gcp-sources]'?region:null, querySelectorAll: () => [] }, can: p => state.adminSession.permissions.includes(p), workspaceAuthorizationClearing: false,
    document: {activeElement:null,createElement:()=>({content:{querySelector:()=>null}})},
    dialogs: { confirm: async () => true }, render() {}, toast() {}, releaseGcpImage() {},
    api: async (url, options = {}) => { requests.push({ url, options }); return url.includes('gcp-sources') ? { sources: [{ fileId: 'opaque/id', name: '<survey>', importable: true }], nextCursor: 'opaque+/=' } : { sets: [] }; } });
  vm.runInContext(source.match(/^const esc=.+$/m)[0], context);
  vm.runInContext(source.match(/^const button=.+$/m)[0], context);
  vm.runInContext(source.match(/^function gcpWorkspace\(.+$/m)[0], context);
  // An empty slice on the old UI deliberately leaves hydration as the real entry point.
  const start = source.indexOf('// Stored GCP sources:');
  if (start >= 0) vm.runInContext(source.slice(start, source.indexOf('// End stored GCP sources', start)), context);
  context.render = () => {};
  context.refreshTaskDetails = () => {};
  vm.runInContext(source.match(/^function hydrateExpandedTask\(.+$/m)[0], context);
  return { context, state, requests, region, task };
}

test('Main review9: failed B selection cannot expose A points; task marks remain task scoped',async()=>{
 const f=await readyStoredFixture();loadMarkerHandlers(f);
 const ws=f.context.gcpWorkspace('task');Object.assign(ws,{setId:'A',pointId:'a',activeImage:{id:'old'},draftPixel:{pixelX:1,pixelY:2}});
 const marks=[{id:'mark-a',pointId:'a',imageFileId:'A-image'}];
 f.state.taskDetails.task.gcp={sets:[{id:'A',datasetId:'dataset'},{id:'B',datasetId:'dataset'}],points:[{id:'a',setId:'A',role:'control'}],correspondences:marks,candidates:[]};
 f.context.api=async url=>{if(url.endsWith('/B'))throw Error('B read failed');return {correspondences:marks,images:[]};};
 await f.context.changeGcpSet('task','B');
 assert.equal(ws.setId,'B');assert.equal(f.state.taskDetails.task.gcp.loading,false);
 assert.equal(f.state.taskDetails.task.gcp.error,'B read failed');
 assert.equal(f.state.taskDetails.task.gcp.points.some(p=>p.setId==='A'),false,'A points must not be painted as B');
 assert.equal(f.state.taskDetails.task.gcp.correspondences,marks,'independently valid task-wide marks remain available to Edit');
 assert.equal(ws.activeImage,null);assert.equal(ws.draftPixel,null);
});

for(const outcome of ['success','failure','cached-failure'])for(const oldFirst of [false,true])for(const oldReject of [false,true])test(`Main review9: set identity B ${outcome}; A first ${oldFirst}; A rejects ${oldReject}`,async()=>{
 const f=await readyStoredFixture(),a=deferred(),b=deferred();loadMarkerHandlers(f);
 const ws=f.context.gcpWorkspace('task');Object.assign(ws,{setId:'A',pointId:'a'});
 const marks=[{id:'task-mark',pointId:'a',imageFileId:'old-image'}];
 f.state.taskDetails.task.gcp={sets:[{id:'A',datasetId:'dataset'},{id:'B',datasetId:'dataset'}],points:[{id:'a',setId:'A',role:'control'}],correspondences:marks,candidates:[]};
 if(outcome==='cached-failure')ws.pointCache.B=[{id:'b',setId:'B',role:'checkpoint'}];
 f.context.api=async url=>url.endsWith('/A')?a.promise:url.endsWith('/B')?b.promise:{correspondences:marks,images:[{id:'B-image'}]};
 const old=f.context.refreshGcpWorkspace('task');await tick();const replacement=f.context.changeGcpSet('task','B');await tick();
 assert.equal(f.state.taskDetails.task.gcp.points.some(p=>p.setId==='A'),false,'target invalidation is immediate');
 const settleA=()=>oldReject?a.reject(Error('late A failure')):a.resolve({set:{id:'A'},points:[{id:'a',setId:'A',role:'control'}]});
 const settleB=()=>outcome==='success'?b.resolve({set:{id:'B'},points:[{id:'b',setId:'B',role:'checkpoint'}]}):b.reject(Error('B failed'));
 if(oldFirst){settleA();await old;assert.equal(f.state.taskDetails.task.gcp.loading,true,'A cannot settle B loading');settleB();await replacement;}
 else{settleB();await replacement;settleA();await old;}
 const gcp=f.state.taskDetails.task.gcp;assert.equal(ws.setId,'B');assert.equal(gcp.pointsSetId,'B');assert.equal(gcp.loading,false);
 assert.equal(gcp.points.some(p=>p.setId==='A'),false);assert.equal(gcp.correspondences,marks,'task-wide Edit is not filtered by set');
 assert.equal(gcp.points.length,outcome==='failure'?0:1);if(gcp.points.length)assert.equal(gcp.points[0].role,'checkpoint');
 assert.equal(ws.pointId,outcome==='success'?'b':null);assert.equal(ws.activeImage,null);assert.equal(ws.draftPixel,null);
});

test('stored GCP cached entry discovers exact IDs once, independently of render and manual draft', async () => {
  const f = storedFixture();
  const workspace = f.context.gcpWorkspace('task'); workspace.draftPixel = { pixelX: 7, pixelY: 8 };
  f.context.hydrateExpandedTask();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.filter(r => r.url.includes('/gcp-sources')).length, 1, 'cached GCP entry must discover stored sources');
  f.context.hydrateExpandedTask(); f.context.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.filter(r => r.url.includes('/gcp-sources')).length, 1);
  assert.equal(workspace.draftPixel.pixelX, 7);
  assert.match(f.region.innerHTML, /&lt;survey&gt;/);
  assert.match(f.region.innerHTML, /opaque\/id/);
});

test('stored GCP review requires explicit units and a distinct confirmation with a stable lost-reply receipt', async () => {
  const f = storedFixture(); f.context.hydrateExpandedTask(); await new Promise(resolve => setImmediate(resolve));
  const entry = vm.runInContext('storedGcpEntry', f.context);
  entry.rows[0].errorCode = 'gcp_units_required'; entry.rows[0].importable = false;
  f.context.api = async (url, options = {}) => {
    f.requests.push({ url, options });
    if (options.beforeDispatch) (await options.beforeDispatch())();
    if (url.endsWith('import-source-preview')) return { fileId: 'opaque/id', name: '<survey>', format: 'emlid-all-columns-v1', pointCount: 2, controlCount: 1, checkpointCount: 1, confirmationToken: 'review-token', sample: [{ label: '<P>', role: 'checkpoint', elevationM: 7 }], provenance: { coordinateSystem: '<legacy CS>', verticalDatum: 'NAVD88' } };
    if (url.endsWith('import-source')) throw new TypeError('Lost reply');
    return {};
  };
  assert.equal(typeof f.context.reviewStoredGcpSource, 'function', 'shipped review handler must exist');
  await f.context.reviewStoredGcpSource(entry, 'opaque/id');
  assert.equal(f.requests.some(r => r.url.endsWith('import-source-preview')), false, 'display units must not become declarations');
  assert.match(f.region.innerHTML, /Choose units/);
  await f.context.previewStoredGcpSource(entry, 'ftUS');
  assert.equal(f.requests.some(r => r.url.endsWith('import-source')), false);
  assert.match(f.region.innerHTML, /&lt;legacy CS&gt;/); assert.match(f.region.innerHTML, /unverified source metadata/);
  await Promise.all([f.context.confirmStoredGcpSource(entry), f.context.confirmStoredGcpSource(entry)]);
  let writes = f.requests.filter(r => r.url.endsWith('import-source')); assert.equal(writes.length, 1);
  const first = writes[0]; assert.deepEqual(JSON.parse(JSON.stringify(first.options.body)), { fileId: 'opaque/id', declarations: { linearUnit: 'ftUS' }, confirmationToken: 'review-token' });
  await f.context.confirmStoredGcpSource(entry, true);
  writes = f.requests.filter(r => r.url.endsWith('import-source')); assert.equal(writes.length, 2);
  assert.equal(writes[1].options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  assert.equal(JSON.stringify(writes[1].options.body), JSON.stringify(first.options.body));
});

const tick = () => new Promise(resolve => setImmediate(resolve));
// Isolated shipped-handler regressions. Native/compiled DOM coverage is separate.
function review8Refresh(f){
 Object.assign(f.context,{projectDataGeneration:0,projectPaintPending:false,folderCache:new Map(),CSS:{escape:s=>s},document:{querySelector:()=>null},patchProjectTree:()=>false,patchTaskOutput:()=>{}});
 vm.runInContext(source.slice(source.indexOf('const taskDetailRefreshes='),source.indexOf('function releaseGcpImage(')),f.context);
}
test('Main review9: cold entry replacement must settle or restart its only reader',async()=>{
 const f=await readyStoredFixture(),gate=deferred();loadMarkerHandlers(f);review8Refresh(f);
 f.state.taskDetails.task={loading:true};let reads=0;
 f.context.api=async url=>{
  if(url==='/api/v1/tasks/task'){reads++;await gate.promise;return {task:f.task};}
  if(url.endsWith('/gcp-sets')){await gate.promise;return {sets:[{id:'A',datasetId:'dataset'}]};}
  if(url.endsWith('/A'))return {set:{id:'A',datasetId:'dataset'},points:[{id:'a'}]};
  return {storage:[],attempts:[],correspondences:[],images:[],sources:[]};
 };
 const pending=f.context.refreshTaskDetails('task');await tick();assert.equal(reads,1);
 f.context.retireStoredGcpEntry();f.context.hydrateExpandedTask();await tick();
 assert.notEqual(vm.runInContext('storedGcpEntry',f.context),f.entry);
 gate.resolve();await pending;await tick();await tick();
 assert.notEqual(f.state.taskDetails.task.loading,true,'entry replacement stranded cold hydration');
 assert.equal(f.state.taskDetails.task.gcp.points[0]?.id,'a');assert.equal(reads,2,'one successor owns the cold destination');
});
for(const reject of [false,true])for(const successor of [false,true])test(`Main review9: shipped mode binding retires ${reject?'failure':'success'}; successor ${successor}`,async()=>{
 const f=await readyStoredFixture(),old=deferred(),next=deferred();loadMarkerHandlers(f);
 const ws=f.context.gcpWorkspace('task');Object.assign(ws,{setId:'A',pointId:'a',mode:'radius'});
 f.state.taskDetails.task.gcp={sets:[{id:'A',datasetId:'dataset'}],points:[{id:'a'}],candidates:[]};let reads=0,renders=0;
 f.context.render=()=>renders++;
 f.context.api=async url=>url.endsWith('/A')?(++reads===1?old.promise:next.promise):{correspondences:[],images:[{id:'fresh'}]};
 const pending=f.context.refreshGcpWorkspace('task');await tick();
 const form={dataset:{taskId:'task'},elements:{mode:{value:'nearest'}},querySelector:()=>null};
 f.context.bindGcpMarkers({querySelectorAll:s=>s==='.gcp-candidate-form'?[form]:[]});
 form.elements.mode.onchange();assert.equal(renders,0,'mode uses regional controls, not global render');
 form.elements.mode.value='radius';form.elements.mode.onchange();
 assert.equal(reads,1,'mode change is not Refresh suggestions');
 let replacement;if(successor)replacement=f.context.refreshGcpWorkspace('task');
 if(reject)old.reject(Error('old failure'));else old.resolve({set:{id:'A'},points:[{id:'obsolete'}]});
 assert.equal((await pending).status,'superseded');
 assert.equal(f.state.taskDetails.task.gcp.loading,successor,'old cleanup never clears successor loading');
 if(successor){next.resolve({set:{id:'A'},points:[{id:'a',role:'checkpoint'}]});await replacement;assert.equal(f.state.taskDetails.task.gcp.points[0].role,'checkpoint');}
 assert.equal(f.state.taskDetails.task.gcp.loading,false);assert.notEqual(f.state.taskDetails.task.gcp.points[0]?.id,'obsolete');
});
for(const authority of ['id','subject','read-loss'])test(`Main review9: cold semantic authority ${authority} settles with owned data or denial`,async()=>{
 const f=await readyStoredFixture(),old=deferred(),fresh=deferred();loadMarkerHandlers(f);review8Refresh(f);review8Renew(f);
 f.state.taskDetails.task={loading:true};let reads=0;
 f.context.api=async url=>{
  const scope=f.context.storedGcpReceiptScope(),foreign=scope!==f.entry.scope;
  if(url==='/api/v1/tasks/task'){reads++;await (foreign?fresh:old).promise;return {task:f.task};}
  if(url.endsWith('/gcp-sets')){await (foreign?fresh:old).promise;return {sets:[{id:foreign?'NEW':'OLD',datasetId:'dataset'}]};}
  if(url.endsWith('/NEW')||url.endsWith('/OLD'))return {set:{id:foreign?'NEW':'OLD',datasetId:'dataset'},points:[{id:foreign?'new-point':'old-point'}]};
  return {sources:[],storage:[],attempts:[],correspondences:[],images:[]};
 };
 const pending=f.context.refreshTaskDetails('task');await tick();
 const changed=authority==='read-loss'?{permissions:[]}:{[authority]:'new-authority'};
 f.context.renewSameSession({session:{...f.state.adminSession,...changed}});await tick();
 old.resolve();await pending;await tick();
 assert.equal(f.state.taskDetails.task.gcp?.points?.some(p=>p.id==='old-point')||false,false,'old authority never publishes');
 if(authority==='read-loss'){assert.equal(reads,1);assert.notEqual(f.state.taskDetails.task.loading,true);}
 else{assert.equal(reads,2,'eligible replacement receives exactly one successor');fresh.resolve();await tick();await tick();assert.equal(f.state.taskDetails.task.gcp.points[0].id,'new-point');assert.equal(f.state.taskDetails.task.gcp.loading,false);}
});
function review8Renew(f){
 Object.assign(f.context,{queueMicrotask,folderAuthorizationGeneration:0,openProjectIds:()=>['project'],invalidateFolderAuthorization(){f.context.projectDataGeneration++;},rememberWorkspaceSession(){},invalidatePublicationAuthority(){}});
 vm.runInContext(source.slice(source.indexOf('function repaintFolderAuthorization('),source.indexOf('async function mutateFolder(')),f.context);
 vm.runInContext('globalThis.renewSameSession='+source.match(/onSession:(value=>\{[^\n]+?\}),onExpired:/)[1],f.context);
}
for(const pollFirst of [true,false])test(`Review8 markers survive quiet detail replacement: poll settles first ${pollFirst}`,async()=>{
 const f=await readyStoredFixture(),markers=deferred(),poll=deferred();loadMarkerHandlers(f);review8Refresh(f);
 const ws=f.context.gcpWorkspace('task');ws.setId='A';ws.pointId='a';
 f.state.taskDetails.task.gcp={sets:[{id:'A',datasetId:'dataset',displayName:'latest'}],points:[{id:'a'},{id:'b'}],candidates:[{id:'old-image'}]};
 f.context.api=async url=>{
  if(url==='/api/v1/tasks/task'){await poll.promise;return {task:f.task};}
  if(url.endsWith('/gcp-sets'))return {sets:[{id:'A',datasetId:'dataset',displayName:'older'}]};
  if(url.endsWith('/A'))return markers.promise;
  return {storage:[],attempts:[],correspondences:[],images:[{id:'new-image'}]};
 };
 const pending=f.context.changeGcpPoint('task','b');await tick();
 const before=f.state.taskDetails.task,refresh=f.context.refreshTaskDetails('task',true);await tick();
 if(pollFirst){poll.resolve();await refresh;assert.notEqual(f.state.taskDetails.task,before);}
 markers.resolve({set:{id:'A',datasetId:'dataset'},points:[{id:'a'},{id:'b',role:'checkpoint'}]});await pending;
 if(!pollFirst){poll.resolve();await refresh;assert.notEqual(f.state.taskDetails.task,before);}
 assert.equal(ws.pointId,'b');assert.equal(f.state.taskDetails.task.gcp.candidates[0]?.id,'new-image');
 assert.equal(f.state.taskDetails.task.gcp.sets[0].displayName,'latest');
 assert.equal(f.state.taskDetails.task.gcp.points[1].role,'checkpoint');
});
for(const renewal of ['none','same','display','id','subject','grants','dataset','revision'])test(`Review8 cold hydration renewal ${renewal}`,async()=>{
 const f=await readyStoredFixture(),gate=deferred(),successor=deferred();loadMarkerHandlers(f);review8Refresh(f);review8Renew(f);
 f.state.taskDetails.task={loading:true};let reads=0;
 f.context.api=async url=>{
  const replacement=f.context.storedGcpReceiptScope()!==f.entry.scope;
  if(url==='/api/v1/tasks/task'){reads++;await (replacement?successor:gate).promise;return {task:f.task};}
  if(url.endsWith('/gcp-sets')){await (replacement?successor:gate).promise;return {sets:[{id:'A',datasetId:'dataset'}]};}
  if(url.endsWith('/A'))return {set:{id:'A',datasetId:'dataset'},points:[{id:'a'}]};
  return {storage:[],attempts:[],correspondences:[],images:[]};
 };
 const pending=f.context.refreshTaskDetails('task');await tick();assert.equal(reads,1);
 const change={display:{displayUnits:'metric'},id:{id:'replacement'},subject:{subject:'replacement'},grants:{permissions:[]}}[renewal]||{};
 if(renewal==='dataset')f.state.tasks=[{...f.task,datasetId:'replacement'}];
 else if(renewal==='revision'){f.state.tasks=[{...f.task,folderRevision:1}];f.context.projectDataGeneration++;}
 else if(renewal!=='none')f.context.renewSameSession({session:{...f.state.adminSession,...change}});
 gate.resolve();await pending;await tick();
 if(['none','same','display'].includes(renewal)){
  assert.notEqual(f.state.taskDetails.task.loading,true,'cold request must settle across compatible renewal');
  assert.equal(f.state.taskDetails.task.gcp.points[0].id,'a');assert.equal(reads,1);
  if(renewal==='display')assert.equal(f.state.adminSession.displayUnits,'metric');
 }else{assert.equal(f.state.taskDetails.task.gcp?.points,undefined,'foreign or newer authority must reject cold data');successor.resolve();await tick();await tick();}
});
test('Review8 admitted acknowledgement markers outlive a newer source review',async()=>{
 const f=await readyStoredFixture(),gate=deferred();reviewed(f);loadMarkerHandlers(f);let reads=0;
 f.context.api=async(url,options={})=>{
  if(url.endsWith('/import-source')){(await options.beforeDispatch())();return {set:{id:'A',datasetId:'dataset'},points:[{id:'a'}]};}
  if(url.endsWith('/A')){reads++;return gate.promise;}
  return {correspondences:[],images:[{id:'current-image'}]};
 };
 const pending=f.context.confirmStoredGcpSource(f.entry);await tick();assert.equal(reads,1);
 f.entry.rows[0].importable=false;f.entry.rows[0].errorCode='gcp_units_required';
 await f.context.reviewStoredGcpSource(f.entry,'opaque/id');f.entry.linearUnit='ftUS';
 gate.resolve({set:{id:'A',datasetId:'dataset'},points:[{id:'a',role:'checkpoint'}]});await pending;
 assert.equal(f.entry.linearUnit,'ftUS');assert.equal(vm.runInContext('storedGcpReceipts.size',f.context),1);
 assert.equal(f.state.taskDetails.task.gcp.points[0]?.id,'a');
 assert.equal(f.state.taskDetails.task.gcp.points[0]?.role,'checkpoint');
 assert.equal(f.state.taskDetails.task.gcp.candidates[0]?.id,'current-image');
});
for(const change of ['round-trip','mode','radius','dataset','project','grant','pause','clear','set-removed'])test(`Review8 current marker intent rejects ${change}`,async()=>{
 const f=await readyStoredFixture(),gate=deferred();loadMarkerHandlers(f);
 const ws=f.context.gcpWorkspace('task');Object.assign(ws,{setId:'A',pointId:'a'});
 f.state.taskDetails.task.gcp={sets:[{id:'A',datasetId:'dataset'}],points:[{id:'a'}],candidates:[]};
 f.context.api=async url=>url.endsWith('/A')?gate.promise:{correspondences:[],images:[{id:'retired-image'}]};
 const pending=f.context.refreshGcpWorkspace('task');await tick();
 if(change==='round-trip'){ws.pointId='b';ws.selectionGeneration=(ws.selectionGeneration||0)+1;ws.pointId='a';}
 if(change==='mode')ws.mode='nearest';if(change==='radius')ws.radiusM++;
 if(change==='dataset')f.state.tasks=[{...f.task,datasetId:'other'}];
 if(change==='project')f.state.tasks=[{...f.task,projectId:'other'}];
 if(change==='grant')f.state.adminSession.permissions=[];
 if(change==='pause')f.context.retireStoredGcpEntry();
 if(change==='clear')f.state.token=null;
 if(change==='set-removed')f.state.taskDetails.task.gcp.sets=[];
 gate.resolve({set:{id:'A',datasetId:'dataset'},points:[{id:'retired-point'}]});
 assert.equal((await pending).status,'superseded');
 assert.notEqual(ws.pointId,'retired-point');assert.equal(f.state.taskDetails.task.gcp.candidates.length,0);
});
test('Review8 cancelled definitive stale refusal clears only its pending controls',async()=>{
 const f=await readyStoredFixture(),gate=deferred();reviewed(f);let writes=0;
 f.context.api=async(url,options={})=>{if(url.endsWith('/import-source')){(await options.beforeDispatch())();writes++;return gate.promise;}return {};};
 const pending=f.context.confirmStoredGcpSource(f.entry);await tick();assert.equal(f.entry.attempt.dispatched,true);
 f.context.cancelStoredGcpReview(f.entry);assert.match(f.region.innerHTML,/Import request pending/);
 gate.reject(Object.assign(Error('source changed'),{serverResponse:true,status:409,code:'gcp_source_changed'}));await pending;
 assert.equal(f.entry.attempt,null);assert.equal(writes,1);
 assert.doesNotMatch(f.region.innerHTML,/Import request pending|data-action="stored-gcp-cancel"/);
 await f.context.confirmStoredGcpSource(f.entry);assert.equal(writes,1,'fresh review and confirmation remain mandatory');
});
test('Main review6: entry created during compact hydration must receive marker points',async()=>{
 const f=storedFixture(),gate=deferred();loadMarkerHandlers(f);
 f.state.taskPage=null;delete f.state.taskDetails.task;
 Object.assign(f.context,{projectDataGeneration:0,folderCache:new Map(),CSS:{escape:s=>s},document:{querySelector:()=>null}});
 vm.runInContext(source.slice(source.indexOf('const taskDetailRefreshes='),source.indexOf('function releaseGcpImage(')),f.context);
 let reads=0;
 f.context.api=async url=>{
  if(url==='/api/v1/tasks/task')return {task:f.task};
  if(url.includes('/gcp-sources'))return {sources:[],nextCursor:null};
  if(url.endsWith('/gcp-sets'))return {sets:[{id:'A',datasetId:'dataset'}]};
  if(url.endsWith('/A')){reads++;return gate.promise;}
  return {attempts:[],correspondences:[],images:[]};
 };
 const pending=f.context.refreshTaskDetails('task');await tick();assert.equal(reads,1);
 assert.equal(f.context.gcpWorkspace('task').setId,'A');
 f.state.taskPage='gcp';f.context.hydrateExpandedTask();await tick();
 gate.resolve({set:{id:'A',datasetId:'dataset'},points:[{id:'a'}]});await pending;await tick();
 assert.equal(f.state.taskDetails.task.gcp.points?.length||0,1,'entering cached GCP detail must not orphan its sole marker read');
});
test('Main review6: ordinary stored selection must not repaint over newer units review',async()=>{
 for(const reject of [false,true]){
 const f=await readyStoredFixture(),gate=deferred();loadMarkerHandlers(f);let reads=0,renders=0;
 f.context.render=()=>{renders++;};
 f.entry.rows=[{fileId:'imported',importedSetId:'A'},{fileId:'unitless',errorCode:'gcp_units_required'}];
 f.entry.sets=[{id:'A',datasetId:'dataset'}];f.state.taskDetails.task.gcp.sets=[{id:'A',datasetId:'dataset'}];
 f.context.api=async url=>{if(url.endsWith('/A')){reads++;return gate.promise;}return {correspondences:[],images:[]};};
 const pending=f.context.selectStoredGcpSet(f.entry,'imported');await tick();assert.equal(reads,1);
 await f.context.reviewStoredGcpSource(f.entry,'unitless');f.entry.linearUnit='ftUS';const before=renders;
 if(reject)gate.reject(Error('selection failed'));else gate.resolve({set:{id:'A',datasetId:'dataset'},points:[{id:'a'}]});await pending;
 assert.equal(renders,before,'ordinary selection completion must preserve newer mounted source/manual controls');
 if(!reject)assert.equal(f.state.taskDetails.task.gcp.points[0].id,'a','valid read survives a newer review');
 }
});
test('Main review6: unchanged-grant same-session renewal must not reconstruct GCP controls',async()=>{
 const f=await readyStoredFixture();let paints=0,renders=0,invalidations=0,html=f.region.innerHTML;
 Object.defineProperty(f.region,'innerHTML',{get:()=>html,set:v=>{html=v;paints++;}});
 Object.assign(f.context,{queueMicrotask,folderAuthorizationGeneration:0,openProjectIds:()=>['project'],invalidateFolderAuthorization(){invalidations++;},rememberWorkspaceSession(){},invalidatePublicationAuthority(){},render:()=>{renders++;}});
 vm.runInContext(source.slice(source.indexOf('function repaintFolderAuthorization('),source.indexOf('async function mutateFolder(')),f.context);
 const callback=source.match(/onSession:(value=>\{[^\n]+?\}),onExpired:/)[1];
 vm.runInContext('globalThis.renewSameSession='+callback,f.context);
 f.context.renewSameSession({session:{...f.state.adminSession,permissions:[...f.state.adminSession.permissions].reverse()}});await tick();
 assert.deepEqual({paints,renders},{paints:0,renders:0},'unchanged authority renewal must preserve mounted controls and FileList');
 assert.equal(invalidations,1,'folder request authority is still invalidated');
 for(const change of [{permissions:['viewer.gcp.read']},{displayUnits:'metric'},{id:'replacement'},{subject:'replacement'}]){
  const before=renders;f.context.renewSameSession({session:{...f.state.adminSession,...change}});await tick();
  assert.ok(renders>before,'changed permissions, display or receipt scope must repaint');
 }
});
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function readyStoredFixture() { const f = storedFixture(); f.context.hydrateExpandedTask(); await tick(); f.entry = vm.runInContext('storedGcpEntry', f.context); return f; }
function reviewed(f) { f.entry.sourceId = 'opaque/id'; f.entry.review = { scope: f.context.storedGcpReceiptScope(), body: { fileId: 'opaque/id' }, preview: { confirmationToken: 'token' } }; }

test('Main review5: retired receipt is not published in replacement markup', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f);
  let writes = 0;
  f.context.api = async (url, options) => {
    if (url.endsWith('/import-source')) { (await options.beforeDispatch())(); writes++; return gate.promise; }
    return url.includes('/gcp-sources') ? { sources: [{ fileId: 'opaque/id', importable: true }], nextCursor: null } : { sets: [] };
  };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); const old = f.entry.attempt;
  const body = old.body, key = old.key;
  f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); await tick();
  const replacement = vm.runInContext('storedGcpEntry', f.context); assert.notEqual(replacement, f.entry);
  await f.context.reviewStoredGcpSource(replacement, 'opaque/id'); await f.context.confirmStoredGcpSource(replacement, true);
  assert.equal(writes, 1, 'replacement cannot replay or duplicate unresolved write');
  gate.resolve({ set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a', role: 'checkpoint' }] }); await pending;
  assert.equal(old.result.set.id, 'A'); assert.equal(old.result.points[0].role, 'checkpoint');
  assert.equal(old.body, body); assert.equal(old.key, key);
  assert.equal(vm.runInContext('storedGcpReceipts.size', f.context), 1);
  for (let paint = 0; paint < 2; paint++) {
    f.context.paintStoredGcpSources();
    assert.doesNotMatch(f.region.innerHTML, /Import acknowledged|stored-gcp-read|Retry same import/, 'private receipt cannot become replacement visible state');
  }
});

test('Main review5: initial acknowledgement read cannot render over a newer review', async () => {
  for (const reject of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); loadMarkerHandlers(f); let reads = 0, renders = 0;
    f.context.render = () => { renders++; };
    f.context.api = async (url, options) => {
      if (url.endsWith('/import-source')) { (await options.beforeDispatch())(); return { set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a' }] }; }
      if (url.endsWith('/A')) { reads++; return gate.promise; }
      return { correspondences: [], images: [] };
    };
    const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); assert.equal(reads, 1, 'initial marker read must be held');
    f.entry.rows[0].importable = false; f.entry.rows[0].errorCode = 'gcp_units_required';
    await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); f.entry.linearUnit = 'ftUS'; const before = renders;
    if (reject) gate.reject(Error('old initial failure')); else gate.resolve({ set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a' }] });
    await pending;
    assert.equal(renders, before, 'initial read must not destroy newer review focus or FileList via full render');
  }
});

test('Main review5: replacement keeps uncertain slot private without admitting another write', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let writes = 0;
  f.context.api = async (url, options) => {
    if (url.endsWith('/import-source')) { (await options.beforeDispatch())(); writes++; return gate.promise; }
    return url.includes('/gcp-sources') ? { sources: [{ fileId: 'opaque/id', importable: true }], nextCursor: null } : { sets: [] };
  };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); const old = f.entry.attempt;
  f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); await tick();
  const replacement = vm.runInContext('storedGcpEntry', f.context);
  gate.reject(new TypeError('private retired transport error')); await pending;
  for (let paint = 0; paint < 2; paint++) {
    await f.context.reviewStoredGcpSource(replacement, 'opaque/id');
    await f.context.confirmStoredGcpSource(replacement, true); f.context.paintStoredGcpSources();
    assert.equal(replacement.attempt, old); assert.equal(old.uncertain, true);
    assert.doesNotMatch(f.region.innerHTML, /private retired transport error|stored-gcp-retry|stored-gcp-read|stored-gcp-confirm/);
  }
  assert.equal(writes, 1);
});

test('Main review5: stale discovery cannot remove acknowledged source verification', async () => {
  for (const ackFirst of [true, false]) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); f.context.changeGcpSet = async () => {};
    f.context.api = async (url, options) => {
      if (url.endsWith('/import-source')) { (await options.beforeDispatch())(); return { set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a' }] }; }
      if (url.includes('/gcp-sources')) return { sources: [{ fileId: 'opaque/id', importable: true }], nextCursor: null };
      if (url.endsWith('/gcp-sets')) return gate.promise;
      throw Error('unexpected route');
    };
    const load = f.context.loadStoredGcpSources(f.entry); await tick(); assert.equal(f.entry.loading, true);
    if (ackFirst) await f.context.confirmStoredGcpSource(f.entry);
    gate.resolve({ sets: [] }); await load;
    if (!ackFirst) await f.context.confirmStoredGcpSource(f.entry);
    assert.equal(f.entry.sets.some(set => set.id === 'A'), true, 'stale pre-import list must not remove acknowledged set');
    assert.equal(f.entry.rows.find(row => row.fileId === 'opaque/id').importedSetId, 'A');
    assert.match(f.region.innerHTML, /Select existing set/);
    f.context.api = async url => url.includes('/gcp-sources') ? { sources: [{ fileId: 'opaque/id', importable: true }], nextCursor: null } : { sets: [] };
    await f.context.loadStoredGcpSources(f.entry);
    assert.equal(f.entry.sets.length, 0, 'genuinely newer list may remove an acknowledged set');
    assert.doesNotMatch(f.region.innerHTML, /Select existing set/);
  }
});

test('Main review5: selection revalidates live detail after discard dialog', async () => {
  for (const mode of ['missing', 'present', 'declined', 'revoked']) {
    const f = await readyStoredFixture(), gate = deferred(); loadMarkerHandlers(f); const ws = f.context.gcpWorkspace('task');
    const draft = { pixelX: 1, pixelY: 2 }, image = { id: 'image' };
    Object.assign(ws, { setId: 'old', pointId: 'p', activeImage: image, draftPixel: draft });
    const oldDetail = { gcp: { sets: [{ id: 'old', datasetId: 'dataset' }] } }; f.state.taskDetails.task = oldDetail;
    f.entry.rows = [{ fileId: 'file', importedSetId: 'next' }]; f.entry.sets = [{ id: 'next', datasetId: 'dataset', name: 'stale' }];
    f.context.dialogs.confirm = async () => gate.promise;
    const reads = []; f.context.api = async url => { reads.push(url); return url.endsWith('/next') ? { set: { id: 'next', datasetId: 'dataset' }, points: [{ id: 'n' }] } : { correspondences: [], images: [] }; };
    const pending = f.context.selectStoredGcpSet(f.entry, 'file'); await tick();
    const current = { id: 'next', datasetId: 'dataset', name: 'new metadata' };
    const live = { gcp: { sets: [{ id: 'B', datasetId: 'dataset' }, ...(mode === 'present' ? [current] : [])] } }; f.state.taskDetails.task = live;
    if (mode === 'revoked') f.state.adminSession.permissions = [];
    gate.resolve(mode !== 'declined'); await pending;
    assert.equal(oldDetail.gcp.sets.some(set => set.id === 'next'), false, 'must not insert into detached detail object');
    assert.notEqual(ws.setId, 'B'); assert.equal(reads.some(url => url.endsWith('/B')), false);
    if (mode === 'declined' || mode === 'revoked') { assert.equal(ws.setId, 'old'); assert.equal(ws.draftPixel, draft); assert.equal(ws.activeImage, image); assert.equal(reads.length, 0); }
    else { assert.equal(ws.setId, 'next'); assert.ok(live.gcp.sets.some(set => set.id === 'next')); }
    if (mode === 'present') assert.equal(live.gcp.sets.find(set => set.id === 'next').name, current.name);
  }
});

function loadMarkerHandlers(f) {
  vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  f.context.URL = { revokeObjectURL() {} };
}
async function savedEditFixture() {
  const f = await readyStoredFixture(); loadMarkerHandlers(f);
  vm.runInContext(source.slice(source.indexOf('async function openGcpImage('), source.indexOf('function configureGcpImage(')), f.context);
  vm.runInContext(source.slice(source.indexOf('async function editGcpMark('), source.indexOf('async function changeGcpRole(')), f.context);
  const ws = f.context.gcpWorkspace('task'), draftPixel = { pixelX: 7, pixelY: 8 };
  const selection = { setId: 'A', pointId: 'a', activeImage: { id: 'old-image' }, imageUrl: 'blob:old', draftPixel, editingId: 'old-mark' };
  Object.assign(ws, selection); ws.pointCache.A = [{ id: 'a' }];
  const mark = { id: 'target-mark', pointId: 'b', imageFileId: 'new-image', pixelX: 23, pixelY: 24 };
  const marks = [{ id: 'old-mark', pointId: 'a', imageFileId: 'old-image', pixelX: 5, pixelY: 6 }, mark];
  f.state.taskDetails.task.gcp = { sets: [{ id: 'A' }, { id: 'B' }], points: ws.pointCache.A, correspondences: marks, candidates: [] };
  const requests = [], revoked = [], imageReads = [];
  const target = { set: { id: 'B' }, points: [{ id: 'b' }] };
  const api = async (url, { method = 'GET' } = {}) => {
    requests.push({ url, method });
    return url.endsWith('/B') ? target : { correspondences: marks.map(item => ({ ...item })), images: [] };
  };
  Object.assign(f.context, { api, URL: { revokeObjectURL: url => revoked.push(url) },
    privateGcpImage: async (dataset, image) => { imageReads.push([dataset, image]); return 'blob:new'; } });
  return { ...f, ws, selection, marks, mark, target, api, requests, revoked, imageReads, edit: () => f.context.editGcpMark('task', mark.id) };
}

for (const mode of ['edit B', 'retype', 'return A', 'retire', 'wrong target', 'current', 'older read']) test(`save ownership: ${mode}`, async () => {
  const f = await savedEditFixture(), reply = deferred(), stale = deferred(), writes = [];
  vm.runInContext(source.slice(source.indexOf('async function saveGcpMark('), source.indexOf('async function editGcpMark(')), f.context);
  vm.runInContext(source.match(/^function setGcpDraft\(.+$/m)[0], f.context);
  Object.assign(f.context, {navigationWork:{trackGcpSave:fn=>fn()}, positionGcpMarker(){}});
  const save = (image, x, y) => f.context.saveGcpMark({preventDefault(){},currentTarget:{dataset:{taskId:'task'},elements:{imageFileId:{value:image},pixelX:{value:x},pixelY:{value:y}}}});
  const live = () => f.state.taskDetails.task.gcp.correspondences;
  const savedA = {...f.marks[0],pixelX:71,pixelY:81}, savedB = {...f.mark,pixelX:31,pixelY:41};
  let readHeld = false;
  f.context.api = async (url,options={}) => {
    if (options.method === 'PATCH') {
      options.beforeDispatch?.()();writes.push([url, options.body.pixelX, options.body.pixelY]);
      return {correspondence:writes.length===1?await reply.promise:savedB};
    }
    if (url.endsWith('/A')) return {set:{id:'A'},points:f.ws.pointCache.A};
    if (mode==='older read' && url.endsWith('/gcp-correspondences') && !readHeld) {readHeld=true;return stale.promise;}
    return f.api(url,options);
  };
  if (mode==='wrong target') f.ws.editingId=f.mark.id;
  const pending=save('old-image',71,81);await tick();
  if (mode==='wrong target') {reply.resolve(savedA);await pending;assert.deepEqual(writes,[]);return;}
  assert.equal(writes.length,1);
  let oldRead;
  if (mode==='edit B'||mode==='return A') await f.edit();
  if (mode==='return A') await f.context.editGcpMark('task','old-mark');
  if (mode==='older read') {oldRead=f.context.refreshGcpWorkspace('task');await tick();assert.equal(readHeld,true);}
  if (['retype','return A'].includes(mode)) f.context.setGcpDraft('task',91,92);
  if (mode==='retire') {f.context.retireStoredGcpEntry();f.context.syncStoredGcpEntry();await tick();}
  const draft=f.ws.draftPixel;
  reply.resolve(savedA);await pending;
  if (oldRead) {stale.resolve({correspondences:f.marks});await oldRead;}
  assert.equal(live().find(mark=>mark.id==='old-mark').pixelX,mode==='retire'?5:71);
  if (['current','older read'].includes(mode)) assert.equal(f.ws.draftPixel.pixelX,71);
  else assert.equal(f.ws.draftPixel,draft);
  if (mode==='edit B') {
    assert.equal(f.ws.editingId,'target-mark');await save('new-image',31,41);
    assert.deepEqual(writes[1],['/api/v1/gcp-correspondences/target-mark',31,41]);
  }
  if (oldRead) {
    await f.context.refreshGcpWorkspace('task');
    assert.equal(live().find(mark=>mark.id==='old-mark').pixelX,5,'later authoritative read wins');
  }
});

for (const mode of ['idle renewal','held renewal','lost renewal','grant replacement','not dispatched']) test(`Include owner: ${mode}`,async()=>{
  const f=await readyStoredFixture(),gate=deferred();loadMarkerHandlers(f);review8Refresh(f);review8Renew(f);
  vm.runInContext(source.match(/^function gcpPointName\(.+$/m)[0],f.context);
  const ws=f.context.gcpWorkspace('task'),point={id:'a',setId:'A',included:true},set={id:'A',datasetId:'dataset'};
  Object.assign(ws,{setId:'A',pointId:'a'});
  f.state.taskDetails.task.gcp={sets:[set],pointsSetId:'A',points:[point]};
  let checkbox,attributes,alert,writes=0,reads=0;
  const mount=()=>{
    attributes={};alert={hidden:true};checkbox={dataset:{pointId:'a'},isConnected:true,setAttribute:(k,v)=>{attributes[k]=v},closest:()=>({querySelector:()=>alert})};
    f.context.mountGcpInclusion({querySelector:s=>s==='.gcp-include-list'?null:{insertAdjacentHTML(){}},querySelectorAll:()=>[checkbox]});
  };
  f.context.CSS={escape:s=>s};f.context.content.querySelector=s=>s==='[data-stored-gcp-sources]'?f.region:s.includes('.gcp-include-list')?checkbox:null;
  f.context.api=async (url,o={})=>{
    if(o.method==='PATCH'){
      if(mode==='not dispatched')throw Error('cancelled before dispatch');
      o.beforeDispatch?.()();writes++;await gate.promise;
      if(mode==='lost renewal'&&writes===1)throw Error('lost receipt');
      return {point:{...point,included:false}};
    }
    if(url.endsWith('/A')){reads++;return {set,points:[{...point,included:false}]};}
    return {sources:[],sets:[set]};
  };
  const renew=(permissions=f.state.adminSession.permissions)=>f.context.renewSameSession({session:{...f.state.adminSession,permissions,expiresAt:'2099-01-01'}});
  mount();assert.equal(checkbox.checked,true);
  if(mode==='idle renewal')renew();
  checkbox.checked=false;const pending=checkbox.onchange();await tick();
  if(mode==='grant replacement'){
    const grants=f.state.adminSession.permissions;renew([...grants,'viewer.projects.read']);renew(grants);await tick();mount();
  }else if(mode!=='idle renewal')renew();
  gate.resolve();await pending;
  assert.equal(writes,mode==='not dispatched'?0:mode==='lost renewal'?2:1);
  assert.equal(reads,mode==='lost renewal'?2:0);
  assert.equal(checkbox.checked,['grant replacement','not dispatched'].includes(mode));
  assert.equal(attributes['aria-busy'],'false');
});

for (const schedule of ['held delivery', 'old reconciliation', 'failed reconciliation', 'same-task reentry']) {
  test(`Include reservation survives ${schedule} without issuing a conflicting key`, async()=>{
    const f=await readyStoredFixture(),original=deferred(),replay=deferred(),writes=[];
    loadMarkerHandlers(f);
    vm.runInContext(source.match(/^function gcpPointName\(.+$/m)[0],f.context);
    const ws=f.context.gcpWorkspace('task'),sets=['A','B'].map(id=>({id,datasetId:'dataset'}));
    const point=id=>({id:id.toLowerCase(),setId:id,included:true});
    Object.assign(ws,{setId:'A',pointId:'a'});
    f.state.taskDetails.task.gcp={sets,pointsSetId:'A',points:[point('A')]};
    let mounted,readFailed=false;
    f.context.CSS={escape:x=>x};
    f.context.content.querySelector=x=>x==='[data-stored-gcp-sources]'?f.region:x.includes(`data-set-id="${ws.setId}"`)?mounted?.checkbox:null;
    f.context.api=async (url,o={})=>{
      if(o.method==='PATCH'){
        o.beforeDispatch?.()();writes.push({key:o.headers?.['Idempotency-Key'],body:JSON.stringify(o.body)});
        if(writes.length===1){
          if(schedule==='held delivery'||schedule==='same-task reentry')return original.promise;
          throw Error('response lost before delivery');
        }
        if(writes.length===2)return replay.promise;
        return {point:{...point('A'),included:o.body.included}};
      }
      const set=sets.find(s=>url.endsWith(`/gcp-sets/${s.id}`));
      if(set){
        if(schedule==='failed reconciliation'&&!readFailed){readFailed=true;throw Error('read failed');}
        const committed=replaySettled&&(schedule==='held delivery'||(schedule==='old reconciliation'&&writes.length===2));
        return {set,points:[{...point(set.id),included:set.id!=='A'||!committed}]};
      }
      return {sets,images:[],correspondences:[],sources:[]};
    };
    let replaySettled=false;
    function mount(){
      if(mounted)mounted.checkbox.isConnected=false;
      const attrs={},alert={hidden:true},checkbox={dataset:{pointId:ws.setId.toLowerCase()},isConnected:true,
        setAttribute:(key,value)=>{attrs[key]=value;},closest:()=>({querySelector:()=>alert})};
      mounted={attrs,alert,checkbox};
      f.context.mountGcpInclusion({querySelector:s=>s==='.gcp-include-list'?null:{insertAdjacentHTML(){}},querySelectorAll:()=>[checkbox]});
      return mounted;
    }
    const toggle=(row,value)=>{row.checkbox.checked=value;return row.checkbox.onchange();};
    const initial=mount(),first=toggle(initial,false);await tick();
    let current=initial;
    if(schedule==='same-task reentry'){
      f.context.retireStoredGcpEntry();f.context.syncStoredGcpEntry();await tick();current=mount();
    }else if(schedule!=='old reconciliation'){
      await f.context.changeGcpSet('task','B');const other=mount();assert.equal(other.attrs['aria-disabled'],'false');
      await f.context.changeGcpSet('task','A');current=mount();
    }
    assert.equal(current.checkbox.checked,true,'old current value remains visible');
    assert.equal(current.attrs['aria-disabled'],'true','old or failed reads and view retirement do not settle the write');
    const before=writes.length;await toggle(current,false);assert.equal(writes.length,before,'no conflicting dispatch');
    assert.ok(writes[0].key);
    if(schedule==='old reconciliation'||schedule==='failed reconciliation'){
      assert.deepEqual(writes,[writes[0],writes[0]],'one exact-key/body recovery only');
      if(schedule==='failed reconciliation'){
        replay.reject(Error('recovery outcome lost'));await first;
        assert.equal(current.attrs['aria-disabled'],'true');assert.equal(current.checkbox.indeterminate,true);
        assert.match(current.alert.textContent,/unconfirmed/i);await toggle(current,false);assert.equal(writes.length,2);
        return;
      }
    }
    const success={point:{...point('A'),included:false}};
    replaySettled=true;original.resolve(success);replay.resolve(success);await first;
    assert.equal(current.attrs['aria-disabled'],'false');assert.equal(current.checkbox.checked,false);
  });
}

for (const mode of ['direct', 'historical', 'delayed commit', 'final read failure', 'superseded', 'unknown 409', 'local 409', 'grant revoked', 'source retired']) {
  test(`GCP stored sources Include settlement: ${mode}`, async()=>{
    const f=await readyStoredFixture(),gate=deferred(),trace=[],writes=[];
    loadMarkerHandlers(f);review8Refresh(f);review8Renew(f);
    vm.runInContext(source.match(/^function gcpPointName\(.+$/m)[0],f.context);
    const ws=f.context.gcpWorkspace('task'),set={id:'A',datasetId:'dataset'},point={id:'a',setId:'A',included:true};
    ws.setId='A';ws.pointCache.A=[point];
    const gcp=f.state.taskDetails.task.gcp={sets:[set],pointsSetId:'A',points:[point]};
    let checkbox,attrs,alert,stored=true,reads=0;
    const mount=()=>{
      if(checkbox)checkbox.isConnected=false;
      attrs={};alert={};checkbox={dataset:{pointId:'a'},isConnected:true,setAttribute:(k,v)=>{attrs[k]=v;},closest:()=>({querySelector:()=>alert})};
      f.context.mountGcpInclusion({querySelector:s=>s==='.gcp-include-list'?null:{insertAdjacentHTML(){}},querySelectorAll:()=>[checkbox]});
    };
    f.context.CSS={escape:s=>s};f.context.content.querySelector=s=>s==='[data-stored-gcp-sources]'?f.region:s.includes('.gcp-include-list')?checkbox:null;
    f.context.api=async(url,o={})=>{
      if(o.method==='PATCH'){
        o.beforeDispatch()();trace.push('PATCH');writes.push([o.headers['Idempotency-Key'],JSON.stringify(o.body)]);
        if(mode==='direct'||writes.length===3){stored=o.body.included;return {point:{...point,included:stored}};}
        if(writes.length===1)throw Error('lost original reply');
        await gate.promise;
        if(['superseded','unknown 409','local 409'].includes(mode))throw Object.assign(Error('refused'),{status:409,
          code:mode==='unknown 409'?'idempotency_in_progress':'gcp_inclusion_superseded',serverResponse:mode!=='local 409'});
        if(mode==='delayed commit'||mode==='final read failure')stored=false;
        return {point:{...point,included:false}};
      }
      if(url.endsWith('/A')){
        o.beforeDispatch()();reads++;trace.push(`GET:${stored}`);
        if(mode==='final read failure'&&reads===2)throw Error('unavailable');
        return {set,points:[{...point,included:stored}]};
      }
      return {sets:[set],sources:[]};
    };
    const toggle=()=>{checkbox.checked=!checkbox.defaultChecked;return checkbox.onchange();};
    mount();const pending=toggle();await tick();
    if(mode!=='direct'){
      assert.deepEqual(trace,['PATCH','GET:true','PATCH']);assert.ok(writes[0][0]);assert.deepEqual(writes[1],writes[0]);
      await toggle();assert.equal(writes.length,2,'no conflicting user write while recovery is pending');
    }
    if(mode==='superseded')mount();
    if(mode==='grant revoked')f.context.renewSameSession({session:{...f.state.adminSession,permissions:['viewer.gcp.read']}});
    if(mode==='source retired')f.context.retireStoredGcpEntry();
    gate.resolve();await pending;
    if(mode==='source retired'){f.context.syncStoredGcpEntry();await tick();mount();}
    const finalRead=['historical','delayed commit','final read failure','source retired','superseded'].includes(mode);
    assert.deepEqual(trace,mode==='direct'?['PATCH']:['PATCH','GET:true','PATCH',...(finalRead?[`GET:${stored}`]:[])]);
    const expected=!['direct','delayed commit'].includes(mode);
    assert.equal(gcp.points[0].included,expected);assert.equal(ws.pointCache.A[0].included,expected);
    if(mode==='grant revoked')return;
    assert.equal(checkbox.checked,expected);
    const locked=['unknown 409','local 409'].includes(mode);
    assert.equal(attrs['aria-disabled'],String(locked));assert.equal(checkbox.indeterminate,locked);
    if(mode==='final read failure')assert.match(alert.textContent,/current.*could not be verified/i);
    if(['historical','delayed commit'].includes(mode))assert.match(alert.textContent,/original request was recovered/i);
    assert.doesNotMatch(alert.textContent||'',/(?:currently|still) (?:included|excluded)/i);
    if(locked){await toggle();assert.equal(writes.length,2);}
    if(mode==='superseded'){
      assert.match(alert.textContent,/not applied.*superseded/i);
      mount();assert.equal(writes.length,2,'settlement and remount do not send a new operation');
      await toggle();assert.equal(writes.length,3);assert.notEqual(writes[2][0],writes[0][0]);assert.equal(writes[2][1],writes[0][1]);
      assert.equal(checkbox.checked,false);
    }
  });
}

for(const mode of ['late supersession','replacement failed read','newer marker observation','older marker observation','direct applied read','direct inflight read','direct before commit','cached refusal','cached refusal after grant change','retired direct success','retired replay success','retired read-only direct success','changed eligible grant','marker samples last'])test(`GCP stored sources Include ordering (VM): ${mode}`,async()=>{
  const f=await readyStoredFixture(),gate=deferred(),entered=deferred(),readGate=deferred(),readEntered=deferred(),writes=[],trace=[];
  const contested=mode.startsWith('direct '),cachedRefusal=mode.startsWith('cached refusal');
  const retiredSuccess=mode.startsWith('retired '),retiredReplay=mode==='retired replay success';
  const readOnly=mode==='retired read-only direct success';
  loadMarkerHandlers(f);review8Refresh(f);review8Renew(f);
  vm.runInContext(source.match(/^function gcpPointName\(.+$/m)[0],f.context);
  const ws=f.context.gcpWorkspace('task'),sets=['A','B'].map(id=>({id,datasetId:'dataset'}));
  const point=(id,included)=>({id:id.toLowerCase(),setId:id,included});
  Object.assign(ws,{setId:'A',pointId:'a'});ws.pointCache.A=[point('A',true)];
  f.state.taskDetails.task.gcp={sets,pointsSetId:'A',points:ws.pointCache.A};
  let mounted,stored=true,reads=0;
  f.context.CSS={escape:s=>s};
  f.context.content.querySelector=s=>s==='[data-stored-gcp-sources]'?f.region:s.includes(`data-set-id="${ws.setId}"`)?mounted.checkbox:null;
  const mount=()=>{
    if(mounted)mounted.checkbox.isConnected=false;
    const attrs={},alert={},checkbox={dataset:{pointId:ws.setId.toLowerCase()},isConnected:true,
      setAttribute:(k,v)=>{attrs[k]=v;},closest:()=>({querySelector:()=>alert})};
    mounted={checkbox,attrs,alert};
    f.context.mountGcpInclusion({querySelector:s=>s==='.gcp-include-list'?null:{insertAdjacentHTML:(_where,html)=>{mounted.markup=html;}},querySelectorAll:()=>[checkbox]});
  };
  const assertReadOnly=()=>{assert.match(mounted.markup,/<input\b[^>]*\bdisabled>/);assert.equal(mounted.checkbox.onchange,undefined);};
  f.context.api=async(url,o={})=>{
    o.beforeDispatch?.()();
    if(o.method==='PATCH'){
      writes.push([o.headers['Idempotency-Key'],JSON.stringify(o.body),url]);trace.push('PATCH');
      if(retiredSuccess){
        if(writes.length===1){
          stored=o.body.included;
          if(retiredReplay)throw Error('lost original success reply');
        }
        const captured=point('A',stored);
        entered.resolve();await gate.promise;
        return {point:captured};
      }
      if(contested){
        if(mode!=='direct before commit')stored=false;
        entered.resolve();await gate.promise;
        if(mode==='direct before commit')stored=false;
        return {point:point('A',false)};
      }
      if(mode==='older marker observation'||writes.length===3)return {point:point('A',stored=o.body.included)};
      if(writes.length===1){
        if(mode==='changed eligible grant'||mode==='marker samples last'){entered.resolve();await gate.promise;}
        throw Error('lost original reply');
      }
      if(mode==='replacement failed read'||cachedRefusal){entered.resolve();await gate.promise;}
      if(cachedRefusal)throw Object.assign(Error('refused'),{status:400,code:'ERR_SQLITE_ERROR',serverResponse:true});
      stored=false;
      if(mode==='late supersession')throw Object.assign(Error('refused'),{status:409,code:'gcp_inclusion_superseded',serverResponse:true});
      return {point:point('A',false)};
    }
    const set=sets.find(s=>url.endsWith(`/gcp-sets/${s.id}`));
    if(!set)return {sets,images:[],correspondences:[],sources:[]};
    if(mode==='marker samples last'&&!o.beforeDispatch&&reads===0){readEntered.resolve();await readGate.promise;}
    const captured=set.id==='B'||stored;
    if(retiredSuccess&&!o.beforeDispatch)trace.push(`marker:${captured}`);
    if(o.beforeDispatch){reads++;trace.push(`GET:${captured}`);}
    if(mode==='direct inflight read'&&!o.beforeDispatch){readEntered.resolve();await readGate.promise;}
    if(mode==='replacement failed read'&&o.beforeDispatch&&reads===2)throw Error('final read unavailable');
    if(mode==='older marker observation'||(mode==='newer marker observation'&&o.beforeDispatch&&reads===2)){
      entered.resolve();await gate.promise;
    }
    return {set,points:[point(set.id,captured)]};
  };
  const toggle=value=>{mounted.checkbox.checked=value;return mounted.checkbox.onchange();};
  const live=()=>f.state.taskDetails.task.gcp.points[0].included;
  mount();
  if(mode==='older marker observation'){
    const read=f.context.refreshGcpWorkspace('task',false);await entered.promise;
    await toggle(false);assert.equal(mounted.checkbox.checked,false,'direct acknowledgement updates the view');
    gate.resolve();assert.equal((await read).status,'applied');
    assert.equal(live(),false);assert.equal(ws.pointCache.A[0].included,false);
    assert.equal(writes.length,1);assert.ok(writes[0][0]);assert.equal(writes[0][1],'{"included":false}');return;
  }
  const pending=toggle(false);
  if(retiredSuccess){
    await entered.promise;
    assert.equal(stored,false,'successful receipt already captured');
    const session=f.state.adminSession;
    f.context.renewSameSession({session:{...session,permissions:readOnly?session.permissions.filter(p=>p!=='viewer.gcp.write'):[...session.permissions,'viewer.projects.read']}});
    await tick();
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');mount();
    assert.equal(mounted.checkbox.checked,false);
    assert.equal(mounted.attrs['aria-busy'],'true');
    assert.equal(mounted.attrs['aria-disabled'],'true');
    if(readOnly)assertReadOnly();
    const heldTrace=retiredReplay?['PATCH','GET:false','PATCH','marker:false']:['PATCH','marker:false'];
    assert.deepEqual(trace,heldTrace);
    stored=true;gate.resolve();await pending;
    assert.deepEqual(trace,heldTrace,'retired handler must not dispatch a read or write');
    assert.equal(ws.includeScope.operations.size,0);
    assert.equal(mounted.attrs['aria-busy'],'false','PRODUCT: settled receipt clears busy on the mounted replacement');
    assert.equal(mounted.attrs['aria-disabled'],'false');
    assert.equal(mounted.checkbox.indeterminate,false);
    assert.ok(writes[0][0]);
    assert.deepEqual(writes[0].slice(1),['{"included":false}','/api/v1/datasets/dataset/gcp-sets/A/points/a/inclusion']);
    assert.deepEqual(writes,retiredReplay?[writes[0],writes[0]]:[writes[0]]);
    const assertQualified=()=>{
      assert.equal(mounted.checkbox.checked,false);
      if(readOnly)assertReadOnly();
      assert.equal(mounted.alert.hidden,false,'PRODUCT: retired terminal success visibly qualifies the held sample');
      assert.equal(mounted.alert.textContent,'The current Include setting could not be verified.','old outcome remains private');
    };
    assertQualified();mount();assertQualified();
    assert.deepEqual(trace,heldTrace,'remount preserves the warning without reading');
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');mount();
    assert.equal(mounted.checkbox.checked,true);
    assert.equal(mounted.alert.hidden,true,'fresh sample clears uncertainty');
    if(readOnly)assertReadOnly();
    assert.deepEqual(trace,[...heldTrace,'marker:true']);
    return;
  }
  if(mode==='cached refusal after grant change'){
    await entered.promise;
    const session=f.state.adminSession;
    f.context.renewSameSession({session:{...session,permissions:[...session.permissions,'viewer.projects.read']}});
    await tick();
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');mount();
    assert.equal(mounted.checkbox.checked,true);
    assert.equal(mounted.attrs['aria-disabled'],'true');
    stored=false;gate.resolve();await pending;
    assert.deepEqual(writes,[writes[0],writes[0]],'same route, key and raw body, with no replacement write');
    assert.deepEqual(trace,['PATCH','GET:true','PATCH'],'retired handler does not dispatch a settlement GET');
    assert.equal(ws.includeScope.operations.size,0,'definitive refusal settles the reservation');
    assert.equal(mounted.attrs['aria-disabled'],'false');
    const {checked}=mounted.checkbox,{textContent,hidden}=mounted.alert;
    assert.equal(checked,true,'retired refusal preserves the held marker sample');
    assert.equal(hidden,false);assert.match(textContent,/current.*could not be verified/i);
    assert.doesNotMatch(textContent,/refused/i,'old grant outcome remains private');
    mount();
    assert.equal(mounted.checkbox.checked,true);
    assert.equal(mounted.alert.hidden,false);assert.match(mounted.alert.textContent,/current.*could not be verified/i);
    assert.doesNotMatch(mounted.alert.textContent,/refused/i,'repaint does not expose the retired refusal');
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');mount();
    assert.equal(mounted.checkbox.checked,false);
    assert.equal(mounted.alert.hidden,true,'fresh non-overlapping read clears scoped uncertainty');
    return;
  }
  if(mode==='cached refusal'){
    await entered.promise;stored=false;gate.resolve();await pending;
    assert.deepEqual(writes,[writes[0],writes[0]],'same route, key and raw body');
    assert.equal(mounted.attrs['aria-disabled'],'false');
    assert.match(mounted.alert.textContent,/refused/i);
    assert.equal(mounted.checkbox.checked,false,'cached refusal must observe the intervening write after replay');
    assert.deepEqual(trace,['PATCH','GET:true','PATCH','GET:false']);return;
  }
  if(mode==='changed eligible grant'){
    await entered.promise;stored=false;
    const session=f.state.adminSession;
    f.context.renewSameSession({session:{...session,permissions:[...session.permissions,'viewer.projects.read']}});
    await tick();gate.resolve();await pending;
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');mount();
    assert.equal(mounted.checkbox.checked,false);
    assert.equal(mounted.attrs['aria-disabled'],'true');assert.equal(mounted.checkbox.indeterminate,true);
    await toggle(true);assert.equal(writes.length,1,'no replay or new PATCH after the grant changed');
    assert.match(mounted.alert.textContent,/unconfirmed.*blocked/i);assert.equal(mounted.alert.hidden,false);return;
  }
  if(mode==='marker samples last'){
    await entered.promise;
    const marker=f.context.refreshGcpWorkspace('task',false);await readEntered.promise;
    gate.resolve();await pending;
    assert.deepEqual(trace,['PATCH','GET:true','PATCH','GET:false']);
    stored=true;readGate.resolve();assert.equal((await marker).status,'applied');mount();
    assert.equal(mounted.attrs['aria-disabled'],'false','observational uncertainty is not a mutation lock');
    assert.match(mounted.alert.textContent,/current.*could not be verified/i);assert.equal(mounted.alert.hidden,false);
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');mount();
    assert.equal(mounted.checkbox.checked,true);
    assert.doesNotMatch(mounted.alert.textContent,/current.*could not be verified/i,'fresh non-overlapping read clears value uncertainty');
    assert.match(mounted.alert.textContent,/original request was recovered/i,'outcome remains separate');return;
  }
  if(contested){
    await entered.promise;
    if(mode!=='direct before commit'){assert.equal(stored,false);stored=true;}
    const read=f.context.refreshGcpWorkspace('task',false);
    if(mode==='direct inflight read')await readEntered.promise;
    else assert.equal((await read).status,'applied');
    assert.equal(live(),true);
    gate.resolve();await pending;
    assert.equal(live(),stored,'historical receipt must not own the observed value');
    assert.equal(ws.pointCache.A[0].included,stored);
    assert.equal(mounted.checkbox.checked,stored);
    readGate.resolve();assert.equal((await read).status,'applied');
    assert.equal(live(),stored);assert.equal(ws.pointCache.A[0].included,stored);
    assert.deepEqual(trace,['PATCH',`GET:${stored}`]);
    assert.equal(writes.length,1);assert.ok(writes[0][0]);assert.equal(writes[0][1],'{"included":false}');
    return;
  }
  if(mode==='replacement failed read'){
    await entered.promise;
    await f.context.changeGcpSet('task','B');mount();assert.equal(mounted.alert.hidden,true);
    await f.context.changeGcpSet('task','A');mount();assert.equal(mounted.attrs['aria-disabled'],'true');
  }
  if(mode==='newer marker observation'){
    await entered.promise;stored=true;
    assert.equal((await f.context.refreshGcpWorkspace('task',false)).status,'applied');
    assert.equal(live(),true);
  }
  gate.resolve();await pending;
  assert.equal(mounted.attrs['aria-disabled'],'false');assert.equal(ws.includeScope.operations.size,0);
  assert.ok(writes[0][0]);assert.deepEqual(writes,[writes[0],writes[0]]);assert.equal(writes[0][1],'{"included":false}');
  if(mode==='late supersession'){
    assert.match(mounted.alert.textContent,/not applied.*superseded/i);
    assert.equal(mounted.checkbox.checked,false,'typed refusal must not present the pre-replay GET as current');
    assert.deepEqual(trace,['PATCH','GET:true','PATCH','GET:false']);
    await toggle(true);assert.notEqual(writes[2][0],writes[0][0]);assert.equal(writes[2][1],'{"included":true}');
    assert.equal(mounted.checkbox.checked,true);
  }else if(mode==='replacement failed read'){
    assert.equal(mounted.alert.hidden,false,'replacement must display the current-value warning');
    assert.match(mounted.alert.textContent,/current.*could not be verified/i);
    await f.context.changeGcpSet('task','B');mount();assert.equal(mounted.alert.hidden,true,'different set must not show A’s warning');
  }else{
    assert.equal(live(),true,'older Include GET cannot overwrite the newer marker observation');
    assert.equal(ws.pointCache.A[0].included,true);assert.equal(mounted.checkbox.checked,true);
    assert.doesNotMatch(mounted.alert.textContent,/currently excluded/i);
    assert.match(mounted.alert.textContent,/current.*could not be verified/i,'overlap is uncertain even when the newer-started read has already painted');
  }
});

test('saved-mark Edit: declining preserves selection and draft without requests', async () => {
  const f = await savedEditFixture(); let prompts = 0;
  f.context.dialogs.confirm = async () => { prompts++; return false; };
  await f.edit();
  assert.equal(prompts, 1, 'Edit must use the same discard guard as point/set selection');
  for (const [key, value] of Object.entries(f.selection)) assert.equal(f.ws[key], value, key);
  assert.deepEqual([f.requests, f.imageReads, f.revoked], [[], [], []]);
});

test('saved-mark Edit: accepting selects the saved point and image in another set', async () => {
  const f = await savedEditFixture(); let prompts = 0;
  f.context.dialogs.confirm = async () => { prompts++; return true; };
  await f.edit();
  assert.equal(prompts, 1);
  assert.equal(f.ws.setId, 'B'); assert.equal(f.ws.pointId, f.mark.pointId);
  assert.equal(f.ws.editingId, f.mark.id); assert.equal(f.ws.activeImage?.id, f.mark.imageFileId);
  assert.equal(f.ws.draftPixel?.pixelX, f.mark.pixelX); assert.equal(f.ws.draftPixel?.pixelY, f.mark.pixelY);
  assert.equal(f.ws.imageUrl, 'blob:new'); assert.deepEqual(f.revoked, ['blob:old']);
  assert.deepEqual(f.imageReads, [['dataset', f.mark.imageFileId]]);
  assert.deepEqual(f.state.taskDetails.task.gcp.correspondences, f.marks, 'marks from both sets remain visible');
  assert.ok(f.requests.every(({ method }) => method === 'GET'));
});

test('saved-mark Edit: stale dialog cannot adopt a replacement correspondence', async () => {
  const f = await savedEditFixture(), dialog = deferred();
  f.context.dialogs.confirm = () => dialog.promise;
  const pending = f.edit();
  f.state.taskDetails.task.gcp.correspondences = [f.marks[0], { ...f.mark, imageFileId: 'replacement-image' }];
  dialog.resolve(true); await pending;
  for (const [key, value] of Object.entries(f.selection)) assert.equal(f.ws[key], value, key);
  assert.deepEqual([f.requests, f.imageReads, f.revoked], [[], [], []]);
});

test('saved-mark Edit: stale set lookup cannot adopt a newer draft', async () => {
  const f = await savedEditFixture(), lookup = deferred(), started = deferred();
  f.context.api = async (...args) => { started.resolve(); await lookup.promise; return f.api(...args); };
  const pending = f.edit(); await started.promise;
  const replacement = { pixelX: 31, pixelY: 32 }; f.ws.draftPixel = replacement;
  lookup.resolve(); await pending;
  for (const [key, value] of Object.entries({ ...f.selection, draftPixel: replacement })) assert.equal(f.ws[key], value, key);
  assert.equal(f.ws.pointCache.B, undefined, 'retired lookup must not populate the live cache');
  assert.deepEqual([f.imageReads, f.revoked], [[], []]);
});
async function acknowledgedReadFailure(f) {
  loadMarkerHandlers(f); reviewed(f);
  f.context.api = async (url, options) => {
    if (url.endsWith('/import-source')) { (await options.beforeDispatch())(); return { set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a' }] }; }
    if (url.endsWith('/A')) throw Error('initial A read failed');
    return { correspondences: [], images: [] };
  };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.equal(f.entry.attempt.result.set.id, 'A');
  assert.match(f.entry.attempt.error, /initial A read failed/);
}
test('Main review4: old acknowledgement is archived without publishing into replacement entry', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f);
  f.context.api = async (url, options) => {
    if (url.endsWith('/import-source')) { (await options.beforeDispatch())(); return gate.promise; }
    return url.includes('/gcp-sources') ? { sources: [{ fileId: 'opaque/id', importable: true }], nextCursor: null } : { sets: [] };
  };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); const oldAttempt = f.entry.attempt;
  f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); await tick();
  const replacement = vm.runInContext('storedGcpEntry', f.context); assert.notEqual(replacement, f.entry);
  const body = oldAttempt.body, key = oldAttempt.key;
  gate.resolve({ set: { id: 'old-ack', datasetId: 'dataset' }, points: [{ id: 'old-point', role: 'checkpoint' }] }); await pending;
  assert.equal(oldAttempt.result.set.id, 'old-ack'); assert.equal(oldAttempt.result.points[0].role, 'checkpoint');
  assert.equal(oldAttempt.body, body); assert.equal(oldAttempt.key, key);
  assert.equal(vm.runInContext('storedGcpReceipts.size', f.context), 1);
  assert.equal(replacement.sets.some(set => set.id === 'old-ack'), false, 'old receipt must not verify a set for a replacement entry');
  assert.equal(f.state.taskDetails.task.gcp.sets.some(set => set.id === 'old-ack'), false);
  assert.equal(f.context.gcpWorkspace('task').pointCache['old-ack'], undefined);
});
test('Main review4: older marker recovery cannot repaint newer units review', async () => {
  for (const reject of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred(); await acknowledgedReadFailure(f);
    const attempt = f.entry.attempt;
    f.context.api = async url => url.endsWith('/A') ? gate.promise : { correspondences: [], images: [] };
    let renders = 0, paints = 0; f.context.render = () => { renders++; };
    const originalPaint = f.context.paintStoredGcpSources; f.context.paintStoredGcpSources = (...args) => { paints++; return originalPaint(...args); };
    const retry = f.context.retryStoredGcpRead(f.entry); await tick();
    f.entry.rows[0].importable = false; f.entry.rows[0].errorCode = 'gcp_units_required';
    await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); f.entry.linearUnit = 'ftUS'; f.context.paintStoredGcpSources();
    const before = { renders, paints };
    if (reject) gate.reject(Error('old recovery failure')); else gate.resolve({ set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a' }] });
    await retry;
    assert.equal(renders, before.renders, 'stale recovery must not globally render over a newer review');
    assert.equal(paints, before.paints, 'stale recovery must not replace newer review controls');
    assert.match(attempt.error, /initial A read failed/, 'superseded recovery cannot clear the old error');
  }
});
test('Main review4: captured recovery target missing from list cannot fall back or discard draft', async () => {
  const f = await readyStoredFixture(); await acknowledgedReadFailure(f);
  const ws = f.context.gcpWorkspace('task'), image = { id: 'image' }, draft = { pixelX: 1, pixelY: 2 };
  Object.assign(ws, { setId: 'A', pointId: 'a', activeImage: image, draftPixel: draft });
  f.state.taskDetails.task.gcp.sets = [{ id: 'B', datasetId: 'dataset' }];
  f.context.paintStoredGcpSources();
  const reads = []; f.context.api = async url => { reads.push(url); return url.endsWith('/B') ? { set: { id: 'B' }, points: [{ id: 'b' }] } : { correspondences: [], images: [] }; };
  await f.context.retryStoredGcpRead(f.entry);
  assert.equal(ws.setId, 'A', 'read-only recovery cannot silently select B');
  assert.equal(ws.activeImage, image); assert.equal(ws.draftPixel, draft);
  assert.equal(reads.some(url => url.endsWith('/B')), false, 'cannot read a different target than the recovery action');
  assert.match(f.region.innerHTML, /data-action="stored-gcp-read"[^>]*disabled[^>]*title="[^"]*unavailable/);
});
test('Main review4: invalid cursor exposes both same-page retry and explicit restart', async () => {
  const f = await readyStoredFixture();
  f.context.api = async url => { if (url.includes('/gcp-sources')) throw Object.assign(Error('invalid cursor'), { code: 'invalid_cursor' }); return { sets: [] }; };
  await f.context.loadStoredGcpSources(f.entry);
  assert.match(f.region.innerHTML, /data-action="stored-gcp-restart"/);
  assert.match(f.region.innerHTML, /data-action="stored-gcp-more"/, 'retained failed page needs a real Retry action');
  const actions = ['stored-gcp-more', 'stored-gcp-restart'].map(action => ({ dataset: { action } }));
  f.context.bindStoredGcpSources({ querySelector: () => null, querySelectorAll: () => actions });
  const requests = []; f.context.api = async url => { requests.push(url); return url.includes('/gcp-sources') ? { sources: [], nextCursor: 'opaque+/=' } : { sets: [] }; };
  await actions[0].onclick();
  assert.equal(new URL(requests[0], 'https://test').searchParams.get('cursor'), 'opaque+/='); assert.equal(f.entry.rows.length, 1);
  requests.length = 0; await actions[1].onclick();
  assert.equal(new URL(requests[0], 'https://test').searchParams.has('cursor'), false);
});
test('Main review4: retired image settlement does not globally render over fresh review', async () => {
  const results = [];
  for (const reject of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred();
    vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
    vm.runInContext(source.slice(source.indexOf('async function openGcpImage('), source.indexOf('function configureGcpImage(')), f.context);
    const revoked = []; f.context.URL = { revokeObjectURL: url => revoked.push(url) }; f.context.queueMicrotask = () => {};
    const ws = f.context.gcpWorkspace('task'); ws.pointId = 'p';
    f.context.privateGcpImage = async () => gate.promise;
    let renders = 0; f.context.render = () => { renders++; };
    const pending = f.context.openGcpImage('task', 'old-image'); await tick();
    f.state.adminSession = { ...f.state.adminSession, id: 'replacement' }; f.context.hydrateExpandedTask(); await tick();
    const next = vm.runInContext('storedGcpEntry', f.context); next.rows[0].importable = false; next.rows[0].errorCode = 'gcp_units_required';
    await f.context.reviewStoredGcpSource(next, 'opaque/id'); const before = renders;
    if (reject) gate.reject(Error('old image failure')); else gate.resolve('blob:old');
    await pending; assert.equal(ws.imageLoading, false);
    if (!reject) assert.deepEqual(revoked, ['blob:old']);
    results.push(renders - before);
  }
  assert.deepEqual(results, [0, 0], 'both stale success and stale failure must preserve newer controls');
});

test('Main review3: old acknowledged read cannot block a newer confirmation',async()=>{
  const f=await readyStoredFixture(),gate=deferred();reviewed(f);let writes=0;
  f.context.api=async(url,options)=>{if(url.endsWith('/import-source')){(await options.beforeDispatch())();writes++;return {set:{id:'ack-'+writes,datasetId:'dataset'},points:[]};}return {fileId:'opaque/id',confirmationToken:'fresh'};};
  f.context.changeGcpSet=async()=>gate.promise;
  const old=f.context.confirmStoredGcpSource(f.entry);await tick();assert.ok(f.entry.attempt.result);
  const receipt=f.entry.attempt;
  await f.context.reviewStoredGcpSource(f.entry,'opaque/id');assert.equal(f.entry.review.preview.confirmationToken,'fresh');
  gate.resolve();await old;await f.context.confirmStoredGcpSource(f.entry);
  assert.equal(writes,2,'fresh reviewed confirmation must remain usable after old marker read settles');
  assert.equal(receipt.result.set.id,'ack-1','supersession does not discard the old acknowledgement');
});
test('Main review3: cancelled acknowledgement has no enabled no-op recovery',async()=>{
  const f=await readyStoredFixture(),gate=deferred();reviewed(f);let reads=0;
  const ws=f.context.gcpWorkspace('task');ws.setId='selected-old';
  f.context.api=async(url,options)=>{if(url.endsWith('/import-source')){(await options.beforeDispatch())();return gate.promise;}reads++;return {sets:[]};};
  f.context.refreshGcpWorkspace=async()=>{reads++;};
  const old=f.context.confirmStoredGcpSource(f.entry);await tick();f.context.cancelStoredGcpReview(f.entry);
  gate.resolve({set:{id:'ack-new',datasetId:'dataset'},points:[]});await old;
  const markup=f.region.innerHTML,button=markup.match(/<button[^>]*data-action="stored-gcp-read"[^>]*>/)?.[0];assert.ok(button,'receipt recovery must be represented');
  await f.context.retryStoredGcpRead(f.entry);
  assert.ok(/\bdisabled\b/.test(button)||reads>0,'enabled recovery must perform a read');assert.equal(ws.setId,'selected-old');
});
test('Main review3: session retirement settles an owned pending private image',async()=>{
  const f=await readyStoredFixture(),gate=deferred();
  vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0],f.context);
  vm.runInContext(source.slice(source.indexOf('async function openGcpImage('),source.indexOf('function configureGcpImage(')),f.context);
  const revoked=[];f.context.URL={revokeObjectURL:url=>revoked.push(url)};f.context.queueMicrotask=()=>{};
  const ws=f.context.gcpWorkspace('task');ws.pointId='point';
  f.context.privateGcpImage=async()=>gate.promise;
  const old=f.context.openGcpImage('task','image');await tick();assert.equal(ws.imageLoading,true);
  f.state.adminSession={...f.state.adminSession,id:'replacement'};f.context.hydrateExpandedTask();await tick();
  gate.resolve('blob:old');await old;assert.deepEqual(revoked,['blob:old']);
  assert.equal(ws.imageLoading,false,'retired owned request must not leave an eternal spinner');
});
test('Main review3: declined stored selection cannot overwrite newer metadata',async()=>{
  const f=await readyStoredFixture();
  vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('),source.indexOf('async function refreshGcpCandidates(')),f.context);
  const ws=f.context.gcpWorkspace('task');Object.assign(ws,{setId:'old',pointId:'point',activeImage:{id:'image'},draftPixel:{pixelX:1,pixelY:2}});
  const current={id:'next',datasetId:'dataset',name:'new metadata'},stale={id:'next',datasetId:'dataset',name:'stale metadata'};
  f.state.taskDetails.task.gcp.sets=[{id:'old'},current];f.entry.rows=[{fileId:'file',importedSetId:'next'}];f.entry.sets=[stale];
  f.context.dialogs.confirm=async()=>false;f.context.refreshGcpWorkspace=async()=>{throw Error('declined selection must not read');};
  await f.context.selectStoredGcpSet(f.entry,'file');assert.equal(ws.setId,'old');
  assert.equal(f.state.taskDetails.task.gcp.sets.find(x=>x.id==='next'),current,'declined selection must retain newer metadata object');
});
test('Main review3: unit-required preview renders its failure',async()=>{
  const f=await readyStoredFixture();Object.assign(f.entry.rows[0],{importable:false,errorCode:'gcp_units_required'});
  await f.context.reviewStoredGcpSource(f.entry,'opaque/id');
  f.context.api=async()=>{throw Error('deliberate preview failure');};
  await f.context.previewStoredGcpSource(f.entry,'ftUS');assert.equal(f.entry.reviewError,'deliberate preview failure');
  assert.match(f.region.innerHTML,/deliberate preview failure/,'unit form must not hide preview failure');
});

test('stored GCP retired image failure settles only its own active request', async () => {
  for (const replaceImage of [false, true]) {
    const f = await readyStoredFixture(), old = deferred(), fresh = deferred();
    vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
    vm.runInContext(source.slice(source.indexOf('async function openGcpImage('), source.indexOf('function configureGcpImage(')), f.context);
    f.context.URL = { revokeObjectURL() {} }; f.context.queueMicrotask = () => {};
    const ws = f.context.gcpWorkspace('task'); ws.pointId = 'point';
    f.context.privateGcpImage = async (_dataset, image) => image === 'old' ? old.promise : fresh.promise;
    const pending = f.context.openGcpImage('task', 'old'); await tick();
    f.state.adminSession = { ...f.state.adminSession, id: 'replacement' }; f.context.hydrateExpandedTask(); await tick();
    const replacement = replaceImage ? f.context.openGcpImage('task', 'fresh') : null;
    old.reject(Error('retired failure')); await pending;
    assert.equal(ws.imageLoading, replaceImage);
    if (replaceImage) { assert.equal(ws.activeImage.id, 'fresh'); fresh.resolve('blob:fresh'); await replacement; assert.equal(ws.imageUrl, 'blob:fresh'); }
  }
});

test('stored GCP verified selection preserves newer metadata and adds absent sets only after authorization', async () => {
  for (const mode of ['existing', 'absent', 'declined', 'revoked']) {
    const f = await readyStoredFixture(), gate = deferred();
    vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
    const ws = f.context.gcpWorkspace('task'); Object.assign(ws, { setId: 'old', pointId: 'p', activeImage: { id: 'i' }, draftPixel: { pixelX: 1, pixelY: 2 } });
    const current = { id: 'next', datasetId: 'dataset', name: 'new metadata' }, stale = { ...current, name: 'stale metadata' };
    const list = [{ id: 'old' }, ...(mode === 'existing' ? [current] : [])];
    f.state.taskDetails.task.gcp.sets = list; f.entry.rows = [{ fileId: 'file', importedSetId: 'next' }]; f.entry.sets = [stale];
    f.context.dialogs.confirm = async () => gate.promise; let reads = 0;
    f.context.refreshGcpWorkspace = async () => { reads++; };
    const pending = f.context.selectStoredGcpSet(f.entry, 'file'); await tick();
    assert.equal(f.state.taskDetails.task.gcp.sets, list, 'no mutation before the dialog resolves');
    if (mode === 'revoked') f.state.adminSession.permissions = [];
    gate.resolve(mode !== 'declined'); await pending;
    const allowed = ['existing', 'absent'].includes(mode);
    assert.equal(ws.setId, allowed ? 'next' : 'old'); assert.equal(reads, allowed ? 1 : 0);
    if (mode === 'existing') assert.equal(f.state.taskDetails.task.gcp.sets.find(set => set.id === 'next'), current);
    if (mode === 'absent') assert.equal(f.state.taskDetails.task.gcp.sets.find(set => set.id === 'next'), stale);
    if (!allowed) { assert.equal(f.state.taskDetails.task.gcp.sets, list); assert.equal(ws.draftPixel.pixelX, 1); }
  }
});

test('stored GCP declared-unit errors escape text and retain the explicit declaration for fresh review', async () => {
  const f = await readyStoredFixture(); Object.assign(f.entry.rows[0], { importable: false, errorCode: 'gcp_units_required' });
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  f.context.api = async () => { throw Error('<preview failed>'); };
  await f.context.previewStoredGcpSource(f.entry, 'ftUS');
  assert.match(f.region.innerHTML, /&lt;preview failed&gt;/); assert.doesNotMatch(f.region.innerHTML, /<preview failed>/);
  assert.match(f.region.innerHTML, /value="ftUS" selected/);
  f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'declared' });
  await f.context.previewStoredGcpSource(f.entry, 'ftUS');
  f.context.api = async (_url, options) => { (await options.beforeDispatch())(); throw Object.assign(Error('<stale token>'), { serverResponse: true, status: 409, code: 'gcp_source_changed' }); };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.match(f.region.innerHTML, /&lt;stale token&gt;/); assert.match(f.region.innerHTML, /value="ftUS" selected/);
  assert.equal(f.entry.attempt, null); assert.doesNotMatch(f.region.innerHTML, /stored-gcp-confirm/);
});

function review2Transport(f, overrides = {}) {
  Object.assign(f.context, { workspaceRecovery: { wait: async () => {}, isPaused: () => false }, workspaceRenewal: null,
    responseError: (message, status) => Object.assign(Error(message), { status }),
    clearWorkspaceAuthorization() { throw Error('unexpected authorization clearing'); }, ...overrides });
  vm.runInContext(source.slice(source.indexOf('async function workspaceFetch('), source.indexOf('async function mutate(')), f.context);
}
for(const code of ['gcp_source_changed','gcp_preview_confirmation_required'])for(const retired of [false,true])for(const lost of [false,true])test(`Main review9: transport refusal ${code}; retired ${retired}; prior loss ${lost}`,async()=>{
 const f=await readyStoredFixture(),gate=deferred();reviewed(f);const calls=[];
 review2Transport(f,{fetch:async(url,init)=>{
  if(!url.endsWith('/import-source'))return {ok:true,status:200,json:async()=>({sources:[{fileId:'opaque/id',importable:true}],sets:[],nextCursor:null})};
  calls.push({body:init.body,key:init.headers['Idempotency-Key']});
  if(lost&&calls.length===1)throw new TypeError('lost first reply');
  await gate.promise;return {ok:false,status:409,json:async()=>({code,message:'definitive source refusal'})};
 }});
 let pending=f.context.confirmStoredGcpSource(f.entry);await tick();
 if(lost){await pending;pending=f.context.confirmStoredGcpSource(f.entry,true);await tick();}
 const attempt=f.entry.attempt;let destination=f.entry;
 if(retired){f.context.retireStoredGcpEntry();f.context.syncStoredGcpEntry();await tick();destination=vm.runInContext('storedGcpEntry',f.context);assert.notEqual(destination,f.entry);}
 gate.resolve();await pending;
 assert.equal(calls.length,lost?2:1);
 if(lost){assert.deepEqual(calls[0],calls[1]);assert.equal(destination.attempt,attempt,'unknown first write must stay reserved');}
 else{
  assert.equal(destination.attempt,null,'definitive first send releases its exact reservation');
  assert.equal(destination.review??null,null);await f.context.confirmStoredGcpSource(destination);assert.equal(calls.length,1,'fresh review and separate Confirm are required');
  if(retired)assert.doesNotMatch(f.region.innerHTML,/definitive source refusal|stored-gcp-retry|Import acknowledged/);
  assert.match(f.region.innerHTML,/stored-gcp-review/,'available controls return without receipt authority');
 }
});
test('Main review2: cancelled zero-dispatch renewal refusal releases attempt', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  review2Transport(f, { workspaceRenewal: { expiresAtMs: 0, waitForRenewal: () => gate.promise }, fetch: async () => { dispatched++; throw Error('unexpected fetch'); } });
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); f.context.cancelStoredGcpReview(f.entry); gate.resolve(false); await pending;
  assert.equal(dispatched, 0); assert.equal(f.entry.attempt, null, 'known undispatched cancellation must not block fresh review');
  f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'fresh' });
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); assert.equal(f.entry.review.preview.confirmationToken, 'fresh');
});
test('Main review2: returning page drops shared cancelled zero-dispatch attempt', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (url, options) => {
    if (url.endsWith('/import-source')) { await gate.promise; (await options.beforeDispatch())(); dispatched++; return {}; }
    return { sources: [{ fileId: 'opaque/id', importable: true }], sets: [], nextCursor: null };
  };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); await tick();
  const next = vm.runInContext('storedGcpEntry', f.context); assert.notEqual(next, f.entry);
  gate.resolve(); await pending; assert.equal(dispatched, 0); assert.equal(next.attempt, null, 'new page must not retain released shared attempt');
});
test('Main review2: late acknowledgement after cancel retains receipt without selection', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let selections = 0;
  f.context.api = async (_url, options) => { (await options.beforeDispatch())(); return gate.promise; };
  f.context.changeGcpSet = async () => { selections++; };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); assert.ok(f.entry.attempt.dispatched);
  assert.match(f.region.innerHTML, /stored-gcp-cancel/, 'pending request has a reachable Cancel control');
  f.context.cancelStoredGcpReview(f.entry); gate.resolve({ set: { id: 'ack', datasetId: 'dataset' }, points: [] }); await pending;
  assert.ok(f.entry.attempt.result); assert.equal(selections, 0, 'cancelled review cannot change selected set from a late ack');
});
test('Main review2: malformed HTTP refusal cannot forget earlier lost-write identity', async () => {
  const f = await readyStoredFixture(); reviewed(f); let calls = 0;
  review2Transport(f, { fetch: async () => { calls++; if (calls === 1) throw new TypeError('lost acknowledgement'); return { status: 400, ok: false, json: async () => { throw new SyntaxError('malformed body'); } }; } });
  await f.context.confirmStoredGcpSource(f.entry); const original = f.entry.attempt; assert.ok(original?.dispatched);
  await f.context.confirmStoredGcpSource(f.entry, true); assert.equal(calls, 2); assert.equal(f.entry.attempt, original, 'a later unreceipted refusal does not resolve the earlier dispatch');
});
test('Main review2: old-session discovery is not adopted after replacement', async () => {
  const f = await readyStoredFixture(), gate = deferred(); f.context.api = async () => gate.promise;
  const pending = f.context.loadStoredGcpSources(f.entry); await tick(); f.state.adminSession = { ...f.state.adminSession, id: 'replacement' };
  gate.resolve({ sources: [{ fileId: 'old-session', importable: true }], sets: [{ id: 'old-set', datasetId: 'dataset' }], nextCursor: null }); await pending;
  assert.equal(f.entry.rows.some(row => row.fileId === 'old-session'), false, 'replacement session must not adopt previous session discovery');
});
test('Main review2: rejected old-session preview settles its loading state', async () => {
  const f = await readyStoredFixture(), gate = deferred(); f.context.api = async () => gate.promise;
  const pending = f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); await tick(); assert.equal(f.entry.previewLoading, true);
  f.state.adminSession = { ...f.state.adminSession, id: 'replacement' }; gate.resolve({ fileId: 'opaque/id', confirmationToken: 'old-token' }); await pending;
  assert.equal(f.entry.review, null); assert.equal(f.entry.previewLoading, false, 'discarded preview must not leave an infinite busy state');
});

test('stored GCP old undispatched settlement preserves newer same-entry review', async () => {
  for (const outcome of ['guard', 'refusal']) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let sends = 0;
    f.context.api = async (_url, options) => {
      await gate.promise;
      if (outcome === 'refusal') throw Error('Renewal refused before dispatch');
      (await options.beforeDispatch())(); sends++; return {};
    };
    const pending = f.context.confirmStoredGcpSource(f.entry); await tick();
    f.context.cancelStoredGcpReview(f.entry);
    assert.equal(f.entry.attempt, null, 'Cancel releases the known-undispatched slot');
    f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'fresh-review' });
    await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
    const fresh = f.entry.review; assert.ok(fresh);
    gate.resolve(); await pending;
    assert.equal(sends, 0);
    assert.equal(f.entry.review, fresh, 'old zero-dispatch settlement must not clear a newer same-entry review');
    assert.equal(f.entry.reviewError, null, 'old failure must not attach to the newer review');
    assert.equal(f.entry.attempt, null);
  }
});

test('stored GCP old settlement preserves newer same-entry in-flight confirmation', async () => {
  const f = await readyStoredFixture(), old = deferred(), fresh = deferred(); reviewed(f); let sends = 0;
  f.context.api = async (_url, options) => { await old.promise; (await options.beforeDispatch())(); sends++; return {}; };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick();
  f.context.cancelStoredGcpReview(f.entry);
  f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'fresh-review' });
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  const review = f.entry.review;
  f.context.api = async (_url, options) => { await fresh.promise; (await options.beforeDispatch())(); sends++; throw new TypeError('lost reply'); };
  const confirming = f.context.confirmStoredGcpSource(f.entry); await tick();
  const replacement = f.entry.attempt, body = replacement.body, key = replacement.key;
  old.resolve(); await pending;
  assert.equal(sends, 0);
  assert.equal(f.entry.attempt, replacement, 'old release must preserve the exact replacement slot');
  assert.equal(replacement.pending, true);
  assert.equal(f.entry.review, review, 'old finally must preserve the replacement dispatch guard review');
  assert.equal(f.entry.reviewError, null);
  fresh.resolve(); await confirming;
  assert.equal(sends, 1, 'new confirmation remains dispatchable');
  assert.equal(f.entry.attempt, replacement);
  assert.equal(replacement.body, body); assert.equal(replacement.key, key);
  assert.equal(replacement.uncertain, true);
});

test('stored GCP cancelled renewal settlement cannot delete a replacement map slot', async () => {
  const f = await readyStoredFixture(), old = deferred(), fresh = deferred(); reviewed(f); let calls = 0;
  review2Transport(f, { workspaceRenewal: { expiresAtMs: 0, waitForRenewal: () => (++calls === 1 ? old.promise : fresh.promise) }, fetch: async () => { throw Error('no dispatch allowed'); } });
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick();
  f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); await tick();
  const next = vm.runInContext('storedGcpEntry', f.context); f.entry = next; reviewed(f);
  const replacement = f.context.confirmStoredGcpSource(next); await tick(); const attempt = next.attempt;
  assert.ok(attempt); old.resolve(false); await pending; assert.equal(next.attempt, attempt);
  f.context.cancelStoredGcpReview(next); fresh.resolve(false); await replacement; assert.equal(next.attempt, null);
});

test('stored GCP uncertain writes retain exact identity across typed stale refusals and session replacement', async () => {
  const f = await readyStoredFixture(); reviewed(f); const sent = [];
  f.context.api = async (_url, options) => { (await options.beforeDispatch())(); sent.push([JSON.stringify(options.body), options.headers['Idempotency-Key']]); throw new TypeError('lost'); };
  await f.context.confirmStoredGcpSource(f.entry); const original = f.entry.attempt;
  for (const code of ['gcp_preview_confirmation_required', 'gcp_source_changed', 'gcp_source_preview_stale', 'idempotency_conflict', 'idempotency_in_progress']) {
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); sent.push([JSON.stringify(options.body), options.headers['Idempotency-Key']]); throw Object.assign(Error(code), { status: 409, code, serverResponse: true }); };
    await f.context.confirmStoredGcpSource(f.entry, true); assert.equal(f.entry.attempt, original); assert.equal(f.entry.review, null);
    assert.doesNotMatch(f.region.innerHTML, /stored-gcp-confirm/);
  }
  assert.ok(sent.every(([body, key]) => body === original.body && key === original.key));
  f.state.adminSession = { ...f.state.adminSession, id: 'replacement' }; f.context.hydrateExpandedTask(); await tick();
  assert.doesNotMatch(f.region.innerHTML, /data-action="stored-gcp-retry"/);
});

test('stored GCP late receipt survives new entry and selection A to B to A without overwriting edits', async () => {
  for (const mode of ['entry', 'selection']) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f);
    vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
    f.context.refreshGcpWorkspace = async () => ({ status: 'applied' });
    const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'A';
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); return gate.promise; };
    const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); const attempt = f.entry.attempt;
    if (mode === 'entry') { f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); }
    else { await f.context.changeGcpSet('task', 'B'); await f.context.changeGcpSet('task', 'A'); }
    f.state.taskDetails.task.gcp.sets = [{ id: 'ack', datasetId: 'dataset', displayName: 'new server edit' }]; workspace.pointCache.ack = [{ id: 'edited', role: 'checkpoint' }];
    gate.resolve({ set: { id: 'ack', datasetId: 'dataset', displayName: 'old receipt' }, points: [{ id: 'c', role: 'control' }, { id: 'k', role: 'checkpoint' }] }); await pending;
    assert.equal(attempt.result.points[1].role, 'checkpoint'); assert.equal(workspace.setId, 'A');
    assert.equal(f.state.taskDetails.task.gcp.sets[0].displayName, 'new server edit'); assert.equal(workspace.pointCache.ack[0].id, 'edited');
  }
});

test('stored GCP source reads have session and loading ownership in either settlement order', async () => {
  for (const kind of ['discovery', 'preview']) for (const oldFirst of [true, false]) {
    const f = await readyStoredFixture(), old = deferred(), fresh = deferred();
    f.context.api = async () => old.promise;
    const pending = kind === 'discovery' ? f.context.loadStoredGcpSources(f.entry) : f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
    await tick(); f.state.adminSession = { ...f.state.adminSession, id: 'replacement' };
    f.context.api = async url => url.endsWith('import-source-preview') ? fresh.promise : { sources: [{ fileId: 'opaque/id', importable: true }], sets: [], nextCursor: null };
    f.context.hydrateExpandedTask(); await tick(); const next = vm.runInContext('storedGcpEntry', f.context); assert.notEqual(next, f.entry);
    const preview = f.context.reviewStoredGcpSource(next, 'opaque/id'); await tick();
    const settleOld = async () => { old.resolve({ fileId: 'opaque/id', confirmationToken: 'old-token', sources: [{ fileId: 'old' }], sets: [{ id: 'old-set' }], nextCursor: null }); await pending; };
    if (oldFirst) { await settleOld(); assert.equal(next.previewLoading, true); }
    fresh.resolve({ fileId: 'opaque/id', confirmationToken: 'fresh-token' }); await preview;
    if (!oldFirst) await settleOld();
    assert.equal(next.previewLoading, false); assert.equal(next.review.preview.confirmationToken, 'fresh-token'); assert.doesNotMatch(f.region.innerHTML, /old-token|old-set/);
  }
});

test('stored GCP completed preview and grant loss invalidate visible confirmation, renewal preserves it', async () => {
  for (const mode of ['replacement', 'revoked', 'renewal']) {
    const f = await readyStoredFixture(); f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'token' });
    await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
    f.state.adminSession = { ...f.state.adminSession, ...(mode === 'replacement' ? { id: 'replacement' } : {}), ...(mode === 'revoked' ? { permissions: ['viewer.gcp.read'] } : {}) };
    f.context.syncStoredGcpEntry(); f.context.paintStoredGcpSources();
    if (mode === 'renewal') assert.match(f.region.innerHTML, /stored-gcp-confirm/);
    else { assert.equal(f.entry.review, null); assert.doesNotMatch(f.region.innerHTML, /stored-gcp-confirm/); }
  }
});

test('stored GCP target recovery ignores superseded read success and error, clears only applied A', async () => {
  for (const reject of [false, true]) {
    const f = await readyStoredFixture(); reviewed(f);
    vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), f.context);
    let failA = true, writes = 0; const gate = deferred();
    f.context.api = async (url, options) => {
      if (url.endsWith('import-source')) { (await options.beforeDispatch())(); writes++; return { set: { id: 'A', datasetId: 'dataset' }, points: [{ id: 'a', role: 'control' }] }; }
      if (url.endsWith('/A')) { if (failA) throw Error('A failed'); return gate.promise; }
      if (url.endsWith('/B')) return { set: { id: 'B' }, points: [{ id: 'b' }] };
      return { correspondences: [], images: [] };
    };
    await f.context.confirmStoredGcpSource(f.entry); const attempt = f.entry.attempt; assert.match(attempt.error, /A failed/);
    f.state.taskDetails.task.gcp.sets.push({ id: 'B', datasetId: 'dataset' }); failA = false;
    const retry = f.context.retryStoredGcpRead(f.entry); await tick(); await f.context.changeGcpSet('task', 'B');
    assert.match(f.region.innerHTML, /data-action="stored-gcp-read"[^>]*disabled/);
    if (reject) gate.reject(Error('old A rejection')); else gate.resolve({ set: { id: 'A' }, points: [{ id: 'a' }] });
    await retry; assert.equal(f.context.gcpWorkspace('task').setId, 'B'); assert.equal(f.state.taskDetails.task.gcp.points[0].id, 'b'); assert.match(attempt.error, /A failed/);
    f.context.api = async url => url.endsWith('/A') ? { set: { id: 'A' }, points: [{ id: 'a' }] } : { correspondences: [], images: [] };
    await f.context.changeGcpSet('task', 'A'); assert.equal(attempt.error, null); assert.equal(writes, 1);
  }
});

test('stored GCP image and draft round trips invalidate receipt selection authority', async () => {
  for (const mode of ['image', 'draft']) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let selections = 0;
    vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
    vm.runInContext(source.match(/^function setGcpDraft\(.+$/m)[0], f.context); f.context.positionGcpMarker = () => {};
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); return gate.promise; };
    f.context.changeGcpSet = async () => { selections++; };
    const pending = f.context.confirmStoredGcpSource(f.entry); await tick();
    const workspace = f.context.gcpWorkspace('task');
    if (mode === 'image') { workspace.activeImage = { id: 'new' }; f.context.releaseGcpImage(workspace); }
    else { f.context.setGcpDraft('task', 1, 2); f.context.setGcpDraft('task', NaN, NaN); }
    gate.resolve({ set: { id: 'ack', datasetId: 'dataset' }, points: [] }); await pending;
    assert.equal(selections, 0, mode); assert.ok(f.entry.attempt.result);
  }
});

test('stored GCP acknowledgement rechecks cancellation after the unsaved-mark dialog', async () => {
  const f = await readyStoredFixture(), dialog = deferred(); reviewed(f);
  vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'p'; workspace.activeImage = { id: 'i' }; workspace.draftPixel = { pixelX: 1, pixelY: 2 };
  f.context.dialogs.confirm = async () => dialog.promise; let reads = 0; f.context.refreshGcpWorkspace = async () => { reads++; };
  f.context.api = async (_url, options) => { (await options.beforeDispatch())(); return { set: { id: 'ack', datasetId: 'dataset' }, points: [] }; };
  const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); f.context.cancelStoredGcpReview(f.entry); dialog.resolve(true); await pending;
  assert.equal(workspace.setId, 'old'); assert.equal(workspace.activeImage.id, 'i'); assert.equal(workspace.draftPixel.pixelX, 1); assert.equal(reads, 0);
});

test('stored GCP cancellation during asynchronous renewal prevents dispatch', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (_url, options) => { await gate.promise; (await options.beforeDispatch())(); dispatched++; throw new TypeError('lost'); };
  const pending = f.context.confirmStoredGcpSource(f.entry);
  f.context.cancelStoredGcpReview(f.entry); gate.resolve(); await pending;
  assert.equal(dispatched, 0, 'cancelled review must send no import after renewal');
});

test('stored GCP source pages retain rows and opaque cursor on failure, deduplicate IDs, and explicitly restart invalid cursor', async () => {
  const f = await readyStoredFixture(); let fail = true;
  f.context.api = async (url) => {
    if (!url.includes('gcp-sources')) return { sets: [] };
    f.requests.push({ url });
    if (fail) throw Object.assign(Error('<failed page>'), { code: 'invalid_cursor' });
    return { sources: [{ fileId: 'opaque/id', name: 'same ID updated', importable: true }, { fileId: 'second', name: 'same ID updated', importable: true }], nextCursor: null };
  };
  await f.context.loadStoredGcpSources(f.entry);
  assert.equal(new URL(f.requests.at(-1).url, 'https://test').searchParams.get('cursor'), 'opaque+/=');
  assert.equal(f.entry.rows.length, 1); assert.equal(f.entry.cursor, 'opaque+/=');
  assert.match(f.region.innerHTML, /Restart source list/); assert.match(f.region.innerHTML, /&lt;failed page&gt;/);
  fail = false; await f.context.loadStoredGcpSources(f.entry);
  assert.equal(f.entry.rows.length, 2); assert.equal(f.entry.rows[0].name, 'same ID updated');
  await f.context.loadStoredGcpSources(f.entry, true);
  assert.equal(new URL(f.requests.at(-1).url, 'https://test').searchParams.has('cursor'), false);
});

test('stored GCP blocked contexts never discover sources, but draft task is allowed', async () => {
  for (const change of [f => f.state.projects[0].status = 'archived', f => f.task.status = 'archived', f => f.state.datasets[0].status = 'draft', f => f.state.datasets[0].projectId = 'other', f => f.state.adminSession.permissions = [], f => f.state.taskPage = 'settings']) {
    const f = storedFixture(); change(f); f.context.hydrateExpandedTask(); await tick(); assert.equal(f.requests.length, 0);
  }
  const f = await readyStoredFixture(); assert.equal(f.requests.length, 2);
});

test('stored GCP stale preview and A to B to A responses cannot adopt old reviews or discovery', async () => {
  const f = await readyStoredFixture(), gate = deferred();
  f.context.api = async () => gate.promise;
  const pending = f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); const next = vm.runInContext('storedGcpEntry', f.context);
  gate.resolve({ fileId: 'opaque/id', confirmationToken: 'stale', sources: [], sets: [], nextCursor: null }); await pending; await tick();
  assert.equal(f.entry.review, null); assert.equal(next.review, undefined); assert.equal(f.entry.controller.signal.aborted, true);
});

test('stored GCP rows escape remote text and verify imported set ownership before read-only selection', async () => {
  const f = await readyStoredFixture(); f.state.adminSession.permissions = ['viewer.gcp.read'];
  f.entry.rows = [
    { fileId: 'imported', name: '<imported>', importedSetId: 'set', error: '<broken>', errorCode: 'invalid_gcp_input' },
    { fileId: 'units', name: '<units>', errorCode: 'gcp_units_required' },
    { fileId: 'bad', name: '<bad>', error: '<missing>' }, { fileId: 'unknown', name: '<unsupported>' },
  ];
  f.entry.sets = [{ id: 'set', datasetId: 'other' }]; f.context.paintStoredGcpSources(f.entry);
  assert.doesNotMatch(f.region.innerHTML, /stored-gcp-select|stored-gcp-review/);
  f.entry.sets = [{ id: 'set', datasetId: 'dataset' }]; f.context.paintStoredGcpSources(f.entry);
  assert.match(f.region.innerHTML, /stored-gcp-select/);
  for (const state of ['Imported','Units required','Unavailable','Unsupported']) assert.match(f.region.innerHTML, new RegExp(state));
  assert.doesNotMatch(f.region.innerHTML, /<imported>|<broken>|<units>|<missing>/);
});

test('stored GCP dispatch guard accepts same-session renewal but rejects replacement sessions and revoked grants', async () => {
  for (const mode of ['renewal', 'replacement', 'revoked']) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
    f.context.api = async (_url, options) => { await gate.promise; (await options.beforeDispatch())(); dispatched++; throw new TypeError('lost'); };
    const pending = f.context.confirmStoredGcpSource(f.entry);
    f.state.adminSession = { ...f.state.adminSession, ...(mode === 'replacement' ? { id: 'other-session' } : {}), ...(mode === 'revoked' ? { permissions: ['viewer.gcp.read'] } : {}), displayUnits: 'metric' };
    gate.resolve(); await pending; assert.equal(dispatched, mode === 'renewal' ? 1 : 0, mode);
    if (mode === 'renewal') assert.ok(f.entry.attempt, 'ambiguous dispatched outcome is retained');
    else {
      assert.equal(f.entry.attempt, null, 'known zero dispatch releases the attempt');
      f.state.adminSession.permissions = ['viewer.gcp.read', 'viewer.gcp.write'];
      f.context.api = async () => ({ sources: [{ fileId: 'opaque/id', importable: true }], sets: [], nextCursor: null });
      f.context.hydrateExpandedTask(); await tick(); f.entry = vm.runInContext('storedGcpEntry', f.context);
      f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'usable-fresh-review' });
      await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
      assert.equal(f.entry.review.preview.confirmationToken, 'usable-fresh-review');
    }
  }
});

test('stored GCP acknowledged points survive related read failure and a newer draft prevents auto-selection', async () => {
  for (const newer of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let selections = 0;
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); return gate.promise; };
    f.context.changeGcpSet = async () => { selections++; throw Error('related read failed'); };
    const pending = f.context.confirmStoredGcpSource(f.entry);
    if (newer) f.context.gcpWorkspace('task').draftPixel = { pixelX: 99, pixelY: 88 };
    gate.resolve({ set: { id: 'ack', datasetId: 'dataset' }, points: [{ id: 'c', role: 'control' }, { id: 'k', role: 'checkpoint' }] }); await pending;
    assert.equal(selections, newer ? 0 : 1); assert.equal(f.entry.attempt.result.points[1].role, 'checkpoint');
    assert.equal(f.state.taskDetails.task.gcp.sets[0].id, 'ack');
    assert.equal(f.context.gcpWorkspace('task').pointCache.ack[1].role, 'checkpoint');
    assert.match(f.region.innerHTML, /Refresh set list/); assert.doesNotMatch(f.region.innerHTML, /Retry same import/);
  }
});

test('stored GCP selection refresh cannot restore superseded points or a late private image', async () => {
  const f = await readyStoredFixture(), oldRead = deferred(), imageRead = deferred();
  vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  vm.runInContext(source.slice(source.indexOf('async function openGcpImage('), source.indexOf('function configureGcpImage(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'one';
  f.state.taskDetails.task.gcp.sets = [{ id: 'one' }, { id: 'two' }];
  f.context.api = async url => url.endsWith('/one') ? oldRead.promise : url.endsWith('/two') ? { set: { id: 'two' }, points: [{ id: 'two-point' }] } : { correspondences: [], images: [] };
  const old = f.context.refreshGcpWorkspace('task');
  await f.context.changeGcpSet('task', 'two');
  oldRead.resolve({ set: { id: 'one' }, points: [{ id: 'one-point' }] }); await old;
  assert.equal(workspace.pointId, 'two-point', 'late set response must not restore old points');
  const revoked = []; f.context.URL = { revokeObjectURL: url => revoked.push(url) }; f.context.queueMicrotask = () => {};
  f.context.privateGcpImage = async () => imageRead.promise;
  const oldImage = f.context.openGcpImage('task', 'old-image');
  await f.context.changeGcpPoint('task', 'newer-point');
  imageRead.resolve('blob:late'); await oldImage;
  assert.notEqual(workspace.imageUrl, 'blob:late'); assert.deepEqual(revoked, ['blob:late']);
});

test('stored GCP acknowledged import permits a fresh review but never repeats an unresolved write', async () => {
  const f = await readyStoredFixture(); reviewed(f);
  f.context.changeGcpSet = async () => {};
  f.context.api = async url => url.endsWith('import-source') ? { set: { id: 'ack', datasetId: 'dataset' }, points: [] } : { fileId: 'opaque/id', confirmationToken: 'fresh' };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.ok(f.entry.attempt.result);
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  assert.equal(f.entry.review.preview.confirmationToken, 'fresh', 'acknowledged import allows another distinct review');
  assert.equal(f.entry.attempt, null);
});

test('Main custody: cancellation blocks a renewed retry after an initial rejected dispatch', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (_url, options) => {
    (await options.beforeDispatch())(); dispatched++;
    await gate.promise;
    (await options.beforeDispatch())(); dispatched++;
    return { set: { id: 'ack', datasetId: 'dataset' }, points: [] };
  };
  const pending = f.context.confirmStoredGcpSource(f.entry);
  await tick(); assert.equal(dispatched, 1, 'first dispatch is established before cancellation');
  f.context.cancelStoredGcpReview(f.entry); gate.resolve(); await pending;
  assert.equal(dispatched, 1, 'cancelled confirmation must not resend after asynchronous renewal');
  assert.ok(f.entry.attempt.dispatched, 'unknown first outcome retains request identity');
});

test('Main custody: cancellation before any dispatch permits a fresh explicit review', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (_url, options) => { await gate.promise; (await options.beforeDispatch())(); dispatched++; throw new TypeError('lost'); };
  const pending = f.context.confirmStoredGcpSource(f.entry);
  f.context.cancelStoredGcpReview(f.entry); gate.resolve(); await pending; assert.equal(dispatched, 0);
  let previews = 0;
  f.context.api = async () => { previews++; return { fileId: 'opaque/id', confirmationToken: 'fresh' }; };
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  assert.equal(previews, 1, 'a definitely undispatched cancelled attempt must not trap later review');
  assert.equal(f.entry.review.preview.confirmationToken, 'fresh');
});

test('Main custody: permission loss during unsaved-mark dialog blocks stored-set selection', async () => {
  const f = await readyStoredFixture(), gate = deferred();
  vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'point'; workspace.activeImage = { id: 'image' }; workspace.draftPixel = { pixelX: 1, pixelY: 2 };
  f.entry.rows = [{ fileId: 'source', importedSetId: 'next' }]; f.entry.sets = [{ id: 'next', datasetId: 'dataset' }];
  f.context.dialogs.confirm = async () => gate.promise; let reads = 0; f.context.refreshGcpWorkspace = async () => { reads++; };
  const pending = f.context.selectStoredGcpSet(f.entry, 'source'); await tick();
  f.state.adminSession.permissions = []; gate.resolve(true); await pending;
  assert.equal(workspace.setId, 'old', 'permission loss must invalidate selection after the dialog'); assert.equal(reads, 0);
  assert.equal(workspace.draftPixel.pixelX, 1);
});

test('Main custody: a replacement session cannot confirm the previous session review', async () => {
  const f = await readyStoredFixture(); let writes = 0;
  f.context.api = async (url, options) => {
    if (url.endsWith('import-source-preview')) return { fileId: 'opaque/id', confirmationToken: 'token' };
    (await options.beforeDispatch())(); writes++; return { set: { id: 'ack', datasetId: 'dataset' }, points: [] };
  };
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); assert.ok(f.entry.review);
  f.state.adminSession = { ...f.state.adminSession, id: 'replacement' };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.equal(writes, 0, 'a new session must review the source itself');
});

test('Main custody: a delayed preview cannot be adopted after session replacement', async () => {
  const f = await readyStoredFixture(), gate = deferred(); f.context.api = async () => gate.promise;
  const pending = f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  f.state.adminSession = { ...f.state.adminSession, id: 'replacement' };
  gate.resolve({ fileId: 'opaque/id', confirmationToken: 'old-token' }); await pending;
  assert.equal(f.entry.review, null, 'the previous session preview must remain unconfirmable');
});

test('Main custody: a synthetic transport 409 does not forget an unresolved attempt', async () => {
  const f = await readyStoredFixture(); reviewed(f);
  f.context.api = async (_url, options) => { (await options.beforeDispatch())(); throw new TypeError('lost acknowledgement'); };
  await f.context.confirmStoredGcpSource(f.entry); const original = f.entry.attempt; assert.ok(original.dispatched);
  const body = original.body, key = original.key;
  f.context.api = async () => { throw Object.assign(Error('Access changed while this request was running. Please retry.'), { status: 409 }); };
  await f.context.confirmStoredGcpSource(f.entry, true);
  assert.equal(f.entry.attempt, original, 'a local transition error cannot establish that the original import did not commit');
  assert.equal(original.body, body); assert.equal(original.key, key);
});

test('Main custody: an older marker refresh cannot erase an acknowledged source set', async () => {
  const f = await readyStoredFixture(), importGate = deferred(), readGate = deferred();
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function permitGcpSelection(')), f.context);
  f.state.taskDetails.task.gcp.sets = [{ id: 'old', datasetId: 'dataset' }, { id: 'other', datasetId: 'dataset' }];
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'old-point'; reviewed(f);
  f.context.api = async (url, options) => {
    if (url.endsWith('import-source')) { (await options.beforeDispatch())(); return importGate.promise; }
    if (url.endsWith('/other')) return readGate.promise;
    return { correspondences: [], images: [] };
  };
  const importing = f.context.confirmStoredGcpSource(f.entry);
  workspace.setId = 'other'; workspace.pointId = 'other-point'; const reading = f.context.refreshGcpWorkspace('task');
  importGate.resolve({ set: { id: 'ack', datasetId: 'dataset' }, points: [] }); await importing;
  assert.ok(f.state.taskDetails.task.gcp.sets.some(set => set.id === 'ack'));
  readGate.resolve({ set: { id: 'other', datasetId: 'dataset' }, points: [{ id: 'other-point' }] }); await reading;
  assert.ok(f.state.taskDetails.task.gcp.sets.some(set => set.id === 'ack'), 'old read must not replace the merged acknowledged set list');
  assert.equal(workspace.setId, 'other'); assert.equal(workspace.pointId, 'other-point');
});

test('stored GCP real marker refresh failure retries reads without replaying import', async () => {
  const f = await readyStoredFixture(); reviewed(f);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  let writes = 0, markerReads = 0, fail = true;
  f.context.api = async (url, options) => {
    if (url.endsWith('import-source')) { (await options.beforeDispatch())(); writes++; return { set: { id: 'ack', datasetId: 'dataset' }, points: [{ id: 'control', role: 'control' }] }; }
    if (url.endsWith('/ack')) { markerReads++; if (fail) throw Error('real marker read failed'); return { set: { id: 'ack', datasetId: 'dataset' }, points: [{ id: 'control', role: 'control' }] }; }
    return { correspondences: [], images: [] };
  };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.equal(markerReads, 1); assert.equal(writes, 1); assert.ok(f.entry.attempt.result);
  assert.match(f.region.innerHTML, /real marker read failed/);
  f.state.adminSession.permissions = ['viewer.gcp.read']; fail = false;
  const retry = { dataset: { action: 'stored-gcp-read' } };
  f.region.querySelectorAll = () => [retry]; f.context.bindStoredGcpSources(f.region);
  await retry.onclick();
  assert.equal(markerReads, 2); assert.equal(writes, 1);
  assert.equal(f.state.taskDetails.task.gcp.points[0].id, 'control');
  assert.equal(f.entry.attempt.error, null);
});

test('stored GCP declined set and point dropdowns restore actual selection without losing image draft', async () => {
  for (const kind of ['Set', 'Point']) {
    const f = await readyStoredFixture();
    vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
    const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old-set'; workspace.pointId = 'old-point'; workspace.activeImage = { id: 'image' }; workspace.draftPixel = { pixelX: 1, pixelY: 2 };
    const draft = workspace.draftPixel, image = workspace.activeImage, select = { dataset: { taskId: 'task' }, value: 'new' };
    f.context.content.querySelectorAll = () => [select]; f.context.dialogs.confirm = async () => false;
    let reads = 0; f.context.refreshGcpWorkspace = async () => { reads++; };
    await f.context[`changeGcp${kind}`]('task', 'new');
    assert.equal(select.value, kind === 'Set' ? 'old-set' : 'old-point');
    assert.equal(workspace.draftPixel, draft); assert.equal(workspace.activeImage, image); assert.equal(reads, 0);
  }
});

test('stored GCP pending marker read cannot erase a newer pixel draft', async () => {
  const f = await readyStoredFixture(), gate = deferred();
  vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function permitGcpSelection(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'missing'; workspace.activeImage = { id: 'image' };
  f.state.taskDetails.task.gcp.sets = [{ id: 'old', datasetId: 'dataset' }];
  f.context.api = async url => url.endsWith('/old') ? gate.promise : { correspondences: [], images: [] };
  const pending = f.context.refreshGcpWorkspace('task');
  const draft = workspace.draftPixel = { pixelX: 5, pixelY: 6 };
  gate.resolve({ set: { id: 'old', datasetId: 'dataset' }, points: [{ id: 'different' }] }); await pending;
  assert.equal(workspace.draftPixel, draft); assert.equal(workspace.pointId, 'missing');
});

test('stored GCP explicit m and ftUS previews succeed through same-session renewal and confirmation', async () => {
  for (const unit of ['m', 'ftUS']) {
    const f = await readyStoredFixture(); f.entry.rows[0].errorCode = 'gcp_units_required'; f.entry.rows[0].importable = false;
    const requests = [];
    f.context.api = async (url, options) => {
      f.state.adminSession = { ...f.state.adminSession, renewed: true };
      (await options.beforeDispatch())(); requests.push({ url, body: JSON.stringify(options.body) });
      return url.endsWith('import-source-preview') ? { fileId: 'opaque/id', confirmationToken: 'unit-token' } : { set: { id: 'ack', datasetId: 'dataset' }, points: [] };
    };
    f.context.changeGcpSet = async () => {};
    await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); assert.equal(requests.length, 0);
    await f.context.previewStoredGcpSource(f.entry, unit); assert.equal(requests.length, 1);
    await f.context.confirmStoredGcpSource(f.entry);
    assert.equal(requests.length, 2); assert.ok(f.entry.attempt.result);
    assert.deepEqual(JSON.parse(requests[1].body), { fileId: 'opaque/id', declarations: { linearUnit: unit }, confirmationToken: 'unit-token' });
  }
});

test('stored GCP stale-preview requires new review while idempotency_in_progress retains exact retry', async () => {
  for (const code of ['gcp_preview_confirmation_required', 'gcp_source_changed', 'gcp_source_preview_stale', 'idempotency_in_progress']) {
    const f = await readyStoredFixture(); reviewed(f); let writes = 0;
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); writes++; throw Object.assign(Error(code), { status: 409, code, serverResponse: true }); };
    await f.context.confirmStoredGcpSource(f.entry);
    assert.equal(writes, 1);
    if (['gcp_preview_confirmation_required', 'gcp_source_changed'].includes(code)) {
      assert.equal(f.entry.attempt, null); assert.equal(f.entry.review, null);
      await f.context.confirmStoredGcpSource(f.entry, true); assert.equal(writes, 1);
    } else {
      const attempt = f.entry.attempt, body = attempt.body, key = attempt.key;
      await f.context.confirmStoredGcpSource(f.entry, true);
      assert.equal(writes, 2); assert.equal(f.entry.attempt, attempt); assert.equal(attempt.body, body); assert.equal(attempt.key, key);
    }
  }
});

test('stored GCP shipped transport cancellation stops 401 renewal replay and preserves same-scope retry', async () => {
  for (const cancel of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f);
    const calls = [];
    Object.assign(f.context, {
      workspaceRecovery: { wait: async () => {}, isPaused: () => false },
      workspaceRenewal: { waitForRenewal: async () => { await gate.promise; f.state.adminSession = { ...f.state.adminSession, renewed: true }; return true; } },
      responseError: (message, status) => Object.assign(Error(message), { status }), clearWorkspaceAuthorization() { throw Error('unexpected authorization clearing'); },
      fetch: async (url, init) => { calls.push({ url, init }); return { status: calls.length === 1 ? 401 : 201, ok: calls.length > 1, json: async () => ({ set: { id: 'ack', datasetId: 'dataset' }, points: [] }) }; },
    });
    vm.runInContext(source.slice(source.indexOf('async function workspaceFetch('), source.indexOf('async function mutate(')), f.context);
    f.context.changeGcpSet = async () => {};
    const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); assert.equal(calls.length, 1);
    if (cancel) f.context.cancelStoredGcpReview(f.entry);
    gate.resolve(); await pending;
    assert.equal(calls.length, cancel ? 1 : 2);
    if (cancel) { assert.ok(f.entry.attempt.dispatched); await f.context.confirmStoredGcpSource(f.entry, true); assert.equal(calls.length, 2); }
    assert.equal(calls[0].init.body, calls[1].init.body); assert.equal(calls[0].init.headers['Idempotency-Key'], calls[1].init.headers['Idempotency-Key']);
    assert.ok(f.entry.attempt.result);
  }
});

function gcpUiFixture() {
  const context = { ...searchPolicy, state: { gcpWorkspaces: {}, adminSession: { displayUnits: 'imperial' } },
    can: () => false, esc: value => String(value ?? ''), empty: value => `<p>${value}</p>`,
    field: (label, name, attrs) => `<label>${label}<input name="${name}" ${attrs}></label>`,
    button: () => '', badge: () => '', toast() { context.toasts++; }, toasts: 0, refreshes: 0,
    async refreshGcpWorkspace() { context.refreshes++; } };
  for (const name of ['gcpWorkspace', 'gcpPanel', 'gcpOutputFrameLabel', 'refreshGcpCandidates', 'gcpCheckpointSection', 'gcpHeight', 'gcpPointOptionName', 'gcpPointName', 'gcpDraft', 'gcpStartBar']) {
    const declaration = source.match(new RegExp(`^(?:(?:async )?function ${name}\\(|const ${name}=)[^\\n]+$`, 'm'))?.[0];
    assert.ok(declaration, name);
    vm.runInNewContext(declaration, context);
  }
  const task = { id: 'task-1', datasetId: 'dataset-1', status: 'draft' }, dataset = { id: 'dataset-1' };
  context.render = () => context.gcpPanel(task, dataset, { sets: [{ id: 'set-1', displayName: 'Survey', pointCount: 1 }], points: [], candidates: [], correspondences: [] });
  return context;
}

test('actual GCP panel renders 50 feet or 15.24 metres and retains a custom SI radius', () => {
  const f = gcpUiFixture();
  const imperial = f.render();
  assert.match(imperial, /Radius \(feet\)/);
  assert.match(imperial, /name="radius"[^>]*value="50"/);
  assert.match(imperial, /value="radius" selected/);
  assert.match(imperial, /step="any"/);
  f.state.adminSession.displayUnits = 'metric';
  assert.match(f.render(), /Radius \(metres\)/);
  assert.match(f.render(), /name="radius"[^>]*value="15\.24"/);
  f.gcpWorkspace('task-1').radiusM = 38.1;
  assert.match(f.render(), /name="radius"[^>]*value="38\.1"/);
});

test('radius submit uses the units shown on the form even if a renewal changed display preference', async () => {
  const f = gcpUiFixture(); f.render();
  f.state.adminSession.displayUnits = 'metric';
  const form = { dataset: { taskId: 'task-1', radiusUnits: 'imperial' },
    elements: { mode: { value: 'radius' }, radius: { value: '50' } } };
  await f.refreshGcpCandidates({ preventDefault() {}, currentTarget: form });
  assert.equal(f.gcpWorkspace('task-1').radiusM, 15.24);
  assert.equal(f.refreshes, 1); assert.equal(f.toasts, 0);
  form.elements.radius.value = '0';
  await f.refreshGcpCandidates({ preventDefault() {}, currentTarget: form });
  assert.equal(f.gcpWorkspace('task-1').radiusM, 15.24);
  assert.equal(f.refreshes, 1); assert.equal(f.toasts, 1);
});

test('task GCP workspace selects authoritative sets and points before bounded image ranking', () => {
  for (const value of [
    'gcp-set-select', 'gcp-point-select', 'Control-point set', 'Control point',
    'Auto radius', 'Fixed radius', 'Nearest images', 'visibility not confirmed',
  ]) assert.ok(source.includes(value), value);
  assert.match(source, /\/api\/v1\/gcp-sets\/\$\{encodeURIComponent\(workspace\.setId\)\}/);
  assert.match(source, /\/gcp-images\?\$\{query\}/);
  assert.match(source, /limit:'24'/);
  assert.match(source, /query\.set\('radiusM',String\(workspace\.radiusM\)\)/);
  assert.match(source, /\.slice\(0,100\)/);
});

test('private source images use the staff bearer and a no-store object URL lifecycle', () => {
  assert.match(source, /gcp-images\/\$\{encodeURIComponent\(fileId\)\}\/content/);
  assert.match(source, /Authorization:`Bearer \$\{state\.token\}`/);
  assert.match(source, /Accept:'image\/\*'/);
  assert.match(source, /cache:'no-store'/);
  assert.match(source, /startsWith\('image\/'\)/);
  assert.match(source, /URL\.createObjectURL\(await response\.blob\(\)\)/);
  assert.match(source, /URL\.revokeObjectURL\(workspace\.imageUrl\)/);
  assert.doesNotMatch(source, /<img[^>]+\/api\/v1\/datasets/);
});

test('image clicks and numeric fields create update and delete exact correspondences', () => {
  for (const value of ['Pixel X', 'Pixel Y', 'Save mark', 'Update mark', 'Saved correspondences'])
    assert.ok(source.includes(value), value);
  assert.match(source, /event\.clientX-rect\.left/);
  assert.match(source, /image\.naturalWidth\/rect\.width/);
  assert.match(source, /event\.clientY-rect\.top/);
  assert.match(source, /image\.naturalHeight\/rect\.height/);
  assert.match(source, /\/api\/v1\/tasks\/\$\{encodeURIComponent\(taskId\)\}\/gcp-correspondences/);
  assert.match(source, /\/api\/v1\/gcp-correspondences\/\$\{encodeURIComponent\(existing\.id\)\}/);
  assert.match(source, /method:'PATCH',body:\{pixelX,pixelY\}/);
  assert.match(source, /method:'DELETE'/);
  assert.match(source, /await dialogs\.confirm\('Delete this saved image correspondence\?',/);
});

test('marking layout is bounded responsive and preserves exact import provenance confirmation', () => {
  for (const selector of ['.gcp-marker-workspace', '.gcp-candidates', '.gcp-image-stage', '.gcp-marker', '.gcp-pixel-fields'])
    assert.ok(css.includes(selector), selector);
  assert.match(css, /\.gcp-candidates\{[^}]*max-height:360px[^}]*overflow:auto/);
  assert.match(css, /max-height:min\(62vh,680px\)/);
  assert.match(css, /@media\(max-width:1000px\)[\s\S]*\.gcp-marker-workspace/);
  assert.match(css, /@media\(max-width:720px\)[\s\S]*\.gcp-pixel-fields/);
  assert.match(source, /\/gcp-sets\/import-preview/);
  assert.match(source, /confirmationToken:preview\.confirmationToken/);
  assert.match(source, /preview\.provenance\?\.coordinateSystem/);
  assert.doesNotMatch(source, /NAD83 \/ Wisconsin Central|value="NAVD88"/);
});

test('staff set each point as control or checkpoint, and checkpoints are labelled in the point list', () => {
  assert.match(source, /class="gcp-role-select"/);
  assert.match(source, /<option value="control"[^>]*>Control<\/option><option value="checkpoint"[^>]*>Checkpoint<\/option>/);
  assert.match(source, /\/api\/v1\/gcp-points\/\$\{encodeURIComponent\(pointId\)\}`,\{method:'PATCH',body:\{role\}\}/);
  assert.match(source, /querySelectorAll\('\.gcp-role-select'\)\.forEach\(select=>select\.onchange=\(\)=>changeGcpRole\(/);
  assert.match(source, /point\?\.role==='checkpoint'\?' · checkpoint':''/);
});

test('the GCP panel shows checkpoint accuracy for the task latest run', () => {
  assert.match(source, /\/api\/v1\/attempts\/\$\{encodeURIComponent\(latestAttemptId\)\}\/gcp-checkpoints/);
  assert.match(source, /<h4>Checkpoint accuracy<\/h4>/);
  assert.match(source, /<th>Checkpoint<\/th><th>Surveyed<\/th><th>DSM<\/th><th>DSM − surveyed<\/th>/);
  assert.match(source, /RMSE \$\{esc\(gcpHeight\(summary\.rmseZM,units\)\)\}/);
  assert.match(source, /vertical only/);
  assert.match(source, /awaiting_output:'Waiting for this run to finish\.'/);
  assert.ok(css.includes('.gcp-checkpoint-table'));
});

test('checkpoint accuracy renders residuals in feet, statuses for unmeasured points, and nothing without checkpoints', () => {
  const context = gcpUiFixture();
  assert.equal(context.gcpCheckpointSection({ reportStatus: 'no_checkpoints', checkpoints: [] }, 'imperial'), '');
  const ready = context.gcpCheckpointSection({ reportStatus: 'ready', checkpoints: [], report: {
    summary: { rmseZM: 0.03048, meanZM: -0.01524, measuredCount: 1, checkpointCount: 2 },
    points: [{ externalId: 'CHK1', label: 'CHK1', elevationM: 100, dsmZM: 100.03048, dzM: 0.03048, status: 'measured' },
      { externalId: 'CHK2', label: 'CHK2', elevationM: 101, dsmZM: null, dzM: null, status: 'outside_dsm' }] } }, 'imperial');
  assert.match(ready, /RMSE 0\.10 ft/);
  assert.match(ready, /mean -0\.05 ft/);
  assert.match(ready, /<td>CHK1<\/td><td>328\.08 ft<\/td><td>328\.18 ft<\/td><td>\+0\.10 ft<\/td>/);
  assert.match(ready, /<td>CHK2<\/td>.*Outside DSM/);
  const waiting = context.gcpCheckpointSection({ reportStatus: 'awaiting_output', report: null,
    checkpoints: [{ externalId: 'CHK1', label: 'CHK1', elevationM: 100 }] }, 'metric');
  assert.match(waiting, /Waiting for this run to finish\./);
  assert.match(waiting, /<td>CHK1<\/td><td>100\.000 m<\/td><td>—<\/td><td>—<\/td>/);
});
