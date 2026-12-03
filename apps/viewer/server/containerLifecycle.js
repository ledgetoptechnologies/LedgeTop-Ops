'use strict';

const { applyStorageMutation } = require('./storageLifecycle');
const { purgeProjectBoundary } = require('./propertyLinesBoundary');

function trashDataset(processing,storage,id,actor){const existing=processing.activeTrashForEntity('dataset',id);if(existing)return existing;const dataset=processing.getDataset(id);if(!dataset||dataset.status==='trashed')return null;if(dataset.storageMode==='external_reference')return processing.trashDataset(id,{trashRelative:'',actor});const mutation=processing.beginTrashMutation(id,actor);if(!mutation)return null;applyStorageMutation(processing,storage,mutation);return processing.getTrash(mutation.trashId);}
function trashOutput(processing,storage,id,actor){const existing=processing.activeTrashForEntity('output',id);if(existing)return existing;let output=processing.getModelOutput(id);if(!output||output.status==='trashed')return null;const originalStatus=output.status;if(['ready','published','failed'].includes(output.status))output=processing.archiveModelOutput(id,actor);if(!output||output.status!=='archived')return null;if(output.storageMode!=='managed')return processing.trashMetadataOutput(id,actor,originalStatus);const mutation=processing.beginOutputTrashMutation(id,actor,originalStatus);if(!mutation)return null;applyStorageMutation(processing,storage,mutation);return processing.getTrash(mutation.trashId);}
function addMember(processing,container,item){if(!item||!processing.addContainerTrashMember(container.id,item.id))throw Object.assign(new Error('container member could not be moved to trash'),{code:'lifecycle_conflict'});}
function trashTaskTree(processing,storage,taskId,actor,container=null){const taskTrash=processing.trashTask(taskId,actor,{withinProjectTrash:container?.entityType==='project'});if(!taskTrash)throw Object.assign(new Error('task has active processing work'),{code:'task_not_trashable'});const root=container||taskTrash;if(container)addMember(processing,container,taskTrash);const owned=processing.taskOwnedEntities(taskId);for(const outputId of owned.outputs)addMember(processing,root,trashOutput(processing,storage,outputId,actor));for(const datasetId of owned.datasets)addMember(processing,root,trashDataset(processing,storage,datasetId,actor));processing.refreshContainerTrashBytes(root.id);return root;}
function trashProjectTree(processing,storage,projectId,actor){const root=processing.trashProject(projectId,actor);if(!root)throw Object.assign(new Error('project has active processing work'),{code:'project_not_trashable'});const owned=processing.projectOwnedEntities(projectId);for(const taskId of owned.tasks)trashTaskTree(processing,storage,taskId,actor,root);for(const outputId of owned.outputs){const item=trashOutput(processing,storage,outputId,actor);if(item)addMember(processing,root,item);}for(const datasetId of owned.datasets){const item=trashDataset(processing,storage,datasetId,actor);if(item)addMember(processing,root,item);}return processing.refreshContainerTrashBytes(root.id);}
// A journal this caller lost to a newer admission is not success; its own or a peer's completion is.
function applied(processing,storage,mutation){try{return applyStorageMutation(processing,storage,mutation)?.status==='complete';}catch(error){if(error.code==='lifecycle_superseded')return false;throw error;}}
function restoreItem(processing,storage,item,actor){if(!item||item.permanentlyDeletedAt)return true;if(['project','task'].includes(item.entityType))return Boolean(processing.restoreMetadataEntity(item.id,actor));if(item.entityType==='dataset'){const dataset=processing.getDataset(item.entityId);if(dataset?.storageMode==='external_reference')return Boolean(processing.restoreTrash(item.id,actor));const mutation=processing.beginRestoreMutation(item.id,actor);if(!mutation)return false;return applied(processing,storage,mutation);}if(item.entityType==='output'){const output=processing.getModelOutput(item.entityId);if(output?.storageMode!=='managed')return Boolean(processing.restoreMetadataOutput(item.id,actor));const mutation=processing.beginRestoreMutation(item.id,actor);if(!mutation)return false;return applied(processing,storage,mutation);}return false;}
function restorePreflight(processing,storage,item){if(!item||item.permanentlyDeletedAt)return true;if(['project','task'].includes(item.entityType))return processing.canRestoreMetadataEntity(item.id);const preview=processing.previewRestoreMutation(item.id);if(!preview)return false;if(preview.complete||preview.metadataOnly)return true;const source=Boolean(preview.sourceRootKey&&preview.sourceRelativePath&&storage.pathExistsStrict(preview.sourceRootKey,preview.sourceRelativePath)),destination=Boolean(preview.destinationRootKey&&preview.destinationRelativePath&&storage.pathExistsStrict(preview.destinationRootKey,preview.destinationRelativePath));return !(source&&destination)&&!(!source&&!destination&&!preview.allowAbsentSource);}
// A task can use a source set that went to the Recycle Bin with another task that shared it (Duplicate, Use saved
// source). Restoring the task restores that set too, first, so an active task never points at trashed photos.
function sharedDatasetTrash(processing,root,members){
  const memberIds=new Set(members.map(item=>item.id)),taskIds=[...members.filter(item=>item.entityType==='task').map(item=>item.entityId),...(root.entityType==='task'?[root.entityId]:[])],found=new Map();
  for(const taskId of taskIds){const task=processing.getTask(taskId),dataset=task&&processing.getDataset(task.datasetId);if(dataset?.status!=='trashed')continue;const item=processing.activeTrashForEntity('dataset',dataset.id);if(item&&!memberIds.has(item.id))found.set(item.id,item);}
  return[...found.values()];
}
function restoreContainerTrash(processing,storage,containerId,actor){const root=processing.getTrash(containerId);if(!root||root.permanentlyDeletedAt||root.purgeStartedAt||!['project','task'].includes(root.entityType))return null;
  // A task on its own comes back only into an active project. Check that before restoring any shared source set, so a
  // refused restore never leaves a set out of the Recycle Bin with nothing left to purge it.
  if(root.entityType==='task'){const task=processing.getTask(root.entityId);if(processing.getProject(task?.projectId)?.status!=='active')return null;}
  const members=processing.listContainerTrashMembers(root.id),shared=sharedDatasetTrash(processing,root,members),data=[...shared,...members.filter(item=>['dataset','output'].includes(item.entityType))],tasks=members.filter(item=>item.entityType==='task');if(!restorePreflight(processing,storage,root)||[...shared,...members].some(item=>!restorePreflight(processing,storage,item)))return null;for(const item of data)if(!restoreItem(processing,storage,item,actor))return null;if(root.entityType==='project'&&!processing.restoreMetadataEntity(root.id,actor,{finalizeTrash:false}))return null;for(const item of tasks)if(!restoreItem(processing,storage,item,actor))return null;if(root.entityType==='task'&&!restoreItem(processing,storage,root,actor))return null;if(root.entityType==='project'&&!processing.finishMetadataRestore(root.id,actor))return null;return root.entityType==='project'?processing.getProject(root.entityId):processing.getTask(root.entityId);}
