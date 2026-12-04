// Full-page GCP editor: the task's survey points on the left, the photos taken near the selected point in the middle and a
// site map on the right. A photo opens large; a click places or moves the selected point's mark. Every change is saved as
// it is made, through the same routes as before (inclusion, role, correspondences), so gcp_list.txt is still written by
// createAttempt from the stored marks. The editor owns only what it shows; closing it aborts its reads.
import {DEFAULT_GCP_RADIUS_M,gcpRadiusValue,gcpRadiusMeters,formatGcpDistance} from './server/gcpSearchPolicy.mjs';
import {attachedSurveyFile,gcpStartBlock,gcpStartWarning,gcpSummary,settledRefusal} from './workspace-gcp-start.mjs';
import './workspace-gcp-editor.css';

const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const enc=encodeURIComponent;
export const RADIUS_PRESETS={imperial:[5,25,50,100],metric:[2,8,15,30]};
// A point whose nearest camera is farther than this (or than that photo's recorded footprint) is outside the photo area.
const OUTSIDE_M=100;
// The nearest photos read for a point (the map shows them around the radius), and photos per page of a radius read.
const NEAREST=200,IMAGE_PAGE=1000;
const pointName=point=>String(point?.label||point?.externalId||point?.id||'Point');
const imageName=image=>image?.relativePath?String(image.relativePath).split('/').at(-1):`Marked photo ${String(image?.id||'').slice(0,8)}`;
const plural=(n,word)=>`${n} ${word}${n===1?'':'s'}`;

