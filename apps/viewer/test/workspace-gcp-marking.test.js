'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const searchPolicy = require('../server/gcpSearchPolicy.mjs');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'workspace-projects.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'workspace-management.css'), 'utf8');

function storedFixture() {
  const requests = [], region = { innerHTML: '', querySelectorAll: () => [], querySelector: () => null };
  const task = { id: 'task', projectId: 'project', datasetId: 'dataset', status: 'draft' };
  const state = { section: 'dashboard', taskPage: 'gcp', selectedProjectId: 'project', expandedTaskId: 'task', token: 'synthetic',
    adminSession: { id: 'session', subject: 'synthetic', permissions: ['viewer.gcp.read', 'viewer.gcp.write'], displayUnits: 'imperial' },
    projects: [{ id: 'project', status: 'active' }], tasks: [task], datasets: [{ id: 'dataset', projectId: 'project', status: 'finalized' }],
    taskDetails: { task: { gcp: { sets: [], points: [] } } }, gcpWorkspaces: {} };
  const context = vm.createContext({ ...searchPolicy, state, AbortController, crypto: require('node:crypto').webcrypto, URLSearchParams,
    content: { querySelector: () => region, querySelectorAll: () => [] }, can: p => state.adminSession.permissions.includes(p), workspaceAuthorizationClearing: false,
    dialogs: { confirm: async () => true }, render() {}, toast() {}, releaseGcpImage() {},
    api: async (url, options = {}) => { requests.push({ url, options }); return url.includes('gcp-sources') ? { sources: [{ fileId: 'opaque/id', name: '<survey>', importable: true }], nextCursor: 'opaque+/=' } : { sets: [] }; } });
  vm.runInContext(source.match(/^const esc=.+$/m)[0], context);
  vm.runInContext(source.match(/^const button=.+$/m)[0], context);
  vm.runInContext(source.match(/^function gcpWorkspace\(.+$/m)[0], context);
  // An empty slice on the old UI deliberately leaves hydration as the real entry point.
  const start = source.indexOf('// Stored GCP sources:');
  if (start >= 0) vm.runInContext(source.slice(start, source.indexOf('// End stored GCP sources', start)), context);
  context.render = () => {};
  context.refreshTaskDetails = () => {};
  vm.runInContext(source.match(/^function hydrateExpandedTask\(.+$/m)[0], context);
  return { context, state, requests, region, task };
}

test('stored GCP cached entry discovers exact IDs once, independently of render and manual draft', async () => {
  const f = storedFixture();
  const workspace = f.context.gcpWorkspace('task'); workspace.draftPixel = { pixelX: 7, pixelY: 8 };
  f.context.hydrateExpandedTask();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.filter(r => r.url.includes('/gcp-sources')).length, 1, 'cached GCP entry must discover stored sources');
  f.context.hydrateExpandedTask(); f.context.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.requests.filter(r => r.url.includes('/gcp-sources')).length, 1);
  assert.equal(workspace.draftPixel.pixelX, 7);
  assert.match(f.region.innerHTML, /&lt;survey&gt;/);
  assert.match(f.region.innerHTML, /opaque\/id/);
});

test('stored GCP review requires explicit units and a distinct confirmation with a stable lost-reply receipt', async () => {
  const f = storedFixture(); f.context.hydrateExpandedTask(); await new Promise(resolve => setImmediate(resolve));
  const entry = vm.runInContext('storedGcpEntry', f.context);
  entry.rows[0].errorCode = 'gcp_units_required'; entry.rows[0].importable = false;
  f.context.api = async (url, options = {}) => {
    f.requests.push({ url, options });
    if (url.endsWith('import-source-preview')) return { fileId: 'opaque/id', name: '<survey>', format: 'emlid-all-columns-v1', pointCount: 2, controlCount: 1, checkpointCount: 1, confirmationToken: 'review-token', sample: [{ label: '<P>', role: 'checkpoint', elevationM: 7 }], provenance: { coordinateSystem: '<legacy CS>', verticalDatum: 'NAVD88' } };
    if (url.endsWith('import-source')) throw new TypeError('Lost reply');
    return {};
  };
  assert.equal(typeof f.context.reviewStoredGcpSource, 'function', 'shipped review handler must exist');
  await f.context.reviewStoredGcpSource(entry, 'opaque/id');
  assert.equal(f.requests.some(r => r.url.endsWith('import-source-preview')), false, 'display units must not become declarations');
  assert.match(f.region.innerHTML, /Choose units/);
  await f.context.previewStoredGcpSource(entry, 'ftUS');
  assert.equal(f.requests.some(r => r.url.endsWith('import-source')), false);
  assert.match(f.region.innerHTML, /&lt;legacy CS&gt;/); assert.match(f.region.innerHTML, /unverified source metadata/);
  await Promise.all([f.context.confirmStoredGcpSource(entry), f.context.confirmStoredGcpSource(entry)]);
  let writes = f.requests.filter(r => r.url.endsWith('import-source')); assert.equal(writes.length, 1);
  const first = writes[0]; assert.deepEqual(JSON.parse(JSON.stringify(first.options.body)), { fileId: 'opaque/id', declarations: { linearUnit: 'ftUS' }, confirmationToken: 'review-token' });
  await f.context.confirmStoredGcpSource(entry, true);
  writes = f.requests.filter(r => r.url.endsWith('import-source')); assert.equal(writes.length, 2);
  assert.equal(writes[1].options.headers['Idempotency-Key'], first.options.headers['Idempotency-Key']);
  assert.equal(JSON.stringify(writes[1].options.body), JSON.stringify(first.options.body));
});

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
async function readyStoredFixture() { const f = storedFixture(); f.context.hydrateExpandedTask(); await tick(); f.entry = vm.runInContext('storedGcpEntry', f.context); return f; }
function reviewed(f) { f.entry.sourceId = 'opaque/id'; f.entry.review = { scope: f.context.storedGcpReceiptScope(), body: { fileId: 'opaque/id' }, preview: { confirmationToken: 'token' } }; }

