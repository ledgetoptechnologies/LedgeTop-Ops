'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { ViewerRepository } = require('../server/repository');
const { GcpRepository } = require('../server/gcpRepository');
const { mountGcpRoutes } = require('../server/gcpApi');
const { StorageManager } = require('../server/storageManager');
const { parseGcpInterchange } = require('../server/gcpImport');

const CONTENT = 'point_id,label,latitude,longitude,elevation_m\nA,Target,44.5,-88.1,250\n';
const FORMAT = 'generic-csv-v1';

async function fixture(t, { content = CONTENT, format = FORMAT } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-dedupe-'));
  const filename = path.join(root, 'viewer.sqlite'), database = openDatabase(filename);
  const processing = new ProcessingRepository(database), repository = new ViewerRepository(database), gcp = new GcpRepository(database);
  const project = processing.createProject({ displayName: 'Synthetic' });
  const dataset = processing.createDataset({ projectId: project.id, displayName: 'Flight', storageMode: 'managed', rootKey: 'datasets', relativePath: 'flight' });
  const parsed = parseGcpInterchange({ format, content });
  fs.mkdirSync(path.join(root, 'datasets/flight'), { recursive: true });
  fs.writeFileSync(path.join(root, 'datasets/flight/points.csv'), content);
  processing.finalizeDataset(dataset.id, [{ id: 'source', relativePath: 'points.csv', byteSize: Buffer.byteLength(content), sha256: parsed.sourceSha256, contentType: 'text/csv' }], 'a'.repeat(64));
  const input = { datasetId: dataset.id, displayName: 'Control', sourceFormat: format, sourceFileId: 'source', sourceFilename: 'points.csv',
    sourceContent: content, sourceSha256: parsed.sourceSha256, crs: parsed.crs, elevationUnits: parsed.elevationUnits, provenance: parsed.provenance, points: parsed.points, createdBy: 'ops:1' };
  const app = express(), router = express.Router(); app.use(express.json());
  const error = (res, status, code, message = code) => res.status(status).json({ code, error: message });
  mountGcpRoutes(router, { repository, processing,
    storage: { resolve: StorageManager.prototype.resolve, roots: { datasets: path.join(root, 'datasets') } },
    authorize: () => (req, res, next) => { req.actorId = req.get('x-actor') || 'ops:1'; next(); },
    mutate: (req, res, next) => req.get('idempotency-key') ? next() : error(res, 400, 'idempotency_key_required'), error });
  app.use(router);
  app.use((caught, req, res, next) => error(res, 500, 'synthetic_request_failed'));
  const server = await new Promise((resolve) => { const server = app.listen(0, '127.0.0.1', () => resolve(server)); });
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const post = (route, body, actor = 'ops:1') => fetch(`http://127.0.0.1:${server.address().port}/api/v1/datasets/${dataset.id}/gcp-sets/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID(), 'x-actor': actor }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const auto = () => post('import-source', { fileId: 'source' });
  const manual = (explicit = true, extra = {}) => post('import', { displayName: 'Manual', format, fileName: 'points.csv', content, ...(explicit ? { sourceFileId: 'source' } : {}), ...extra });
  const counts = () => Object.fromEntries(['gcp_sets', 'gcp_import_provenance', 'gcp_points', 'audit_events'].map((table) =>
    [table, database.prepare(`SELECT COUNT(*) n FROM ${table}${table === 'audit_events' ? " WHERE action='gcp.set_imported'" : ''}`).get().n]));
  return { root, filename, database, processing, repository, gcp, project, dataset, input, post, auto, manual, counts };
}

function readBarrier(t, count, { requests = () => [], timeoutMs = 5000, timer = { set: setTimeout, clear: clearTimeout } } = {}) {
  const open = fs.promises.open.bind(fs.promises);
  let arrived = 0, release, ready, first;
  const blocked = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { ready = resolve; });
  const firstRead = new Promise((resolve) => { first = resolve; });
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    return {
      stat: (...args) => handle.stat(...args), close: () => handle.close(),
      async read(...args) {
        if (args[3] === 0) { if (++arrived === 1) first(); if (arrived === count) ready(); await blocked; }
        return handle.read(...args);
      },
    };
  });
  t.after(release);
  function waitFor(readiness, clock, limit) {
    let deadline;
    return Promise.race([
      readiness,
      ...requests().map((request) => request.then(
        (response) => { throw new Error(`request completed before read barrier: HTTP ${response.status} (${arrived}/${count} reads)`); },
        (error) => { throw new Error(`request failed before read barrier: ${error.message}`); })),
      new Promise((resolve, reject) => {
        deadline = clock.set(() => reject(new Error(`read barrier timed out: ${arrived}/${count} reads after ${limit}ms`)), limit);
      }),
    ]).finally(() => clock.clear(deadline));
  }
  return {
    release,
    get firstRead() { return waitFor(firstRead, { set: setTimeout, clear: clearTimeout }, 5000); },
    get reached() { return waitFor(reached, timer, timeoutMs); },
  };
}

async function withReleasedReads(gate, requests, run) {
  try { return await run(); }
  finally { gate.release(); await Promise.allSettled(requests()); }
}

test('primary diagnostic survives a rejected request during released-read cleanup', async () => {
  const primary = new Error('read barrier timed out: 1/2 reads'), secondary = new Error('request failed during cleanup');
  let release, drained = false;
  const request = new Promise((resolve, reject) => { release = () => reject(secondary); })
    .finally(() => { drained = true; });
  await assert.rejects(withReleasedReads({ release }, () => [request], async () => { throw primary; }),
    (error) => error === primary);
  assert.equal(drained, true);
});

for (const earlyResponse of [false, true]) {
  test(`read barrier reports ${earlyResponse ? 'premature HTTP 400' : 'local readiness timeout'} and releases blocked reads on failure`, async (t) => {
    const c = await fixture(t);
    let pending, early, watchdog;
    let expire;
    const timer = {
      set(callback) { expire = callback; return callback; },
      clear() { expire = undefined; },
    };
    const requests = () => early ? [pending, early] : [pending];
    const gate = readBarrier(t, 2, { requests, timeoutMs: 100, timer });
    await withReleasedReads(gate, requests, async () => {
      pending = c.auto();
      await gate.firstRead;
      if (earlyResponse) early = c.post('import-source', { fileId: 'source', unexpected: true });
      const readiness = gate.reached.then(() => 'unexpected readiness', (error) => error.message);
      if (!earlyResponse) { assert.equal(typeof expire, 'function'); expire(); }
      try {
        const outcome = await Promise.race([
          readiness,
          new Promise((resolve) => { watchdog = setTimeout(() => resolve('outer watchdog expired'), 1000); }),
        ]);
        assert.match(outcome, earlyResponse ? /request completed before read barrier.*400.*1\/2/ : /read barrier timed out.*1\/2/);
      } finally { clearTimeout(watchdog); }
    });
    assert.equal((await pending).status, 201);
    if (early) assert.equal((await early).status, 400);
  });
}

test('overlapping automatic imports synchronize at actual source reads and create one audited bundle', async (t) => {
  const c = await fixture(t), gate = readBarrier(t, 2, { requests: () => [first, second] });
  const first = c.auto(), second = c.auto();
  try {
    await gate.reached; gate.release();
    const responses = await Promise.all([first, second]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 201]);
    const bodies = await Promise.all(responses.map((r) => r.json()));
    assert.equal(bodies[0].set.id, bodies[1].set.id);
    assert.deepEqual(Object.keys(bodies[0]).sort(), ['points', 'set']);
    assert.deepEqual(c.counts(), { gcp_sets: 1, gcp_import_provenance: 1, gcp_points: 1, audit_events: 1 });
  } finally { gate.release(); await Promise.allSettled([first, second]); }
});

for (const explicit of [true, false]) {
  test(`manual ${explicit ? 'explicit' : 'inferred'} source wins while automatic source read is blocked`, async (t) => {
    const c = await fixture(t), gate = readBarrier(t, 1, { requests: () => [automatic] }), automatic = c.auto();
    try {
      await gate.reached;
      const manual = await c.manual(explicit);
      assert.equal(manual.status, 201);
      const created = await manual.json();
      gate.release();
      const reused = await automatic;
      assert.equal(reused.status, 200);
      assert.equal((await reused.json()).set.id, created.set.id);
      assert.deepEqual(c.counts(), { gcp_sets: 1, gcp_import_provenance: 1, gcp_points: 1, audit_events: 1 });
    } finally { gate.release(); await Promise.allSettled([automatic]); }
  });

  test(`automatic source wins with ${explicit ? 'explicit' : 'inferred'} manual request in flight at descriptor close`, async (t) => {
    const c = await fixture(t), open = fs.promises.open.bind(fs.promises);
    let manual;
    t.mock.method(fs.promises, 'open', async (...args) => {
      const handle = await open(...args);
      return { stat: () => handle.stat(), read: (...args) => handle.read(...args),
        async close() { await handle.close(); manual = c.manual(explicit); } };
    });
    const automatic = await c.auto();
    assert.equal(automatic.status, 201);
    const created = await automatic.json(), reused = await manual;
    assert.equal(reused.status, 200);
    assert.equal((await reused.json()).set.id, created.set.id);
    assert.deepEqual(c.counts(), { gcp_sets: 1, gcp_import_provenance: 1, gcp_points: 1, audit_events: 1 });
  });
}

test('reuse preserves current edited points, labels, roles, marks, display name and creator', async (t) => {
  const c = await fixture(t), response = await c.auto(), original = await response.json();
  const edited = c.gcp.updatePoint(original.points[0].id, { label: 'Edited', latitude: 44.6, longitude: -88.2, elevationM: 260, role: 'checkpoint', description: 'Retained' });
  const point = c.gcp.setPointInclusion({datasetId:c.dataset.id,setId:original.set.id,pointId:edited.id,included:false});
  assert.equal(point.included,false);
  c.database.prepare("INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,mime_type,created_at) VALUES (?,?,?,?,?,?,?,'2026-01-01T00:00:00.000Z')")
    .run('image', c.dataset.id, 'photo.jpg', 0, 'b'.repeat(64), 'image/jpeg', 'image/jpeg');
  const task = c.processing.createTask({ projectId: c.project.id, datasetId: c.dataset.id, displayName: 'Model' });
  const mark = c.gcp.createCorrespondence({ taskId: task.id, pointId: point.id, imageFileId: 'image', pixelX: 12, pixelY: 34, createdBy: 'ops:1' });
  const again = await c.post('import-source', { fileId: 'source', displayName: 'Different' }, 'ops:2');
  assert.equal(again.status, 200);
  const reused = await again.json();
  assert.deepEqual(reused.points, [point]);
  assert.equal(reused.points[0].included, false);
  assert.equal(reused.set.id, original.set.id);
  assert.equal(reused.set.displayName, original.set.displayName);
  assert.equal(reused.set.createdBy, 'ops:1');
  assert.deepEqual(c.gcp.getCorrespondence(mark.id), mark);
  assert.equal(c.gcp.importSet({ ...c.input, displayName: 'Direct', createdBy: 'ops:3' }).id, original.set.id);
  assert.equal(c.counts().audit_events, 1);
});

const snapshot = (database) => JSON.stringify(['gcp_sets', 'gcp_import_provenance', 'gcp_points', 'gcp_image_correspondences', 'audit_events']
  .map((table) => database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));

for (const first of ['manual', 'stored']) test(`NAD83 derived frame preserves ${first}-first stored bytes and edited point identity`, async (t) => {
  const format = 'emlid-all-columns-v1', cs = 'NAD83(2011) / WISCRS Dodge and Jefferson (ftUS) + NAVD88 height (ftUS)';
  const content = `Name,Code,Easting,Northing,Elevation,Longitude,Latitude,Ellipsoidal height,CS name\nS,GCP,1000,2000,820,-89.5,44.5,700,${cs}\n`;
  const c = await fixture(t, { content, format });
  const preview = await (await c.post('import-preview', { format, content })).json();
  const token = require('../server/gcpImport').confirmationToken(parseGcpInterchange({ format, content }));
  assert.equal(preview.confirmationToken, token);
  const manual = () => c.manual(false, { confirmationToken: token });
  const initial = await (first === 'manual' ? manual() : c.auto());
  assert.equal(initial.status, 201);
  const { set, points: [point] } = await initial.json();
  assert.equal(set.crs, 'EPSG:4326', 'legacy identity CRS stays unchanged');
  assert.equal(set.outputCrs, 'EPSG:6318');
  assert.equal(preview.outputCrs, 'EPSG:6318');
  assert.equal(set.provenance.coordinateSystem, cs);
  assert.equal(set.sourceSha256, crypto.createHash('sha256').update(content).digest('hex'));
  c.gcp.updatePoint(point.id, { role: 'checkpoint', label: 'Edited' });
  const edited = c.gcp.setPointInclusion({ datasetId: c.dataset.id, setId: set.id, pointId: point.id, included: false });
  c.database.prepare("INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,mime_type,created_at) VALUES (?,?,?,?,?,?,?,'2026-01-01T00:00:00.000Z')")
    .run('image', c.dataset.id, 'photo.jpg', 0, 'b'.repeat(64), 'image/jpeg', 'image/jpeg');
  const task = c.processing.createTask({ projectId: c.project.id, datasetId: c.dataset.id, displayName: 'Model' });
  const mark = c.gcp.createCorrespondence({ taskId: task.id, pointId: point.id, imageFileId: 'image', pixelX: 12, pixelY: 34 });
  const before = snapshot(c.database);
  const reused = await (first === 'manual' ? c.auto() : manual());
  assert.equal(reused.status, 200);
  assert.deepEqual((await reused.json()).points, [edited]);
  assert.equal(c.gcp.getPoint(point.id).setId, set.id);
  assert.deepEqual(c.gcp.getCorrespondence(mark.id), mark);
  assert.equal(snapshot(c.database), before);
  assert.equal(c.database.prepare('SELECT source_content FROM gcp_sets WHERE id=?').get(set.id).source_content, content);
});

for (const reuse of [false, true]) {
  for (const drift of ['file relative path', 'dataset relative path', 'dataset root key']) {
    test(`automatic ${reuse ? 'reuse' : 'creation'} refuses literal ${drift} drift after reading the old location`, async (t) => {
      const c = await fixture(t);
      if (reuse) assert.equal((await c.auto()).status, 201);
      const before = snapshot(c.database), gate = readBarrier(t, 1, { requests: () => [pending] }), pending = c.auto();
      try {
        await gate.reached;
        const exec = c.database.exec.bind(c.database);
        let changedInTransaction = false;
        t.mock.method(c.database, 'exec', (sql) => {
          const result = exec(sql);
          if (sql === 'BEGIN IMMEDIATE') {
            changedInTransaction = true;
            if (drift === 'file relative path') c.database.prepare("UPDATE dataset_files SET relative_path='nested/../points.csv' WHERE id='source'").run();
            if (drift === 'dataset relative path') c.database.prepare("UPDATE datasets SET relative_path='flight/.' WHERE id=?").run(c.dataset.id);
            if (drift === 'dataset root key') c.database.prepare("UPDATE datasets SET root_key='alternate' WHERE id=?").run(c.dataset.id);
          }
          return result;
        });
        gate.release();
        const response = await pending;
        assert.equal(changedInTransaction, true);
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { code: 'invalid_source_file', error: 'GCP source file does not match this dataset and input' });
        assert.equal(snapshot(c.database), before);
      } finally { gate.release(); await Promise.allSettled([pending]); }
    });
  }
}

const incompatible = [
  ['source body', "UPDATE gcp_sets SET source_content='corrupt'"],
  ['source digest', `UPDATE gcp_sets SET source_sha256='${'b'.repeat(64)}'`],
  ['source byte size', 'UPDATE gcp_sets SET source_byte_size=1'],
  ['stored format', "UPDATE gcp_sets SET source_format='generic-geojson-v1'"],
  ['missing provenance', 'DELETE FROM gcp_import_provenance'],
  ['adapter', "UPDATE gcp_import_provenance SET adapter='other'"],
  ['coordinate system', "UPDATE gcp_import_provenance SET coordinate_system='other'"],
  ['vertical datum', "UPDATE gcp_import_provenance SET vertical_datum='other'"],
  ['linear unit', "UPDATE gcp_import_provenance SET linear_unit='ftUS'"],
  ['elevation source', "UPDATE gcp_import_provenance SET elevation_source='other'"],
  ['geographic check', "UPDATE gcp_import_provenance SET geographic_cross_check='other'"],
  ['provenance digest', `UPDATE gcp_import_provenance SET source_sha256='${'b'.repeat(64)}'`],
];
for (const [name, sql] of incompatible) {
  test(`incompatible retained ${name} is a fixed source conflict without mutation`, async (t) => {
    const c = await fixture(t);
    assert.equal((await c.auto()).status, 201);
    c.database.exec(sql);
    const before = snapshot(c.database);
    for (const response of [await c.auto(), await c.manual()]) {
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { code: 'gcp_source_conflict', error: 'gcp_source_conflict' });
    }
    assert.throws(() => c.gcp.importSet(c.input), { code: 'gcp_source_conflict' });
    assert.equal(snapshot(c.database), before);
  });
}

test('multiple pre-existing source rows conflict instead of choosing, merging or cleaning up', async (t) => {
  const c = await fixture(t);
  const first = c.gcp.importSet(c.input), second = c.gcp.importSet({ ...c.input, sourceFileId: null });
  c.database.prepare('UPDATE gcp_sets SET source_file_id=? WHERE id=?').run('source', second.id);
  const before = snapshot(c.database);
  assert.notEqual(first.id, second.id);
  for (const response of [await c.auto(), await c.manual()]) {
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'gcp_source_conflict');
  }
  assert.equal(snapshot(c.database), before);
});

test('null-source manual imports and matching bytes at distinct files and datasets remain independent', async (t) => {
  const c = await fixture(t);
  const body = { displayName: 'Unassociated', format: FORMAT, content: CONTENT };
  const first = await c.post('import', body), second = await c.post('import', body);
  assert.equal(first.status, 201); assert.equal(second.status, 201);
  const a = await first.json(), b = await second.json();
  assert.equal(a.set.sourceFileId, null); assert.equal(b.set.sourceFileId, null);
  assert.notEqual(a.set.id, b.set.id);
  const directA = c.gcp.importSet({ ...c.input, sourceFileId: null }), directB = c.gcp.importSet({ ...c.input, sourceFileId: null });
  assert.notEqual(directA.id, directB.id);
  const original = c.gcp.importSet(c.input);
  c.database.prepare("INSERT INTO dataset_files(id,dataset_id,relative_path,byte_size,sha256,content_type,created_at) VALUES (?,?,?,?,?,?,'2026-01-01T00:00:00.000Z')")
    .run('other-file', c.dataset.id, 'other.csv', Buffer.byteLength(CONTENT), c.input.sourceSha256, 'text/csv');
  const otherFile = c.gcp.importSet({ ...c.input, sourceFileId: 'other-file', sourceFilename: 'other.csv' });
  assert.notEqual(otherFile.id, original.id);
  const other = c.processing.createDataset({ projectId: c.project.id, displayName: 'Other', storageMode: 'managed', rootKey: 'datasets', relativePath: 'other' });
  c.processing.finalizeDataset(other.id, [{ id: 'other-dataset-file', relativePath: 'points.csv', byteSize: Buffer.byteLength(CONTENT), sha256: c.input.sourceSha256 }], 'c'.repeat(64));
  const otherDataset = c.gcp.importSet({ ...c.input, datasetId: other.id, sourceFileId: 'other-dataset-file' });
  assert.notEqual(otherDataset.id, original.id);
  assert.equal(c.counts().gcp_sets, 7);
});

test('two real SQLite connections share source identity (sequential-only control)', async (t) => {
  const c = await fixture(t), otherDatabase = openDatabase(c.filename);
  t.after(() => otherDatabase.close());
  const other = new GcpRepository(otherDatabase);
  const created = c.gcp.importSetResult(c.input), reused = other.importSetResult(c.input);
  assert.equal(created.reused, false); assert.equal(reused.reused, true);
  assert.equal(created.set.id, reused.set.id);
  assert.equal(c.counts().gcp_sets, 1);
});

test('a controlled competing SQLite writer is revalidated after BEGIN IMMEDIATE, without sleeps', async (t) => {
  const { Worker } = require('node:worker_threads');
  const c = await fixture(t), shared = new SharedArrayBuffer(4), signal = new Int32Array(shared);
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData.filename);
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    db.prepare("UPDATE datasets SET status='archived' WHERE id=?").run(workerData.datasetId);
    parentPort.postMessage('locked');
    if (Atomics.wait(new Int32Array(workerData.shared), 0, 0, 10000) === 'timed-out') throw new Error('transaction signal timed out');
    db.exec('COMMIT'); db.close();
  `, { eval: true, workerData: { filename: c.filename, datasetId: c.dataset.id, shared } });
  const exited = new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', resolve); });
  await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  const exec = c.database.exec.bind(c.database);
  let began = false;
  t.mock.method(c.database, 'exec', (sql) => {
    if (sql === 'BEGIN IMMEDIATE') { began = true; Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); }
    return exec(sql);
  });
  assert.throws(() => c.gcp.importSet(c.input), { code: 'dataset_not_available' });
  assert.equal(began, true);
  assert.equal(await exited, 0);
  assert.deepEqual(c.counts(), { gcp_sets: 0, gcp_import_provenance: 0, gcp_points: 0, audit_events: 0 });
});

