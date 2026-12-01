// The GCP step of a new task is resolved when every included point has a mark (with at least one control), or when GCPs
// are skipped before anything was marked. Returns why not, or ''. The server checks the same rule for gcpStep.
const pointName=point=>String(point?.label||point?.externalId||point?.id||'Unnamed point');
const included=gcp=>(gcp?.points||[]).filter(point=>point.included!==false);
const counts=gcp=>{const map=new Map();for(const mark of gcp?.correspondences||[])map.set(mark.pointId,(map.get(mark.pointId)||0)+1);return map;};
function nameList(points){const names=points.map(pointName),shown=names.length>6?[...names.slice(0,5),`${names.length-5} more`]:names;
  return shown.length>1?`${shown.slice(0,-1).join(', ')} and ${shown.at(-1)}`:shown[0];}
export function gcpStartBlock(gcp,skip=false){
  // Marks need a point, so a dataset without GCP sets has none.
  const marks=Array.isArray(gcp?.sets)&&!gcp.sets.length?[]:gcp?.correspondences;
  if(!gcp||gcp.loading||!Array.isArray(marks))return 'Ground control points are still loading.';
  if(skip)return marks.length?'This task has saved marks. Delete them to skip GCPs.':'';
  const marked=counts(gcp),points=included(gcp);
  if(!points.some(point=>point.role!=='checkpoint'))return 'Include at least one control point.';
  const open=points.filter(point=>!marked.has(point.id)),one=open.length===1;
  return open.length?`Can't start: ${nameList(open)} ${one?'is':'are'} included but ${one?'has':'have'} no marks. Mark ${one?'it':'them'}, exclude ${one?'it':'them'}, or skip GCPs.`:'';
}
// Points with one or two marks can run, but the solve is weak: warn, never block.
export function gcpStartWarning(gcp){
  const marked=counts(gcp),low=included(gcp).filter(point=>{const n=marked.get(point.id)||0;return n>0&&n<3;});
  return low.length?`${nameList(low)} ${low.length===1?'has':'have'} fewer than 3 marks. Processing can run, but accuracy may suffer.`:'';
}
const plural=(n,word)=>`${n} ${word}${n===1?'':'s'}`;
// A refusal is the final answer for a request only when it is one of the outcomes that endpoint records for the request
// itself (a 4xx stored under its Idempotency-Key). Anything else (a 5xx, sign-in or permission checks, the receipt layer's
// own answers, or a code this list does not know) leaves the request open for an exact retry.
const TERMINAL={
  start:['attempt_in_progress','dataset_hashes_pending','dataset_hash_failed','task_unavailable','task_dataset_project_mismatch','invalid_preset','stale_preset_capabilities','provider_not_enabled',
    'provider_capabilities_required','provider_image_limit_exceeded','provider_missing_viewer_outputs','required_output_cannot_be_disabled','invalid_gcp_step',
    'gcp_points_untagged','gcp_no_control','gcp_skip_has_marks','gcp_skip_unrecordable','gcp_decision_required','gcp_decision_changed','gcp_step_not_first_start',
    'gcp_manual_input_conflict','gcp_snapshot_too_large','gcp_checkpoints_changed','too_many_gcp_correspondences'],
  // New task source preparation: a recorded refusal spends the key, so the next try is a new request.
  copy:['invalid_project','invalid_raw_import','invalid_raw_selection','invalid_import_path','import_selection_too_large','import_directory_too_large',
    'import_mount_unavailable','import_source_changed','no_raw_images','invalid_raw_image','invalid_image_size','dataset_unavailable','dataset_name_conflict',
    'insufficient_storage'],
  datasetCreate:['invalid_project','display_name_required','dataset_name_conflict'],
  include:['gcp_inclusion_superseded','gcp_point_not_found','invalid_gcp_point'],
  role:['gcp_point_not_found','invalid_gcp_point'],
  markCreate:['correspondence_exists','invalid_correspondence','invalid_gcp_point','invalid_pixel_coordinates','invalid_gcp_image','gcp_pixel_out_of_bounds',
    'gcp_dataset_mismatch','task_not_found','too_many_gcp_correspondences'],
  markMove:['gcp_correspondence_not_found','invalid_correspondence','invalid_pixel_coordinates','gcp_pixel_out_of_bounds'],
  markDelete:['gcp_correspondence_not_found'],
  importFile:['invalid_gcp_import','invalid_gcp_set_name','invalid_gcp_filename','gcp_preview_confirmation_required','dataset_not_available','dataset_not_found',
    'invalid_gcp_input','gcp_units_required','gcp_input_too_large','unsupported_gcp_format','gcp_source_conflict'],
  importFolderSource:['gcp_source_not_found','dataset_not_found','invalid_gcp_import','unsupported_gcp_format','invalid_gcp_input','gcp_units_required',
    'gcp_input_too_large','gcp_source_unavailable','gcp_header_unreadable','dataset_not_available','gcp_source_conflict'],
  importSource:['gcp_source_not_found','gcp_preview_confirmation_required','gcp_source_changed','dataset_not_available','dataset_not_found','gcp_source_conflict',
    'invalid_source_file','invalid_gcp_import','invalid_gcp_input','gcp_units_required','gcp_input_too_large','unsupported_gcp_format'],
};
// One rule for New task and the GCP editor: an attached CSV row is a survey file when it parsed as one, or was recognised
// as one but needs units or has invalid values. Only when no attached row is, do both look beside the photos.
export function attachedSurveyFile(item){
  return Boolean(item&&(item.importable===true||(typeof item.format==='string'&&item.format)||['gcp_units_required','invalid_gcp_input'].includes(item.errorCode)));
}
export function settledRefusal(error,endpoint){
  return Boolean(error?.serverResponse&&error.status>=400&&error.status<500&&TERMINAL[endpoint]?.includes(error.code));
}
export function gcpSummary(gcp){
  const points=included(gcp),ids=new Set(points.map(point=>point.id)),controls=points.filter(point=>point.role!=='checkpoint').length,
    checkpoints=points.length-controls,marks=(gcp?.correspondences||[]).filter(mark=>ids.has(mark.pointId)).length;
  return {controls,checkpoints,marks,text:`${plural(controls,'control')}, ${plural(checkpoints,'checkpoint')}, ${plural(marks,'mark')}`};
}

// Fresh, task-wide inputs for the gate: every set of the dataset (a run freezes included marks from all of them) and the
// task's marks. A failed or malformed read throws; it is never "no marks". The server checks the same rule for gcpStep.
export async function readGcpStartState({api,taskId,datasetId,signal}){
  const unreadable=()=>{throw new Error('Ground control points could not be read. Try again.');};
  const [{sets},{correspondences}]=await Promise.all([api(`/api/v1/datasets/${encodeURIComponent(datasetId)}/gcp-sets`,{signal}),
    api(`/api/v1/tasks/${encodeURIComponent(taskId)}/gcp-correspondences`,{signal})]);
  if(!Array.isArray(sets)||!Array.isArray(correspondences))unreadable();
  const pages=await Promise.all(sets.map(set=>api(`/api/v1/gcp-sets/${encodeURIComponent(set.id)}`,{signal})));
  if(pages.some(page=>!Array.isArray(page?.points)))unreadable();
  return {sets,points:pages.flatMap(page=>page.points),correspondences};
}
