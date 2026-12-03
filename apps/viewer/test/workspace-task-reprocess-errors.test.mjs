import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runErrorMessage } from '../workspace-task-reprocess.mjs';

test('the run dialog shows plain words for a newer run instead of bare codes',()=>{
  assert.equal(runErrorMessage({code:'attempt_in_progress',message:'attempt_in_progress'}),'A newer run is already in progress. Close this and open the latest run.');
  assert.equal(runErrorMessage({code:'attempt_superseded',message:'Another run started after this one.'}),'A newer run has replaced this one. Close this and open the latest run.');
  assert.equal(runErrorMessage({code:'invalid_option',message:'Option is invalid'}),'Option is invalid');
  assert.match(readFileSync(new URL('../workspace-task-reprocess.mjs',import.meta.url),'utf8'),/say\(runErrorMessage\(error\)\)/);
});