for (const drift of ['digest', 'byte size', 'dataset association', 'dataset status']) {
  test(`automatic import revalidates ${drift} changed during actual source read`, async (t) => {
    const c = await fixture(t), gate = readBarrier(t, 1, { requests: () => [pending] }), pending = c.auto();
    try {
      await gate.reached;
      if (drift === 'digest') c.database.prepare('UPDATE dataset_files SET sha256=? WHERE id=?').run('b'.repeat(64), 'source');
      if (drift === 'byte size') c.database.prepare('UPDATE dataset_files SET byte_size=1 WHERE id=?').run('source');
      if (drift === 'dataset status') c.database.prepare("UPDATE datasets SET status='archived' WHERE id=?").run(c.dataset.id);
      if (drift === 'dataset association') {
        const other = c.processing.createDataset({ projectId: c.project.id, displayName: 'Other', storageMode: 'managed', rootKey: 'datasets', relativePath: 'other' });
        c.database.prepare('UPDATE dataset_files SET dataset_id=? WHERE id=?').run(other.id, 'source');
      }
      gate.release();
      const response = await pending;
      assert.equal(response.status, drift === 'dataset status' ? 409 : 400);
      assert.equal((await response.json()).code, drift === 'dataset status' ? 'dataset_not_available' : 'invalid_source_file');
      assert.deepEqual(c.counts(), { gcp_sets: 0, gcp_import_provenance: 0, gcp_points: 0, audit_events: 0 });
    } finally { gate.release(); await Promise.allSettled([pending]); }
  });
}

