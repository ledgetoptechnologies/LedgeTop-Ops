'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const auth = require('../server/auth');
const { openDatabase } = require('../server/database');
const { ViewerRepository } = require('../server/repository');
const { ProcessingRepository } = require('../server/processingRepository');
const { createProcessingApi } = require('../server/processingApi');
const { NodeOdmProvider } = require('../server/nodeOdmProvider');

// Beau's presets: his High-Res 2D and High-Res 3D exports, independent of the server seed.
const highRes2d = { 'auto-boundary': true, crop: 1, 'use-hybrid-bundle-adjustment': true, 'use-exif': true,
  'pc-filter': 2, 'pc-classify': true, dsm: true, dtm: true, 'dem-resolution': 1, 'orthophoto-resolution': 1, 'orthophoto-cutline': true };
const highRes3d = { 'auto-boundary': true, crop: 1, 'feature-quality': 'ultra', 'min-num-features': 40000,
  'matcher-neighbors': 16, 'use-exif': true, 'pc-filter': 2, 'pc-classify': true, 'mesh-octree-depth': 12, 'mesh-size': 600000,
  'texturing-keep-unseen-faces': true, dsm: true, dtm: true, 'dem-resolution': 1, 'orthophoto-resolution': 1,
  'orthophoto-cutline': true, 'use-3dmesh': true, '3d-tiles': true };
const yours = [
  ['high-res-2d-with-3d', 'High-res 2D + 3D', { ...highRes2d, 'use-3dmesh': true, '3d-tiles': true }],
  ['high-res-2d-only', 'High-res 2D only', { ...highRes2d, 'skip-3dmodel': true, '3d-tiles': false }],
  ['high-res-3d', 'High-res 3D', highRes3d],
  ['large-3d', 'High-res large 3D', { ...highRes3d, split: 400, 'split-overlap': 150 }],
];
const nodeOdx = ['standard', 'high-quality', 'quick-preview', 'orthophoto', 'model-3d', 'custom'];
const requested = yours.map(([id, name, options]) => [id, name, Object.entries(options)]);
const expectedOptions = entries => Object.fromEntries(entries.map(([name, value]) =>
  [name, typeof value === 'string' && /^\d*\.?\d+$/.test(value) ? Number(value) : value]));
const requiredOutputs = { 'pc-ept': true, gltf: true, '3d-tiles': true };
const noViewer3d = { 'pc-ept': true, gltf: false, '3d-tiles': false };
const floatOptions = new Set(['crop', 'pc-sample', 'pc-filter', 'dem-resolution', 'orthophoto-resolution']);

async function harness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ltds-built-in-presets-'));
  const database = openDatabase(path.join(root, 'viewer.sqlite'));
  const repository = new ViewerRepository(database), processing = new ProcessingRepository(database);
  const token = 'built-in-preset-test-token-000000000000000';
  processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:presets',
    permissions: ['viewer.processing.write', 'viewer.processing.read'], displayUnits: 'imperial',
    expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const project = processing.createProject({ displayName: 'Preset test' });
  const dataset = processing.createDataset({ projectId: project.id, displayName: 'Photos',
    storageMode: 'managed', rootKey: 'datasets', relativePath: crypto.randomUUID() });
  const empty = crypto.createHash('sha256').digest('hex');
  processing.finalizeDataset(dataset.id, [{ relativePath: 'photo.jpg', byteSize: 0, sha256: empty }], empty);
  const provider = processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  const values = Object.assign({}, ...requested.map(([, , entries]) => expectedOptions(entries)), requiredOutputs,
    { 'fast-orthophoto': false, 'skip-3dmodel': false, 'pc-quality': 'low' });
  const capabilities = { options: Object.entries(values).map(([name, value]) => ({ name,
    type: typeof value === 'boolean' ? 'bool' : typeof value === 'number' ? floatOptions.has(name) ? 'float' : 'int' : 'enum',
    ...(typeof value === 'string' ? { domain: name === 'feature-quality' ? ['low', 'medium', 'high', 'ultra'] : name === 'pc-quality' ? ['low', 'medium', 'high'] : ['dataset'] } : {}),
  })) };
  processing.updateProviderCapabilities(provider.id, { capabilities, fingerprint: 'a'.repeat(64), health: 'healthy' });
  const app = express();
  app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
  app.use(createProcessingApi({ repository, processing, storage: {} }));
  const server = await new Promise(resolve => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const submit = (presetId, options = {}) => fetch(`${base}/api/v1/task-submissions`, { method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ submissionId: crypto.randomUUID(), projectId: project.id, datasetId: dataset.id,
      taskDisplayName: 'Preset task', providerId: provider.id, presetId, options }),
  });
  return { processing, provider, capabilities, database, project, dataset, submit };
}

