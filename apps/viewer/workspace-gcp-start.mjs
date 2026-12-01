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
// A refusal is the final answer for its Idempotency-Key only when the server's receipt layer recorded it: a 4xx from the
// endpoint itself. A 5xx, a 401/403 from sign-in or permission checks, and the receipt layer's own answers (key conflict,
// still in progress, missing or invalid key) come before the receipt and say nothing about the original request.
const PRE_RECEIPT=new Set(['idempotency_conflict','idempotency_in_progress','idempotency_key_required','invalid_idempotency_key']);
export function settledRefusal(error){
  return Boolean(error?.serverResponse&&error.code&&error.status>=400&&error.status<500&&error.status!==401&&error.status!==403&&!PRE_RECEIPT.has(error.code));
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
