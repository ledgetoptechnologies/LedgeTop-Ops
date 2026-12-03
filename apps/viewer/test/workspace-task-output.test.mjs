import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../workspace-projects.js',import.meta.url),'utf8');
function fixture(api){
 const task={id:'task',datasetId:'dataset',latestAttempt:{id:'attempt',status:'running',progress:.42}};
 const state={token:'session',tasks:[task],taskDetails:{task:{attempt:task.latestAttempt,logs:[{message:'old tail'}]}},expandedTaskId:null};
 const context=vm.createContext({state,api,ACTIVE:new Set(['running']),LIVE_ATTEMPT_STATUSES:new Set(['pending','admitted','initializing','uploading','committed','queued_upstream','running','ingesting','derivatives']),can:()=>true,esc:value=>String(value).replaceAll('<','&lt;'),refreshGcpWorkspace:async()=>{},content:{querySelector:()=>null},render:()=>{},CSS:{escape:x=>x},projectDataGeneration:0});
 for(const name of ['taskOutputStage','logPanel'])vm.runInContext(source.split(/\r?\n/).find(line=>line.startsWith(`function ${name}(`)),context);
 vm.runInContext(source.slice(source.indexOf('function taskEditActive('),source.indexOf('function patchSelectedTaskDetail(')),context);
 vm.runInContext(source.slice(source.indexOf('const taskDetailRefreshes='),source.indexOf('function newProjectModal(')),context);
 return{state,context,task};
}
test('stage is derived only from recognized processing start markers, with honest fallback',()=>{
 const {context}=fixture();const stage=context.taskOutputStage;
 assert.equal(stage({status:'running'},[{message:'[INFO] Running odm_dem stage'}]),'Elevation models');
 assert.equal(stage({status:'running'},[{message:'Running opensfm'},{message:'Finished odm_dem'}]),'Camera reconstruction');
 assert.match(stage({status:'running'},[{message:'--rerun-from odm_dem'}]),/not reported/);
 assert.equal(stage({status:'ingesting'},[{message:'Running odm_dem'}]),'Viewer is ingesting completed results');
});
test('the pre-upload check is shown only from the verification snapshot, never from log text',()=>{
 const {context}=fixture();const stage=context.taskOutputStage,line={message:'Verifying photos 3 of 7'};
 for(const status of ['pending','admitted','initializing','uploading','committed'])assert.equal(stage({status},[],{state:'verifying',verified:3,photoCount:7}),'Verifying photos 3 of 7',status);
 assert.equal(stage({status:'admitted'},[],{state:'verified',photoCount:7}),'All 7 photos verified');
 // After the check, the upload count comes from the attempt, capped at the photo total (auxiliary files follow the photos).
 assert.equal(stage({status:'uploading',uploadedFileCount:40},[],{state:'verified',photoCount:70}),'Uploading photos 40 of 70');
 assert.equal(stage({status:'uploading',uploadedFileCount:71},[],{state:'verified',photoCount:70}),'Uploading photos 70 of 70');
 assert.equal(stage({status:'uploading'},[],{state:'verified',photoCount:70}),'All 70 photos verified','no count, no upload line');
 assert.equal(stage({status:'admitted'},[line],{state:'retry_wait',retryAt:'2026-12-03T00:00:00.000Z'}),'Waiting to retry');
 assert.equal(stage({status:'admitted'},[line],{state:'stalled'}),'Worker stopped; waiting for a new worker');
 assert.equal(stage({status:'admitted'},[line],null),'admitted','a historical count line is not active');
 for(const bad of [{state:'verifying',verified:8,photoCount:7},{state:'verifying',verified:-1,photoCount:7},{state:'verifying',verified:1.5,photoCount:7},{state:'verifying'},{state:'verified'},{state:'other'}])assert.equal(stage({status:'admitted'},[],bad),'admitted',JSON.stringify(bad));
 assert.equal(stage({status:'failed'},[],{state:'verifying',verified:3,photoCount:7}),'failed');
});
test('a full or quiet poll carries the snapshot; a failed refresh never shows verifying',async()=>{
 let fail=false;const verification={state:'verifying',verified:2,photoCount:7};
 const f=fixture(async path=>{if(path==='/api/v1/tasks/task')return{task:{...f.task,latestAttempt:{id:'attempt',status:'admitted'}}};if(path.includes('/attempts/attempt?')){if(fail)throw Error('offline');return{attempt:{id:'attempt',status:'admitted'},logs:[],verification};}return{}});
 const shown=()=>f.context.logPanel(f.task,f.state.taskDetails.task.attempt,f.state.taskDetails.task.logs).match(/role="status"><strong>([^<]+)/)[1];
 await f.context.refreshTaskDetails('task',false);assert.equal(shown(),'Verifying photos 2 of 7','full poll');
 verification.verified=5;await f.context.refreshTaskDetails('task',true);assert.equal(shown(),'Verifying photos 5 of 7','quiet poll');
 fail=true;await f.context.refreshTaskDetails('task',true);assert.equal(f.state.taskDetails.task.logsError,true);assert.equal(shown(),'admitted','failed refresh is not active');
});
test('output displays bounded source progress and escaped text, and obeys read permission',()=>{
 const {context,state,task}=fixture();const html=context.logPanel(task,task.latestAttempt,[{message:'<script>bad</script>'}]);
 assert.match(html,/42% reported by processing node/);assert.match(html,/&lt;script>/);assert.doesNotMatch(html,/<script>/);
 assert.doesNotMatch(context.logPanel(task,{id:'a',status:'running'},[]),/<progress/);
 state.taskDetails.task.logsError=true;assert.match(context.logPanel(task,task.latestAttempt,[]),/could not be refreshed/);
 context.can=()=>false;assert.equal(context.logPanel(task,task.latestAttempt,[]),'');
});
test('poll is single-flight and retains prior tail on transient failure',async()=>{
 let release,calls=0;const pending=new Promise(resolve=>release=resolve);
 const f=fixture(async path=>{calls++;if(path.includes('/attempts/attempt?'))throw Error('offline');if(path==='/api/v1/tasks/task')return pending;return{}});
 const first=f.context.refreshTaskDetails('task',true);await f.context.refreshTaskDetails('task',true);assert.equal(calls,4,'task, storage, attempts and the attempt; GCP data is read by the editor, not task details');
 release({task:f.task});await first;assert.equal(f.state.taskDetails.task.logs[0].message,'old tail');assert.equal(f.state.taskDetails.task.logsError,true);
});
test('new attempt is fetched before displaying logs, never paired with preceding tail',async()=>{
 const calls=[];const f=fixture(async path=>{calls.push(path);if(path==='/api/v1/tasks/task')return{task:{...f.task,latestAttempt:{id:'new',status:'running'}}};if(path.includes('/attempts/new?'))return{attempt:{id:'new',status:'running'},logs:[{message:'new output'}]};if(path.includes('/attempts/attempt?'))return{attempt:{id:'attempt'},logs:[{message:'wrong output'}]};return{}});
 await f.context.refreshTaskDetails('task',true);assert.equal(f.state.taskDetails.task.attempt.id,'new');assert.equal(f.state.taskDetails.task.logs[0].message,'new output');assert.ok(calls.some(path=>path.includes('/attempts/new?')));
});
test('authorization changes discard an in-flight poll',async()=>{
 let release;const pending=new Promise(resolve=>release=resolve);const f=fixture(async()=>pending);const previous=f.state.taskDetails.task;
 const run=f.context.refreshTaskDetails('task',true);f.state.token=null;release({});await run;assert.equal(f.state.taskDetails.task,previous);
});