test('stored GCP cancellation during asynchronous renewal prevents dispatch', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (_url, options) => { await gate.promise; (await options.beforeDispatch())(); dispatched++; throw new TypeError('lost'); };
  const pending = f.context.confirmStoredGcpSource(f.entry);
  f.context.cancelStoredGcpReview(f.entry); gate.resolve(); await pending;
  assert.equal(dispatched, 0, 'cancelled review must send no import after renewal');
});

test('stored GCP source pages retain rows and opaque cursor on failure, deduplicate IDs, and explicitly restart invalid cursor', async () => {
  const f = await readyStoredFixture(); let fail = true;
  f.context.api = async (url) => {
    if (!url.includes('gcp-sources')) return { sets: [] };
    f.requests.push({ url });
    if (fail) throw Object.assign(Error('<failed page>'), { code: 'invalid_cursor' });
    return { sources: [{ fileId: 'opaque/id', name: 'same ID updated', importable: true }, { fileId: 'second', name: 'same ID updated', importable: true }], nextCursor: null };
  };
  await f.context.loadStoredGcpSources(f.entry);
  assert.equal(new URL(f.requests.at(-1).url, 'https://test').searchParams.get('cursor'), 'opaque+/=');
  assert.equal(f.entry.rows.length, 1); assert.equal(f.entry.cursor, 'opaque+/=');
  assert.match(f.region.innerHTML, /Restart source list/); assert.match(f.region.innerHTML, /&lt;failed page&gt;/);
  fail = false; await f.context.loadStoredGcpSources(f.entry);
  assert.equal(f.entry.rows.length, 2); assert.equal(f.entry.rows[0].name, 'same ID updated');
  await f.context.loadStoredGcpSources(f.entry, true);
  assert.equal(new URL(f.requests.at(-1).url, 'https://test').searchParams.has('cursor'), false);
});

test('stored GCP blocked contexts never discover sources, but draft task is allowed', async () => {
  for (const change of [f => f.state.projects[0].status = 'archived', f => f.task.status = 'archived', f => f.state.datasets[0].status = 'draft', f => f.state.datasets[0].projectId = 'other', f => f.state.adminSession.permissions = [], f => f.state.taskPage = 'settings']) {
    const f = storedFixture(); change(f); f.context.hydrateExpandedTask(); await tick(); assert.equal(f.requests.length, 0);
  }
  const f = await readyStoredFixture(); assert.equal(f.requests.length, 2);
});

test('stored GCP stale preview and A to B to A responses cannot adopt old reviews or discovery', async () => {
  const f = await readyStoredFixture(), gate = deferred();
  f.context.api = async () => gate.promise;
  const pending = f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  f.context.retireStoredGcpEntry(); f.context.hydrateExpandedTask(); const next = vm.runInContext('storedGcpEntry', f.context);
  gate.resolve({ fileId: 'opaque/id', confirmationToken: 'stale', sources: [], sets: [], nextCursor: null }); await pending; await tick();
  assert.equal(f.entry.review, null); assert.equal(next.review, undefined); assert.equal(f.entry.controller.signal.aborted, true);
});

