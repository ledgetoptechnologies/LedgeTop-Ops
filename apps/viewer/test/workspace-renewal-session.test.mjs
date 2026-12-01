import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// The shipped same-session renewal callback must run to the end: a throw here skips the resume and waiter completion.
const source=fs.readFileSync(new URL('../workspace-projects.js',import.meta.url),'utf8');
test('the renewal onSession callback installs the session and repaints folder authority without throwing',()=>{
  const start=source.indexOf(',onSession:value=>{')+',onSession:'.length;
  let depth=0,end=start;for(;end<source.length;end++){const char=source[end];if(char==='{')depth++;else if(char==='}'&&--depth===0){end++;break;}}
  const calls=[],state={adminSession:{id:'old'}};
  const context=vm.createContext({state,invalidateFolderAuthorization:()=>calls.push('invalidate'),rememberWorkspaceSession:session=>calls.push(['remember',session.id]),
    can:()=>false,invalidatePublicationAuthority:()=>calls.push('publication'),repaintFolderAuthorization:()=>calls.push('repaint')});
  const onSession=vm.runInContext(`(${source.slice(start,end)})`,context);
  assert.doesNotThrow(()=>onSession({session:{id:'renewed'}}));
  assert.equal(state.adminSession.id,'renewed');
  assert.deepEqual(calls,['invalidate',['remember','renewed'],'publication','repaint']);
});
