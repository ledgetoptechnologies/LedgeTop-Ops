import {TASK_PHOTO_ACCEPT,inspectTaskPhotos,prepareTaskPhotos,serverImportText,uploadTaskPhotos} from './workspace-task-upload.mjs';
import {providerSubmissionState,selectSubmissionProvider} from './server/providerSelection.mjs';
import {mountPhotoMap} from './workspace-task-photo-map.mjs';
import {preparationOperation} from './workspace-operation-progress.mjs';
import {mountTaskOptions} from './workspace-task-options.mjs';
import {presetOptionGroups,presetSaveRequest} from './workspace-preset-request.mjs';
import {mountGcpEditor} from './workspace-gcp-editor.mjs';
import {attachedSurveyFile,gcpStartBlock,gcpStartWarning,gcpSummary,readGcpStartState,settledRefusal} from './workspace-gcp-start.mjs';
import './workspace-task-workflow.css';

const escape=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
export function defaultTaskName(project,date=new Date()){
  return `${project.displayName} - ${date.getMonth()+1}/${date.getDate()}/${date.getFullYear()}`.slice(0,240);
}

// A browser-owned controller. In background mode, closing hides the dialog
// while submission continues; explicit disposal still aborts local work.
// Accepted durable copy/finalization operations are never silently cancelled.
// duplicate ({sourceTaskId,displayName,datasetId,folderId,providerId,presetId,options}) pre-fills the form from another
// task: the same source photos (fixed, not copied), node, preset and one-time options. Nothing is created until the user
// starts it; the submission names the original so the server can check and audit the copy.
export function mountNewTask({photoCheckPolls=900,container,dialog,project,providers=[],presets=[],datasets=[],api,token,fetcher=fetch,onComplete=()=>{},onDispose=()=>{},onPresetsChange=()=>{},canUpload=true,canImport=true,canManagePresets=false,canGcp=false,gcpImage=null,gcpSession=()=>'session',gcpCanWrite=()=>true,units='imperial',allowBackground=false,duplicate=null}){
  const controller=new AbortController(),{signal}=controller;
  dialog.classList.add('new-task-modal');
  let source=duplicate?'existing':'pc',files=[],selectedPaths=new Set(),busy=false,datasetId='',currentProviders=providers,submissionId=crypto.randomUUID(),pendingSource=null,sourceGeneration=0;
  let prepared=null,browseGeneration=0,sourceOperation=null,submissionFingerprint='',pendingPhotoResume=null;
  const ready=datasets.filter(item=>item.projectId===project.id&&item.status==='finalized'&&(!duplicate||item.id===duplicate.datasetId));
  // A new task starts on the saved default preset, once, when the node can run it; a duplicate keeps its original preset.
  let pendingProvider=duplicate?.providerId||'',pendingPreset=duplicate?.presetId||'',defaultPreset=duplicate?'':presets.find(item=>item.isDefault)?.id||'';
  container.insertAdjacentHTML('beforeend',`<form class="manage-form new-task-form">
    <label>Task name<input name="taskDisplayName" required maxlength="240" value="${escape(duplicate?duplicate.displayName:defaultTaskName(project))}"></label>
    <fieldset><legend>Photos</legend><div class="row-actions task-source-actions"${duplicate?' hidden':''}>
      ${canUpload?'<button type="button" data-source="pc">Choose files</button><button type="button" data-choose-folder>Choose folder</button>':''}
      ${canImport?'<button type="button" data-source="server">Select from server storage</button>':''}
      ${ready.length?'<button type="button" data-source="existing">Use saved source</button>':''}
    </div>
    <section data-source-panel="pc"${duplicate?' hidden':''}><input data-files type="file" multiple accept="${escape(TASK_PHOTO_ACCEPT)}" hidden><input data-folder type="file" multiple webkitdirectory hidden><p class="form-note">Choose individual photos or a folder including its subfolders. Originals stay unchanged.</p></section>
    <section data-source-panel="server" hidden><div data-server-browser aria-live="polite"></div><p class="form-note">Select photos or folders from the import mount, including raw/. Selected folders include all nested photos. Photos move into the Viewer and leave the import folder.</p></section>
    <section data-source-panel="existing"${duplicate?'':' hidden'}><label>Saved source<select name="existingDataset">${duplicate?'':'<option value="">Choose saved source</option>'}${ready.map(item=>`<option value="${escape(item.id)}">${escape(item.displayName)}</option>`).join('')}</select></label></section>
    <p data-selection role="status">${duplicate?'Uses the same source photos as the original task. Nothing is copied.':'No photos selected.'}</p><div class="row-actions" data-duplicates hidden></div>${duplicate?'<p class="form-note" data-shared-source-note>Tasks that share source photos can’t be moved to another project.</p>':''}<div data-photo-map hidden></div></fieldset>
    <label>Processing node<select name="providerId" required></select></label><p data-provider-note class="form-note"></p>
    <label>Processing preset (optional)<select name="presetId"><option value="">Node defaults</option></select></label>
    <div class="row-actions"><button type="button" data-edit-options>Edit task options</button>${canManagePresets?'<button type="button" data-preset-open>Save as preset…</button><button type="button" data-preset-default>Set as default</button>':''}</div>
    ${canManagePresets?'<fieldset data-preset-save hidden><legend>Save these settings as a preset</legend><label>Preset name<input name="newPresetName" maxlength="240"></label><p class="form-note">Saves the selected preset plus your changes. Your existing preset stays unchanged unless you explicitly choose Update selected preset. Updates apply to future tasks, not running jobs.</p><div class="row-actions"><button type="button" data-preset-save-button>Save new preset</button><button type="button" data-preset-update-button>Update selected preset</button><button type="button" data-preset-cancel>Cancel</button></div><p data-preset-status role="status"></p></fieldset>':''}
    <label>Alignment<select name="alignment"><option value="automatic">Automatic · use photo coordinates</option></select></label><p class="form-note">Alignment to an earlier survey requires a registered reference file and is not available in this workflow yet.</p>
    <div data-task-options></div>
    <p class="form-note">Photos keep their original size. Changes apply only to this task unless you save a new preset.</p>
    <progress data-progress aria-label="Photo preparation and upload progress" max="100" value="0" hidden></progress><p data-status role="status" aria-live="polite"></p>
    ${canGcp&&!duplicate?'<section class="gcp-card" data-gcp-card aria-label="Ground control points" hidden></section>':''}
    <div class="new-task-start"><p class="form-note" data-gcp-start-note role="status"></p><button type="button" data-source-check hidden>Check the earlier source</button><button type="button" data-start-check hidden>Check the earlier Start</button><button class="primary-button" type="submit">Start processing</button></div>
  </form>`);
  let gcp={found:null,checking:false,error:'',decision:null,task:null,result:null,editor:null},attemptKey=crypto.randomUUID(),savedCheck=0,pendingStart=null,gcpCard=null,gcpNote=null,startButton=null;
  const form=container.querySelector('.new-task-form'),status=form.querySelector('[data-status]'),selection=form.querySelector('[data-selection]'),node=form.elements.providerId,progress=form.querySelector('progress');
  gcpCard=form.querySelector('[data-gcp-card]');gcpNote=form.querySelector('[data-gcp-start-note]');startButton=form.querySelector('[type=submit]');
  const taskOptions=mountTaskOptions({container:form.querySelector('[data-task-options]')});
  function syncTaskOptions({preserveOverrides=false}={}){taskOptions.update({provider:currentProviders.find(item=>item.id===node.value),presetOptions:presets.find(item=>item.id===form.elements.presetId.value)?.options||{},preserveOverrides});}
  const photoMapHost=form.querySelector('[data-photo-map]');let photoMap=null,previewAbort=null,previewTimer=null,previewGeneration=0;
  function clearPhotoPreview(){previewGeneration++;clearTimeout(previewTimer);previewTimer=null;previewAbort?.abort();previewAbort=null;photoMap?.dispose();photoMap=null;photoMapHost.replaceChildren();photoMapHost.hidden=true;}
  function schedulePhotoPreview(){
    clearPhotoPreview();
    if(signal.aborted||source==='existing'||(source==='pc'?!files.length:!selectedPaths.size))return;
    const generation=previewGeneration;
    previewTimer=setTimeout(()=>{previewTimer=null;void loadPhotoPreview(generation);},200);
  }
  async function loadPhotoPreview(generation){
    if(signal.aborted||generation!==previewGeneration)return;
    const local=new AbortController();previewAbort=local;const abort=()=>local.abort();signal.addEventListener('abort',abort,{once:true});
    const current=()=>!local.signal.aborted&&!signal.aborted&&generation===previewGeneration;
    try{photoMapHost.hidden=false;photoMap=mountPhotoMap(photoMapHost);const map=photoMap;
      if(source==='pc')await map.setFiles(inspectTaskPhotos(files).items.filter(item=>item.role==='image').map(item=>item.file),{signal:local.signal});
      else{const print=selectionKey(),result=await api('/api/v1/dataset-imports/photo-preview',{method:'POST',body:{paths:[...selectedPaths]},signal:local.signal});if(current()&&result?.duplicates)previewDuplicates={print,found:result.duplicates};if(current())await map.setLocations(result,{signal:local.signal});}
    }catch(error){if(current()){photoMap?.dispose();photoMap=null;photoMapHost.textContent='Photo locations could not be previewed. Your selection is unchanged.';}}
    finally{signal.removeEventListener('abort',abort);if(previewAbort===local)previewAbort=null;}
  }
  const doc=container.ownerDocument,view=doc.defaultView;let completed=false,disposed=false,presetSaving=false,uploading=false,transferPanel=null,presetRequestKey='',presetRequestFingerprint='';
  const leaveWarning=event=>{if(uploading){event.preventDefault();event.returnValue='';}};
  // The tab is needed until the task is submitted, while photos are read and sent from this computer and for the moment
  // between a server copy being accepted and the task being submitted. Server work then continues without it.
  function setUploading(value){if(uploading===value)return;uploading=value;if(value)view.addEventListener('beforeunload',leaveWarning);else view.removeEventListener('beforeunload',leaveWarning);}
  function reopen(){if(!signal.aborted&&!dialog.open)dialog.showModal();}
  function updateTransfer(){if(!allowBackground||presetSaving)return;if(!transferPanel&&busy){transferPanel=doc.createElement('aside');transferPanel.className='task-transfer-tray';transferPanel.setAttribute('aria-label','Active photo upload');transferPanel.innerHTML='<strong></strong><p role="status"></p><progress max="100" value="0" aria-label="Photo transfer progress"></progress><div class="row-actions"><button type="button" data-show-upload>View upload</button><button type="button" data-discard-upload title="Stops this browser upload and task submission. Accepted server preparation may continue; original photos and retained source data are not deleted.">Stop / discard</button></div>';transferPanel.querySelector('[data-show-upload]').onclick=reopen;transferPanel.querySelector('[data-discard-upload]').onclick=()=>{dispose();dialog.close();};(doc.getElementById('workspace-notices')||doc.body).append(transferPanel);}if(transferPanel){transferPanel.querySelector('strong').textContent=form.elements.taskDisplayName.value;transferPanel.querySelector('p').textContent=status.textContent;transferPanel.querySelector('progress').value=progress.value;transferPanel.querySelector('progress').hidden=!busy;}}
  const say=message=>{if(!signal.aborted){status.textContent=message;updateTransfer();}};
  // A source's own progress (and the GCP prompt shown with it) leaves the form and the tray when that source is replaced.
  let sourceProgress='';
  const sayProgress=message=>{sourceProgress=message;say(message);};
  function showProgress(item){const total=item.total||files.length,done=item.completed||0;let message;if(item.phase==='preparing'){progress.value=100*done/Math.max(1,total);message=`Preparing upload locally: ${done.toLocaleString()} / ${total.toLocaleString()} photos checked. Creating integrity checksums; no photos are being transferred yet.`;}else if(item.phase==='uploading'){progress.value=100*item.completedBytes/Math.max(1,item.totalBytes);const speed=item.bytesPerSecond>0?`${(item.bytesPerSecond/1024**2).toFixed(1)} MB/s`:'Estimating speed…';message=`Uploading to Viewer: ${done.toLocaleString()} / ${total.toLocaleString()} photos · ${(item.completedBytes/1024**2).toFixed(1)} / ${(item.totalBytes/1024**2).toFixed(1)} MB · ${speed}`;}else{progress.value=100;message='Upload received. Assembling and verifying your source photos on the server…';}say(message);}
  function providerOptions(){const preferred=pendingProvider&&currentProviders.some(item=>item.id===pendingProvider&&providerSubmissionState(item).eligible)?pendingProvider:'';if(pendingProvider&&currentProviders.length&&!node.value&&!preferred)say('The original processing node is unavailable. Choose a node and review the settings before starting.');if(currentProviders.length)pendingProvider='';const selected=node.value||preferred||selectSubmissionProvider(currentProviders,node.value);node.innerHTML='<option value="">Choose available node</option>'+currentProviders.map(item=>{const availability=providerSubmissionState(item);return `<option value="${escape(item.id)}" ${availability.eligible?'':'disabled'}>${escape(item.displayName)} — ${escape(availability.label)}</option>`;}).join('')+(selected&&!currentProviders.some(item=>item.id===selected)?`<option value="${escape(selected)}" disabled>Previously selected node — unavailable</option>`:'');node.value=selected;providerNote();}
  const compatiblePreset=(preset,provider)=>Boolean(provider&&preset.enabled&&(!preset.providerType||preset.providerType===provider.type)&&(!preset.capabilityFingerprint||preset.capabilityFingerprint===provider.capabilityFingerprint));
  function providerNote(preserveOverrides=true){const item=currentProviders.find(item=>item.id===node.value),preset=form.elements.presetId,eligible=presets.filter(p=>compatiblePreset(p,item)),previous=preset.value||pendingPreset||(eligible.some(p=>p.id===defaultPreset)?defaultPreset:''),selected=presets.find(p=>p.id===previous);if(previous===defaultPreset)defaultPreset='';
    form.querySelector('[data-provider-note]').textContent=(item?providerSubmissionState(item).label:'No available node selected. Configure or refresh nodes under Providers & nodes.')+(previous&&!eligible.some(p=>p.id===previous)?' Selected preset is incompatible with current capabilities. Your selection and edits are retained; review or choose another preset.':'');
    preset.innerHTML='<option value="">Node defaults</option>'+presetOptionGroups(eligible,escape)+(previous&&!eligible.some(p=>p.id===previous)?`<option value="${escape(previous)}" disabled>${escape(selected?.displayName||'Previous preset')} — incompatible, review required</option>`:'');
    preset.value=previous||'';pendingPreset='';syncTaskOptions({preserveOverrides});paintDefault();
  }
  const capabilityRefreshes=new Map();
  async function refreshTaskCapabilities({requireFresh=false}={}){
    if(!node.value&&!requireFresh){const nodes=await api('/api/v1/processing/providers?limit=100',{signal});if(signal.aborted)return;currentProviders=nodes.providers||[];providerOptions();}
    const providerId=node.value;if(!providerId){if(requireFresh)throw new Error('Choose a processing node first.');return;}
    if(capabilityRefreshes.has(providerId))return capabilityRefreshes.get(providerId);
    const pending=(async()=>{try{
      await api(`/api/v1/processing/providers/${encodeURIComponent(providerId)}/capabilities/refresh`,{method:'POST',body:{},signal});
      const [nodes,result]=await Promise.all([api('/api/v1/processing/providers?limit=100',{signal}),api('/api/v1/processing/presets',{signal})]);
      if(signal.aborted)return;
      currentProviders=nodes.providers||[];const selectedPreset=presets.find(item=>item.id===form.elements.presetId.value);presets=result.presets||presets;
      if(selectedPreset&&!presets.some(item=>item.id===selectedPreset.id))presets=[...presets,{...selectedPreset,enabled:false}];
      if(node.value===providerId){providerOptions();form.querySelector('[data-provider-note]').textContent+=' Capabilities refreshed from the node.';}
    }finally{capabilityRefreshes.delete(providerId)}})();
    capabilityRefreshes.set(providerId,pending);return pending;
  }
  function refreshOptionsOnOpen(){if(!busy)void refreshTaskCapabilities().catch(error=>{if(!signal.aborted)say(`Node capability refresh failed; cached settings and your draft are retained: ${error.message}`);});}
  function paintDefault(){const button=form.querySelector('[data-preset-default]');if(!button)return;const chosen=form.elements.presetId.value,current=presets.find(item=>item.isDefault)?.id||'';button.textContent=chosen===current?'Default':'Set as default';button.disabled=busy||chosen===current;}
  function setBusy(value){busy=value;for(const element of form.querySelectorAll('input,select,button'))if(!element.closest('[data-task-options]'))element.disabled=value;paintGcp();taskOptions.setDisabled(value);progress.hidden=!value||presetSaving;if(!value)setUploading(false);updateTransfer();if(!value)providerOptions();}
  function resetSource(){resetGcp();clearPhotoPreview();{const host=form.querySelector('[data-duplicates]');if(host){host.hidden=true;host.innerHTML='';}}pendingPhotoResume=null;datasetId='';prepared=null;sourceOperation=null;submissionFingerprint='';submissionId=crypto.randomUUID();sourceGeneration++;if(sourceProgress&&status.textContent===sourceProgress)say('');sourceProgress='';}
  function selectFiles(list){if(busy||!list?.length)return;const resumable=datasetId&&prepared&&!sourceOperation?{datasetId,manifest:JSON.stringify(prepared.manifest)}:pendingPhotoResume;resetSource();pendingPhotoResume=resumable;files=[...list];try{const info=inspectTaskPhotos(files),photos=info.items.filter(item=>item.role==='image').length,csvs=info.items.length-photos;if(csvs)gcp.found={names:info.items.filter(item=>item.role==='gcp_source').map(item=>item.file.name)};paintGcp();selection.textContent=`${photos.toLocaleString()} ${photos===1?'photo':'photos'}${csvs?` and ${csvs} CSV`:''} selected${info.ignored.length?`; ${info.ignored.length} unsupported files skipped`:''}${info.renamed.length?`; ${info.renamed.length} duplicate filenames will be renamed in the processing copy`:''}.`;say('');schedulePhotoPreview();}catch(error){files=[];selection.textContent='No valid selection.';say(error.message);}}
  async function browse(path='',offset=0){if(busy||signal.aborted||source!=='server')return;const generation=++browseGeneration,host=form.querySelector('[data-server-browser]'),usable=()=>!busy&&!signal.aborted&&source==='server'&&generation===browseGeneration;host.textContent='Loading folders…';try{const page=await api(`/api/v1/dataset-imports/browse?path=${encodeURIComponent(path)}&offset=${offset}&limit=100`,{signal});if(signal.aborted||source!=='server'||generation!==browseGeneration)return;host.innerHTML=`<div class="row-actions">${path?'<button type="button" data-parent>Up one folder</button><button type="button" data-select-folder>Select this folder</button>':''}</div><p>${escape(page.path||'Import folder')}</p><div class="task-source-browser">${page.entries.map((item,index)=>`<div><label><input type="checkbox" data-pick="${index}" ${selectedPaths.has(item.relativePath)?'checked':''}>${escape(item.name)}</label>${item.kind==='folder'?`<button type="button" data-open="${index}">Open folder</button>`:''}</div>`).join('')||'<p>No photos or folders here.</p>'}</div>${page.nextOffset!=null?'<button type="button" data-next>Next page</button>':''}`;
      for(const control of host.querySelectorAll('button,input'))control.disabled=busy;
      const update=()=>{resetSource();const csvs=[...selectedPaths].filter(path=>/\.csv$/i.test(path));if(csvs.length)gcp.found={names:csvs.map(path=>path.split('/').at(-1))};paintGcp();selection.textContent=`${selectedPaths.size} server selections. Folders will be scanned recursively.`;schedulePhotoPreview();};
      host.querySelector('[data-parent]')?.addEventListener('click',()=>{if(usable())void browse(page.parentPath||'');});host.querySelector('[data-select-folder]')?.addEventListener('click',()=>{if(!usable())return;selectedPaths.add(page.path);update();void browse(page.path,offset);});host.querySelector('[data-next]')?.addEventListener('click',()=>{if(usable())void browse(page.path,page.nextOffset);});
      host.querySelectorAll('[data-open]').forEach(button=>button.onclick=()=>{if(usable())void browse(page.entries[Number(button.dataset.open)].relativePath);});host.querySelectorAll('[data-pick]').forEach(input=>input.onchange=()=>{const path=page.entries[Number(input.dataset.pick)].relativePath;if(!usable()){input.checked=selectedPaths.has(path);return;}if(input.checked)selectedPaths.add(path);else selectedPaths.delete(path);update();});
    }catch(error){if(!signal.aborted&&source==='server'&&generation===browseGeneration)host.textContent=error.message;}}
  // A failed read stops the submission (it is not 'no GCPs'); the error is shown and the box can still be ticked.
  // A file that could not be read is uncertain, not 'no survey': the submission stops and says so.
  async function savedSourceHasGcp(id){const base=`/api/v1/datasets/${encodeURIComponent(id)}`,unsure=()=>{throw new Error('Survey files in this source could not be checked. Try again, or skip GCPs.');};
    const {sets}=await api(`${base}/gcp-sets`,{signal});if(!Array.isArray(sets))unsure();if(sets.length)return sets.map(set=>set.sourceFilename||set.displayName).filter(Boolean)[0]||'GCP set';let uncertain=false;const seen=new Set();
    for(let cursor=null;;){const page=await api(`${base}/gcp-sources?limit=50${cursor?`&cursor=${encodeURIComponent(cursor)}`:''}`,{signal});if(!Array.isArray(page?.sources))unsure();
      // Only a complete, explicit row is evidence of absence: a readable non-survey CSV, or a known non-survey/oversize code.
      for(const item of page.sources){if(!item||typeof item!=='object'||typeof item.fileId!=='string')unsure();if(attachedSurveyFile(item))return String(item.name||'survey file').split('/').at(-1);
        const clean=item.importable===false&&item.format===null&&item.error===null&&item.errorCode===undefined,knownNegative=item.importable===false&&['unsupported_gcp_format','gcp_input_too_large'].includes(item.errorCode);if(!clean&&!knownNegative)uncertain=true;}
      if(page.nextCursor===null)break;if(typeof page.nextCursor!=='string'||!page.nextCursor||seen.has(page.nextCursor))unsure();seen.add(page.nextCursor);cursor=page.nextCursor;}
    // A copy saved before CSVs travelled with photos: its survey CSV is still beside the photos on the import mount.
    const folder=await api(`${base}/gcp-folder-sources`,{signal});if(!Array.isArray(folder?.sources))unsure();
    const valid=folder.sources.find(item=>item?.importable===true);if(valid)return String(valid.name||'survey file').split('/').at(-1);
    // A folder CSV in a recognized survey format that did not parse goes to the Edit/Skip decision, like a found file; one
    // that could not be read is uncertain, not absent. Only readable non-survey CSVs and oversize files are negatives.
    const recognized=folder.sources.find(item=>item&&item.importable!==true&&typeof item.format==='string'&&item.format);if(recognized)return String(recognized.name||'survey file').split('/').at(-1);
    if(folder.sources.some(item=>!item||item.importable!==true&&!['unsupported_gcp_format','gcp_input_too_large'].includes(item.errorCode)))uncertain=true;
    if(uncertain)unsure();return false;}
  // One status read: a failed preparation is reported here; one still running is left to the server.
  async function checkOperation(operation){if(!operation?.id)throw new Error('Source preparation did not return a background operation.');const item=(await api(`/api/v1/operations/${encodeURIComponent(operation.id)}`,{signal})).operation;if(!item?.id)throw new Error('Source preparation status is unavailable.');sourceOperation=item;if(['failed','cancelled'].includes(item.status))throw new Error(item.errorMessage||item.error?.message||'Source preparation failed. Check Background work before retrying.');}
  // The source request (upload dataset create or server copy) still waiting for its answer. It is resent exactly (path, body
  // and key) before anything new, whatever the form now says, until the endpoint settles it: a success or a refusal it
  // records. A success is used for the selection it was made for; a copy settled after a reselection is kept, and used if
  // the next copy request is exactly the same, so the same folder is never copied twice.
  const copyBody=()=>({projectId:project.id,displayName:form.elements.taskDisplayName.value.trim(),paths:[...selectedPaths]});
  let settledCopy=null;
  // A success counts only when it names its dataset: a recovered copy receipt answers with its operation only, and the
  // operation names it. Anything else (an unreadable 2xx) leaves the request to be resent exactly.
  const sourceDataset=result=>result?.dataset?.id||result?.operation?.datasetId||'';
  function adoptSource(endpoint,result){
    datasetId=sourceDataset(result);
    if(result.operation){sourceOperation=result.operation;if(endpoint==='copy')setUploading(true);}
  }
  async function settleSource(){
    const pending=pendingSource;if(!pending)return;let result;
    try{result=await api(pending.path,{method:'POST',headers:{'Idempotency-Key':pending.key},body:pending.body,signal});}
    catch(error){if(!settledRefusal(error,pending.endpoint))throw error;if(pendingSource===pending)pendingSource=null;if(pending.generation===sourceGeneration)throw error;return;}
    if(!sourceDataset(result))throw new Error('Source preparation did not return a dataset. Try again.');
    if(pendingSource===pending)pendingSource=null;if(signal.aborted)return;
    if(pending.generation===sourceGeneration)return adoptSource(pending.endpoint,result);
    if(pending.endpoint==='copy')settledCopy={print:JSON.stringify(pending.body),result};
  }
  function sourceRequest(endpoint,path,body){
    if(endpoint==='copy'&&settledCopy?.print===JSON.stringify(body)){const {result}=settledCopy;settledCopy=null;return adoptSource(endpoint,result);}
    pendingSource={endpoint,path,body,key:crypto.randomUUID(),generation:sourceGeneration};return settleSource();
  }
  // The same photos twice in a server selection (a folder of renamed copies beside the originals) stop the copy before it
  // starts, with one choice per side; the choice becomes the selection. Without a clean split, Use all keeps the selection.
  // A duplicate answer or decision belongs to one source generation of one selection: any reselection (even back to the
  // same paths) retires it.
  let duplicatesAccepted='',previewDuplicates=null;
  const selectionKey=()=>`${sourceGeneration}:${JSON.stringify([...selectedPaths].sort())}`;
  async function checkDuplicates(){
    const print=selectionKey();if(duplicatesAccepted===print)return;
    // The location preview of this exact selection already answered it; otherwise ask.
    const found=previewDuplicates?.print===print?previewDuplicates.found:await api('/api/v1/dataset-imports/duplicates',{method:'POST',body:{paths:[...selectedPaths]},signal});if(signal.aborted||!found?.count)return;
    const host=form.querySelector('[data-duplicates]'),choices=Array.isArray(found.choices)?found.choices:[];
    host.innerHTML=(choices.length?choices.map((choice,index)=>`<button type="button" data-duplicate-choice="${index}">Use ${escape(choice.label)}</button>`):[`<button type="button" data-duplicate-all>Use all photos</button>`]).join('');host.hidden=false;
    // A choice or Use all answers only the selection it was offered for.
    const stale=()=>busy||selectionKey()!==print;
    // A choice keeps the survey CSVs picked on their own, which the photo groups do not name.
    host.querySelectorAll('[data-duplicate-choice]').forEach(button=>button.onclick=()=>{if(stale())return;const choice=choices[Number(button.dataset.duplicateChoice)],csvs=[...selectedPaths].filter(path=>/\.csv$/i.test(path)&&!choice.paths.some(kept=>path===kept||path.startsWith(`${kept}/`)));resetSource();selectedPaths=new Set([...choice.paths,...csvs]);host.hidden=true;host.innerHTML='';selection.textContent=`${selectedPaths.size} server selections. Folders will be scanned recursively.`;say('');schedulePhotoPreview();});
    host.querySelector('[data-duplicate-all]')?.addEventListener('click',()=>{if(stale())return;duplicatesAccepted=print;host.hidden=true;host.innerHTML='';say('');});
    const other=choices[1]?.label?.startsWith('The other')?'the other folders':choices[1]?.label;
    reopen();host.scrollIntoView?.({block:"nearest"});
    throw new Error(`This selection has ${found.count.toLocaleString()} duplicate photos${found.repeated&&other?` (${found.repeated} repeats ${other})`:''}. Choose which to use.`);
  }
  // While the GCP decision waits, a server import still moving photos shows how many are in (the same count as the wait
  // after a decision); any change of source or a decision ends it.
  // The prompt's current watch: Skip or Edit retires it for good (Use GCPs after Skip does not revive it); a new prompt
  // starts its own.
  let importWatch=null;
  async function watchImport(){
    const own={};importWatch=own;
    const generation=sourceGeneration,base='Ground control points found. Edit them or skip them before starting.',moving=()=>sourceOperation?.id&&sourceOperation.source?.kind==='server_photos'&&['queued','leased'].includes(sourceOperation.status),
      // The watch belongs to the undecided prompt: Skip (or any decision) ends it, as a change of source does.
      live=()=>!signal.aborted&&importWatch===own&&generation===sourceGeneration&&!busy&&!gcp.decision;
    while(live()&&moving()){
      sayProgress(`${base} ${serverImportText(sourceOperation)}`);
      await new Promise(resolve=>setTimeout(resolve,2000));if(!live())return;
      // A reply is adopted only for the source and operation that asked: a source changed meanwhile keeps its own.
      try{const asked=sourceOperation.id,item=(await api(`/api/v1/operations/${encodeURIComponent(asked)}`,{signal})).operation;if(!live()||sourceOperation?.id!==asked)return;if(item?.id===asked)sourceOperation=item;}catch{return;}
    }
    // A finished import keeps its final count in view.
    if(live())sayProgress(sourceOperation?.status==='succeeded'&&sourceOperation.source?.kind==='server_photos'?`${base} ${serverImportText(sourceOperation)}`:base);
  }
  // Upload, copy or pick the source, and return its dataset (finished, or still preparing on the server).
  // A server import moves photos into the dataset as it goes; uploads and existing datasets touch no import folder.
  const keptSourceNote=()=>source==='server'?' The Viewer dataset is kept: photos already moved are in it, and any not yet moved are still in the import folder.':' The Viewer dataset is kept.';
  async function prepareSource(name){
      await settleSource();
      if(source==='existing')datasetId=form.elements.existingDataset.value;
      else if(source==='pc'){const existing=datasetId?(await api(`/api/v1/datasets/${encodeURIComponent(datasetId)}`,{signal})).dataset:null;if(existing?.status!=='finalized'&&!sourceOperation){setUploading(true);{prepared??=await prepareTaskPhotos(files,{signal,onProgress:showProgress});if(!datasetId&&pendingPhotoResume){if(JSON.stringify(prepared.manifest)===pendingPhotoResume.manifest)datasetId=pendingPhotoResume.datasetId;pendingPhotoResume=null;}if(!datasetId)await sourceRequest('datasetCreate','/api/v1/datasets',{projectId:project.id,displayName:name,uniqueName:true});
        const result=await uploadTaskPhotos({datasetId,prepared,api,token,fetcher,signal,onProgress:showProgress});sourceOperation=result.operation;}}
      }else if(!datasetId){await checkDuplicates();await sourceRequest('copy','/api/v1/dataset-imports/copy',{...copyBody(),displayName:name});}
      let dataset=(await api(`/api/v1/datasets/${encodeURIComponent(datasetId)}`,{signal})).dataset;if(dataset?.status!=='finalized'){if(!sourceOperation)throw new Error('Source is still preparing. Check Background work, then use this saved source when ready.');await checkOperation(sourceOperation);}
      return dataset;
  }
  // Marking needs the finished source, so the GCP path waits for the copy or upload instead of handing it to the server.
  function preparingText(){return serverImportText(sourceOperation);}
  // A dataset opens for GCP editing as soon as its photos are in place; processing waits until every photo is checked.
  // A server without photo checks sends no hashState, and nothing waits.
  // Photo checks run in the source's own background operation. If that operation fails, its error is shown; whatever its
  // state (queued, running, ended, or none to follow), the whole wait is bounded and then stops with a way forward. A saved
  // source follows this person's own operation for that dataset, when the operations list shows one.
  const STOPPED_CHECKS='Photo checks stopped before finishing. Open Background work for this source, retry it there, then start again.';
  // Only a preparation operation of that dataset is followed: a reuse receipt or another kind (a recovery, a repair) does
  // no photo checks.
  async function ownOperationFor(id){
    try{const page=await api(`/api/v1/operations?projectId=${encodeURIComponent(project.id)}&limit=100`,{signal});return (Array.isArray(page?.operations)?page.operations:[]).find(item=>item?.datasetId===id&&typeof item.id==='string'&&preparationOperation(item))||null;}
    catch(error){if(signal.aborted)throw error;return null;}
  }
  async function waitVerified(){
    // The operation already held is followed only when it prepares this dataset; otherwise the list picks one.
    let followed=sourceOperation?.id&&sourceOperation.datasetId===datasetId&&preparationOperation(sourceOperation)?sourceOperation:null,looked=false;
    for(let polls=0,idle=0;;){const dataset=(await api(`/api/v1/datasets/${encodeURIComponent(datasetId)}`,{signal})).dataset;if(signal.aborted)return;
      if(!dataset?.hashState||dataset.hashState==='verified')return;
      if(dataset.hashState==='failed')throw new Error('Some photos changed or went missing after import. Import the source again.');
      if(!followed&&!looked){looked=true;followed=await ownOperationFor(datasetId);if(signal.aborted)return;}
      if(++polls>photoCheckPolls)throw new Error(STOPPED_CHECKS);
      if(followed){const item=(await api(`/api/v1/operations/${encodeURIComponent(followed.id)}`,{signal})).operation;if(signal.aborted)return;
        if(item?.id)followed=item;if(followed===sourceOperation||item?.id===sourceOperation?.id)sourceOperation=followed;
        if(['failed','cancelled'].includes(followed.status))throw new Error(followed.errorMessage||followed.error?.message||'Source preparation failed. Check Background work before retrying.');
        if(followed.status==='succeeded'&&++idle>5)throw new Error(STOPPED_CHECKS);}
      say(`Checking photos: ${(Number(dataset.hashVerifiedCount)||0).toLocaleString()} of ${(Number(dataset.fileCount)||0).toLocaleString()}`);
      await new Promise(resolve=>setTimeout(resolve,2000));if(signal.aborted)return;}
  }
  async function waitFinalized(dataset){while(dataset?.status!=='finalized'){sayProgress(preparingText());await new Promise(resolve=>setTimeout(resolve,2000));if(signal.aborted)return dataset;await checkOperation(sourceOperation);dataset=(await api(`/api/v1/datasets/${encodeURIComponent(datasetId)}`,{signal})).dataset;}
    // The count shown is the operation's as read after the dataset finalized, never the snapshot from before it.
    if(sourceOperation?.source?.kind==='server_photos'){await checkOperation(sourceOperation);if(signal.aborted)return dataset;sayProgress(serverImportText(sourceOperation));}return dataset;}
  // GCP marks belong to a task, so the GCP step makes the task now; nothing runs until Start. If New task is left, the task
  // stays in the project as not started, with its marks, and can be started from its menu.
  async function createGcpTask(name,dataset){
    if(gcp.task)return gcp.task;if(signal.aborted)return null;
    const result=await api('/api/v1/tasks',{method:'POST',headers:{'Idempotency-Key':submissionId},body:{submissionId,projectId:project.id,datasetId,displayName:name,gcpDecision:true},signal});
    if(!result?.task?.id)throw new Error('The task was not created. Try again.');
    gcp.task={id:result.task.id,datasetId,displayName:name};return gcp.task;
  }
  // ---------- Ground control points card ----------
  function resetGcp(){gcp.editor?.dispose();savedCheck++;if(!pendingStart)attemptKey=crypto.randomUUID();gcp={found:null,checking:false,error:'',decision:null,task:null,result:null,editor:null};paintGcp();}
  const hasSelection=()=>source==='pc'?files.length>0:source==='server'?selectedPaths.size>0:Boolean(form.elements.existingDataset.value);
  function gcpBlock(){
    if(!canGcp||duplicate)return '';
    if(gcp.checking)return 'Checking the source for ground control points…';
    if(gcp.error&&!gcp.decision)return 'Survey files in this source could not be checked. Try again, or skip GCPs.';
    if(gcp.found&&!gcp.decision)return 'Ground control points found. Edit them or skip them to start.';
    if(gcp.decision==='edit')return gcp.result?gcp.result.block||'':'Checking marks…';
    return '';
  }
  function paintGcp(){
    const check=form.querySelector('[data-start-check]');if(check){check.hidden=!pendingStart;check.disabled=busy;}
    const sourceCheck=form.querySelector('[data-source-check]');if(sourceCheck){sourceCheck.hidden=!pendingSource;sourceCheck.disabled=busy;}
    if(!gcpCard)return;const found=gcp.found,names=found?.names?.length?found.names.join(', '):found?`${found.count||1} survey ${found.count>1?'files':'file'}`:'';
    const chip=names?`<span class="gcp-card-file">${escape(names)}</span>`:'';let body;
    if(gcp.decision==='skip')body=`<div class="gcp-card-head"><h3>Ground control points skipped</h3>${chip}</div><div class="row-actions"><button type="button" data-gcp-use>Use GCPs</button></div>`;
    else if(gcp.decision==='edit'){const r=gcp.result;body=`<div class="gcp-card-head"><h3>Ground control points</h3>${chip}</div>${r?.summary?`<p class="gcp-card-summary">${escape(r.summary.text)}</p>`:''}${r?.block?`<p class="gcp-card-msg bad" role="alert">${escape(r.block)}</p>`:r?.warning?`<p class="gcp-card-msg warn">${escape(r.warning)}</p>`:r?'<p class="gcp-card-msg ok">All included points are marked.</p>':'<p class="gcp-card-msg">Checking marks…</p>'}<div class="row-actions"><button type="button" class="primary-button" data-gcp-edit>Edit GCPs</button><button type="button" data-gcp-skip>Skip GCPs</button></div>`;}
    else if(gcp.checking)body='<p class="gcp-card-msg">Checking the source for ground control points…</p>';
    else if(gcp.error)body=`<div class="gcp-card-head"><h3>Ground control points</h3></div><p class="gcp-card-msg bad" role="alert">${escape(gcp.error)}</p><div class="row-actions"><button type="button" data-gcp-recheck>Try again</button><button type="button" data-gcp-skip>Skip GCPs</button></div>`;
    else if(found)body=`<div class="gcp-card-head"><h3>Ground control points found</h3>${chip}</div><div class="row-actions"><button type="button" class="primary-button" data-gcp-edit>Edit GCPs</button><button type="button" data-gcp-skip>Skip GCPs</button></div>`;
    else body='<div class="gcp-card-quiet"><span>Ground control points</span><button type="button" data-gcp-edit>Add GCPs</button></div>';
    gcpCard.className=`gcp-card${found&&gcp.decision!=='skip'?' found':''}`;gcpCard.innerHTML=body;gcpCard.hidden=!(found||gcp.checking||gcp.error||gcp.decision||hasSelection());
    gcpCard.querySelectorAll('button').forEach(button=>button.disabled=busy);
    const block=gcpBlock();gcpNote.textContent=block;startButton.disabled=busy||Boolean(block);
  }
  // First Start of the GCP task. A definite refusal frees the request (a retry is a new one); no readable answer keeps it,
  // and it is settled before anything else is sent. Success needs a run id.
  async function sendStart(request){
    let result;
    try{result=await api(`/api/v1/tasks/${encodeURIComponent(request.taskId)}/attempts`,{method:'POST',headers:{'Idempotency-Key':request.key},body:request.body,signal});}
    catch(error){
      if(error?.name==='AbortError')throw error;
      // Only a refusal the server classified (a code that is not about the key) ends this Start; anything else keeps it.
      if(settledRefusal(error,'start')){pendingStart=null;attemptKey=crypto.randomUUID();throw error;}
      throw new Error(error?.code==='idempotency_in_progress'?'The earlier Start is still being processed. Check it again in a moment.':'Processing may have started, but the reply could not be read. Use Check the earlier Start.');}
    if(!result?.attempt?.id)throw new Error('Processing may have started, but the reply could not be read. Use Check the earlier Start.');
    pendingStart=null;attemptKey=crypto.randomUUID();return result;
  }
  // The frozen request is replayed exactly (same task, key and body) before any new form input is looked at. Only its own
  // receipt with a run id settles it; a refusal ends it, and the next Start is a new request.
  async function settleStart(){
    const request=pendingStart;
    try{return {result:await sendStart(request),taskId:request.taskId};}
    catch(error){if(pendingStart)throw error;throw new Error(`The earlier Start was refused: ${error.message} Press Start processing to start again.`);}
  }
  async function refreshGcpResult(){
    const task=gcp.task;if(!task)return;gcp.result=null;paintGcp();
    try{const fresh=await readGcpStartState({api,taskId:task.id,datasetId:task.datasetId,signal});if(signal.aborted||gcp.task!==task)return;
      gcp.result={summary:gcpSummary(fresh),block:gcpStartBlock(fresh),warning:gcpStartWarning(fresh),marks:fresh.correspondences.length};}
    catch(error){if(signal.aborted||gcp.task!==task)return;gcp.result={block:error.message};}
    paintGcp();
  }
  async function checkSavedSource(){
    if(!canGcp||duplicate||source==='pc')return;const id=source==='existing'?form.elements.existingDataset.value:datasetId,check=++savedCheck;if(!id)return;
    gcp.checking=true;gcp.error='';paintGcp();
    try{const found=await savedSourceHasGcp(id);if(signal.aborted||check!==savedCheck)return;gcp.found=found?{names:[found]}:null;}
    catch(error){if(signal.aborted||check!==savedCheck)return;gcp.error=error.message;}
    gcp.checking=false;paintGcp();
  }
  async function openGcpEditor(){
    if(busy||signal.aborted)return;if(pendingSource){setBusy(true);try{await settleSource();}catch(error){if(!signal.aborted)say(error.message);return;}finally{if(!signal.aborted)setBusy(false);}}
    const name=form.elements.taskDisplayName.value.trim();
    if(!name)return say('Enter a task name first.');if(!hasSelection())return say('Select source photos first.');
    setBusy(true);
    try{
      const dataset=await waitFinalized(await prepareSource(name));if(signal.aborted)return;
      const task=await createGcpTask(name,dataset);if(signal.aborted||!task)return;
      say('');setBusy(false);
      const session=gcpSession();if(!session)return say('Ground control points are not available for this session.');
      gcp.editor=mountGcpEditor({task,api,units,canWrite:()=>gcpCanWrite(),fetchImage:(fileId,options)=>gcpImage(task.datasetId,fileId,options),isCurrent:()=>!signal.aborted&&gcp.task===task&&gcpSession()===session,
        onClose:()=>{gcp.editor=null;if(signal.aborted||gcp.task!==task)return;gcp.decision='edit';void refreshGcpResult();gcpCard.querySelector('[data-gcp-edit]')?.focus();}});
    }catch(error){if(!signal.aborted)say(`${error.message}${datasetId?keptSourceNote():''}`);}
    finally{if(!signal.aborted&&busy)setBusy(false);}
  }
  gcpCard?.addEventListener('click',event=>{const button=event.target.closest('button');if(!button||busy)return;
    if(button.matches('[data-gcp-skip],[data-gcp-edit]'))importWatch=null;
    if(button.matches('[data-gcp-edit]'))void openGcpEditor();
    else if(button.matches('[data-gcp-skip]')){if(gcp.result?.marks){say('This task has saved marks. Remove them in Edit GCPs to skip GCPs.');return;}gcp.decision='skip';say('');paintGcp();}
    else if(button.matches('[data-gcp-use]')){gcp.decision=gcp.task?'edit':null;if(gcp.task)void refreshGcpResult();paintGcp();}
    else if(button.matches('[data-gcp-recheck]'))void checkSavedSource();});
  form.querySelector('[data-files]').onchange=event=>selectFiles(event.target.files);form.querySelector('[data-folder]').onchange=event=>selectFiles(event.target.files);node.onchange=()=>{providerNote();refreshOptionsOnOpen();};
  form.elements.presetId.onchange=()=>{syncTaskOptions();refreshOptionsOnOpen();};
  form.querySelector('[data-edit-options]').onclick=()=>{const editor=form.querySelector('.task-options-editor');editor.open=!editor.open;if(editor.open){editor.scrollIntoView({block:'nearest'});refreshOptionsOnOpen();}};
  // The default is saved on the server, so every New task on any device starts with it. Node defaults clears it.
  const defaultButton=form.querySelector('[data-preset-default]');let defaultKey=crypto.randomUUID(),defaultBody='';
  defaultButton?.addEventListener('click',async()=>{if(busy||signal.aborted)return;const presetId=form.elements.presetId.value||null,body=JSON.stringify({presetId});if(defaultBody!==body){defaultKey=crypto.randomUUID();defaultBody=body;}
    defaultButton.disabled=true;try{const result=await api('/api/v1/processing/presets/default',{method:'PUT',headers:{'Idempotency-Key':defaultKey},body:{presetId},signal});if(signal.aborted)return;presets=result.presets||presets;defaultBody='';onPresetsChange(presets);}
    catch(error){if(!signal.aborted)say(error.message);}finally{if(!signal.aborted)paintDefault();}});
  form.elements.presetId.addEventListener('change',()=>{defaultPreset='';paintDefault();});
  form.querySelector('[data-preset-open]')?.addEventListener('click',()=>{form.querySelector('[data-preset-save]').hidden=false;form.elements.newPresetName.focus();refreshOptionsOnOpen();});
  form.querySelector('[data-preset-cancel]')?.addEventListener('click',()=>{form.querySelector('[data-preset-save]').hidden=true;});
  async function saveTaskPreset(update=false){
    if(busy||presetSaving||signal.aborted)return;const name=form.elements.newPresetName.value.trim(),note=form.querySelector('[data-preset-status]'),providerId=node.value,presetId=form.elements.presetId.value;
    if(!update&&!name){note.textContent='Enter a name for the new preset.';return;}
    const priorProvider=currentProviders.find(item=>item.id===providerId),priorPreset=JSON.stringify(presets.find(item=>item.id===presetId)?.options||{});
    if(!priorProvider){note.textContent='Choose a processing node first.';return;}
    presetSaving=true;setBusy(true);note.textContent='Refreshing node capabilities…';
    try{
      await refreshTaskCapabilities({requireFresh:true});if(signal.aborted)return;
      const provider=currentProviders.find(item=>item.id===providerId);
      if(!provider||provider.capabilityFingerprint!==priorProvider.capabilityFingerprint||JSON.stringify(presets.find(item=>item.id===presetId)?.options||{})!==priorPreset)throw new Error('Node or preset settings changed. Your edits are retained; review before saving.');
      if(!taskOptions.validate().valid)throw new Error('Check the processing options before saving.');
      const request=presetSaveRequest({provider,selectedPreset:presets.find(item=>item.id===presetId),overrides:taskOptions.getOptions(),name,update});
      const {path,method,body}=request,fingerprint=JSON.stringify(request);if(fingerprint!==presetRequestFingerprint){presetRequestFingerprint=fingerprint;presetRequestKey=crypto.randomUUID();}
      note.textContent='Saving preset…';const result=await api(path,{method,headers:{'Idempotency-Key':presetRequestKey},body,signal});
      if(signal.aborted)return;if(!result?.preset?.id)throw new Error('The server did not return the saved preset.');
      presets=[...presets.filter(item=>item.id!==result.preset.id),result.preset];providerNote();form.elements.presetId.value=result.preset.id;syncTaskOptions();note.textContent='Preset saved and selected. You can still make one-time changes below.';
    }catch(error){if(!signal.aborted)note.textContent=error.message;}
    finally{presetSaving=false;if(!signal.aborted)setBusy(false);}
  }
  form.querySelector('[data-preset-save-button]')?.addEventListener('click',()=>saveTaskPreset(false));
  form.querySelector('[data-preset-update-button]')?.addEventListener('click',()=>saveTaskPreset(true));
  form.elements.existingDataset.onchange=()=>{resetSource();selection.textContent='Saved source selected.';void checkSavedSource();};
  function openPicker(selector){if(busy)return;const input=form.querySelector(selector);input.value='';input.click();}
  function chooseSource(next){const changed=source!==next;source=next;if(changed){resetSource();files=[];selectedPaths.clear();selection.textContent='Select photos or a source folder.';}form.querySelectorAll('[data-source-panel]').forEach(panel=>panel.hidden=panel.dataset.sourcePanel!==source);form.querySelectorAll('[data-source]').forEach(item=>item.setAttribute('aria-pressed',String(item.dataset.source===source)));}
  form.querySelector('[data-choose-folder]')?.addEventListener('click',()=>{if(busy)return;chooseSource('pc');openPicker('[data-folder]');});
  form.querySelectorAll('[data-source]').forEach(button=>button.onclick=()=>{if(busy)return;chooseSource(button.dataset.source);if(source==='server')void browse();else if(source==='pc')openPicker('[data-files]');});
  // Settling an earlier Start needs nothing from the form: it works with the name empty or the GCP card undecided.
  async function checkEarlierStart(){
    if(busy||!pendingStart)return;setBusy(true);say('Checking the earlier Start…');
    try{const {result,taskId}=await settleStart();if(signal.aborted)return;completed=true;setBusy(false);dialog.close();dispose();await onComplete({...result,task:{id:taskId}});}
    catch(error){if(!signal.aborted)say(error.message);}finally{if(!signal.aborted&&!completed)setBusy(false);}
  }
  form.querySelector('[data-start-check]').onclick=()=>void checkEarlierStart();
  // Works whatever the form says, so an unanswered source request can always be settled.
  async function checkEarlierSource(){if(busy||!pendingSource)return;setBusy(true);say('Checking the earlier source…');
    try{await settleSource();if(!signal.aborted)say('');}catch(error){if(!signal.aborted)say(error.message);}finally{if(!signal.aborted)setBusy(false);}}
  form.querySelector('[data-source-check]').onclick=()=>void checkEarlierSource();
  form.onsubmit=async event=>{event.preventDefault();if(busy)return;
    if(pendingStart)return checkEarlierStart();if(pendingSource){setBusy(true);try{await settleSource();}catch(error){if(!signal.aborted)say(error.message);return;}finally{if(!signal.aborted)setBusy(false);}}
    const name=form.elements.taskDisplayName.value.trim(),providerId=node.value;if(!name||!providerId)return say('Enter a task name and choose an available processing node.');
    if(source==='pc'&&!files.length||source==='server'&&!selectedPaths.size||source==='existing'&&!form.elements.existingDataset.value)return say('Select source photos first.');
    if(!taskOptions.validate().valid)return say('Check the highlighted processing options before starting.');
    let options;try{options=taskOptions.getOptions();}catch(error){return say(error.message);}
    const presetSnapshot=JSON.stringify(presets.find(item=>item.id===form.elements.presetId.value)?.options||{});
    const presetId=form.elements.presetId.value,capabilityFingerprint=currentProviders.find(item=>item.id===providerId)?.capabilityFingerprint;setBusy(true);if(allowBackground&&dialog.open)dialog.close();try{await refreshTaskCapabilities({requireFresh:true});const provider=currentProviders.find(item=>item.id===providerId);if(!provider||!providerSubmissionState(provider).eligible)throw new Error('The selected node is not currently available. Refresh or choose another node.');if(provider.capabilityFingerprint!==capabilityFingerprint)throw new Error('The node options changed. Review the refreshed settings before starting.');if(!taskOptions.validate().valid)throw new Error('Some retained processing changes are incompatible with the current node. Review the options before starting.');if(presetId&&!presets.some(p=>p.id===presetId&&compatiblePreset(p,provider)))throw new Error('The selected preset no longer matches this node. Choose another preset.');
      if(JSON.stringify(presets.find(item=>item.id===presetId)?.options||{})!==presetSnapshot)throw new Error('The selected preset changed. Your edits are retained; review before starting.');
      let dataset=await prepareSource(name);
      if(signal.aborted)return;
      const fingerprint=JSON.stringify([datasetId,name,providerId,presetId,options,gcp.decision]);if(submissionFingerprint&&submissionFingerprint!==fingerprint){if(!gcp.task)submissionId=crypto.randomUUID();if(!pendingStart)attemptKey=crypto.randomUUID();}submissionFingerprint=fingerprint;
      // A survey CSV in the source (or a saved source with GCPs) must be edited or skipped before processing starts. Copies
      // and uploads are known from the selection or the copied dataset; a saved source is read exactly.
      if(canGcp&&!duplicate&&!gcp.decision){
        // A copy records its CSV count when it starts; without one, wait for the finished copy and read the source exactly.
        if(source==='server'&&!(dataset?.metadata?.gcpSourceCount>0)){dataset=await waitFinalized(dataset);if(signal.aborted)return;}
        const carriesCsv=source==='pc'?inspectTaskPhotos(files).items.some(item=>item.role==='gcp_source'):source==='server'&&dataset?.metadata?.gcpSourceCount>0;
        let found;
        try{found=gcp.found||(carriesCsv?{names:[],count:dataset?.metadata?.gcpSourceCount||1}:source!=='pc'?await savedSourceHasGcp(datasetId):false);}
        catch(error){if(signal.aborted)return;gcp.error=error.message;setBusy(false);reopen();say('');gcpCard?.scrollIntoView?.({block:'nearest'});return;}
        if(signal.aborted)return;
        if(found){gcp.found=typeof found==='string'?{names:[found]}:found;setBusy(false);reopen();say('Ground control points found. Edit them or skip them before starting.');gcpCard?.scrollIntoView?.({block:'nearest'});void watchImport();return;}
      }
      // Start or Skip on the task made for the GCP step. The server checks the same rule (gcpStep) where it freezes the run.
      if(gcp.decision){
        const skip=gcp.decision==='skip',task=gcp.task||await createGcpTask(name,await waitFinalized(dataset));if(signal.aborted||!task)return;
        await waitVerified();if(signal.aborted)return;
        const finishStart=async result=>{if(!signal.aborted){completed=true;setBusy(false);dialog.close();dispose();await onComplete({...result,task:{id:task.id}});}};
        const fresh=await readGcpStartState({api,taskId:task.id,datasetId:task.datasetId,signal}),blocked=gcpStartBlock(fresh,skip);if(blocked)throw new Error(blocked);
        if(task.displayName!==name){await api(`/api/v1/tasks/${encodeURIComponent(task.id)}`,{method:'PATCH',body:{displayName:name},signal});task.displayName=name;}
        say(skip?'Starting processing without GCPs…':'Starting processing…');
        pendingStart={taskId:task.id,key:attemptKey,body:{providerId,...(presetId?{presetId}:{}),options,gcpStep:skip?'skip':'start'}};
        const result=await sendStart(pendingStart);if(signal.aborted)return;
        return finishStart(result);}
      say('Submitting processing task…');const result=await api('/api/v1/task-submissions',{method:'POST',headers:{'Idempotency-Key':submissionId},body:{submissionId,projectId:project.id,datasetId,taskDisplayName:name,providerId,...(presetId?{presetId}:{}),options,...(duplicate?.folderId?{folderId:duplicate.folderId}:{}),...(duplicate?{duplicateOfTaskId:duplicate.sourceTaskId}:{})},signal});if(!signal.aborted){completed=true;setBusy(false);dialog.close();dispose();await onComplete(result);}
    }catch(error){if(!signal.aborted)say(`${error.message}${datasetId?keptSourceNote():''}`);}finally{if(!signal.aborted)setBusy(false);}};
  function dispose(){if(disposed)return;disposed=true;controller.abort();gcp.editor?.dispose();clearPhotoPreview();taskOptions.dispose();view.removeEventListener('beforeunload',leaveWarning);transferPanel?.remove();dialog.classList.remove('new-task-modal');dialog.removeEventListener('close',close);onDispose();}
  const close=()=>{if(allowBackground&&!completed&&!presetSaving&&(busy||transferPanel)){updateTransfer();return;}dispose();};dialog.addEventListener('close',close);providerOptions();
  // The original run's options are its preset plus one-time changes; restore only the changes on top of that preset.
  if(duplicate){const inherited=presets.find(item=>item.id===duplicate.presetId)?.options||{};taskOptions.setOverrides(Object.fromEntries(Object.entries(duplicate.options||{}).filter(([name,value])=>!(Object.hasOwn(inherited,name)&&JSON.stringify(inherited[name])===JSON.stringify(value)))));}
  refreshOptionsOnOpen();
  if(!canUpload&&!duplicate){source=canImport?'server':'existing';form.querySelectorAll('[data-source-panel]').forEach(panel=>panel.hidden=panel.dataset.sourcePanel!==source);if(source==='server')void browse();}
  form.querySelectorAll('[data-source]').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.source===source)));
  return {dispose,reopen,get active(){return !disposed;},get navigationState(){return{pendingUpload:uploading,selectedFileCount:files.length,unsavedTaskDraft:!disposed,gcpSaving:Boolean(gcp.editor?.saving),gcpFailed:Boolean(gcp.editor?.failed)};}};
}