test('stored GCP rows escape remote text and verify imported set ownership before read-only selection', async () => {
  const f = await readyStoredFixture(); f.state.adminSession.permissions = ['viewer.gcp.read'];
  f.entry.rows = [
    { fileId: 'imported', name: '<imported>', importedSetId: 'set', error: '<broken>', errorCode: 'invalid_gcp_input' },
    { fileId: 'units', name: '<units>', errorCode: 'gcp_units_required' },
    { fileId: 'bad', name: '<bad>', error: '<missing>' }, { fileId: 'unknown', name: '<unsupported>' },
  ];
  f.entry.sets = [{ id: 'set', datasetId: 'other' }]; f.context.paintStoredGcpSources(f.entry);
  assert.doesNotMatch(f.region.innerHTML, /stored-gcp-select|stored-gcp-review/);
  f.entry.sets = [{ id: 'set', datasetId: 'dataset' }]; f.context.paintStoredGcpSources(f.entry);
  assert.match(f.region.innerHTML, /stored-gcp-select/);
  for (const state of ['Imported','Units required','Unavailable','Unsupported']) assert.match(f.region.innerHTML, new RegExp(state));
  assert.doesNotMatch(f.region.innerHTML, /<imported>|<broken>|<units>|<missing>/);
});

test('stored GCP dispatch guard accepts same-session renewal but rejects replacement sessions and revoked grants', async () => {
  for (const mode of ['renewal', 'replacement', 'revoked']) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
    f.context.api = async (_url, options) => { await gate.promise; (await options.beforeDispatch())(); dispatched++; throw new TypeError('lost'); };
    const pending = f.context.confirmStoredGcpSource(f.entry);
    f.state.adminSession = { ...f.state.adminSession, ...(mode === 'replacement' ? { id: 'other-session' } : {}), ...(mode === 'revoked' ? { permissions: ['viewer.gcp.read'] } : {}), displayUnits: 'metric' };
    gate.resolve(); await pending; assert.equal(dispatched, mode === 'renewal' ? 1 : 0, mode);
    if (mode === 'renewal') assert.ok(f.entry.attempt, 'ambiguous dispatched outcome is retained');
    else {
      assert.equal(f.entry.attempt, null, 'known zero dispatch releases the attempt');
      f.state.adminSession.permissions = ['viewer.gcp.read', 'viewer.gcp.write'];
      f.context.api = async () => ({ fileId: 'opaque/id', confirmationToken: 'usable-fresh-review' });
      await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
      assert.equal(f.entry.review.preview.confirmationToken, 'usable-fresh-review');
    }
  }
});

test('stored GCP acknowledged points survive related read failure and a newer draft prevents auto-selection', async () => {
  for (const newer of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let selections = 0;
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); return gate.promise; };
    f.context.changeGcpSet = async () => { selections++; throw Error('related read failed'); };
    const pending = f.context.confirmStoredGcpSource(f.entry);
    if (newer) f.context.gcpWorkspace('task').draftPixel = { pixelX: 99, pixelY: 88 };
    gate.resolve({ set: { id: 'ack', datasetId: 'dataset' }, points: [{ id: 'c', role: 'control' }, { id: 'k', role: 'checkpoint' }] }); await pending;
    assert.equal(selections, newer ? 0 : 1); assert.equal(f.entry.attempt.result.points[1].role, 'checkpoint');
    assert.equal(f.state.taskDetails.task.gcp.sets[0].id, 'ack');
    assert.equal(f.context.gcpWorkspace('task').pointCache.ack[1].role, 'checkpoint');
    assert.match(f.region.innerHTML, /Refresh set list/); assert.doesNotMatch(f.region.innerHTML, /Retry same import/);
  }
});

