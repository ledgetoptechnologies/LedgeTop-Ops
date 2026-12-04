import { waitForDevToolsPort } from './devtools-port.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnBrowser,stopBrowser} from './browser-launch.mjs';
import {createServer} from 'node:http';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {acquireBrowserHarnessLock} from './browser-lock.mjs';
import {createServer as createViteServer} from 'vite';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..'),delay=ms=>new Promise(r=>setTimeout(r,ms));
async function bounded(promise,ms,label){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(`${label} timed out after ${ms}ms`)),ms);})]);}finally{clearTimeout(timer);}}
class Cdp {
  constructor(socket){this.socket=socket;this.id=0;this.pending=new Map();this.errors=[];this.choosers=[];socket.addEventListener('message',event=>{const value=JSON.parse(event.data),p=this.pending.get(value.id);if(value.method==='Page.fileChooserOpened')this.choosers.push(value.params);if(value.method==='Runtime.exceptionThrown')this.errors.push(value.params.exceptionDetails);if(p){this.pending.delete(value.id);clearTimeout(p.timer);value.error?p.reject(new Error(value.error.message)):p.resolve(value.result);}});}
  static async connect(url){const socket=new WebSocket(url);try{await bounded(new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});}),5000,'CDP connection');return new Cdp(socket);}catch(error){socket.close();throw error;}}
  command(method,params={}){const id=++this.id;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new Error(`CDP timeout ${method}`));},12000);this.pending.set(id,{resolve,reject,timer});this.socket.send(JSON.stringify({id,method,params}));});}
  async eval(expression){const r=await this.command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result?.value;}
  close(){this.socket.close();for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error('CDP fixture closed'));}this.pending.clear();}
}
async function until(fn){const end=Date.now()+10000;while(Date.now()<end){if(await fn())return;await delay(30);}throw new Error('Fixture timeout');}
const html=`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/workspace.css"><link rel="stylesheet" href="/workspace-management.css"><dialog class="workspace-modal" open><header class="modal-heading"><h2>New task</h2></header><div id="host"></div></dialog><script type="module">
import {mountNewTask} from '/workspace-new-task.mjs';
import {createWorkspaceRecovery} from '/workspace-recovery.mjs';
import {mountGcpEditor} from '/workspace-gcp-editor.mjs';
const calls=[];let mode='pc',datasetStatus='draft',submitCount=0,complete=null,handle,releaseRead;
function jpeg(){const data=new Uint8Array(174),v=new DataView(data.buffer),base=12;data.set([255,216,255,225,0,168,69,120,105,102,0,0]);data.set([73,73],base);const u16=(o,n)=>v.setUint16(base+o,n,true),u32=(o,n)=>v.setUint32(base+o,n,true);u16(2,42);u32(4,8);u16(8,1);u16(10,0x8825);u16(12,4);u32(14,1);u32(18,26);u16(26,6);[[1,2,2,'N'],[2,5,3,104],[3,2,2,'W'],[4,5,3,128],[16,2,2,'T'],[17,5,1,152]].forEach(([tag,type,count,value],i)=>{const at=28+i*12;u16(at,tag);u16(at+2,type);u32(at+4,count);if(type===2)data[base+at+8]=value.charCodeAt(0);else u32(at+8,value);});[45,30,0,90,15,0,123].forEach((value,i)=>{u32(104+i*8,value);u32(108+i*8,1);});data.set([255,217],172);return data;}
const provider={id:'node',displayName:'Test node',type:'nodeodm',enabled:true,capabilityFingerprint:'fp',lastHealth:'healthy',lastHealthAt:new Date().toISOString(),capabilities:{options:[...['pc-ept','gltf','3d-tiles'].map(name=>({name,type:'bool',value:true})),{name:'auto-boundary',type:'bool',value:true},{name:'crop',type:'float',value:3}]}};
const basePresets=[{id:'preset',displayName:'Good preset',enabled:true,providerType:'nodeodm',capabilityFingerprint:'fp',options:{crop:2}},{id:'wrong',displayName:'Wrong preset',enabled:true,providerType:'nodeodm',capabilityFingerprint:'other'}];let currentPresets=structuredClone(basePresets);
const api=async(url,opts={})=>{if(opts.signal?.aborted)throw new DOMException('Cancelled','AbortError');if(opts.beforeDispatch){const hold=window.fixture?.holdDispatch;if(hold&&(hold===true||hold(url,opts.method||'GET'))){window.fixture.holdDispatch=false;await new Promise(resolve=>window.fixture.releaseDispatch=resolve);}(await opts.beforeDispatch())();}calls.push({url,method:opts.method||'GET',body:opts.body,headers:opts.headers});
 if(url==='/api/v1/processing/providers/node/capabilities/refresh')return{capabilities:provider.capabilities,fingerprint:window.fixture?.changeCapabilities&&(datasetStatus==='finalized'||window.fixture.changeNow)?'changed':'fp'};
 if(url.startsWith('/api/v1/processing/providers'))return{providers:[window.fixture?.changeCapabilities&&(datasetStatus==='finalized'||window.fixture.changeNow)?{...provider,capabilityFingerprint:'changed'}:provider]};
 if(url==='/api/v1/processing/presets/default'){currentPresets=currentPresets.map(item=>({...item,isDefault:item.id===opts.body.presetId}));return{presets:currentPresets};}
 if(url==='/api/v1/processing/presets'){if(!opts.method||opts.method==='GET')return{presets:currentPresets};if(window.fixture.failPreset){window.fixture.failPreset=false;throw new Error('Preset connection interrupted');}const preset={...opts.body,id:'saved-preset',providerType:'nodeodm',capabilityFingerprint:'fp'};currentPresets=[...currentPresets.filter(item=>item.id!==preset.id),preset];return{preset};}
 if(url.startsWith('/api/v1/dataset-imports/browse')){if(window.fixture?.holdBrowse)await new Promise(resolve=>window.fixture.releaseBrowse=resolve);return{path:'raw',parentPath:'',entries:window.fixture?.browseEntries||[{name:'flight',relativePath:'raw/flight',kind:'folder'}],nextOffset:null};}
 if(url==='/api/v1/dataset-imports/photo-preview'){if(window.fixture?.holdPreview){window.fixture.previewSignal=opts.signal;await new Promise(resolve=>window.fixture.releasePreview=resolve);}return{points:[{latitude:45.5,longitude:-90.25,name:'Server photo'}],missingGpsCount:0,unscannedCount:0,...(window.fixture?.previewDuplicates?{duplicates:window.fixture.previewDuplicates}:{})};}
 if(url==='/api/v1/dataset-imports/duplicates')return window.fixture.duplicates||{count:0,choices:[]};
 if(url==='/api/v1/dataset-imports/copy'){const key=opts.headers?.['Idempotency-Key'],print=JSON.stringify(opts.body),receipts=window.fixture.copyReceipts??=new Map(),prior=receipts.get(key);
  // Like the server: a reused key with another body conflicts, a recorded refusal replays, and a copy committed without a
  // recorded reply answers with its operation only, which names the dataset.
  if(prior&&prior.print!==print)throw window.fixture.refuse('Idempotency-Key was reused with a different request',409,'idempotency_conflict');
  if(prior?.refused)throw window.fixture.refuse('the project already has a dataset with this name',409,'dataset_name_conflict');
  if(prior){datasetStatus='finalizing';return{operation:{id:'copy',type:'raw_photo_copy',status:'queued',datasetId:'dataset'}};}
  if(window.fixture.copyNameTaken){window.fixture.copyNameTaken=false;receipts.set(key,{print,refused:true});throw window.fixture.refuse('the project already has a dataset with this name',409,'dataset_name_conflict');}
  receipts.set(key,{print});window.fixture.copyCommits=(window.fixture.copyCommits||0)+1;
  if(window.fixture.copyLoseReply){window.fixture.copyLoseReply=false;throw new Error('The connection closed before the reply.');}
  datasetStatus='finalizing';return{dataset:{id:'dataset',...(window.fixture.copyDatasetMetadata?{metadata:window.fixture.copyDatasetMetadata}:{})},operation:{id:'copy',type:'raw_photo_copy',datasetId:'dataset',status:'queued',...(window.fixture.copyOperationSource?{source:window.fixture.copyOperationSource}:{})}};}
 if(url==='/api/v1/datasets'){if(window.fixture.refuseDatasetCreate){window.fixture.refuseDatasetCreate=false;throw window.fixture.refuse('the project already has a dataset with this name',409,'dataset_name_conflict');}if(window.fixture.failDatasetCreate){window.fixture.failDatasetCreate=false;throw new Error('Dataset request interrupted');}return{dataset:{id:'dataset'}};}
 if(url.endsWith('/uploads'))return{uploadToken:'scoped',upload:{id:'upload',datasetId:'dataset',status:'open',chunkSize:2,files:opts.body.files.map(file=>({...file,chunkCount:Math.ceil(file.byteSize/2),missingChunks:Array.from({length:Math.ceil(file.byteSize/2)},(_,i)=>i)}))}};
 if(url.endsWith('/finalize')){datasetStatus='finalizing';return{operation:{id:'assemble',type:'upload_finalize',datasetId:'dataset',status:'queued'}};}
 if(url.startsWith('/api/v1/operations?'))return{operations:window.fixture.operationsList||[],nextCursor:null};
 if(url.startsWith('/api/v1/operations/')&&window.fixture.nextOperation){const operation=window.fixture.nextOperation;window.fixture.nextOperation=null;return{operation};}
 if(url.startsWith('/api/v1/operations/')&&window.fixture.operationState){const operation={id:url.split('/').pop(),type:url.endsWith('/copy')?'raw_photo_copy':'upload_finalize',datasetId:'dataset',status:window.fixture.operationState,progress:window.fixture.operationProgress??0.5,...(window.fixture.operationPhase?{phase:window.fixture.operationPhase}:{}),...(window.fixture.copyOperationSource?{source:window.fixture.copyOperationSource}:{})};if(window.fixture.holdProgress){window.fixture.holdProgress=false;await new Promise(resolve=>window.fixture.releaseProgress=resolve);}return{operation};}
 if(url.startsWith('/api/v1/operations/')){if(window.fixture.holdOperation){window.fixture.operationSignal=opts.signal;await new Promise(resolve=>window.fixture.releaseOperation=resolve);}if(opts.signal?.aborted)throw new DOMException('Cancelled','AbortError');datasetStatus=mode==='failed'?'draft':'finalized';return{operation:{id:'operation',type:'upload_finalize',datasetId:'dataset',status:mode==='failed'?'failed':'succeeded',errorMessage:'Copy validation failed'}};}
 if(url==='/api/v1/datasets/dataset/gcp-sets')return window.fixture.gcpSetsMissing?{}:{sets:window.fixture.gcpSets||[]};
 if(url==='/api/v1/datasets/dataset/gcp-sources?limit=50'){if(window.fixture.holdDiscovery){window.fixture.holdDiscovery=false;await new Promise(resolve=>window.fixture.releaseDiscovery=resolve);}if(window.fixture.failDiscovery)throw new Error('Discovery failed');return window.fixture.gcpCursorMissing?{sources:window.fixture.gcpSources||[]}:{sources:window.fixture.gcpSources||[],nextCursor:window.fixture.gcpSourcesNext?'page-2':null};}
 if(url==='/api/v1/datasets/dataset/gcp-folder-sources')return{sources:window.fixture.folderSources||[]};
 if(url==='/api/v1/datasets/dataset/gcp-sources?limit=50&cursor=page-2')return{sources:window.fixture.gcpSourcesNext,nextCursor:window.fixture.gcpRepeatCursor?'page-2':null};
 if(url==='/api/v1/tasks'&&opts.method==='POST')return{task:{id:'draft-task',status:'draft'}};
 if(url==='/api/v1/datasets/dataset'&&window.fixture.finalizeOnNextRead){window.fixture.finalizeOnNextRead=false;datasetStatus='finalized';Object.assign(window.fixture,{operationState:'succeeded',operationPhase:null,operationProgress:1,finalizedMark:window.statusLog.length});}
 if(url==='/api/v1/datasets/dataset'){const hash=window.fixture.hashStates?.shift();return{dataset:{id:'dataset',projectId:'project',status:datasetStatus,metadata:window.fixture.datasetMetadata||{},...(hash?{hashState:hash,hashVerifiedCount:3,fileCount:6}:{})}};}
 if(url==='/api/v1/task-submissions'){submitCount++;if(mode==='pc'&&submitCount===1)throw new Error('Temporary submission failure');return{task:{id:'task'}};}
 {const gcp=await gcpApi(url,opts);if(gcp!==undefined)return gcp;}
 throw new Error('Unexpected '+url);
};
window.fetch=async(url,options)=>{calls.push({url,chunk:true,bytes:options.body.byteLength});if(window.fixture.holdChunk){window.fixture.holdChunk=false;await new Promise(resolve=>window.fixture.releaseChunk=resolve);}if(window.fixture.failChunk){window.fixture.failChunk=false;return new Response('{}',{status:413});}return new Response('{}',{status:201});};
window.fixture={calls,setDatasetStatus(next){datasetStatus=next;},mount(next='pc',settings={}){mode=next;currentPresets=structuredClone(settings.presets||basePresets);datasetStatus=settings.datasets?.length?'finalized':'draft';submitCount=0;complete=null;calls.length=0;handle?.dispose();document.querySelector('dialog')?.remove();const dialog=document.createElement('dialog');dialog.className='workspace-modal';dialog.innerHTML='<header class="modal-heading"><h2>New task</h2></header><div id="host"></div>';document.body.append(dialog);dialog.showModal();handle=mountNewTask({container:document.querySelector('#host'),dialog,project:{id:'project',displayName:'Farm'},providers:[],presets:currentPresets,api,token:()=> 'staff',onComplete:r=>complete=r,gcpImage:(datasetId,fileId)=>gcpPhoto(fileId),...settings});},select(gps=false,slow=false,contents='abcdef'){const dt=new DataTransfer(),file=new File([gps?jpeg():contents],'photo.jpg',{type:'image/jpeg'});if(slow)file.slice=()=>({arrayBuffer:()=>new Promise(resolve=>releaseRead=()=>resolve(jpeg().buffer))});dt.items.add(file);const input=document.querySelector('[data-files]');input.files=dt.files;input.dispatchEvent(new Event('change'));},release(){releaseRead?.();},reading:()=>!!releaseRead,submit(){document.querySelector('form').requestSubmit();},done:()=>complete,active:()=>handle.active,handleState:()=>handle.navigationState,leaveBlocked(){const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;},close(){document.querySelector('dialog').close();}};
fixture.startRecoveryUpload=()=>{
 const originalOpen=window.open;window.open=()=>({closed:false,focus(){},postMessage(){}});
 const previous={accessToken:'t'.repeat(40),controllerOrigin:'https://ops.example',session:{id:'retained-session',subject:'ops:one',expiresAt:new Date(Date.now()-1000).toISOString()}};
 let first=true,resumed=false,installed=false,relay;
 const recovery=createWorkspaceRecovery({getSession:()=>previous,install:value=>{installed=value.session.id==='retained-session';},onFatal:()=>{throw new Error('Unexpected fatal recovery');},onResumed:()=>{resumed=true;},fetchImpl:async()=>new Response(JSON.stringify({...previous,session:{...previous.session,expiresAt:new Date(Date.now()+3600000).toISOString()}}),{status:200,headers:{'Content-Type':'application/json'}})});
 fixture.mount('recovery',{allowBackground:true,fetcher:async(url,init)=>{if(first){first=false;void recovery.pause();}await recovery.wait(init.signal);return window.fetch(url,init);}});
 fixture.select();const selected=document.querySelector('[data-files]').files[0],url=location.href;
 fixture.recovery={sameFile:()=>document.querySelector('[data-files]').files[0]===selected,unchangedUrl:()=>location.href===url,resumed:()=>resumed&&installed,
 restore(){document.querySelector('.workspace-recovery button').click();const {nonce}=JSON.parse(sessionStorage.getItem('ltds-viewer-reauthorization-state'));relay=new BroadcastChannel('ltds-workspace-recovery:'+nonce);relay.postMessage({version:1,type:'ltds-viewer:workspace-recovery-grant',nonce,grant:'g'.repeat(40)});},
 dispose(){relay?.close();recovery.dispose();window.open=originalOpen;}};
};
// GCP mocks: a synthetic site near 10N 20E with 48 photos on a 12 m grid. Never a real survey.
const gcpState={sets:[],points:[],marks:[],sources:[],images:[],calls:[],fail:null,nextId:1,receipts:new Map(),attempt:null};
function gcpReset(){Object.assign(gcpState,{sets:[],points:[],marks:[],sources:[],folderSources:[],reusedSources:[],calls:[],fail:null,loseReply:null,hold:null,images:[],receipts:new Map(),attempt:null,report:null,reportReads:0,reportInFlight:0,reportMaxInFlight:0});const m=1/111320,c=Math.cos(10*Math.PI/180);for(let j=0;j<6;j++)for(let i=0;i<8;i++)gcpState.images.push({id:'img-'+j+'-'+i,relativePath:'flight/IMG_'+String(j*8+i+1).padStart(4,'0')+'.JPG',latitude:10+(j-2.5)*12*m,longitude:20+(i-3.5)*12*m/c,width:400,height:300});}
function gcpSite(){const m=1/111320,c=Math.cos(10*Math.PI/180),pt=(id,label,dx,dy,role,included)=>({id,setId:'set',label,externalId:label,latitude:10+dy*m,longitude:20+dx*m/c,elevationM:250,easting:1000+dx,northing:2000+dy,role,included});
  gcpState.sets=[{id:'set',displayName:'Site points.csv',sourceFilename:'Site points.csv',pointCount:5}];
  gcpState.points=[pt('p1a','1a',1,2,'control',true),pt('p2a','2a',-30,-20,'control',true),pt('p8a','8a',25,18,'checkpoint',true),pt('p1','1',1.1,2.05,'control',false),pt('pbase','BASE',2000,-1500,'control',false)];}
function haversine(a,b){const r=6371008.8,t=x=>x*Math.PI/180,dl=t(b.latitude-a.latitude),dn=t(b.longitude-a.longitude),h=Math.sin(dl/2)**2+Math.cos(t(a.latitude))*Math.cos(t(b.latitude))*Math.sin(dn/2)**2;return 2*r*Math.asin(Math.sqrt(h));}
// Every photo shows one target centred at pixel (200,150) of 400x300.
async function gcpPhoto(fileId){window.fixture.thumbCalls=[...(window.fixture.thumbCalls||[]),fileId];if(window.fixture.failThumbOnce?.has(fileId)){window.fixture.failThumbOnce.delete(fileId);throw new Error('The photo could not be read');}if(window.fixture.failThumbs?.[fileId]>0){window.fixture.failThumbs[fileId]--;throw new Error('The photo could not be read');}const c=new OffscreenCanvas(400,300),g=c.getContext('2d');g.fillStyle='#8a8478';g.fillRect(0,0,400,300);g.fillStyle='#fff';g.fillRect(194,144,12,12);g.fillStyle='#000';g.fillRect(194,150,6,6);g.fillRect(200,144,6,6);return c.convertToBlob({type:'image/png'});}
// Like the server: a mutation's result is kept under its Idempotency-Key and replayed; loseReply commits, then loses the reply.
async function gcpApi(url,opts={}){
  const method=opts.method||'GET',u=new URL(url,location.origin),path=u.pathname;
  if(!(path.includes('/gcp-')||path.endsWith('/inclusion')||path.startsWith('/api/v1/tasks/draft-task')))return undefined;
  gcpState.calls.push({url,method,body:opts.body,headers:opts.headers||{}});
  // holdImages: the selected point's photo list (not the nearest-photo checks) arrives only when the test calls fixture.releaseImages().
  if(path.endsWith('/gcp-images')&&u.searchParams.get('limit')==='200'&&fixture.holdImages){fixture.holdImages=false;await new Promise(resolve=>fixture.releaseImages=resolve);}
  // hold: one-shot gates [{match(path,method)}]; a matching request waits until the test calls that gate's release().
  // Counts checkpoint report reads, and how many are in flight at once (through any hold gate).
  if(path.endsWith('/gcp-checkpoints')){gcpState.reportReads++;gcpState.reportMaxInFlight=Math.max(gcpState.reportMaxInFlight,++gcpState.reportInFlight);}
  try{
  {const gate=(gcpState.hold||[]).find(h=>!h.waiting&&h.match(path,method));if(gate)await new Promise(resolve=>{gate.waiting=true;gate.release=resolve;});}
  if(gcpState.fail){const refused=gcpState.fail(path,method);if(refused){gcpState.fail=null;throw refused===true?new Error('Connection lost'):refused;}}
  if(gcpState.preReceipt){const refused=gcpState.preReceipt(path,method);if(refused)throw refused;}
  // Like the server middleware, a key belongs to one request: the same method, path and body. Another request under it is
  // a conflict; the same one while the first is still running is in progress; after that, its stored reply is replayed.
  const key=method!=='GET'&&opts.headers&&opts.headers['Idempotency-Key'],signature=method+' '+path+' '+JSON.stringify(opts.body??null);
  if(key&&gcpState.receipts.has(key)){const prior=gcpState.receipts.get(key);
    if(prior.signature!==signature)throw fixture.refuse('This key was used for a different request.',409,'idempotency_conflict');
    if(prior.inProgress)throw fixture.refuse('The original request is still in progress.',409,'idempotency_in_progress');
    return structuredClone(prior.result);}
  if(gcpState.dropBefore&&gcpState.dropBefore(path,method)){gcpState.dropBefore=null;throw new Error('The connection failed.');}
  // holdCommit: the reply is lost while the server is still working; fixture.commitHeld() completes the original later.
  if(gcpState.holdCommit&&gcpState.holdCommit(path,method)){gcpState.holdCommit=null;gcpState.held={method,u,path,opts,key,signature};if(key)gcpState.receipts.set(key,{signature,inProgress:true});throw new Error('Reply lost');}
  const result=gcpHandle(method,u,path,opts);if(key)gcpState.receipts.set(key,{signature,result:structuredClone(result)});
  if(gcpState.loseReply&&gcpState.loseReply(path,method)){gcpState.loseReply=null;throw new Error('Reply lost');}
  if(gcpState.emptyReply&&gcpState.emptyReply(path,method)){gcpState.emptyReply=null;return null;}
  return result;}finally{if(path.endsWith('/gcp-checkpoints'))gcpState.reportInFlight--;}}
function gcpHandle(method,u,path,opts){
  if(gcpState.failGet&&method==='GET'&&path.includes(gcpState.failGet===true?'/api/v1/gcp-sets/':gcpState.failGet)){gcpState.failGet=false;throw fixture.refuse('Not found',404,'gcp_set_not_found');}
  if(path.endsWith('/gcp-sets'))return{sets:gcpState.sets};
  if(path.startsWith('/api/v1/gcp-sets/'))return{points:gcpState.points.filter(p=>p.setId===path.split('/').pop())};
  if(path.endsWith('/gcp-correspondences')&&method==='GET')return{correspondences:gcpState.marks};
  if(path.endsWith('/gcp-correspondences')){const c=Object.assign({id:'mark-'+(gcpState.nextId++)},opts.body);gcpState.marks.push(c);return{correspondence:Object.assign({},c)};}
  if(path.startsWith('/api/v1/gcp-correspondences/')){const id=path.split('/').pop(),mark=gcpState.marks.find(m=>m.id===id);if(method==='DELETE'){gcpState.marks=gcpState.marks.filter(m=>m!==mark);return{};}Object.assign(mark,opts.body);return{correspondence:Object.assign({},mark)};}
  if(path.endsWith('/inclusion')){const p=gcpState.points.find(x=>x.id===path.split('/').at(-2));if(opts.body.via==='file'&&(opts.body.included===false?p.included===false:!p.excludedByFile))return{point:Object.assign({},p),unchanged:true};p.included=opts.body.included;p.excludedByFile=opts.body.included===false&&opts.body.via==='file';return{point:Object.assign({},p)};}
  if(path.startsWith('/api/v1/gcp-points/')){const p=gcpState.points.find(x=>x.id===path.split('/').pop());p.role=opts.body.role;return{point:Object.assign({},p)};}
  if(path.endsWith('/gcp-sources'))return{sources:gcpState.sources,nextCursor:null};
  if(path.endsWith('/gcp-folder-sources'))return{sources:u.searchParams.get('recorded')==='reuse'?gcpState.reusedSources||[]:gcpState.folderSources};
  if(path.endsWith('/import-source')&&gcpState.refuseSource===opts.body.fileId)throw fixture.refuse('The file changed after upload.',409,'gcp_source_changed');
  if(path.endsWith('/import-folder-source')&&gcpState.refuseFolder===opts.body.path)throw fixture.refuse('GCP coordinates or units are invalid or ambiguous.',400,'invalid_gcp_input');
  if(path.endsWith('/import-folder-source')){const own=[...gcpState.folderSources,...(gcpState.reusedSources||[])].find(x=>x.path===opts.body.path&&x.newSet);
    // A folder file with newSet brings its own set and one point (distinct data per file).
    if(own){const id=own.newSet,set={id,displayName:id+'.csv',sourceFilename:id+'.csv',pointCount:1};own.importedSetId=id;gcpState.sets.push(set);gcpState.points.push({id:id+'-p',setId:id,label:id.toUpperCase(),externalId:id.toUpperCase(),latitude:10,longitude:20,elevationM:250,role:'control',included:true});return{set};}
    [...gcpState.folderSources,...(gcpState.reusedSources||[])].find(x=>x.path===opts.body.path).importedSetId='set';if(!gcpState.sets.length)gcpSite();return{set:gcpState.sets[0]};}
  if(path.endsWith('/gcp-sets/import-preview'))return{pointCount:1,controlCount:1,checkpointCount:0,confirmationToken:'manual-token'};
  if(path.endsWith('/gcp-sets/import')){const set={id:'manual-'+(gcpState.nextId++),displayName:opts.body.displayName,pointCount:0};gcpState.sets.push(set);return{set};}
  if(path.endsWith('/import-source-preview'))return{confirmationToken:'token-'+opts.body.declarations.linearUnit,pointCount:5};
  if(path.endsWith('/import-source')){if(opts.body.fileId==='b'){gcpState.sources.find(x=>x.fileId==='b').importedSetId='set-b';gcpState.sets.push({id:'set-b',displayName:'B.csv',sourceFilename:'B.csv',pointCount:1});gcpState.points.push({id:'pb1',setId:'set-b',label:'B1',externalId:'B1',latitude:10,longitude:20,elevationM:250,role:'control',included:true});return{set:gcpState.sets.at(-1)};}
  gcpState.sources.find(x=>x.fileId===opts.body.fileId).importedSetId='set';if(!gcpState.sets.length)gcpSite();return{set:gcpState.sets[0]};}
  // Like the server: mode=radius returns the photos within radiusM (nearest first) a page at a time (imagePage, when set,
  // makes pages smaller than the limit asked for); nextCursor is the next page's start.
  if(path.endsWith('/gcp-images')){const p=gcpState.points.find(x=>x.id===u.searchParams.get('pointId')),radius=u.searchParams.get('mode')==='radius'?Number(u.searchParams.get('radiusM')):Infinity;
    const limit=Math.min(Number(u.searchParams.get('limit')||100),radius<Infinity&&gcpState.imagePage||Infinity),start=Number(u.searchParams.get('cursor')||0);
    const ranked=gcpState.images.map(i=>Object.assign({distanceM:haversine(p,i)},i)).filter(i=>i.distanceM<=radius).sort((a,b)=>a.distanceM-b.distanceM);
    return{images:ranked.slice(start,start+limit),nextCursor:radius<Infinity&&ranked.length>start+limit?String(start+limit):null};}
  if(path.endsWith('/gcp-checkpoints'))return gcpState.report?structuredClone(gcpState.report):{reportStatus:'no_checkpoints',checkpoints:[]};
  if(path==='/api/v1/tasks/draft-task/attempts'){if(gcpState.attempt?.active)throw fixture.refuse('This task already has a run.',409,'attempt_in_progress');gcpState.attempt={id:'attempt-'+(gcpState.nextId++),status:'pending'};return{attempt:Object.assign({},gcpState.attempt)};}
  if(path==='/api/v1/tasks/draft-task'&&method==='GET')return{task:{id:'draft-task',status:gcpState.attempt?'pending':'draft',latestAttempt:gcpState.attempt||null}};
  if(path==='/api/v1/tasks/draft-task')return{task:{id:'draft-task',displayName:opts.body.displayName}};
  throw new Error('Unexpected GCP '+method+' '+path);}
Object.assign(fixture,{gcp:gcpState,gcpReset,gcpSite,haversine,closed:null,refuse:(message,status,code)=>Object.assign(new Error(message),{status,code,serverResponse:true}),transport409:message=>Object.assign(new Error(message),{status:409}),
  commitHeld(){const held=gcpState.held;gcpState.held=null;if(!held)return false;const result=gcpHandle(held.method,held.u,held.path,held.opts);if(held.key)gcpState.receipts.set(held.key,{signature:held.signature,result:structuredClone(result)});return true;},
  photoCalls:[],
  editor(settings={}){fixture.closed=null;fixture.editorHandle?.dispose();fixture.editorHandle=mountGcpEditor(Object.assign({task:{id:'ed-task',datasetId:'ed',displayName:'Flight'},api,fetchImage:async(id,options={})=>{if(options.beforeDispatch){if(fixture.holdPhoto){fixture.holdPhoto=false;await new Promise(resolve=>fixture.releasePhoto=resolve);}(await options.beforeDispatch())();}fixture.photoCalls.push(id);return gcpPhoto(id);},canWrite:true,onClose:result=>fixture.closed=result},settings));return true;}});
fixture.mount();document.body.dataset.ready='true';
</script>`;