test('a new database lists NodeODX built-ins as read-only and your four presets as editable', async t => {
  const { processing, database } = await harness(t);
  const presets = processing.listPresets();
  assert.deepEqual(presets.filter(preset => preset.builtIn).map(preset => preset.id).sort(), [...nodeOdx].sort());
  assert.deepEqual(presets.slice(0, 4).map(preset => preset.displayName),
    ['High-res 2D + 3D', 'High-res 2D only', 'High-res 3D', 'High-res large 3D'], 'yours come first');
  for (const [id, displayName, options] of yours) {
    const preset = processing.getPreset(id);
    assert.equal(preset.displayName, displayName);
    assert.equal(preset.builtIn, false);
    assert.equal(preset.enabled, true);
    assert.deepEqual(preset.options, options);
  }
  const names = presets.map(preset => preset.displayName.toLowerCase());
  assert.equal(new Set(names).size, names.length, 'no two presets share a name');
  assert.ok(processing.updatePreset('high-res-3d', { displayName: 'High-res 3D', options: { ...highRes3d, 'mesh-size': 500000 } }));
  assert.ok(processing.deletePreset('large-3d'));
  new ProcessingRepository(database);
  assert.equal(processing.getPreset('high-res-3d').options['mesh-size'], 500000, 'edits survive restart');
  assert.equal(processing.getPreset('large-3d'), undefined, 'deletions survive restart');
});

test('older databases turn the read-only Beau presets into his presets in place and keep task references', async t => {
  const { processing, provider, project, dataset, database } = await harness(t);
  database.prepare("DELETE FROM processing_presets WHERE id='high-res-2d-only'").run();
  for (const [id, name] of [['large-3d', 'Large 3D'], ['high-res-2d-with-3d', 'High-Res 2D WITH 3D'], ['high-res-3d', 'High-Res 3D']])
    database.prepare('UPDATE processing_presets SET built_in=1,display_name=?,options_json=? WHERE id=?').run(name, '{"pc-quality":"low"}', id);
  const clash = processing.createPreset({ displayName: 'High-res 2D only', options: { dsm: false } });
  const task = processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Old task' });
  const attempt = processing.createAttempt({ taskId: task.id, providerId: provider.id, presetId: 'large-3d', options: { 'pc-quality': 'low' } });
  new ProcessingRepository(database);
  for (const [id, name, options] of yours) {
    const preset = processing.getPreset(id);
    assert.equal(preset.builtIn, false);
    assert.equal(preset.displayName, id === 'high-res-2d-only' ? 'High-res 2D only 2' : name);
    assert.deepEqual(preset.options, options);
  }
  assert.deepEqual(processing.getPreset(clash.id), clash);
  assert.equal(processing.getAttempt(attempt.id).presetId, 'large-3d');
  assert.deepEqual(processing.getAttempt(attempt.id).options, { 'pc-quality': 'low' });
  const before = processing.listPresets();
  new ProcessingRepository(database);
  assert.deepEqual(processing.listPresets(), before, 'migration is idempotent');
});

test('preset names never collide with built-ins or each other', async t => {
  const { processing } = await harness(t);
  for (const name of ['standard', 'HIGH-RES 3D'])
    assert.throws(() => processing.createPreset({ displayName: name, options: {} }), { code: 'preset_name_taken' });
  assert.throws(() => processing.updatePreset('high-res-3d', { displayName: 'Quick preview' }), { code: 'preset_name_taken' });
  assert.equal(processing.updatePreset('high-res-3d', { displayName: 'high-res 3d' }).displayName, 'high-res 3d', 'renaming in place is fine');
  // Older databases may already hold duplicate names; those presets stay editable without a rename.
  processing.database.prepare("UPDATE processing_presets SET display_name='Standard' WHERE id='large-3d'").run();
  assert.equal(processing.updatePreset('large-3d', { enabled: false }).enabled, false);
});

test('legacy Quick Preview seed drops only fast-orthophoto and keeps disabled state and attempt snapshots', async t => {
  const { processing, provider, project, dataset, database } = await harness(t);
  const oldOptions = { 'fast-orthophoto': true, 'pc-quality': 'low' };
  database.prepare("UPDATE processing_presets SET options_json=?,enabled=0 WHERE id='quick-preview' AND built_in=1")
    .run(JSON.stringify(oldOptions));
  const task = processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Legacy preset snapshot' });
  const attempt = processing.createAttempt({ taskId: task.id, providerId: provider.id, presetId: 'quick-preview', options: oldOptions });
  new ProcessingRepository(database);
  assert.deepEqual(processing.getPreset('quick-preview').options, { 'pc-quality': 'low' });
  assert.equal(processing.getPreset('quick-preview').enabled, false);
  assert.deepEqual(processing.getAttempt(attempt.id).options, oldOptions);

  const altered = await harness(t);
  const changedOptions = { 'fast-orthophoto': true, 'pc-quality': 'high' };
  altered.database.prepare("UPDATE processing_presets SET options_json=? WHERE id='quick-preview' AND built_in=1")
    .run(JSON.stringify(changedOptions));
  new ProcessingRepository(altered.database);
  assert.deepEqual(altered.processing.getPreset('quick-preview').options, changedOptions);
});