test('stored GCP selection refresh cannot restore superseded points or a late private image', async () => {
  const f = await readyStoredFixture(), oldRead = deferred(), imageRead = deferred();
  vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  vm.runInContext(source.slice(source.indexOf('async function openGcpImage('), source.indexOf('function configureGcpImage(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'one';
  f.state.taskDetails.task.gcp.sets = [{ id: 'one' }, { id: 'two' }];
  f.context.api = async url => url.endsWith('/one') ? oldRead.promise : url.endsWith('/two') ? { set: { id: 'two' }, points: [{ id: 'two-point' }] } : { correspondences: [], images: [] };
  const old = f.context.refreshGcpWorkspace('task');
  await f.context.changeGcpSet('task', 'two');
  oldRead.resolve({ set: { id: 'one' }, points: [{ id: 'one-point' }] }); await old;
  assert.equal(workspace.pointId, 'two-point', 'late set response must not restore old points');
  const revoked = []; f.context.URL = { revokeObjectURL: url => revoked.push(url) }; f.context.queueMicrotask = () => {};
  f.context.privateGcpImage = async () => imageRead.promise;
  const oldImage = f.context.openGcpImage('task', 'old-image');
  await f.context.changeGcpPoint('task', 'newer-point');
  imageRead.resolve('blob:late'); await oldImage;
  assert.notEqual(workspace.imageUrl, 'blob:late'); assert.deepEqual(revoked, ['blob:late']);
});

test('stored GCP acknowledged import permits a fresh review but never repeats an unresolved write', async () => {
  const f = await readyStoredFixture(); reviewed(f);
  f.context.changeGcpSet = async () => {};
  f.context.api = async url => url.endsWith('import-source') ? { set: { id: 'ack', datasetId: 'dataset' }, points: [] } : { fileId: 'opaque/id', confirmationToken: 'fresh' };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.ok(f.entry.attempt.result);
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  assert.equal(f.entry.review.preview.confirmationToken, 'fresh', 'acknowledged import allows another distinct review');
  assert.equal(f.entry.attempt, null);
});

test('Main custody: cancellation blocks a renewed retry after an initial rejected dispatch', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (_url, options) => {
    (await options.beforeDispatch())(); dispatched++;
    await gate.promise;
    (await options.beforeDispatch())(); dispatched++;
    return { set: { id: 'ack', datasetId: 'dataset' }, points: [] };
  };
  const pending = f.context.confirmStoredGcpSource(f.entry);
  await tick(); assert.equal(dispatched, 1, 'first dispatch is established before cancellation');
  f.context.cancelStoredGcpReview(f.entry); gate.resolve(); await pending;
  assert.equal(dispatched, 1, 'cancelled confirmation must not resend after asynchronous renewal');
  assert.ok(f.entry.attempt.dispatched, 'unknown first outcome retains request identity');
});

test('Main custody: cancellation before any dispatch permits a fresh explicit review', async () => {
  const f = await readyStoredFixture(), gate = deferred(); reviewed(f); let dispatched = 0;
  f.context.api = async (_url, options) => { await gate.promise; (await options.beforeDispatch())(); dispatched++; throw new TypeError('lost'); };
  const pending = f.context.confirmStoredGcpSource(f.entry);
  f.context.cancelStoredGcpReview(f.entry); gate.resolve(); await pending; assert.equal(dispatched, 0);
  let previews = 0;
  f.context.api = async () => { previews++; return { fileId: 'opaque/id', confirmationToken: 'fresh' }; };
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  assert.equal(previews, 1, 'a definitely undispatched cancelled attempt must not trap later review');
  assert.equal(f.entry.review.preview.confirmationToken, 'fresh');
});

test('Main custody: permission loss during unsaved-mark dialog blocks stored-set selection', async () => {
  const f = await readyStoredFixture(), gate = deferred();
  vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'point'; workspace.activeImage = { id: 'image' }; workspace.draftPixel = { pixelX: 1, pixelY: 2 };
  f.entry.rows = [{ fileId: 'source', importedSetId: 'next' }]; f.entry.sets = [{ id: 'next', datasetId: 'dataset' }];
  f.context.dialogs.confirm = async () => gate.promise; let reads = 0; f.context.refreshGcpWorkspace = async () => { reads++; };
  const pending = f.context.selectStoredGcpSet(f.entry, 'source'); await tick();
  f.state.adminSession.permissions = []; gate.resolve(true); await pending;
  assert.equal(workspace.setId, 'old', 'permission loss must invalidate selection after the dialog'); assert.equal(reads, 0);
  assert.equal(workspace.draftPixel.pixelX, 1);
});

test('Main custody: a replacement session cannot confirm the previous session review', async () => {
  const f = await readyStoredFixture(); let writes = 0;
  f.context.api = async (url, options) => {
    if (url.endsWith('import-source-preview')) return { fileId: 'opaque/id', confirmationToken: 'token' };
    (await options.beforeDispatch())(); writes++; return { set: { id: 'ack', datasetId: 'dataset' }, points: [] };
  };
  await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); assert.ok(f.entry.review);
  f.state.adminSession = { ...f.state.adminSession, id: 'replacement' };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.equal(writes, 0, 'a new session must review the source itself');
});

test('Main custody: a delayed preview cannot be adopted after session replacement', async () => {
  const f = await readyStoredFixture(), gate = deferred(); f.context.api = async () => gate.promise;
  const pending = f.context.reviewStoredGcpSource(f.entry, 'opaque/id');
  f.state.adminSession = { ...f.state.adminSession, id: 'replacement' };
  gate.resolve({ fileId: 'opaque/id', confirmationToken: 'old-token' }); await pending;
  assert.equal(f.entry.review, null, 'the previous session preview must remain unconfirmable');
});

test('Main custody: a synthetic transport 409 does not forget an unresolved attempt', async () => {
  const f = await readyStoredFixture(); reviewed(f);
  f.context.api = async (_url, options) => { (await options.beforeDispatch())(); throw new TypeError('lost acknowledgement'); };
  await f.context.confirmStoredGcpSource(f.entry); const original = f.entry.attempt; assert.ok(original.dispatched);
  const body = original.body, key = original.key;
  f.context.api = async () => { throw Object.assign(Error('Access changed while this request was running. Please retry.'), { status: 409 }); };
  await f.context.confirmStoredGcpSource(f.entry, true);
  assert.equal(f.entry.attempt, original, 'a local transition error cannot establish that the original import did not commit');
  assert.equal(original.body, body); assert.equal(original.key, key);
});

test('Main custody: an older marker refresh cannot erase an acknowledged source set', async () => {
  const f = await readyStoredFixture(), importGate = deferred(), readGate = deferred();
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function permitGcpSelection(')), f.context);
  f.state.taskDetails.task.gcp.sets = [{ id: 'old', datasetId: 'dataset' }, { id: 'other', datasetId: 'dataset' }];
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'old-point'; reviewed(f);
  f.context.api = async (url, options) => {
    if (url.endsWith('import-source')) { (await options.beforeDispatch())(); return importGate.promise; }
    if (url.endsWith('/other')) return readGate.promise;
    return { correspondences: [], images: [] };
  };
  const importing = f.context.confirmStoredGcpSource(f.entry);
  workspace.setId = 'other'; workspace.pointId = 'other-point'; const reading = f.context.refreshGcpWorkspace('task');
  importGate.resolve({ set: { id: 'ack', datasetId: 'dataset' }, points: [] }); await importing;
  assert.ok(f.state.taskDetails.task.gcp.sets.some(set => set.id === 'ack'));
  readGate.resolve({ set: { id: 'other', datasetId: 'dataset' }, points: [{ id: 'other-point' }] }); await reading;
  assert.ok(f.state.taskDetails.task.gcp.sets.some(set => set.id === 'ack'), 'old read must not replace the merged acknowledged set list');
  assert.equal(workspace.setId, 'other'); assert.equal(workspace.pointId, 'other-point');
});

test('stored GCP real marker refresh failure retries reads without replaying import', async () => {
  const f = await readyStoredFixture(); reviewed(f);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), f.context);
  let writes = 0, markerReads = 0, fail = true;
  f.context.api = async (url, options) => {
    if (url.endsWith('import-source')) { (await options.beforeDispatch())(); writes++; return { set: { id: 'ack', datasetId: 'dataset' }, points: [{ id: 'control', role: 'control' }] }; }
    if (url.endsWith('/ack')) { markerReads++; if (fail) throw Error('real marker read failed'); return { set: { id: 'ack', datasetId: 'dataset' }, points: [{ id: 'control', role: 'control' }] }; }
    return { correspondences: [], images: [] };
  };
  await f.context.confirmStoredGcpSource(f.entry);
  assert.equal(markerReads, 1); assert.equal(writes, 1); assert.ok(f.entry.attempt.result);
  assert.match(f.region.innerHTML, /real marker read failed/);
  f.state.adminSession.permissions = ['viewer.gcp.read']; fail = false;
  const retry = { dataset: { action: 'stored-gcp-read' } };
  f.region.querySelectorAll = () => [retry]; f.context.bindStoredGcpSources(f.region);
  await retry.onclick();
  assert.equal(markerReads, 2); assert.equal(writes, 1);
  assert.equal(f.state.taskDetails.task.gcp.points[0].id, 'control');
  assert.equal(f.entry.attempt.error, null);
});