test('archived auto reuse is read-only and fully validated, while manual and direct imports remain denied', async (t) => {
  const c = await fixture(t);
  assert.equal((await c.auto()).status, 201);
  c.database.prepare("UPDATE datasets SET status='archived' WHERE id=?").run(c.dataset.id);
  const before = snapshot(c.database);
  assert.equal((await c.auto()).status, 200);
  assert.equal((await c.manual()).status, 409);
  assert.throws(() => c.gcp.importSet(c.input), { code: 'dataset_not_available' });
  assert.equal(snapshot(c.database), before);
  fs.writeFileSync(path.join(c.root, 'datasets/flight/points.csv'), CONTENT.replace('250', '260'));
  const changed = await c.auto();
  assert.equal(changed.status, 409); assert.equal((await changed.json()).code, 'gcp_source_changed');
  assert.equal(snapshot(c.database), before);
});

for (const route of ['auto', 'manual']) {
  for (const failure of ['audit insert', 'point insert']) {
    test(`${route} real ${failure} failure rolls back the bundle and clean retry audits once`, async (t) => {
      const c = await fixture(t);
      assert.equal(c.repository.database, c.processing.database);
      const table = failure === 'audit insert' ? 'audit_events' : 'gcp_points';
      c.database.exec(`CREATE TEMP TRIGGER fail_import BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'synthetic insert failure'); END`);
      const failed = await c[route]();
      assert.ok(failed.status >= 400);
      assert.deepEqual(c.counts(), { gcp_sets: 0, gcp_import_provenance: 0, gcp_points: 0, audit_events: 0 });
      c.database.exec('DROP TRIGGER fail_import');
      assert.equal((await c[route]()).status, 201);
      assert.equal((await c[route]()).status, 200);
      assert.deepEqual(c.counts(), { gcp_sets: 1, gcp_import_provenance: 1, gcp_points: 1, audit_events: 1 });
      const audit = c.database.prepare("SELECT * FROM audit_events WHERE action='gcp.set_imported'").get();
      assert.equal(audit.actor_type, 'admin'); assert.equal(audit.actor_id, 'ops:1');
      assert.equal(audit.entity_type, 'gcp_set');
      assert.equal(audit.entity_id, c.gcp.listSets(c.dataset.id)[0].id);
    });
  }
}

test('a thrown real audit callback after writing also rolls back its audit and source rows', async (t) => {
  const c = await fixture(t), audit = c.repository.audit.bind(c.repository);
  const mocked = t.mock.method(c.repository, 'audit', (input) => { audit(input); throw new Error('synthetic post-audit failure'); });
  assert.ok((await c.auto()).status >= 400);
  assert.deepEqual(c.counts(), { gcp_sets: 0, gcp_import_provenance: 0, gcp_points: 0, audit_events: 0 });
  mocked.mock.restore();
  assert.equal((await c.auto()).status, 201);
  assert.equal((await c.auto()).status, 200);
  assert.equal(c.counts().audit_events, 1);
});