test('New task uses real form controls with isolated upload/copy APIs, retry and cancellation',{timeout:180000},async t=>{
  const executable=[process.env.CHROME_PATH,process.env.EDGE_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/google-chrome','/usr/bin/chromium'].filter(Boolean).find(existsSync);if(!executable)return t.skip('Chromium-family browser required');
  const unlock=await acquireBrowserHarnessLock({root});let server,browser,client,temp,vite,failure;const sockets=new Set();let browserStderr='';
  try{
    temp=mkdtempSync(path.join(tmpdir(),'ltds-new-task-test-'));
    server=createServer((req,res)=>{const pathname=new URL(req.url,'http://fixture').pathname;if(pathname==='/'){res.setHeader('Content-Type','text/html');return res.end(html);}vite.middlewares(req,res);});server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});await new Promise(r=>server.listen(0,'127.0.0.1',r));
    // Vite 8 still imports its client for CSS with HMR disabled. Attach that
    // client's transport to this fixture's ephemeral server, never port24678.
    const dependencyRoot=process.env.LTDS_TEST_NODE_MODULES;vite=await createViteServer({root,configFile:false,resolve:dependencyRoot?{alias:[{find:/^leaflet(?=\/|$)/,replacement:path.join(dependencyRoot,'leaflet')}]}:{},server:{middlewareMode:true,hmr:false,ws:{server},fs:dependencyRoot?{allow:[root,dependencyRoot]}:undefined},appType:'custom',logLevel:'error'});
    browser=spawnBrowser(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-sandbox','--remote-debugging-port=0',`--user-data-dir=${temp}`,'about:blank'],{windowsHide:true,stdio:['ignore','ignore','pipe']});browser.stderr.on('data',chunk=>{browserStderr=(browserStderr+chunk.toString()).slice(-8000);});let launchError;browser.on('error',error=>{launchError=error;});const port=await waitForDevToolsPort(path.join(temp,'DevToolsActivePort'),{pollMs:30,label:'Fixture timeout',check:()=>{if(launchError)throw launchError;/* Edge on Windows relaunches itself: the spawned process exits 0 and the browser keeps running on this profile. */if(browser.exitCode!==null&&!(process.platform==='win32'&&browser.exitCode===0))throw new Error(`Browser exited (${browser.exitCode}) before CDP startup: ${browserStderr}`);}}).catch(error=>{throw new Error(`${error.message}\nBrowser startup (${executable}): ${browserStderr}`);}),tabs=await(await fetch(`http://127.0.0.1:${port}/json/list`,{signal:AbortSignal.timeout(5000)})).json();client=await Cdp.connect(tabs.find(x=>x.type==='page').webSocketDebuggerUrl);await client.command('Page.enable');await client.command('Page.navigate',{url:`http://127.0.0.1:${server.address().port}/`});await until(()=>client.eval("document.body?.dataset.ready==='true'"));
    await client.command('Runtime.enable');
    const capture=async name=>{if(process.env.LTDS_NEW_TASK_SCREENSHOTS!=='1')return;const shot=await client.command('Page.captureScreenshot',{format:'png'}),dir=path.join(root,'tmp','new-task-browser-qa');mkdirSync(dir,{recursive:true});writeFileSync(path.join(dir,`${name}.png`),Buffer.from(shot.data,'base64'));};
    await t.test('Choose files and Choose folder open native selectors; cancellation preserves selection',async()=>{
      await client.command('Page.setInterceptFileChooserDialog',{enabled:true});
      const click=async selector=>{const point=await client.eval(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);await client.command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...point});await client.command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,...point});};
      await click('[data-source=pc]');await until(()=>client.choosers.length===1);
      const imageNode=(await client.command('DOM.describeNode',{backendNodeId:client.choosers[0].backendNodeId})).node;
      assert.ok(imageNode.attributes.includes('data-files'));assert.equal(client.choosers[0].mode,'selectMultiple');
      await client.eval("fixture.select(true)");await until(()=>client.eval("/1 photos? located/.test(document.querySelector('[data-photo-map]').textContent)"));
      await click('[data-source=pc]');await until(()=>client.choosers.length===2);await client.eval("document.querySelector('[data-files]').dispatchEvent(new Event('cancel'))");
      assert.match(await client.eval("document.querySelector('[data-selection]').textContent"),/1 photo selected/);assert.equal(await client.eval("document.querySelector('[data-photo-map]').hidden"),false);
      await click('[data-choose-folder]');await until(()=>client.choosers.length===3);const folderNode=(await client.command('DOM.describeNode',{backendNodeId:client.choosers[2].backendNodeId})).node;assert.ok(folderNode.attributes.includes('data-folder'));assert.ok(folderNode.attributes.includes('webkitdirectory'));
      await client.eval("document.querySelector('[data-folder]').dispatchEvent(new Event('cancel'));fixture.mount()");
      assert.equal(await client.eval("document.querySelector('[data-preview-photos]')===null"),true);
    });
    await t.test('fresh node refresh, compatible preset, PC upload and succeeded finalization; failed submit retry never reuploads',async()=>{
      await until(()=>client.eval("!!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval(`{const preset=document.querySelector('[name=presetId]');preset.value='preset';preset.dispatchEvent(new Event('change'));for(const [name,value] of [['auto-boundary','false'],['crop','0']]){const control=document.querySelector('[aria-label="'+name+'"]');if(control.type==='checkbox')control.checked=value==='true';else control.value=value;control.dispatchEvent(new Event('input'));}}`);
      await until(()=>client.eval("document.querySelector('[name=providerId]').value==='node'"));assert.equal(await client.eval("!!document.querySelector('[name=presetId] option[value=wrong]')"),false);await client.eval("fixture.select();fixture.submit()");await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('Temporary submission failure')"));assert.equal(await client.eval("document.querySelector('[aria-label=\"pc-ept\"]').disabled"),true);await client.eval('fixture.submit()');await until(()=>client.eval('!!fixture.done()'));
      const calls=await client.eval('fixture.calls'),submit=calls.filter(x=>x.url==='/api/v1/task-submissions');assert.equal(calls.filter(x=>x.url.endsWith('/uploads')).length,1);assert.equal(calls.filter(x=>x.url.endsWith('/finalize')).length,1);assert.equal(calls.filter(x=>x.chunk).length,3);assert.equal(submit.length,2);assert.equal(submit[0].body.submissionId,submit[1].body.submissionId);assert.equal(submit[0].headers['Idempotency-Key'],submit[1].headers['Idempotency-Key']);assert.equal(submit[1].body.presetId,'preset');
      assert.deepEqual(submit[1].body.options,{'auto-boundary':false,crop:0});
      assert.ok(calls.filter(x=>x.url==='/api/v1/processing/providers/node/capabilities/refresh').length>=3,'Capabilities refresh on open and before submission; listing cached providers is insufficient');
    });
    await t.test('server folder selection copies recursively and submits once the copy is accepted',async()=>{
      // Native dialog close is queued; let the previous dialog's event settle
      // before mounting another controller on this deliberately reused fixture.
      await delay(80);
      await client.eval("fixture.mount('server');document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");await until(()=>client.eval('!!fixture.done()'));const calls=await client.eval('fixture.calls');assert.deepEqual(calls.find(x=>x.url.endsWith('/copy')).body.paths,['raw/flight']);assert.ok(calls.findIndex(x=>x.url.startsWith('/api/v1/operations/'))<calls.findIndex(x=>x.url==='/api/v1/task-submissions'));assert.equal(calls.filter(x=>x.chunk).length,0);
    });
    const point=async(selector,dx=0.5,dy=0.5)=>client.eval(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.left+r.width*${dx},y:r.top+r.height*${dy}};})()`);
    const mouse=async(type,{x,y},extra={})=>client.command('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:type==='mouseMoved'?0:1,...(type==='mouseMoved'?{buttons:1}:{}),...extra});
    const realClick=async at=>{await mouse('mousePressed',at);await mouse('mouseReleased',at);};
    const gcpCalls=async(method,end)=>(await client.eval('fixture.gcp.calls')).filter(call=>call.method===method&&new URL(call.url,'http://x').pathname.endsWith(end));
    await t.test('GCP editor: points, radius in feet, nearest-first photos, map, outside area, and marking with real clicks, zoom and pan',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      assert.deepEqual(await client.eval("[...document.querySelectorAll('.gcp-ed-ptlist > li')].map(li=>li.classList.contains('gcp-ed-grp')?'#'+li.textContent:li.querySelector('.gcp-ed-ptname').textContent)"),['#Included · 3','1a','2a','8a','#Excluded · 2','1','BASEoutside photo area'],'instant read 1 and the far BASE start excluded; BASE is flagged');
      assert.equal(await client.eval("document.querySelector('[data-ed-select=p1a]').getAttribute('aria-pressed')"),'true','opens on the first unmarked included point');
      assert.equal(await client.eval("document.querySelector('[data-ed-status]').textContent"),'3 included points without marks');
      assert.match(await client.eval("document.querySelector('[data-ed-sources]').textContent"),/Site points\.csv/);
      const shown=async()=>client.eval("[...document.querySelectorAll('.gcp-ed-photo-d')].map(item=>Number.parseFloat(item.textContent))");
      const within=async feet=>client.eval(`fixture.gcp.images.filter(image=>fixture.haversine(fixture.gcp.points[0],image)<=${feet}*0.3048).length`);
      let distances=await shown();
      assert.equal(await client.eval("document.querySelector('[data-ed-radius=\"50\"]').getAttribute('aria-pressed')"),'true','50 ft by default');
      assert.equal(distances.length,await within(50));assert.ok(distances.length>0);assert.deepEqual(distances,[...distances].sort((x,y)=>x-y),'nearest first');assert.ok(distances.every(value=>value<=50));
      await client.eval("document.querySelector('[data-ed-radius=\"5\"]').click()");
      assert.match(await client.eval("document.querySelector('[data-ed-photos]').textContent"),/^No photos within 5\.0 ft \(nearest [0-9.]+ ft\)\. Show [0-9]+ ft$/);
      await client.eval("document.querySelector('[data-ed-widen]').click()");
      const widened=Number(await client.eval("document.querySelector('[data-ed-radius-custom]').value"));assert.ok(widened>5&&widened%5===0);assert.equal((await shown()).length,await within(widened));
      await client.eval("{const input=document.querySelector('[data-ed-radius-custom]');input.focus();input.value='100';input.dispatchEvent(new Event('input',{bubbles:true}));input.blur();}");
      assert.equal((await shown()).length,await within(100),'a custom radius in feet');
      assert.equal(await client.eval("document.querySelector('[data-ed-radius=\"100\"]').getAttribute('aria-pressed')"),'true');
      assert.equal(await client.eval("document.querySelectorAll('[data-ed-cam]').length"),48,'every camera position is on the map');
      assert.equal(Number(await client.eval("document.querySelector('[data-ed-map]').dataset.radiusM")),30.48,'the radius circle is drawn to scale in metres');assert.ok(await client.eval("!!document.querySelector('[data-ed-map] .gcp-ed-ring')"));
      assert.equal(await client.eval("document.querySelectorAll('[data-ed-cam].on').length"),await within(100));
      await client.eval("document.querySelector('[data-ed-select=pbase]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-photos]').textContent.startsWith('BASE is outside the photo area (nearest photo ')"));
      await client.eval("document.querySelector('[data-ed-radius=\"50\"]').click();document.querySelector('[data-ed-select=p1a]').click()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      const first=await client.eval("document.querySelector('[data-ed-photo]').dataset.edPhoto");
      await client.eval("document.querySelector('[data-ed-photo]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-viewer]').hidden&&document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      // A real click on the target places the mark at its pixel.
      await realClick(await point('[data-ed-vimg]'));
      await until(async()=>(await gcpCalls('POST','/gcp-correspondences')).length===1);
      const posted=(await gcpCalls('POST','/gcp-correspondences'))[0];
      assert.equal(posted.body.pointId,'p1a');assert.equal(posted.body.imageFileId,first);assert.ok(Math.abs(posted.body.pixelX-200)<=1&&Math.abs(posted.body.pixelY-150)<=1,JSON.stringify(posted.body));
      assert.match(posted.headers['Idempotency-Key'],/^[0-9a-f-]{36}$/);
      await until(()=>client.eval("/^x 20[01] +y 1(49|50|51) px$/.test(document.querySelector('[data-ed-vcoord]').textContent)"));
      // Wheel zooms around the pointer; a drag pans and never places a mark.
      const scale=async()=>client.eval("Number(/scale\\(([0-9.]+)\\)/.exec(document.querySelector('[data-ed-vimg]').style.transform)[1])");
      const before=await scale(),center=await point('[data-ed-stage]');
      await client.command('Input.dispatchMouseEvent',{type:'mouseWheel',x:center.x,y:center.y,deltaX:0,deltaY:-400});
      await until(async()=>await scale()>before*1.5);
      const start=await point('[data-ed-vimg]',0,0),from=await point('[data-ed-stage]',0.3,0.3);
      await mouse('mousePressed',from);await mouse('mouseMoved',{x:from.x+30,y:from.y+20});await mouse('mouseMoved',{x:from.x+60,y:from.y+40});await mouse('mouseReleased',{x:from.x+60,y:from.y+40});
      const moved=await point('[data-ed-vimg]',0,0);assert.ok(Math.abs(moved.x-start.x-60)<2&&Math.abs(moved.y-start.y-40)<2,'dragging pans the photo');
      const markId=await client.eval('fixture.gcp.marks[0].id');
      assert.equal((await gcpCalls('POST','/gcp-correspondences')).length+(await gcpCalls('PATCH','/gcp-correspondences/'+markId)).length,1,'a drag is not a click');
      await client.eval("document.querySelector('[data-ed-vfit]').click()");
      // Delete removes the mark; Next photo after marking advances after a mark.
      await client.command('Input.dispatchKeyEvent',{type:'keyDown',key:'Delete',code:'Delete',windowsVirtualKeyCode:46});await client.command('Input.dispatchKeyEvent',{type:'keyUp',key:'Delete',code:'Delete',windowsVirtualKeyCode:46});
      await until(async()=>(await gcpCalls('DELETE','/gcp-correspondences/mark-1')).length===1);
      await until(()=>client.eval("document.querySelector('[data-ed-vcoord]').textContent==='No mark yet'"));
      await client.eval("document.querySelector('#gcp-ed-auto').click()");
      await realClick(await point('[data-ed-vimg]'));
      await until(()=>client.eval("/ 2\\/[0-9]+$/.test(document.querySelector('[data-ed-vname]').textContent)"));
      await client.eval("document.querySelector('[data-ed-vdone]').click()");
      await until(()=>client.eval(`document.querySelector('[data-ed-photo="${first}"] .gcp-ed-badge')?.textContent==='Marked'`));
      assert.equal(await client.eval("document.querySelector('[data-ed-point=p1a] .gcp-ed-marks').textContent"),'1');
      assert.equal(await client.eval("document.querySelector('[data-ed-status]').textContent"),'2 included points without marks');
      assert.equal(await client.eval("document.documentElement.scrollWidth<=innerWidth+1"),true);
      // Escape with nothing unsaved closes the editor and reports what is saved.
      await client.command('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});await client.command('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
      await until(()=>client.eval('!!fixture.closed'));
      assert.deepEqual(await client.eval('[fixture.closed.saved,fixture.closed.summary.text,fixture.closed.block]'),[false,'2 controls, 1 checkpoint, 1 mark',"Can't start: 2a and 8a are included but have no marks. Mark them, exclude them, or skip GCPs."]);
      assert.equal(await client.eval("document.querySelector('dialog.gcp-editor')"),null);
    });
    await t.test('GCP editor: a wider radius reads the photos again, page by page, and lists every photo within it, past the 200 nearest; a narrower one filters what is read; thumbnails load as they come into view',async()=>{
      try{
      // 210 photos within about 2 m of point 1a, and one taken from 25 m (82 ft) away; the server answers 50 per page.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.imagePage=50;fixture.thumbCalls=[];{const p=fixture.gcp.points.find(x=>x.id==='p1a'),m=1/111320,c=Math.cos(p.latitude*Math.PI/180);fixture.gcp.images=Array.from({length:210},(_,k)=>({id:'near-'+k,relativePath:'flight/N_'+String(k).padStart(4,'0')+'.JPG',latitude:p.latitude+((k%15)-7)*0.2*m,longitude:p.longitude+(Math.floor(k/15)-7)*0.2*m/c,width:400,height:300}));fixture.gcp.images.push({id:'oblique',relativePath:'flight/OBLIQUE.JPG',latitude:p.latitude,longitude:p.longitude+25*m/c,width:400,height:300});}fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')&&document.querySelector('[data-ed-select=p1a]').getAttribute('aria-pressed')==='true'"));
      const count=()=>client.eval("document.querySelectorAll('.gcp-editor [data-ed-photo]').length"),oblique=()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo=oblique]')");
      assert.equal(await count(),210,'50 ft lists every photo within it');assert.equal(await oblique(),false);
      assert.ok(await client.eval("new Set(fixture.thumbCalls).size<100"),'only thumbnails near the view are fetched');
      await client.eval("document.querySelector('[data-ed-radius=\"100\"]').click()");
      await until(oblique);
      assert.equal(await count(),211,'100 ft adds the photo taken 82 ft away');
      const reads=(await gcpCalls('GET','/gcp-images')).map(call=>new URL(call.url,'http://x').searchParams).filter(q=>q.get('mode')==='radius');
      assert.deepEqual(reads.map(q=>[q.get('radiusM'),q.get('cursor')]),[['15.24',null],['15.24','50'],['15.24','100'],['15.24','150'],['15.24','200'],['30.48',null],['30.48','50'],['30.48','100'],['30.48','150'],['30.48','200']],'every page at 50 ft, then every page at 100 ft');
      // Narrower than what was read: filtered here, no new read.
      await client.eval("document.querySelector('[data-ed-radius=\"50\"]').click()");
      assert.equal(await count(),210);assert.equal(await oblique(),false);
      assert.equal((await gcpCalls('GET','/gcp-images')).filter(call=>call.url.includes('mode=radius')).length,10);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
      }finally{await client.eval('fixture.gcp.imagePage=null');}
    });
    await t.test('GCP editor: a radius widened while the photos are still being read is read again for the wider radius',async()=>{
      // 210 photos within about 2 m of point 1a and one 25 m (82 ft) away; the first read is held while 100 ft is chosen.
      await client.eval("fixture.gcpReset();fixture.gcpSite();{const p=fixture.gcp.points.find(x=>x.id==='p1a'),m=1/111320,c=Math.cos(p.latitude*Math.PI/180);fixture.gcp.images=Array.from({length:210},(_,k)=>({id:'near-'+k,relativePath:'flight/N_'+String(k).padStart(4,'0')+'.JPG',latitude:p.latitude+((k%15)-7)*0.2*m,longitude:p.longitude+(Math.floor(k/15)-7)*0.2*m/c,width:400,height:300}));fixture.gcp.images.push({id:'oblique',relativePath:'flight/OBLIQUE.JPG',latitude:p.latitude,longitude:p.longitude+25*m/c,width:400,height:300});};fixture.releaseImages=null;fixture.holdImages=true;fixture.editor()");
      await until(()=>client.eval("typeof fixture.releaseImages==='function'&&!!document.querySelector('[data-ed-radius=\"100\"]')"));
      await client.eval("document.querySelector('[data-ed-radius=\"100\"]').click();fixture.releaseImages();fixture.releaseImages=null");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo=oblique]')"));
      assert.equal(await client.eval("document.querySelectorAll('.gcp-editor [data-ed-photo]').length"),211,'every photo within 100 ft');
      assert.ok((await gcpCalls('GET','/gcp-images')).some(call=>call.url.includes('mode=radius')&&call.url.includes('radiusM=30.48')),'the wider radius was read');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    // 198 photos within about 2 m of point 1a and three taken from one spot exactly 100 ft (30.48 m) away: the nearest 200
    // end part way through that tie, so 100 ft is not yet completely read and must be read by radius.
    const tiedSite="fixture.gcpReset();fixture.gcpSite();{const p=fixture.gcp.points.find(x=>x.id==='p1a'),m=1/111320,c=Math.cos(p.latitude*Math.PI/180);fixture.gcp.images=Array.from({length:198},(_,k)=>({id:'near-'+k,relativePath:'flight/N_'+String(k).padStart(4,'0')+'.JPG',latitude:p.latitude+((k%15)-7)*0.2*m,longitude:p.longitude+(Math.floor(k/15)-7)*0.2*m/c,width:400,height:300}));for(const k of [0,1,2])fixture.gcp.images.push({id:'tied-'+k,relativePath:'flight/T_'+k+'.JPG',latitude:p.latitude,longitude:p.longitude+30.48*m/c,distanceM:30.48,width:400,height:300});}";
    const shownPhotos=()=>client.eval("[...document.querySelectorAll('.gcp-editor [data-ed-photo]')].map(b=>b.dataset.edPhoto)");
    const radiusReads=async()=>(await gcpCalls('GET','/gcp-images')).filter(call=>call.url.includes('mode=radius')).map(call=>new URL(call.url,'http://x').searchParams.get('radiusM'));
    const everyTiedOnce=async()=>{const ids=await shownPhotos();assert.equal(ids.length,201,'198 near and all three tied photos');assert.equal(new Set(ids).size,ids.length,'no photo listed twice');for(const k of [0,1,2])assert.ok(ids.includes('tied-'+k),'tied-'+k+' is listed');};
    await t.test('GCP editor: widening to exactly the farthest of the nearest 200 reads again when photos tie at that distance; a radius already read completely is not read again',async()=>{
      await client.eval(tiedSite+";fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')&&document.querySelector('[data-ed-select=p1a]').getAttribute('aria-pressed')==='true'"));
      assert.equal((await shownPhotos()).length,198,'50 ft lists the near photos');assert.deepEqual(await radiusReads(),[]);
      await client.eval("document.querySelector('[data-ed-radius=\"100\"]').click()");
      await until(async()=>(await shownPhotos()).length===201);
      await everyTiedOnce();assert.deepEqual(await radiusReads(),['30.48'],'100 ft was read by radius once');
      // Equality after a complete radius read: 50 ft filters, 100 ft again is already complete, so no new read.
      await client.eval("document.querySelector('[data-ed-radius=\"50\"]').click()");assert.equal((await shownPhotos()).length,198);
      await client.eval("document.querySelector('[data-ed-radius=\"100\"]').click()");await delay(300);
      await everyTiedOnce();assert.deepEqual(await radiusReads(),['30.48'],'no further read');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: widening to exactly the tied cutoff while the nearest photos are still being read reads again for it',async()=>{
      await client.eval(tiedSite+";fixture.releaseImages=null;fixture.holdImages=true;fixture.editor()");
      await until(()=>client.eval("typeof fixture.releaseImages==='function'&&!!document.querySelector('[data-ed-radius=\"100\"]')"));
      await client.eval("document.querySelector('[data-ed-radius=\"100\"]').click();fixture.releaseImages();fixture.releaseImages=null");
      await until(async()=>(await shownPhotos()).length===201);
      await everyTiedOnce();assert.deepEqual(await radiusReads(),['30.48']);
      await delay(300);assert.deepEqual(await radiusReads(),['30.48'],'no read loop once 100 ft is complete');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: when a later page of a wider read fails, the point\'s marked photos stay listed and open beside the error and while Try again is pending, and Try again lists every photo once',async()=>{
      try{
      // 210 photos within about 2 m of point 1a and one 25 m (82 ft) away; one near photo, the far one and a photo without GPS are marked; pages of 50.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.imagePage=50;{const p=fixture.gcp.points.find(x=>x.id==='p1a'),m=1/111320,c=Math.cos(p.latitude*Math.PI/180);fixture.gcp.images=Array.from({length:210},(_,k)=>({id:'near-'+k,relativePath:'flight/N_'+String(k).padStart(4,'0')+'.JPG',latitude:p.latitude+((k%15)-7)*0.2*m,longitude:p.longitude+(Math.floor(k/15)-7)*0.2*m/c,width:400,height:300}));fixture.gcp.images.push({id:'oblique',relativePath:'flight/OBLIQUE.JPG',latitude:p.latitude,longitude:p.longitude+25*m/c,width:400,height:300});}fixture.gcp.marks=[{id:'m-near',pointId:'p1a',imageFileId:'near-5',pixelX:200,pixelY:150},{id:'m-far',pointId:'p1a',imageFileId:'oblique',pixelX:200,pixelY:150},{id:'m-nogps',pointId:'p1a',imageFileId:'nogps-1',pixelX:200,pixelY:150}];fixture.editor()");
      // A marked point is not the one the editor opens on: choose 1a.
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-select=p1a]')"));
      await client.eval("document.querySelector('[data-ed-select=p1a]').click()");
      await until(async()=>(await shownPhotos()).length===212&&await client.eval("document.querySelector('[data-ed-select=p1a]').getAttribute('aria-pressed')==='true'"));
      // The far mark (outside 50 ft) and the no-GPS mark open and their full photos decode: before the failure, beside the
      // error, and while Try again is pending.
      const openFar=async()=>{for(const id of ['oblique','nogps-1']){await client.eval(`document.querySelector('.gcp-editor [data-ed-photo="${id}"]').click()`);
        await until(()=>client.eval("!document.querySelector('[data-ed-viewer]').hidden&&document.querySelector('[data-ed-vimg]').naturalWidth===400&&/^x 200/.test(document.querySelector('[data-ed-vcoord]').textContent)"));
        await client.eval("document.querySelector('[data-ed-vdone]').click()");await until(()=>client.eval("document.querySelector('[data-ed-viewer]').hidden"));}};
      await openFar();
      // 100 ft: the nearest page and the first radius page are read, the second radius page fails.
      await client.eval("{let n=0;fixture.gcp.dropBefore=path=>path.endsWith('/gcp-images')&&++n===3;}document.querySelector('[data-ed-radius=\"100\"]').click()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-images-retry]')"));
      assert.deepEqual((await shownPhotos()).sort(),['near-5','nogps-1','oblique'],'the marked photos stay listed beside the error');
      assert.ok(await client.eval("document.querySelector('.gcp-editor [data-ed-photo=\"near-5\"]').classList.contains('marked')&&document.querySelector('.gcp-editor [data-ed-photo=\"near-5\"]').textContent.includes('N_0005.JPG')"),'named from the last complete read');
      assert.equal(await client.eval("document.querySelector('.gcp-editor [data-ed-photos]').textContent.includes('Loading photos')"),false,'the error is shown, not a load');
      await openFar();
      await client.eval("fixture.gcp.hold=[{match:(path,method)=>method==='GET'&&path.endsWith('/gcp-images')}];document.querySelector('.gcp-editor [data-ed-images-retry]').click()");
      await until(()=>client.eval('fixture.gcp.hold[0].waiting===true'));
      assert.ok(await client.eval("document.querySelector('.gcp-editor [data-ed-photos]').textContent.includes('Loading photos')"),'Try again shows the read');
      assert.deepEqual((await shownPhotos()).sort(),['near-5','nogps-1','oblique'],'the marked photos stay listed while Try again is pending');
      await openFar();
      await client.eval('fixture.gcp.hold[0].release()');
      await until(async()=>(await shownPhotos()).length===212&&!await client.eval("!!document.querySelector('.gcp-editor [data-ed-images-retry]')"));
      const ids=await shownPhotos();assert.equal(new Set(ids).size,212,'every photo once');
      assert.equal(await client.eval("document.querySelectorAll('.gcp-editor [data-ed-photo].marked').length"),3);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
      }finally{await client.eval("fixture.gcp.imagePage=null;fixture.gcp.dropBefore=null;fixture.gcp.hold=null;document.querySelector('[data-ed-cancel]')?.click()");}
    });
    await t.test('GCP editor: Include and role save at once, an unsaved mark warns on Cancel and retries with its key, units are asked, read-only staff cannot write',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      await client.eval("document.querySelector('#gcp-ed-inc-p1').click()");
      await until(async()=>(await gcpCalls('PATCH','/points/p1/inclusion')).length===1);
      const include=(await gcpCalls('PATCH','/points/p1/inclusion'))[0];assert.deepEqual(include.body,{included:true});assert.ok(include.headers['Idempotency-Key']);
      assert.match(await client.eval("document.querySelector('.gcp-ed-ptlist').textContent"),/Included · 4[\s\S]*Excluded · 1/);
      await client.eval("document.querySelector('[data-ed-role=p2a]').click()");
      await until(async()=>(await gcpCalls('PATCH','/gcp-points/p2a')).length===1);
      assert.deepEqual((await gcpCalls('PATCH','/gcp-points/p2a'))[0].body,{role:'checkpoint'});
      assert.equal(await client.eval("document.querySelector('[data-ed-role=p2a]').textContent"),'Check');
      await client.eval("fixture.gcp.loseReply=(path,method)=>path.endsWith('/gcp-correspondences')&&method==='POST';document.querySelector('[data-ed-photo]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      await realClick(await point('[data-ed-vimg]'));
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.match(await client.eval("document.querySelector('[data-ed-vcoord]').textContent"),/not saved/);
      await client.eval("document.querySelector('[data-ed-vdone]').click();document.querySelector('[data-ed-cancel]').click()");
      assert.equal(await client.eval("document.querySelector('[data-ed-leave]').hidden"),false);
      assert.equal(await client.eval("document.querySelector('[data-ed-leave-text]').textContent"),'1 change could not be saved. Leave anyway?');
      assert.equal(await client.eval('fixture.closed'),null,'Cancel does not leave with an unsaved mark');
      await client.eval("document.querySelector('[data-ed-stay]').click();document.querySelector('[data-ed-retry]').click()");
      await until(async()=>(await gcpCalls('POST','/gcp-correspondences')).length===2&&await client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const [lost,retried]=await gcpCalls('POST','/gcp-correspondences');assert.equal(retried.headers['Idempotency-Key'],lost.headers['Idempotency-Key'],'a retry reuses its key');
      assert.equal(await client.eval('fixture.gcp.marks.length'),1,'the committed mark is answered from its receipt, not created twice');
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.deepEqual(await client.eval('[fixture.closed.saved,fixture.closed.summary.text]'),[true,'2 controls, 2 checkpoints, 1 mark']);
      // Survey files that came with the photos are imported on open; one without units asks for them.
      await client.eval("fixture.gcpReset();fixture.gcp.sources=[{fileId:'auto',name:'flight/a/Site points.csv',format:'emlid-all-columns-v1',importable:true},{fileId:'csv',name:'flight/nested/deep/Local.csv',format:'emlid-all-columns-v1',importable:false,errorCode:'gcp_units_required'}];fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-units-select]')&&!!document.querySelector('.gcp-ed-ptlist')"));
      assert.deepEqual((await gcpCalls('POST','/import-source'))[0].body,{fileId:'auto'},'units in the file: imported without a question');
      assert.match(await client.eval("document.querySelector('.gcp-ed-units').textContent"),/Local\.csv doesn't state its units\./);
      await client.eval("document.querySelector('[data-ed-units-import]').click()");assert.match(await client.eval("document.querySelector('[data-ed-units-note]').textContent"),/Choose the units first/);
      await client.eval("{const select=document.querySelector('[data-ed-units-select]');select.value='ftUS';}document.querySelector('[data-ed-units-import]').click()");
      await until(async()=>(await gcpCalls('POST','/import-source')).length===2);
      assert.deepEqual((await gcpCalls('POST','/import-source-preview'))[0].body,{fileId:'csv',declarations:{linearUnit:'ftUS'}});
      assert.deepEqual((await gcpCalls('POST','/import-source'))[1].body,{fileId:'csv',declarations:{linearUnit:'ftUS'},confirmationToken:'token-ftUS'});
      await client.eval("fixture.editorHandle.dispose()");
      // Read-only staff see points, photos and marks, and change nothing.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.marks=[{id:'kept',pointId:'p2a',imageFileId:'img-0-0',pixelX:200,pixelY:150}];fixture.editor({canWrite:false})");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      assert.equal(await client.eval("document.querySelectorAll('button[data-ed-role],.gcp-ed-import').length"),0);
      assert.equal(await client.eval("[...document.querySelectorAll('[data-ed-include]')].every(input=>input.disabled)"),true);
      await client.eval("document.querySelector('[data-ed-photo]').click()");await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      assert.equal(await client.eval("[...document.querySelectorAll('[data-ed-write]')].every(element=>element.hidden)"),true,'no Remove or Next-photo control');
      await realClick(await point('[data-ed-vimg]'));await delay(100);
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.method!=='GET').length,0,'read-only clicks never write');
      await client.eval("fixture.editorHandle.dispose()");
    });
    await t.test('GCP editor: set names are text, a failed removal retried clears the mark, a second Escape still closes cleanly',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.sets.push({id:'set2',displayName:'<img src=x onerror=window.__xss=1>',pointCount:1});fixture.gcp.points.push(Object.assign({},fixture.gcp.points[1],{id:'q1',setId:'set2',label:'Q1',externalId:'Q1'}));fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      assert.equal(await client.eval("document.querySelector('[data-ed-point=q1] small').textContent"),'<img src=x onerror=window.__xss=1>');
      assert.equal(await client.eval("document.querySelectorAll('.gcp-editor img[src=x]').length"),0);assert.equal(await client.eval('window.__xss'),undefined);
      await client.eval("document.querySelector('[data-ed-photo]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      await realClick(await point('[data-ed-vimg]'));await until(async()=>(await gcpCalls('POST','/gcp-correspondences')).length===1);
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      await client.eval("fixture.gcp.fail=(path,method)=>method==='DELETE';document.querySelector('[data-ed-vremove]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.equal(await client.eval("document.querySelector('[data-ed-vcoord]').textContent"),'No mark yet','an unsettled removal stays pending, not undone');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-vcoord]').textContent==='No mark yet'&&!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      assert.equal(await client.eval('fixture.gcp.marks.length'),0);
      // A create that committed but lost its reply: Remove waits for it; Retry gets its receipt; then Remove deletes it.
      await client.eval("fixture.gcp.loseReply=(path,method)=>method==='POST'");await realClick(await point('[data-ed-vimg]'));
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      const deletesBefore=(await client.eval('fixture.gcp.calls')).filter(call=>call.method==='DELETE').length;
      await client.eval("document.querySelector('[data-ed-vremove]').click()");
      await until(()=>client.eval("document.querySelector('.gcp-ed-points').textContent.includes('was not saved. Retry it first')"));
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.method==='DELETE').length,deletesBefore,'no removal while the create is unsettled');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')&&/^x /.test(document.querySelector('[data-ed-vcoord]').textContent)"));
      let creates=await gcpCalls('POST','/gcp-correspondences');assert.equal(creates.at(-1).headers['Idempotency-Key'],creates.at(-2).headers['Idempotency-Key']);assert.deepEqual(creates.at(-1).body,creates.at(-2).body);
      const lostId=await client.eval('fixture.gcp.marks[0].id');
      await client.eval("document.querySelector('[data-ed-vremove]').click()");
      await until(async()=>(await gcpCalls('DELETE','/gcp-correspondences/'+lostId)).length===1&&await client.eval('fixture.gcp.marks.length===0'));
      // A create still running on the server when its reply is lost: Retry is told it is in progress, then gets its receipt.
      await client.eval("fixture.gcp.holdCommit=(path,method)=>path.endsWith('/gcp-correspondences')&&method==='POST'");await realClick(await point('[data-ed-vimg]'));
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(async()=>(await gcpCalls('POST','/gcp-correspondences')).length===creates.length+2);
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.equal(await client.eval('fixture.gcp.marks.length'),0,'still running');
      assert.equal(await client.eval('fixture.commitHeld()'),true);
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')&&/^x /.test(document.querySelector('[data-ed-vcoord]').textContent)"));
      creates=await gcpCalls('POST','/gcp-correspondences');assert.equal(new Set(creates.slice(-3).map(call=>call.headers['Idempotency-Key'])).size,1,'one create, one key');
      // A move whose reply is lost is retried as exactly that move, never as a create under its key.
      const movedId=await client.eval('fixture.gcp.marks[0].id');
      await client.eval("fixture.gcp.loseReply=(path,method)=>method==='PATCH'");await realClick(await point('[data-ed-vimg]',0.6,0.6));
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await realClick(await point('[data-ed-vimg]',0.3,0.3));await delay(100);
      assert.equal((await gcpCalls('PATCH','/gcp-correspondences/'+movedId)).length,1,'a new placement waits for the unsettled move');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const moves=await gcpCalls('PATCH','/gcp-correspondences/'+movedId);assert.equal(moves.length,2);assert.equal(moves[1].headers['Idempotency-Key'],moves[0].headers['Idempotency-Key']);assert.deepEqual(moves[1].body,moves[0].body);
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.method==='POST'&&call.headers['Idempotency-Key']===moves[0].headers['Idempotency-Key']).length,0,'no create under the move key');
      await client.eval("document.querySelector('[data-ed-vremove]').click()");await until(()=>client.eval('fixture.gcp.marks.length===0'));
      // Escape closes the photo; a native close of the dialog (a repeated Escape) still finishes and reports.
      await client.eval("document.querySelector('dialog.gcp-editor').close()");
      await until(()=>client.eval("!!fixture.closed&&document.querySelector('dialog.gcp-editor')===null"));
      assert.equal(await client.eval('fixture.closed.saved'),false);
    });
    await t.test('GCP editor: a same-session downgrade goes read-only, session loss closes, a stale Include shows the server value, a lost manual import is not repeated, marked photos without GPS stay reachable',async()=>{
      await client.eval("window.__write=true;window.__session=true;fixture.gcpReset();fixture.gcpSite();fixture.gcp.marks=[{id:'nogps-mark',pointId:'p2a',imageFileId:'nogps-1',pixelX:200,pixelY:150}];fixture.editor({canWrite:()=>window.__write,isCurrent:()=>window.__session})");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      // An Include the server reports as superseded is reconciled: the saved value shows, nothing is sent again.
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/inclusion')&&fixture.refuse('A newer change was saved.',409,'gcp_inclusion_superseded');document.querySelector('#gcp-ed-inc-p1').click()");
      await until(()=>client.eval("document.querySelector('.gcp-ed-points').textContent.includes('1 include was refused: A newer change was saved.')"));
      assert.equal(await client.eval("document.querySelector('#gcp-ed-inc-p1').checked"),false);assert.equal((await gcpCalls('PATCH','/points/p1/inclusion')).length,1);
      assert.doesNotMatch(await client.eval("document.querySelector('[data-ed-status]').textContent"),/not saved/);
      // A manual import whose reply was lost is retried under its key and answered, not imported twice.
      await client.eval("document.querySelector('.gcp-ed-import').open=true;{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));const input=document.querySelector('#gcp-ed-import-file');input.files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}");
      await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.startsWith('1 point')"));
      await client.eval("fixture.gcp.loseReply=(path,method)=>path.endsWith('/gcp-sets/import');document.querySelector('[data-ed-import-form]').requestSubmit()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.equal(await client.eval('fixture.gcp.sets.length'),2);
      await client.eval("document.querySelector('[data-ed-cancel]').click()");assert.equal(await client.eval("document.querySelector('[data-ed-leave]').hidden"),false,'an unsaved import warns on Cancel');await client.eval("document.querySelector('[data-ed-stay]').click()");
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const imports=await gcpCalls('POST','/gcp-sets/import');assert.equal(imports.length,2);assert.equal(imports[1].headers['Idempotency-Key'],imports[0].headers['Idempotency-Key']);
      assert.equal(await client.eval('fixture.gcp.sets.length'),2,'one set, not two');
      // A saved mark on a photo without GPS is still listed for its point, opens, and can be removed.
      await client.eval("document.querySelector('[data-ed-select=p2a]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-photo=\"nogps-1\"]')"));
      assert.match(await client.eval("document.querySelector('[data-ed-photo=\"nogps-1\"]').textContent"),/no GPS or far/);
      await client.eval("document.querySelector('[data-ed-photo=\"nogps-1\"]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&/^x 200/.test(document.querySelector('[data-ed-vcoord]').textContent)"));
      // Losing write access in the same session turns the editor read-only at once.
      await client.eval('window.__write=false');
      await until(()=>client.eval("document.querySelector('[data-ed-vremove]').hidden&&document.querySelectorAll('button[data-ed-role]').length===0&&[...document.querySelectorAll('[data-ed-include]')].every(input=>input.disabled)"));
      await realClick(await point('[data-ed-vimg]',0.2,0.2));await delay(100);
      assert.equal((await gcpCalls('PATCH','/gcp-correspondences/nogps-mark')).length,0,'no writes after a downgrade');
      await client.eval('window.__write=true');await until(()=>client.eval("!document.querySelector('[data-ed-vremove]').hidden"));
      await client.eval("document.querySelector('[data-ed-vremove]').click()");await until(async()=>(await gcpCalls('DELETE','/gcp-correspondences/nogps-mark')).length===1);
      // A full photo held in the transport when the session goes is never fetched.
      await client.eval("document.querySelector('[data-ed-vdone]').click();document.querySelector('[data-ed-radius=\"100\"]').click()");await delay(1500);
      await client.eval("fixture.photoCalls.length=0;fixture.holdPhoto=true;document.querySelector('[data-ed-photo]').click()");
      await until(()=>client.eval('!!fixture.releasePhoto'));await client.eval('window.__session=false;fixture.releasePhoto();fixture.releasePhoto=null');
      // Session loss closes the editor and releases the private photo.
      await until(()=>client.eval("!!fixture.closed&&document.querySelector('dialog.gcp-editor')===null"));
      assert.equal(await client.eval('fixture.closed.saved'),false);
      assert.equal((await client.eval('fixture.photoCalls')).filter(id=>id!=='nogps-1').length,0,'the held full photo was not fetched after the session went');
    });
    await t.test('GCP editor: a held change is not sent after a downgrade; an unresolved Include blocks new intent; a failed read-back is not a failed save; a transport 409 is not a server answer; an import needs its own receipt',async()=>{
      await client.eval("window.__write=true;fixture.gcpReset();fixture.gcpSite();fixture.editor({canWrite:()=>window.__write})");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      // Held in the transport while write access goes: the final check stops it.
      await client.eval("fixture.holdDispatch=true;document.querySelector('[data-ed-role=p2a]').click()");await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval('window.__write=false;fixture.releaseDispatch();fixture.releaseDispatch=null');
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.equal((await gcpCalls('PATCH','/gcp-points/p2a')).length,0,'nothing is sent without write access');
      await client.eval('window.__write=true');await until(()=>client.eval("!!document.querySelector('[data-ed-retry]')"));await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(async()=>(await gcpCalls('PATCH','/gcp-points/p2a')).length===1);
      // A transport 409 (no server answer) leaves the Include unresolved under its key; a second toggle waits for it.
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/inclusion')&&fixture.transport409('Access changed while this request was running. Please retry.');document.querySelector('#gcp-ed-inc-p1').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("document.querySelector('#gcp-ed-inc-p1').click()");
      await until(()=>client.eval("document.querySelector('.gcp-ed-points').textContent.includes('p1') || document.querySelector('.gcp-ed-points').textContent.includes('was not saved. Retry it first')"));
      assert.match(await client.eval("document.querySelector('.gcp-ed-points').textContent"),/include was not saved\. Retry it first/);
      let includes=await gcpCalls('PATCH','/points/p1/inclusion');assert.equal(includes.length,1,'no new Include while the first is unresolved');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(async()=>(await gcpCalls('PATCH','/points/p1/inclusion')).length===2);
      includes=await gcpCalls('PATCH','/points/p1/inclusion');assert.equal(includes[1].headers['Idempotency-Key'],includes[0].headers['Idempotency-Key'],'the retry keeps its key');assert.deepEqual(includes[1].body,{included:true});
      await until(()=>client.eval("document.querySelector('#gcp-ed-inc-p1').checked&&!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      // Include and role of one point change one at a time: a role click while its Include is in flight waits.
      await client.eval("fixture.holdDispatch=true;document.querySelector('#gcp-ed-inc-p2a').click()");await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("document.querySelector('[data-ed-role=p2a]').click()");
      assert.match(await client.eval("document.querySelector('.gcp-ed-points').textContent"),/2a include is still saving/);
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      assert.equal((await gcpCalls('PATCH','/gcp-points/p2a')).length,1,'no role change while the Include was in flight');
      // The Include receipt cannot be reserved (503): not a refusal; the same request is retried under the same key.
      await client.eval("fixture.gcp.preReceipt=(path,method)=>path.endsWith('/points/p8a/inclusion')&&fixture.refuse('The Include receipt is unavailable.',503,'gcp_inclusion_receipt_unavailable');document.querySelector('#gcp-ed-inc-p8a').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.equal(await client.eval("document.querySelector('#gcp-ed-inc-p8a').checked"),false,'kept as asked, not replaced by a read');
      await client.eval("fixture.gcp.preReceipt=null;document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const p8a=await gcpCalls('PATCH','/points/p8a/inclusion');assert.equal(p8a.length,2);assert.equal(p8a[1].headers['Idempotency-Key'],p8a[0].headers['Idempotency-Key']);
      assert.equal(await client.eval("fixture.gcp.points.find(point=>point.id==='p8a').included"),false);
      // The change saves, but reading it back is refused: still saved, key unchanged, nothing to retry.
      await client.eval("fixture.gcp.fail=(path,method)=>method==='GET'&&path==='/api/v1/gcp-sets/set'&&fixture.refuse('Not allowed',403,'forbidden');document.querySelector('[data-ed-role=p8a]').click()");
      await until(()=>client.eval("document.querySelector('.gcp-ed-points').textContent.includes('was saved, but its current value could not be read')"));
      assert.doesNotMatch(await client.eval("document.querySelector('[data-ed-status]').textContent"),/not saved/);assert.equal((await gcpCalls('PATCH','/gcp-points/p8a')).length,1);
      // A manual import answered with an unreadable 2xx is not settled; a second import waits; Retry gets the receipt.
      await client.eval("document.querySelector('.gcp-ed-import').open=true;{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));document.querySelector('#gcp-ed-import-file').files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}");
      await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.startsWith('1 point')"));
      await client.eval("fixture.gcp.emptyReply=(path,method)=>path.endsWith('/gcp-sets/import');document.querySelector('[data-ed-import-form]').requestSubmit()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));document.querySelector('#gcp-ed-import-file').files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}");
      await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.includes('not settled yet')"));
      assert.equal((await gcpCalls('POST','/gcp-sets/import')).length,1,'no second import while the first is unresolved');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const imports=await gcpCalls('POST','/gcp-sets/import');assert.equal(imports.length,2);assert.equal(imports[1].headers['Idempotency-Key'],imports[0].headers['Idempotency-Key']);
      assert.equal(await client.eval('fixture.gcp.sets.length'),2,'one set');
      await client.eval("fixture.editorHandle.dispose()");
    });
    await t.test('GCP editor: an import waits for an unsettled removal, an edit waits for a reload, and settled results land on the current mark and point',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.points.push(Object.assign({},fixture.gcp.points[0],{id:'p3a',label:'3a',externalId:'3a',included:true}));fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      await client.eval("document.querySelector('[data-ed-photo]').click()");await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      await realClick(await point('[data-ed-vimg]'));await until(()=>client.eval("/^x /.test(document.querySelector('[data-ed-vcoord]').textContent)&&!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      // The removal fails before the server sees it; an import now waits instead of reloading the mark back.
      await client.eval("fixture.gcp.fail=(path,method)=>method==='DELETE';document.querySelector('[data-ed-vremove]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("document.querySelector('[data-ed-vdone]').click();document.querySelector('.gcp-ed-import').open=true;{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));document.querySelector('#gcp-ed-import-file').files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}");
      await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent==='Save or retry the open changes first.'"));
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.url.includes('/gcp-sets/import')).length,0,'no import while a removal is open');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("fixture.gcp.marks.length===0&&!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      assert.equal(await client.eval("document.querySelector('[data-ed-photo] .gcp-ed-badge')"),null,'the removed mark is gone from the editor');
      // Positive control: with nothing open, the import runs; while its reload is held, an edit waits.
      await client.eval("{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));document.querySelector('#gcp-ed-import-file').files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}");
      await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.startsWith('1 point')"));
      await client.eval("fixture.holdDispatch=(url,method)=>method==='GET'&&url.endsWith('/gcp-sets');document.querySelector('[data-ed-import-form]').requestSubmit()");
      await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("document.querySelector('#gcp-ed-inc-p3a').click()");
      assert.match(await client.eval("document.querySelector('.gcp-ed-points').textContent"),/Wait until the points finish loading/);
      assert.equal((await gcpCalls('PATCH','/points/p3a/inclusion')).length,0,'no edit during a reload');
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');
      await until(()=>client.eval("fixture.gcp.sets.length===2&&!!document.querySelector('#gcp-ed-inc-p3a')&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      // Positive control: after the reload the same edit saves and its read-back lands on the current point.
      await client.eval("document.querySelector('#gcp-ed-inc-p3a').click()");
      await until(()=>client.eval("!document.querySelector('#gcp-ed-inc-p3a').checked&&!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      assert.equal((await gcpCalls('PATCH','/points/p3a/inclusion')).length,1);assert.equal(await client.eval("fixture.gcp.points.find(point=>point.id==='p3a').included"),false);
      await client.eval("fixture.editorHandle.dispose()");
    });
    await t.test('GCP editor: only known outcomes settle; a recorded refusal settles before its read-back; imports are admitted after preparation and hold Save until their reload',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      // An unknown coded 409 is not a recorded outcome: the Include stays open under its key.
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/points/p2a/inclusion')&&fixture.refuse('Something new.',409,'something_new');document.querySelector('#gcp-ed-inc-p2a').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("document.querySelector('[data-ed-retry]').click()");await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const p2a=await gcpCalls('PATCH','/points/p2a/inclusion');assert.equal(p2a.length,2);assert.equal(p2a[1].headers['Idempotency-Key'],p2a[0].headers['Idempotency-Key']);
      // A recorded 404 is never resent; while reading the point back fails, the change keeps its place: no new Include of
      // that point and no clean Save. Retry only reads.
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/points/p8a/inclusion')&&fixture.refuse('The point is gone.',404,'gcp_point_not_found');fixture.gcp.failGet=true;document.querySelector('#gcp-ed-inc-p8a').click()");
      await until(()=>client.eval("document.querySelector('.gcp-ed-points').textContent.includes('was refused: The point is gone. Its current value could not be read; Retry to read it.')"));
      assert.match(await client.eval("document.querySelector('[data-ed-status]').textContent"),/^1 change not saved/);
      await client.eval("document.querySelector('#gcp-ed-inc-p8a').click()");assert.match(await client.eval("document.querySelector('.gcp-ed-points').textContent"),/include was not saved\. Retry it first/);
      await client.eval("document.querySelector('[data-ed-save]').click()");assert.equal(await client.eval("document.querySelector('[data-ed-leave]').hidden"),false,'no clean Save before the read');await client.eval("document.querySelector('[data-ed-stay]').click()");
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      assert.equal((await gcpCalls('PATCH','/points/p8a/inclusion')).length,1,'the refused change is never resent');
      assert.equal(await client.eval("document.querySelector('#gcp-ed-inc-p8a').checked"),true,'the read shows what the server holds');
      // The same for a refused mark create: its read-back keeps the place; Retry reads, never creates again.
      await client.eval("document.querySelector('[data-ed-photo]').click()");await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      const createsBefore=(await gcpCalls('POST','/gcp-correspondences')).length;
      await client.eval("fixture.gcp.fail=(path,method)=>method==='POST'&&path.endsWith('/gcp-correspondences')&&fixture.refuse('A mark is already there.',409,'correspondence_exists');fixture.gcp.failGet='/gcp-correspondences'");
      await realClick(await point('[data-ed-vimg]'));
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("document.querySelector('[data-ed-retry]').click()");await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      assert.equal((await gcpCalls('POST','/gcp-correspondences')).length,createsBefore+1,'the refused create is never sent again');
      await client.eval("document.querySelector('[data-ed-vdone]').click()");
      // A manual import the endpoint refuses (recorded 409) ends; the corrected import then runs.
      const pick="{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));document.querySelector('#gcp-ed-import-file').files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}";
      await client.eval("document.querySelector('.gcp-ed-import').open=true;"+pick);await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.startsWith('1 point')"));
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/gcp-sets/import')&&fixture.refuse('Preview again before importing.',409,'gcp_preview_confirmation_required');document.querySelector('[data-ed-import-form]').requestSubmit()");
      await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent==='Preview again before importing.'"));
      assert.doesNotMatch(await client.eval("document.querySelector('[data-ed-status]').textContent"),/not saved/);
      await client.eval(pick);await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.startsWith('1 point')"));
      // The corrected import's reload is held: Save waits instead of closing on the old summary.
      await client.eval("fixture.holdDispatch=(url,method)=>method==='GET'&&url.endsWith('/gcp-sets');document.querySelector('[data-ed-import-form]').requestSubmit()");
      await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("document.querySelector('[data-ed-save]').click()");
      assert.match(await client.eval("document.querySelector('.gcp-ed-points').textContent"),/Wait until the points finish loading/);assert.equal(await client.eval('fixture.closed'),null);
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');
      await until(()=>client.eval("fixture.gcp.sets.length===2&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')&&!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      // A reload that fails after a saved import: Save waits; Retry only reads again, it does not import again.
      await client.eval(pick);await until(()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent.startsWith('1 point')"));
      await client.eval("fixture.gcp.fail=(path,method)=>method==='GET'&&path==='/api/v1/datasets/ed/gcp-sets';document.querySelector('[data-ed-import-form]').requestSubmit()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval("document.querySelector('[data-ed-save]').click()");
      assert.match(await client.eval("document.querySelector('.gcp-ed-points').textContent"),/could not be read/);assert.equal(await client.eval('fixture.closed'),null);
      const importsBefore=(await gcpCalls('POST','/gcp-sets/import')).length;
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("fixture.gcp.sets.length===3&&!document.querySelector('[data-ed-status]').textContent.includes('not saved')&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.equal((await gcpCalls('POST','/gcp-sets/import')).length,importsBefore,'Retry reads again; it does not import again');
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.equal(await client.eval('fixture.closed.saved'),true);
      // A stored source imported while the editor first loads, whose reply is lost before it commits: once it lands, Retry
      // reads the new points (without importing again) and Save counts them.
      await client.eval("fixture.gcpReset();fixture.gcp.sources=[{fileId:'auto',name:'flight/a/b/Site points.csv',format:'emlid-all-columns-v1',importable:true}];fixture.gcp.holdCommit=(path,method)=>path.endsWith('/import-source');fixture.editor()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      assert.equal(await client.eval("document.querySelectorAll('.gcp-ed-pt').length"),0);
      assert.equal(await client.eval('fixture.commitHeld()'),true);
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.includes('not saved')&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      const stored=await gcpCalls('POST','/import-source');assert.equal(stored.length,2);assert.equal(stored[1].headers['Idempotency-Key'],stored[0].headers['Idempotency-Key']);
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.deepEqual(await client.eval('[fixture.closed.saved,fixture.closed.summary.text]'),[true,'2 controls, 1 checkpoint, 0 marks']);
      // Units import: an edit opened while the preview was held keeps the import from being sent; after it settles, the import runs.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.sources=[{fileId:'csv',name:'flight/nested/deep/Local.csv',format:'emlid-all-columns-v1',importable:false,errorCode:'gcp_units_required'}];fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-units-select]')&&!!document.querySelector('.gcp-ed-ptlist')"));
      await client.eval("document.querySelector('[data-ed-units-select]').value='ftUS';fixture.holdDispatch=(url,method)=>url.endsWith('/import-source-preview');document.querySelector('[data-ed-units-import]').click()");
      await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("fixture.gcp.fail=(path,method)=>path==='/api/v1/gcp-points/p2a';document.querySelector('[data-ed-role=p2a]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.startsWith('1 change not saved')"));
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');
      await until(()=>client.eval("document.querySelector('[data-ed-units-note]')?.textContent==='Save or retry the open changes first.'"));
      assert.equal((await gcpCalls('POST','/import-source')).length,0,'not sent while the role change is open');
      await client.eval("document.querySelector('[data-ed-retry]').click()");await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      await client.eval("document.querySelector('[data-ed-units-select]').value='ftUS';document.querySelector('[data-ed-units-import]').click()");
      await until(async()=>(await gcpCalls('POST','/import-source')).length===1&&await client.eval("!document.querySelector('[data-ed-units-select]')&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.equal(await client.eval('fixture.closed.summary.checkpoints'),2,'the role change made while the preview was held is in the saved summary');
    });
    await t.test('GCP editor: a refusal still being read back blocks imports; discovery during the first load makes a manual import wait, then its own import is counted',async()=>{
      const pick="{const dt=new DataTransfer();dt.items.add(new File(['id,lat,lon'],'extra.csv',{type:'text/csv'}));document.querySelector('#gcp-ed-import-file').files=dt.files;document.querySelector('#gcp-ed-import-format').value='generic-csv-v1';document.querySelector('[data-ed-import-form]').requestSubmit();}";
      const note=()=>client.eval("document.querySelector('[data-ed-import-note]')?.textContent");
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('.gcp-editor [data-ed-photo]')"));
      // A recorded Include refusal whose read-back is held is still an open edit: no import until the read finishes.
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/points/p2a/inclusion')&&fixture.refuse('A newer change was saved.',409,'gcp_inclusion_superseded');fixture.holdDispatch=(url,method)=>method==='GET'&&url.endsWith('/gcp-sets/set');document.querySelector('#gcp-ed-inc-p2a').click()");
      await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("document.querySelector('.gcp-ed-import').open=true;"+pick);await until(async()=>await note()==='Save or retry the open changes first.');
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.url.includes('/gcp-sets/import')).length,0);
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      await client.eval(pick);await until(async()=>(await note())?.startsWith('1 point'));
      assert.equal((await gcpCalls('PATCH','/points/p2a/inclusion')).length,1,'the refusal was read, never resent');
      // The same for a refused mark create.
      await client.eval("document.querySelector('[data-ed-photo]').click()");await until(()=>client.eval("document.querySelector('[data-ed-vimg]').naturalWidth===400&&!document.querySelector('[data-ed-vimg]').hidden"));
      await client.eval("fixture.gcp.fail=(path,method)=>method==='POST'&&path.endsWith('/gcp-correspondences')&&fixture.refuse('A mark is already there.',409,'correspondence_exists');fixture.holdDispatch=(url,method)=>method==='GET'&&url.endsWith('/gcp-correspondences')");
      await realClick(await point('[data-ed-vimg]'));await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("document.querySelector('[data-ed-vdone]').click();"+pick);await until(async()=>await note()==='Save or retry the open changes first.');
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');await until(()=>client.eval("!document.querySelector('[data-ed-status]').textContent.includes('Saving')"));
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.method==='POST'&&call.url.endsWith('/gcp-sets/import')).length,0);
      await client.eval("fixture.editorHandle.dispose()");
      // The first load's discovery is held: a manual import waits for it; then the stored source is imported and counted.
      await client.eval("fixture.gcpReset();fixture.gcp.sources=[{fileId:'auto',name:'flight/a/b/Site points.csv',format:'emlid-all-columns-v1',importable:true}];fixture.holdDispatch=(url,method)=>url.includes('/gcp-sources');fixture.editor()");
      await until(()=>client.eval('!!fixture.releaseDispatch'));
      await client.eval("document.querySelector('.gcp-ed-import').open=true;"+pick);await until(async()=>await note()==='Wait until the points finish loading.');
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.url.includes('/gcp-sets/import')).length,0,'no manual import during the first load');
      await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.equal((await gcpCalls('POST','/import-source')).length,1);
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.deepEqual(await client.eval('[fixture.closed.saved,fixture.closed.summary.text]'),[true,'2 controls, 1 checkpoint, 0 marks']);
    });
    await t.test('GCP editor: two stored sources, A lost its reply; Try again only reads while A is unresolved (B waits for A), Retry and Try again never overlap, and Save counts every acknowledged import',async()=>{
      const status=()=>client.eval("document.querySelector('[data-ed-status]').textContent");
      const sources="[{fileId:'a',name:'flight/a/A.csv',format:'emlid-all-columns-v1',importable:true},{fileId:'b',name:'flight/b/B.csv',format:'emlid-all-columns-v1',importable:true}]";
      for(const order of ['try-again-first','retry-first']){
        await client.eval(`fixture.gcpReset();fixture.gcp.sources=${sources};fixture.gcp.loseReply=(path,method)=>path.endsWith('/import-source')&&method==='POST';fixture.editor()`);
        await until(async()=>(await status()).startsWith('1 change not saved')&&await client.eval("!!document.querySelector('[data-ed-reload]')"));
        assert.equal((await gcpCalls('POST','/import-source')).length,1,`${order}: A sent; B not yet`);
        if(order==='try-again-first'){
          // Try again starts a load; while it reads, Retry of A waits.
          await client.eval("fixture.holdDispatch=(url,method)=>method==='GET'&&url.includes('/gcp-sources');document.querySelector('[data-ed-reload]').click()");
          await until(()=>client.eval('!!fixture.releaseDispatch'));
          // The load hides Retry; a stale click (if any button is still there) is refused.
          await client.eval("document.querySelector('[data-ed-retry]')?.click()");
          assert.equal((await gcpCalls('POST','/import-source')).length,1,'no Retry over the load');
          await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');
          // A was committed but is not acknowledged (its points are listed): the load reads them, and B waits for A.
          await until(async()=>!(await status()).startsWith('Loading')&&await client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!!document.querySelector('[data-ed-retry]')"));
          await delay(200);
          assert.equal((await gcpCalls('POST','/import-source')).length,1,'B is not sent while A is unresolved');
          // A's exact-key Retry settles it; only then is B sent, once.
          await client.eval("document.querySelector('[data-ed-retry]').click()");
        }else{
          // Retry of A is in flight; Try again waits instead of starting a load over it.
          await client.eval("fixture.holdDispatch=(url,method)=>method==='POST'&&url.endsWith('/import-source');document.querySelector('[data-ed-retry]').click()");
          await until(()=>client.eval('!!fixture.releaseDispatch'));
          await client.eval("document.querySelector('[data-ed-reload]')?.click()");
          assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.url.includes('/gcp-sources')).length,1,'no new load over the Retry');
          await client.eval('fixture.releaseDispatch();fixture.releaseDispatch=null');
        }
        await until(async()=>!(await status()).includes('not saved')&&!(await status()).startsWith('Loading')&&!(await status()).includes('Saving')&&await client.eval("document.querySelectorAll('.gcp-ed-pt').length===6"));
        const stored=await gcpCalls('POST','/import-source');
        assert.deepEqual(stored.map(call=>call.body.fileId).sort(),['a','a','b'],`${order}: A once plus its keyed replay, B once`);
        assert.equal(new Set(stored.filter(call=>call.body.fileId==='a').map(call=>call.headers['Idempotency-Key'])).size,1);
        await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
        assert.deepEqual(await client.eval('[fixture.closed.saved,fixture.closed.summary.text]'),[true,'3 controls, 1 checkpoint, 0 marks'],order);
      }
    });
    await t.test('GCP editor: with no survey file among the photos, a valid CSV beside them on the import mount is imported automatically',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcp.folderSources=[{path:'site/flight.csv',name:'site/flight.csv',importable:false,format:null,errorCode:'unsupported_gcp_format'},{path:'site/survey/points.csv',name:'site/survey/points.csv',importable:true,format:'emlid-all-columns-v1'}];fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')&&!document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      const imports=await gcpCalls('POST','/import-folder-source');
      assert.equal(imports.length,1);assert.deepEqual(imports[0].body,{path:'site/survey/points.csv'});assert.ok(imports[0].headers['Idempotency-Key']);
      assert.equal((await gcpCalls('POST','/import-source')).length,0);
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.equal(await client.eval('fixture.closed.saved'),true);
    });
    await t.test('GCP editor: several survey files each get a switch, all on; turning one off excludes only its points',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcp.sources=[{fileId:'a',name:'flight/a/A.csv',format:'emlid-all-columns-v1',importable:true},{fileId:'b',name:'flight/b/B.csv',format:'emlid-all-columns-v1',importable:true}];fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('[data-ed-set-include]').length===2&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.deepEqual(await client.eval("[...document.querySelectorAll('[data-ed-set-include]')].map(x=>x.checked)"),[true,true]);
      await client.eval("const b=document.querySelector('[data-ed-set-include=set-b]');b.checked=false;b.dispatchEvent(new Event('change',{bubbles:true}))");
      await until(async()=>(await gcpCalls('PATCH','/inclusion')).length===1&&!(await client.eval("document.querySelector('[data-ed-status]').textContent")).includes('Saving'));
      const patches=await gcpCalls('PATCH','/inclusion');assert.ok(patches[0].url.includes('/gcp-sets/set-b/points/pb1/inclusion'));assert.deepEqual(patches[0].body,{included:false,via:'file'});
      assert.equal(await client.eval("document.querySelector('[data-ed-set-include=set-b]').checked"),false);
      assert.equal(await client.eval("document.querySelector('#gcp-ed-inc-pb1').checked"),false);
      assert.equal(await client.eval("document.querySelector('[data-ed-set-include]:not([data-ed-set-include=set-b])').checked"),true,'the other file stays on');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: one file has a switch too; Off then On brings back only what Off excluded, keeping points excluded one by one and roles; same-name files are told apart',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.equal(await client.eval("document.querySelectorAll('[data-ed-set-include]').length"),1,'one imported file has its switch');
      const state=()=>client.eval("JSON.stringify(fixture.gcp.points.map(p=>[p.id,p.included,p.role]))");
      const before=await state();
      const flip=async on=>client.eval(`{const x=document.querySelector('[data-ed-set-include=set]');x.checked=${on};x.dispatchEvent(new Event('change',{bubbles:true}))}`);
      const settled=async n=>until(async()=>(await gcpCalls('PATCH','/inclusion')).length===n&&!(await client.eval("document.querySelector('[data-ed-status]').textContent")).includes('Saving'));
      await flip(false);await settled(3);
      assert.deepEqual((await gcpCalls('PATCH','/inclusion')).map(c=>c.url.split('/').at(-2)).sort(),['p1a','p2a','p8a'],'Off excludes the three included points only');
      await flip(true);await settled(6);
      assert.deepEqual((await gcpCalls('PATCH','/inclusion')).slice(3).map(c=>[c.url.split('/').at(-2),c.body.included]).sort(),[['p1a',true],['p2a',true],['p8a',true]],'On brings back exactly those');
      assert.equal(await state(),before,'p1 and BASE stay excluded; every role is unchanged');
      assert.deepEqual((await gcpCalls('PATCH','/inclusion')).slice(0,3).map(c=>c.body.via),['file','file','file'],'Off marks its exclusions as made by the file');
      assert.deepEqual((await gcpCalls('PATCH','/inclusion')).slice(3).map(c=>c.body.via),['file','file','file'],'On is the file restoring its own exclusions');
      // Off again, close the editor, reopen it: On still brings back only what the file excluded.
      await flip(false);await settled(9);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");await until(()=>client.eval('!!fixture.closed'));
      await client.eval("fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.equal(await client.eval("document.querySelector('[data-ed-set-include=set]').checked"),false,'the file reopens off');
      await flip(true);await settled(12);
      assert.deepEqual((await gcpCalls('PATCH','/inclusion')).slice(9).map(c=>c.url.split('/').at(-2)).sort(),['p1a','p2a','p8a'],'after reopen, only the file-suppressed points come back');
      assert.equal(await state(),before,'p1 and BASE still excluded after the reopen');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
      // Two imported files with the same name: two switches, labelled apart.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.sets.push({id:'set2',displayName:'Site points.csv',sourceFilename:'Site points.csv',pointCount:1});fixture.gcp.points.push({id:'q1',setId:'set2',label:'Q1',externalId:'Q1',latitude:10,longitude:20,elevationM:250,role:'control',included:true});fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('[data-ed-set-include]').length===2&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.deepEqual(await client.eval("[...document.querySelectorAll('.gcp-ed-files label')].map(x=>x.textContent.trim())"),['Site points.csv','Site points.csv (2)']);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: a file switch waits for a point change still saving, and On waits for a point whose read-back failed until Retry reads it',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      const flip=async on=>client.eval(`{const x=document.querySelector('[data-ed-set-include=set]');x.checked=${on};x.dispatchEvent(new Event('change',{bubbles:true}))}`);
      // A role change of p1a whose reply is lost (unsaved): Off is refused for the whole file, nothing is sent.
      await client.eval("fixture.gcp.fail=(path,method)=>path.startsWith('/api/v1/gcp-points/')&&method==='PATCH';document.querySelector('[data-ed-role=p1a]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-status]').textContent.includes('not saved')"));
      await flip(false);await delay(150);
      assert.equal((await gcpCalls('PATCH','/inclusion')).length,0,'no member was skipped silently: none was sent');
      assert.match(await client.eval("[...document.querySelectorAll('.gcp-editor [role=status]')].map(x=>x.textContent).join(' ')"),/1a has a change that is not saved yet/);
      assert.equal(await client.eval("document.querySelector('[data-ed-set-include=set]').checked"),true,'the switch shows the points as they are');
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(async()=>!(await client.eval("document.querySelector('[data-ed-status]').textContent")).includes('not saved'));
      // Off goes through, but one point's read-back fails: that change stays open with a Retry that only reads, and On
      // restores nothing (no partial restore) until the point's current value is known.
      await client.eval("fixture.gcp.failGet='/api/v1/gcp-sets/set'");
      await flip(false);
      await until(async()=>(await gcpCalls('PATCH','/inclusion')).length===3&&(await client.eval("document.querySelector('[data-ed-status]').textContent")).includes('1 change not saved'));
      await flip(true);await delay(150);
      assert.equal((await gcpCalls('PATCH','/inclusion')).length,3,'On sends nothing while a point is unconfirmed');
      assert.match(await client.eval("[...document.querySelectorAll('.gcp-editor [role=status]')].map(x=>x.textContent).join(' ')"),/has a change that is not saved yet/);
      assert.equal(await client.eval("document.querySelector('[data-ed-set-include=set]').checked"),false,'the switch shows the points as they are');
      const reads=(await gcpCalls('GET','/gcp-sets/set')).length;
      await client.eval("document.querySelector('[data-ed-retry]').click()");
      await until(async()=>!(await client.eval("document.querySelector('[data-ed-status]').textContent")).includes('not saved'));
      assert.equal((await gcpCalls('PATCH','/inclusion')).length,3,'Retry does not send the change again');
      assert.ok((await gcpCalls('GET','/gcp-sets/set')).length>reads,'Retry reads the point');
      await flip(true);
      await until(async()=>(await gcpCalls('PATCH','/inclusion')).length>=6);await delay(300);
      const restored=(await gcpCalls('PATCH','/inclusion')).slice(3).map(c=>c.url.split('/').at(-2));
      assert.equal(restored.length,3,'once read, On restores every point the file excluded');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: a load with nothing to import reads the points once',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.equal((await gcpCalls('GET','/gcp-sets')).length,1);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: an attached CSV that is not a survey file still lets it look beside the photos; with an attached survey file only CSVs a reuse recorded are added',async()=>{
      const folder="[{path:'site/survey/points.csv',name:'site/survey/points.csv',importable:true,format:'emlid-all-columns-v1'}]";
      await client.eval(`fixture.gcpReset();fixture.gcp.sources=[{fileId:'log',name:'flight/log.csv',importable:false,format:null,errorCode:'unsupported_gcp_format'}];fixture.gcp.folderSources=${folder};fixture.editor()`);
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      assert.equal((await gcpCalls('POST','/import-folder-source')).length,1);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
      await client.eval(`fixture.gcpReset();fixture.gcp.sources=[{fileId:'csv',name:'flight/Local.csv',importable:false,format:'emlid-all-columns-v1',errorCode:'gcp_units_required'}];fixture.gcp.folderSources=${folder};fixture.gcp.reusedSources=[{path:'site/added/new.csv',name:'site/added/new.csv',importable:true,format:'emlid-all-columns-v1'},{path:'site/added/gone.csv',name:'site/added/gone.csv',importable:false,format:null,error:'This survey file is no longer on the import mount.',errorCode:'gcp_source_unavailable'},{path:'site/added/notes.csv',name:'site/added/notes.csv',importable:false,format:null,error:'Not a survey file.',errorCode:'unsupported_gcp_format'}];fixture.editor()`);
      await until(()=>client.eval("!!document.querySelector('[data-ed-units-select]')"));
      // A recorded CSV gone (or replaced by a folder) stays in view as uncertain beside the recognized attached survey file;
      // a readable CSV that is not a survey file stays quiet.
      await until(()=>client.eval("[...document.querySelectorAll('.gcp-ed-problem')].some(p=>p.textContent.includes('gone.csv')&&p.textContent.includes('no longer on the import mount'))"));
      assert.equal(await client.eval("[...document.querySelectorAll('.gcp-ed-problem')].some(p=>p.textContent.includes('notes.csv'))"),false,'a non-survey CSV is not a problem');
      const looked=await gcpCalls('GET','/gcp-folder-sources');
      assert.ok(looked.length>=1&&looked.every(call=>call.url.includes('recorded=reuse')),'the attached survey file is used; the folder is not searched');
      assert.deepEqual((await gcpCalls('POST','/import-folder-source')).map(call=>call.body.path),['site/added/new.csv'],'a CSV a reuse recorded is imported alongside');
      await client.eval("fixture.gcp.reusedSources=null");
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: a refused folder import keeps the earlier row error, names the refused file and still imports later files; an uncertain one stops',async()=>{
      const rows="[{path:'site/a/bad-row.csv',name:'site/a/bad-row.csv',importable:false,format:null,error:'The CSV header could not be read.',errorCode:'gcp_header_unreadable'},{path:'site/b/refused.csv',name:'site/b/refused.csv',importable:true,format:'emlid-all-columns-v1'},{path:'site/c/good.csv',name:'site/c/good.csv',importable:true,format:'emlid-all-columns-v1'}]";
      await client.eval(`fixture.gcpReset();fixture.gcp.sources=[];fixture.gcp.folderSources=${rows};fixture.gcp.refuseFolder='site/b/refused.csv';fixture.editor()`);
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&[...document.querySelectorAll('.gcp-ed-problem')].some(p=>p.textContent.includes('refused.csv'))"));
      assert.deepEqual((await gcpCalls('POST','/import-folder-source')).map(call=>call.body.path),['site/b/refused.csv','site/c/good.csv'],'the later file is still imported');
      const shown=await client.eval("[...document.querySelectorAll('.gcp-ed-problem')].map(p=>p.textContent)");
      assert.ok(shown.some(text=>text.includes('bad-row.csv')&&text.includes('header could not be read')),'the earlier row error stays');
      assert.ok(shown.some(text=>text.includes('refused.csv')&&text.includes('invalid or ambiguous')),'the refused file is named');
      await client.eval("fixture.gcp.refuseFolder=null;document.querySelector('[data-ed-cancel]')?.click()");
      // An uncertain result (the reply was lost) is not a refusal: nothing after it is sent, and its write stays open.
      await client.eval(`fixture.gcpReset();fixture.gcp.sources=[];fixture.gcp.folderSources=${rows};fixture.gcp.loseReply=(path,method)=>method==='POST'&&path.endsWith('/import-folder-source');fixture.editor()`);
      await until(()=>client.eval("(fixture.gcp.calls||[]).some(call=>call.method==='POST'&&call.url.endsWith('/import-folder-source'))&&!document.querySelector('[data-ed-status]').textContent.startsWith('Loading')"));
      await delay(200);
      assert.deepEqual((await gcpCalls('POST','/import-folder-source')).map(call=>call.body.path),['site/b/refused.csv'],'no later file after an uncertain write');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: row errors stay through an uncertain import; its exact-key Retry refused keeps the file and reason (still importable, no longer importable, or gone), and later files then import and are read',async()=>{
      const rows="[{path:'site/a/bad-row.csv',name:'site/a/bad-row.csv',importable:false,format:null,error:'The CSV header could not be read.',errorCode:'gcp_header_unreadable'},{path:'site/b/unsure.csv',name:'site/b/unsure.csv',importable:true,format:'emlid-all-columns-v1'},{path:'site/c/good.csv',name:'site/c/good.csv',importable:true,format:'emlid-all-columns-v1'}]";
      // What discovery says of the refused file afterwards: unchanged, changed so it no longer imports, or gone.
      const after={importable:'',changed:"fixture.gcp.folderSources[1]={path:'site/b/unsure.csv',name:'site/b/unsure.csv',importable:false,format:null};",gone:"fixture.gcp.folderSources.splice(1,1);"};
      for(const [variant,rediscover] of Object.entries(after)){
        await client.eval(`fixture.gcpReset();fixture.gcp.sources=[];fixture.gcp.folderSources=${rows};fixture.gcp.dropBefore=(path,method)=>method==='POST'&&path.endsWith('/import-folder-source');fixture.editor()`);
        await until(()=>client.eval("!!document.querySelector('[data-ed-retry]')"));
        const shownUnsure=await client.eval("[...document.querySelectorAll('.gcp-ed-problem')].map(p=>p.textContent)");
        assert.ok(shownUnsure.some(text=>text.includes('bad-row.csv')&&text.includes('header could not be read')),`${variant}: the earlier row error stays while the import is uncertain`);
        assert.deepEqual((await gcpCalls('POST','/import-folder-source')).map(call=>call.body.path),['site/b/unsure.csv'],`${variant}: nothing after the uncertain import is sent`);
        // Retry sends the same request under the same key; the server now refuses it definitely.
        await client.eval(`fixture.gcp.refuseFolder='site/b/unsure.csv';${rediscover}document.querySelector('[data-ed-retry]').click()`);
        await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===5&&[...document.querySelectorAll('.gcp-ed-problem')].some(p=>p.textContent.includes('unsure.csv'))"));
        const posts=await gcpCalls('POST','/import-folder-source');
        assert.deepEqual(posts.map(call=>call.body.path),['site/b/unsure.csv','site/b/unsure.csv','site/c/good.csv'],`${variant}: the refused file is not sent again; the later file is`);
        assert.equal(posts[0].headers['Idempotency-Key'],posts[1].headers['Idempotency-Key'],`${variant}: Retry used the exact key`);
        const shown=await client.eval("[...document.querySelectorAll('.gcp-ed-problem')].map(p=>p.textContent)");
        assert.ok(shown.some(text=>text.includes('bad-row.csv')),`${variant}: the earlier row error stays`);
        assert.ok(shown.some(text=>text.includes('unsure.csv')&&text.includes('invalid or ambiguous')),`${variant}: the refused file and its reason stay`);
        assert.ok((await gcpCalls('GET','/gcp-sets')).length>=2,`${variant}: the later import is read back`);
        await client.eval("fixture.gcp.refuseFolder=null;document.querySelector('[data-ed-cancel]')?.click()");
      }
    });
    await t.test('GCP editor: a named row problem already shown and a refusal settled on exact-key Retry both stay when the discovery after it fails, and nothing is resent',async()=>{
      const rows="[{path:'site/a/bad-row.csv',name:'site/a/bad-row.csv',importable:false,format:null,error:'The header row could not be read.',errorCode:'gcp_header_unreadable'},{path:'site/b/unsure.csv',name:'site/b/unsure.csv',importable:true,format:'emlid-all-columns-v1'},{path:'site/c/good.csv',name:'site/c/good.csv',importable:true,format:'emlid-all-columns-v1'}]";
      // Points are already imported. bad-row is listed; unsure's first request never reaches the server, so it waits for Retry.
      await client.eval(`fixture.gcpReset();fixture.gcpSite();fixture.gcp.sources=[];fixture.gcp.folderSources=${rows};fixture.gcp.dropBefore=(path,method)=>method==='POST'&&path.endsWith('/import-folder-source');fixture.editor()`);
      await until(()=>client.eval("!!document.querySelector('[data-ed-retry]')&&document.querySelectorAll('.gcp-ed-pt').length===5"));
      const lines=()=>client.eval("[...document.querySelectorAll('.gcp-ed-problem')].map(p=>p.textContent)");
      assert.ok((await lines()).some(text=>text.includes('bad-row.csv')&&text.includes('header row')),'bad-row is shown before Retry');
      // Retry is refused definitely; the folder read after it fails before bad-row is read again.
      await client.eval("fixture.gcp.refuseFolder='site/b/unsure.csv';fixture.gcp.fail=(path,method)=>method==='GET'&&path.endsWith('/gcp-folder-sources')&&fixture.gcp.calls.filter(call=>call.method==='POST').length>=2;document.querySelector('[data-ed-retry]').click()");
      await until(async()=>(await lines()).some(text=>text.includes('Connection lost')));
      const shown=await lines();
      assert.ok(shown.some(text=>text.includes('bad-row.csv')&&text.includes('header row')),'the row problem already shown stays');
      assert.ok(shown.some(text=>text.includes('unsure.csv')&&text.includes('invalid or ambiguous')),'the refused file and its reason stay');
      assert.equal(await client.eval("document.querySelectorAll('.gcp-ed-pt').length"),5,'the points read stay');
      assert.deepEqual((await gcpCalls('POST','/import-folder-source')).map(call=>call.body.path),['site/b/unsure.csv','site/b/unsure.csv'],'the refused file is not sent again');
      await client.eval("fixture.gcp.refuseFolder=null;fixture.gcp.fail=null;document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: a refusal the current scan finds answered (the same stored file imported since) is not shown again when a later read fails; other row problems and the read error stay, and nothing is resent',async()=>{
      const lines=()=>client.eval("[...document.querySelectorAll('.gcp-ed-problem')].map(p=>p.textContent)");
      // No points yet. A's first request never reaches the server; bad-row is an unrelated row problem.
      await client.eval("fixture.gcpReset();fixture.gcp.sources=[{fileId:'a',name:'flight/A.csv',importable:true,format:'emlid-all-columns-v1'},{fileId:'bad',name:'flight/bad-row.csv',importable:false,format:'emlid-all-columns-v1',errorCode:'invalid_gcp_input',error:'The header row could not be read.'}];fixture.gcp.dropBefore=(path,method)=>method==='POST'&&path.endsWith('/import-source');fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-retry]')"));
      // A's bytes changed: its exact-key Retry is refused, and the read after it fails at the folder, leaving Try again.
      await client.eval("fixture.gcp.refuseSource='a';fixture.gcp.fail=(path,method)=>method==='GET'&&path.endsWith('/gcp-folder-sources');document.querySelector('[data-ed-retry]').click()");
      await until(async()=>!!await client.eval("document.querySelector('[data-ed-reload]')")&&(await lines()).some(text=>text.includes('A.csv')));
      let shown=await lines();
      assert.ok(shown.some(text=>text.includes('A.csv')&&text.includes('changed after upload')),"A's refusal is shown");
      assert.ok(shown.some(text=>text.includes('bad-row.csv')),'bad-row is shown');
      // A's original bytes are back and another authorized request imported exact A; this Try again sees that, then the folder read fails.
      await client.eval("fixture.gcp.refuseSource=null;{const a=fixture.gcp.sources[0];a.importedSetId='set-a';fixture.gcp.sets.push({id:'set-a',displayName:'A.csv',sourceFilename:'A.csv',pointCount:1});fixture.gcp.points.push({id:'pa1',setId:'set-a',label:'A1',externalId:'A1',latitude:10,longitude:20,elevationM:250,role:'control',included:true});}"+
        "fixture.gcp.fail=(path,method)=>method==='GET'&&path.endsWith('/gcp-folder-sources');document.querySelector('[data-ed-reload]').click()");
      await until(()=>client.eval("document.querySelectorAll('.gcp-ed-pt').length===1&&[...document.querySelectorAll('.gcp-ed-problem')].some(p=>p.textContent.includes('Connection lost'))"));
      shown=await lines();
      assert.ok(!shown.some(text=>text.includes('A.csv')),"A's old refusal is not shown again");
      assert.ok(shown.some(text=>text.includes('bad-row.csv')&&text.includes('header row')),'the unrelated row problem stays');
      assert.ok(shown.some(text=>text.includes('Connection lost')),'the read error stays');
      assert.deepEqual((await gcpCalls('POST','/import-source')).map(call=>call.body.fileId),['a','a'],'A is not sent again');
      await client.eval("fixture.gcp.fail=null;document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: an acknowledged import whose points were not read is settled by the next read and never sent again; a later file B is sent once',async()=>{
      const status=()=>client.eval("document.querySelector('[data-ed-status]').textContent");
      // A is accepted; reading its points fails.
      await client.eval("fixture.gcpReset();fixture.gcp.sources=[];fixture.gcp.folderSources=[{path:'site/a/A.csv',name:'site/a/A.csv',importable:true,format:'emlid-all-columns-v1'}];fixture.gcp.fail=(path,method)=>method==='GET'&&path.endsWith('/gcp-sets')&&fixture.gcp.calls.some(call=>call.method==='POST');fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-reload]')"));
      assert.equal((await gcpCalls('POST','/import-folder-source')).length,1);
      // A's bytes changed (still a valid survey file, no association for them) and B arrived; Try again reads the points.
      await client.eval("{const a=fixture.gcp.folderSources[0];delete a.importedSetId;fixture.gcp.folderSources.push({path:'site/b/B.csv',name:'site/b/B.csv',importable:true,format:'emlid-all-columns-v1'});}document.querySelector('[data-ed-reload]').click()");
      await until(async()=>(await gcpCalls('POST','/import-folder-source')).length===2&&!(await status()).startsWith('Loading')&&await client.eval("document.querySelectorAll('.gcp-ed-pt').length===5"));
      assert.deepEqual((await gcpCalls('POST','/import-folder-source')).map(call=>call.body.path),['site/a/A.csv','site/b/B.csv'],'B is sent once; A is not resent');
      assert.ok(!(await status()).includes('not saved'),'the read that adopted the points settled A');
      // Another read finds A changed and unassociated: still not sent again.
      await client.eval("delete fixture.gcp.folderSources[0].importedSetId;document.querySelector('[data-ed-reload]')?.click()");
      await delay(300);assert.equal((await gcpCalls('POST','/import-folder-source')).length,2,'A is never sent again while the editor is open');
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.equal(await client.eval('fixture.closed.saved'),true);
    });
    await t.test('GCP editor: one Retry of an acknowledged A (points not read) and a B whose reply was lost: a stale read never settles A, A is not sent again, B is replayed with its own key, and Save waits for the read',async()=>{
      const status=()=>client.eval("document.querySelector('[data-ed-status]').textContent"),posts=()=>gcpCalls('POST','/import-folder-source');
      // A and B each bring their own point. A is accepted; B commits but its reply is lost; then reading the points fails.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.sources=[];fixture.gcp.folderSources=[{path:'site/a/A.csv',name:'site/a/A.csv',importable:true,format:'emlid-all-columns-v1',newSet:'set-a'},{path:'site/b/B.csv',name:'site/b/B.csv',importable:true,format:'emlid-all-columns-v1',newSet:'set-b'}];"+
        "const posts=()=>fixture.gcp.calls.filter(call=>call.method==='POST').length;fixture.gcp.loseReply=(path,method)=>method==='POST'&&posts()===2;fixture.gcp.fail=(path,method)=>method==='GET'&&path.endsWith('/gcp-sets')&&posts()===2;fixture.editor()");
      await until(async()=>(await status()).includes('2 changes not saved'));
      assert.deepEqual((await posts()).map(call=>call.body.path),['site/a/A.csv','site/b/B.csv']);
      // A's bytes change (no association for them). Hold A's read of the marks and B's read of the stored files.
      await client.eval("delete fixture.gcp.folderSources[0].importedSetId;fixture.gcp.hold=[{name:'a',match:(path,method)=>method==='GET'&&path.endsWith('/gcp-correspondences')},{name:'b',match:(path,method)=>method==='GET'&&path.endsWith('/gcp-sources')}];document.querySelector('[data-ed-retry]').click()");
      await until(()=>client.eval("fixture.gcp.hold.every(h=>h.waiting)"));
      // A's read finishes after B's newer read began: it is stale and settles nothing.
      await client.eval("fixture.gcp.hold[0].release()");await delay(300);
      assert.match(await status(),/not saved|Loading|Saving/,'A is not settled by a stale read');
      await client.eval("fixture.gcp.hold[1].release()");
      await until(async()=>{const text=await status();return !/not saved|Loading|Saving/.test(text)&&await client.eval("document.querySelectorAll('.gcp-ed-pt').length===7");});
      const sent=await posts();
      assert.deepEqual(sent.map(call=>call.body.path),['site/a/A.csv','site/b/B.csv','site/b/B.csv'],'A is never sent again; B is replayed');
      assert.equal(sent[2].headers['Idempotency-Key'],sent[1].headers['Idempotency-Key'],'B is replayed with its own key');
      assert.ok(await client.eval("['SET-A','SET-B'].every(name=>[...document.querySelectorAll('.gcp-ed-pt')].some(row=>row.textContent.includes(name)))"),'both files\u2019 points are read');
      await client.eval("document.querySelector('[data-ed-save]').click()");await until(()=>client.eval('!!fixture.closed'));
      assert.equal(await client.eval('fixture.closed.saved'),true);
    });
    // Real input (CDP mouse events at screen points) so hit-testing, Leaflet's drag/wheel handlers and stacking are exercised.
    const mapAt=async(selector,index=0)=>client.eval(`(()=>{const r=document.querySelectorAll(${JSON.stringify(selector)})[${index}].getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    const press=async(at,extra={})=>{for(const type of ['mousePressed','mouseReleased'])await client.command('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...at,...extra});};
    const scaleText=()=>client.eval("document.querySelector('[data-ed-map] .leaflet-control-scale-line')?.textContent||''");
    const camsInView=()=>client.eval("(()=>{const m=document.querySelector('[data-ed-map]').getBoundingClientRect(),cams=[...document.querySelectorAll('[data-ed-map] [data-ed-cam]')].map(c=>c.getBoundingClientRect());return cams.length>0&&cams.every(r=>r.left>=m.left&&r.right<=m.right&&r.top>=m.top&&r.bottom<=m.bottom);})()");
    // The map tests use a desktop window so the map, photo grid and markers are all on screen.
    const desktop=()=>client.command('Emulation.setDeviceMetricsOverride',{width:1400,height:900,deviceScaleFactor:1,mobile:false}),restore=()=>client.command('Emulation.clearDeviceMetricsOverride');
    const mapReadyWithPoints="!!document.querySelector('[data-ed-map] .leaflet-control-zoom-in')&&document.querySelectorAll('[data-ed-map] [data-ed-map-point]').length===5";
    await t.test('GCP editor map: satellite imagery; real +/-, wheel and drag move it and change the scale; Fit all; a click on a point selects it',async()=>{
      await desktop();
      // Without the far BASE point, so the four site points are far enough apart on screen to click one.
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.gcp.points=fixture.gcp.points.filter(p=>p.id!=='pbase');fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-map] .leaflet-control-zoom-in')&&document.querySelectorAll('[data-ed-map] [data-ed-map-point]').length===4"));
      await until(()=>client.eval("document.querySelectorAll('[data-ed-map] [data-ed-cam]').length>0"));
      assert.ok(await client.eval("!!document.querySelector('[data-ed-map] .leaflet-tile-pane')"),'imagery layer');
      assert.match(await client.eval("document.querySelector('[data-ed-map] .leaflet-tile-pane img')?.src||''"),/World_Imagery\/MapServer\/tile\/\d+\/\d+\/\d+$/,'satellite tiles requested');
      // A real click on a point marker (drawn above the photo dots) selects it.
      const target=await client.eval("[...document.querySelectorAll('[data-ed-map] [data-ed-map-point]')].find(p=>!p.classList.contains('sel')&&!p.classList.contains('off')).dataset.edMapPoint");
      await press(await mapAt(`[data-ed-map] [data-ed-map-point="${target}"] svg`));
      await until(()=>client.eval(`document.querySelector('[data-ed-map] [data-ed-map-point="${target}"]').classList.contains('sel')`));
      await until(()=>client.eval("document.querySelectorAll('[data-ed-map] [data-ed-cam]').length>0"));
      const s0=await scaleText();assert.match(s0,/ft|mi/,'scale in the editor units');
      await press(await mapAt('[data-ed-map] .leaflet-control-zoom-out'));await until(async()=>(await scaleText())!==s0);
      const s1=await scaleText();
      await press(await mapAt('[data-ed-map] .leaflet-control-zoom-in'));await until(async()=>(await scaleText())!==s1);
      const s2=await scaleText(),centre=await mapAt('[data-ed-map]');
      await client.command('Input.dispatchMouseEvent',{type:'mouseWheel',x:centre.x,y:centre.y+40,deltaX:0,deltaY:-300});
      await until(async()=>(await scaleText())!==s2);
      // Drag pans: a point marker moves by the drag distance.
      const before=await mapAt('[data-ed-map] [data-ed-map-point]'),from={x:centre.x-60,y:centre.y+60};
      await client.command('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,...from});
      for(let k=1;k<=6;k++)await client.command('Input.dispatchMouseEvent',{type:'mouseMoved',button:'left',buttons:1,x:from.x+k*10,y:from.y+k*5});
      await client.command('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:from.x+60,y:from.y+30});
      await until(async()=>{const after=await mapAt('[data-ed-map] [data-ed-map-point]');return after.x-before.x>=50&&after.y-before.y>=25;});
      await press(await mapAt('[data-ed-map] [data-ed-map-fit]'));
      await until(()=>client.eval("(()=>{const m=document.querySelector('[data-ed-map]').getBoundingClientRect();return [...document.querySelectorAll('[data-ed-map] [data-ed-map-point]')].every(p=>{const r=p.getBoundingClientRect();return r.left>=m.left&&r.right<=m.right+40&&r.top>=m.top&&r.bottom<=m.bottom;});})()"));
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");await restore();
    });
    const inMap="(sel=>{const m=document.querySelector('[data-ed-map]').getBoundingClientRect();return [...document.querySelectorAll(sel)].every(e=>{const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return x>=m.left&&x<=m.right&&y>=m.top&&y<=m.bottom;});})";
    await t.test('GCP editor map: the first view shows every imported point, a far one included, and the photos',async()=>{
      await desktop();
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval(mapReadyWithPoints+"&&document.querySelectorAll('[data-ed-map] [data-ed-cam]').length===48"));
      assert.equal(await client.eval(`${inMap}('[data-ed-map] [data-ed-map-point] svg')`),true,'all 5 points, BASE 2.5 km away included, are inside the map');
      assert.equal(await client.eval(`${inMap}('[data-ed-map] [data-ed-cam]')`),true,'all photo positions are inside the map');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");await restore();
    });
    await t.test('GCP editor map: Web Mercator keeps east-west and north-south distances equal at 43°N and matches the scale bar',async()=>{
      await desktop();
      // Three points at 43°N: B is 100 m east of A, C is 100 m north of A. Raw lon/lat would stretch A-B by 1/cos(43°) ≈ 1.37.
      await client.eval(`fixture.gcpReset();fixture.gcp.images=[];const m=1/111320,lat=43,lon=-88,c=Math.cos(lat*Math.PI/180),pt=(id,label,dx,dy)=>({id,setId:'set',label,externalId:label,latitude:lat+dy*m,longitude:lon+dx*m/c,elevationM:250,role:'control',included:true});
        fixture.gcp.sets=[{id:'set',displayName:'Scale.csv',sourceFilename:'Scale.csv',pointCount:3}];fixture.gcp.points=[pt('sa','A',0,0),pt('sb','B',100,0),pt('sc','C',0,100)];fixture.editor()`);
      await until(()=>client.eval("!!document.querySelector('[data-ed-map] .leaflet-control-scale-line')&&document.querySelectorAll('[data-ed-map] [data-ed-map-point]').length===3"));await delay(200);
      const at=id=>mapAt(`[data-ed-map] [data-ed-map-point="${id}"] svg`),a=await at('sa'),b=await at('sb'),c=await at('sc');
      const east=b.x-a.x,north=a.y-c.y,truth=await client.eval('[fixture.haversine(fixture.gcp.points[0],fixture.gcp.points[1]),fixture.haversine(fixture.gcp.points[0],fixture.gcp.points[2])]');
      assert.ok(Math.abs(b.y-a.y)<1.5&&Math.abs(c.x-a.x)<1.5,'B is due east and C due north of A on screen');
      assert.ok(Math.abs(east/north-truth[0]/truth[1])<0.03,`screen east/north ratio ${(east/north).toFixed(3)} matches the ground ratio`);
      const scale=await client.eval("(()=>{const e=document.querySelector('[data-ed-map] .leaflet-control-scale-line');return{text:e.textContent,width:e.getBoundingClientRect().width};})()");
      const [,value,unit]=scale.text.match(/([\d.]+)\s*(ft|mi|m|km)/),metres=Number(value)*{ft:0.3048,mi:1609.344,m:1,km:1000}[unit];
      const measured=east*metres/scale.width;
      assert.ok(Math.abs(measured-truth[0])/truth[0]<0.03,`A-B measured against the scale bar: ${measured.toFixed(1)} m, ground ${truth[0].toFixed(1)} m`);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");await restore();
    });
    await t.test('GCP editor map: photo positions that arrive late complete the first fit, but never undo a move the user made meanwhile',async()=>{
      await desktop();
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.holdImages=true;fixture.releaseImages=null;fixture.editor()");
      await until(async()=>await client.eval(mapReadyWithPoints)&&await client.eval('!!fixture.releaseImages'));
      await client.eval('fixture.releaseImages()');
      await until(()=>client.eval("document.querySelectorAll('[data-ed-map] [data-ed-cam]').length>0"));
      await until(camsInView);
      // Now the user zooms while the photos are still loading: their view stays.
      await client.eval("document.querySelector('[data-ed-cancel]')?.click();fixture.gcpReset();fixture.gcpSite();fixture.holdImages=true;fixture.releaseImages=null;fixture.editor()");
      await until(async()=>await client.eval(mapReadyWithPoints)&&await client.eval('!!fixture.releaseImages'));
      const s0=await scaleText(),centre=await mapAt('[data-ed-map]');
      await client.command('Input.dispatchMouseEvent',{type:'mouseWheel',x:centre.x,y:centre.y,deltaX:0,deltaY:-300});
      await until(async()=>(await scaleText())!==s0);await delay(400);
      const held=await mapAt('[data-ed-map] [data-ed-map-point]'),zoomed=await scaleText();
      await client.eval('fixture.releaseImages()');
      await until(()=>client.eval("document.querySelectorAll('[data-ed-map] [data-ed-cam]').length>0"));await delay(200);
      assert.deepEqual(await mapAt('[data-ed-map] [data-ed-map-point]'),held,'the user zoom is kept');assert.equal(await scaleText(),zoomed);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");await restore();
    });
    await t.test('GCP editor: with the full photo open, the map, its controls and legend sit underneath it',async()=>{
      await desktop();
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.editor()");
      await until(()=>client.eval(mapReadyWithPoints+"&&!!document.querySelector('[data-ed-photo]')"));
      const spots=[];for(const selector of ['.gcp-ed-legend','.gcp-ed-map-info','[data-ed-map] .leaflet-control-zoom-in','[data-ed-map] [data-ed-map-fit]','[data-ed-map] .leaflet-control-scale','[data-ed-map] [data-ed-map-point]'])spots.push([selector,await mapAt(selector)]);
      const selected=await client.eval("document.querySelector('[data-ed-map] .sel').dataset.edMapPoint");
      await press(await mapAt('[data-ed-photo]'));
      await until(()=>client.eval("!document.querySelector('[data-ed-viewer]').hidden"));
      for(const [selector,at] of spots)assert.ok(await client.eval(`!!document.elementFromPoint(${at.x},${at.y})?.closest('[data-ed-viewer]')`),`${selector} is under the photo`);
      // A real click where a map point is lands on the photo, not the map.
      const [,pointAt]=spots.at(-1);await press(pointAt);await delay(150);
      assert.equal(await client.eval("document.querySelector('[data-ed-map] .sel').dataset.edMapPoint"),selected,'the map point under the photo was not clicked');
      await client.eval("document.querySelector('[data-ed-vdone]').click()");await client.eval("document.querySelector('[data-ed-cancel]')?.click()");await restore();
    });
    await t.test('GCP editor: a thumbnail that fails to load says so and is tried again, then shows the photo',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.thumbCalls=[];fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-thumb]')"));
      const id=await client.eval("document.querySelector('[data-ed-thumb]').dataset.edThumb");
      await client.eval(`document.querySelector('[data-ed-cancel]')?.click();fixture.gcpReset();fixture.gcpSite();fixture.thumbCalls=[];fixture.failThumbOnce=new Set([${JSON.stringify(id)}]);fixture.editor()`);
      await until(()=>client.eval(`fixture.thumbCalls.filter(x=>x===${JSON.stringify(id)}).length>=1`));
      // Placeholder pixels while retrying, then the photo: the photo's centre is white, a placeholder is not.
      const centre=()=>client.eval(`(()=>{const c=document.querySelector('[data-ed-thumb="${id}"]');const d=c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data;return [d[0],d[1],d[2]];})()`);
      await until(async()=>(await client.eval(`fixture.thumbCalls.filter(x=>x===${JSON.stringify(id)}).length`))===2,8000);
      await until(async()=>(await centre())[0]>200,4000);
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: a thumbnail still not loaded after its automatic tries has a Retry that loads it',async()=>{
      await client.eval("fixture.gcpReset();fixture.gcpSite();fixture.thumbCalls=[];fixture.editor()");
      await until(()=>client.eval("!!document.querySelector('[data-ed-thumb]')"));
      const id=await client.eval("document.querySelector('[data-ed-thumb]').dataset.edThumb"),calls=()=>client.eval(`fixture.thumbCalls.filter(x=>x===${JSON.stringify(id)}).length`);
      await client.eval(`document.querySelector('[data-ed-cancel]')?.click();fixture.gcpReset();fixture.gcpSite();fixture.thumbCalls=[];fixture.failThumbs={${JSON.stringify(id)}:3};fixture.editor()`);
      // Three failures (at 0 s, 2 s and 10 s), then no more automatic tries.
      const end=Date.now()+16000;while(Date.now()<end&&(await calls())<3)await delay(100);
      assert.equal(await calls(),3);
      await until(()=>client.eval("!document.querySelector('[data-ed-thumbs-retry]').hidden"));
      await delay(1500);assert.equal(await calls(),3,'no automatic try after the third failure');
      // A short window (Chrome 156's default headless size): the map below must not cover Retry.
      await client.command('Emulation.setDeviceMetricsOverride',{width:764,height:372,deviceScaleFactor:1,mobile:false});await delay(150);
      await client.eval("document.querySelector('[data-ed-thumbs-retry]').scrollIntoView({block:'nearest'})");
      assert.equal(await client.eval("(()=>{const b=document.querySelector('[data-ed-thumbs-retry]'),r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()"),true,'Retry is not covered');
      await press(await mapAt('[data-ed-thumbs-retry]'));
      await until(async()=>(await calls())===4);await client.command('Emulation.clearDeviceMetricsOverride');
      const centre=()=>client.eval(`(()=>{const c=document.querySelector('[data-ed-thumb="${id}"]');const d=c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data;return d[0];})()`);
      await until(async()=>(await centre())>200);
      assert.equal(await client.eval("document.querySelector('[data-ed-thumbs-retry]').hidden"),true,'Retry goes away once loaded');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('GCP editor: a pending checkpoint report refreshes in place once the run finishes, one read at a time, keeping the selected point focused',async()=>{
      const checkpoints=[{id:'p8a',label:'8a',externalId:'8a',elevationM:250}];
      await client.eval(`fixture.gcpReset();fixture.gcpSite();fixture.gcp.report={attemptId:'att',checkpoints:${JSON.stringify(checkpoints)},reportStatus:'awaiting_output',report:null};fixture.editor({task:{id:'ed-task',datasetId:'ed',displayName:'Flight',latestAttempt:{id:'att'}}})`);
      await until(()=>client.eval("(document.querySelector('.gcp-checkpoint-report')?.textContent||'').includes('Waiting for this run to finish.')"));
      await client.eval("document.querySelector('[data-ed-select=p2a]').click()");
      await until(()=>client.eval("document.querySelector('[data-ed-select=p2a]').getAttribute('aria-pressed')==='true'"));
      await client.eval("window.selectedPoint=document.querySelector('[data-ed-select=p2a]');selectedPoint.focus();fixture.gcp.hold=[{match:path=>path.endsWith('/gcp-checkpoints')}]");
      const reads=()=>client.eval('fixture.gcp.reportReads');
      // The follow-up read is held; while it is in flight no other read starts.
      let end=Date.now()+8000;while(Date.now()<end&&(await reads())<2)await delay(100);
      assert.equal(await reads(),2,'a pending report is read again without reopening');
      await delay(6500);assert.equal(await reads(),2,'never a second read while one is in flight');
      await client.eval(`fixture.gcp.report={attemptId:'att',checkpoints:${JSON.stringify(checkpoints)},reportStatus:'ready',report:{summary:{rmseZM:0.1,meanZM:0.1,measuredCount:1,checkpointCount:1},points:[{label:'8a',externalId:'8a',elevationM:250,dsmZM:250.1,dzM:0.1,status:'measured'}]}};fixture.gcp.hold[0].release()`);
      await until(()=>client.eval("document.querySelector('.gcp-checkpoint-table tbody').textContent.includes('+0.33 ft')"));
      assert.match(await client.eval("document.querySelector('.gcp-checkpoint-report').textContent"),/RMSE 0.33 ft/);
      assert.equal(await client.eval("document.activeElement===selectedPoint&&selectedPoint.isConnected"),true,'the selected point keeps its element and focus');
      assert.equal(await client.eval('fixture.gcp.reportMaxInFlight'),1);
      await delay(6500);assert.equal(await reads(),2,'no reads after a terminal report');
      await client.eval("document.querySelector('[data-ed-cancel]')?.click()");
    });
    await t.test('New task: a survey CSV shows Ground control points found; Edit GCPs and Skip GCPs decide before Start, with no draft wording',async()=>{
      const ready="document.querySelector('[name=providerId]').value==='node'",card=()=>client.eval("document.querySelector('[data-gcp-card]').innerText"),startDisabled=()=>client.eval("document.querySelector('[type=submit]').disabled");
      const chooseFolder=async(files)=>client.eval(`{const dt=new DataTransfer();for(const [name,body] of ${JSON.stringify(files)})dt.items.add(new File([body],name,{type:name.endsWith('.csv')?'text/csv':'image/jpeg'}));const input=document.querySelector('[data-folder]');input.files=dt.files;input.dispatchEvent(new Event('change'));}`);
      const noDraft=async()=>assert.doesNotMatch(await client.eval('document.body.innerText'),/draft/i);
      // Local folder with a nested CSV: found at once; Start waits for a decision.
      await delay(80);await client.eval("fixture.mount('pc',{canGcp:true});fixture.datasetMetadata={};fixture.gcpSets=[];fixture.gcpSources=[];fixture.gcpReset()");await until(()=>client.eval(ready));
      await chooseFolder([['photo.jpg','abcdef'],['points.csv','Name\n']]);
      assert.match(await card(),/Ground control points found[\s\S]*points\.csv[\s\S]*Edit GCPs[\s\S]*Skip GCPs/);
      assert.equal(await startDisabled(),true);assert.equal(await client.eval("document.querySelector('[data-gcp-start-note]').textContent"),'Ground control points found. Edit them or skip them to start.');await noDraft();
      // Skip is a true skip: the run carries gcpStep skip and no processing submission is made.
      await client.eval("document.querySelector('[data-gcp-skip]').click()");
      assert.match(await card(),/Ground control points skipped[\s\S]*Use GCPs/);assert.equal(await startDisabled(),false);
      // Photos still being checked: Start says how far, then runs once they are checked.
      await client.eval("fixture.hashStates=['pending','pending','pending','verified'];fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='Checking photos: 3 of 6'"));
      assert.equal((await gcpCalls('POST','/tasks/draft-task/attempts')).length,0,'no run while photos are checked');
      await until(()=>client.eval('!!fixture.done()'));
      let calls=await client.eval('fixture.calls');const created=calls.find(x=>x.url==='/api/v1/tasks');
      assert.deepEqual(Object.keys(created.body).sort(),['datasetId','displayName','gcpDecision','projectId','submissionId']);assert.equal(created.body.gcpDecision,true);assert.equal(created.headers['Idempotency-Key'],created.body.submissionId);
      let run=(await gcpCalls('POST','/tasks/draft-task/attempts'))[0];assert.equal(run.body.gcpStep,'skip');assert.equal(run.body.providerId,'node');assert.ok(run.headers['Idempotency-Key']);
      assert.equal(calls.some(x=>x.url==='/api/v1/task-submissions'),false);assert.equal((await client.eval('fixture.done()')).task.id,'draft-task');
      // Edit GCPs opens the editor over New task; Save returns a summary that blocks Start until every included point has a mark.
      await delay(80);await client.eval("fixture.mount('pc',{canGcp:true});fixture.gcpReset();fixture.gcpSite();fixture.gcpSets=fixture.gcp.sets");await until(()=>client.eval(ready));
      await chooseFolder([['photo.jpg','abcdef'],['points.csv','Name\n']]);
      await client.eval("document.querySelector('[data-gcp-edit]').click()");
      await until(()=>client.eval("document.querySelector('dialog.gcp-editor')?.open===true&&!!document.querySelector('.gcp-ed-ptlist')"));
      await client.eval("document.querySelector('[data-ed-save]').click()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes(\"Can't start\")"));
      assert.match(await card(),/Ground control points[\s\S]*points\.csv[\s\S]*3 controls?, 1 checkpoint, 0 marks|Ground control points[\s\S]*2 controls, 1 checkpoint, 0 marks/);
      assert.match(await card(),/Can't start: 1a, 2a and 8a are included but have no marks\. Mark them, exclude them, or skip GCPs\./);
      assert.equal(await startDisabled(),true);await noDraft();
      await client.eval("fixture.gcp.marks=[{id:'a',pointId:'p1a',imageFileId:'img-2-3',pixelX:200,pixelY:150},{id:'b',pointId:'p2a',imageFileId:'img-0-0',pixelX:200,pixelY:150},{id:'c',pointId:'p8a',imageFileId:'img-4-6',pixelX:200,pixelY:150}];document.querySelector('[data-gcp-edit]').click()");
      await until(()=>client.eval("document.querySelector('dialog.gcp-editor')?.open===true&&!!document.querySelector('.gcp-ed-ptlist')"));
      await client.eval("document.querySelector('[data-ed-save]').click()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('2 controls, 1 checkpoint, 3 marks')"));
      assert.match(await card(),/1a, 2a and 8a have fewer than 3 marks\. Processing can run, but accuracy may suffer\./);assert.equal(await startDisabled(),false);
      assert.equal((await client.eval('fixture.calls')).filter(x=>x.url==='/api/v1/tasks').length,1,'the task made for the GCP step is reused');
      await client.eval("document.querySelector('[data-gcp-skip]').click()");assert.match(await client.eval("document.querySelector('[data-status]').textContent"),/saved marks/);
      // A Start that never reached the server, then someone else starts the task: the replay is refused; their run is never taken as ours.
      await client.eval("fixture.gcp.fail=(path,method)=>path.endsWith('/attempts')&&method==='POST';fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('reply could not be read')"));
      await client.eval("fixture.gcp.attempt={id:'someone-else',status:'running',active:true};document.querySelector('[name=providerId]').dispatchEvent(new Event('change'));fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('The earlier Start was refused')"));
      assert.equal(await client.eval('fixture.done()'),null,'another operator\'s run is not reported as ours');
      let starts=await gcpCalls('POST','/tasks/draft-task/attempts');assert.equal(starts.length,2);assert.equal(starts[1].headers['Idempotency-Key'],starts[0].headers['Idempotency-Key']);assert.deepEqual(starts[1].body,starts[0].body,'the frozen request is replayed exactly');
      assert.equal((await client.eval('fixture.gcp.calls')).filter(call=>call.method==='GET'&&call.url==='/api/v1/tasks/draft-task').length,0,'no task read stands in for a receipt');
      await client.eval('fixture.gcp.attempt=null');
      // A Start that committed but lost its reply: the next Start replays it and gets that run, before any new form input.
      await client.eval("document.querySelector('[name=taskDisplayName]').value='Renamed flight';fixture.gcp.loseReply=(path,method)=>path.endsWith('/attempts')&&method==='POST';fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('reply could not be read')"));
      assert.equal(await client.eval('fixture.done()'),null,'no close without a confirmed run');
      assert.equal(await client.eval("document.querySelector('[data-start-check]').hidden"),false);
      await client.eval("fixture.gcp.preReceipt=(path,method)=>path.endsWith('/attempts')&&method==='POST'&&fixture.refuse('The processing worker is not running.',503,'processing_worker_unavailable');document.querySelector('[data-start-check]').click()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('reply could not be read')&&!document.querySelector('[data-start-check]').hidden&&!document.querySelector('[data-start-check]').disabled"));
      assert.equal(await client.eval('fixture.done()'),null,'a worker check before the receipt is not a refusal of the earlier Start');
      await client.eval('fixture.gcp.preReceipt=null');
      await client.eval("document.querySelector('[name=taskDisplayName]').value='';document.querySelector('[data-start-check]').click()");await until(()=>client.eval('!!fixture.done()'));
      starts=await gcpCalls('POST','/tasks/draft-task/attempts');assert.equal(starts.length,5,'the 503 check and one replay, not a new Start');assert.deepEqual(starts.slice(3).map(call=>call.headers['Idempotency-Key']),[starts[2].headers['Idempotency-Key'],starts[2].headers['Idempotency-Key']]);
      assert.equal((await client.eval('fixture.done()')).attempt.id,await client.eval('fixture.gcp.attempt.id'));
      assert.deepEqual((await gcpCalls('PATCH','/tasks/draft-task'))[0].body,{displayName:'Renamed flight'});
      run=(await gcpCalls('POST','/tasks/draft-task/attempts'))[2];assert.equal(run.body.gcpStep,'start');assert.equal(run.body.providerId,'node');
      assert.equal((await client.eval('fixture.calls')).some(x=>x.url==='/api/v1/task-submissions'),false);
      // A server folder: its CSV is known after the copy, and Start stops at the same decision.
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={gcpSourceCount:1};document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('Ground control points found')"));
      assert.match(await card(),/1 survey file/);assert.equal(await startDisabled(),true);
      calls=await client.eval('fixture.calls');assert.ok(calls.some(x=>x.url.startsWith('/api/v1/operations/')),'waits on the copy operation');
      assert.equal(calls.some(x=>x.url==='/api/v1/tasks'||x.url==='/api/v1/task-submissions'),false);
      // A copy whose dataset records no count yet is read exactly once it finishes, never taken as 'no CSV'.
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.gcpSources=[{fileId:'csv',name:'deep/nested/points.csv',format:'emlid-all-columns-v1',importable:true}];document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('points.csv')"));
      calls=await client.eval('fixture.calls');assert.equal(calls.some(x=>x.url==='/api/v1/task-submissions'||x.url==='/api/v1/tasks'),false);assert.ok(calls.some(x=>x.url.includes('/gcp-sources')));
      await client.eval('fixture.gcpSources=[]');
      // A copy saved before CSVs travelled with photos: the survey CSV beside the photos on the import mount is found too.
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.folderSources=[{path:'site/flight.csv',name:'site/flight.csv',importable:false,format:null},{path:'site/survey/points.csv',name:'site/survey/points.csv',importable:true,format:'emlid-all-columns-v1'}];document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('points.csv')"));
      calls=await client.eval('fixture.calls');assert.equal(calls.some(x=>x.url==='/api/v1/task-submissions'||x.url==='/api/v1/tasks'),false);assert.ok(calls.some(x=>x.url.endsWith('/gcp-folder-sources')));
      await client.eval('fixture.folderSources=[]');
      // A survey-format CSV beside the photos that did not parse goes to Edit or Skip, never ordinary submission.
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.folderSources=[{path:'site/points.csv',name:'site/points.csv',importable:false,format:'emlid-all-columns-v1',error:'Choose the units',errorCode:'gcp_units_required'}];document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('points.csv')&&document.querySelector('[data-gcp-card]').textContent.includes('Edit GCPs')"));
      calls=await client.eval('fixture.calls');assert.equal(calls.some(x=>x.url==='/api/v1/task-submissions'||x.url==='/api/v1/tasks'),false,'no ordinary submit past an unparsed survey file');
      // One that could not be read at all (no recognized format, no known negative) is uncertain: Start stays blocked.
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.folderSources=[{path:'site/points.csv',name:'site/points.csv',importable:false,format:null,error:'The CSV header could not be read.',errorCode:'gcp_header_unreadable'}];document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('could not be checked')"));
      assert.equal(await startDisabled(),true);
      calls=await client.eval('fixture.calls');assert.equal(calls.some(x=>x.url==='/api/v1/task-submissions'||x.url==='/api/v1/tasks'),false,'no ordinary submit past an unreadable survey file');
      await client.eval('fixture.folderSources=[]');
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.failDiscovery=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('Discovery failed')"));
      assert.match(await card(),/Try again[\s\S]*Skip GCPs/);assert.equal(await startDisabled(),true);
      await client.eval("fixture.failDiscovery=false;fixture.gcpSources=[{fileId:'csv',name:'deep/points.csv',format:'emlid-all-columns-v1',importable:true}];document.querySelector('[data-gcp-recheck]').click()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('Ground control points found')"));
      calls=await client.eval('fixture.calls');assert.equal(calls.some(x=>x.url==='/api/v1/task-submissions'||x.url==='/api/v1/tasks'),false);
      await client.eval('fixture.gcpSources=[]');
      // A session without GCP access never opens an editor.
      await delay(80);await client.eval("fixture.mount('pc',{canGcp:true,gcpSession:()=>''});fixture.gcpReset();fixture.gcpSite();fixture.gcpSets=fixture.gcp.sets");await until(()=>client.eval(ready));
      await chooseFolder([['photo.jpg','abcdef'],['points.csv','Name\n']]);await client.eval("document.querySelector('[data-gcp-edit]').click()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('not available for this session')"));
      assert.equal(await client.eval("document.querySelector('dialog.gcp-editor')"),null);
      // A saved source names the survey file it found; a failed or uncertain check offers Try again or Skip and blocks Start.
      const mountSaved="fixture.mount('existing',{canGcp:true,datasets:[{id:'dataset',projectId:'project',status:'finalized',displayName:'Saved'}]});fixture.datasetMetadata={};";
      const pickSaved=async()=>{await until(()=>client.eval("!!document.querySelector('[data-source=existing]')&&"+ready));await client.eval("document.querySelector('[data-source=existing]').click();{const s=document.querySelector('[name=existingDataset]');s.value='dataset';s.dispatchEvent(new Event('change'));}");};
      await delay(80);await client.eval(mountSaved+"fixture.gcpSets=[];fixture.gcpSources=[{fileId:'csv',name:'flight/survey/nested/points.csv',format:'emlid-all-columns-v1',importable:true}]");await pickSaved();
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('points.csv')"));assert.match(await card(),/Ground control points found/);assert.equal(await startDisabled(),true);
      await delay(80);await client.eval(mountSaved+"fixture.gcpSets=[];fixture.gcpSources=[];fixture.gcpSourcesNext=[{fileId:'csv',name:'deep/points.csv',format:'emlid-all-columns-v1',importable:true}]");await pickSaved();
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('Ground control points found')"));await client.eval('fixture.gcpSourcesNext=null');
      for(const setup of ["fixture.gcpSets=[];fixture.gcpSources=[{fileId:'csv',name:'points.csv',format:null,importable:false,errorCode:'gcp_source_unavailable'}]","fixture.gcpSetsMissing=true","fixture.gcpSetsMissing=false;fixture.gcpSources=[];fixture.gcpCursorMissing=true","fixture.gcpCursorMissing=false;fixture.gcpSources=[{}]","fixture.gcpSources=[{fileId:'csv'}]","fixture.gcpSources=[{fileId:'csv',name:'survey.csv',format:null,importable:false,error:'The CSV header could not be read.',errorCode:'gcp_header_unreadable'}]","fixture.gcpSources=[{fileId:'csv',name:'survey.csv',format:null,importable:false,error:'x',errorCode:'something_new'}]","fixture.gcpSources=[];fixture.gcpSourcesNext=[{fileId:'x',name:'log.csv',format:null,importable:false,error:null}];fixture.gcpRepeatCursor=true"]){
        await delay(80);await client.eval(mountSaved+setup);await pickSaved();
        await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('could not be checked')"));
        assert.match(await card(),/Try again[\s\S]*Skip GCPs/);assert.equal(await startDisabled(),true);
        assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/task-submissions'||x.url==='/api/v1/tasks')"),false);}
      await client.eval("fixture.gcpSets=[];fixture.gcpSetsMissing=false;fixture.gcpCursorMissing=false;fixture.gcpRepeatCursor=false;fixture.gcpSourcesNext=null;fixture.gcpSources=[]");
      await delay(80);await client.eval(mountSaved+"fixture.gcpSets=[];fixture.failDiscovery=true");await pickSaved();
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('Discovery failed')"));assert.equal(await startDisabled(),true);
      await client.eval("fixture.failDiscovery=false;document.querySelector('[data-gcp-recheck]').click()");
      await until(()=>client.eval("document.querySelector('[data-gcp-card]').textContent.includes('Add GCPs')"));assert.equal(await startDisabled(),false,'a retried check that finds nothing clears the block');
      // No CSV: a quiet Add GCPs, and processing starts as before.
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.datasetMetadata={};document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')&&"+ready));
      await client.eval("document.querySelector('[data-pick]').click()");assert.match(await card(),/Ground control points[\s\S]*Add GCPs/);
      await client.eval('fixture.submit()');await until(()=>client.eval('!!fixture.done()'));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/task-submissions').length"),1);assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/tasks')"),false);
      await client.eval('fixture.datasetMetadata={};fixture.gcpSources=[];fixture.gcpSets=[]');
    });
    await t.test('node option changes found at submit require review instead of silent submission',async()=>{
      await delay(80);await client.eval("fixture.mount('server');fixture.changeCapabilities=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]') && !!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval(`{const preset=document.querySelector('[name=presetId]');preset.value='preset';preset.dispatchEvent(new Event('change'));const crop=document.querySelector('[aria-label="crop"]');crop.value='0';crop.dispatchEvent(new Event('input'));document.querySelector('[data-pick]').click();fixture.changeNow=true;fixture.submit();}`);
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('The node options changed')"));
      assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/task-submissions')"),false);
      assert.equal(await client.eval("document.querySelector('[aria-label=\"pc-ept\"]').disabled"),true);
      assert.equal(await client.eval("document.querySelector('[aria-label=\"crop\"]').value"),'0','Refreshed capabilities must not silently discard task edits');
      assert.equal(await client.eval("document.querySelector('[name=presetId]').value"),'preset','Incompatible selected preset must not become node defaults');
      assert.match(await client.eval("document.querySelector('[data-provider-note]').textContent"),/incompatible/);
      await client.eval('fixture.changeCapabilities=false;fixture.changeNow=false');
    });
    await t.test('late browse response cannot change a source while submission is preparing it',async()=>{
      await delay(80);await client.eval("fixture.mount('server');document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));
      await client.eval("document.querySelector('[data-pick]').click();fixture.holdBrowse=true;fixture.holdOperation=true;document.querySelector('[data-open]').click();fixture.submit()");await until(()=>client.eval("fixture.calls.some(x=>x.url.endsWith('/copy'))&&!!fixture.releaseBrowse&&!!fixture.releaseOperation"));
      await client.eval('fixture.releaseBrowse();fixture.holdBrowse=false');await until(()=>client.eval("!!document.querySelector('[data-pick]')"));
      assert.equal(await client.eval("document.querySelector('[data-pick]').disabled"),true);
      await client.eval("const latePick=document.querySelector('[data-pick]');latePick.checked=false;latePick.dispatchEvent(new Event('change'));document.querySelector('[data-open]').click();fixture.holdOperation=false;fixture.releaseOperation();fixture.releaseOperation=null");
      await until(()=>client.eval('!!fixture.done()'));const calls=await client.eval('fixture.calls');assert.equal(calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length,1);assert.deepEqual(calls.find(x=>x.url==='/api/v1/dataset-imports/copy').body.paths,['raw/flight']);assert.equal(calls.filter(x=>x.url.startsWith('/api/v1/dataset-imports/browse')).length,2);assert.equal(calls.filter(x=>x.url==='/api/v1/task-submissions').length,1);
    });
    await t.test('a server copy submits the task without waiting for the copy; leaving warns only until it is submitted',async()=>{
      await delay(80);
      await client.eval("fixture.mount('server');document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.holdOperation=true;fixture.submit()");await until(()=>client.eval('!!fixture.releaseOperation'));
      assert.equal(await client.eval('fixture.leaveBlocked()'),true);
      await client.eval('fixture.holdOperation=false;fixture.releaseOperation();fixture.releaseOperation=null');await until(()=>client.eval('!!fixture.done()'));
      assert.equal(await client.eval('fixture.leaveBlocked()'),false);
      const calls=await client.eval('fixture.calls');assert.equal(calls.filter(x=>x.url.startsWith('/api/v1/operations/')).length,1);assert.equal(calls.filter(x=>x.url==='/api/v1/task-submissions').length,1);
    });
    await t.test('reselecting identical photos after a chunk failure resumes the same dataset',async()=>{
      await delay(80);await client.eval("fixture.mount('resume');fixture.failChunk=true");
      await until(()=>client.eval("!!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval("fixture.select();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('413')"));
      await client.eval('fixture.select();fixture.submit()');
      await until(()=>client.eval('!!fixture.done()'));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/datasets'&&x.method==='POST').length"),1);
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url.endsWith('/uploads')).length"),2);
    });
    await t.test('same-name same-size photos with changed bytes cannot resume the old dataset',async()=>{
      await delay(80);await client.eval("fixture.mount('changed-bytes');fixture.failChunk=true");
      await until(()=>client.eval("!!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval('fixture.select();fixture.submit()');
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('413')"));
      await client.eval("fixture.select(false,false,'ghijkl');fixture.submit()");
      await until(()=>client.eval('!!fixture.done()'));
      const creates=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/datasets'&&x.method==='POST')");
      const uploads=await client.eval("fixture.calls.filter(x=>x.url.endsWith('/uploads'))");
      assert.equal(creates.length,2,'changed content must create a distinct dataset request');
      assert.notEqual(creates[0].headers['Idempotency-Key'],creates[1].headers['Idempotency-Key']);
      assert.equal(uploads.length,2);
      assert.equal(uploads[0].body.files[0].relativePath,uploads[1].body.files[0].relativePath);
      assert.equal(uploads[0].body.files[0].byteSize,uploads[1].body.files[0].byteSize);
      assert.notEqual(uploads[0].body.files[0].sha256,uploads[1].body.files[0].sha256);
    });
    await t.test('an unanswered dataset create is resent exactly after a rename; a refused one is a new request',async()=>{
      await delay(80);await client.eval("fixture.mount('rename');fixture.failDatasetCreate=true");
      await until(()=>client.eval("!!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval("fixture.select();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('Dataset request interrupted')"));
      await client.eval("document.querySelector('[name=taskDisplayName]').value='Different request';fixture.submit()");
      await until(()=>client.eval('!!fixture.done()'));
      let creates=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/datasets'&&x.method==='POST')");
      assert.equal(creates.length,2);assert.equal(creates[1].headers['Idempotency-Key'],creates[0].headers['Idempotency-Key']);assert.deepEqual(creates[1].body,creates[0].body,'the rename waits for the unanswered create');
      // A refusal the server recorded settles the create: the renamed retry is a new request.
      await delay(80);await client.eval("fixture.mount('rename');fixture.refuseDatasetCreate=true");
      await until(()=>client.eval("!!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval("fixture.select();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('already has a dataset')"));
      await client.eval("document.querySelector('[name=taskDisplayName]').value='Different request';fixture.submit()");
      await until(()=>client.eval('!!fixture.done()'));
      creates=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/datasets'&&x.method==='POST')");
      assert.equal(creates.length,2);assert.notEqual(creates[1].headers['Idempotency-Key'],creates[0].headers['Idempotency-Key']);assert.equal(creates[1].body.displayName,'Different request');
    });
    await t.test('a copy the server refused is a new request next time: changing the name sends a new key, never idempotency_conflict',async()=>{
      await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.copyNameTaken=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('already has a dataset')"));
      // The same Start again after the refusal is a fresh request too.
      await client.eval('fixture.copyNameTaken=true;fixture.submit()');
      await until(async()=>(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length"))===2);
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('already has a dataset')"));
      await client.eval("document.querySelector('[name=taskDisplayName]').value='Renamed flight';fixture.submit()");
      await until(()=>client.eval('!!fixture.done()'));
      const copies=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy')");
      assert.equal(copies.length,3);assert.equal(new Set(copies.map(x=>x.headers['Idempotency-Key'])).size,3,'each refused copy leaves a spent key');
      assert.equal(copies[2].body.displayName,'Renamed flight');
      assert.equal(await client.eval("document.querySelector('[data-status]')?.textContent.includes('idempotency')||false"),false);
    });
    await t.test('a copy whose reply was lost is resent exactly, even after a rename, and commits once',async()=>{
      await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.copyCommits=0;fixture.copyLoseReply=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('connection closed')"));
      await client.eval("document.querySelector('[name=taskDisplayName]').value='Renamed after a lost reply';fixture.submit()");
      await until(()=>client.eval('!!fixture.done()'));
      const copies=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy')");
      assert.equal(copies.length,2);assert.equal(copies[1].headers['Idempotency-Key'],copies[0].headers['Idempotency-Key'],'same key');
      assert.deepEqual(copies[1].body,copies[0].body,'same body: the rename waits for the unanswered copy');
      assert.equal(await client.eval('fixture.copyCommits'),1,'one copy committed');
    });
    await t.test('an unanswered copy is settled before anything new, even with the form emptied; a reselection is a new copy only when the request differs',async()=>{
      const pick=async()=>{await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click()");};
      await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.copyCommits=0;fixture.copyLoseReply=true;document.querySelector('[data-source=server]').click()");await pick();
      await client.eval('fixture.submit()');await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('connection closed')"));
      // Unselect (a source reset) and clear the name: the earlier copy can still be settled, resent exactly.
      await client.eval("document.querySelector('[data-pick]').click();document.querySelector('[name=taskDisplayName]').value=''");
      assert.equal(await client.eval("document.querySelector('[data-source-check]').hidden"),false);
      await client.eval("document.querySelector('[data-source-check]').click()");
      await until(async()=>(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length"))===2);
      await until(()=>client.eval("document.querySelector('[data-source-check]').hidden"));
      let copies=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy')");
      assert.equal(copies[1].headers['Idempotency-Key'],copies[0].headers['Idempotency-Key']);assert.deepEqual(copies[1].body,copies[0].body);
      // The same folder and name again: the committed copy is that request, so it is used; nothing is copied twice.
      await client.eval(`document.querySelector('[name=taskDisplayName]').value=${JSON.stringify(copies[0].body.displayName)}`);await pick();await client.eval('fixture.submit()');
      await until(()=>client.eval('!!fixture.done()'));
      copies=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy')");
      assert.equal(copies.length,2,'no new copy for the same request');assert.equal(await client.eval('fixture.copyCommits'),1);
      assert.ok((await client.eval('fixture.calls')).some(x=>x.url==='/api/v1/task-submissions'&&x.body.datasetId==='dataset'),'the recovered operation named the dataset');
    });
    await t.test('while a server import runs, New task shows how many photos are in',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.nextOperation={id:'copy',status:'leased',progress:0.5,source:{kind:'server_photos',fileCount:100}};document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='Importing photos: 50 of 100 (50%)'"));
    });
    await t.test('a selection that holds the same photos twice stops before any copy and offers one side or the other',async()=>{
      await delay(80);await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.duplicates={count:3,repeated:'Map All',choices:[{label:'Map All',paths:['raw/flight/Map All']},{label:'The other 2 folders',paths:['raw/flight/DJI_1','raw/flight/DJI_2']}]};document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='This selection has 3 duplicate photos (Map All repeats the other folders). Choose which to use.'"));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length"),0,'nothing copied');
      assert.deepEqual(await client.eval("[...document.querySelectorAll('[data-duplicate-choice]')].map(x=>x.textContent)"),['Use Map All','Use The other 2 folders']);
      await client.eval("fixture.duplicates=null;document.querySelectorAll('[data-duplicate-choice]')[1].click()");
      assert.equal(await client.eval("document.querySelector('[data-duplicates]').hidden"),true);
      await client.eval('fixture.submit()');await until(()=>client.eval('!!fixture.done()'));
      const copies=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy')");
      assert.equal(copies.length,1);assert.deepEqual(copies[0].body.paths,['raw/flight/DJI_1','raw/flight/DJI_2']);
    });
    await t.test('a Start waiting on photo checks stops with the error of the source operation when that operation fails',async()=>{
      const ready="document.querySelector('[name=providerId]').value==='node'";
      await delay(80);await client.eval("fixture.mount('pc',{canGcp:true});fixture.datasetMetadata={};fixture.gcpSets=[];fixture.gcpSources=[];fixture.gcpReset()");await until(()=>client.eval(ready));
      await client.eval(`{const dt=new DataTransfer();for(const [name,body] of [['photo.jpg','abcdef'],['points.csv','Name,Easting']])dt.items.add(new File([body],name,{type:name.endsWith('.csv')?'text/csv':'image/jpeg'}));const input=document.querySelector('[data-folder]');input.files=dt.files;input.dispatchEvent(new Event('change'));}`);
      await client.eval("document.querySelector('[data-gcp-skip]').click()");
      await client.eval("fixture.hashStates=Array(60).fill('pending');fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.startsWith('Checking photos')"));
      await client.eval("fixture.nextOperation={id:'operation',status:'failed',errorMessage:'Photo checks lost their worker lease.'}");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('Photo checks lost their worker lease.')"));
      assert.equal((await gcpCalls('POST','/tasks/draft-task/attempts')).length,0,'no run after the checks failed');
      await client.eval("fixture.hashStates=[]");
    });
    await t.test('a Start waiting on photo checks stops after its bound while the operation stays queued or leased, and a saved source follows its own failed operation',async()=>{
      const ready="document.querySelector('[name=providerId]').value==='node'";
      // Queued or leased forever: the wait is bounded (2 polls here) and then says what to do.
      for(const state of ['queued','leased']){
        await delay(80);await client.eval("fixture.mount('pc',{canGcp:true,photoCheckPolls:2});fixture.datasetMetadata={};fixture.gcpSets=[];fixture.gcpSources=[];fixture.gcpReset()");await until(()=>client.eval(ready));
        await client.eval(`{const dt=new DataTransfer();for(const [name,body] of [['photo.jpg','abcdef'],['points.csv','Name,Easting']])dt.items.add(new File([body],name,{type:name.endsWith('.csv')?'text/csv':'image/jpeg'}));const input=document.querySelector('[data-folder]');input.files=dt.files;input.dispatchEvent(new Event('change'));}`);
        await client.eval("document.querySelector('[data-gcp-skip]').click()");
        await client.eval("fixture.hashStates=Array(60).fill('pending');fixture.submit()");
        await until(()=>client.eval("document.querySelector('[data-status]').textContent.startsWith('Checking photos')"));
        await client.eval(`fixture.operationState='${state}'`);
        await until(()=>client.eval("document.querySelector('[data-status]').textContent.startsWith('Photo checks stopped before finishing')"));
        assert.equal((await gcpCalls('POST','/tasks/draft-task/attempts')).length,0,`${state}: no run`);
        await client.eval("fixture.operationState=null;fixture.hashStates=[]");
      }
      // A saved source: no operation was started here, so the wait follows this person's own operation for that dataset.
      const mountSaved="fixture.mount('existing',{canGcp:true,datasets:[{id:'dataset',projectId:'project',status:'finalized',displayName:'Saved'}]});fixture.datasetMetadata={};";
      await delay(80);await client.eval(mountSaved+"fixture.gcpSets=[];fixture.gcpSources=[{fileId:'csv',name:'flight/points.csv',format:'emlid-all-columns-v1',importable:true}]");
      await until(()=>client.eval("!!document.querySelector('[data-source=existing]')&&"+ready));await client.eval("document.querySelector('[data-source=existing]').click();{const s=document.querySelector('[name=existingDataset]');s.value='dataset';s.dispatchEvent(new Event('change'));}");
      await until(()=>client.eval("!!document.querySelector('[data-gcp-skip]')"));await client.eval("document.querySelector('[data-gcp-skip]').click()");
      await client.eval("fixture.operationsList=[{id:'op-reuse',datasetId:'dataset',type:'import_adopt',status:'succeeded',result:{datasetId:'dataset',reused:true}},{id:'op-other',datasetId:'another-dataset',status:'failed',errorMessage:'Not this one.'},{id:'op-recovery',datasetId:'dataset',type:'lod_recovery',status:'leased'},{id:'op-saved',datasetId:'dataset',type:'raw_photo_copy',status:'leased'}];fixture.nextOperation={id:'op-saved',datasetId:'dataset',status:'failed',errorMessage:'Photo checks failed for this saved source.'};fixture.hashStates=Array(60).fill('pending');fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('Photo checks failed for this saved source.')"));
      assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/operations/op-other')"),false,'the operation of another dataset is never followed');
      assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/operations/op-reuse')"),false,'a newer reuse receipt for the same dataset does not hide the operation doing the checks');
      assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/operations/op-recovery')"),false,'another kind of operation for the same dataset is not followed');
      assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/operations/op-saved')"),true,'the preparation operation is the one read');
      await client.eval("fixture.operationsList=null;fixture.hashStates=[]");
    });
    await t.test('a progress reply held across a change of source is not adopted; the new source follows its own preparation operation',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true,datasets:[{id:'dataset',projectId:'project',status:'finalized',displayName:'Saved'}]});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={gcpSourceCount:1};fixture.copyOperationSource={kind:'server_photos',fileCount:101};fixture.operationState='leased';fixture.operationProgress=0.05+0.9*40/101;document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 40 of 101 (40%)')"));
      // Source A's next progress read is held while the person switches to source B, a saved dataset.
      await client.eval("fixture.releaseProgress=null;fixture.holdProgress=true");
      await until(()=>client.eval("typeof fixture.releaseProgress==='function'"));
      await client.eval("fixture.operationState=null;fixture.copyOperationSource=null;fixture.datasetMetadata={};fixture.setDatasetStatus('finalized');fixture.gcpSources=[{fileId:'csv',name:'flight/points.csv',format:'emlid-all-columns-v1',importable:true}];document.querySelector('[data-source=existing]').click();{const s=document.querySelector('[name=existingDataset]');s.value='dataset';s.dispatchEvent(new Event('change'));}");
      await client.eval("fixture.releaseProgress()");
      await until(()=>client.eval("!!document.querySelector('[data-gcp-skip]')"));await client.eval("document.querySelector('[data-gcp-skip]').click()");
      const from=await client.eval('fixture.calls.length');
      await client.eval("fixture.operationsList=[{id:'op-saved',datasetId:'dataset',type:'raw_photo_copy',status:'leased'}];fixture.nextOperation={id:'op-saved',datasetId:'dataset',type:'raw_photo_copy',status:'failed',errorMessage:'Photo checks failed for this saved source.'};fixture.hashStates=Array(60).fill('pending');fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('Photo checks failed for this saved source.')"));
      const later=(await client.eval('fixture.calls')).slice(from).map(call=>call.url);
      assert.equal(later.includes('/api/v1/operations/copy'),false,'the operation of source A is not followed for source B');
      assert.ok(later.includes('/api/v1/operations/op-saved'),'source B follows its own preparation operation');
      await client.eval("fixture.operationsList=null;fixture.hashStates=[];fixture.nextOperation=null");
    });
    await t.test('a change of source clears the earlier source\'s progress from the form and the tray, even while the new source is still read',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true,allowBackground:true,datasets:[{id:'dataset',projectId:'project',status:'finalized',displayName:'Saved'}]});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={gcpSourceCount:1};fixture.copyOperationSource={kind:'server_photos',fileCount:101};fixture.operationState='leased';fixture.operationProgress=0.05+0.9*40/101;document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 40 of 101 (40%)')&&!!document.querySelector('.task-transfer-tray')&&document.querySelector('.task-transfer-tray p').textContent.includes('40 of 101')"));
      await client.eval("fixture.operationState=null;fixture.copyOperationSource=null;fixture.datasetMetadata={};fixture.setDatasetStatus('finalized');fixture.gcpSources=[];fixture.holdDiscovery=true;fixture.releaseDiscovery=null;document.querySelector('[data-source=existing]').click();{const s=document.querySelector('[name=existingDataset]');s.value='dataset';s.dispatchEvent(new Event('change'));}");
      await until(()=>client.eval("typeof fixture.releaseDiscovery==='function'"));
      assert.equal(await client.eval("document.querySelector('[data-status]').textContent.includes('40 of 101')"),false,'the form no longer shows the earlier source');
      assert.equal(await client.eval("document.querySelector('.task-transfer-tray p').textContent.includes('40 of 101')"),false,'nor does the tray');
      await client.eval("fixture.releaseDiscovery();document.querySelector('[data-discard-upload]')?.click()");
    });
    await t.test('Skip retires the Edit/Skip prompt: a progress reply held across Skip does not bring it back',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={gcpSourceCount:1};fixture.copyOperationSource={kind:'server_photos',fileCount:101};fixture.operationState='leased';fixture.operationProgress=0.05+0.9*40/101;document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 40 of 101 (40%)')"));
      await client.eval("fixture.releaseProgress=null;fixture.holdProgress=true");
      await until(()=>client.eval("typeof fixture.releaseProgress==='function'"));
      await client.eval("document.querySelector('[data-gcp-skip]').click()");
      await client.eval("fixture.operationProgress=0.05+0.9*60/101;fixture.releaseProgress()");
      await delay(400);
      assert.equal(await client.eval("document.querySelector('[data-status]').textContent.includes('Edit them or skip them')"),false,'the prompt stays retired');
      assert.equal(await client.eval("document.querySelector('[data-status]').textContent.includes('Importing photos')"),false,'and so does its progress line');
      await client.eval("fixture.operationState=null;fixture.operationProgress=null;fixture.copyOperationSource=null;fixture.datasetMetadata={}");
    });
    await t.test('Skip then Use GCPs does not revive the earlier watch: a progress reply held across both is not adopted or shown; a new prompt watches again',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={gcpSourceCount:1};fixture.copyOperationSource={kind:'server_photos',fileCount:101};fixture.operationState='leased';fixture.operationProgress=0.05+0.9*40/101;document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 40 of 101 (40%)')"));
      await client.eval("fixture.releaseProgress=null;fixture.holdProgress=true");
      await until(()=>client.eval("typeof fixture.releaseProgress==='function'"));
      await client.eval("document.querySelector('[data-gcp-skip]').click();document.querySelector('[data-gcp-use]').click()");
      assert.equal(await client.eval("document.querySelector('[data-gcp-edit]')?document.querySelector('[data-gcp-skip]')&&true:!document.querySelector('[data-gcp-use]')"),true,'Use GCPs reopens the choice');
      await client.eval("fixture.operationProgress=0.05+0.9*60/101;fixture.releaseProgress()");
      await delay(2600);
      assert.equal(await client.eval("document.querySelector('[data-status]').textContent.includes('Importing photos')"),false,'the old watch shows no progress');
      assert.equal(await client.eval("document.querySelector('[data-status]').textContent.includes('60 of 101')"),false,'and its held reply is not adopted');
      assert.equal(await client.eval("!!document.querySelector('.task-transfer-tray p')?.textContent.includes('Importing photos')"),false,'nor in the tray');
      // A fresh prompt (Start again with the decision open) watches the source again.
      await client.eval("fixture.holdProgress=false;fixture.releaseProgress=null;fixture.operationProgress=0.05+0.9*70/101;fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 70 of 101 (69%)')"));
      await client.eval("document.querySelector('[data-gcp-skip]')?.click();fixture.operationState=null;fixture.operationProgress=null;fixture.copyOperationSource=null;fixture.datasetMetadata={}");
    });
    await t.test('while the GCP decision waits on a server import, New task shows how many photos are in, then the photo checks, then the final count',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={gcpSourceCount:1};fixture.copyOperationSource={kind:'server_photos',fileCount:101};fixture.operationState='leased';fixture.operationProgress=0.05+0.9*40/101;document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='Ground control points found. Edit them or skip them before starting. Importing photos: 40 of 101 (40%)'"));
      await client.eval("fixture.operationProgress=0.95");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 101 of 101 (100%)')"));
      await client.eval("fixture.operationProgress=0.975;fixture.operationPhase='checking_photos'");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 101 of 101 (100%) · Checking photos: 50%')"));
      await client.eval("fixture.operationState='succeeded';fixture.operationPhase=null;fixture.operationProgress=1");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='Ground control points found. Edit them or skip them before starting. Photos imported: 101 of 101 (100%)'"));
      await client.eval("fixture.operationState=null;fixture.operationProgress=null;fixture.copyOperationSource=null;fixture.datasetMetadata={}");
    });
    await t.test('when the dataset finalizes, the count shown is the operation read after that, not the snapshot from before it',async()=>{
      await delay(80);await client.eval("fixture.mount('server',{canGcp:true});fixture.copyReceipts=new Map();fixture.gcpReset();fixture.gcpSets=[];fixture.datasetMetadata={};fixture.copyOperationSource={kind:'server_photos',fileCount:101};fixture.operationState='leased';fixture.operationProgress=0.05+0.9*40/101;document.querySelector('[data-source=server]').click()");
      await client.eval("window.statusLog=[];new MutationObserver(()=>window.statusLog.push(document.querySelector('[data-status]').textContent)).observe(document.querySelector('[data-status]'),{childList:true,characterData:true,subtree:true})");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent.endsWith('Importing photos: 40 of 101 (40%)')"));
      await client.eval("fixture.finalizeOnNextRead=true");
      await until(()=>client.eval("fixture.finalizedMark!==undefined&&window.statusLog.slice(fixture.finalizedMark).some(text=>text.includes('Photos imported: 101 of 101 (100%)'))"));
      assert.deepEqual(await client.eval("window.statusLog.slice(fixture.finalizedMark).filter(text=>text.includes('40 of 101'))"),[],'the snapshot from before the dataset finalized is not shown again');
      await client.eval("delete fixture.finalizedMark;fixture.operationState=null;fixture.operationProgress=null;fixture.copyOperationSource=null;fixture.datasetMetadata={};document.querySelector('[data-cancel]')?.click()");
    });
    await t.test('duplicate choices offered for one selection are cleared and inert once the selection changes',async()=>{
      await delay(80);await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.duplicates={count:3,repeated:'Map All',choices:[{label:'Map All',paths:['raw/flight/Map All']},{label:'The other 2 folders',paths:['raw/flight/DJI_1','raw/flight/DJI_2']}]};document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelectorAll('[data-duplicate-choice]').length===2"));
      // Keep the offered button, then change the selection (unpick the folder).
      await client.eval("window.__staleChoice=document.querySelectorAll('[data-duplicate-choice]')[1];document.querySelector('[data-pick]').click()");
      assert.equal(await client.eval("document.querySelector('[data-duplicates]').hidden&&!document.querySelector('[data-duplicate-choice]')"),true,'the old choices are gone');
      await client.eval("window.__staleChoice.click()");
      assert.equal(await client.eval("document.querySelector('[data-selection]').textContent"),'0 server selections. Folders will be scanned recursively.','a stale choice does not replace the new selection');
      await client.eval("fixture.duplicates=null");
    });
    await t.test('a duplicate answer cached for an earlier pick of the same paths is not reused after a reselection, and a chosen side keeps a CSV picked on its own',async()=>{
      // A, then nothing, then A again: the preview answer for the first A is retired; the check asks the server again.
      await delay(80);await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.previewDuplicates={count:1,repeated:'left',choices:[{label:'left',paths:['raw/flight/left']},{label:'right',paths:['raw/flight/right']}]};fixture.duplicates={count:1,choices:[]};document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click()");
      await until(()=>client.eval("fixture.calls.some(x=>x.url==='/api/v1/dataset-imports/photo-preview')"));await delay(120);
      await client.eval("fixture.holdPreview=true;document.querySelector('[data-pick]').click();document.querySelector('[data-pick]').click();fixture.submit()");
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='This selection has 1 duplicate photos. Choose which to use.'"));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/duplicates').length"),1,'the check asked again');
      assert.deepEqual(await client.eval("[...document.querySelectorAll('[data-duplicates] button')].map(x=>x.textContent)"),['Use all photos'],'the current answer, not the cached sides');
      await client.eval("fixture.holdPreview=false;fixture.releasePreview?.();fixture.previewDuplicates=null");
      // A folder and a CSV picked on its own: the side chosen keeps the CSV.
      await delay(80);await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.browseEntries=[{name:'flight',relativePath:'raw/flight',kind:'folder'},{name:'points.csv',relativePath:'raw/points.csv',kind:'file'}];fixture.duplicates={count:1,repeated:'left',choices:[{label:'left',paths:['raw/flight/left']},{label:'right',paths:['raw/flight/right']}]};document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("document.querySelectorAll('[data-pick]').length===2"));await client.eval("document.querySelectorAll('[data-pick]').forEach(x=>x.click());fixture.submit()");
      await until(()=>client.eval("document.querySelectorAll('[data-duplicate-choice]').length===2"));
      await client.eval("fixture.duplicates=null;document.querySelectorAll('[data-duplicate-choice]')[1].click();fixture.submit()");await until(()=>client.eval('!!fixture.done()'));
      const copy=(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy')")).at(-1);
      assert.deepEqual(copy.body.paths.sort(),['raw/flight/right','raw/points.csv']);
      await client.eval("fixture.browseEntries=null");
    });
    await t.test('the location preview of the same selection answers the duplicate check: no second walk of the folder',async()=>{
      await delay(80);await client.eval("fixture.mount('server');fixture.copyReceipts=new Map();fixture.duplicates=null;fixture.previewDuplicates={count:2,choices:[]};document.querySelector('[data-source=server]').click()");
      await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click()");
      await until(()=>client.eval("fixture.calls.some(x=>x.url==='/api/v1/dataset-imports/photo-preview')"));await delay(120);
      await client.eval('fixture.submit()');
      await until(()=>client.eval("document.querySelector('[data-status]').textContent==='This selection has 2 duplicate photos. Choose which to use.'"));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/duplicates').length"),0);
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length"),0);
      await client.eval("fixture.previewDuplicates=null;document.querySelector('[data-duplicate-all]').click();fixture.submit()");await until(()=>client.eval('!!fixture.done()'));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length"),1,'Use all photos keeps the selection');
    });
    await t.test('New task starts on the saved default preset; Set as default saves the chosen one on the server, and Node defaults clears it',async()=>{
      // A default the node cannot run is not selected; a runnable one is.
      await client.eval("fixture.mount('pc',{presets:[{id:'preset',displayName:'Good preset',enabled:true,providerType:'nodeodm',capabilityFingerprint:'fp',options:{crop:2}},{id:'wrong',displayName:'Wrong preset',enabled:true,providerType:'nodeodm',capabilityFingerprint:'other',isDefault:true}]})");
      await until(()=>client.eval("document.querySelector('[name=providerId]').value==='node'"));
      assert.equal(await client.eval("document.querySelector('[name=presetId]').value"),'');
      await client.eval("fixture.mount('pc',{canManagePresets:true,onPresetsChange:list=>{fixture.workspacePresets=list;},presets:[{id:'preset',displayName:'Good preset',enabled:true,providerType:'nodeodm',capabilityFingerprint:'fp',options:{crop:2},isDefault:true}]})");
      await until(()=>client.eval("document.querySelector('[name=presetId]').value==='preset'"));
      assert.deepEqual(await client.eval("[document.querySelector('[data-preset-default]').textContent,document.querySelector('[data-preset-default]').disabled]"),['Default',true]);
      // Node defaults, then Set as default: the server default is cleared with one keyed PUT.
      await client.eval("const s=document.querySelector('[name=presetId]');s.value='';s.dispatchEvent(new Event('change'))");
      assert.deepEqual(await client.eval("[document.querySelector('[data-preset-default]').textContent,document.querySelector('[data-preset-default]').disabled]"),['Set as default',false]);
      await client.eval("document.querySelector('[data-preset-default]').click()");
      await until(()=>client.eval("document.querySelector('[data-preset-default]').textContent==='Default'"));
      const puts=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/processing/presets/default')");
      assert.equal(puts.length,1);assert.equal(puts[0].method,'PUT');assert.deepEqual(puts[0].body,{presetId:null});assert.ok(puts[0].headers['Idempotency-Key']);
      // The workspace gets the saved list, so the next New task opens on the new default, not the old one.
      assert.deepEqual(await client.eval("fixture.workspacePresets.map(item=>[item.id,!!item.isDefault])"),[['preset',false]]);
    });
    await t.test('failed source operation stays failed without task submission or automatic duplicate copy',async()=>{
      await client.eval("fixture.mount('failed');document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");await until(()=>client.eval("document.querySelector('[data-status]').textContent.includes('Copy validation failed')"));await client.eval('fixture.submit()');await delay(100);assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/dataset-imports/copy').length"),1);assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/task-submissions')"),false);
    });
    await t.test('GPS preview uses real Leaflet, fits desktop/mobile and retires stale local scans on reselect/source change/close',async()=>{
      await client.eval("fixture.mount('server');fixture.select(true)");await until(()=>client.eval("/1 photos? located/.test(document.querySelector('[data-photo-map]').textContent)"));assert.equal(await client.eval("!!document.querySelector('[data-photo-map] .leaflet-container canvas')"),true);
      for(const [width,height,name] of [[1200,1050,'desktop'],[390,844,'mobile']]){await client.command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});await delay(100);assert.equal(await client.eval('document.documentElement.scrollWidth<=innerWidth'),true);assert.equal(await client.eval("document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth+1"),true);await capture(`new-task-gps-${name}`);}
      await client.eval("fixture.select(true,true)");await until(()=>client.eval('fixture.reading()'));await client.eval("fixture.select(false);fixture.release()");await delay(80);assert.equal(await client.eval("document.querySelector('[data-photo-map]').hidden"),true);assert.equal(await client.eval("document.querySelector('[data-photo-map]').children.length"),0);
      await until(()=>client.eval("document.querySelector('[data-photo-map]').textContent.includes('0 photos located')"));await client.eval("document.querySelector('[data-source=server]').click()");assert.equal(await client.eval("document.querySelector('[data-photo-map]').hidden"),true);await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click()");await until(()=>client.eval("/1 photos? located/.test(document.querySelector('[data-photo-map]').textContent)"));assert.equal(await client.eval("fixture.calls.filter(x=>x.url.endsWith('/photo-preview')).length"),1);await client.eval('fixture.close()');await delay(60);assert.equal(await client.eval("document.querySelector('[data-photo-map]').children.length"),0);
    });
    await t.test('automatic server preview debounces selections and ignores a late response after source change',async()=>{
      await client.eval("fixture.mount('server');fixture.holdPreview=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));
      await client.eval("const pick=document.querySelector('[data-pick]');pick.click();pick.click();pick.click()");await until(()=>client.eval('!!fixture.releasePreview'));
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url.endsWith('/photo-preview')).length"),1);
      await client.eval("document.querySelector('[data-source=pc]').click();fixture.releasePreview();fixture.holdPreview=false");await delay(80);
      assert.equal(await client.eval('fixture.previewSignal.aborted'),true);assert.equal(await client.eval("document.querySelector('[data-photo-map]').hidden"),true);assert.equal(await client.eval("document.querySelector('[data-photo-map]').children.length"),0);
      await client.eval("document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.close()");await delay(300);
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url.endsWith('/photo-preview')).length"),1,'close cancels queued scan before network');
    });
    await t.test('preset save merges inherited options with false/zero overrides and retries idempotently without submitting',async()=>{
      await client.command('Emulation.setDeviceMetricsOverride',{width:1200,height:1050,deviceScaleFactor:1,mobile:false});
      await client.eval("fixture.mount('server',{canManagePresets:true});fixture.failPreset=true");await until(()=>client.eval("!!document.querySelector('[aria-label=\"crop\"]')"));
      await client.eval(`const preset=document.querySelector('[name=presetId]');preset.value='preset';preset.dispatchEvent(new Event('change'));for(const [name,value] of [['auto-boundary','false'],['crop','0']]){const control=document.querySelector('[aria-label="'+name+'"]');if(control.type==='checkbox')control.checked=value==='true';else control.value=value;control.dispatchEvent(new Event('input'));}document.querySelector('[data-preset-open]').click();document.querySelector('[name=newPresetName]').value='Farm custom';document.querySelector('[data-preset-save-button]').click()`);
      await until(()=>client.eval("document.querySelector('[data-preset-status]').textContent.includes('Preset connection interrupted')"));assert.equal(await client.eval('fixture.leaveBlocked()'),false);
      await client.eval("document.querySelector('[data-preset-save-button]').click()");await until(()=>client.eval("document.querySelector('[data-preset-status]').textContent.includes('Preset saved and selected')"));
      await capture('new-task-preset-saved');
      const saved=await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/processing/presets'&&x.method==='POST')");assert.equal(saved.length,2);assert.deepEqual(saved[1].body.options,{'auto-boundary':false,crop:0});assert.equal(saved[0].headers['Idempotency-Key'],saved[1].headers['Idempotency-Key']);assert.equal(await client.eval("document.querySelector('[name=presetId]').value"),'saved-preset');assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/task-submissions')"),false);
      await client.eval(`const control=document.querySelector('[aria-label="crop"]');control.value='5';control.dispatchEvent(new Event('input'));document.querySelector('[data-edit-options]').click();document.querySelector('[data-edit-options]').click()`);assert.equal(await client.eval("document.querySelector('[aria-label=\"crop\"]').value"),'5');
      await client.eval("document.querySelector('[name=presetId]').value='preset';document.querySelector('[name=presetId]').dispatchEvent(new Event('change'))");assert.equal(await client.eval("document.querySelector('[aria-label=\"Reset crop to preset\"]').disabled"),true);assert.equal(await client.eval("document.querySelector('[aria-label=\"crop\"]').value"),'2');await client.eval('fixture.close()');await delay(60);
    });
    await t.test('closing the tab is blocked while photos upload from this computer, until the task is submitted',async()=>{
      await client.eval("fixture.mount('upload',{allowBackground:true})");await until(()=>client.eval("document.querySelector('[name=providerId]').value==='node'"));
      await client.eval("fixture.select();fixture.holdChunk=true;fixture.holdOperation=true;fixture.submit()");await until(()=>client.eval('!!fixture.releaseChunk'));
      assert.equal(await client.eval('fixture.leaveBlocked()'),true);assert.equal(await client.eval('fixture.handleState().pendingUpload'),true);
      assert.doesNotMatch(await client.eval("document.querySelector('.task-transfer-tray').textContent"),/keep this browser tab open/i);
      await client.eval('fixture.releaseChunk();fixture.releaseChunk=null');await until(()=>client.eval('!!fixture.releaseOperation'));
      assert.equal(await client.eval('fixture.leaveBlocked()'),true,'the task is not submitted yet');
      await client.eval('fixture.holdOperation=false;fixture.releaseOperation();fixture.releaseOperation=null');await until(()=>client.eval('!!fixture.done()'));
      assert.equal(await client.eval('fixture.leaveBlocked()'),false);assert.equal(await client.eval('fixture.handleState().pendingUpload'),false);
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/task-submissions').length"),1);await delay(60);
    });
    await t.test('background preparation survives dialog close, reopens, completes and leaves unrelated dialog untouched',async()=>{
      await client.eval("fixture.mount('server',{allowBackground:true});fixture.holdOperation=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));assert.equal(await client.eval('fixture.leaveBlocked()'),false);
      await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");await until(()=>client.eval('!!fixture.releaseOperation'));assert.equal(await client.eval('fixture.leaveBlocked()'),true);await client.eval('fixture.close()');await delay(50);
      assert.equal(await client.eval('fixture.active()'),true);assert.equal(await client.eval("document.querySelector('dialog').open"),false);assert.equal(await client.eval("!!document.querySelector('.task-transfer-tray')"),true);
      await capture('new-task-background-transfer');
      await client.eval("document.querySelector('[data-show-upload]').click()");assert.equal(await client.eval("document.querySelector('dialog').open"),true);await client.eval("fixture.close();const other=document.createElement('dialog');other.id='unrelated-dialog';other.textContent='Unrelated workspace action';document.body.append(other);other.showModal();fixture.holdOperation=false;fixture.releaseOperation()");await until(()=>client.eval('!!fixture.done()'));
      assert.equal(await client.eval("document.querySelector('#unrelated-dialog').open"),true);assert.equal(await client.eval("!!document.querySelector('.task-transfer-tray')"),false);assert.equal(await client.eval('fixture.leaveBlocked()'),false);assert.equal(await client.eval('fixture.active()'),false);assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/task-submissions').length"),1);await client.eval("document.querySelector('#unrelated-dialog').remove();fixture.releaseOperation=null");await delay(60);
    });
    await t.test('failed background preparation releases close warning and can be discarded without submission',async()=>{
      await client.eval("fixture.mount('failed',{allowBackground:true});document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");await until(()=>client.eval("fixture.calls.some(x=>x.url.endsWith('/copy'))"));await client.eval('fixture.close()');await until(()=>client.eval("document.querySelector('.task-transfer-tray p').textContent.includes('Copy validation failed')"));
      assert.equal(await client.eval('fixture.leaveBlocked()'),false);assert.equal(await client.eval('fixture.active()'),true);await client.eval("document.querySelector('[data-discard-upload]').click()");assert.equal(await client.eval('fixture.active()'),false);assert.equal(await client.eval("!!document.querySelector('.task-transfer-tray')"),false);assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/task-submissions')"),false);await delay(60);
    });
    await t.test('discarding active background work cancels observation and prevents late submission',async()=>{
      await client.eval("fixture.mount('server',{allowBackground:true});fixture.holdOperation=true;document.querySelector('[data-source=server]').click()");await until(()=>client.eval("!!document.querySelector('[data-pick]')"));await client.eval("document.querySelector('[data-pick]').click();fixture.submit()");await until(()=>client.eval('!!fixture.releaseOperation'));await client.eval("fixture.close();document.querySelector('[data-discard-upload]').click();fixture.holdOperation=false;fixture.releaseOperation()");await delay(80);
      assert.equal(await client.eval('fixture.operationSignal.aborted'),true);assert.equal(await client.eval('fixture.leaveBlocked()'),false);assert.equal(await client.eval('fixture.active()'),false);assert.equal(await client.eval("fixture.calls.some(x=>x.url==='/api/v1/task-submissions')"),false);await client.eval('fixture.releaseOperation=null');
    });
    await t.test('expired access stacks recovery over New task and resumes the same selected photo without navigating',async sub=>{
      sub.after(()=>client.eval('fixture.recovery?.dispose()'));
      await delay(80);await client.eval('fixture.startRecoveryUpload()');
      await until(()=>client.eval("document.querySelector('[name=providerId]').value==='node'"));await client.eval('fixture.submit()');
      await until(()=>client.eval("!!document.querySelector('.workspace-recovery[open]')"));
      assert.equal(await client.eval("fixture.active()&&!!document.querySelector('.task-transfer-tray')"),true,'recovery must not end the background New task');
      assert.equal(await client.eval('fixture.recovery.sameFile()&&fixture.recovery.unchangedUrl()'),true);
      assert.equal(await client.eval('fixture.leaveBlocked()'),true,'active paused upload still warns against closing tab');
      assert.equal(await client.eval('fixture.calls.filter(x=>x.chunk).length'),0,'no upload while access is paused');
      await client.eval('fixture.recovery.restore()');await until(()=>client.eval('fixture.recovery.resumed()&&!!fixture.done()'));
      assert.equal(await client.eval('fixture.recovery.sameFile()&&fixture.recovery.unchangedUrl()'),true);
      assert.equal(await client.eval("document.querySelector('.workspace-recovery')===null"),true);
      assert.equal(await client.eval('fixture.calls.filter(x=>x.chunk).length'),3);
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url.endsWith('/uploads')).length"),1,'reuse the original upload');
      assert.equal(await client.eval("fixture.calls.filter(x=>x.url==='/api/v1/task-submissions').length"),1);
      assert.equal(await client.eval('fixture.leaveBlocked()'),false);await client.eval('fixture.recovery.dispose()');
    });
    await t.test('More project actions escape the selected card clip and remain hittable',async()=>{
      await client.command('Emulation.setDeviceMetricsOverride',{width:1200,height:800,deviceScaleFactor:1,mobile:false});await client.eval("document.querySelector('dialog').open=false;const card=document.createElement('div');card.className='project-row selected';card.style.cssText='position:absolute;top:20px;left:20px;width:500px;height:70px;padding:10px';card.innerHTML='<details class=project-more-actions open style=width:44px;margin-left:auto><summary>…</summary><div class=project-more-menu><button>Import</button><button>Rename</button><button>Delete project</button></div></details>';document.body.append(card)");assert.equal(await client.eval("getComputedStyle(document.querySelector('.project-row')).overflow"),'visible');assert.equal(await client.eval("(()=>{const b=document.querySelector('.project-more-menu button:last-child'),r=b.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b;})()"),true);
    });
    await delay(80);assert.deepEqual(client.errors,[],'no late renderer errors after preview removal');
  }catch(error){failure=error;throw error;}finally{
    const cleanupErrors=[];client?.close();
    stopBrowser(browser);if(browser&&browser.exitCode===null&&browser.signalCode===null){const exit=new Promise(r=>browser.once('exit',r));try{await bounded(exit,2500,'Browser exit');}catch{browser.kill('SIGKILL');try{await bounded(exit,2500,'Forced browser exit');}catch(error){cleanupErrors.push(error);}}}
    // HTTP close does not close upgraded WebSockets. Retire Vite's transport
    // first, then force-close only connections owned by this fixture.
    try{await bounded(Promise.resolve(vite?.close()),5000,'Vite cleanup');}catch(error){cleanupErrors.push(error);}
    for(const socket of sockets)socket.destroy();
    if(server){server.closeAllConnections?.();try{await bounded(new Promise(r=>server.close(r)),3000,'HTTP fixture cleanup');}catch(error){cleanupErrors.push(error);}}
    unlock();if(temp){assert.ok(path.resolve(temp).startsWith(path.resolve(tmpdir(),'ltds-new-task-test-')));try{rmSync(temp,{recursive:true,force:true,maxRetries:10,retryDelay:100});}catch(error){if(process.platform!=='win32'||!['EBUSY','EPERM','EACCES','ENOTEMPTY'].includes(error.code))cleanupErrors.push(error);}}
    if(cleanupErrors.length){if(failure)failure.message+=`\nCleanup also failed: ${cleanupErrors.map(error=>error.message).join('; ')}`;else throw new AggregateError(cleanupErrors,'Browser fixture cleanup failed');}
  }
});
