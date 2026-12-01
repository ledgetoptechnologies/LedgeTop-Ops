// Hermes's #871 probe (reviews/gcp871-90f423f9-main/main-success-shape-probe.test.mjs, sha256 3117891346f05eb9…),
// adapted in paths and pins, and answering the read-only duplicate check (#878): the shipped New task source requests,
// run against a committing fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { settledRefusal } from '../workspace-gcp-start.mjs';

const source = fs.readFileSync(new URL('../workspace-new-task.mjs', import.meta.url), 'utf8');
const begin = source.indexOf('  const copyBody=');
const end = source.indexOf('  // Marking needs', begin);
assert(begin >= 0 && end > begin);

async function schedule(mode, unreadable) {
  let serial = 0, first = true;
  const commits = new Map(), requests = [];
  const context = vm.createContext({
    source: mode, datasetId: '', sourceOperation: null, pendingSource: null, sourceGeneration: 0,
    selectedPaths: new Set(['photos']), project: { id: 'synthetic-project' },
    form: { elements: { taskDisplayName: { value: 'Synthetic' } } },
    signal: new AbortController().signal,
    prepared: null, pendingPhotoResume: null, files: [], token: '', fetcher() {}, showProgress() {},
    prepareTaskPhotos: async () => ({ manifest: [] }),
    uploadTaskPhotos: async () => ({ operation: { id: 'upload-operation' } }),
    crypto: { randomUUID: () => `request-${++serial}` }, settledRefusal,
    setUploading() {}, checkOperation: async () => {},
    api: async (path, options = {}) => {
      // The duplicate check New task runs before a new copy is a read; this selection has none.
      if (path === '/api/v1/dataset-imports/duplicates') return { count: 0, choices: [] };
      if (options.method === 'POST') {
        const key = options.headers['Idempotency-Key'];
        requests.push(key);
        if (!commits.has(key)) commits.set(key, { dataset: { id: `dataset-${commits.size + 1}` }, operation: mode === 'server' ? { id: `operation-${commits.size}`, datasetId: `dataset-${commits.size + 1}` } : undefined });
        if (first && unreadable) { first = false; return undefined; }
        return commits.get(key);
      }
      if (path.startsWith('/api/v1/datasets/')) return { dataset: { id: path.split('/').at(-1), status: 'finalized' } };
      throw new Error(`Unexpected fixture path ${path}`);
    },
  });
  vm.runInContext(source.slice(begin, end), context);
  if (unreadable) await assert.rejects(context.prepareSource('Synthetic'), /did not return a dataset/);
  await context.prepareSource('Synthetic');
  return { commits, requests };
}
for (const mode of ['server', 'pc']) {
  test(`${mode}: valid success creates exactly once`, async () => assert.equal((await schedule(mode, false)).commits.size, 1));
  test(`${mode}: unreadable committed success retains the original request`, async () => {
    const result = await schedule(mode, true);
    assert.equal(result.commits.size, 1, 'unreadable 2xx must reconcile original key rather than create another dataset');
    assert.equal(result.requests[1], result.requests[0]);
  });
}
