// Workspace-only navigation evidence. No File objects, drafts or authority are persisted.
const count=value=>Number.isSafeInteger(value)&&value>0?value:0;
export function createWorkspaceNavigationWork({windowRef=globalThis.window}={}){
  const uploads=new Map();
  const warnBeforeUnload=event=>{
    if(!uploads.size)return;
    event.preventDefault();event.returnValue='';
  };
  return {
    async trackLegacyUpload(fileCount,run){
      const id=Symbol();uploads.set(id,count(fileCount));
      try{
        if(uploads.size===1)windowRef?.addEventListener('beforeunload',warnBeforeUnload);
        return await run();
      }finally{
        uploads.delete(id);
        if(!uploads.size)windowRef?.removeEventListener('beforeunload',warnBeforeUnload);
      }
    },
    snapshot(){return {pendingLegacyUpload:uploads.size>0,legacyUploadFileCount:[...uploads.values()].reduce((sum,n)=>sum+n,0)};},
  };
}
// gcpEditor is the open GCP editor, if any: a change still saving, or one that could not be saved.
export function workspaceNavigationState({newTask={},gcpEditor=null,work={},legacySelectedFileCount=0}={}){
  return {
    pendingUpload:Boolean(newTask.pendingUpload||work.pendingLegacyUpload),
    selectedFileCount:count(newTask.selectedFileCount)+Math.max(count(legacySelectedFileCount),count(work.legacyUploadFileCount)),
    unsavedTaskDraft:Boolean(newTask.unsavedTaskDraft),
    unsavedGcpMark:Boolean(gcpEditor?.failed||newTask.gcpFailed),
    pendingGcpSave:Boolean(gcpEditor?.saving||newTask.gcpSaving),
  };
}