test('quiet output refresh preserves scroll and focus without rebuilding the workspace',async()=>{
 let polls=0;const f=fixture(async path=>path==='/api/v1/tasks/task'?{task:f.task}:path.includes('/attempts/attempt?')?{attempt:f.task.latestAttempt,logs:[{message:`fresh ${++polls}`}]}:{});
 f.state.expandedTaskId='task';let folderPatches=0;
 // The panel is patched in place (never replaced), so the focused element and its scroll position survive.
 const node=html=>html==null?null:{innerHTML:html,childNodes:[html],textContent:html,replaceChildren(...nodes){this.innerHTML=nodes.join('')}};
 const parsed=html=>{const pick=re=>html.match(re)?.[1]??null,parts={'.subsection-heading p':node(pick(/<h3>Task output<\/h3><p>([\s\S]*?)<\/p>/)),'.task-output-status':node(pick(/<div class="task-output-status" role="status">([\s\S]*?)<\/div>/)),'.form-note':node(pick(/<p class="form-note"[^>]*>([\s\S]*?)<\/p>/)),'.log-tail':node(pick(/<pre class="log-tail"[^>]*>([\s\S]*?)<\/pre>/))};return html?{querySelector:selector=>parts[selector]}:null};
 const heading=node('old heading'),status=node('old status'),tail={textContent:'old tail',scrollTop:80,scrollHeight:900,clientHeight:200,before:()=>assert.fail('no error note expected')};
 const panel={querySelector:selector=>({'.subsection-heading p':heading,'.task-output-status':status,'.form-note':null,'.log-tail':tail})[selector],replaceWith:()=>assert.fail('quiet poll must not replace the output panel')};
 f.context.content={querySelector:()=>panel};
 f.context.document={activeElement:tail,createElement:tag=>{assert.equal(tag,'template');const template={content:{firstElementChild:null}};Object.defineProperty(template,'innerHTML',{set:html=>template.content.firstElementChild=parsed(html)});return template}};
 f.context.patchProjectTree=()=>{folderPatches++;return false};
 f.context.render=()=>assert.fail('quiet poll must not rerender the whole workspace');
 await f.context.refreshTaskDetails('task',true);
 assert.match(tail.textContent,/fresh 1$/);assert.match(status.innerHTML,/42% reported by processing node/);assert.match(heading.innerHTML,/Latest 100 recorded lines/);
 assert.equal(tail.scrollTop,80);assert.equal(f.context.document.activeElement,tail);assert.equal(folderPatches,1);
 tail.scrollTop=700;await f.context.refreshTaskDetails('task',true);
 assert.match(tail.textContent,/fresh 2$/);assert.equal(tail.scrollTop,900,'tail follows new output only when already at end');assert.equal(f.context.document.activeElement,tail);
});

