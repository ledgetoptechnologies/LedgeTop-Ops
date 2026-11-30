// The GCP step of a new task is resolved when every included point of the chosen set has a mark
// (with at least one control), or when GCPs are skipped before anything was marked. Returns why not, or ''.
export function gcpStartBlock(gcp,skip=false){
  // Marks need a point, so a dataset without GCP sets has none.
  const marks=Array.isArray(gcp?.sets)&&!gcp.sets.length?[]:gcp?.correspondences;
  if(!gcp||gcp.loading||!Array.isArray(marks))return 'Ground control points are still loading.';
  if(skip)return marks.length?'This task has saved marks. Delete them to skip GCPs.':'';
  const marked=new Set(marks.map(mark=>mark.pointId)),included=(gcp.points||[]).filter(point=>point.included!==false);
  if(!included.some(point=>point.role!=='checkpoint'))return 'Include at least one control point.';
  const open=included.filter(point=>!marked.has(point.id)).length;
  return open?`${open} included ${open===1?'point needs':'points need'} a mark.`:'';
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
