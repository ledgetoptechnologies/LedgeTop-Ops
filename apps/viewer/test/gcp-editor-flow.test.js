'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { hashToken } = require('../server/auth');
const { config } = require('../server/config');
const { openDatabase } = require('../server/database');
const { createProcessingApi } = require('../server/processingApi');
const { ProcessingRepository } = require('../server/processingRepository');
const { ViewerRepository } = require('../server/repository');
const { StorageManager } = require('../server/storageManager');

const CS = 'NAD83(2011) / WISCRS Dodge and Jefferson (ftUS) + NAVD88 height (ftUS)';
const SOURCE = 'flight/survey/deep/points.csv';
const CONTROL_NAMES = ['1a', '2a', '3a', '4a'];
const EMLID = [
  'Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,CS name',
  `1a,GCP,1000,2000,820,nail,-89.5,44.5,706.6,${CS}`,
  `2a,GCP,1100,2000,821,nail,-89.4996,44.5,707.6,${CS}`,
  `3a,GCP,1000,2100,822,nail,-89.5,44.5003,708.6,${CS}`,
  `4a,GCP,1100,2100,823,nail,-89.4996,44.5003,709.6,${CS}`,
  `8a,CP,1050,2050,822.5,check,-89.4998,44.50015,709.1,${CS}`,
  `1,,1000.2,2000,820.1,instant,-89.500001,44.5,706.7,${CS}`,
  `2,,1100.2,2000,821.1,instant,-89.499601,44.5,707.7,${CS}`,
].join('\r\n') + '\r\n';
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ltds-gcp-editor-flow-'));
  const datasets = path.join(root, 'datasets');
  let database, server;
  t.after(async () => {
    try {
      if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      try { database?.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  });
  database = openDatabase(path.join(root, 'viewer.sqlite'));
  const processing = new ProcessingRepository(database);
  const project = processing.createProject({ displayName: 'Synthetic Survey' });
  const draft = processing.createDataset({ projectId: project.id, displayName: 'Synthetic Flight',
    storageMode: 'managed', rootKey: 'datasets', relativePath: 'synthetic-flight' });
  function file(id, relativePath, content, contentType, metadata) {
    const bytes = Buffer.from(content);
    const absolutePath = path.join(datasets, draft.relativePath, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, bytes);
    return { id, relativePath, byteSize: bytes.length, sha256: sha256(bytes), contentType, metadata };
  }
  const photos = [['far', 44.5005], ['near', 44.50005], ['middle', 44.5001]].map(([id, latitude]) =>
    file(id, `flight/images/${id}.jpg`, `synthetic image bytes: ${id}`, 'image/jpeg', {
      width: 4000, height: 3000, gps: { latitude, longitude: -89.5 },
    }));
  const manifest = [...photos, file('survey-csv', SOURCE, EMLID, 'text/csv')];
  const dataset = processing.finalizeDataset(draft.id, manifest, sha256(JSON.stringify(manifest)));
  const provider = processing.upsertProvider({ type: 'nodeodm', displayName: 'Synthetic ODM',
    endpoint: 'http://synthetic-odm.invalid', enabled: true });
  processing.updateProviderCapabilities(provider.id, {
    capabilities: { options: ['pc-ept', 'gltf', '3d-tiles'].map(name => ({ name, type: 'bool' })) },
    fingerprint: sha256('synthetic capability fingerprint'), health: 'healthy',
  });
  // Admission sees a fresh heartbeat, but nothing claims or executes the SQLite submit row.
  processing.recordWorkerHeartbeat('synthetic-worker', { meshDerivatives: config.meshDerivativesEnabled });
  const token = crypto.randomBytes(32).toString('base64url');
  const session = processing.createAdminSession({ tokenHash: hashToken(token), subject: 'ops:synthetic',
    permissions: ['viewer.gcp.read', 'viewer.gcp.write', 'viewer.processing.write'],
    expiresAt: new Date(Date.now() + 300_000).toISOString() });
  const storage = { resolve: StorageManager.prototype.resolve, roots: { datasets } };
  let externalCalls = 0;
  const denyExternal = () => { externalCalls++; throw new Error('unexpected outbound service call'); };
  const app = express();
  app.use(express.json({ verify: (req, _res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use(createProcessingApi({ repository: new ViewerRepository(database), processing, storage,
    providerFetch: denyExternal, clientGrantFetch: denyExternal }));
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve);
    server.once('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(route, status, { method = 'GET', key, body } = {}) {
    const headers = { authorization: `Bearer ${token}` };
    if (key) headers['Idempotency-Key'] = key;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${base}${route}`, { method, headers, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(5000) });
    const raw = await response.text();
    assert.equal(response.status, status, `${method} ${route} (${key ?? 'no key'}): ${raw}`);
    return { body: JSON.parse(raw), replayed: response.headers.get('Idempotency-Replayed') };
  }
  return { request, database, processing, project, dataset, provider, session,
    assertNoExternalCalls: () => assert.equal(externalCalls, 0) };
}

test('GCP editor HTTP flow imports, ranks, marks and freezes the first Start selection', async t => {
  const { request, database, processing, project, dataset, provider, session, assertNoExternalCalls } = await fixture(t);
  const datasetRoute = `/api/v1/datasets/${dataset.id}`;
  const get = async route => (await request(route, 200)).body;
  const post = async (route, status, key, body) => (await request(route, status, { method: 'POST', key, body })).body;
  const patch = (route, key, body) => request(route, 200, { method: 'PATCH', key, body });

  const { sources } = await get(`${datasetRoute}/gcp-sources`);
  assert.equal(sources.length, 1);
  const [source] = sources;
  assert.deepEqual([source.fileId, source.name, source.format, source.pointCount, source.checkpointCount,
    source.coordinateSystem, source.linearUnit, source.importable],
  ['survey-csv', SOURCE, 'emlid-all-columns-v1', 7, 1, CS, 'ftUS', true]);
  const { set, points } = await post(`${datasetRoute}/gcp-sets/import-source`, 201, 'import-stored-survey', { fileId: source.fileId });
  assert.equal(set.sourceFileId, source.fileId);
  assert.deepEqual(Object.fromEntries(points.map(point => [point.externalId, [point.included, point.role]])), {
    '1': [true, 'control'], '2': [true, 'control'], '1a': [true, 'control'], '2a': [true, 'control'],
    '3a': [true, 'control'], '4a': [true, 'control'], '8a': [true, 'checkpoint'],
  });
  const byName = Object.fromEntries(points.map(point => [point.externalId, point]));
  const ranked = await get(`${datasetRoute}/gcp-images?pointId=${byName['1a'].id}&mode=nearest&limit=200`);
  assert.equal(ranked.selectedPoint.id, byName['1a'].id);
  assert.equal(ranked.ranking.mode, 'nearest');
  assert.equal(ranked.ranking.radiusM, null);
  assert.deepEqual(ranked.images.map(image => image.id), ['near', 'middle', 'far']);
  const distances = ranked.images.map(image => image.distanceM);
  assert.ok(distances.every((distance, i) => Number.isFinite(distance) && distance > (distances[i - 1] ?? 0)));
  assert.ok(distances[1] < 15.24 && distances[2] > 15.24, 'nearest includes cameras beyond the client radius of 50 ft');

  const inclusionRoute = name => `${datasetRoute}/gcp-sets/${set.id}/points/${byName[name].id}/inclusion`;
  const roleRoute = name => `/api/v1/gcp-points/${byName[name].id}`;
  const readPoint = async name => (await get(`/api/v1/gcp-sets/${set.id}`)).points.find(point => point.id === byName[name].id);
  // Every point starts included; the staff member excludes the two instant reads they do not use.
  for (const name of ['1', '2']) assert.equal((await patch(inclusionRoute(name), `exclude-instant-${name}`, { included: false })).body.point.included, false);
  async function assertReplay(route, key, body, first) {
    const receipt = processing.getAdminIdempotency(session.id, key);
    assert.equal(receipt?.response_status, 200, `${key} has a completed SQLite receipt`);
    assert.deepEqual(JSON.parse(receipt.response_json), first.body);
    assert.equal(first.replayed, null);
    const replay = await patch(route, key, body);
    assert.equal(replay.replayed, 'true');
    assert.deepEqual(replay.body, first.body);
    assert.deepEqual(processing.getAdminIdempotency(session.id, key), receipt);
  }
  const roleEdit = await patch(roleRoute('4a'), 'make-checkpoint', { role: 'checkpoint' });
  assert.equal(roleEdit.body.point.role, 'checkpoint');
  assert.deepEqual(await readPoint('4a'), roleEdit.body.point);
  const roleRestored = await patch(roleRoute('4a'), 'restore-control', { role: 'control' });
  await assertReplay(roleRoute('4a'), 'make-checkpoint', { role: 'checkpoint' }, roleEdit);
  assert.equal(roleRestored.body.point.role, 'control');
  assert.deepEqual(await readPoint('4a'), roleRestored.body.point, 'late role replay does not undo a newer edit');

  const { task } = await post('/api/v1/tasks', 201, 'create-gcp-draft', {
    submissionId: crypto.randomUUID(), projectId: project.id, datasetId: dataset.id, displayName: 'Synthetic GCP Draft', gcpDecision: true,
  });
  assert.deepEqual([task.projectId, task.datasetId, task.status, task.activeAttemptId, task.metadata.gcpDecisionRequired],
    [project.id, dataset.id, 'draft', null, true]);
  const marksRoute = `/api/v1/tasks/${task.id}/gcp-correspondences`;
  const attemptsRoute = `/api/v1/tasks/${task.id}/attempts`;
  const mark = async (name, pixelX, pixelY) => {
    const body = { pointId: byName[name].id, imageFileId: ranked.images[0].id, pixelX, pixelY };
    const { correspondence } = await post(marksRoute, 201, `save-mark-${name}`, body);
    assert.deepEqual([correspondence.taskId, correspondence.pointId, correspondence.imageFileId, correspondence.pixelX, correspondence.pixelY],
      [task.id, body.pointId, body.imageFileId, pixelX, pixelY]);
    return correspondence;
  };
  const start = (status, key) => post(attemptsRoute, status, key, { providerId: provider.id, gcpStep: 'start' });
  const savedMarks = [await mark('1a', 100, 200)];
  assert.equal((await start(409, 'start-missing-controls')).code, 'gcp_points_untagged');
  for (const [i, name] of CONTROL_NAMES.slice(1).entries()) savedMarks.push(await mark(name, 101 + i, 201 + i));
  assert.equal((await start(409, 'start-missing-checkpoint')).code, 'gcp_points_untagged',
    'all controls are marked, but the included checkpoint still needs a mark');
  savedMarks.push(await mark('8a', 500, 600));
  const includedInstant = await patch(inclusionRoute('1'), 'include-instant-read', { included: true });
  assert.equal(includedInstant.body.point.included, true);
  assert.deepEqual(await readPoint('1'), includedInstant.body.point);
  assert.equal((await start(409, 'start-reincluded-unmarked')).code, 'gcp_points_untagged',
    'a re-included instant read now needs a mark');
  savedMarks.push(await mark('1', 700, 800));
  const excludedInstant = await patch(inclusionRoute('1'), 'exclude-instant-read', { included: false });
  await assertReplay(inclusionRoute('1'), 'include-instant-read', { included: true }, includedInstant);
  assert.equal(excludedInstant.body.point.included, false);
  assert.deepEqual(await readPoint('1'), excludedInstant.body.point, 'late Include replay does not undo a newer choice');
  const { correspondences } = await get(marksRoute);
  assert.deepEqual(correspondences.map(mark => mark.id).sort(), savedMarks.map(mark => mark.id).sort());

  const skip = await post(attemptsRoute, 409, 'skip-with-saved-marks', { providerId: provider.id, gcpStep: 'skip' });
  assert.equal(skip.code, 'gcp_skip_has_marks');
  assert.equal(processing.getTask(task.id).activeAttemptId, null);
  assert.equal(processing.getTask(task.id).status, 'draft');
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM processing_jobs').get().n, 0);

  const { attempt } = await start(202, 'start-completed-selection');
  assert.deepEqual([attempt.taskId, attempt.datasetId, attempt.providerId, attempt.status], [task.id, dataset.id, provider.id, 'pending']);
  assert.equal(processing.getTask(task.id).activeAttemptId, attempt.id);
  assert.deepEqual(database.prepare('SELECT job_type, status FROM processing_jobs WHERE attempt_id=?').all(attempt.id)
    .map(row => [row.job_type, row.status]), [['submit', 'pending']]);
  const solve = processing.getAttemptGcpSnapshot(attempt.id);
  assert.equal(solve.correspondenceCount, CONTROL_NAMES.length);
  assert.equal(solve.sha256, sha256(solve.content));
  const [crs, ...lines] = solve.content.trimEnd().split('\n');
  assert.equal(crs, 'EPSG:6318');
  // Exact membership excludes 8a and both instant reads, even though 1 has a saved mark.
  const rows = lines.map(line => line.split(' '));
  const elevationsFtUS = [820, 821, 822, 823];
  assert.deepEqual(rows.map(([x, y, , px, py, image, label]) => [x, y, px, py, image, label]), [
    ['-89.5', '44.5', '100', '200', 'near.jpg', '1a'],
    ['-89.4996', '44.5', '101', '201', 'near.jpg', '2a'],
    ['-89.5', '44.5003', '102', '202', 'near.jpg', '3a'],
    ['-89.4996', '44.5003', '103', '203', 'near.jpg', '4a'],
  ]);
  rows.forEach((row, i) => assert.ok(Math.abs(Number(row[2]) - elevationsFtUS[i] * 1200 / 3937) < 1e-6));
  const gcpInput = processing.getAttemptProvenance(attempt.id).submission.inputFiles.find(file => file.relativePath === 'gcp_list.txt');
  assert.deepEqual(gcpInput, { relativePath: 'gcp_list.txt', byteSize: Buffer.byteLength(solve.content), sha256: solve.sha256 });
  const checkpoints = processing.getAttemptGcpCheckpoints(attempt.id);
  assert.equal(checkpoints.checkpointCount, 1);
  assert.equal(checkpoints.content.verticalDatum, CS);
  assert.deepEqual(checkpoints.content.points.map(point => [point.pointId, point.externalId, point.marks]),
    [[byName['8a'].id, '8a', [{ image: 'near.jpg', pixelX: 500, pixelY: 600 }]]]);

  // Change live selection in ways that would alter both snapshots if recomputed.
  assert.equal((await patch(inclusionRoute('1'), 'include-after-start', { included: true })).body.point.included, true);
  assert.equal((await patch(roleRoute('8a'), 'role-after-start', { role: 'control' })).body.point.role, 'control');
  assert.equal((await readPoint('1')).included, true);
  assert.equal((await readPoint('8a')).role, 'control');
  assert.deepEqual(processing.getAttemptGcpSnapshot(attempt.id), solve);
  assert.deepEqual(processing.getAttemptGcpCheckpoints(attempt.id), checkpoints);
  assertNoExternalCalls();
});