test('a cached active check for run A is not shown once a project poll names run B, even before or without B\'s details',async()=>{
 let failB=true;const verification={state:'verifying',verified:2,photoCount:7};
 const f=fixture(async path=>{if(path==='/api/v1/tasks/task')throw Error('task read failed');if(path.includes('/attempts/attempt?'))return{attempt:{id:'attempt',status:'admitted'},logs:[],verification};if(path.includes('/attempts/b?')){if(failB)throw Error('offline');return{attempt:{id:'b',status:'pending'},logs:[],verification:null};}return{}});
 const shown=()=>{const task=f.state.tasks[0],detail=f.state.taskDetails.task;return f.context.logPanel(task,detail.attempt||task.latestAttempt,detail.logs).match(/role="status"><strong>([^<]+)/)[1];};
 f.state.tasks=[{...f.task,latestAttempt:{id:'attempt',status:'admitted'}}];
 await f.context.refreshTaskDetails('task',true);
 assert.equal(shown(),'Verifying photos 2 of 7','a fresh same-run response shows even though the ancillary task read failed');
 f.state.tasks=[{...f.state.tasks[0],latestAttempt:{id:'b',status:'pending'}}]; // the warm project poll names run B
 assert.equal(f.state.taskDetails.task.attempt.id,'attempt','run A is still the cached detail');
 assert.doesNotMatch(shown(),/Verifying photos/,'painted before B\'s details: A\'s check is not shown as active');
 await f.context.refreshTaskDetails('task',true);
 assert.doesNotMatch(shown(),/Verifying photos/,'B\'s detail read failed: still not active');
});

