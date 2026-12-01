'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { StorageManager } = require('../server/storageManager');
const { browsePhotos, selectPhotos, previewPhotos, copyTaskPhotos, duplicatePhotos } = require('../server/taskPhotoImports');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { ViewerRepository } = require('../server/repository');
const { createProcessingApi } = require('../server/processingApi');
const { processOneDatasetOperation } = require('../server/datasetOperationWorker');
const auth = require('../server/auth');
const express = require('express');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-copy-'));
  const config = { datasetsMount: path.join(root, 'datasets'), modelsMount: path.join(root, 'models'), cacheMount: path.join(root, 'cache'), trashMount: path.join(root, 'trash'), datasetImportMount: path.join(root, 'imports'), storageReserveBytes: 0, storageReservePercent: 0 };
  Object.values(config).filter(value => typeof value === 'string').forEach(dir => fs.mkdirSync(dir, { recursive: true }));
  const storage = new StorageManager(config);
  const photo = (relative, bytes = 'photo bytes') => { const file = path.join(config.datasetImportMount, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file; };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, storage, config, photo };
}

test('browse same import mount and recursive selection preserve folders, ignore sidecars and map duplicate filenames deterministically', t => {
  const { storage, photo } = fixture(t);
  photo('raw/day1/DJI.jpg'); photo('raw/day2/DJI.jpg'); photo('raw/day1/notes.txt'); photo('finished/task.zip');
  assert.deepEqual(browsePhotos(storage).entries.map(entry => entry.name), ['finished', 'raw']);
  assert.equal(browsePhotos(storage, { relativePath: 'raw/day1' }).entries[0].kind, 'image');
  const a = selectPhotos(storage, ['raw', 'raw/day1/DJI.jpg']), b = selectPhotos(storage, ['raw/day2', 'raw/day1']);
  assert.equal(a.files.length, 2);
  assert.deepEqual(a.files, b.files);
  assert.deepEqual(a.files.map(file => file.relativePath), ['raw/day1/DJI--photo-1.jpg', 'raw/day2/DJI--photo-2.jpg']);
  assert.throws(() => selectPhotos(storage, ['../escape']), /invalid_import_path/);
  assert.throws(() => selectPhotos(storage, ['raw/day1/notes.txt']), /invalid_raw_image/);
  assert.throws(() => selectPhotos(storage, ['raw'], 1), /import_selection_too_large/);
});

test('photo location preview reports absent GPS without guessing and performs no dataset writes', async t => {
  const { storage, photo } = fixture(t); photo('raw/a.jpg'); photo('raw/b.png');
  const result = await previewPhotos(storage, ['raw']);
  const { duplicates: _duplicates, ...located } = result; // two same-size test photos may share a modified time
  assert.deepEqual(located, { photoCount: 2, scannedCount: 2, locatedCount: 0, missingGpsCount: 2, unscannedCount: 0, points: [], truncated: false });
  assert.deepEqual(fs.readdirSync(storage.roots.datasets), []);
});

