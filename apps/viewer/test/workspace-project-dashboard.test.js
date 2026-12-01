'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const root=path.join(__dirname,'..');
const source=fs.readFileSync(path.join(root,'workspace-projects.js'),'utf8')+'\n'+fs.readFileSync(path.join(root,'workspace-new-task.mjs'),'utf8')+'\n'+fs.readFileSync(path.join(root,'workspace-gcp-editor.mjs'),'utf8');
const processingApi=fs.readFileSync(path.join(root,'server','processingApi.js'),'utf8');
const html=fs.readFileSync(path.join(root,'workspace.html'),'utf8');
const sidebar=fs.readFileSync(path.join(root,'workspace-sidebar.mjs'),'utf8');
const css=fs.readFileSync(path.join(root,'workspace-management.css'),'utf8');
function workspaceFunction(name,nextName){const start=source.indexOf(`function ${name}()`),fallback=source.indexOf(`function ${name}(`),at=start>=0?start:fallback,end=source.indexOf(`\nfunction ${nextName}`,at);assert.ok(at>=0&&end>at,`function ${name} boundaries`);return source.slice(at,end)}

test('workspace is project-first with an instant responsive project filter',()=>{
  assert.match(html,/workspace-projects\.js/);
  // The workspace navigation is defined once in workspace-sidebar.mjs and reused by the workspace page.
  assert.match(sidebar,/\['dashboard', 'Dashboard'\]/);
  assert.match(source,/const NAV=WORKSPACE_NAV_GROUPS\.flatMap/);
  assert.doesNotMatch(source,/\['review'.*Review/);
  assert.match(source,/id="project-filter"/);
  assert.match(source,/filter\.oninput/);
  assert.match(source,/data-project-name/);
  assert.match(source,/function pagedApi/);
  assert.match(css,/\.project-row/);
  assert.match(css,/@media\(max-width:720px\)/);
  const order=["['dashboard', 'Dashboard']","['providers', 'Providers & nodes']","['background', 'Background work']","['trash', 'Recycle Bin']","['diagnostics', 'Diagnostics']"].map(item=>sidebar.indexOf(item));
  assert.ok(order.every(index=>index>=0),'every workspace section is in the sidebar');
  assert.deepEqual([...order].sort((a,b)=>a-b),order,'sidebar order is Dashboard, Providers & nodes, Background work, Recycle Bin, Diagnostics');
});

test('workspace route preserves the section project and expanded task across history and reauthorization',()=>{
  assert.match(source,/new URLSearchParams\(\{section:/);
  for(const parameter of ["params.set('project'","params.set('task'"])assert.ok(source.includes(parameter),parameter);
  assert.match(source,/history\[mode==='push'\?'pushState':'replaceState'\]/);
  assert.match(source,/addEventListener\('popstate'/);
  assert.match(source,/void workspaceRecovery\.pause\(\)/);
  const recovery=fs.readFileSync(path.join(root,'workspace-recovery.mjs'),'utf8');
  assert.doesNotMatch(recovery,/location\.(?:assign|replace)\(/);
  assert.match(recovery,/windowRef\.open\(/);
  assert.match(source,/if\(valid&&pending\?\.view\)applyWorkspaceView\(pending\.view\)/);
  assert.match(source,/validateWorkspaceView\(\);syncWorkspaceView\('replace'\)/);
});

test('project detail owns import processing GCP outputs review and sharing',()=>{
  for(const value of ['project-import','project-process','project-share','task-gcp','Model files','Create public link','client-grant-form','share-form'])assert.ok(source.includes(value),value);
  assert.doesNotMatch(source,/Review & publish/);
  for(const permission of ['viewer.shares.create','viewer.shares.read','viewer.shares.revoke','viewer.client_grants.manage'])assert.match(source,new RegExp(`'${permission.replaceAll('.','\\.')}'`));
  assert.match(source,/\['viewer\.shares\.create','viewer\.shares\.read','viewer\.shares\.revoke','viewer\.client_grants\.manage'\]\.some\(can\)/);
  assert.match(source,/can\('viewer\.shares\.read'\)\|\|can\('viewer\.shares\.revoke'\)/);
  const legacyProjectLinks=source.slice(source.indexOf('function injectProjectShareCard('),source.indexOf('function bindProjectShareCard('));
  assert.match(legacyProjectLinks,/state\.projectShares\[projectId\]/);
  assert.match(legacyProjectLinks,/can\('viewer\.shares\.revoke'\)/);
  assert.match(legacyProjectLinks,/revoke-project-share/);
  assert.match(legacyProjectLinks,/Existing public project links/);
  assert.doesNotMatch(source,/class="manage-form project-share-form"/);
  assert.match(source,/This device/);
  assert.match(source,/Server import folder/);
  assert.doesNotMatch(source,/Scan WebODM mount|scan-webodm/);
  assert.match(source,/\/api\/v1\/task-submissions/);
  assert.match(source,/\/gcp-sets\/import/);
  assert.match(source,/\/gcp-sets\/import-preview/);
  assert.match(source,/emlid-all-columns-v1/);
  assert.match(source,/confirmationToken:preview\.confirmationToken/);
  assert.doesNotMatch(source,/NAD83 \/ Wisconsin Central|value="NAVD88"/);
  assert.doesNotMatch(source,/card\('Project datasets'/);
  const projectRows=source.slice(source.indexOf('function projectRows()'),source.indexOf('\nfunction taskLodNotice('));
  const projectDetail=source.slice(source.indexOf('function projectTree(project)'),source.indexOf('\nfunction ',source.indexOf('function projectTree(project)')+1));
  // Each open project shows its folders and tasks inline as one drill-down tree.
  assert.match(projectRows,/\$\{projectHead\(project\)\}\$\{open\?projectTree\(project\):''\}<\/article>/);
  assert.match(projectDetail,/class="project-detail tree-body"/);
  assert.match(projectDetail,/role="rowgroup"/);
  assert.match(projectDetail,/taskPanel\(row\.task,row\)/);
  assert.doesNotMatch(projectDetail,/All projects|project-columns|<h1|project\.description/);
});

test('coordinator-queued tasks are distinct from active processing in summaries',()=>{
  assert.match(source,/const NODE_PROCESSING_STATUSES=new Set\(\['running'\]\)/);
  assert.match(source,/const VIEWER_FINALIZATION_STATUSES=new Set\(\['ingesting','derivatives'\]\)/);
  assert.match(source,/const VIEWER_SUBMISSION_STATUSES=new Set\(\['pending','admitted','initializing','uploading','committed'\]\)/);
  const dashboard=source.slice(source.indexOf('function dashboard()'),source.indexOf('\nfunction projectRows()'));
  const projectRows=source.slice(source.indexOf('function projectHead(project)'),source.indexOf('\nfunction taskLodNotice'));
  assert.match(dashboard,/metric\('Submitting',work\.submitting,'Viewer upload or node-admission work'\)/);
  assert.match(dashboard,/metric\('Processing now',work\.processing,`\$\{work\.queued\} queued · \$\{work\.finalizing\} finalizing in Viewer`\)/);
  assert.match(projectRows,/work\.submitting[\s\S]*work\.queued[\s\S]*work\.processing[\s\S]*work\.finalizing/);
  // Project rows show only non-zero activity, as labelled chips.
  assert.match(projectRows,/activityChip\(work\.submitting,'submitting'/);
  assert.match(projectRows,/activityChip\(work\.queued,'queued'/);
  assert.match(projectRows,/activityChip\(work\.processing,'processing'/);
  assert.match(projectRows,/activityChip\(work\.finalizing,'finalizing'/);
  assert.match(source,/attempt\.status==='queued_upstream'\?'Waiting for processing node'/);
});

test('dashboard and project rows render separate submitting, queued, engine, and finalizing counts',()=>{
  const taskPhaseCounts=new Function('NODE_PROCESSING_STATUSES','VIEWER_FINALIZATION_STATUSES','VIEWER_SUBMISSION_STATUSES',`${workspaceFunction('taskPhaseCounts','readWorkspaceView')};return taskPhaseCounts`)(new Set(['running']),new Set(['ingesting','derivatives']),new Set(['pending','admitted','initializing','uploading','committed']));
  const states=['uploading','queued_upstream','running','ingesting','derivatives'],tasks=states.map((status,index)=>({id:`task-${index}`,projectId:'project-1',latestAttempt:{status}})),state={tasks,projects:[{id:'project-1',displayName:'Status fixture',description:'Phase rendering'}],datasets:[],outputs:[],providers:[{enabled:true,runtimeHealth:'healthy'}],projectQuery:'',selectedProjectId:null};
  const metric=(label,value,description)=>`<article><strong>${label}</strong><b>${value}</b><small>${description}</small></article>`,esc=value=>String(value),badge=()=>'<span>active</span>',projectTree=()=>'',empty=()=>'',can=()=>false,treeIcon=()=>'',isProjectOpen=()=>false,projectActions=()=>'';
  const dashboard=new Function('state','metric','projectRows','esc','taskPhaseCounts','can','treeIcon',`${workspaceFunction('dashboard','projectRows')};return dashboard`) (state,metric,()=>'<div>projects</div>',esc,taskPhaseCounts,can,treeIcon)();
  const helpers=['countLabel','activityChip','taskNeedsAttention'].map(name=>{const at=source.indexOf(`function ${name}(`);return source.slice(at,source.indexOf('\n',at))}).join('\n');
  const projectRows=new Function('state','taskPhaseCounts','badge','projectTree','empty','esc','isProjectOpen','projectActions',`${helpers}\n${workspaceFunction('projectHead','taskLodNotice')};return projectRows`) (state,taskPhaseCounts,badge,projectTree,empty,esc,isProjectOpen,projectActions)();
  assert.match(dashboard,/<strong>Submitting<\/strong><b>1<\/b><small>Viewer upload or node-admission work<\/small>/);
  assert.match(dashboard,/<strong>Processing now<\/strong><b>1<\/b><small>1 queued · 2 finalizing in Viewer<\/small>/);
  for(const [label,count] of [['submitting',1],['queued',1],['processing',1],['finalizing',2]])assert.match(projectRows,new RegExp(`<span class="activity-chip ${label}">${count} ${label}<\\/span>`));
  assert.doesNotMatch(projectRows,/needs attention/,'no failed tasks, so no attention chip');
  assert.match(projectRows,/5 tasks/);
});

test('only an engine-running task displays processing-node progress',()=>{
  const logPanel=source.slice(source.indexOf('function logPanel('),source.indexOf('\n\nconst providerName'));
  assert.match(logPanel,/queued=attempt\.status==='queued_upstream'/);
  assert.match(logPanel,/running=attempt\.status==='running'/);
  assert.match(logPanel,/progress=running&&typeof attempt\.progress==='number'/);
  assert.match(logPanel,/Coordinator queued this task; waiting for a processing node\./);
  assert.match(source,/viewerStages=\{ingesting:'Viewer is ingesting completed results',derivatives:'Viewer is preparing derived outputs'\}/);
  assert.match(logPanel,/Processing node finished; Viewer is ingesting completed results\./);
  assert.match(logPanel,/Viewer is preparing derived outputs after node processing\./);
  assert.match(logPanel,/\$\{progress!==null\?`<span>\$\{Math\.round\(progress\*100\)\}% reported by processing node/);
});

test('task details render authoritative metrics and bounded sanitized API log tails',()=>{
  for(const label of ['Average GSD','Surveyed area','Source images','Reconstructed points','Georeferencing CRS','Processing duration','Outputs','Task disk usage'])assert.ok(source.includes(label),label);
  assert.match(source,/Some survey statistics are not available yet\. These fields are separate from node connection health\./);
  assert.match(source,/class="task-facts"/);
  assert.doesNotMatch(source,/class="task-metrics"/);
  for(const destination of ['Task settings','Processing history','Ground control points','Model files','Task files'])assert.ok(source.includes(destination),destination);
  for(const action of ['task-gcp','task-settings','task-files','task-history'])assert.ok(source.includes(action),action);
  assert.match(source,/aria-controls=/);
  assert.match(css,/prefers-reduced-motion/);
  assert.match(source,/logLimit=100/);
  assert.match(source,/\.slice\(-100\)/);
  assert.match(source,/Processing node is running; live output refreshes every five seconds/);
  assert.match(source,/setInterval\(\(\)=>refreshTaskDetails\(task\.id,true\),5000\)/);
  assert.match(source,/Latest 100 recorded lines/);
  assert.match(source,/const pending=taskDetailRefreshes\.get\(taskId\)/);
  assert.match(source,/if\(!task\|\|\(pending&&pending\.current\(\)\)\)return;/);
  assert.match(source,/download-logs/);
  assert.match(source,/fullscreen-logs/);
  assert.match(source,/artifactActions\(output,/);
  assert.match(source,/function taskQuickActions\(task\)/);
  assert.match(source,/activePublished&&item\.status==='published'\)\|\|outputs\.find\(item=>item\.status==='ready'&&item\.attemptId\)/);
  assert.match(source,/output\.status==='ready'&&output\.attemptId&&can\('viewer\.processing\.publish'\)/);
  assert.match(source,/button\('open-review',output\.attemptId,'View',true,'tabindex="-1"'\)/);
  assert.match(source,/if\(!readOnly&&canShareOutput\(output\)\)/);
  for(const label of ["'View'","'Download'","'Model report'","'Share'"])assert.ok(source.includes(label),label);
  assert.match(source,/class="task-quick-actions row-actions"/);
  assert.match(source,/class="task-summary-toggle"/);
  assert.match(css,/\.task-quick-actions .*min-height:46px/);
  for(const field of ['averageGsdM','surveyedAreaM2','taskImageInventory','reconstructedPointCount','georeferencingCrs','processingDurationMs','processingStatus','outputCount','taskDiskUsageBytes'])assert.ok(processingApi.includes(field),field);
  assert.ok(source.includes('formatGsd(metrics.averageGsdM,units)'));
  assert.ok(source.includes('formatArea(metrics.surveyedAreaM2,units)'));
  assert.match(source,/groupedNumber\(value\)/);
  assert.match(processingApi,/assetKinds:\[\.\.\.new Set/);
  assert.doesNotMatch(processingApi,/requestedBySubject|createdBy\s*===\s*req\.actorId/);
});

test('published orthophoto previews use the real authenticated derivative and fail closed',()=>{
  assert.match(source,/output\.activePublished&&output\.status==='published'/);
  assert.match(source,/output\.assetKinds\.includes\('ortho'\)/);
  assert.match(source,/openGeoTiff\(`\/api\/v1\/processing\/outputs\/\$\{encodeURIComponent\(outputId\)\}\/assets\/ortho`/);
  assert.match(source,/Authorization:`Bearer \$\{state\.token\}`/);
  assert.match(source,/allowFullFile:false/);
  assert.match(source,/image\.readRGB/);
  assert.match(source,/enableAlpha:true/);
  assert.match(source,/parseFiniteGdalNoData\(image\.getGDALNoData\(\)\)/);
  assert.match(source,/isRgbNoData\(/);
  assert.match(source,/toDataURL\('image\/png'\)/);
  assert.doesNotMatch(source,/pixels\.data\[target\+3\]=255/);
  assert.match(source,/Preview unavailable/);
  assert.doesNotMatch(source,/placeholder.*orthophoto|mock.*orthophoto/i);
});

test('server imports hand off to a persistent workspace activity feed',()=>{
  assert.match(source,/pagedApi\('\/api\/v1\/operations','operations'\)/);
  assert.match(source,/id="import-activity"/);
  assert.match(source,/Import activity/);
  assert.match(source,/Source: \$\{esc\(operationSource\(operation\)\)\}/);
  assert.match(source,/Phase: \$\{esc\(progress\.phase\)\}/);
  assert.match(source,/Worker heartbeat/);
  assert.match(source,/data-action="retry-operation"/);
  assert.match(sidebar,/\['background', 'Background work'\]/);
  assert.match(source,/background-work-count/);
  assert.match(source,/OPERATION_ACTIVE=new Set\(\['queued','leased','awaiting_derivatives'\]\)/);
  assert.match(source,/operation\.status==='awaiting_derivatives'\?'Waiting for required derivatives'/);
  assert.match(source,/result\.operation\.status==='awaiting_derivatives'\?'Required derivative queued for retry':recovery\?'Recovery version queued; the existing model remains safe':'Import queued for retry'/);
  assert.match(source,/function background\(\)/);
  assert.match(source,/\/api\/v1\/operations\/\$\{encodeURIComponent\(id\)\}\/retry/);
  assert.match(source,/pagedApi\('\/api\/v1\/processing\/derivatives','derivatives'\)/);
  assert.match(source,/\/api\/v1\/processing\/derivatives\/\$\{encodeURIComponent\(id\)\}\/retry/);
  assert.match(source,/\/api\/v1\/processing\/outputs\/\$\{encodeURIComponent\(outputId\)\}\/derivatives\/tiles/);
  assert.match(source,/Generate 3D tiles/);
  assert.match(source,/lod\.jobId/);
  assert.match(source,/lod\.canRetry/);
  assert.match(source,/3D tiles disabled by server/);
  assert.match(source,/Using full mesh fallback/);
  assert.match(source,/authenticated download/);
  assert.match(source,/manualRetryCount/);
  assert.match(source,/data-derivative-id/);
  assert.match(source,/Waiting for derivative worker/);
  assert.match(source,/job\.result\?\.summary/);
  assert.match(processingApi,/requestOptionalLodDerivative/);
  assert.match(source,/The original (?:model|input) remains available/);
  assert.match(source,/rememberOperation\(result\.operation\);modal\.close\(\)/);
  assert.match(source,/scheduleOperationRefresh\(500\)/);
  assert.doesNotMatch(source,/while\(modal\.open\)/);
  assert.match(css,/\.import-activity/);
  assert.match(css,/\.operation-progress/);
  assert.match(source,/backgroundImportLimit:3/);
  assert.match(source,/backgroundDerivativeLimit:3/);
  assert.match(source,/id="background-search-form"/);
  assert.match(source,/load-more-background/);
  assert.match(source,/view-all-background/);
  const phases=fs.readFileSync(path.join(root,'workspace-operation-progress.mjs'),'utf8');
  assert.match(phases,/KNOWN_PHASES = new Set/);assert.match(source,/operationPhaseLabel\(operation\)/);
  for(const phase of ['existing_model','validating_source','materializing_recovery','copying_photos'])assert.ok(phases.includes(phase),phase);
  assert.match(source,/operation\.type==='lod_recovery'/);
  assert.match(source,/Retry recovery/);
});

test('eligible LOD recovery creates a new immutable version through the DTO endpoint',()=>{
  assert.match(source,/recovery\?\.kind==='new_version'&&recovery\.eligible/);
  assert.match(source,/Create recovery version/);
  assert.match(source,/data-endpoint=/);
  assert.match(source,/function createLodRecovery/);
  assert.match(source,/endpoint!==expected/);
  assert.match(source,/headers:\{'Idempotency-Key':crypto\.randomUUID\(\)\}/);
  assert.match(source,/rememberOperation\(result\.operation\)/);
  assert.match(source,/existing model version remains safe and unchanged/);
});

test('providers are master-detail and diagnostics owns storage health and trash',()=>{
  assert.match(source,/provider-master-detail/);
  assert.match(source,/API token/);
  assert.match(source,/Detect & add node/);
  assert.match(source,/API token \(if required\)/);
  assert.match(source,/Not required/);
  assert.match(source,/Detected \$\{providerName\(provider\.type\)\}/);
  assert.match(source,/API version/);
  assert.match(source,/Processing engine/);
  assert.match(source,/Queue/);
  assert.match(source,/provider-option-list/);
  assert.match(source,/Processing presets/);
  assert.doesNotMatch(source,/aria-label="Detected processing options"/);
  assert.doesNotMatch(source,/select\('Type','type'/);
  assert.doesNotMatch(source,/name="admissionLimit"/);
  assert.match(source,/Secrets are write-only/);
  assert.match(source,/function diagnostics/);
  assert.match(source,/Storage trash & recovery/);
  assert.match(source,/function trash\(\)/);
  assert.match(source,/Recycle Bin unavailable/);
  assert.match(source,/grouped summaries|trash-summary/);
  assert.match(source,/Queue & provider health/);
});

test('diagnostic storage cards use measured usage, with filesystem capacity separate',()=>{
  assert.match(source,/function storageSpaceMetrics/);
  assert.match(source,/typeof value==='number'&&Number\.isFinite\(value\)&&value>=0/);
  assert.match(source,/available<=total\?total-available/);
  assert.match(source,/finiteStorageNumber\(item\.available\)/);
  assert.match(source,/storageUsageCards\(state\.storage\?\.usage\)/);
  assert.match(source,/bytes\(usage\.totalBytes\)/);
  assert.match(source,/bytes\(space\.availableBytes\)/);
  assert.match(source,/not a folder subtotal/);
});

test('diagnostics provides grouped paginated global runs with retained logs and accessible retry',()=>{
  assert.match(source,/\/api\/v1\/diagnostics\/runs\?limit=20/);
  assert.match(source,/function globalDiagnosticHistory/);
  assert.match(source,/Processing run history/);
  assert.match(source,/diagnostic-project-group/);
  assert.match(source,/diagnostic-task-group/);
  assert.match(source,/load-more-diagnostic-runs/);
  assert.match(source,/diagnostic\.logs\|\|\[\]/);
  assert.match(source,/retry-attempt-diagnostics/);
  assert.match(source,/retry-global-attempt-diagnostics/);
  assert.match(source,/aria-controls=/);
  assert.match(source,/function loadTaskAttemptDiagnostics/);
  assert.match(source,/function loadGlobalAttemptDiagnostics/);
});