test('a project poll that names run B clears run A\'s painted check in a focused panel, before B\'s details and without touching the tail',()=>{
 const f=fixture(async()=>{throw Error('B details are still pending');});
 vm.runInContext(source.slice(source.indexOf('function patchSelectedTaskDetail('),source.indexOf('// Updates one row in place from fresh markup')),f.context);
 Object.assign(f.state,{selectedProjectId:'p',expandedTaskId:'task',taskPage:null,datasets:[]});
 f.state.tasks=[{...f.task,projectId:'p',latestAttempt:{id:'attempt',status:'admitted'}}];
 f.state.taskDetails.task={attempt:{id:'attempt',status:'admitted'},logs:[{message:'Verifying photos 2 of 7'}],verification:{state:'verifying',verified:2,photoCount:7}};
 f.context.taskDetail=(task)=>`<div>${f.context.logPanel(task,f.state.taskDetails.task.attempt,f.state.taskDetails.task.logs)}</div>`;
 f.context.currentWorkspaceNavigationState=()=>({});
 const node=html=>html==null?null:{innerHTML:html,childNodes:[html],replaceChildren(...nodes){this.innerHTML=nodes.join('')}};
 const pick=(html,re)=>html.match(re)?.[1]??null;
 const panelOf=html=>({dataset:{taskOutput:'task'},parts:{'.subsection-heading p':node(pick(html,/<h3>Task output<\/h3><p>([\s\S]*?)<\/p>/)),'.task-output-status':node(pick(html,/<div class="task-output-status" role="status">([\s\S]*?)<\/div>/))},querySelector(selector){return this.parts[selector]??null;}});
 const painted=panelOf(f.context.taskDetail(f.state.tasks[0])),tail={textContent:'[] INFO Verifying photos 2 of 7',scrollTop:80};
 assert.match(painted.parts['.task-output-status'].innerHTML,/Verifying photos 2 of 7/,'run A\'s check is painted');
 const region={innerHTML:'painted',contains:element=>element===tail,querySelector:selector=>selector==='[data-task-output]'?painted:selector==='.log-tail'?tail:null,replaceChildren:()=>assert.fail('a focused region is never rebuilt')};
 f.context.content={querySelector:selector=>selector==='[data-project-task="task"]'?{querySelector:inner=>inner==='.task-detail-motion'?region:null}:null};
 f.context.document={activeElement:tail,createElement:()=>{const template={content:{querySelector:selector=>selector==='[data-task-output="task"]'?panelOf(template.html):null}};Object.defineProperty(template,'innerHTML',{get:()=>template.html,set:html=>{template.html=html;}});return template;}};
 assert.equal(f.context.patchSelectedTaskDetail(),true,'held while focused');
 assert.match(painted.parts['.task-output-status'].innerHTML,/Verifying photos 2 of 7/,'control: the same run keeps its live check');
 f.state.tasks=[{...f.state.tasks[0],latestAttempt:{id:'b',status:'pending'}}]; // the warm project poll names run B; A's detail is still cached
 assert.equal(f.context.patchSelectedTaskDetail(),true,'still held while focused');
 assert.doesNotMatch(painted.parts['.task-output-status'].innerHTML,/Verifying photos/,'A\'s check is no longer shown as active');
 assert.equal(tail.textContent,'[] INFO Verifying photos 2 of 7','the historical log text stays');assert.equal(tail.scrollTop,80);assert.equal(f.context.document.activeElement,tail);
});

