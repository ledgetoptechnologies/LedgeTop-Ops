'use strict';
// A server import finalizes as soon as its photos are moved; their hashes follow in the same operation.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const auth = require('../server/auth');
const storageManager = require('../server/storageManager');
const { StorageManager } = storageManager;
const { openDatabase } = require('../server/database');
const { ProcessingRepository, PENDING_SHA256 } = require('../server/processingRepository');
const { ViewerRepository } = require('../server/repository');
const { createProcessingApi } = require('../server/processingApi');
const { mountGcpRoutes } = require('../server/gcpApi');
const { selectPhotos, copyTaskPhotos } = require('../server/taskPhotoImports');

// The serial manifest of pendingDataset's single photo.
const ONE_MANIFEST = crypto.createHash('sha256').update(JSON.stringify([{ relativePath: 'DJI_0001.JPG', byteSize: 9, sha256: crypto.createHash('sha256').update('photo one').digest('hex') }])).digest('hex');
const WORKER = 'dataset-worker-a', leaseUntil = () => new Date(Date.now() + 600_000).toISOString();
const linuxOnly = { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' };
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hash-state-'));
  const config = { datasetsMount: path.join(root, 'datasets'), modelsMount: path.join(root, 'models'), cacheMount: path.join(root, 'cache'), trashMount: path.join(root, 'trash'), datasetImportMount: path.join(root, 'imports'), storageReserveBytes: 0, storageReservePercent: 0 };
  Object.values(config).filter(value => typeof value === 'string').forEach(dir => fs.mkdirSync(dir, { recursive: true }));
  const database = openDatabase(path.join(root, 'viewer.sqlite'));
  const processing = new ProcessingRepository(database), repository = new ViewerRepository(database), storage = new StorageManager(config);
  const project = processing.createProject({ displayName: 'Example project' });
  const provider = processing.upsertProvider({ type: 'nodeodm', displayName: 'Example node', endpoint: 'http://127.0.0.1:3000', enabled: true });
  processing.updateProviderCapabilities(provider.id, { capabilities: { engine: 'odm', engineVersion: '3.5.6', options: [{ name: 'dsm', type: 'bool', value: false }] }, fingerprint: 'fp', health: 'healthy' });
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const photo = (relative, body) => { const file = path.join(config.datasetImportMount, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); return file; };
  // A queued New task server import, as the copy endpoint creates it.
  const serverImport = (paths) => {
    const selected = selectPhotos(storage, paths), id = crypto.randomUUID();
    const dataset = processing.createDataset({ projectId: project.id, displayName: `Import ${id.slice(0, 8)}`, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', relativePath: id, status: 'finalizing', metadata: { rawPhotoCopy: true } });
    const payload = { rawPhotoCopy: true, moveSources: true, files: selected.files, sources: selected.sources, byteSize: selected.byteSize };
    const t0 = new Date().toISOString(), operationId = crypto.randomUUID();
    database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,lease_owner,lease_expires_at,attempt_count,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:test',NULL,?,?,'leased',?,?,1,?,?,?)").run(operationId, dataset.id, JSON.stringify(payload), WORKER, leaseUntil(), t0, t0, t0);
    return { dataset, selected, operationId, operation: { id: operationId, dataset_id: dataset.id, payload_json: JSON.stringify(payload), lease_owner: WORKER, attempt_count: 1 } };
  };
  const submit = (datasetId) => processing.createTaskSubmission({ subject: 'ops:test', submissionId: crypto.randomUUID(), requestHash: crypto.randomBytes(32).toString('hex'), projectId: project.id, datasetId, taskDisplayName: 'Example task', providerId: provider.id, options: { dsm: true }, capabilityFingerprint: 'fp' });
  return { root, config, database, processing, repository, storage, project, provider, photo, serverImport, submit };
}
// The manifest the serial import computed before hashes moved after finalize: the payload's photos, then its sources.
const serialManifest = (selected, bodies) => sha256(JSON.stringify([...selected.files, ...selected.sources].map(file => ({ relativePath: file.relativePath, byteSize: file.byteSize, sha256: sha256(bodies[file.sourcePath]) }))));
const noop = async () => {};

test('migration 96 adds a verified-by-default hash state and its index', t => {
  const database = openDatabase(':memory:'); t.after(() => database.close());
  const column = database.prepare('PRAGMA table_info(dataset_files)').all().find(item => item.name === 'hash_state');
  assert.equal(column.dflt_value, "'verified'"); assert.equal(column.notnull, 1);
  assert.ok(database.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='dataset_files_hash_pending'").get());
  assert.equal(database.prepare("SELECT name FROM schema_migrations WHERE version=96").get().name, 'dataset_file_hash_state');
  const processing = new ProcessingRepository(database), project = processing.createProject({ displayName: 'Example project' });
  const dataset = processing.createDataset({ projectId: project.id, displayName: 'Uploaded', storageMode: 'managed', rootKey: 'datasets', status: 'finalizing' });
  const done = processing.finalizeDataset(dataset.id, [{ relativePath: 'a.jpg', byteSize: 1, sha256: sha256('a') }], sha256('m'));
  assert.equal(done.hashState, 'verified'); assert.equal(done.files[0].hashState, 'verified'); assert.equal(done.files[0].sha256, sha256('a'));
});

test('a server import is finalized with pending rows before any photo is hashed, then every row is verified with the serial manifest', linuxOnly, async t => {
  const f = fixture(t), bodies = { 'job/a.jpg': 'first photo', 'job/b.jpg': 'second photo', 'job/sub/c.jpg': 'third', 'job/points.csv': 'Name,Easting\n' };
  for (const [relative, body] of Object.entries(bodies)) f.photo(relative, body);
  const { dataset, selected, operation } = f.serverImport(['job']);
  const finalize = f.processing.finalizeDataset.bind(f.processing);
  let atFinalize;
  f.processing.finalizeDataset = (...args) => (atFinalize = finalize(...args));
  const result = await copyTaskPhotos(operation, f, noop, new AbortController().signal);
  assert.equal(atFinalize.status, 'finalized', 'usable before hashing');
  assert.equal(atFinalize.hashState, 'pending');
  assert.equal(atFinalize.manifestSha256, null, 'no manifest while hashes are pending');
  assert.equal(atFinalize.hashVerifiedCount, 1, 'only the survey CSV is verified at finalize');
  assert.deepEqual(atFinalize.files.map(file => [file.relativePath, file.hashState, file.sha256]),
    [['job/a.jpg', 'pending', null], ['job/b.jpg', 'pending', null], ['job/points.csv', 'verified', sha256(bodies['job/points.csv'])], ['job/sub/c.jpg', 'pending', null]]);
  assert.ok(!JSON.stringify(atFinalize).includes(PENDING_SHA256), 'the sentinel is never serialized');
  assert.equal(atFinalize.files[0].metadata.identity.byteSize, bodies['job/a.jpg'].length);
  assert.equal(result.dataset.hashState, 'verified');
  assert.equal(result.dataset.hashVerifiedCount, undefined);
  assert.equal(result.dataset.manifestSha256, serialManifest(selected, bodies), 'the manifest matches the serial import');
  for (const file of result.dataset.files) assert.equal(file.sha256, sha256(bodies[file.metadata.sourcePath]));
  assert.equal(f.database.prepare('SELECT COUNT(*) n FROM dataset_files WHERE sha256=?').get(PENDING_SHA256).n, 0);
  assert.equal(f.processing.datasetHashState(dataset.id), 'verified');
});

test('a photo changed after the move fails its row and the import; the dataset stays blocked for processing', linuxOnly, async t => {
  const f = fixture(t); f.photo('job/a.jpg', 'first photo'); f.photo('job/b.jpg', 'second photo');
  const { dataset, operation } = f.serverImport(['job']);
  const finalize = f.processing.finalizeDataset.bind(f.processing);
  f.processing.finalizeDataset = (...args) => { const done = finalize(...args); fs.appendFileSync(f.storage.resolve('datasets', `${dataset.relativePath}/job/b.jpg`), '!'); return done; };
  await assert.rejects(copyTaskPhotos(operation, f, noop, new AbortController().signal), { code: 'dataset_hash_failed' });
  const blocked = f.processing.getDataset(dataset.id, true);
  assert.equal(blocked.hashState, 'failed');
  assert.deepEqual(blocked.files.map(file => [file.hashState, file.sha256]), [['verified', sha256('first photo')], ['failed', null]]);
  assert.equal(blocked.manifestSha256, null);
  const task = f.processing.createTask({ projectId: f.project.id, datasetId: dataset.id, displayName: 'Blocked task' });
  assert.throws(() => f.processing.createAttempt({ taskId: task.id, providerId: f.provider.id }), { code: 'dataset_hash_failed' });
  assert.throws(() => f.submit(dataset.id), { code: 'dataset_hash_failed' });
  await assert.rejects(copyTaskPhotos(operation, f, noop, new AbortController().signal), { code: 'dataset_hash_failed' }, 'a retry does not re-hash a failed row');
});

test('a retry after an interruption while hashing hashes only the rows that are still pending', linuxOnly, async t => {
  const f = fixture(t), bodies = {};
  for (let index = 0; index < 8; index++) { bodies[`job/p${index}.jpg`] = `photo ${index}`; f.photo(`job/p${index}.jpg`, bodies[`job/p${index}.jpg`]); }
  const { dataset, selected, operation } = f.serverImport(['job']);
  // The first hashing progress report (a lease check) fails, as a lost lease would. Hashing starts once the dataset is
  // finalized; the move's own reports (5%-95%) come before that.
  await assert.rejects(copyTaskPhotos(operation, f, async () => { if (f.processing.getDataset(dataset.id, true).status === 'finalized') throw Object.assign(new Error('lease lost'), { code: 'operation_lease_lost' }); }, new AbortController().signal), { code: 'operation_lease_lost' });
  const interrupted = f.processing.getDataset(dataset.id, true), pending = interrupted.files.filter(file => file.hashState === 'pending').map(file => file.id).sort();
  assert.equal(interrupted.status, 'finalized'); assert.equal(interrupted.hashState, 'pending');
  assert.ok(pending.length > 0 && pending.length < 8, `${pending.length} rows left pending`);
  const record = f.processing.recordDatasetFileHashes.bind(f.processing), hashed = [];
  f.processing.recordDatasetFileHashes = (id, results, lease) => { hashed.push(...results.map(result => result.id)); return record(id, results, lease); };
  const result = await copyTaskPhotos(operation, f, noop, new AbortController().signal);
  assert.deepEqual(hashed.sort(), pending, 'only pending rows are read again');
  assert.equal(result.dataset.hashState, 'verified');
  assert.equal(result.dataset.manifestSha256, serialManifest(selected, bodies));
  assert.equal((await copyTaskPhotos(operation, f, noop, new AbortController().signal)).dataset.manifestSha256, result.dataset.manifestSha256, 'a verified dataset replays as before');
});

// Pending rows written directly, as the import's fast finalize writes them.
function pendingDataset(f, { operation = 'leased' } = {}) {
  const dataset = f.processing.createDataset({ projectId: f.project.id, displayName: `Pending ${crypto.randomUUID().slice(0, 8)}`, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', status: 'finalizing' });
  const t0 = new Date().toISOString();
  const operationId = crypto.randomUUID(), lease = { operationId, datasetId: dataset.id, owner: WORKER, attempt: 1 };
  const absolute = path.join(f.config.datasetsMount, dataset.relativePath, 'DJI_0001.JPG'); fs.mkdirSync(path.dirname(absolute), { recursive: true }); fs.writeFileSync(absolute, 'photo one');
  const stat = fs.statSync(absolute), payload = JSON.stringify({ rawPhotoCopy: true, files: [{ relativePath: 'DJI_0001.JPG', byteSize: stat.size }], sources: [] });
  if (operation) f.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,lease_owner,lease_expires_at,attempt_count,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:test',NULL,?,?,?,?,?,1,?,?,?)").run(operationId, dataset.id, payload, operation, WORKER, leaseUntil(), t0, t0, t0);
  const finalized = f.processing.finalizeDataset(dataset.id, [{ id: crypto.randomUUID(), relativePath: 'DJI_0001.JPG', byteSize: stat.size, hashState: 'pending', processingRole: 'image', contentType: 'image/jpeg', metadata: { identity: { byteSize: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs } } }], null);
  const verify = () => { f.processing.recordDatasetFileHashes(dataset.id, [{ id: finalized.files[0].id, hashState: 'verified', sha256: sha256('photo one') }], lease); return f.processing.completeDatasetHashes(dataset.id, ONE_MANIFEST, lease); };
  return { dataset: finalized, absolute, verify, lease };
}

test('processing start waits on pending hashes: a submission is deferred, a draft start is refused, both proceed once verified', t => {
  const f = fixture(t), { dataset, verify } = pendingDataset(f);
  const submitted = f.submit(dataset.id);
  assert.equal(submitted.attempt.status, 'pending');
  assert.equal(f.processing.getAttemptProvenance(submitted.attempt.id), null, 'no provenance from unverified hashes');
  assert.equal(f.processing.claimJob('worker'), null, 'the submit job waits for verified hashes');
  assert.equal(f.processing.attemptDiagnostics(submitted.attempt.id).processingJobs[0].queueReason, 'source_preparing');
  const draft = f.processing.createTask({ projectId: f.project.id, datasetId: dataset.id, displayName: 'Draft task' });
  assert.throws(() => f.processing.createAttempt({ taskId: draft.id, providerId: f.provider.id }), { code: 'dataset_hashes_pending' });
  verify();
  const provenance = f.processing.getAttemptProvenance(submitted.attempt.id)?.submission;
  assert.equal(provenance.datasetManifestSha256, ONE_MANIFEST);
  assert.deepEqual(provenance.inputFiles.map(file => file.sha256), [sha256('photo one')]);
  assert.equal(f.processing.claimJob('worker').attempt_id, submitted.attempt.id);
  assert.ok(f.processing.createAttempt({ taskId: draft.id, providerId: f.provider.id }));
});

test('pending hashes with no running operation refuse a submission and fail runs that were waiting', t => {
  const f = fixture(t), { dataset } = pendingDataset(f, { operation: null });
  assert.throws(() => f.submit(dataset.id), { code: 'dataset_hashes_pending' });
  const waiting = pendingDataset(f), submitted = f.submit(waiting.dataset.id);
  f.database.prepare("UPDATE dataset_operations SET status='failed' WHERE dataset_id=?").run(waiting.dataset.id);
  f.processing.transaction(() => f.processing.failRunsWaitingOnSource(waiting.dataset.id, new Date().toISOString()));
  assert.equal(f.processing.getAttempt(submitted.attempt.id).status, 'failed');
});

test('the originals download and the dataset API wait on pending hashes and never show the sentinel', async t => {
  const f = fixture(t), { dataset, verify } = pendingDataset(f), token = 'test-hash-state-token-00000000000000000';
  f.processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:staff', permissions: ['viewer.datasets.read'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } }));
  app.use(createProcessingApi({ repository: f.repository, processing: f.processing, storage: f.storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`, headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const grant = () => fetch(`${base}/api/v1/datasets/${dataset.id}/originals/download-grants`, { method: 'POST', headers, body: '{}' });
  const pending = await grant(); assert.equal(pending.status, 409); assert.equal((await pending.json()).code, 'dataset_hashes_pending');
  const shown = await (await fetch(`${base}/api/v1/datasets/${dataset.id}`, { headers })).text();
  assert.ok(!shown.includes(PENDING_SHA256));
  const parsed = JSON.parse(shown).dataset;
  assert.deepEqual([parsed.hashState, parsed.hashVerifiedCount, parsed.fileCount, parsed.files[0].hashState, parsed.files[0].sha256], ['pending', 0, 1, 'pending', null]);
  verify();
  assert.equal((await grant()).status, 201);
});

test('the GCP image route checks the recorded identity instead of hashing, and refuses a changed photo', async t => {
  const f = fixture(t), { dataset, absolute } = pendingDataset(f);
  const app = express(), router = express.Router();
  const respond = (res, status, code) => res.status(status).json({ code });
  mountGcpRoutes(router, { repository: { audit() {} }, processing: f.processing, storage: f.storage, authorize: () => (req, res, next) => next(), mutate: (req, res, next) => next(), error: respond });
  app.use(router);
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const hash = storageManager.hashFile; let hashed = 0;
  storageManager.hashFile = (...args) => { hashed++; return hash(...args); };
  t.after(() => { storageManager.hashFile = hash; });
  const url = `http://127.0.0.1:${server.address().port}/api/v1/datasets/${dataset.id}/gcp-images/${dataset.files[0].id}/content`;
  const served = await fetch(url); assert.equal(served.status, 200); assert.equal(await served.text(), 'photo one');
  assert.equal(hashed, 0, 'a photo with a recorded identity is never hashed per request');
  const before = fs.statSync(absolute);
  fs.writeFileSync(absolute, 'photo two'); fs.utimesSync(absolute, before.atime, new Date(before.mtimeMs + 5000));
  const changed = await fetch(url); assert.equal(changed.status, 409); assert.equal((await changed.json()).code, 'dataset_image_changed');
  assert.equal(hashed, 0);
});

test('a dataset whose rows are all verified is not ready until its manifest and provenance are sealed', t => {
  const f = fixture(t), { dataset, lease } = pendingDataset(f), submitted = f.submit(dataset.id);
  // The final row is committed, but the seal (manifest and provenance) has not run yet.
  f.processing.recordDatasetFileHashes(dataset.id, [{ id: dataset.files[0].id, hashState: 'verified', sha256: sha256('photo one') }], lease);
  assert.equal(f.processing.datasetHashState(dataset.id), 'pending');
  assert.equal(f.processing.getDataset(dataset.id, true).hashState, 'pending');
  assert.equal(f.processing.getDataset(dataset.id).manifestSha256, null);
  assert.throws(() => f.processing.requireVerifiedHashes(dataset.id), { code: 'dataset_hashes_pending' });
  assert.equal(f.processing.claimJob('worker'), null, 'a submission is not claimed before the seal');
  f.processing.completeDatasetHashes(dataset.id, ONE_MANIFEST, lease);
  assert.equal(f.processing.datasetHashState(dataset.id), 'verified');
  assert.doesNotThrow(() => f.processing.requireVerifiedHashes(dataset.id));
  assert.equal(f.processing.getAttemptProvenance(submitted.attempt.id)?.submission?.datasetManifestSha256, ONE_MANIFEST);
  assert.equal(f.processing.claimJob('worker').attempt_id, submitted.attempt.id);
});

test('a crash after the last hash but before the seal is completed by the replay', linuxOnly, async t => {
  const f = fixture(t), bodies = {};
  for (let index = 0; index < 4; index++) { bodies[`job/p${index}.jpg`] = `photo ${index}`; f.photo(`job/p${index}.jpg`, bodies[`job/p${index}.jpg`]); }
  const { dataset, selected, operation } = f.serverImport(['job']);
  const complete = f.processing.completeDatasetHashes.bind(f.processing);
  f.processing.completeDatasetHashes = () => { throw Object.assign(new Error('worker stopped before the seal'), { code: 'operation_lease_lost' }); };
  await assert.rejects(copyTaskPhotos(operation, f, noop, new AbortController().signal), { code: 'operation_lease_lost' });
  f.processing.completeDatasetHashes = complete;
  const unsealed = f.processing.getDataset(dataset.id, true);
  assert.ok(unsealed.files.every(file => file.hashState === 'verified'), 'every row was verified before the crash');
  assert.equal(unsealed.manifestSha256, null);
  assert.equal(unsealed.hashState, 'pending', 'an unsealed dataset is not ready');
  const replay = await copyTaskPhotos(operation, f, noop, new AbortController().signal);
  assert.equal(replay.dataset.hashState, 'verified');
  assert.equal(replay.dataset.manifestSha256, serialManifest(selected, bodies));
});

test('New task settles the recorded hash refusals of a start', async () => {
  const { settledRefusal } = await import('../workspace-gcp-start.mjs');
  for (const code of ['dataset_hashes_pending', 'dataset_hash_failed']) assert.equal(settledRefusal({ serverResponse: true, status: 409, code }, 'start'), true, code);
  assert.equal(settledRefusal({ serverResponse: true, status: 503, code: 'dataset_hashes_pending' }, 'start'), false, 'a server fault is never settled');
});

test('a retry refused for pending or failed hashes answers 409 with its code, not a server fault', async t => {
  const f = fixture(t), { dataset, verify } = pendingDataset(f), token = 'test-hash-state-retry-000000000000000000';
  verify();
  const task = f.processing.createTask({ projectId: f.project.id, datasetId: dataset.id, displayName: 'Retried task' });
  const previous = f.processing.createAttempt({ taskId: task.id, providerId: f.provider.id });
  f.database.prepare("UPDATE processing_attempts SET status='failed' WHERE id=?").run(previous.id); f.database.prepare("UPDATE processing_tasks SET status='failed' WHERE id=?").run(task.id);
  f.processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:staff', permissions: ['viewer.processing.write'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } }));
  app.use(createProcessingApi({ repository: f.repository, processing: f.processing, storage: f.storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const retry = key => fetch(`http://127.0.0.1:${server.address().port}/api/v1/attempts/${previous.id}/retry`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': key }, body: '{}' });
  for (const [state, code] of [['pending', 'dataset_hashes_pending'], ['failed', 'dataset_hash_failed']]) {
    f.database.prepare('UPDATE dataset_files SET hash_state=? WHERE dataset_id=?').run(state, dataset.id);
    const refused = await retry(`retry-${state}-key`);
    assert.equal(refused.status, 409, code);
    assert.equal((await refused.json()).code, code);
    const replayed = await retry(`retry-${state}-key`);
    assert.equal(replayed.status, 409, 'the recorded refusal answers the same key again');
  }
  assert.equal(f.database.prepare('SELECT COUNT(*) n FROM processing_attempts WHERE task_id=?').get(task.id).n, 1, 'no attempt was created');
});

test('a worker that lost the import lease cannot record hashes or seal the manifest', t => {
  const f = fixture(t), { dataset, lease } = pendingDataset(f), row = [{ id: dataset.files[0].id, hashState: 'verified', sha256: sha256('photo one') }];
  for (const stale of [{ ...lease, owner: 'dataset-worker-old' }, { ...lease, operationId: crypto.randomUUID() }, { ...lease, datasetId: crypto.randomUUID() }, { ...lease, attempt: 0 }, undefined]) {
    assert.throws(() => f.processing.recordDatasetFileHashes(dataset.id, row, stale), { code: 'operation_lease_lost' });
    assert.throws(() => f.processing.completeDatasetHashes(dataset.id, ONE_MANIFEST, stale), { code: 'operation_lease_lost' });
  }
  f.database.prepare('UPDATE dataset_operations SET lease_expires_at=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), lease.operationId);
  assert.throws(() => f.processing.recordDatasetFileHashes(dataset.id, row, lease), { code: 'operation_lease_lost' }, 'an expired lease writes nothing');
  assert.equal(f.processing.getDataset(dataset.id, true).files[0].hashState, 'pending');
  assert.equal(f.processing.getDataset(dataset.id).manifestSha256, null);
  f.database.prepare('UPDATE dataset_operations SET lease_expires_at=? WHERE id=?').run(leaseUntil(), lease.operationId);
  f.processing.recordDatasetFileHashes(dataset.id, row, lease);
  assert.equal(f.processing.completeDatasetHashes(dataset.id, ONE_MANIFEST, lease).hashState, 'verified', 'the lease holder records and seals');
});

test('an import whose lease moved to another worker can neither finalize nor hash', linuxOnly, async t => {
  const f = fixture(t);
  for (let index = 0; index < 3; index++) f.photo(`job/p${index}.jpg`, `photo ${index}`);
  const { dataset, operation } = f.serverImport(['job']);
  f.database.prepare("UPDATE dataset_operations SET lease_owner='dataset-worker-b',attempt_count=attempt_count+1 WHERE id=?").run(operation.id);
  await assert.rejects(copyTaskPhotos(operation, f, noop, new AbortController().signal), { code: 'operation_lease_lost' });
  const stale = f.processing.getDataset(dataset.id, true);
  assert.equal(stale.status, 'finalizing', 'the old worker did not finalize');
  assert.deepEqual(stale.files, []);
  assert.equal(stale.manifestSha256, null);
});

test('the GCP image route serves the bytes of the file it checked, not a file renamed over the path afterwards', { skip: process.platform === 'win32' && 'Windows cannot rename over an open file' }, async t => {
  const f = fixture(t), { dataset, absolute } = pendingDataset(f);
  const app = express(), router = express.Router();
  mountGcpRoutes(router, { repository: { audit() {} }, processing: f.processing, storage: f.storage, authorize: () => (req, res, next) => next(), mutate: (req, res, next) => next(), error: (res, status, code) => res.status(status).json({ code }) });
  app.use(router);
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  // Right after the route checks the open file, another file of the same size replaces the path.
  const fstat = fs.fstatSync; let swapped = false;
  fs.fstatSync = (...args) => { const result = fstat(...args); if (!swapped) { swapped = true; const other = `${absolute}.new`; fs.writeFileSync(other, 'photo two'); fs.renameSync(other, absolute); } return result; };
  t.after(() => { fs.fstatSync = fstat; });
  const served = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/datasets/${dataset.id}/gcp-images/${dataset.files[0].id}/content`);
  fs.fstatSync = fstat;
  assert.ok(swapped);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), 'photo one', 'the checked descriptor is what is served');
});

test('a seal must reproduce the committed rows in payload order', t => {
  const f = fixture(t), { dataset, lease } = pendingDataset(f);
  f.processing.recordDatasetFileHashes(dataset.id, [{ id: dataset.files[0].id, hashState: 'verified', sha256: sha256('photo one') }], lease);
  assert.throws(() => f.processing.completeDatasetHashes(dataset.id, sha256('some other manifest'), lease), { code: 'dataset_manifest_conflict' });
  assert.equal(f.processing.getDataset(dataset.id).manifestSha256, null);
  assert.equal(f.processing.completeDatasetHashes(dataset.id, ONE_MANIFEST, lease).manifestSha256, ONE_MANIFEST);
});

test('a worker whose heartbeat failed and whose lease was reclaimed writes no buffered hash row on the way out', linuxOnly, async t => {
  const f = fixture(t);
  for (let index = 0; index < 4; index++) f.photo(`job/p${index}.jpg`, `photo ${index}`);
  const { dataset, operation } = f.serverImport(['job']), controller = new AbortController();
  // The first hashing progress beat (the dataset is finalized by then; the move's own beats come before) finds the lease
  // reclaimed by another worker: the heartbeat fails and aborts.
  let hashingBeats = 0;
  const beat = async () => {
    if (f.processing.getDataset(dataset.id, true).status !== 'finalized') return;
    hashingBeats++;
    f.database.prepare("UPDATE dataset_operations SET lease_owner='dataset-worker-b',attempt_count=attempt_count+1 WHERE id=?").run(operation.id);
    controller.abort(); throw Object.assign(new Error('dataset operation lease was lost'), { code: 'operation_lease_lost' });
  };
  await assert.rejects(copyTaskPhotos(operation, f, beat, controller.signal), { code: 'operation_lease_lost' });
  assert.equal(hashingBeats, 1, 'the lease was lost at the first hashing beat, after the move and finalization');
  const after = f.processing.getDataset(dataset.id, true);
  assert.equal(after.status, 'finalized');
  assert.equal(after.files.length, 4, 'all four moved photos have rows');
  assert.ok(after.files.every(file => file.hashState === 'pending'), 'no row was written after the lease moved');
  assert.equal(after.manifestSha256, null);
});

test('a stale, aborted replay of an all-verified dataset neither seals nor admits a job while a new owner holds the import', linuxOnly, async t => {
  const f = fixture(t);
  for (let index = 0; index < 3; index++) f.photo(`job/p${index}.jpg`, `photo ${index}`);
  const { dataset, operation } = f.serverImport(['job']);
  const complete = f.processing.completeDatasetHashes.bind(f.processing);
  f.processing.completeDatasetHashes = () => { throw Object.assign(new Error('worker stopped before the seal'), { code: 'operation_lease_lost' }); };
  await assert.rejects(copyTaskPhotos(operation, f, noop, new AbortController().signal), { code: 'operation_lease_lost' });
  f.processing.completeDatasetHashes = complete;
  const submitted = f.submit(dataset.id);
  f.database.prepare("UPDATE dataset_operations SET lease_owner='dataset-worker-b',attempt_count=attempt_count+1 WHERE id=?").run(operation.id);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(copyTaskPhotos(operation, f, noop, aborted.signal), { code: 'operation_lease_lost' });
  assert.equal(f.processing.getDataset(dataset.id).manifestSha256, null, 'the stale replay did not seal');
  assert.equal(f.processing.getAttemptProvenance(submitted.attempt.id), null, 'no provenance from the stale replay');
  assert.equal(f.processing.claimJob('worker'), null, 'no job admitted');
  // The new owner's replay seals and admits it.
  const current = { ...operation, lease_owner: 'dataset-worker-b', attempt_count: 2 };
  assert.equal((await copyTaskPhotos(current, f, noop, new AbortController().signal)).dataset.hashState, 'verified');
  assert.equal(f.processing.claimJob('worker').attempt_id, submitted.attempt.id);
});