test('photo location preview reads bounded JPEG GPS coordinates', async t => {
  const { storage, photo } = fixture(t), tiff = Buffer.alloc(130);
  tiff.write('II'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4); tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8825, 10); tiff.writeUInt16LE(4, 12); tiff.writeUInt32LE(1, 14); tiff.writeUInt32LE(26, 18);
  tiff.writeUInt16LE(4, 26);
  for (const [at, tag, type, count, value] of [[28,1,2,2,78],[40,2,5,3,82],[52,3,2,2,87],[64,4,5,3,106]]) {
    tiff.writeUInt16LE(tag, at); tiff.writeUInt16LE(type, at + 2); tiff.writeUInt32LE(count, at + 4); tiff.writeUInt32LE(value, at + 8);
  }
  for (const [start, degree] of [[82,44],[106,89]]) for (let index = 0; index < 3; index++) { tiff.writeUInt32LE(index === 0 ? degree : 0, start + index * 8); tiff.writeUInt32LE(1, start + index * 8 + 4); }
  const payload = Buffer.concat([Buffer.from('Exif\0\0'), tiff]), header = Buffer.from([255,216,255,225,0,0]); header.writeUInt16BE(payload.length + 2, 4);
  photo('raw/gps.jpg', Buffer.concat([header, payload, Buffer.from([255,217])]));
  assert.deepEqual((await previewPhotos(storage, ['raw'])).points, [{ latitude: 44, longitude: -89, trueHeading: null, name: 'gps.jpg' }]);
  // Never infer a northern/eastern hemisphere when GPS references are missing
  // or malformed, even if the unsigned coordinate rationals look plausible.
  for (const [name,at,value] of [['missing-lat',28,99],['missing-lon',52,99],['bad-lat-ref',36,88],['bad-lon-ref',60,88]]) {
    const malformed=Buffer.from(tiff);malformed.writeUInt16LE(value,at);
    photo(`invalid/${name}.jpg`,Buffer.concat([header,Buffer.from('Exif\0\0'),malformed,Buffer.from([255,217])]));
  }
  const invalid=await previewPhotos(storage,['invalid']);assert.equal(invalid.locatedCount,0);assert.equal(invalid.missingGpsCount,4);assert.deepEqual(invalid.points,[]);
  const directed=Buffer.alloc(162);tiff.copy(directed,0,0,82);tiff.copy(directed,106,82,130);directed.writeUInt16LE(6,26);directed.writeUInt32LE(106,48);directed.writeUInt32LE(130,72);
  for(const [at,tag,type,count,value]of [[76,16,2,2,84],[88,17,5,1,154]]){directed.writeUInt16LE(tag,at);directed.writeUInt16LE(type,at+2);directed.writeUInt32LE(count,at+4);directed.writeUInt32LE(value,at+8);}
  directed.writeUInt32LE(270,154);directed.writeUInt32LE(1,158);const directedHeader=Buffer.from(header);directedHeader.writeUInt16BE(directed.length+8,4);
  photo('heading/gps.jpg',Buffer.concat([directedHeader,Buffer.from('Exif\0\0'),directed,Buffer.from([255,217])]));
  assert.equal((await previewPhotos(storage,['heading'])).points[0].trueHeading,270,'server preview retains encoded true orientation');
});

test('copy streams into managed dataset without deleting originals and detects source mutation', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t), source = photo('raw/a.jpg');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'dataset-one', relativePath: 'dataset-one', status: 'finalizing', storageMode: 'managed' };
  let saved;
  const processing = { getDataset: () => dataset, finalizeDataset: (id, files, hash) => (saved = { ...dataset, status: 'finalized', files, hash }) };
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify(selected) };
  await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal);
  assert.equal(fs.readFileSync(source, 'utf8'), 'photo bytes');
  assert.equal(fs.readFileSync(storage.resolve('datasets', 'dataset-one/raw/a.jpg'), 'utf8'), 'photo bytes');
  assert.equal(saved.files[0].metadata.sourcePath, 'raw/a.jpg');
  assert.equal(saved.files[0].processingRole, 'image');
  fs.writeFileSync(source, 'changed data');
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal), /import_source_changed/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'changed data');
});

test('symlinks and pre-cancelled copies are rejected', async t => {
  const { storage, photo, config } = fixture(t); photo('raw/a.jpg');
  try { fs.symlinkSync(path.join(config.datasetImportMount, 'raw'), path.join(config.datasetImportMount, 'link'), 'junction'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('symlink permission unavailable'); return; } throw error; }
  assert.throws(() => selectPhotos(storage, ['link']), /invalid_import_path/);
  const selected = selectPhotos(storage, ['raw']), controller = new AbortController(); controller.abort();
  await assert.rejects(copyTaskPhotos({ dataset_id: 'one', payload_json: JSON.stringify(selected) }, { storage, processing: { getDataset: () => ({ status: 'finalizing', storageMode: 'managed' }) } }, async () => {}, controller.signal), /operation_lease_lost/);
});

test('partial copy retry safely replaces managed copies and finalized replay needs no originals', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t); photo('raw/a.jpg', 'first'); const second = photo('raw/b.jpg', 'second');
  const selected = selectPhotos(storage, ['raw']);
  let dataset = { id: 'retry-one', relativePath: 'retry-one', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: (id, files) => (dataset = { ...dataset, status: 'finalized', files }) };
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify(selected) };
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async progress => { if (progress > 0.4) throw new Error('simulated lease loss'); }, new AbortController().signal), /simulated lease loss/);
  assert.equal(fs.readFileSync(storage.resolve('datasets', 'retry-one/raw/a.jpg'), 'utf8'), 'first');
  const result = await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal);
  assert.equal(result.dataset.files.length, 2);
  assert.equal(fs.readFileSync(second, 'utf8'), 'second');
  fs.unlinkSync(second); // Only the test simulates external removal after successful import.
  assert.equal((await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal)).dataset.status, 'finalized');
});