test('a warm poll to a failed run B clears run A\'s painted check even though the real task layout has no output panel for B',()=>{
 const f=fixture(async()=>{throw Error('unused');});
 vm.runInContext(source.split(/\r?\n/).find(line=>line.startsWith('function taskDetail(')),f.context);
 vm.runInContext(source.slice(source.indexOf('function patchSelectedTaskDetail('),source.indexOf('// Updates one row in place from fresh markup')),f.context);
 Object.assign(f.context,{empty:text=>`<p>${text}</p>`,button:()=>'',dangerButton:()=>'',activeTaskAction:()=>'',datasetActions:()=>'',taskFact:()=>'',formatGsd:String,formatArea:String,bytes:String,orthophotoPreview:()=>'',currentWorkspaceNavigationState:()=>({})});
 Object.assign(f.state,{selectedProjectId:'p',expandedTaskId:'task',taskPage:null,datasets:[],outputs:[],projects:[{id:'p',status:'active'}]});
 f.state.tasks=[{...f.task,projectId:'p',status:'active',latestAttempt:{id:'b',status:'failed'}}]; // the warm project poll names failed run B
 f.state.taskDetails.task={attempt:{id:'attempt',status:'admitted'},logs:[{message:'Verifying photos 2 of 7'}],verification:{state:'verifying',verified:2,photoCount:7}};
 const status={innerHTML:'<strong>Verifying photos 2 of 7</strong>'},tail={textContent:'[] INFO Verifying photos 2 of 7',scrollTop:80};
 const region={innerHTML:'painted',contains:element=>element===tail,querySelector:selector=>selector==='.log-tail'?tail:null,replaceChildren:()=>assert.fail('a focused region is never rebuilt')};
 f.context.content={querySelector:selector=>selector==='[data-task-output="task"] .task-output-status'?status:selector==='[data-project-task="task"]'?{querySelector:inner=>inner==='.task-detail-motion'?region:null}:null};
 let fresh='';f.context.document={activeElement:tail,createElement:()=>{const template={content:{querySelector:()=>null}};Object.defineProperty(template,'innerHTML',{get:()=>fresh,set:html=>{fresh=html;}});return template;}};
 assert.equal(f.context.patchSelectedTaskDetail(),true,'held while focused');
 assert.doesNotMatch(fresh,/data-task-output/,'the real layout for a failed run has no output panel');
 assert.doesNotMatch(status.innerHTML,/Verifying photos/,'A\'s check is cleared anyway');assert.equal(f.state.taskDetails.task.verification,null);
 assert.equal(tail.textContent,'[] INFO Verifying photos 2 of 7','the historical tail stays');assert.equal(tail.scrollTop,80);assert.equal(f.context.document.activeElement,tail);
});

test('a quiet refresh that learns of run B clears run A\'s check before B\'s own details arrive',async()=>{
 let releaseB,askedB=false;const heldB=new Promise(resolve=>releaseB=resolve);
 const f=fixture(async path=>{if(path==='/api/v1/tasks/task')return{task:{...f.task,latestAttempt:{id:'b',status:'pending'}}};if(path.includes('/attempts/attempt?'))return{attempt:{id:'attempt',status:'admitted'},logs:[],verification:{state:'verifying',verified:2,photoCount:7}};if(path.includes('/attempts/b?')){askedB=true;return heldB;}return{};});
 f.state.tasks=[{...f.task,latestAttempt:{id:'attempt',status:'admitted'}}];
 f.state.taskDetails.task={attempt:{id:'attempt',status:'admitted'},logs:[],verification:{state:'verifying',verified:2,photoCount:7}};
 const status={innerHTML:'<strong>Verifying photos 2 of 7</strong>'};
 f.context.content={querySelector:selector=>selector==='[data-task-output="task"] .task-output-status'?status:null};
 const run=f.context.refreshTaskDetails('task',true);
 for(let i=0;i<20&&!askedB;i++)await new Promise(resolve=>setImmediate(resolve));
 assert.ok(askedB,'B\'s details are requested and still held');
 assert.equal(f.state.taskDetails.task.verification,null,'A\'s check is gone from state at once');
 assert.doesNotMatch(status.innerHTML,/Verifying photos/,'and from the painted status');
 releaseB({attempt:{id:'b',status:'pending'},logs:[]});await run;
 assert.equal(f.state.taskDetails.task.attempt.id,'b');
});
