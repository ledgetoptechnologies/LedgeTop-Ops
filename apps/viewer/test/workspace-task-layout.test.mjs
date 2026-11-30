import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { attemptProviderName } from '../workspace-provider-remove.mjs';
import { REPROCESSABLE_STATUSES } from '../workspace-task-reprocess.mjs';
import * as searchPolicy from '../server/gcpSearchPolicy.mjs';

const source=readFileSync(new URL('../workspace-projects.js',import.meta.url),'utf8');
const lines=source.split(/\r?\n/);
function declaration(name){const line=lines.find(line=>line.startsWith(`function ${name}(`)||line.startsWith(`const ${name}=`));assert.ok(line,`Missing shipped declaration ${name}`);return line;}
function sourceBetween(startMarker,endMarker){
  const start=source.indexOf(startMarker),end=source.indexOf(endMarker,start+1);
  assert.ok(start>=0&&end>start,`Missing shipped declaration boundaries: ${startMarker}`);
  return source.slice(start,end);
}
const names=['LIVE_ATTEMPT_STATUSES','VIEWER_SUBMISSION_STATUSES','NODE_PROCESSING_STATUSES','VIEWER_FINALIZATION_STATUSES','taskPhaseCounts','esc','available','empty','field','button','dangerButton','badge','liveElapsedStarts','liveElapsedStart','liveElapsedAttribute','tickLiveElapsed','duration','durationFromMs','taskFact','datasetActions','activeTaskAction','artifactActions','outputPanel','gcpDraft','gcpStartBar','gcpPanel','taskQuickActions','countLabel','activityChip','taskNeedsAttention','taskTimestamp','taskPanel','taskDetail','taskWorkspaceBody','taskWorkspacePage','readWorkspaceView','workspaceView','workspaceUrl','validateWorkspaceView','syncWorkspaceView','navigateWorkspace','hydrateExpandedTask','render','MENU_SEPARATOR','TREE_GRIP','menuItem','treeMenu','treeIcon','treeDragAvailable','treeRowAttributes','canWriteFolders','isProjectOpen'];
function fixture(permissions=['viewer.gcp.read','viewer.gcp.write','viewer.processing.write','viewer.processing.publish','viewer.shares.create','viewer.storage.purge']){
const task={id:'task',projectId:'project',datasetId:'dataset',displayName:'Church <test>',createdAt:'2026-09-01',status:'ready_for_review',latestAttempt:{id:'active',status:'ready_for_review',providerId:'provider'},metrics:{sourceImageCount:20}},dataset={id:'dataset',status:'finalized',displayName:'Source'},state={section:'dashboard',selectedProjectId:'project',expandedTaskId:'task',taskPage:null,projects:[{id:'project',displayName:'Site',status:'active'}],tasks:[task],datasets:[dataset],outputs:[],providers:[{id:'provider',displayName:'Processing node'}],presets:[],taskDetails:{task:{task,gcp:{sets:[]},storage:{task:{totalBytes:4096}}}}},events=[],listeners={};
  const content={innerHTML:''},title={textContent:''},location={origin:'https://viewer.test',href:'https://viewer.test/workspace?section=dashboard&project=project&task=task'};
const context=vm.createContext({state,projectDataGeneration:0,draggedFolderTask:null,scheduleProjectRefresh:()=>{},canDragFolderTask:()=>false,folderCache:new Map([[task.projectId,{folders:[],error:null,loading:false}]]),treeState:{projects:new Set(),folders:new Set()},treeReveals:new Map(),saveTreeState:()=>{},touchOpenProject:id=>{context.treeState.projects.delete(id);context.treeState.projects.add(id);},revealTreeFolder:()=>false,loadTreeState:()=>{},treeFocusKey:()=>null,syncTreeTabStop:()=>{},restoreTreeFocus:()=>{},URL,URLSearchParams,location,history:{pushState:(_state,_unused,url)=>{events.push(['push',url]);location.href=new URL(url,location.origin).href;},replaceState:(_state,_unused,url)=>{events.push(['replace',url]);location.href=new URL(url,location.origin).href;}},WORKSPACE_SECTIONS:new Set(['dashboard','providers','background','trash','diagnostics']),NAV:[['dashboard','x','Dashboard']],can:permission=>permissions.includes(permission),bytes:value=>`${value} B`,dateTime:value=>String(value),formatGsd:value=>`${value} GSD`,formatArea:value=>`${value} area`,groupedNumber:value=>String(value),orthophotoPreview:()=>'<figure class="orthophoto-preview">Ortho</figure>',canShareOutput:()=>false,lodAction:()=>'',taskLodNotice:()=>'',gcpWorkspace:()=>({}),gcpPointName:point=>point?.id||'',gcpImageName:image=>image?.id||'',gcpMarkerStyle:()=>'',releaseAllGcpImages:()=>events.push(['release-images']),shell:{classList:{remove:()=>{}}},refreshTaskDetails:taskId=>events.push(['hydrate',taskId]),content,document:{querySelector:selector=>selector==='#page-title'?title:null},renderNav:()=>{},updateActivityIndicator:()=>{},bind:()=>{},bindTaskDisclosures:()=>{},hydrateOrthophotoPreviews:()=>{},storageUsagePoll:{sync:()=>{}},clearInterval:()=>{},setInterval:()=>1,dashboard:()=>'<div>Dashboard</div>',background:()=>'',providers:()=>'',trash:()=>'',diagnostics:()=>'',addEventListener:(name,listener)=>{listeners[name]=listener;}});
  // Keep the shipped render lifecycle hook, while forbidding node requests in
  // this task-navigation harness. Capability refresh has its own focused tests.
  context.refreshProviderCapabilities=()=>{throw new Error('Task navigation must not refresh node capabilities');};
  context.attemptProviderName=attemptProviderName;context.REPROCESSABLE_STATUSES=REPROCESSABLE_STATUSES;
  vm.runInContext(sourceBetween('// Stored GCP sources:', '// End stored GCP sources'),context);
  vm.runInContext(`let lastProviderEntry=null;\n${source.slice(source.indexOf('function refreshOpenedProvider('),source.indexOf('function providerDetail('))}`,context);
  vm.runInContext([...names,'gcpPointOptionName','gcpHeight','gcpCheckpointSection','taskOutputStage','logPanel'].map(declaration).concat(
    sourceBetween('function applyWorkspaceView(', '\nfunction validateWorkspaceView('),
    sourceBetween('function folderPath(', '\nconst content='),
    sourceBetween('const TREE_ICONS={', '\nfunction treeIcon('),
    sourceBetween('function projectActions(', '\nfunction projectRows('),
  ).join('\n'),context);
  vm.runInContext(source.slice(source.indexOf('function canShareOutput('),source.indexOf('async function openShareModal(')),context);
  vm.runInContext(lines.find(line=>line.startsWith("addEventListener('popstate'")),context);
  const route=lines.find(line=>line.trimStart().startsWith("if(['task-gcp','task-settings','task-files','task-return']"));
  context.taskAction=vm.runInContext(`(action,id)=>{${route}}`,context);
  return {context,state,task,dataset,events,listeners,content,title,location};
}