test('stored GCP declined set and point dropdowns restore actual selection without losing image draft', async () => {
  for (const kind of ['Set', 'Point']) {
    const f = await readyStoredFixture();
    vm.runInContext(source.slice(source.indexOf('async function permitGcpSelection('), source.indexOf('async function refreshGcpCandidates(')), f.context);
    const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old-set'; workspace.pointId = 'old-point'; workspace.activeImage = { id: 'image' }; workspace.draftPixel = { pixelX: 1, pixelY: 2 };
    const draft = workspace.draftPixel, image = workspace.activeImage, select = { dataset: { taskId: 'task' }, value: 'new' };
    f.context.content.querySelectorAll = () => [select]; f.context.dialogs.confirm = async () => false;
    let reads = 0; f.context.refreshGcpWorkspace = async () => { reads++; };
    await f.context[`changeGcp${kind}`]('task', 'new');
    assert.equal(select.value, kind === 'Set' ? 'old-set' : 'old-point');
    assert.equal(workspace.draftPixel, draft); assert.equal(workspace.activeImage, image); assert.equal(reads, 0);
  }
});

test('stored GCP pending marker read cannot erase a newer pixel draft', async () => {
  const f = await readyStoredFixture(), gate = deferred();
  vm.runInContext(source.match(/^function releaseGcpImage\(.+$/m)[0], f.context);
  vm.runInContext(source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function permitGcpSelection(')), f.context);
  const workspace = f.context.gcpWorkspace('task'); workspace.setId = 'old'; workspace.pointId = 'missing'; workspace.activeImage = { id: 'image' };
  f.state.taskDetails.task.gcp.sets = [{ id: 'old', datasetId: 'dataset' }];
  f.context.api = async url => url.endsWith('/old') ? gate.promise : { correspondences: [], images: [] };
  const pending = f.context.refreshGcpWorkspace('task');
  const draft = workspace.draftPixel = { pixelX: 5, pixelY: 6 };
  gate.resolve({ set: { id: 'old', datasetId: 'dataset' }, points: [{ id: 'different' }] }); await pending;
  assert.equal(workspace.draftPixel, draft); assert.equal(workspace.pointId, 'missing');
});

test('stored GCP explicit m and ftUS previews succeed through same-session renewal and confirmation', async () => {
  for (const unit of ['m', 'ftUS']) {
    const f = await readyStoredFixture(); f.entry.rows[0].errorCode = 'gcp_units_required'; f.entry.rows[0].importable = false;
    const requests = [];
    f.context.api = async (url, options) => {
      f.state.adminSession = { ...f.state.adminSession, renewed: true };
      (await options.beforeDispatch())(); requests.push({ url, body: JSON.stringify(options.body) });
      return url.endsWith('import-source-preview') ? { fileId: 'opaque/id', confirmationToken: 'unit-token' } : { set: { id: 'ack', datasetId: 'dataset' }, points: [] };
    };
    f.context.changeGcpSet = async () => {};
    await f.context.reviewStoredGcpSource(f.entry, 'opaque/id'); assert.equal(requests.length, 0);
    await f.context.previewStoredGcpSource(f.entry, unit); assert.equal(requests.length, 1);
    await f.context.confirmStoredGcpSource(f.entry);
    assert.equal(requests.length, 2); assert.ok(f.entry.attempt.result);
    assert.deepEqual(JSON.parse(requests[1].body), { fileId: 'opaque/id', declarations: { linearUnit: unit }, confirmationToken: 'unit-token' });
  }
});

test('stored GCP stale-preview requires new review while idempotency_in_progress retains exact retry', async () => {
  for (const code of ['gcp_source_preview_stale', 'idempotency_in_progress']) {
    const f = await readyStoredFixture(); reviewed(f); let writes = 0;
    f.context.api = async (_url, options) => { (await options.beforeDispatch())(); writes++; throw Object.assign(Error(code), { status: 409, code, serverResponse: true }); };
    await f.context.confirmStoredGcpSource(f.entry);
    assert.equal(writes, 1);
    if (code === 'gcp_source_preview_stale') {
      assert.equal(f.entry.attempt, null); assert.equal(f.entry.review, null);
      await f.context.confirmStoredGcpSource(f.entry, true); assert.equal(writes, 1);
    } else {
      const attempt = f.entry.attempt, body = attempt.body, key = attempt.key;
      await f.context.confirmStoredGcpSource(f.entry, true);
      assert.equal(writes, 2); assert.equal(f.entry.attempt, attempt); assert.equal(attempt.body, body); assert.equal(attempt.key, key);
    }
  }
});

test('stored GCP shipped transport cancellation stops 401 renewal replay and preserves same-scope retry', async () => {
  for (const cancel of [false, true]) {
    const f = await readyStoredFixture(), gate = deferred(); reviewed(f);
    const calls = [];
    Object.assign(f.context, {
      workspaceRecovery: { wait: async () => {}, isPaused: () => false },
      workspaceRenewal: { waitForRenewal: async () => { await gate.promise; f.state.adminSession = { ...f.state.adminSession, renewed: true }; return true; } },
      responseError: (message, status) => Object.assign(Error(message), { status }), clearWorkspaceAuthorization() { throw Error('unexpected authorization clearing'); },
      fetch: async (url, init) => { calls.push({ url, init }); return { status: calls.length === 1 ? 401 : 201, ok: calls.length > 1, json: async () => ({ set: { id: 'ack', datasetId: 'dataset' }, points: [] }) }; },
    });
    vm.runInContext(source.slice(source.indexOf('async function workspaceFetch('), source.indexOf('async function mutate(')), f.context);
    f.context.changeGcpSet = async () => {};
    const pending = f.context.confirmStoredGcpSource(f.entry); await tick(); assert.equal(calls.length, 1);
    if (cancel) f.context.cancelStoredGcpReview(f.entry);
    gate.resolve(); await pending;
    assert.equal(calls.length, cancel ? 1 : 2);
    if (cancel) { assert.ok(f.entry.attempt.dispatched); await f.context.confirmStoredGcpSource(f.entry, true); assert.equal(calls.length, 2); }
    assert.equal(calls[0].init.body, calls[1].init.body); assert.equal(calls[0].init.headers['Idempotency-Key'], calls[1].init.headers['Idempotency-Key']);
    assert.ok(f.entry.attempt.result);
  }
});

function gcpUiFixture() {
  const context = { ...searchPolicy, state: { gcpWorkspaces: {}, adminSession: { displayUnits: 'imperial' } },
    can: () => false, esc: value => String(value ?? ''), empty: value => `<p>${value}</p>`,
    field: (label, name, attrs) => `<label>${label}<input name="${name}" ${attrs}></label>`,
    button: () => '', badge: () => '', toast() { context.toasts++; }, toasts: 0, refreshes: 0,
    async refreshGcpWorkspace() { context.refreshes++; } };
  for (const name of ['gcpWorkspace', 'gcpPanel', 'refreshGcpCandidates', 'gcpCheckpointSection', 'gcpHeight', 'gcpPointOptionName', 'gcpPointName']) {
    const declaration = source.match(new RegExp(`^(?:async )?function ${name}\\([^\\n]+$`, 'm'))?.[0];
    assert.ok(declaration, name);
    vm.runInNewContext(declaration, context);
  }
  const task = { id: 'task-1', datasetId: 'dataset-1', status: 'draft' }, dataset = { id: 'dataset-1' };
  context.render = () => context.gcpPanel(task, dataset, { sets: [{ id: 'set-1', displayName: 'Survey', pointCount: 1 }], points: [], candidates: [], correspondences: [] });
  return context;
}

test('actual GCP panel renders 50 feet or 15.24 metres and retains a custom SI radius', () => {
  const f = gcpUiFixture();
  const imperial = f.render();
  assert.match(imperial, /Radius \(feet\)/);
  assert.match(imperial, /name="radius"[^>]*value="50"/);
  assert.match(imperial, /value="radius" selected/);
  assert.match(imperial, /step="any"/);
  f.state.adminSession.displayUnits = 'metric';
  assert.match(f.render(), /Radius \(metres\)/);
  assert.match(f.render(), /name="radius"[^>]*value="15\.24"/);
  f.gcpWorkspace('task-1').radiusM = 38.1;
  assert.match(f.render(), /name="radius"[^>]*value="38\.1"/);
});

test('radius submit uses the units shown on the form even if a renewal changed display preference', async () => {
  const f = gcpUiFixture(); f.render();
  f.state.adminSession.displayUnits = 'metric';
  const form = { dataset: { taskId: 'task-1', radiusUnits: 'imperial' },
    elements: { mode: { value: 'radius' }, radius: { value: '50' } } };
  await f.refreshGcpCandidates({ preventDefault() {}, currentTarget: form });
  assert.equal(f.gcpWorkspace('task-1').radiusM, 15.24);
  assert.equal(f.refreshes, 1); assert.equal(f.toasts, 0);
  form.elements.radius.value = '0';
  await f.refreshGcpCandidates({ preventDefault() {}, currentTarget: form });
  assert.equal(f.gcpWorkspace('task-1').radiusM, 15.24);
  assert.equal(f.refreshes, 1); assert.equal(f.toasts, 1);
});

test('task GCP workspace selects authoritative sets and points before bounded image ranking', () => {
  for (const value of [
    'gcp-set-select', 'gcp-point-select', 'Control-point set', 'Control point',
    'Auto radius', 'Fixed radius', 'Nearest images', 'visibility not confirmed',
  ]) assert.ok(source.includes(value), value);
  assert.match(source, /\/api\/v1\/gcp-sets\/\$\{encodeURIComponent\(workspace\.setId\)\}/);
  assert.match(source, /\/gcp-images\?\$\{query\}/);
  assert.match(source, /limit:'24'/);
  assert.match(source, /query\.set\('radiusM',String\(workspace\.radiusM\)\)/);
  assert.match(source, /\.slice\(0,100\)/);
});

test('private source images use the staff bearer and a no-store object URL lifecycle', () => {
  assert.match(source, /gcp-images\/\$\{encodeURIComponent\(fileId\)\}\/content/);
  assert.match(source, /Authorization:`Bearer \$\{state\.token\}`/);
  assert.match(source, /Accept:'image\/\*'/);
  assert.match(source, /cache:'no-store'/);
  assert.match(source, /startsWith\('image\/'\)/);
  assert.match(source, /URL\.createObjectURL\(await response\.blob\(\)\)/);
  assert.match(source, /URL\.revokeObjectURL\(workspace\.imageUrl\)/);
  assert.doesNotMatch(source, /<img[^>]+\/api\/v1\/datasets/);
});

test('image clicks and numeric fields create update and delete exact correspondences', () => {
  for (const value of ['Pixel X', 'Pixel Y', 'Save mark', 'Update mark', 'Saved correspondences'])
    assert.ok(source.includes(value), value);
  assert.match(source, /event\.clientX-rect\.left/);
  assert.match(source, /image\.naturalWidth\/rect\.width/);
  assert.match(source, /event\.clientY-rect\.top/);
  assert.match(source, /image\.naturalHeight\/rect\.height/);
  assert.match(source, /\/api\/v1\/tasks\/\$\{encodeURIComponent\(taskId\)\}\/gcp-correspondences/);
  assert.match(source, /\/api\/v1\/gcp-correspondences\/\$\{encodeURIComponent\(existing\.id\)\}/);
  assert.match(source, /method:'PATCH',body:\{pixelX,pixelY\}/);
  assert.match(source, /method:'DELETE'/);
  assert.match(source, /await dialogs\.confirm\('Delete this saved image correspondence\?',/);
});

test('marking layout is bounded responsive and preserves exact import provenance confirmation', () => {
  for (const selector of ['.gcp-marker-workspace', '.gcp-candidates', '.gcp-image-stage', '.gcp-marker', '.gcp-pixel-fields'])
    assert.ok(css.includes(selector), selector);
  assert.match(css, /\.gcp-candidates\{[^}]*max-height:360px[^}]*overflow:auto/);
  assert.match(css, /max-height:min\(62vh,680px\)/);
  assert.match(css, /@media\(max-width:1000px\)[\s\S]*\.gcp-marker-workspace/);
  assert.match(css, /@media\(max-width:720px\)[\s\S]*\.gcp-pixel-fields/);
  assert.match(source, /\/gcp-sets\/import-preview/);
  assert.match(source, /confirmationToken:preview\.confirmationToken/);
  assert.match(source, /preview\.provenance\?\.coordinateSystem/);
  assert.doesNotMatch(source, /NAD83 \/ Wisconsin Central|value="NAVD88"/);
});

test('staff set each point as control or checkpoint, and checkpoints are labelled in the point list', () => {
  assert.match(source, /class="gcp-role-select"/);
  assert.match(source, /<option value="control"[^>]*>Control<\/option><option value="checkpoint"[^>]*>Checkpoint<\/option>/);
  assert.match(source, /\/api\/v1\/gcp-points\/\$\{encodeURIComponent\(pointId\)\}`,\{method:'PATCH',body:\{role\}\}/);
  assert.match(source, /querySelectorAll\('\.gcp-role-select'\)\.forEach\(select=>select\.onchange=\(\)=>changeGcpRole\(/);
  assert.match(source, /point\?\.role==='checkpoint'\?' · checkpoint':''/);
});

test('the GCP panel shows checkpoint accuracy for the task latest run', () => {
  assert.match(source, /\/api\/v1\/attempts\/\$\{encodeURIComponent\(latestAttemptId\)\}\/gcp-checkpoints/);
  assert.match(source, /<h4>Checkpoint accuracy<\/h4>/);
  assert.match(source, /<th>Checkpoint<\/th><th>Surveyed<\/th><th>DSM<\/th><th>DSM − surveyed<\/th>/);
  assert.match(source, /RMSE \$\{esc\(gcpHeight\(summary\.rmseZM,units\)\)\}/);
  assert.match(source, /vertical only/);
  assert.match(source, /awaiting_output:'Waiting for this run to finish\.'/);
  assert.ok(css.includes('.gcp-checkpoint-table'));
});

test('checkpoint accuracy renders residuals in feet, statuses for unmeasured points, and nothing without checkpoints', () => {
  const context = gcpUiFixture();
  assert.equal(context.gcpCheckpointSection({ reportStatus: 'no_checkpoints', checkpoints: [] }, 'imperial'), '');
  const ready = context.gcpCheckpointSection({ reportStatus: 'ready', checkpoints: [], report: {
    summary: { rmseZM: 0.03048, meanZM: -0.01524, measuredCount: 1, checkpointCount: 2 },
    points: [{ externalId: 'CHK1', label: 'CHK1', elevationM: 100, dsmZM: 100.03048, dzM: 0.03048, status: 'measured' },
      { externalId: 'CHK2', label: 'CHK2', elevationM: 101, dsmZM: null, dzM: null, status: 'outside_dsm' }] } }, 'imperial');
  assert.match(ready, /RMSE 0\.10 ft/);
  assert.match(ready, /mean -0\.05 ft/);
  assert.match(ready, /<td>CHK1<\/td><td>328\.08 ft<\/td><td>328\.18 ft<\/td><td>\+0\.10 ft<\/td>/);
  assert.match(ready, /<td>CHK2<\/td>.*Outside DSM/);
  const waiting = context.gcpCheckpointSection({ reportStatus: 'awaiting_output', report: null,
    checkpoints: [{ externalId: 'CHK1', label: 'CHK1', elevationM: 100 }] }, 'metric');
  assert.match(waiting, /Waiting for this run to finish\./);
  assert.match(waiting, /<td>CHK1<\/td><td>100\.000 m<\/td><td>—<\/td><td>—<\/td>/);
});