test('authenticated copy endpoint is durable/idempotent and worker finalizes a fresh managed dataset without source removal', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const context = fixture(t), database = openDatabase(path.join(context.root, 'test.sqlite'));
  const processing = new ProcessingRepository(database), repository = new ViewerRepository(database), token = 'test-raw-import-token-000000000000000000';
  const project = processing.createProject({ displayName: 'Photo project' });
  processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:raw', permissions: ['viewer.datasets.import', 'viewer.datasets.read'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } })); app.use(createProcessingApi({ repository, processing, storage: context.storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); database.close(); });
  context.photo('raw/day/a.jpg'); context.photo('raw/day/survey/nested/points.csv', 'Name,Easting');
  const url = `http://127.0.0.1:${server.address().port}/api/v1/dataset-imports/copy`;
  const request = { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': 'raw-copy-test-key-00000001' }, body: JSON.stringify({ projectId: project.id, displayName: 'Flight photos', paths: ['raw'] }) };
  const first = await fetch(url, request), body = await first.json(); assert.equal(first.status, 202, JSON.stringify(body));
  assert.equal(body.dataset.storageMode, 'managed');
  assert.equal(body.dataset.metadata.gcpSourceCount, 1, 'New task learns of the survey CSV before the copy finishes');
  assert.equal(body.operation.type, 'raw_photo_copy');
  assert.equal(body.operation.source.originalsPreserved, true);
  assert.equal(body.operation.projectId, project.id);
  const replay = await fetch(url, request), replayBody = await replay.json(); assert.equal(replay.status, 202); assert.equal(replayBody.operation.id, body.operation.id);
  await processOneDatasetOperation({ processing, repository, storage: context.storage, config: context.config }, 'test-worker');
  const complete = processing.getDatasetOperation(body.operation.id); assert.equal(complete.status, 'succeeded', JSON.stringify(complete));
  assert.deepEqual(processing.getDataset(body.dataset.id, true).files.map(file => [file.relativePath, file.processingRole]).sort(), [['raw/day/a.jpg', 'image'], ['raw/day/survey/nested/points.csv', 'gcp_source']]);
  assert.equal(fs.existsSync(path.join(context.config.datasetImportMount, 'raw/day/a.jpg')), true);
  assert.equal((await fetch(url, { ...request, headers: { 'content-type': 'application/json' } })).status, 401);
});