test('expanded task has compact facts and one task menu, without duplicate tools or inline specialist pages',()=>{
  const f=fixture(),html=f.context.taskPanel(f.task);
  assert.match(html,/compact-task-detail/);assert.match(html,/class="task-facts"/);
  assert.match(html,/orthophoto-preview/);assert.match(html,/Church &lt;test&gt;/);
  for(const action of ['task-gcp','task-settings','task-files','task-history'])assert.match(html,new RegExp(`data-action="${action}"`));
  assert.match(html,/class="project-more-actions tree-menu task-more-actions"/);
  assert.doesNotMatch(html,/class="row-actions task-tools"|gcp-import-form|task-options|Outputs and review/);
  assert.equal((html.match(/data-action="task-settings"/g)||[]).length,1);
  assert.equal((html.match(/data-action="toggle-task"/g)||[]).length,1);
});

test('collapsed task retains one summary and quick actions without nested content',()=>{
  const f=fixture();f.state.expandedTaskId=null;
  f.state.outputs=[{id:'output',taskId:'task',status:'published',activePublished:true,viewSessionUrl:'/session',downloadUrl:'/download',assetKinds:['tiles']}];
  const html=f.context.taskPanel(f.task);
  assert.match(html,/aria-expanded="false"/);assert.match(html,/ inert/);
  assert.match(html,/data-action="view-output"/);assert.match(html,/data-action="download-output"/);
  assert.doesNotMatch(html,/compact-task-detail/);
  assert.match(html,/More task actions/);
});

test('active expanded task exposes live output without forcing a settings detour',()=>{
  const f=fixture(['viewer.processing.read']);f.task.latestAttempt.status='running';f.task.latestAttempt.progress=.25;
  f.state.taskDetails.task.attempt=f.task.latestAttempt;f.state.taskDetails.task.logs=[{message:'Running odm_meshing'}];
  const html=f.context.taskPanel(f.task);assert.match(html,/Task output/);assert.match(html,/Building mesh/);assert.match(html,/25% reported by processing node/);
  f.task.latestAttempt.status='ready_for_review';assert.doesNotMatch(f.context.taskPanel(f.task),/Task output/);
  f.state.taskPage='settings';assert.match(f.context.taskWorkspaceBody(f.task,f.dataset),/Task output/);
});

test('daily task menu exposes rename and Delete with Undo; the source lifecycle stays in Details',()=>{
  const f=fixture(),overview=f.context.taskPanel(f.task);
  assert.doesNotMatch(overview,/data-action="(?:trash-task|trash-dataset)"/);
  assert.equal((overview.match(/data-action="edit-task"/g)||[]).length,1);
  // The menu ends with a separator and Delete (Recycle Bin with Undo); live processing disables it.
  const menu=overview.slice(overview.indexOf('<details'),overview.indexOf('</details>'));
  assert.match(menu,/role="separator"><\/div><button[^>]*data-action="delete-task"[^>]*>Delete<\/button><\/div>$/);
  assert.doesNotMatch(menu.match(/<button[^>]*data-action="delete-task"[^>]*>/)[0],/disabled/);
  f.task.latestAttempt.status='running';
  assert.match(f.context.taskQuickActions(f.task).match(/<button[^>]*data-action="delete-task"[^>]*>/)[0],/aria-disabled="true" title="Stop processing before deleting this task\."/);
  f.task.latestAttempt.status='ready_for_review';
  f.state.taskPage='settings';const settings=f.context.taskWorkspaceBody(f.task,f.dataset);
  assert.equal((settings.match(/data-action="trash-task"/g)||[]).length,1);
  assert.equal((settings.match(/data-action="edit-task"/g)||[]).length,1);
  assert.match(settings,/Move task to Recycle Bin/);assert.match(settings,/Move source to Recycle Bin/);
  assert.match(settings,/task-streaming-settings/);
});