test('each preset submits exact overrides and serializes typed NodeODM options without cross-preset defaults', async t => {
  const { submit, database } = await harness(t);
  for (const [id, , entries] of requested) {
    const response = await submit(id);
    assert.equal(response.status, 201, await response.clone().text());
    const { attempt } = await response.json();
    const expected = { ...expectedOptions(entries), ...(id === 'high-res-2d-only' ? noViewer3d : requiredOutputs) };
    assert.deepEqual(attempt.options, expected);
    assert.equal(Object.hasOwn(attempt.options, 'pc-quality'), false);
    let received;
    const node = new NodeOdmProvider({ endpoint: 'http://node.test', fetchImpl: async (_url, init) => {
      received = JSON.parse(init.body.get('options'));
      return new Response(JSON.stringify({ uuid: attempt.providerTaskId }), { headers: { 'content-type': 'application/json' } });
    } });
    await node.initialize({ uuid: attempt.providerTaskId, name: id, options: attempt.options });
    assert.deepEqual(Object.fromEntries(received.map(({ name, value }) => [name, value])), expected);
  }
  const overridden = await submit('large-3d', { 'mesh-size': 500000 });
  assert.equal(overridden.status, 201);
  assert.equal((await overridden.json()).attempt.options['mesh-size'], 500000);

  assert.equal(database.prepare('SELECT COUNT(*) n FROM processing_attempts').get().n, requested.length + 1);
});

test('turning 3D off turns 3D tiles off instead of rejecting the task', async t => {
  const { submit } = await harness(t);
  for (const options of [{ 'skip-3dmodel': true }, { 'skip-3dmodel': true, '3d-tiles': true }, { 'skip-3dmodel': true, '3d-tiles': false, gltf: false },
    { 'fast-orthophoto': true }, { 'fast-orthophoto': true, '3d-tiles': true, 'pc-ept': true }]) {
    for (const presetId of ['quick-preview', 'high-res-3d']) {
      const response = await submit(presetId, options);
      assert.equal(response.status, 201, `${presetId} ${JSON.stringify(options)}: ${await response.clone().text()}`);
      const { attempt } = await response.json();
      assert.deepEqual({ 'pc-ept': attempt.options['pc-ept'], gltf: attempt.options.gltf, '3d-tiles': attempt.options['3d-tiles'] }, noViewer3d);
    }
  }
  const twoD = await submit('high-res-2d-only', { 'skip-3dmodel': false });
  assert.equal(twoD.status, 201);
  assert.equal((await twoD.json()).attempt.options['3d-tiles'], true, 'turning 3D back on restores 3D outputs');
  const off = await submit('high-res-3d', { '3d-tiles': false });
  assert.equal(off.status, 400, 'a 3D task still needs 3D tiles');
  assert.equal((await off.json()).code, 'required_output_cannot_be_disabled');
  const noEpt = await submit('high-res-2d-only', { 'pc-ept': false });
  assert.equal(noEpt.status, 400, 'EPT stays on: NodeODM builds it for every task');
});

test('High-Res 3D uses node defaults for depthmap and pc-quality; explicit unsupported overrides still fail', async t => {
  const { processing, provider, capabilities, submit, database } = await harness(t);
  processing.updateProviderCapabilities(provider.id, { capabilities: { ...capabilities,
    options: capabilities.options.filter(option => option.name !== 'depthmap-resolution') },
    fingerprint: 'b'.repeat(64), health: 'healthy' });
  const response = await submit('high-res-3d', { 'depthmap-resolution': 1280 });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, 'invalid_provider_option');
  assert.equal(database.prepare('SELECT COUNT(*) n FROM processing_attempts').get().n, 0);
  assert.equal(Object.hasOwn(processing.getPreset('high-res-3d').options, 'depthmap-resolution'), false);
  const supported = await submit('high-res-3d');
  assert.equal(supported.status, 201);
  const { attempt } = await supported.json();
  assert.equal(Object.hasOwn(attempt.options, 'depthmap-resolution'), false);
  assert.equal(Object.hasOwn(attempt.options, 'pc-quality'), false);
});