test('a New task source named like an existing dataset gets a unique name instead of a refusal', async t => {
  const context = fixture(t), database = openDatabase(':memory:');
  const processing = new ProcessingRepository(database), repository = new ViewerRepository(database), token = 'test-raw-import-token-000000000000000001';
  const project = processing.createProject({ displayName: 'Photo project' });
  processing.createDataset({ projectId: project.id, displayName: 'Flight photos' });
  processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:raw', permissions: ['viewer.datasets.import', 'viewer.datasets.read', 'viewer.datasets.write'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } })); app.use(createProcessingApi({ repository, processing, storage: context.storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); database.close(); });
  context.photo('raw/day/a.jpg');
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const post = (route, key, body) => fetch(`${base}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });
  // The same server folder as an earlier task, with the default task name: a copy, never dataset_name_conflict.
  const copied = await post('/dataset-imports/copy', 'copy-name-key-00000001', { projectId: project.id, displayName: 'Flight photos', paths: ['raw/day'] });
  assert.equal(copied.status, 202); assert.equal((await copied.json()).dataset.displayName, 'Flight photos (2)');
  const again = await post('/dataset-imports/copy', 'copy-name-key-00000002', { projectId: project.id, displayName: 'flight photos', paths: ['raw/day'] });
  assert.equal(again.status, 202); assert.equal((await again.json()).dataset.displayName, 'flight photos (3)');
  // An upload source asks for the same; a plain dataset create keeps its refusal.
  const upload = await post('/datasets', 'dataset-name-key-00000001', { projectId: project.id, displayName: 'Flight photos', uniqueName: true });
  assert.equal(upload.status, 201); assert.equal((await upload.json()).dataset.displayName, 'Flight photos (4)');
  const plain = await post('/datasets', 'dataset-name-key-00000002', { projectId: project.id, displayName: 'Flight photos' });
  assert.equal(plain.status, 409); assert.equal((await plain.json()).code, 'dataset_name_conflict');
});

// The real routes and receipt middleware: a request whose response was committed but never recorded or delivered.
async function sourceServer(t, storage) {
  const database = openDatabase(':memory:'), processing = new ProcessingRepository(database), repository = new ViewerRepository(database), token = 'test-source-receipt-token-00000000000000';
  const project = processing.createProject({ displayName: 'Receipt project' });
  processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:receipt', permissions: ['viewer.datasets.import', 'viewer.datasets.read', 'viewer.datasets.write'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } })); app.use(createProcessingApi({ repository, processing, storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); database.close(); });
  const post = (route, key, body) => fetch(`http://127.0.0.1:${server.address().port}/api/v1${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });
  return { database, processing, project, post };
}

test('a copy committed without its recorded reply replays its operation, which names the dataset; no second copy', async t => {
  const context = fixture(t); context.photo('raw/day/a.jpg');
  const { database, processing, project, post } = await sourceServer(t, context.storage);
  const record = processing.completeSubjectOperationReceipt; processing.completeSubjectOperationReceipt = () => {}; // the reply is never recorded
  const body = { projectId: project.id, displayName: 'Flight photos', paths: ['raw/day'] };
  const first = await (await post('/dataset-imports/copy', 'copy-lost-reply-key-0001', body)).json();
  processing.completeSubjectOperationReceipt = record;
  const replay = await post('/dataset-imports/copy', 'copy-lost-reply-key-0001', body), replayed = await replay.json();
  assert.equal(replay.status, 202); assert.equal(replay.headers.get('Idempotency-Replayed'), 'true');
  assert.equal(replayed.dataset, undefined, 'the recovered reply carries only the operation');
  assert.equal(replayed.operation.id, first.operation.id); assert.equal(replayed.operation.datasetId, first.dataset.id);
  assert.equal(database.prepare('SELECT COUNT(*) n FROM datasets').get().n, 1);
  const payload = JSON.parse(database.prepare('SELECT payload_json FROM dataset_operations WHERE id=?').get(first.operation.id).payload_json);
  assert.ok(payload.files.every((file) => typeof file.id === 'string' && file.id.length === 36), 'each photo has its file id from the start');
});

test('an upload source create and its receipt commit together: an expired claim replays the dataset, never a suffixed copy', async t => {
  const { database, processing, project, post } = await sourceServer(t, fixture(t).storage);
  const record = processing.completeAdminIdempotency; processing.completeAdminIdempotency = () => {}; // the separate receipt hook is interrupted
  const body = { projectId: project.id, displayName: 'Flight photos', uniqueName: true };
  const first = await (await post('/datasets', 'dataset-lost-receipt-0001', body)).json();
  processing.completeAdminIdempotency = record;
  database.prepare('UPDATE admin_idempotency SET created_at=? WHERE idempotency_key=?').run(new Date(Date.now() - 16 * 60_000).toISOString(), 'dataset-lost-receipt-0001');
  const replay = await post('/datasets', 'dataset-lost-receipt-0001', body), replayed = await replay.json();
  assert.equal(replay.status, 201); assert.equal(replayed.dataset.id, first.dataset.id); assert.equal(replayed.dataset.displayName, 'Flight photos');
  assert.deepEqual(database.prepare('SELECT display_name FROM datasets').all().map(row => row.display_name), ['Flight photos']);
});

test('a create whose claim was replaced rolls back and leaves the replacement claim unanswered', async t => {
  const { database, processing, project, post } = await sourceServer(t, fixture(t).storage);
  const create = processing.createDataset.bind(processing), key = 'dataset-replaced-claim-01';
  processing.createDataset = input => { // another request takes over the expired claim while this one is creating
    database.prepare("UPDATE admin_idempotency SET created_at=? WHERE idempotency_key=?").run(new Date(Date.now() + 1000).toISOString(), key);
    return create(input);
  };
  const response = await post('/datasets', key, { projectId: project.id, displayName: 'Flight photos', uniqueName: true });
  assert.equal(response.status, 409); assert.equal((await response.json()).code, 'idempotency_in_progress');
  assert.equal(database.prepare('SELECT COUNT(*) n FROM datasets').get().n, 0, 'the create rolled back');
  const claim = database.prepare('SELECT response_status,response_json FROM admin_idempotency WHERE idempotency_key=?').get(key);
  assert.equal(claim.response_status, null, 'no receipt is written into the claim that replaced this one');
});

test('the same photos as an earlier finalized copy reuse that dataset; changed photos are copied', async t => {
  const context = fixture(t); context.photo('raw/site/a.jpg'); context.photo('raw/site/b.jpg'); context.photo('raw/site/points.csv', 'Name,Easting');
  const { database, processing, project, post } = await sourceServer(t, context.storage);
  // An earlier copy of raw/site, finished: its operation records the photos it copied.
  const earlier = processing.createDataset({ projectId: project.id, displayName: 'Site photos', status: 'finalizing', sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets' });
  processing.finalizeDataset(earlier.id, [], 'a'.repeat(64));
  const selected = selectPhotos(context.storage, ['raw/site']), at = new Date().toISOString(), operationId = crypto.randomUUID();
  database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:receipt',NULL,?,?,'succeeded',?,?,?)")
    .run(operationId, earlier.id, JSON.stringify({ rawPhotoCopy: true, request: { projectId: project.id }, files: selected.files, sources: [], byteSize: selected.byteSize }), at, at, at);
  const datasets = () => database.prepare('SELECT COUNT(*) n FROM datasets').get().n;
  const reused = await post('/dataset-imports/copy', 'copy-reuse-key-00000001', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] }), body = await reused.json();
  assert.equal(reused.status, 202); assert.equal(body.dataset.id, earlier.id); assert.equal(body.operation.id, operationId); assert.equal(body.reused, true);
  assert.equal(datasets(), 1, 'nothing copied again');
  const replay = await (await post('/dataset-imports/copy', 'copy-reuse-key-00000001', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] })).json();
  assert.equal(replay.operation.id, operationId);
  // One photo picked, or a photo changed since: a real copy.
  assert.notEqual((await (await post('/dataset-imports/copy', 'copy-reuse-key-00000002', { projectId: project.id, displayName: 'One photo', paths: ['raw/site/a.jpg'] })).json()).dataset.id, earlier.id);
  const later = new Date(Date.now() + 60000); fs.utimesSync(path.join(context.config.datasetImportMount, 'raw/site/b.jpg'), later, later);
  assert.notEqual((await (await post('/dataset-imports/copy', 'copy-reuse-key-00000003', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] })).json()).dataset.id, earlier.id);
  assert.equal(datasets(), 3);
});