export function gcpHeight(valueM,units,signed=false){if(!Number.isFinite(valueM))return'—';const value=units==='metric'?valueM:valueM/0.3048,text=value.toFixed(units==='metric'?3:2);return`${signed&&value>0?'+':''}${text} ${units==='metric'?'m':'ft'}`}
const CHECKPOINT_STATUS={awaiting_output:'Waiting for this run to finish.',no_output:'This run ended without output to check against.',no_dsm:'This run has no DSM to check against.',dsm_unavailable:'The DSM file is unavailable.',checkpoint_report_crs_unsupported:'The DSM is not in a supported WGS84 UTM projection.',checkpoint_report_vertical_units_unsupported:'The DSM height units are not recognised.'};
const CHECKPOINT_POINT_STATUS={outside_dsm:'Outside DSM',no_dsm_value:'No DSM value',unsupported_frame:'Unmeasured: no validated transform to the DSM frame'};
export function gcpCheckpointSection(result,units){
  if(!result||result.reportStatus==='no_checkpoints')return'';
  const report=result.report,summary=report?.summary;
  const rows=(report?.points||result.checkpoints.map(point=>({...point,status:null}))).map(point=>`<tr><td>${esc(point.label||point.externalId)}</td><td>${esc(gcpHeight(point.elevationM,units))}</td><td>${esc(gcpHeight(point.dsmZM,units))}</td><td>${point.status&&point.status!=='measured'?esc(CHECKPOINT_POINT_STATUS[point.status]||point.status):esc(gcpHeight(point.dzM,units,true))}</td></tr>`).join('');
  return`<section class="gcp-checkpoint-report"><h4>Checkpoint accuracy</h4>${summary?`<p><strong>RMSE ${esc(gcpHeight(summary.rmseZM,units))}</strong> · mean ${esc(gcpHeight(summary.meanZM,units,true))} · ${esc(summary.measuredCount)} of ${esc(summary.checkpointCount)} measured · vertical only</p><p>The DSM vertical datum is not verified. These differences do not establish absolute survey accuracy.</p>`:`<p>${esc(CHECKPOINT_STATUS[result.reportStatus]||result.reportStatus)}</p>`}<table class="gcp-checkpoint-table"><thead><tr><th>Checkpoint</th><th>Surveyed</th><th>DSM</th><th>DSM − surveyed</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

// Local metres around an origin; plenty for a site map a few kilometres wide.
export function projectLocal(origin,lat,lon){return{x:(lon-origin.longitude)*Math.cos(origin.latitude*Math.PI/180)*111320,y:(lat-origin.latitude)*110540};}

// task: {id,datasetId,displayName,latestAttempt?}. api: the workspace JSON client. fetchImage(fileId,{signal}) → Blob of the
// private source photo. isCurrent(): false once the session that opened the editor is gone; nothing is applied after that.
// onClose({saved,summary}) runs once.
export function mountGcpEditor({task,api,fetchImage,units='imperial',canWrite=false,isCurrent=()=>true,onClose=()=>{},doc=document}){
  units=units==='metric'?'metric':'imperial';
  // Write authority is read at every use, so a same-session downgrade turns the editor read-only at once.
  let closed=false;const writable=()=>!closed&&Boolean(typeof canWrite==='function'?canWrite():canWrite);
  const controller=new AbortController(),{signal}=controller,unit=units==='metric'?'m':'ft',base=`/api/v1/datasets/${enc(task.datasetId)}`;
  const s={sets:[],points:[],marks:[],nearest:new Map(),selected:null,radiusM:DEFAULT_GCP_RADIUS_M,images:[],imagesFor:null,imagesOf:null,imagesCover:0,imagesAtCover:false,imagesError:'',
    loading:true,error:'',problems:[],unitsSource:null,importDraft:null,checkpoints:null,writes:new Map(),notice:'',closing:false,leaveAsk:false};
  let readGeneration=0,imageGeneration=0,lastWritable=writable(),reportReading=false,reportReadAt=0;
  const dialog=doc.createElement('dialog');dialog.className='gcp-editor';dialog.setAttribute('aria-label','Edit GCPs');
  dialog.innerHTML=`<div class="gcp-ed-bar"><button type="button" class="gcp-ed-ghost" data-ed-cancel>Cancel</button><h2>Edit GCPs</h2><span class="gcp-ed-sources" data-ed-sources></span><span class="gcp-ed-spacer"></span><span class="gcp-ed-status" data-ed-status role="status"></span><button type="button" class="gcp-ed-primary" data-ed-save>Save</button></div>
    <div class="gcp-ed-leave" data-ed-leave hidden role="alert"><span data-ed-leave-text></span><button type="button" class="gcp-ed-ghost" data-ed-stay>Stay</button><button type="button" class="gcp-ed-danger" data-ed-leave-go>Leave without saving</button></div>
    <div class="gcp-ed-grid"><aside class="gcp-ed-points" aria-label="Points"><div class="gcp-ed-colhead"><h3>Points</h3><span class="gcp-ed-count" data-ed-point-count></span></div><div data-ed-points></div><div data-ed-report></div></aside>
    <section class="gcp-ed-photos" aria-label="Photos"><div class="gcp-ed-colhead"><h3 data-ed-photo-title>Photos</h3><button type="button" class="gcp-ed-link" data-ed-thumbs-retry hidden>Retry thumbnails</button><button type="button" class="gcp-ed-ghost" data-ed-next>Next point</button>
      <div class="gcp-ed-radius" role="group" aria-label="Radius"><span>Radius</span>${RADIUS_PRESETS[units].map(value=>`<button type="button" data-ed-radius="${value}">${value}</button>`).join('')}<input id="gcp-ed-radius-custom" type="number" min="0.1" step="any" aria-label="Custom radius in ${units==='metric'?'metres':'feet'}" data-ed-radius-custom><span>${unit}</span></div></div>
      <div class="gcp-ed-photo-grid" data-ed-photos></div></section>
    <section class="gcp-ed-map" aria-label="Map"><div class="gcp-ed-leaflet" data-ed-map></div><div class="gcp-ed-map-info" data-ed-map-info></div>
      <div class="gcp-ed-legend"><span><i class="gcp-ed-lg-c"></i>Control</span><span><i class="gcp-ed-lg-k"></i>Checkpoint</span><span><i class="gcp-ed-lg-p"></i>Photo</span></div></section></div>
    <div class="gcp-ed-viewer" data-ed-viewer hidden><div class="gcp-ed-vbar"><button type="button" data-ed-vprev aria-label="Previous photo">‹</button><span data-ed-vname></span><button type="button" data-ed-vnext aria-label="Next photo">›</button><span class="gcp-ed-vpoint">Point <b data-ed-vpoint></b></span><span class="gcp-ed-vcoord" data-ed-vcoord></span><span class="gcp-ed-spacer"></span>
      <label data-ed-write><input id="gcp-ed-auto" type="checkbox" data-ed-auto>Next photo after marking</label><button type="button" data-ed-vremove data-ed-write>Remove mark</button><button type="button" data-ed-vout aria-label="Zoom out">−</button><button type="button" data-ed-vfit>Fit</button><button type="button" data-ed-vin aria-label="Zoom in">+</button><button type="button" class="gcp-ed-primary" data-ed-vdone>Done</button></div>
      <div class="gcp-ed-stage" data-ed-stage><img data-ed-vimg alt="" draggable="false"><span class="gcp-ed-vmark" data-ed-vmark hidden></span><p class="gcp-ed-vstate" data-ed-vstate></p></div>
      <p class="gcp-ed-vhint" data-ed-vhint></p></div>`;
  doc.body.append(dialog);dialog.showModal();
  const $=selector=>dialog.querySelector(selector);
  // Once the session that opened the editor is gone, nothing more is applied or sent, and the editor closes.
  const live=()=>{if(closed||signal.aborted)return false;if(!isCurrent()){queueMicrotask(()=>finish(false));return false;}return true;};
  // Checked by the transport immediately before each send, including a send repeated after a session renewal.
  const notSent=message=>Object.assign(new Error(message),{notSent:true});
  const guard=write=>async()=>()=>{if(closed||signal.aborted||!isCurrent())throw notSent('The editor closed before this was sent.');if(write&&!writable())throw notSent('Your access no longer allows changes.');};
  const call=(path,options={})=>api(path,{...options,signal,beforeDispatch:guard(options.method&&options.method!=='GET')});
  const pointById=id=>s.points.find(point=>point.id===id);
  const marksFor=pointId=>s.marks.filter(mark=>mark.pointId===pointId);
  const markAt=(pointId,imageId)=>s.marks.find(mark=>mark.pointId===pointId&&mark.imageFileId===imageId);
  const gate=()=>({sets:s.sets,points:s.points,correspondences:s.marks});
  const unsaved=()=>[...s.writes.values()].some(write=>write.state!=='done');

  // ---------- loading ----------
  async function readAll(){
    const {sets}=await call(`${base}/gcp-sets`);if(!Array.isArray(sets))throw new Error('Ground control points could not be read. Try again.');
    const pages=await Promise.all(sets.map(set=>call(`/api/v1/gcp-sets/${enc(set.id)}`)));
    if(pages.some(page=>!Array.isArray(page?.points)))throw new Error('Ground control points could not be read. Try again.');
    const {correspondences}=await call(`/api/v1/tasks/${enc(task.id)}/gcp-correspondences`);
    if(!Array.isArray(correspondences))throw new Error('Marks could not be read. Try again.');
    return {sets,points:pages.flatMap((page,index)=>page.points.map(point=>({...point,setId:point.setId||sets[index].id}))),marks:correspondences};
  }
  // One key per survey file for the life of the editor, so an import whose reply was lost is answered, not repeated.
  const importKeys=new Map(),importKey=id=>{if(!importKeys.has(id))importKeys.set(id,crypto.randomUUID());return importKeys.get(id);};
  // A definite refusal of an automatic import, by key, as its problem line (file and reason): it stays listed whatever later discovery
  // says of the file, and is never sent again while the editor is open.
  const refusedImports=new Map();
  // Files whose automatic import the server acknowledged: never sent again while the editor is open, whatever later
  // discovery says of them (changed bytes have no association yet). Retry of such an import only reads.
  const ackedImports=new Set();
  // Named row problems shown by the last discovery: a later one that is interrupted keeps them beside what it found; a
  // completed one replaces them.
  let rowProblems=[];
  // Every import, first send and Retry alike, is admitted here, after its preview or file read: never while an edit or the
  // same import is open. It keeps its place in the ledger until its reload has read the new points, so no edit can start in
  // between and Save never closes on the old summary. A refusal the endpoint records ends it; anything else keeps its key.
  async function trackedImport(key,label,{name,endpoint,dispatch,reload}){
    const owner=s.writes.get(key);if(owner&&owner.state!=='done')throw new Error(`${owner.label} is not settled yet. Retry it first.`);
    if(openEdits())throw new Error('Save or retry the open changes first.');
    const entry={key,label,kind:'import',state:'saving',idempotency:importKey(key),endpoint,imported:false};
    entry.run=async(idempotency,first=false)=>{
      if(openEdits())throw new Error('Save or retry the open changes first.');
      if(!entry.imported){
        let result;try{result=await dispatch(idempotency);}
        catch(error){if(!settledRefusal(error,endpoint))throw error;entry.state='done';if(s.writes.get(key)===entry)s.writes.delete(key);importKeys.delete(key);if(name)refusedImports.set(key,`${name}: ${error.message}`);
          // A Retry refused: read again, so the refusal is listed with the others and later survey files still import.
          if(!first)await load({importSources:reload!==true});
          throw Object.assign(error,{settled:true});}
        if(!result?.set?.id)throw new Error('The import was not confirmed by the server. Retry it.');entry.imported=true;ackedImports.add(key);}
      // A first send inside the initial load is read by that load; any other send, and every Retry, reads the points again.
      // Only a load that adopted its read settles it (load retires it then); a stale or failed one leaves it open.
      if(reload||!first){const adopted=await load({importSources:reload!==true});if(entry.state==='done')return;
        if(!adopted)throw new Error('The import was saved, but the points could not be read. Retry to read them.');}
    };
    s.writes.set(key,entry);paintStatus();
    try{await entry.run(entry.idempotency,true);if(!reload)return entry;if(s.writes.get(key)===entry)s.writes.delete(key);paint();}
    catch(error){if(!error.settled){entry.state='failed';entry.error=error.message;}paint();throw error;}
  }
  // Survey files that came with the photos and are not imported yet are imported here: their units come from the file.
  async function importFoundSources(current=()=>true,acked=[]){
    // Each problem is {key,line}: key is its source's exact identity (import:fileId or folder:path), so a later scan can tell
    // which one it answers. superseded: the sources this scan found imported, whose earlier refusal no longer holds.
    const problems=[],listed=new Set(),superseded=new Set();let unitsSource=null,survey=false;const seen=new Set();
    // A definite refusal of one file's import (the endpoint settled it) is that row's error, and later files still import.
    // Anything uncertain stops here with its write kept open for Retry.
    // Problems found so far travel with an uncertain result, so they stay in view while it waits for Retry.
    // Refusals not met in this discovery (the file changed, is no longer importable, or is gone) are listed after the rows.
    const all=()=>[...problems,...[...refusedImports].filter(([key])=>!listed.has(key)).map(([key,line])=>({key,line}))];
    // A refused file's row shows its refusal; one imported since (by anyone) shows nothing. One this editor's import already
    // acknowledged (its points still to be read) is that import's: it is not sent again, and Retry reads it.
    const settledRow=(source,key)=>{if(source.importedSetId){listed.add(key);superseded.add(key);return true;}
      if(ackedImports.has(key))return true;
      if(!refusedImports.has(key))return false;listed.add(key);problems.push({key,line:refusedImports.get(key)});return true;};
    // No automatic import is sent while another is unresolved: one whose request may have reached the server but is not
    // acknowledged (its points already read do not settle it). It is sent once that one settles. Its own key still goes
    // to trackedImport, which says to Retry it.
    const waiting=key=>[...s.writes.values()].some(entry=>entry.kind==='import'&&entry.key!==key&&entry.state!=='done'&&!entry.imported);
    const importRow=async(key,send)=>{if(waiting(key))return;
      try{acked.push(await send(key));}catch(error){if(!error?.settled)throw Object.assign(error,{problems:all(),superseded});listed.add(key);problems.push({key,line:refusedImports.get(key)});}};
    // Whatever stops discovery (a failed read of a page, a cursor or the folder) carries the problems known so far.
    try{return await discover();}catch(error){if(error&&typeof error==='object'&&!error.problems)Object.assign(error,{problems:all(),superseded});throw error;}
    async function discover(){
    for(let cursor=null;;){
      if(!current())return {stale:true};const page=await call(`${base}/gcp-sources?limit=50${cursor?`&cursor=${enc(cursor)}`:''}`);if(!current())return {stale:true};
      if(!Array.isArray(page?.sources))throw new Error('Survey files could not be read. Try again.');if(page.sources.some(attachedSurveyFile))survey=true;
      for(const source of page.sources){
        if(settledRow(source,`import:${source.fileId}`))continue;
        if(source.importable===true){if(!current())return {stale:true};await importRow(`import:${source.fileId}`,key=>trackedImport(key,`${imageName({relativePath:source.name})} import`,{name:imageName({relativePath:source.name}),endpoint:'importSource',reload:false,dispatch:key=>call(`${base}/gcp-sets/import-source`,{method:'POST',headers:{'Idempotency-Key':key},body:{fileId:source.fileId}})}));continue;}
        if(source.errorCode==='gcp_units_required'){unitsSource??={fileId:source.fileId,name:source.name};continue;}
        if(source.format||source.errorCode==='invalid_gcp_input')problems.push({key:`import:${source.fileId}`,line:`${imageName({relativePath:source.name})}: ${source.error||'This survey file could not be read.'}`});
      }
      if(page.nextCursor===null||page.nextCursor===undefined)break;
      if(typeof page.nextCursor!=='string'||seen.has(page.nextCursor))throw new Error('Survey files could not be read. Try again.');
      seen.add(page.nextCursor);cursor=page.nextCursor;
    }
    // No survey file came with the photos (the same rule New task uses): a legacy copy's CSVs beside them are imported the
    // same way. With one attached, only the CSVs a later reuse of these photos recorded are added; no folder is searched.
    {
      if(!current())return {stale:true};const folder=await call(`${base}/gcp-folder-sources${survey?'?recorded=reuse':''}`);if(!current())return {stale:true};
      if(!Array.isArray(folder?.sources))throw new Error('Survey files could not be read. Try again.');
      for(const source of folder.sources){
        if(settledRow(source,`folder:${source.path}`))continue;
        if(source.importable===true){if(!current())return {stale:true};await importRow(`folder:${source.path}`,key=>trackedImport(key,`${imageName({relativePath:source.name})} import`,{name:imageName({relativePath:source.name}),endpoint:'importFolderSource',reload:false,dispatch:key=>call(`${base}/gcp-sets/import-folder-source`,{method:'POST',headers:{'Idempotency-Key':key},body:{path:source.path}})}));continue;}
        // Every failed row stays in view (a recorded CSV gone, replaced or unreadable is uncertain); only a readable CSV that
        // is not a survey file is left out.
        if(source.error&&source.errorCode!=='unsupported_gcp_format')problems.push({key:`folder:${source.path}`,line:`${imageName({relativePath:source.name})}: ${source.error||'This survey file could not be read.'}`});
      }
    }
    return {problems:all(),unitsSource};
    }
  }
  async function nearestFor(point){
    const result=await call(`${base}/gcp-images?pointId=${enc(point.id)}&mode=nearest&limit=1`);
    const image=result?.images?.[0];return image?{distanceM:image.distanceM,outside:image.distanceM>Math.max(OUTSIDE_M,image.footprintRadiusM||0)}:{distanceM:null,outside:true};
  }
  async function load({importSources=true}={}){
    const generation=++readGeneration;s.loading=true;s.error='';paint();
    // Automatic imports this load sends are settled only when this load has read their points; if it does not (it failed,
    // or a newer load took over), they stay open and Retry reads again.
    const acked=[];let read=false;
    // Imports acknowledged before this load started: its adopted read is their readback, so it settles them too.
    const owed=[...s.writes.values()].filter(entry=>entry.kind==='import'&&entry.imported&&entry.state!=='done');
    try{
      let data=await readAll();
      if(importSources&&writable()){
        // With points already imported, a survey file that could not be checked is a note, not a stop.
        // A failed scan keeps what it found before it stopped and every recorded refusal.
        // An interrupted scan keeps the row problems already shown beside what it found, except those of a source it found
        // imported; a completed one replaces them.
        let found,interrupted=false;try{found=await importFoundSources(()=>live()&&generation===readGeneration,acked);}
        catch(error){const kept=[...new Map([...rowProblems.filter(item=>!error?.superseded?.has(item.key)),...(error?.problems||[])].map(item=>[`${item.key} ${item.line}`,item])).values()];
          if(!live()||generation!==readGeneration)throw error;rowProblems=kept;const lines=kept.map(item=>item.line);
          if(!data.points.length){s.problems=lines;throw error;}found={problems:[...lines,error.message],unitsSource:null};interrupted=true;}
        if(found.stale||!live()||generation!==readGeneration)return;if(!interrupted){rowProblems=found.problems;found.problems=found.problems.map(item=>item.line);}s.problems=found.problems;s.unitsSource=found.unitsSource;if(acked.length)data=await readAll();}
      if(!live()||generation!==readGeneration)return;
      // Marks still saving stay as placed; the read may not include them yet.
      const pending=s.marks.filter(mark=>mark.pending);data.marks=[...data.marks.filter(mark=>!pending.some(item=>item.pointId===mark.pointId&&item.imageFileId===mark.imageFileId)),...pending];
      Object.assign(s,data);
      const nearest=await Promise.all(s.points.map(point=>nearestFor(point).catch(()=>({distanceM:null,outside:false,unknown:true}))));
      if(!live()||generation!==readGeneration)return;
      s.nearest=new Map(s.points.map((point,index)=>[point.id,nearest[index]]));read=true;
      readReport();
      s.loading=false;
      if(!pointById(s.selected)){const open=s.points.find(point=>point.included!==false&&!marksFor(point.id).length&&!s.nearest.get(point.id)?.outside);s.selected=(open||s.points.find(point=>point.included!==false)||s.points[0])?.id||null;}
      paint();if(s.selected)void loadImages();return true;
    }catch(error){if(!live()||generation!==readGeneration)return;s.loading=false;s.error=error.message||'Ground control points could not be read.';paint();}
    finally{
      if(read)for(const entry of owed){entry.state='done';if(s.writes.get(entry.key)===entry)s.writes.delete(entry.key);}
      for(const entry of acked){if(!entry||s.writes.get(entry.key)!==entry||entry.state!=='saving')continue;
        if(read){entry.state='done';s.writes.delete(entry.key);}else{entry.state='failed';entry.error='Imported, but its points are not read yet. Retry to read them.';}}
      if((acked.length||read&&owed.length)&&live())paint();
    }
  }
  // The run's checkpoint report. One read at a time; a failed read keeps the report shown. While the run has no output yet
  // ('awaiting_output', the only non-final status) the watchdog reads it again every 5 s.
  function readReport(){const id=task.latestAttempt?.id;if(!id||reportReading)return;reportReading=true;reportReadAt=Date.now();
    call(`/api/v1/attempts/${enc(id)}/gcp-checkpoints`).then(result=>{if(live()&&task.latestAttempt?.id===id){s.checkpoints=result;paintReport();}},()=>{}).finally(()=>{reportReading=false;});}
  // Painted apart from the points list, so a refreshed report leaves the point buttons (and focus) alone.
  function paintReport(){$('[data-ed-report]').innerHTML=gcpCheckpointSection(s.checkpoints,units);}
  // The selected point's photos: its nearest 200, and when those all lie within the radius there may be more, so every
  // photo within it is read a page at a time. imagesCover is the distance within which the read is complete; a wider
  // radius reads again, a narrower one filters what is loaded. A full nearest page proves only the photos nearer than its
  // farthest one (others may tie at that distance), so at exactly imagesCover the read is complete only when imagesAtCover.
  const uncovered=(radiusM,cover,atCover)=>radiusM>cover||radiusM===cover&&!atCover;
  async function loadImages(){
    const pointId=s.selected,radiusM=s.radiusM,generation=++imageGeneration;if(s.imagesOf!==pointId){s.images=[];s.imagesOf=null;}s.imagesFor=null;s.imagesCover=0;s.imagesError='';paintPhotos();paintMap();
    if(!pointId)return;
    const read=async url=>{const result=await call(url);if(!live()||generation!==imageGeneration||s.selected!==pointId)return null;
      if(!Array.isArray(result?.images))throw new Error('Photos could not be read. Try again.');return result;};
    try{
      const first=await read(`${base}/gcp-images?pointId=${enc(pointId)}&mode=nearest&limit=${NEAREST}`);if(!first)return;
      const byId=new Map(first.images.map(image=>[image.id,image]));
      let atCover=first.images.length<NEAREST,cover=atCover?Infinity:Math.max(0,...first.images.map(image=>Number.isFinite(image.distanceM)?image.distanceM:0));
      if(radiusM>=cover){
        for(let cursor=null,seen=new Set();;){
          const page=await read(`${base}/gcp-images?pointId=${enc(pointId)}&mode=radius&radiusM=${radiusM}&limit=${IMAGE_PAGE}${cursor?`&cursor=${enc(cursor)}`:''}`);if(!page)return;
          for(const image of page.images)byId.set(image.id,image);
          if(page.nextCursor==null)break;
          if(typeof page.nextCursor!=='string'||seen.has(page.nextCursor))throw new Error('Photos could not be read. Try again.');
          seen.add(page.nextCursor);cursor=page.nextCursor;
        }
        cover=radiusM;atCover=true;
      }
      // The radius was widened while this read was out: read again for it.
      if(uncovered(s.radiusM,cover,atCover)){void loadImages();return;}
      s.images=[...byId.values()].filter(image=>Number.isFinite(image.distanceM)).sort((a,b)=>a.distanceM-b.distanceM||String(a.id).localeCompare(String(b.id)));s.imagesFor=s.imagesOf=pointId;s.imagesCover=cover;s.imagesAtCover=atCover;
    }catch(error){if(!live()||generation!==imageGeneration)return;s.imagesError=error.message||'Photos could not be read.';s.imagesOf=pointId;}
    paintPhotos();paintMap();
  }
  function setRadius(radiusM){s.radiusM=radiusM;if(s.selected&&s.imagesFor===s.selected&&uncovered(radiusM,s.imagesCover,s.imagesAtCover))void loadImages();else{paintPhotos();paintMap();}}
  function visible(){
    // Once a point's photos were read (or failed), its marked photos stay listed through an error and any later read of
    // the same point, Retry included; imagesOf names them from its last complete read, if any.
    const ready=s.imagesFor===s.selected;if(!ready&&!s.imagesError&&s.imagesOf!==s.selected)return [];
    const list=ready?s.images.filter(image=>image.distanceM<=s.radiusM):[],ids=new Set(list.map(image=>image.id));
    for(const mark of marksFor(s.selected))if(!ids.has(mark.imageFileId)){ids.add(mark.imageFileId);list.push(s.imagesOf===s.selected&&s.images.find(image=>image.id===mark.imageFileId)||{id:mark.imageFileId,relativePath:null,distanceM:null,unranked:true});}
    return list;
  }

  // ---------- writes ----------
  // Each change is one exact request (method, path, body and Idempotency-Key), kept until it settles; Retry resends exactly
  // that request. It settles only by its own reply, or by a refusal the server classified (a code that is not about the key).
  // While a change is unsettled, nothing new is accepted on its key, so no later click can overtake it.
  const definite=(error,endpoint)=>settledRefusal(error,endpoint);
  // A whole reload or an import and point or mark edits never overlap: edits wait while points load or an import is in
  // flight, and imports and reloads wait while an edit is unsettled. So a reload never brings back a removed mark or
  // replaces a point a change is still writing to.
  const openEdits=()=>[...s.writes.values()].some(entry=>entry.kind!=='import'&&entry.state!=='done');
  function reloading(){if(!s.loading&&![...s.writes.values()].some(entry=>entry.kind==='import'&&entry.state==='saving'))return false;s.notice='Wait until the points finish loading.';paint();return true;}
  function editsOpen(say=text=>{s.notice=text;paint();}){if(!openEdits())return false;say('Save or retry the open changes first.');return true;}
  function unresolved(...keys){
    const entry=keys.map(key=>s.writes.get(key)).find(item=>item&&item.state!=='done');if(!entry)return false;
    s.notice=entry.state==='saving'?`${entry.label} is still saving.`:`${entry.label} was not saved. Retry it first.`;paint();return true;
  }
  // apply(result): adopt the confirmed reply (throws when the reply does not confirm it). refused(error): show the server's
  // state after a classified refusal.
  function send(key,label,request,{endpoint,apply,refused}){
    if(!live()||!writable())return;
    const entry={key,label,state:'saving',endpoint,request:{...request,key:crypto.randomUUID()},apply,refused};s.writes.set(key,entry);paintStatus();
    return attempt(entry);
  }
  async function attempt(entry){
    if(!writable()){entry.state='failed';entry.error='Your access no longer allows changes.';paint();return;}
    entry.state='saving';paintStatus();
    const settle=()=>{entry.state='done';if(s.writes.get(entry.key)===entry)s.writes.delete(entry.key);};
    try{
      if(entry.run)await entry.run(entry.idempotency);
      else{const {method,path,body,key}=entry.request;
        let result;
        try{result=await call(path,{method,headers:{'Idempotency-Key':key},...(body?{body}:{})});}
        catch(error){if(!definite(error,entry.endpoint))throw error;if(!live())return;
          // The change is settled and never sent again; reading what the server holds keeps its place in the ledger, so
          // no new edit of the same thing and no Save can pass a read that is still to come. Retry only reads.
          s.notice=`${entry.label} was refused: ${error.message}`;const observe=entry.refused;entry.request=null;entry.run=async()=>{await observe?.(error);};
          try{await entry.run();}catch{if(!live())return;entry.state='failed';entry.error='Refused; its current value could not be read.';s.notice=`${entry.label} was refused: ${error.message} Its current value could not be read; Retry to read it.`;paint();return;}
          if(!live())return;settle();paint();if(s.closing&&!unsaved()&&!s.loading&&!s.error)finish(true);return;}
        if(!live())return;await entry.apply(result,entry);}
      if(!live())return;settle();
    }catch(error){if(!live())return;if(!error.settled){entry.state='failed';entry.error=error.message;}}
    paint();if(s.closing&&!unsaved()&&!s.loading&&!s.error)finish(true);
  }
  // The server's current value of one field of a point. Each change reads back only its own field, so a slow read for one
  // field can never restore an old value of the other.
  async function rereadPoint(point,field){
    const page=await call(`/api/v1/gcp-sets/${enc(point.setId)}`),fresh=page?.points?.find(item=>item.id===point.id);
    if(!fresh)throw new Error('The point could not be read. Try again.');
    const current=pointById(point.id);if(live()&&current){current[field]=field==='included'?fresh.included!==false:fresh.role||'control';if(field==='included')current.excludedByFile=fresh.excludedByFile===true;}
  }
  // A read-back that failed leaves no confirmed file exclusion. An Include change then stays open (Retry only reads, the
  // change is not sent again), so a file switch and Save wait until the point's current value is known.
  async function observePoint(point,field,entry=null){try{await rereadPoint(point,field);}catch{const current=pointById(point.id);if(live()&&field==='included'&&current)current.excludedByFile=false;
    if(live())s.notice=`${pointName(point)} was saved, but its current value could not be read.${entry?' Retry to read it.':''}`;
    if(entry){entry.request=null;entry.run=()=>rereadPoint(point,field);throw new Error(s.notice);}}}
  // Include and role of one point change one at a time.
  function setInclude(point,included,via=null){
    if(!writable()||reloading()||unresolved(`include:${point.id}`,`role:${point.id}`))return;point.included=included;point.excludedByFile=via==='file'&&!included;paint();
    send(`include:${point.id}`,`${pointName(point)} include`,{method:'PATCH',path:`${base}/gcp-sets/${enc(point.setId)}/points/${enc(point.id)}/inclusion`,body:via==='file'?{included,via}:{included}},{endpoint:'include',
      apply:async(result,entry)=>{if(typeof result?.point?.included!=='boolean')throw new Error('The change was not confirmed by the server.');await observePoint(point,'included',entry);},
      refused:()=>rereadPoint(point,'included')});
  }
  function setRole(point,role){
    if(!writable()||reloading()||unresolved(`include:${point.id}`,`role:${point.id}`))return;point.role=role;paint();
    send(`role:${point.id}`,`${pointName(point)} role`,{method:'PATCH',path:`/api/v1/gcp-points/${enc(point.id)}`,body:{role}},{endpoint:'role',
      apply:async result=>{if(!result?.point?.role)throw new Error('The change was not confirmed by the server.');await observePoint(point,'role');},
      refused:()=>rereadPoint(point,'role')});
  }
  async function serverMark(pointId,imageId){
    const {correspondences}=await call(`/api/v1/tasks/${enc(task.id)}/gcp-correspondences`);if(!Array.isArray(correspondences))throw new Error('Marks could not be read. Try again.');
    return correspondences.find(item=>item.pointId===pointId&&item.imageFileId===imageId)||null;
  }
  // A classified refusal: show the server's mark for this point and photo (or none).
  async function adoptServerMark(pointId,imageId){const server=await serverMark(pointId,imageId);if(live())s.marks=[...s.marks.filter(mark=>!(mark.pointId===pointId&&mark.imageFileId===imageId)),...(server?[server]:[])];}
  function placeMark(pointId,image,pixelX,pixelY){
    const key=`mark:${pointId}:${image.id}`;if(!writable()||reloading()||unresolved(key))return;
    const existing=markAt(pointId,image.id),local={...(existing||{}),pointId,imageFileId:image.id,pixelX,pixelY,pending:true};
    s.marks=[...s.marks.filter(mark=>mark!==existing),local];paint();
    const request=existing?.id?{method:'PATCH',path:`/api/v1/gcp-correspondences/${enc(existing.id)}`,body:{pixelX,pixelY}}
      :{method:'POST',path:`/api/v1/tasks/${enc(task.id)}/gcp-correspondences`,body:{pointId,imageFileId:image.id,pixelX,pixelY}};
    send(key,`${pointName(pointById(pointId))} mark`,request,{endpoint:existing?.id?'markMove':'markCreate',
      apply:result=>{if(!result?.correspondence?.id)throw new Error('The mark was not confirmed by the server.');if(live())s.marks=[...s.marks.filter(mark=>mark!==local&&!(mark.pointId===pointId&&mark.imageFileId===image.id)),result.correspondence];},
      refused:()=>adoptServerMark(pointId,image.id)});
  }
  function removeMark(pointId,imageId){
    const key=`mark:${pointId}:${imageId}`;const mark=markAt(pointId,imageId);if(!writable()||!mark||reloading()||unresolved(key))return;
    s.marks=s.marks.filter(item=>item!==mark);paint();
    if(!mark.id)return;
    send(key,`${pointName(pointById(pointId))} mark removal`,{method:'DELETE',path:`/api/v1/gcp-correspondences/${enc(mark.id)}`},{endpoint:'markDelete',
      apply:()=>{if(live())s.marks=s.marks.filter(item=>item.id!==mark.id);},refused:()=>adoptServerMark(pointId,imageId)});
  }

  // ---------- painting ----------
  function paint(){if(closed)return;paintStatus();paintPoints();paintPhotos();paintMap();paintViewer();}
  function paintStatus(){
    const status=$('[data-ed-status]'),failed=[...s.writes.values()].filter(write=>write.state==='failed'),saving=[...s.writes.values()].some(write=>write.state==='saving');
    $('[data-ed-sources]').textContent=[...new Set(s.sets.map(set=>set.sourceFilename||set.displayName).filter(Boolean))].join(', ');
    if(s.loading){status.className='gcp-ed-status';status.textContent='Loading…';}
    else if(failed.length){status.className='gcp-ed-status bad';status.innerHTML=`${esc(plural(failed.length,'change'))} not saved <button type="button" data-ed-retry>Retry</button>`;}
    else if(saving){status.className='gcp-ed-status';status.textContent='Saving…';}
    else{const block=s.points.length?gcpStartBlock(gate()):'';status.className=`gcp-ed-status ${block?'bad':'ok'}`;status.textContent=!s.points.length?'':block?`${plural(s.points.filter(point=>point.included!==false&&!marksFor(point.id).length).length,'included point')} without marks`:gcpSummary(gate()).text;}
    $('[data-ed-save]').textContent=s.closing?'Saving…':'Save';
  }
  function pointRow(point){
    const marks=marksFor(point.id).length,included=point.included!==false,near=s.nearest.get(point.id),role=point.role==='checkpoint'?'checkpoint':'control';
    const markClass=!included?'':marks===0?'zero':marks<3?'low':'good',sets=s.sets.length>1?s.sets.find(set=>set.id===point.setId)?.displayName:'';
    const note=[esc(sets||''),near?.outside?'<span class="gcp-ed-out">outside photo area</span>':''].filter(Boolean).join(' · ');
    return`<li class="gcp-ed-pt${point.id===s.selected?' sel':''}${included?'':' off'}" data-ed-point="${esc(point.id)}"><span class="gcp-ed-glyph ${role}" aria-hidden="true"></span>
      <button type="button" class="gcp-ed-ptname" data-ed-select="${esc(point.id)}" aria-pressed="${point.id===s.selected}">${esc(pointName(point))}${note?`<small>${note}</small>`:''}</button>
      ${writable()?`<button type="button" class="gcp-ed-role ${role}" data-ed-role="${esc(point.id)}" aria-label="${esc(pointName(point))} role: ${role==='control'?'Control':'Checkpoint'}">${role==='control'?'Control':'Check'}</button>`:`<span class="gcp-ed-role ${role}">${role==='control'?'Control':'Check'}</span>`}
      <span class="gcp-ed-marks ${markClass}" title="${esc(plural(marks,'mark'))}">${marks}</span>
      <input type="checkbox" class="gcp-ed-switch" id="gcp-ed-inc-${esc(point.id)}" data-ed-include="${esc(point.id)}" ${included?'checked':''} ${writable()?'':'disabled'} aria-label="Include ${esc(pointName(point))}"></li>`;
  }
  // One switch per imported survey file (its set), one file or many: off excludes that file's included points, each through
  // its own Include change marked as the file's (the server keeps that in the point's inclusion record); on includes again
  // only the points the server reports as excluded by their file, also after a reload or reopen. Points excluded one by
  // one, and every role, stay as they were. Files with the same name are told apart.
  function fileSwitches(){
    if(!s.sets.length)return '';
    const names=new Map();
    return `<ul class="gcp-ed-files">${s.sets.map(set=>{const on=s.points.some(point=>point.setId===set.id&&point.included!==false),name=set.sourceFilename||set.displayName||'Survey file',seen=(names.get(name)||0)+1;names.set(name,seen);
      return `<li><label><input type="checkbox" class="gcp-ed-switch" data-ed-set-include="${esc(set.id)}" ${on?'checked':''} ${writable()?'':'disabled'}>${esc(name)}${seen>1?` (${seen})`:''}</label></li>`;}).join('')}</ul>`;
  }
  // A file action applies to every point it names or to none: with a point's Include or role change still saving or
  // unsaved, it waits (the switch shows the points as they are). The server answers a stale action with the point as is.
  function setFileIncluded(setId,on){
    const points=s.points.filter(point=>point.setId===setId);
    if(!writable()||reloading())return paint();
    const open=points.find(point=>[`include:${point.id}`,`role:${point.id}`].some(key=>{const entry=s.writes.get(key);return entry&&entry.state!=='done';}));
    if(open){s.notice=`${pointName(open)} has a change that is not saved yet. Save or retry it first.`;return paint();}
    if(!on){for(const point of points.filter(point=>point.included!==false))setInclude(point,false,'file');return;}
    for(const point of points.filter(point=>point.included===false&&point.excludedByFile===true))setInclude(point,true,'file');
  }
  function paintPoints(){
    const host=$('[data-ed-points]'),included=s.points.filter(point=>point.included!==false),excluded=s.points.filter(point=>point.included===false);
    $('[data-ed-point-count]').textContent=s.points.length?`${included.length} of ${s.points.length} included`:'';
    const problems=(s.notice?`<p class="gcp-ed-empty" role="status">${esc(s.notice)}</p>`:'')+s.problems.map(text=>`<p class="gcp-ed-problem" role="alert">${esc(text)}</p>`).join('');
    const unitsPrompt=s.unitsSource&&writable()?`<div class="gcp-ed-units" role="group" aria-label="Survey units"><p><b>${esc(imageName({relativePath:s.unitsSource.name}))}</b> doesn't state its units.</p><label for="gcp-ed-units">Coordinates in<select id="gcp-ed-units" data-ed-units-select><option value="">Choose units…</option><option value="m">Metres (m)</option><option value="ftUS">US survey feet (ftUS)</option></select></label><button type="button" class="gcp-ed-ghost" data-ed-units-import>Import points</button><p class="gcp-ed-note" data-ed-units-note></p></div>`:'';
    const draft=s.importDraft,importer=writable()?`<details class="gcp-ed-import"${draft?' open':''}><summary>Import a points file</summary><form data-ed-import-form><label for="gcp-ed-import-file">File<input id="gcp-ed-import-file" type="file" name="file" accept=".csv,.geojson,.json" required></label>
      <label for="gcp-ed-import-format">Format<select id="gcp-ed-import-format" name="format"><option value="emlid-all-columns-v1">Emlid CSV</option><option value="generic-csv-v1">Generic CSV</option><option value="generic-geojson-v1">GeoJSON</option></select></label>
      <label for="gcp-ed-import-units" data-ed-import-units ${draft?.needsUnits?'':'hidden'}>Coordinates in<select id="gcp-ed-import-units" name="linearUnit"><option value="">Choose units…</option><option value="m">Metres (m)</option><option value="ftUS">US survey feet (ftUS)</option></select></label>
      <button type="submit" class="gcp-ed-ghost">${draft?.preview?'Import':'Check file'}</button><p class="gcp-ed-note" data-ed-import-note>${draft?.preview?esc(`${plural(draft.preview.pointCount,'point')}: ${plural(draft.preview.controlCount??draft.preview.pointCount,'control')}, ${plural(draft.preview.checkpointCount||0,'checkpoint')} · ${draft.preview.provenance?.coordinateSystem||'coordinate system not stated'}`):esc(draft?.note||s.importMessage||'')}</p></form></details>`:'';
    let body;
    if(s.loading&&!s.points.length)body='<p class="gcp-ed-empty">Loading points…</p>';
    else if(s.error)body=`<p class="gcp-ed-empty" role="alert">${esc(s.error)} <button type="button" class="gcp-ed-link" data-ed-reload>Try again</button></p>`;
    else if(!s.points.length)body=`<p class="gcp-ed-empty">${s.unitsSource?'':'No survey points yet.'}</p>`;
    else body=fileSwitches()+`<ul class="gcp-ed-ptlist">${[['Included',included],['Excluded',excluded]].map(([label,list])=>list.length?`<li class="gcp-ed-grp">${label} · ${list.length}</li>${list.map(pointRow).join('')}`:'').join('')}</ul>`;
    const focus=doc.activeElement&&dialog.contains(doc.activeElement)?doc.activeElement.getAttribute('data-ed-select')||doc.activeElement.getAttribute('data-ed-role')||doc.activeElement.id:null;
    host.innerHTML=problems+unitsPrompt+body+importer;
    if(focus)(host.querySelector(`[data-ed-select="${CSS.escape(focus)}"]`)||host.querySelector(`[data-ed-role="${CSS.escape(focus)}"]`)||doc.getElementById(focus))?.focus();
  }
  const thumbs=new Map(),thumbQueue=[];let thumbActive=0;
  // A thumbnail is drawn (and its photo fetched) only once it is within a screen of the view, so a radius with thousands
  // of photos stays quick. Checked on paint, scroll and resize.
  let thumbWaiting=[];
  function showNearThumbs(){
    if(!thumbWaiting.length)return;const reach=(globalThis.innerHeight||800)+300;
    thumbWaiting=thumbWaiting.filter(([canvas,image])=>{if(!canvas.isConnected)return false;const r=canvas.getBoundingClientRect();
      if(!r.width||r.bottom<-300||r.top>reach)return true;drawThumb(canvas,image);return false;});
  }
  function watchThumbs(host,list){
    const byId=new Map(list.map(image=>[image.id,image]));
    thumbWaiting=[...host.querySelectorAll('[data-ed-thumb]')].map(canvas=>[canvas,byId.get(canvas.dataset.edThumb)]).filter(([,image])=>image);
    showNearThumbs();requestAnimationFrame(showNearThumbs);
  }
  function paintPhotos(){
    const point=pointById(s.selected),host=$('[data-ed-photos]');
    $('[data-ed-thumbs-retry]').hidden=true;
    $('[data-ed-photo-title]').innerHTML=point?`Photos near ${esc(pointName(point))} <span class="gcp-ed-count">${visible().length}</span>`:'Photos';
    dialog.querySelectorAll('[data-ed-radius]').forEach(button=>button.setAttribute('aria-pressed',String(Math.abs(gcpRadiusMeters(button.dataset.edRadius,units)-s.radiusM)<1e-6)));
    const custom=$('[data-ed-radius-custom]');if(doc.activeElement!==custom)custom.value=String(gcpRadiusValue(s.radiusM,units));
    $('[data-ed-next]').disabled=!s.points.some(item=>item.included!==false);
    if(!point){host.innerHTML=`<p class="gcp-ed-empty">${s.loading?'':'Select a point.'}</p>`;return;}
    const near=s.nearest.get(point.id);
    const list=visible(),photos=()=>list.map(image=>{const mark=markAt(point.id,image.id);return`<button type="button" class="gcp-ed-photo${mark?' marked':''}" data-ed-photo="${esc(image.id)}"><canvas width="240" height="180" data-ed-thumb="${esc(image.id)}"></canvas><span class="gcp-ed-photo-row"><span class="gcp-ed-photo-name">${esc(imageName(image))}</span><span class="gcp-ed-photo-d">${image.unranked?'no GPS or far':esc(formatGcpDistance(image.distanceM,units))}</span></span>${mark?'<span class="gcp-ed-badge">Marked</span>':''}</button>`;}).join('');
    if(s.imagesError){host.innerHTML=`<p class="gcp-ed-empty" role="alert">${esc(s.imagesError)} <button type="button" class="gcp-ed-link" data-ed-images-retry>Try again</button></p>${photos()}`;watchThumbs(host,list);paintThumbRetry();return;}
    if(s.imagesFor!==point.id){host.innerHTML=`<p class="gcp-ed-empty">Loading photos…</p>${photos()}`;if(list.length){watchThumbs(host,list);paintThumbRetry();}return;}
    if(!list.length&&!s.images.length){host.innerHTML='<p class="gcp-ed-empty">No photos with GPS positions.</p>';return;}
    if(near?.outside&&!list.length){host.innerHTML=`<p class="gcp-ed-empty">${esc(pointName(point))} is outside the photo area (nearest photo ${esc(formatGcpDistance(s.images[0].distanceM,units))}).${writable()&&point.included!==false?` <button type="button" class="gcp-ed-link" data-ed-exclude="${esc(point.id)}">Exclude</button>`:''}</p>`;return;}
    if(!list.length){const step=units==='metric'?1:5,next=Math.ceil(gcpRadiusValue(s.images[0].distanceM,units)/step)*step;
      host.innerHTML=`<p class="gcp-ed-empty">No photos within ${esc(formatGcpDistance(s.radiusM,units))} (nearest ${esc(formatGcpDistance(s.images[0].distanceM,units))}). <button type="button" class="gcp-ed-link" data-ed-widen="${next}">Show ${next} ${unit}</button></p>`;return;}
    host.innerHTML=photos();
    watchThumbs(host,list);paintThumbRetry();
  }
  // Thumbnails decode the private photo once, three at a time, and keep a small copy. Only photos still on screen are
  // fetched; a thumbnail shows that it is loading, and one that failed is tried again (three times, further apart each
  // time). After that, Retry thumbnails sends the ones still not loaded through the same queue.
  function thumbNote(canvas,text){const g=canvas.getContext('2d');g.fillStyle='#202428';g.fillRect(0,0,canvas.width,canvas.height);
    g.fillStyle='#9aa1a8';g.font='600 18px system-ui,sans-serif';g.textAlign='center';g.textBaseline='middle';g.fillText(text,canvas.width/2,canvas.height/2);}
  function drawThumb(canvas,image){
    const cached=thumbs.get(image.id);
    if(cached?.canvas){const g=canvas.getContext('2d');g.drawImage(cached.canvas,0,0,canvas.width,canvas.height);const mark=markAt(s.selected,image.id);if(mark)crosshair(g,mark.pixelX/cached.width*canvas.width,mark.pixelY/cached.height*canvas.height,9);return;}
    if(cached?.failed){thumbNote(canvas,cached.tries<3?'Not loaded · retrying':'Not loaded');paintThumbRetry();if(Date.now()>=cached.retryAt){thumbs.set(image.id,{loading:true,tries:cached.tries});thumbQueue.push(image);pumpThumbs();}return;}
    thumbNote(canvas,'Loading…');if(!cached){thumbs.set(image.id,{loading:true,tries:0});thumbQueue.push(image);pumpThumbs();}
  }
  const exhausted=id=>{const cached=thumbs.get(id);return Boolean(cached?.failed&&cached.tries>=3);};
  function paintThumbRetry(){$('[data-ed-thumbs-retry]').hidden=![...dialog.querySelectorAll('[data-ed-thumb]')].some(canvas=>exhausted(canvas.dataset.edThumb));}
  function retryThumbs(){const list=visible();
    dialog.querySelectorAll('[data-ed-thumb]').forEach(canvas=>{const id=canvas.dataset.edThumb,image=list.find(item=>item.id===id);if(image&&exhausted(id)){thumbs.get(id).retryAt=0;drawThumb(canvas,image);}});paintThumbRetry();}
  const onScreen=id=>Boolean(dialog.querySelector(`[data-ed-thumb="${CSS.escape(id)}"]`));
  function pumpThumbs(){
    while(thumbActive<3&&thumbQueue.length){const image=thumbQueue.shift();
      // A photo no longer shown is dropped from the queue; drawing it again queues it again.
      if(!onScreen(image.id)){if(thumbs.get(image.id)?.loading)thumbs.delete(image.id);continue;}
      thumbActive++;const tries=thumbs.get(image.id)?.tries||0;
      (async()=>{try{const blob=await fetchImage(image.id,{signal,beforeDispatch:guard(false)}),bitmap=await createImageBitmap(blob),small=doc.createElement('canvas');small.width=320;small.height=Math.max(1,Math.round(320*bitmap.height/bitmap.width));small.getContext('2d').drawImage(bitmap,0,0,small.width,small.height);const width=bitmap.width,height=bitmap.height;bitmap.close();if(!live())return;thumbs.set(image.id,{canvas:small,width,height});}
      catch{if(!live())return;const next=tries+1;thumbs.set(image.id,{failed:true,tries:next,retryAt:next<3?Date.now()+2000*next*next:Date.now()+30000});
        if(next<3)setTimeout(()=>{if(live())dialog.querySelectorAll(`[data-ed-thumb="${CSS.escape(image.id)}"]`).forEach(canvas=>drawThumb(canvas,image));},2000*next*next+50);}
      finally{thumbActive--;if(live()){dialog.querySelectorAll(`[data-ed-thumb="${CSS.escape(image.id)}"]`).forEach(canvas=>drawThumb(canvas,image));pumpThumbs();}}})();}
  }

  function crosshair(g,x,y,r){g.save();for(const [width,color] of [[3,'rgba(0,0,0,.65)'],[1.6,'#ff7a35']]){g.lineWidth=width;g.strokeStyle=color;g.beginPath();g.arc(x,y,r,0,Math.PI*2);g.moveTo(x-r-5,y);g.lineTo(x-r*.4,y);g.moveTo(x+r*.4,y);g.lineTo(x+r+5,y);g.moveTo(x,y-r-5);g.lineTo(x,y-r*.4);g.moveTo(x,y+r*.4);g.lineTo(x,y+r+5);g.stroke();}g.restore();}
  // The map is Leaflet over the Viewer's satellite imagery (the same layer as New task's photo preview): drag, wheel and
  // pinch to move, +/- and Fit all, and a scale bar in the editor's units. Points and camera positions are small HTML
  // markers carrying the same data attributes the rest of the editor uses, so a click selects or opens exactly as before.
  const mapState={L:null,map:null,layer:null,framedFor:null,final:false,moved:false,auto:false,failed:false};
  const mapReady=import('leaflet').then(async module=>{
    if(closed)return null;const L=module.default||module;await import('leaflet/dist/leaflet.css');if(closed)return null;
    const map=L.map($('[data-ed-map]'),{zoomControl:false,attributionControl:true,zoomSnap:.25,maxZoom:22}).setView([0,0],2);
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',{crossOrigin:'anonymous',maxZoom:22,maxNativeZoom:19,
      attribution:'Tiles © Esri — Sources: Esri, Maxar, Earthstar Geographics, and the GIS User Community'}).addTo(map);
    L.control.zoom({position:'topright'}).addTo(map);
    const Fit=L.Control.extend({onAdd(){const button=doc.createElement('button');button.type='button';button.className='gcp-ed-fitall';button.textContent='Fit all';button.setAttribute('data-ed-map-fit','');
      L.DomEvent.disableClickPropagation(button);button.addEventListener('click',()=>{fitAll();mapState.moved=true;});return button;}});
    new Fit({position:'topright'}).addTo(map);
    L.control.scale({position:'bottomleft',metric:units==='metric',imperial:units!=='metric'}).addTo(map);
    // Any move the editor did not make itself (drag, wheel, pinch, +/-) is the user's; framing never overrides it.
    map.on('movestart zoomstart',()=>{if(!mapState.auto)mapState.moved=true;});
    Object.assign(mapState,{L,map,layer:L.layerGroup().addTo(map)});paintMap();return L;
  }).catch(()=>{mapState.failed=true;if(!closed)paintMap();return null;});
  function mapPoints(){return s.points.filter(item=>Number.isFinite(item.latitude)&&Number.isFinite(item.longitude));}
  // Every imported point, the selected point's photos and its radius ring, with padding.
  function fitAll(){const {L,map}=mapState;if(!map)return;const point=pointById(s.selected);
    const cameras=point&&s.imagesFor===point.id?s.images.filter(image=>Number.isFinite(image.latitude)&&Number.isFinite(image.longitude)):[];
    const list=[...mapPoints(),...cameras].map(item=>[item.latitude,item.longitude]);let box=list.length?L.latLngBounds(list):null;
    if(point&&Number.isFinite(point.latitude)&&Number.isFinite(point.longitude)){const ring=L.latLng(point.latitude,point.longitude).toBounds(s.radiusM*2);box=box?box.extend(ring):ring;}
    if(box)frameTo(box,{padding:[40,40],maxZoom:21});}
  function frameTo(box,options){mapState.auto=true;try{mapState.map.fitBounds(box,{...options,animate:false});}finally{mapState.auto=false;}}
  function paintMap(){
    const host=$('[data-ed-map]'),info=$('[data-ed-map-info]'),point=pointById(s.selected);
    info.innerHTML=point?`<b>${esc(pointName(point))}</b><span>${esc(point.latitude.toFixed(7))}, ${esc(point.longitude.toFixed(7))}</span><span>Z ${esc(gcpHeight(point.elevationM,units))}</span>`:mapState.failed?'<span>Map unavailable.</span>':'';
    const {L,map,layer}=mapState;if(!map)return;map.invalidateSize();layer.clearLayers();
    host.dataset.radiusM=point?String(+s.radiusM.toFixed(2)):'';
    const cameras=point&&s.imagesFor===point.id?s.images.filter(image=>Number.isFinite(image.latitude)&&Number.isFinite(image.longitude)):[];
    const inRadius=new Set(point?visible().map(item=>item.id):[]),marked=new Set(point?marksFor(point.id).map(mark=>mark.imageFileId):[]);
    if(point)L.circle([point.latitude,point.longitude],{radius:s.radiusM,className:'gcp-ed-ring',interactive:false}).addTo(layer);
    for(const image of cameras){const state=marked.has(image.id)?' mk':inRadius.has(image.id)?' on':'';
      L.marker([image.latitude,image.longitude],{keyboard:false,title:imageName(image),icon:L.divIcon({className:'gcp-ed-mk',iconSize:[12,12],iconAnchor:[6,6],
        html:`<span class="gcp-ed-cam${state}" data-ed-cam="${esc(image.id)}"></span>`})}).addTo(layer);}
    for(const item of [...mapPoints()].sort((a,b)=>(a.id===s.selected)-(b.id===s.selected))){
      const role=item.role==='checkpoint'?'checkpoint':'control',shape=role==='control'?'M10 1L19 17H1Z':'M10 1L19 10L10 19L1 10Z';
      L.marker([item.latitude,item.longitude],{keyboard:false,zIndexOffset:item.id===s.selected?2000:1000,icon:L.divIcon({className:'gcp-ed-mk',iconSize:[20,20],iconAnchor:[10,10],
        html:`<span class="gcp-ed-mpt ${role}${item.included===false?' off':''}${item.id===s.selected?' sel':''}" data-ed-map-point="${esc(item.id)}"><svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="${shape}"/></svg><b>${esc(pointName(item))}</b></span>`})}).addTo(layer);}
    // A newly selected point frames everything (Fit all) at once, and again once its photos arrive, unless the user has
    // moved the map or pressed Fit all meanwhile. After that the view is the user's.
    if(point&&mapState.framedFor!==point.id){Object.assign(mapState,{framedFor:point.id,final:false,moved:false});fitAll();}
    if(point&&!mapState.final&&s.imagesFor===point.id){mapState.final=true;if(!mapState.moved)fitAll();}
    else if(!point&&mapState.framedFor===null&&mapPoints().length){fitAll();mapState.framedFor='';}
  }

  // ---------- photo viewer ----------
  const viewer={list:[],index:0,url:null,generation:0,k:1,tx:0,ty:0,width:0,height:0,drag:null,loading:false,error:''};
  const stage=$('[data-ed-stage]'),img=$('[data-ed-vimg]'),vmark=$('[data-ed-vmark]');
  function openViewer(list,index){viewer.list=list;viewer.index=index;$('[data-ed-viewer]').hidden=false;void showPhoto();$('[data-ed-vdone]').focus();}
  function closeViewer(){viewer.generation++;$('[data-ed-viewer]').hidden=true;if(viewer.url){URL.revokeObjectURL(viewer.url);viewer.url=null;}img.removeAttribute('src');paint();dialog.querySelector(`[data-ed-photo="${CSS.escape(viewer.list[viewer.index]?.id||'')}"]`)?.focus();}
  async function showPhoto(){
    const image=viewer.list[viewer.index],generation=++viewer.generation;if(!image)return;
    if(viewer.url){URL.revokeObjectURL(viewer.url);viewer.url=null;}img.removeAttribute('src');viewer.loading=true;viewer.error='';paintViewer();
    try{const blob=await fetchImage(image.id,{signal,beforeDispatch:guard(false)});if(!live()||generation!==viewer.generation)return;viewer.url=URL.createObjectURL(blob);img.src=viewer.url;await img.decode();if(!live()||generation!==viewer.generation)return;
      viewer.width=img.naturalWidth;viewer.height=img.naturalHeight;viewer.loading=false;fit();}
    catch(error){if(!live()||generation!==viewer.generation)return;viewer.loading=false;viewer.error=error.message||'The photo could not be loaded.';}
    paintViewer();
  }
  function fit(){const W=stage.clientWidth,H=stage.clientHeight;if(!viewer.width||!W||!H)return;viewer.k=Math.min(W/viewer.width,H/viewer.height)*.96;viewer.tx=(W-viewer.width*viewer.k)/2;viewer.ty=(H-viewer.height*viewer.k)/2;}
  function zoom(factor,at){const W=stage.clientWidth,H=stage.clientHeight;at??={x:W/2,y:H/2};const ix=(at.x-viewer.tx)/viewer.k,iy=(at.y-viewer.ty)/viewer.k;
    const fitK=Math.min(W/Math.max(1,viewer.width),H/Math.max(1,viewer.height));viewer.k=Math.min(Math.max(viewer.k*factor,fitK*.5),fitK*60);viewer.tx=at.x-ix*viewer.k;viewer.ty=at.y-iy*viewer.k;paintViewer();}
  // The session can be replaced or narrowed while the editor is open: close on loss, go read-only on a downgrade.
  const watch=setInterval(()=>{if(closed)return;if(!isCurrent())return finish(false);const now=writable();if(now!==lastWritable){lastWritable=now;paint();}if(s.checkpoints?.reportStatus==='awaiting_output'&&Date.now()-reportReadAt>=5000)readReport();},1000);
  function paintViewer(){
    if($('[data-ed-viewer]').hidden)return;dialog.querySelectorAll('[data-ed-write]').forEach(element=>element.hidden=!writable());
    $('[data-ed-vhint]').textContent=writable()?'Click the target to place the mark · drag to pan · scroll to zoom · ← → photos':'Drag to pan · scroll to zoom · ← → photos';const image=viewer.list[viewer.index],point=pointById(s.selected),mark=image&&point?markAt(point.id,image.id):null;
    $('[data-ed-vname]').textContent=image?`${imageName(image)}  ${viewer.index+1}/${viewer.list.length}`:'';$('[data-ed-vpoint]').textContent=point?pointName(point):'';
    $('[data-ed-vprev]').disabled=viewer.index<=0;$('[data-ed-vnext]').disabled=viewer.index>=viewer.list.length-1;
    const remove=$('[data-ed-vremove]');if(remove)remove.disabled=!mark||s.writes.get(`mark:${point.id}:${image.id}`)?.state==='saving';
    $('[data-ed-vstate]').textContent=viewer.loading?'Loading photo…':viewer.error;img.hidden=viewer.loading||Boolean(viewer.error);
    img.style.transform=`translate(${viewer.tx}px,${viewer.ty}px) scale(${viewer.k})`;img.style.imageRendering=viewer.k>3?'pixelated':'auto';
    const write=image&&point?s.writes.get(`mark:${point.id}:${image.id}`):null;
    $('[data-ed-vcoord]').textContent=mark?`x ${Math.round(mark.pixelX)}  y ${Math.round(mark.pixelY)} px${write?.state==='saving'?' · saving…':write?.state==='failed'?' · not saved':''}`:'No mark yet';
    vmark.hidden=!mark||viewer.loading||Boolean(viewer.error);if(mark){vmark.style.left=`${viewer.tx+mark.pixelX*viewer.k}px`;vmark.style.top=`${viewer.ty+mark.pixelY*viewer.k}px`;}
  }
  const local=event=>{const rect=stage.getBoundingClientRect();return{x:event.clientX-rect.left,y:event.clientY-rect.top};};
  stage.addEventListener('pointerdown',event=>{if(event.button!==0)return;viewer.drag={x:event.clientX,y:event.clientY,tx:viewer.tx,ty:viewer.ty,moved:false};try{stage.setPointerCapture(event.pointerId);}catch{}});
  stage.addEventListener('pointermove',event=>{const drag=viewer.drag;if(!drag)return;const dx=event.clientX-drag.x,dy=event.clientY-drag.y;if(Math.hypot(dx,dy)>4)drag.moved=true;if(drag.moved){viewer.tx=drag.tx+dx;viewer.ty=drag.ty+dy;stage.classList.add('panning');paintViewer();}});
  stage.addEventListener('pointerup',event=>{const drag=viewer.drag;viewer.drag=null;stage.classList.remove('panning');if(!drag||drag.moved||!writable()||viewer.loading||viewer.error||!viewer.width)return;
    const at=local(event),x=(at.x-viewer.tx)/viewer.k,y=(at.y-viewer.ty)/viewer.k;if(x<0||y<0||x>viewer.width||y>viewer.height)return;
    const image=viewer.list[viewer.index];placeMark(s.selected,image,Math.round(x*100)/100,Math.round(y*100)/100);
    if($('[data-ed-auto]')?.checked&&viewer.index<viewer.list.length-1){const index=viewer.index;setTimeout(()=>{if(live()&&viewer.index===index&&!$('[data-ed-viewer]').hidden){viewer.index++;void showPhoto();}},250);}});
  stage.addEventListener('wheel',event=>{event.preventDefault();zoom(Math.exp(-event.deltaY*.0015),local(event));},{passive:false});
  const step=delta=>{const next=viewer.index+delta;if(next<0||next>=viewer.list.length)return;viewer.index=next;void showPhoto();};
  $('[data-ed-vprev]').onclick=()=>step(-1);$('[data-ed-vnext]').onclick=()=>step(1);$('[data-ed-vdone]').onclick=closeViewer;
  $('[data-ed-vin]').onclick=()=>zoom(1.6);$('[data-ed-vout]').onclick=()=>zoom(1/1.6);$('[data-ed-vfit]').onclick=()=>{fit();paintViewer();};
  $('[data-ed-vremove]')?.addEventListener('click',()=>{const image=viewer.list[viewer.index];if(image)removeMark(s.selected,image.id);});

  // ---------- leaving ----------
  function finish(saved){if(closed)return;closed=true;
    // Leaflet may still have a drag-inertia pan (next frame) or a zoom animation end (250 ms) queued; removing the map
    // before they run makes them throw, so stop it and remove it once they have passed.
    const map=mapState.map;mapState.map=null;if(map){map.stop();requestAnimationFrame(()=>setTimeout(()=>map.remove(),300));}clearInterval(watch);thumbWaiting=[];globalThis.removeEventListener?.('resize',showNearThumbs);doc.removeEventListener('keydown',onKey);controller.abort();viewer.generation++;img.removeAttribute('src');if(viewer.url){URL.revokeObjectURL(viewer.url);viewer.url=null;}thumbs.clear();thumbQueue.length=0;dialog.querySelectorAll('canvas').forEach(canvas=>{canvas.width=0;canvas.height=0;});const summary=gcpSummary(gate());if(dialog.open)dialog.close();dialog.remove();onClose({saved,summary,block:gcpStartBlock(gate()),warning:gcpStartWarning(gate())});}
  function askLeave(){const failed=[...s.writes.values()].filter(write=>write.state==='failed').length,saving=[...s.writes.values()].filter(write=>write.state==='saving').length;
    $('[data-ed-leave-text]').textContent=failed?`${plural(failed,'change')} could not be saved. Leave anyway?`:`${plural(saving,'change')} ${saving===1?'is':'are'} still saving. Leave anyway?`;
    $('[data-ed-leave]').hidden=false;$('[data-ed-stay]').focus();}
  function cancel(){if(!$('[data-ed-viewer]').hidden)return closeViewer();if(unsaved())return askLeave();finish(false);}
  function save(){if(s.loading||s.error){s.notice=s.loading?'Wait until the points finish loading.':'The points could not be read. Try again before saving.';paint();return;}if([...s.writes.values()].some(write=>write.state==='failed'))return askLeave();if(unsaved()){s.closing=true;paintStatus();return;}finish(true);}

  // ---------- events ----------
  // Chrome may close a modal dialog on a repeated Escape without a cancelable event; finish cleanly either way.
  dialog.addEventListener('close',()=>{if(!closed)finish(false);});
  dialog.addEventListener('cancel',event=>{event.preventDefault();cancel();});
  $('[data-ed-cancel]').onclick=cancel;$('[data-ed-save]').onclick=save;
  $('[data-ed-stay]').onclick=()=>{$('[data-ed-leave]').hidden=true;s.closing=false;paintStatus();};
  $('[data-ed-leave-go]').onclick=()=>finish(false);
  // Photo keys work wherever focus is while the photo is open (a click on the photo does not focus anything).
  const onKey=event=>{if(closed||$('[data-ed-viewer]').hidden||event.target.matches?.('input,select,textarea'))return;
    if(event.key==='ArrowLeft')step(-1);else if(event.key==='ArrowRight')step(1);else if(event.key==='+'||event.key==='=')zoom(1.6);else if(event.key==='-')zoom(1/1.6);
    else if((event.key==='Delete'||event.key==='Backspace')&&writable()){const image=viewer.list[viewer.index];if(image)removeMark(s.selected,image.id);}else return;event.preventDefault();};
  doc.addEventListener('keydown',onKey);
  dialog.addEventListener('click',event=>{
    const target=event.target.closest('button,[data-ed-cam],[data-ed-map-point]');if(!target||!dialog.contains(target))return;const data=target.dataset;
    if(data.edSelect||data.edMapPoint){const id=data.edSelect||data.edMapPoint;if(id!==s.selected){s.selected=id;paint();void loadImages();}return;}
    if(data.edRole){const point=pointById(data.edRole);if(point)setRole(point,point.role==='checkpoint'?'control':'checkpoint');return;}
    if(data.edRadius){setRadius(gcpRadiusMeters(data.edRadius,units));return;}
    if(data.edWiden){setRadius(gcpRadiusMeters(data.edWiden,units));return;}
    if(data.edExclude){const point=pointById(data.edExclude);if(point)setInclude(point,false);return;}
    if(data.edPhoto){const list=visible();openViewer(list,Math.max(0,list.findIndex(image=>image.id===data.edPhoto)));return;}
    if(data.edCam){const list=visible(),index=list.findIndex(image=>image.id===data.edCam);if(index>=0)openViewer(list,index);else{const image=s.images.find(item=>item.id===data.edCam);if(image)openViewer([image],0);}return;}
    if(target.matches('[data-ed-next]')){const list=s.points.filter(point=>point.included!==false);if(!list.length)return;const index=list.findIndex(point=>point.id===s.selected);s.selected=list[(index+1)%list.length].id;paint();void loadImages();return;}
    if(target.matches('[data-ed-retry]')){if(reloading())return;for(const entry of s.writes.values())if(entry.state==='failed')void attempt(entry);return;}
    if(target.matches('[data-ed-reload]')){if(!reloading()&&!editsOpen())void load();return;}
    if(target.matches('[data-ed-images-retry]')){void loadImages();return;}
    if(target.matches('[data-ed-thumbs-retry]')){retryThumbs();return;}
    if(target.matches('[data-ed-units-import]'))void importWithUnits();
  });
  dialog.addEventListener('change',event=>{
    const include=event.target.closest('[data-ed-include]');if(include){const point=pointById(include.dataset.edInclude);if(point)setInclude(point,include.checked);}
    const file=event.target.closest('[data-ed-set-include]');if(file)setFileIncluded(file.dataset.edSetInclude,file.checked);
    if(event.target.matches('[data-ed-import-form] input[type=file],[data-ed-import-form] select[name=format]')){s.importDraft=null;}
  });
  $('[data-ed-radius-custom]').addEventListener('input',event=>{try{const radiusM=gcpRadiusMeters(event.target.value,units);event.target.removeAttribute('aria-invalid');setRadius(radiusM);}catch{event.target.setAttribute('aria-invalid','true');}});
  dialog.addEventListener('scroll',showNearThumbs,{capture:true,passive:true});globalThis.addEventListener?.('resize',showNearThumbs);
  dialog.addEventListener('submit',event=>{if(event.target.matches('[data-ed-import-form]')){event.preventDefault();void importFile(event.target);}});

  // ---------- imports that need a person ----------
  async function importWithUnits(){
    const linearUnit=$('[data-ed-units-select]')?.value,note=$('[data-ed-units-note]'),source=s.unitsSource;if(!source)return;
    if(!linearUnit){note.textContent='Choose the units first.';return;}
    if(editsOpen(text=>{note.textContent=text;}))return;
    note.textContent='Checking…';
    try{const declarations={linearUnit},preview=await call(`${base}/gcp-sets/import-source-preview`,{method:'POST',headers:{'X-Viewer-GCP-Frame':'1'},body:{fileId:source.fileId,declarations}});
      if(!live())return;await trackedImport(`import:${source.fileId}:${linearUnit}`,`${imageName({relativePath:source.name})} import`,{endpoint:'importSource',reload:'sources',dispatch:key=>call(`${base}/gcp-sets/import-source`,{method:'POST',headers:{'Idempotency-Key':key},body:{fileId:source.fileId,declarations,confirmationToken:preview.confirmationToken}})});
      if(!live())return;s.unitsSource=null;paint();}
    catch(error){if(live()&&$('[data-ed-units-note]'))$('[data-ed-units-note]').textContent=error.message;}
  }
  async function importFile(form){
    const file=form.elements.file.files[0],format=form.elements.format.value,linearUnit=form.elements.linearUnit.value;
    // Kept in state, so a repaint of the form while importing still shows it.
    const say=text=>{s.importMessage=text;const note=dialog.querySelector('[data-ed-import-note]')||form.querySelector?.('[data-ed-import-note]');if(note)note.textContent=text;};
    if(!file)return say('Choose a file.');
    if(s.loading)return say('Wait until the points finish loading.');
    if(editsOpen(say))return;
    const outstanding=[...s.writes.values()].find(entry=>entry.key.startsWith('file:')&&entry.state!=='done');
    if(outstanding)return say(`${outstanding.label} is not settled yet. Retry it before importing another file.`);
    try{
      const content=await file.text(),draft=s.importDraft;
      if(draft?.preview&&draft.fileName===file.name&&draft.format===format&&draft.content===content){
        try{await trackedImport(`file:${draft.key}`,`${file.name} import`,{endpoint:'importFile',reload:true,dispatch:key=>call(`${base}/gcp-sets/import`,{method:'POST',headers:{'Idempotency-Key':key},body:{displayName:file.name.slice(0,160),format,fileName:file.name.slice(0,240),content,...(draft.declarations?{declarations:draft.declarations}:{}),confirmationToken:draft.preview.confirmationToken}})});}
        catch(error){if(error.settled&&live())s.importDraft=null;throw error;}
        if(!live())return;s.importDraft=null;s.importMessage='';paint();return;}
      const declarations=linearUnit?{linearUnit}:undefined;say('Checking…');
      try{const preview=await call(`${base}/gcp-sets/import-preview`,{method:'POST',body:{format,content,...(declarations?{declarations}:{})}});if(!live())return;s.importDraft={fileName:file.name,format,content,declarations,preview,key:crypto.randomUUID()};}
      catch(error){if(!live())return;if(format==='emlid-all-columns-v1'&&!declarations&&/units/i.test(error.message)){s.importDraft={fileName:file.name,format,content,needsUnits:true,note:'This file does not state its units. Choose them, then check again.'};}else throw error;}
      paintPoints();
      // The repaint replaced the form, so keep the chosen file on the new one.
      const fresh=dialog.querySelector('[data-ed-import-form]');if(fresh){const transfer=new DataTransfer();transfer.items.add(file);fresh.elements.file.files=transfer.files;fresh.elements.format.value=format;if(linearUnit)fresh.elements.linearUnit.value=linearUnit;}
    }catch(error){if(live())say(error.message);}
  }

  void load();
  return {dispose:()=>finish(false),get open(){return !closed;},get unsaved(){return unsaved();},get saving(){return [...s.writes.values()].some(write=>write.state==='saving');},get failed(){return [...s.writes.values()].some(write=>write.state==='failed');}};
}