// containerId: the container being purged, so tasks deleted in it don't block their own source set (see datasetPurgeBlocked).
function purgeItem(processing,storage,item,actor,containerId=null){if(!item||item.permanentlyDeletedAt)return true;if(item.entityType==='project'){const purged=Boolean(processing.purgeMetadataEntity(item.id,actor));if(purged)purgeProjectBoundary(storage,item.entityId);return purged;}if(item.entityType==='task')return Boolean(processing.purgeMetadataEntity(item.id,actor));if(item.entityType==='dataset'){const dataset=processing.getDataset(item.entityId);if(dataset?.storageMode==='external_reference')return Boolean(processing.markTrashPurged(item.id,actor,{containerId}));}else if(item.entityType==='output'){const output=processing.getModelOutput(item.entityId);if(output?.storageMode!=='managed')return Boolean(processing.purgeMetadataOutput(item.id,actor));}const mutation=processing.beginPurgeMutation(item.id,actor,{containerId});if(!mutation)return false;return applied(processing,storage,mutation);}
// Purging a container, in order, each step safe to repeat after a crash (expiredTrash resumes it):
// 1. A source set in it that another deleted, restorable task still uses moves into the newest such Recycle Bin item,
//    so that task keeps its photos; the set is purged only with the last deleted task that uses it.
// 2. The container is marked purging in its own committed transaction: from here on nothing in it can be restored.
// 3. Files and member records are purged, then the container's own record.
function purgeContainerTrash(processing,storage,containerId,actor){
  const root=processing.getTrash(containerId);if(!root||!['project','task'].includes(root.entityType))return null;if(root.permanentlyDeletedAt)return root;
  const order={output:0,dataset:1,task:2,project:3},members=()=>processing.listContainerTrashMembers(root.id).sort((a,b)=>(order[a.entityType]??4)-(order[b.entityType]??4));
  for(const item of members()){if(item.entityType!=='dataset'||item.permanentlyDeletedAt)continue;if(processing.hasPendingStorageMutation('dataset',item.entityId))continue;/* its purge already began; let it finish */const heir=processing.datasetTrashHeir(item.entityId,root.id);if(heir&&!processing.moveContainerTrashMember(root.id,heir.id,item.id,actor))return null;}
  // A set still needed outside this container (an active task) refuses the purge before anything is marked or deleted.
  if(!root.purgeStartedAt&&members().some(item=>item.entityType==='dataset'&&!item.permanentlyDeletedAt&&!processing.hasPendingStorageMutation('dataset',item.entityId)&&processing.datasetPurgeBlocked(item.entityId,root.id)))return null;
  if(!processing.beginContainerPurge(root.id,actor))return null;
  for(const item of members())if(!purgeItem(processing,storage,item,actor,root.id))return null;
  return purgeItem(processing,storage,root,actor,root.id)?processing.getTrash(root.id):null;
}