test('quick actions exclude tile generation status; unknown image count is explicit, not a zero',()=>{
  const f=fixture();f.state.outputs=[{id:'output',taskId:'task',status:'ready',attemptId:'active',downloadUrl:'/download',reportUrl:'/report',assetKinds:['tiles','report']}];
  f.context.lodAction=()=>'<button>3D tiles ready</button>';
  assert.doesNotMatch(f.context.taskQuickActions(f.task),/3D tiles|derivative-status/);
  f.task.metrics={};assert.match(f.context.taskPanel(f.task),/Not recorded/);
  f.task.metrics={sourceImageCount:0};assert.match(f.context.taskPanel(f.task),/<strong>0<\/strong><small>images/);
});

test('task toolbar keeps View, Model report and Share primary with every secondary action in More',()=>{
  const f=fixture();f.state.outputs=[{id:'output',taskId:'task',status:'published',activePublished:true,viewSessionUrl:'/view',downloadUrl:'/download',reportUrl:'/report',assetKinds:['tiles','report']}];
  const html=f.context.taskQuickActions(f.task),[primary,menu]=html.split('<details');
  assert.deepEqual([...primary.matchAll(/data-action="([^"]+)"/g)].map(match=>match[1]),['view-output','download-report','share-output']);
  // The menu holds the rest, in this order.
  assert.deepEqual([...menu.matchAll(/data-action="([^"]+)"/g)].map(match=>match[1]),['edit-task','folder-move-task','duplicate-task','reprocess-task','download-output','task-settings','task-files','task-history','task-gcp','delete-task']);
  assert.doesNotMatch(menu.match(/<button[^>]*data-action="duplicate-task"[^>]*>/)[0],/disabled/);
  assert.doesNotMatch(primary,/folder-move-task|>Move</,'no separate Move button on the row');
  assert.match(primary,/tabindex="-1"/,'row buttons are reached with the arrow keys, not Tab');
  const move=()=>f.context.taskQuickActions(f.task).match(/<button[^>]*data-action="folder-move-task"[^>]*>/)?.[0];
  assert.doesNotMatch(move(),/disabled/,'loaded folders enable Move to folder');
  f.context.folderCache.set('project',{folders:null,loading:true});
  assert.match(move(),/disabled/,'pending folders disable Move to folder instead of an enabled no-op');
  f.context.folderCache.set('project',{folders:[],loading:false});
  assert.doesNotMatch(move(),/disabled/,'settled folders enable it again');
  f.state.outputs=[];assert.match(f.context.taskQuickActions(f.task),/More task actions/,'unfinished tasks retain navigation');
  f.task.status='archived';assert.doesNotMatch(f.context.taskQuickActions(f.task),/edit-task|share-output|task-gcp|folder-move-task|delete-task|duplicate-task/);
  const readOnly=fixture(['viewer.processing.read']);
  assert.doesNotMatch(readOnly.context.taskQuickActions(readOnly.task),/data-action="folder-move-task"/);
});

test('Duplicate needs task-creation permission and ready source photos, and pre-fills a copy without starting it',()=>{
  const f=fixture(),duplicate=()=>f.context.taskQuickActions(f.task).match(/<button[^>]*data-action="duplicate-task"[^>]*>/)?.[0];
  assert.doesNotMatch(duplicate(),/disabled/);
  f.dataset.status='finalizing';assert.match(duplicate(),/aria-disabled="true" title="Its source photos are not ready\."/);
  f.state.datasets=[];assert.match(duplicate(),/disabled/,'a missing source set cannot be reused');
  f.state.datasets=[f.dataset];f.dataset.status='finalized';
  assert.equal(fixture(['viewer.processing.read']).context.taskQuickActions(f.task).includes('duplicate-task'),false,'same permission as creating a task');
  // Clicking it opens the New task dialog pre-filled; it never posts a submission itself.
  const opened=[],requests=[];
  vm.runInContext(`${sourceBetween('function duplicateTask(','\n}')}\n}`,f.context);
  f.context.processModal=(projectId,prefill)=>opened.push([projectId,JSON.parse(JSON.stringify(prefill))]);
  f.context.api=(...args)=>requests.push(args);f.context.mutate=(...args)=>requests.push(args);
  Object.assign(f.task,{folderId:'folder-a',latestAttempt:{id:'run',status:'published',providerId:'provider',presetId:'preset',options:{dsm:true,'pc-ept':true}}});
  f.context.duplicateTask('task');
  assert.deepEqual(opened,[['project',{sourceTaskId:'task',displayName:'Church <test> (copy)',datasetId:'dataset',folderId:'folder-a',providerId:'provider',presetId:'preset',options:{dsm:true,'pc-ept':true}}]]);
  assert.deepEqual(requests,[]);
  f.task.displayName='x'.repeat(240);f.context.duplicateTask('task');
  assert.equal(opened.at(-1)[1].displayName.length,240);
  // An emoji straddling the limit is dropped whole, never split into half a surrogate pair.
  f.task.displayName=`${'x'.repeat(232)}\u{1F4F7}tail`;f.context.duplicateTask('task');
  assert.equal(opened.at(-1)[1].displayName,`${'x'.repeat(232)} (copy)`);assert.equal(opened.at(-1)[1].displayName.isWellFormed(),true);assert.match(opened.at(-1)[1].displayName,/x \(copy\)$/);
  // Archived (including deleted, Recycle Bin) tasks cannot be duplicated.
  opened.length=0;f.task.status='archived';f.context.duplicateTask('task');assert.deepEqual(opened,[]);
});

test('specialist task sections retain context and direct navigation rather than dead-end pages',()=>{
  const f=fixture();f.state.taskPage='files';const html=f.context.taskWorkspacePage();
  assert.match(html,/Back to project/);assert.match(html,/aria-label="Task sections"/);
  assert.match(html,/Details &amp; processing/);assert.match(html,/Files &amp; versions/);assert.match(html,/Church &lt;test&gt;/);
});

test('original processing PDF is consistently labeled Model report in quick actions and files',()=>{
  const f=fixture(),output={id:'output',taskId:'task',status:'ready',attemptId:'active',reportUrl:'/report',assetKinds:['report']};
  f.state.outputs=[output];
  for(const html of [f.context.taskQuickActions(f.task),f.context.artifactActions(output)]){
    assert.match(html,/data-action="download-report"[^>]*>Model report<\/button>/);
    assert.doesNotMatch(html,/>Report<|>Measurements report</);
  }
  delete output.reportUrl;
  assert.doesNotMatch(f.context.taskQuickActions(f.task),/download-report/);
  assert.doesNotMatch(f.context.artifactActions(output),/download-report/);
});

test('streaming notices are noninteractive and disappear when ready, while queued/error work stays visible',()=>{
  const f=fixture();f.context.lodJobForOutput=()=>null;f.context.recoveryOperationForOutput=()=>null;
  vm.runInContext(source.slice(source.indexOf('function taskLodNotice('),source.indexOf('function syncSelectedTaskFolder(')),f.context);
  const output={id:'o',taskId:'task',status:'ready',lod:{status:'available'}};f.state.outputs=[output];
  assert.equal(f.context.taskLodNotice(f.task),'');
  for(const status of ['failed','complete']){f.context.lodJobForOutput=()=>({status});assert.equal(f.context.taskLodNotice(f.task),'','verified available overrides retained job status');}
  output.lod.status='fallback';assert.match(f.context.taskLodNotice(f.task),/needs attention/,'unverified complete does not hide fallback');f.context.lodJobForOutput=()=>null;
  for(const status of ['queued','running','failed','fallback']){output.lod.status=status;const html=f.context.taskLodNotice(f.task);assert.match(html,/task-lod-notice/);assert.doesNotMatch(html,/<button/);}
  output.lod={status:'available'};f.context.recoveryOperationForOutput=()=>({status:'awaiting_derivatives'});assert.match(f.context.taskLodNotice(f.task),/Preparing streaming/);
});

test('project summary counts ready tasks once and shows source collections only on the open project',()=>{
  const f=fixture();f.state.projectQuery='';f.context.projectTree=()=>'';
  f.state.datasets=[{id:'dataset',projectId:'project',status:'finalized'},{id:'unused',projectId:'project',status:'draft'},{id:'old',projectId:'project',status:'trashed'},{id:'archived',projectId:'project',status:'archived'}];
  f.state.outputs=[{taskId:'task',status:'ready'},{taskId:'task',status:'published',activePublished:true}];
  vm.runInContext(declaration('projectRows'),f.context);
  f.state.selectedProjectId=null;
  let html=f.context.projectRows();assert.match(html,/1 task · 1 ready/);assert.doesNotMatch(html,/source set/);assert.doesNotMatch(html,/published/);
  // Source collections are counted once in the open project's summary, never as a task count.
  f.state.selectedProjectId='project';html=f.context.projectRows();
  assert.equal((html.match(/2 source sets/g)||[]).length,1);assert.match(html,/1 task · 1 ready/);
});

test('project actions prioritize enabled new task for empty projects and keep secondary actions, New folder first, in More',()=>{
  const f=fixture(['viewer.processing.write','viewer.projects.write','viewer.datasets.import','viewer.shares.create']);
  f.state.tasks=[];f.state.datasets=[];f.state.providers=[];
  const html=f.context.projectActions(f.state.projects[0]);
  assert.match(html,/data-action="project-process"[^>]*>New task/);
  assert.doesNotMatch(html,/data-action="project-process"[^>]*disabled/);
  assert.ok(html.indexOf('New task')<html.indexOf('>Share project<'));
  assert.ok(html.indexOf('>Share project<')<html.indexOf('<details'));
  const menu=html.slice(html.indexOf('<details'),html.indexOf('</details>'));
  assert.deepEqual([...menu.matchAll(/data-action="([^"]+)"/g)].map(match=>match[1]),['folder-create','edit-project','project-import','trash-project']);
  assert.match(menu,/New folder/);assert.match(menu,/Rename project/);assert.match(menu,/Import existing results/);assert.match(menu,/Delete project/);
  f.state.projects[0].status='archived';assert.equal(f.context.projectActions(f.state.projects[0]),'');
});

test('open projects are level-1 tree rows with their rows inline, and more than one can be open',()=>{
  const f=fixture();f.state.projectQuery='';f.state.projects[0].description='Keep this once';
  f.context.projectTree=project=>`<section class="project-detail" id="project-detail-${project.id}" data-tree-body="${project.id}"></section>`;
  vm.runInContext(declaration('projectRows'),f.context);
  let html=f.context.projectRows();
  assert.equal((html.match(/Keep this once/g)||[]).length,1);
  assert.equal((html.match(/<strong>Site<\/strong>/g)||[]).length,1);
  assert.doesNotMatch(html,/All projects|<h2>Site|No project description|project-columns/);
  assert.ok(html.indexOf('class="project-detail"')<html.lastIndexOf('</article>'));
  assert.match(html,/role="row" aria-level="1" aria-expanded="true" data-tree-key="p:project"/);
  assert.match(html,/data-tree-focus tabindex="-1" aria-expanded="true" aria-controls="project-detail-project"/);
  f.state.selectedProjectId=null;html=f.context.projectRows();
  assert.doesNotMatch(html,/class="project-detail"/);assert.match(html,/aria-expanded="false"/);
  // Projects opened in the tree stay open together, with or without one selected in the URL.
  f.state.projects.push({id:'second',displayName:'Second',status:'active'});
  f.context.treeState.projects.add('project');f.context.treeState.projects.add('second');
  html=f.context.projectRows();
  assert.equal((html.match(/class="project-detail"/g)||[]).length,2);
  assert.equal((html.match(/data-task-drop-project="second" data-task-drop-folder=""/g)||[]).length,1,'an open project row is the top-level drop target');
});

test('GCP action renders dedicated page, releases prior images and pushes shareable route',()=>{
  const f=fixture();f.context.taskAction('task-gcp','task');
  assert.equal(f.state.taskPage,'gcp');assert.match(f.location.href,/panel=gcp/);
  assert.deepEqual(f.events[0],['release-images']);assert.equal(f.events[1][0],'push');
  assert.equal(f.title.textContent,'Ground control points');
  assert.match(f.content.innerHTML,/task-workspace-page/);assert.match(f.content.innerHTML,/gcp-import-form/);
  assert.match(f.content.innerHTML,/data-action="task-return"/);assert.doesNotMatch(f.content.innerHTML,/compact-task-detail|task-summary-toggle/);
});

test('Back to task preserves project/expanded task while removing panel; browser history restores GCP',()=>{
  const f=fixture();f.context.taskAction('task-gcp','task');const gcpUrl=f.location.href;
  f.context.taskAction('task-return','task');
  assert.equal(f.state.taskPage,null);assert.equal(f.state.expandedTaskId,'task');assert.equal(f.state.selectedProjectId,'project');assert.doesNotMatch(f.location.href,/panel=/);
  f.location.href=gcpUrl;f.listeners.popstate();
  assert.equal(f.state.taskPage,'gcp');assert.match(f.content.innerHTML,/gcp-import-form/);
  assert.equal(f.events.filter(event=>event[0]==='push').length,2,'popstate must not create another history entry');
});

test('route parsing and validation reject invalid panels, cross-project tasks and unknown projects',()=>{
  const f=fixture();
  for(const [url,project,task,panel]of [
    ['/workspace?section=dashboard&project=project&task=task&panel=bogus','project','task',null],
    ['/workspace?section=dashboard&project=missing&task=task&panel=gcp',null,null,null],
    ['/workspace?section=dashboard&project=project&task=other&panel=files','project',null,null],
    ['/workspace?section=diagnostics&project=project&task=task&panel=gcp',null,null,null],
    ['/workspace?section=dashboard&task=task&panel=gcp',null,null,null],
  ]){f.context.applyWorkspaceView(f.context.readWorkspaceView(new URL(url,f.location.origin).href));f.context.validateWorkspaceView();assert.equal(f.state.selectedProjectId,project,url);assert.equal(f.state.expandedTaskId,task,url);assert.equal(f.state.taskPage,panel,url);}
  f.state.tasks.push({...f.task,id:'other',projectId:'different'});f.context.applyWorkspaceView({section:'dashboard',selectedProjectId:'project',expandedTaskId:'other',taskPage:'gcp'});f.context.validateWorkspaceView();assert.equal(f.state.expandedTaskId,null);
});

test('direct task page hydration renders loading before asynchronous details, once only',async()=>{
  const f=fixture();delete f.state.taskDetails.task;
  let release;const gate=new Promise(resolve=>{release=resolve;});
  Object.assign(f.context,searchPolicy,{workspaceAuthorizationClearing:false,storedGcpEntry:null,CSS:{escape:String},toast(){}});f.state.gcpWorkspaces={};
  f.content.querySelector=()=>null;f.content.querySelectorAll=()=>[];
  vm.runInContext(declaration('gcpWorkspace')+'\n'+declaration('releaseGcpImage')+'\n'+sourceBetween('async function refreshGcpWorkspace(','async function refreshGcpCandidates('),f.context);
  f.context.api=async path=>{
    if(path==='/api/v1/tasks/task'){f.events.push(['hydrate','task']);await gate;return {task:f.task};}
    if(path.endsWith('/gcp-sets')){await gate;return {sets:[{id:'set',datasetId:'dataset'}]};}
    if(path.endsWith('/set'))return {set:{id:'set',datasetId:'dataset'},points:[{id:'point',role:'checkpoint'}]};
    if(path.endsWith('/gcp-checkpoints'))return {reportStatus:'no_checkpoints',checkpoints:[]};
    return {storage:[],attempts:[],correspondences:[],images:[]};
  };
  vm.runInContext(sourceBetween('const taskDetailRefreshes=', '\nfunction releaseGcpImage('),f.context);
  f.context.taskAction('task-gcp','task');
  assert.match(f.content.innerHTML,/Loading authoritative task details/);assert.doesNotMatch(f.content.innerHTML,/gcp-import-form/);
  assert.equal(f.events.filter(event=>event[0]==='hydrate').length,1);
  f.context.hydrateExpandedTask();assert.equal(f.events.filter(event=>event[0]==='hydrate').length,1);
  release();await new Promise(resolve=>setImmediate(resolve));
  assert.notEqual(f.state.taskDetails.task.loading,true,'real detail transport reaches terminal publication');
  assert.equal(f.state.taskDetails.task.gcp.loading,false);assert.equal(f.state.taskDetails.task.gcp.points[0].id,'point');
  assert.equal(f.state.taskDetails.task.gcp.points[0].role,'checkpoint');
  assert.equal(vm.runInContext('taskDetailRefreshes.size',f.context),0,'completed owner releases the lane');
  assert.match(f.content.innerHTML,/gcp-point-select/);assert.doesNotMatch(f.content.innerHTML,/Loading authoritative task details/);
});

for(const phase of ['before-list','after-list'])test(`GCP cold Back handoff ${phase} settles the shipped layout reader`,async()=>{
 const f=fixture(),tick=()=>new Promise(resolve=>setImmediate(resolve));let release;const gate=new Promise(resolve=>{release=resolve;});let taskReads=0,markerReads=0;
 Object.assign(f.state,{token:'synthetic',adminSession:{id:'session',subject:'staff',displayUnits:'imperial'},gcpWorkspaces:{}});Object.assign(f.task,{status:'draft',latestAttempt:null});f.dataset.projectId='project';delete f.state.taskDetails.task;
 Object.assign(f.context,searchPolicy,{workspaceAuthorizationClearing:false,AbortController,crypto:globalThis.crypto,CSS:{escape:String},toast(){}});f.content.querySelector=()=>null;f.content.querySelectorAll=()=>[];
 vm.runInContext(declaration('gcpWorkspace')+'\n'+declaration('releaseGcpImage')+'\n'+sourceBetween('async function refreshGcpWorkspace(','async function refreshGcpCandidates(')+'\n'+sourceBetween('const taskDetailRefreshes=','\nfunction releaseGcpImage('),f.context);
 f.context.api=async path=>{
  if(path==='/api/v1/tasks/task'){taskReads++;if(phase==='before-list')await gate;return {task:f.task};}
  if(path.endsWith('/gcp-sets')){if(phase==='before-list')await gate;return {sets:[{id:'set',datasetId:'dataset'}]};}
  if(path.endsWith('/set')){markerReads++;await gate;return {set:{id:'set',datasetId:'dataset'},points:[{id:'point',role:'checkpoint'}]};}
  return {sources:[],nextCursor:null,storage:[],attempts:[],correspondences:[],images:[]};
 };
 f.context.taskAction('task-gcp','task');const gcpUrl=f.location.href;await tick();
 assert.equal(taskReads,1);assert.equal(markerReads,phase==='before-list'?0:1);
 f.context.taskAction('task-settings','task');f.location.href=gcpUrl;f.listeners.popstate();await tick();
 release();await tick();await tick();
 assert.notEqual(f.state.taskDetails.task.loading,true);assert.equal(f.state.taskDetails.task.gcp.loading,false);
 assert.equal(f.state.taskDetails.task.gcp.points[0].id,'point');assert.equal(f.state.taskDetails.task.gcp.points[0].role,'checkpoint');
 assert.equal(taskReads,phase==='before-list'?2:1);assert.equal(markerReads,phase==='before-list'?1:2);
 assert.equal(vm.runInContext('taskDetailRefreshes.size',f.context),0);assert.match(f.content.innerHTML,/gcp-point-select/);
});

test('GCP route denies missing read permission and archived task/project without showing editing forms',()=>{
  for(const denied of ['permission','task','project']){
    const f=fixture(denied==='permission'?[]:undefined);if(denied==='task')f.task.status='archived';if(denied==='project')f.state.projects[0].status='archived';
    f.context.taskAction('task-gcp','task');
    assert.match(f.content.innerHTML,/unavailable/);assert.doesNotMatch(f.content.innerHTML,/gcp-import-form|gcp-mark-form/);
    const compact=f.context.taskDetail(f.task,f.dataset);if(denied==='permission')assert.doesNotMatch(compact,/data-action="task-gcp"/);else assert.match(compact,/archived and read-only/);
    assert.doesNotMatch(compact,/data-action="edit-task"|data-action="trash-task"/);
  }
});

test('read-only GCP route keeps coordinates/images readable but removes every mutation form/action',()=>{
  const f=fixture(['viewer.gcp.read']);
  f.context.gcpWorkspace=()=>({setId:'set',pointId:'point',activeImage:{id:'image'},imageUrl:'blob:fixture',draftPixel:{pixelX:10,pixelY:20}});
  f.state.taskDetails.task.gcp={sets:[{id:'set',displayName:'Survey',pointCount:1}],points:[{id:'point',role:'checkpoint',latitude:44,longitude:-89,elevationM:240}],candidates:[{id:'image'}],correspondences:[{id:'mark',pointId:'point',imageFileId:'image',pixelX:10,pixelY:20}]};
  f.context.taskAction('task-gcp','task');
  assert.match(f.content.innerHTML,/gcp-set-select|gcp-point-select/);assert.match(f.content.innerHTML,/blob:fixture/);assert.match(f.content.innerHTML,/Saved correspondences/);
  assert.doesNotMatch(f.content.innerHTML,/gcp-import-form|gcp-mark-form|data-action="gcp-(?:edit|delete)-mark"/);
  assert.match(f.content.innerHTML,/<option value="point" selected>point · checkpoint<\/option>/);
  assert.match(f.content.innerHTML,/<dt>Role<\/dt><dd>Checkpoint<\/dd>/);
  assert.doesNotMatch(f.content.innerHTML,/gcp-role-select/);
  vm.runInContext(declaration('markGcpImage'),f.context);
  assert.doesNotThrow(()=>f.context.markGcpImage({get currentTarget(){throw Error('read-only clicks must stop before coordinate mutation');}}));
});

test('read-only GCP route renders checkpoint accuracy from report data without mutation controls',()=>{
  const f=fixture(['viewer.gcp.read']);
  f.context.gcpWorkspace=()=>({setId:'set',pointId:'point',activeImage:{id:'image'},imageUrl:'blob:fixture',draftPixel:{pixelX:10,pixelY:20}});
  f.state.taskDetails.task.gcp={
    sets:[{id:'set',displayName:'Synthetic survey',pointCount:1}],
    points:[{id:'point',role:'checkpoint',latitude:44,longitude:-89,elevationM:100}],
    candidates:[{id:'image'}],
    correspondences:[{id:'mark',pointId:'point',imageFileId:'image',pixelX:10,pixelY:20}],
    checkpointReport:{reportStatus:'ready',checkpoints:[],report:{
      summary:{rmseZM:0.03048,meanZM:0.03048,measuredCount:1,checkpointCount:1},
      points:[{externalId:'CHK1',label:'Synthetic <checkpoint>',elevationM:100,dsmZM:100.03048,dzM:0.03048,status:'measured'}],
    }},
  };
  assert.doesNotThrow(()=>f.context.taskAction('task-gcp','task'),'read-only navigation must render the shipped checkpoint report');
  const html=f.content.innerHTML;
  assert.equal(f.title.textContent,'Ground control points');
  assert.match(html,/<section class="gcp-checkpoint-report"><h4>Checkpoint accuracy<\/h4>/);
  assert.match(html,/<strong>RMSE 0\.10 ft<\/strong> · mean \+0\.10 ft · 1 of 1 measured · vertical only/);
  assert.match(html,/<td>Synthetic &lt;checkpoint&gt;<\/td><td>328\.08 ft<\/td><td>328\.18 ft<\/td><td>\+0\.10 ft<\/td>/);
  assert.match(html,/Read-only ground-control access/);
  assert.match(html,/Saved correspondences/);
  assert.doesNotMatch(html,/gcp-import-form|gcp-mark-form|gcp-role-select|data-action="gcp-(?:edit|delete)-mark"/);
});

test('GCP page fails closed when linked dataset is missing or belongs to another task',()=>{
  const f=fixture();f.state.taskPage='gcp';
  for(const dataset of [undefined,{id:'different',projectId:'project'}]){
    const html=f.context.taskWorkspaceBody(f.task,dataset);
    assert.match(html,/unavailable/i);assert.doesNotMatch(html,/gcp-import-form|gcp-mark-form/);
  }
});

test('settings route displays authoritative metadata and preserves dataset lifecycle permissions',()=>{
  const f=fixture();f.state.taskDetails.task.task={...f.task,metrics:{sourceImageCount:123,processingDurationMs:9000,processingDurationAttemptId:'active',outputCount:2,processingStatus:'ready_for_review'}};
  f.context.taskAction('task-settings','task');
  assert.equal(f.title.textContent,'Task settings');assert.match(f.content.innerHTML,/task-options/);assert.match(f.content.innerHTML,/123/);assert.match(f.content.innerHTML,/0m 9s/);assert.match(f.content.innerHTML,/Processing node/);assert.match(f.content.innerHTML,/data-action="trash-dataset"/);assert.doesNotMatch(f.content.innerHTML,/gcp-import-form/);
  const denied=fixture([]);denied.context.taskAction('task-settings','task');assert.doesNotMatch(denied.content.innerHTML,/trash-dataset|upload-dataset/);
});

test('workspace runtime ignores samples from other attempts and never uses completedAt',()=>{
  const f=fixture(),attempt=f.task.latestAttempt;
  Object.assign(attempt,{startedAt:'2026-09-01T00:00:00Z',completedAt:'2026-09-01T07:00:00Z'});
  for(const metrics of [{}, {processingDurationMs:25_200_000},
    {processingDurationMs:25_200_000,processingDurationAttemptId:'another-attempt'}]){
    f.task.metrics=metrics;
    assert.match(f.context.taskPanel(f.task),/Unavailable<\/strong><small>runtime/);
    assert.doesNotMatch(f.context.taskWorkspaceBody(f.task,f.dataset),/7h 0m/);
  }
  f.task.metrics={processingDurationMs:0,processingDurationAttemptId:attempt.id};
  assert.match(f.context.taskPanel(f.task),/0m 0s<\/strong><small>runtime/);
  f.task.metrics={processingDurationMs:9_000,processingDurationAttemptId:attempt.id};
  assert.match(f.context.taskWorkspaceBody(f.task,f.dataset),/0m 9s/);
});

test('a running task shows its live runtime since the node started it, and it keeps counting',()=>{
  const f=fixture(),attempt=f.task.latestAttempt;
  Object.assign(attempt,{status:'running',startedAt:'2020-01-01T00:00:00Z'});
  f.task.status='processing';
  f.task.metrics={processingElapsedMs:125_000,processingElapsedAttemptId:attempt.id};
  const panel=f.context.taskPanel(f.task);
  const start=Number(/<strong data-live-elapsed-start="(\d+)">2m 5s<\/strong><small>runtime/.exec(panel)?.[1]);
  assert.ok(Math.abs(Date.now()-125_000-start)<1_000,'runtime counts from the node start, not the upload');
  // Re-rendering the same answer keeps the same start.
  assert.match(f.context.taskPanel(f.task),new RegExp(`data-live-elapsed-start="${start}"`));
  assert.match(f.context.taskWorkspaceBody(f.task,f.dataset),new RegExp(`<dd data-live-elapsed-start="${start}">2m 5s</dd>`));
  // The page ticker advances every live runtime on screen.
  const element={dataset:{liveElapsedStart:String(start-60_000)},textContent:'2m 5s'};
  f.context.tickLiveElapsed({querySelectorAll:()=>[element]});
  assert.equal(element.textContent,'3m 5s');
  // A sample for another attempt is never shown.
  f.task.metrics={processingElapsedMs:125_000,processingElapsedAttemptId:'another-attempt'};
  assert.match(f.context.taskPanel(f.task),/<strong>Unavailable<\/strong><small>runtime/);
});

test('workspace runtime falls back to attempt start-to-finish only when no engine sample exists',()=>{
  const f=fixture(),attempt=f.task.latestAttempt,duration=vm.runInContext('duration',f.context);
  const timed={id:attempt.id,startedAt:'2026-09-01T00:00:00Z',upstreamCompletedAt:'2026-09-01T02:05:00Z'};
  // Engine sample present: the engine value wins over the timestamps.
  assert.equal(duration(timed,{processingDurationMs:9_000,processingDurationAttemptId:attempt.id}),'0m 9s');
  // No engine sample: start-to-finish, formatted like the engine runtime.
  assert.equal(duration(timed,{processingDurationMs:null,processingDurationAttemptId:null}),'2h 5m');
  assert.equal(duration(timed,{}),'2h 5m');
  // Attempt ID mismatch: the other attempt's sample is ignored.
  assert.equal(duration(timed,{processingDurationMs:9_000,processingDurationAttemptId:'another-attempt'}),'2h 5m');
  assert.equal(duration({id:attempt.id,startedAt:timed.startedAt},{processingDurationMs:9_000,processingDurationAttemptId:'another-attempt'}),'Unavailable');
  // Missing or invalid end, or a negative duration, stays Unavailable.
  for(const upstreamCompletedAt of [undefined,null,'','not a date'])assert.equal(duration({...timed,upstreamCompletedAt},{}),'Unavailable');
  assert.equal(duration({...timed,startedAt:null},{}),'Unavailable');
  assert.equal(duration({...timed,upstreamCompletedAt:'2026-08-31T23:59:59Z'},{}),'Unavailable');
  assert.equal(duration({...timed,id:undefined},{}),'Unavailable');
  // Processing history passes the attempt as its own metrics.
  assert.equal(duration(timed),'2h 5m');
  assert.equal(duration({...timed,processingDurationMs:9_000,processingDurationAttemptId:attempt.id}),'0m 9s');
  // The task row and the task settings page use the same rule, with no extra label.
  Object.assign(attempt,timed);f.task.metrics={sourceImageCount:20,processingDurationMs:null,processingDurationAttemptId:null};
  assert.match(f.context.taskPanel(f.task),/<strong>2h 5m<\/strong><small>runtime/);
  assert.match(f.context.taskWorkspaceBody(f.task,f.dataset),/2h 5m/);
  assert.doesNotMatch(f.context.taskPanel(f.task),/approx/i);
  f.task.metrics={processingDurationMs:9_000,processingDurationAttemptId:attempt.id};
  assert.match(f.context.taskPanel(f.task),/<strong>0m 9s<\/strong><small>runtime/);
  attempt.upstreamCompletedAt='2026-08-31T00:00:00Z';f.task.metrics={};
  assert.match(f.context.taskPanel(f.task),/Unavailable<\/strong><small>runtime/);
});

test('file route renders verified artifact actions and gates mutations for archived/read-only cases',()=>{
  const f=fixture(),output={id:'output',taskId:'task',status:'ready',attemptId:'active',assetKinds:['tiles','report'],downloadUrl:'/download',reportUrl:'/report'};f.state.outputs=[output];
  f.context.taskAction('task-files','task');
  assert.equal(f.title.textContent,'Task files');assert.match(f.content.innerHTML,/Model files/);
  for(const action of ['download-output','download-report','open-review','share-output','trash-output'])assert.match(f.content.innerHTML,new RegExp(`data-action="${action}"`));
  assert.doesNotMatch(f.content.innerHTML,/publish-attempt|Review & publish/);
  f.task.status='archived';f.context.render();assert.doesNotMatch(f.content.innerHTML,/data-action="(?:share-output|publish-attempt|trash-output|open-review)"/);assert.match(f.content.innerHTML,/data-action="download-output"/);
  for(const permissions of [[],['viewer.processing.publish'],['viewer.shares.create']]){
    const denied=fixture(permissions);denied.state.outputs=[output];denied.context.taskAction('task-files','task');
    assert.doesNotMatch(denied.content.innerHTML,/publish-attempt|share-output/);
    if(!permissions.includes('viewer.processing.publish'))assert.doesNotMatch(denied.content.innerHTML,/open-review|trash-output/);
  }
});

test('authoritative active latestAttempt, not newest history failure, selects task lifecycle/file actions',()=>{
  const f=fixture();f.task.latestAttempt={id:'stale',status:'failed',providerId:'provider'};
  f.state.taskDetails.task={task:{...f.task,latestAttempt:{id:'active',status:'running',providerId:'provider'}},attempts:[{id:'newer-failed',status:'failed'}],gcp:{sets:[]}};
  const html=f.context.taskDetail(f.task,f.dataset);
  assert.match(html,/data-action="cancel-attempt" data-id="active"/);assert.doesNotMatch(html,/restart-task|retry-attempt|trash-task/);
  f.state.taskPage='files';assert.doesNotMatch(f.context.taskWorkspacePage(),/publish-attempt/);
});
