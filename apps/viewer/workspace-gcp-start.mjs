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

// Fresh, task-wide inputs for the gate: every set of the dataset (a run freezes included marks from all of them), the
// task's marks, and whether the source carries its own GCP list for the node. A failed read throws; it is never "no marks".
export async function readGcpStartState({api,taskId,datasetId,signal}){
  const dataset=`/api/v1/datasets/${encodeURIComponent(datasetId)}`;
  const [{sets=[]},{correspondences=[]},{dataset:source}]=await Promise.all([api(`${dataset}/gcp-sets`,{signal}),
    api(`/api/v1/tasks/${encodeURIComponent(taskId)}/gcp-correspondences`,{signal}),api(dataset,{signal})]);
  const points=(await Promise.all(sets.map(set=>api(`/api/v1/gcp-sets/${encodeURIComponent(set.id)}`,{signal})))).flatMap(result=>result.points||[]);
  const manualList=(source?.files||[]).some(file=>file.processingRole==='provider_input'&&String(file.relativePath).split('/').at(-1).toLowerCase()==='gcp_list.txt');
  return {sets,points,correspondences,manualList};
}