test('a copy refused for storage is recorded under its key, and New task treats it as settled', async t => {
  const context = fixture(t); context.photo('raw/day/a.jpg');
  const storage = Object.create(context.storage); storage.requireSpace = () => { throw Object.assign(new Error('not enough space'), { code: 'insufficient_storage' }); };
  const { post, project } = await sourceServer(t, storage);
  const body = { projectId: project.id, displayName: 'Flight photos', paths: ['raw/day'] };
  const refused = await post('/dataset-imports/copy', 'copy-no-space-key-00001', body), payload = await refused.json();
  assert.equal(refused.status, 400); assert.equal(payload.code, 'insufficient_storage');
  const replay = await post('/dataset-imports/copy', 'copy-no-space-key-00001', body);
  assert.equal(replay.status, 400); assert.equal(replay.headers.get('Idempotency-Replayed'), 'true', 'the endpoint recorded it for this key');
  const { settledRefusal } = await import('../workspace-gcp-start.mjs');
  assert.equal(settledRefusal({ serverResponse: true, status: 400, code: payload.code }, 'copy'), true);
  for (const code of ['something_new', 'idempotency_in_progress', 'authorization_required']) assert.equal(settledRefusal({ serverResponse: true, status: 409, code }, 'copy'), false, code);
  assert.equal(settledRefusal({ serverResponse: true, status: 503, code: 'insufficient_storage' }, 'copy'), false);
});

test('photos picked one by one bring the survey CSVs of their folder tree, never its other photos', t => {
  const { storage, photo } = fixture(t);
  photo('raw/site/a.jpg'); photo('raw/site/b.jpg'); photo('raw/site/points.csv', 'Name,Easting'); photo('raw/site/survey/deep/more.csv', 'Name,Easting');
  photo('raw/other/elsewhere.csv', 'Name,Easting'); photo('raw/site/huge.csv', 'x'.repeat(2 * 1024 * 1024 + 1));
  const picked = selectPhotos(storage, ['raw/site/a.jpg']);
  assert.deepEqual(picked.files.map(file => file.relativePath), ['raw/site/a.jpg']);
  assert.deepEqual(picked.sources.map(file => file.relativePath), ['raw/site/points.csv', 'raw/site/survey/deep/more.csv']);
  // A folder selection is unchanged, and a photo inside it adds nothing twice.
  assert.deepEqual(selectPhotos(storage, ['raw/site', 'raw/site/a.jpg']).sources.map(file => file.relativePath), ['raw/site/points.csv', 'raw/site/survey/deep/more.csv']);
});

