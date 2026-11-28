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
    content: { querySelector: () => region }, can: p => state.adminSession.permissions.includes(p), workspaceAuthorizationClearing: false,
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
function reviewed(f) { f.entry.sourceId = 'opaque/id'; f.entry.review = { body: { fileId: 'opaque/id' }, preview: { confirmationToken: 'token' } }; }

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
    assert.ok(f.entry.attempt, 'ambiguous/unresolved attempt is retained, not new authority');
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