// A New task source unused for a day goes to the Recycle Bin with its never-started draft task, as one unit:
// beginAbandonedNewTaskTrash commits the task and the dataset's trash intent together, the files then move through the
// storage journal, and the unit is finished (dataset joins the task's item) or, if the files never moved, cancelled
// whole. A unit left between steps (crash, transient error) is resumed on the next pass.
const ABANDONED_NEW_TASK_SOURCE_MS=24*3600_000;
// A unit is cancelled only with proof the photos never moved: the journal never reached fs_applied, the source is still
// there and the destination is not. Anything else (moved, or unknown) stays open and recoverable through the journal.
function sourceUntouched(storage,mutation){
  if(!mutation||mutation.status==='fs_applied')return false;
  try{return storage.pathExistsStrict(mutation.sourceRootKey,mutation.sourceRelativePath)&&!storage.pathExistsStrict(mutation.destinationRootKey,mutation.destinationRelativePath);}catch{return false;}
}
function settleAbandonedNewTaskTrash(processing,storage,unit,actor){
  let mutation=processing.getStorageMutation(unit.mutationId);
  if(mutation&&['intent','fs_applied'].includes(mutation.status)){
    try{applyStorageMutation(processing,storage,mutation);}catch(error){
      mutation=processing.getStorageMutation(unit.mutationId);
      if(mutation)processing.cancelAbandonedNewTaskTrash(unit,actor,error?.code||error?.message,{expectStatus:mutation.status,untouched:m=>sourceUntouched(storage,m)});
      return null;
    }
  }
  mutation=processing.getStorageMutation(unit.mutationId);
  if(mutation?.status==='complete')return processing.finishAbandonedNewTaskTrash(unit,actor);
  if(mutation?.status==='failed')processing.cancelAbandonedNewTaskTrash(unit,actor,mutation.errorCode,{expectStatus:'failed',untouched:m=>sourceUntouched(storage,m)});
  return null;
}
function trashAbandonedNewTaskDatasets(processing,storage,{actor='viewer-new-task-maintenance',now=Date.now(),limit=20}={}){
  const trashed=[];
  for(const unit of processing.unfinishedAbandonedNewTaskTrash())if(settleAbandonedNewTaskTrash(processing,storage,unit,actor))trashed.push(unit.datasetId);
  const cutoff=new Date(now-ABANDONED_NEW_TASK_SOURCE_MS).toISOString();
  for(const id of processing.abandonedNewTaskDatasets(cutoff,limit)){
    let unit=null;
    try{unit=processing.beginAbandonedNewTaskTrash(id,cutoff,actor);}catch(error){console.warn(`New task source ${id} was not moved to the Recycle Bin: ${error?.code||error?.message}`);continue;}
    if(unit&&settleAbandonedNewTaskTrash(processing,storage,unit,actor))trashed.push(id);
  }
  return trashed;
}
module.exports={ABANDONED_NEW_TASK_SOURCE_MS,trashAbandonedNewTaskDatasets,trashOutput,trashTaskTree,trashProjectTree,restoreContainerTrash,purgeContainerTrash};