test('a folder that repeats others is found before any copy, with one choice per side', async t => {
  const context = fixture(t), at = new Date('2026-08-04T12:00:00Z');
  const twin = (a, b, bytes) => { context.photo(a, bytes); context.photo(b, bytes); for (const file of [a, b]) fs.utimesSync(path.join(context.config.datasetImportMount, file), at, at); };
  twin('raw/site/DJI_1/one.jpg', 'raw/site/Map All/0001.jpg', 'one');
  twin('raw/site/DJI_1/two.jpg', 'raw/site/Map All/0002.jpg', 'two-two');
  twin('raw/site/DJI_2/three.jpg', 'raw/site/Map All/0003.jpg', 'three-three-three');
  context.photo('raw/site/notes/extra.jpg', 'extra photo');
  const found = duplicatePhotos(['raw/site'], selectPhotos(context.storage, ['raw/site']).files);
  assert.equal(found.count, 3); assert.equal(found.repeated, 'Map All');
  assert.deepEqual(found.choices.map((choice) => [choice.label, choice.paths]), [
    ['Map All', ['raw/site/Map All', 'raw/site/notes']],
    ['The other 2 folders', ['raw/site/DJI_1', 'raw/site/DJI_2', 'raw/site/notes']]]);
  assert.deepEqual(duplicatePhotos(['raw/site/DJI_1', 'raw/site/DJI_2'], selectPhotos(context.storage, ['raw/site/DJI_1', 'raw/site/DJI_2']).files), { count: 0, choices: [] });
  assert.deepEqual((await previewPhotos(context.storage, ['raw/site'])).duplicates, found, 'the location preview carries the same answer');
  // Through the route: a read, no copy, no receipt.
  const { post, database } = await sourceServer(t, context.storage);
  const response = await post('/dataset-imports/duplicates', 'not-used-0000000001', { paths: ['raw/site'] });
  assert.equal(response.status, 200); assert.equal((await response.json()).count, 3);
  assert.equal(database.prepare('SELECT COUNT(*) n FROM datasets').get().n, 0);
});

test('recursive selection carries nested CSVs as GCP sources; photos, limits and preview are unchanged', async t => {
  const { storage, photo } = fixture(t);
  photo('raw/day1/a.jpg'); photo('raw/survey/nested/points.csv', 'Name,Easting\n'); photo('raw/huge.csv', 'x'.repeat(2 * 1024 * 1024 + 1));
  const selected = selectPhotos(storage, ['raw']);
  assert.deepEqual(selected.files.map(file => file.relativePath), ['raw/day1/a.jpg']);
  assert.deepEqual(selected.sources.map(file => file.relativePath), ['raw/survey/nested/points.csv']);
  assert.equal((await previewPhotos(storage, ['raw'])).photoCount, 1);
  assert.throws(() => selectPhotos(storage, ['raw/survey']), /no_raw_images/);
});

test('copy writes CSV sources with the gcp_source role', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t); photo('raw/a.jpg'); photo('raw/gcp/points.csv', 'Name\n');
  const dataset = { id: 'gcp-one', relativePath: 'gcp-one', status: 'finalizing', storageMode: 'managed' };
  let saved;
  const processing = { getDataset: () => dataset, finalizeDataset: (id, files) => (saved = { ...dataset, status: 'finalized', files }) };
  await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify(selectPhotos(storage, ['raw'])) }, { storage, processing }, async () => {}, new AbortController().signal);
  assert.deepEqual(saved.files.map(file => [file.relativePath, file.processingRole]), [['raw/a.jpg', 'image'], ['raw/gcp/points.csv', 'gcp_source']]);
  assert.equal(fs.readFileSync(storage.resolve('datasets', 'gcp-one/raw/gcp/points.csv'), 'utf8'), 'Name\n');
});

test('the server browser lists CSVs so one can be picked on its own next to photos', t => {
  const { storage, photo } = fixture(t); photo('raw/a.jpg'); photo('raw/points.csv', 'Name'); photo('raw/notes.txt');
  assert.deepEqual(browsePhotos(storage, { relativePath: 'raw' }).entries.map(entry => [entry.name, entry.kind]), [['a.jpg', 'image'], ['points.csv', 'source']]);
  assert.deepEqual(selectPhotos(storage, ['raw/a.jpg', 'raw/points.csv']).sources.map(file => file.relativePath), ['raw/points.csv']);
});
