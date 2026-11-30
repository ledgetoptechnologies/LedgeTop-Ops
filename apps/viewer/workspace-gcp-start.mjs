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
