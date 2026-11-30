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
const { StorageManager } = require('../server/storageManager');
const { parseGcpInterchange, confirmationToken, MAX_SOURCE_BYTES } = require('../server/gcpImport');

const FORMAT = 'emlid-all-columns-v1';
const csv = (cs = 'Local grid', count = 7) => 'Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,CS name\n' +
  Array.from({ length: count }, (_, i) => `P${i},${i % 2 ? 'CP' : 'GCP'},1000,2000,820,nail,-89.5,44.5,706.6,${cs}\n`).join('');
const GENERIC = 'point_id,label,latitude,longitude,elevation_m,role\np,p,44,-89,250,checkpoint\n';
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('malformed stored UTF8 refuses preview, discovery and import before issuing tokens or mutating GCPs', async (t) => {
  const text = csv('Grid (m) height (m)'), index = text.indexOf('nail');
  const entries = [Buffer.from([0x80]), Buffer.from([0x81]), Buffer.from([0xc0, 0xaf]), Buffer.from([0xe2, 0x82])]
    .map((invalid, i) => [`bad${i}`, `bad${i}.csv`, Buffer.concat([Buffer.from(text.slice(0, index)), invalid, Buffer.from(text.slice(index + 1))])]);
  assert.notEqual(sha(entries[0][2]), sha(entries[1][2]));
  assert.equal(entries[0][2].toString('utf8'), entries[1][2].toString('utf8'), 'distinct raw sources collide under lossy decoding');
  const c = await fixture(t, entries), before = c.counts(), results = [];
  const discovery = await fetch(`${c.base}/api/v1/datasets/${c.dataset.id}/gcp-sources`, { headers: { authorization: `Bearer ${c.tokens.read}` } });
  assert.equal(discovery.status, 200);
  const sources = (await discovery.json()).sources;
  for (const [fileId] of entries) {
    for (const response of [await c.preview({ fileId }), await c.importSource({ fileId })])
      results.push({ status: response.status, body: await response.json() });
  }
  for (const { status, body } of results) {
    assert.equal(status, 400);
    assert.equal(body.code, 'invalid_gcp_input');
    assert.equal(body.error, 'GCP coordinates or units are invalid or ambiguous.');
    assert.equal(Object.hasOwn(body, 'confirmationToken'), false);
    assert.equal(Object.hasOwn(body, 'sourceSha256'), false);
  }
  for (const source of sources) {
    assert.equal(source.importable, false); assert.equal(source.errorCode, 'invalid_gcp_input');
  }
  const after = c.counts(); delete before.admin_idempotency; delete after.admin_idempotency;
  assert.deepEqual(after, before, 'rejected imports create no GCPs, provenance or audit writes');
});

test('unitless Emlid point overflow wins over missing units in parser, preview, discovery and import', async (t) => {
  const content = csv('Local grid', 5001), c = await fixture(t, [['source', 'points.csv', content]]), before = c.counts();
  let parserError;
  try { parseGcpInterchange({ format: FORMAT, content }); } catch (error) { parserError = error; }
  const preview = await c.preview({ fileId: 'source' }), p = await preview.json();
  const imported = await c.importSource({ fileId: 'source' }), i = await imported.json();
  const discovery = await fetch(`${c.base}/api/v1/datasets/${c.dataset.id}/gcp-sources`, { headers: { authorization: `Bearer ${c.tokens.read}` } });
  assert.equal(discovery.status, 200);
  const sources = (await discovery.json()).sources;
  assert.equal(parserError?.code, 'gcp_input_too_large');
  assert.equal(parserError.message, 'GCP input exceeds 5000 points');
  for (const [response, body] of [[preview, p], [imported, i]]) {
    assert.equal(response.status, 400); assert.equal(body.code, 'gcp_input_too_large');
    assert.equal(Object.hasOwn(body, 'confirmationToken'), false);
  }
  assert.equal(sources[0].importable, false); assert.equal(sources[0].errorCode, 'gcp_input_too_large');
  const after = c.counts(); delete before.admin_idempotency; delete after.admin_idempotency;
  assert.deepEqual(after, before);
});

test('lossless Unicode including encoded replacement characters and BOM retains raw stored source identity', async (t) => {
  const entries = [];
  for (const bom of ['', '\uFEFF']) for (const format of ['emlid', 'generic']) {
    const text = format === 'emlid' ? csv('Grid (m) height (m)', 1).replace('nail', 'café 測量 🛰 \uFFFD') : GENERIC.replace('p,p,', 'p,café 測量 🛰 \uFFFD,');
    const fileId = `${format}-${bom ? 'bom' : 'plain'}`;
    entries.push([fileId, `${fileId}.csv`, Buffer.from(bom + text, 'utf8')]);
  }
  const c = await fixture(t, entries);
  const discovery = await fetch(`${c.base}/api/v1/datasets/${c.dataset.id}/gcp-sources`, { headers: { authorization: `Bearer ${c.tokens.read}` } });
  assert.equal(discovery.status, 200);
  for (const source of (await discovery.json()).sources) assert.equal(source.importable, true);
  for (const [fileId, , bytes] of entries) {
    const response = await c.preview({ fileId }); assert.equal(response.status, 200);
    const p = await response.json(); assert.equal(p.sourceSha256, sha(bytes));
    assert.equal(fileId.startsWith('emlid') ? p.sample[0].description : p.sample[0].label, 'café 測量 🛰 \uFFFD');
    const imported = await c.importSource({ fileId, confirmationToken: p.confirmationToken });
    assert.equal(imported.status, 201);
    assert.equal((await imported.json()).set.sourceSha256, sha(bytes));
  }
});

test('exactly 5000 Emlid points still require units and import when explicitly confirmed', async (t) => {
  const content = csv('Local grid', 5000), declarations = { linearUnit: 'm' };
  assert.throws(() => parseGcpInterchange({ format: FORMAT, content }), (error) => error.code === 'gcp_units_required');
  assert.equal(parseGcpInterchange({ format: FORMAT, content, declarations }).points.length, 5000);
  const c = await fixture(t, [['source', 'points.csv', content]]);
  const bare = await c.preview({ fileId: 'source' });
  assert.equal(bare.status, 400); assert.equal((await bare.json()).code, 'gcp_units_required');
  const response = await c.preview({ fileId: 'source', declarations }); assert.equal(response.status, 200);
  const p = await response.json(); assert.equal(p.pointCount, 5000);
  const imported = await c.importSource({ fileId: 'source', declarations, confirmationToken: p.confirmationToken });
  assert.equal(imported.status, 201); assert.equal((await imported.json()).points.length, 5000);
  assert.equal(c.counts().gcp_points, 5000);
});

test('manual preview token matches the fixed accepted pre-feature legacy vector', async (t) => {
  // Captured from a1a91f904257b3a2262f3ce184f1bd143a33df6f, not the current encoder.
  const content = 'Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,CS name\nP0,GCP,1000,2000,820,nail,-89.5,44.5,706.6,Local grid\n';
  const expected = 'cfe8f482e6b4e9c8c3bec82209b5e6bcd195ab4d1f52fe1e070c0d5e235326fb';
  const declarations = { linearUnit: 'm' }, parsed = parseGcpInterchange({ format: FORMAT, content, declarations });
  assert.equal(parsed.sourceSha256, 'f11244c6fc0c9a007ed58ff65ee5e19d72a50f7c29131c76f72385da0aac2a63');
  assert.equal(confirmationToken(parsed), expected);
  const c = await fixture(t, [['source', 'points.csv', content]]);
  const response = await c.post('import-preview', { format: FORMAT, content, declarations });
  assert.equal(response.status, 200); assert.equal((await response.json()).confirmationToken, expected);
  const imported = await c.post('import', { displayName: 'Legacy vector', format: FORMAT, content, declarations,
    confirmationToken: expected }, { key: crypto.randomUUID() });
  assert.equal(imported.status, 201);
});

async function fixture(t, files = [['source', 'survey/points.csv', csv()]]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-stored-preview-'));
  const database = openDatabase(path.join(root, 'viewer.sqlite'));
  const repository = new ViewerRepository(database), processing = new ProcessingRepository(database);
  const project = processing.createProject({ displayName: 'Synthetic' });
  const storage = { resolve: StorageManager.prototype.resolve, roots: { datasets: path.join(root, 'datasets'), alternate: path.join(root, 'datasets') } };
  const addDataset = (entries = files) => {
    const dataset = processing.createDataset({ projectId: project.id, displayName: `Synthetic flight ${crypto.randomUUID()}`, storageMode: 'managed', rootKey: 'datasets', relativePath: crypto.randomUUID() });
    for (const [, name, content] of entries) {
      const filename = path.join(storage.roots.datasets, dataset.relativePath, name);
      fs.mkdirSync(path.dirname(filename), { recursive: true }); fs.writeFileSync(filename, content);
    }
    processing.finalizeDataset(dataset.id, entries.map(([id, relativePath, content]) => ({ id, relativePath, byteSize: Buffer.byteLength(content), sha256: sha(content) })), 'a'.repeat(64));
    return dataset;
  };
  const dataset = addDataset();
  const tokens = {};
  for (const [name, permissions] of [['write', ['viewer.gcp.write', 'viewer.gcp.read']], ['read', ['viewer.gcp.read']], ['expired', ['viewer.gcp.write']], ['revoked', ['viewer.gcp.write']]]) {
    tokens[name] = `synthetic-${name}-token-${'0'.repeat(32)}`;
    const session = processing.createAdminSession({ tokenHash: auth.hashToken(tokens[name]), subject: `ops:synthetic-${name}`, permissions, displayUnits: 'metric', expiresAt: new Date(Date.now() + (name === 'expired' ? -60000 : 600000)).toISOString() });
    if (name === 'revoked') processing.revokeAdminSession(session.id);
  }
  const app = express();
  app.use(express.json({ limit: '3mb', verify: (req, _res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use(createProcessingApi({ repository, processing, storage }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ code: error.type || 'fixture_error' }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, { who = 'write', key, datasetId = dataset.id } = {}) => fetch(`${base}/api/v1/datasets/${datasetId}/gcp-sets/${route}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(tokens[who] ? { authorization: `Bearer ${tokens[who]}` } : {}), ...(key ? { 'idempotency-key': key } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  const preview = (body = { fileId: 'source', declarations: { linearUnit: 'm' } }, options) => post('import-source-preview', body, options);
  const importSource = (body, options = {}) => post('import-source', body, { key: crypto.randomUUID(), ...options });
  const counts = () => Object.fromEntries(['gcp_sets', 'gcp_points', 'gcp_import_provenance', 'audit_events', 'admin_idempotency'].map((table) => [table, database.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n]));
  return { root, database, processing, repository, dataset, project, storage, addDataset, base, tokens, post, preview, importSource, counts };
}

for (const unit of ['m', 'ftUS']) for (const selfDescribing of [true, false]) for (const first of ['manual', 'stored']) {
  test(`legacy Emlid ${unit} ${selfDescribing ? 'self-described' : 'declared'} ${first}-first reuse retains edited set and exact provenance`, async (t) => {
    const content = csv(selfDescribing ? `Grid (${unit}) height (${unit})` : 'Local grid');
    const c = await fixture(t, [['source', 'points.csv', content]]);
    const declarations = selfDescribing ? undefined : { linearUnit: unit };
    const parsed = parseGcpInterchange({ format: FORMAT, content, declarations });
    const manualPreview = await c.post('import-preview', { format: FORMAT, content, ...(declarations ? { declarations } : {}) });
    assert.equal(manualPreview.status, 200);
    const manual = await manualPreview.json();
    const storedPreview = await c.preview({ fileId: 'source', ...(declarations ? { declarations } : {}) });
    assert.equal(storedPreview.status, 200);
    const stored = await storedPreview.json();
    const imports = {
      manual: () => c.post('import', { displayName: 'Legacy manual', format: FORMAT, content, sourceFileId: 'source',
        fileName: 'points.csv', ...(declarations ? { declarations } : {}), confirmationToken: manual.confirmationToken }, { key: crypto.randomUUID() }),
      stored: () => c.importSource({ fileId: 'source', ...(declarations ? { declarations, confirmationToken: stored.confirmationToken } : {}) }),
    };
    const createdResponse = await imports[first](); assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    const patch = { label: 'Survey edit', elevationM: 251.25, description: 'Retain this edit', role: 'checkpoint' };
    const edit = await fetch(`${c.base}/api/v1/gcp-points/${created.points[0].id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${c.tokens.write}`, 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify(patch), signal: AbortSignal.timeout(10000),
    });
    assert.equal(edit.status, 200);
    const editedPoint = (await edit.json()).point;
    const retained = await (await fetch(`${c.base}/api/v1/gcp-sets/${created.set.id}`, { headers: { authorization: `Bearer ${c.tokens.read}` } })).json();
    const provenanceRow = c.database.prepare('SELECT * FROM gcp_import_provenance WHERE set_id=?').get(created.set.id);
    const reusedResponse = await imports[first === 'manual' ? 'stored' : 'manual']();
    const reused = await reusedResponse.json();
    assert.equal(reusedResponse.status, 200, JSON.stringify(reused));
    assert.equal(reused.set.id, created.set.id);
    assert.deepEqual(reused, retained, 'reuse must preserve the entire edited set and point identities');
    assert.deepEqual(reused.points[0], editedPoint);
    assert.deepEqual(reused.points.slice(1), created.points.slice(1), 'unedited coordinates and roles remain unchanged');
    assert.deepEqual(reused.set.provenance, parsed.provenance);
    assert.deepEqual(stored.provenance, parsed.provenance, 'retain legacy metadata, not a datum certification');
    assert.deepEqual(c.database.prepare('SELECT * FROM gcp_import_provenance WHERE set_id=?').get(created.set.id), provenanceRow);
    assert.equal(c.counts().gcp_sets, 1); assert.equal(c.counts().gcp_points, 7); assert.equal(c.counts().gcp_import_provenance, 1);
    assert.equal(c.database.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='gcp.set_imported'").get().n, 1);
  });
}

for (const mismatch of ['linearUnit', 'verticalDatum']) {
  test(`legacy Emlid contradictory ${mismatch} still conflicts without changing the original set`, async (t) => {
    const content = csv(), c = await fixture(t, [['source', 'points.csv', content]]);
    const declarations = { linearUnit: mismatch === 'linearUnit' ? 'ftUS' : 'm',
      ...(mismatch === 'verticalDatum' ? { verticalDatum: 'Legacy explicit metadata' } : {}) };
    const previewResponse = await c.post('import-preview', { format: FORMAT, content, declarations });
    assert.equal(previewResponse.status, 200);
    const manual = await previewResponse.json();
    const createdResponse = await c.post('import', { displayName: 'Legacy conflicting metadata', format: FORMAT, content,
      sourceFileId: 'source', fileName: 'points.csv', declarations, confirmationToken: manual.confirmationToken }, { key: crypto.randomUUID() });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json();
    const storedResponse = await c.preview(); assert.equal(storedResponse.status, 200);
    const stored = await storedResponse.json();
    const before = c.database.prepare('SELECT * FROM gcp_import_provenance WHERE set_id=?').get(created.set.id);
    const conflict = await c.importSource({ fileId: 'source', declarations: { linearUnit: 'm' }, confirmationToken: stored.confirmationToken });
    assert.equal(conflict.status, 409); assert.equal((await conflict.json()).code, 'gcp_source_conflict');
    const retained = await (await fetch(`${c.base}/api/v1/gcp-sets/${created.set.id}`, { headers: { authorization: `Bearer ${c.tokens.read}` } })).json();
    assert.deepEqual(retained, created);
    assert.deepEqual(c.database.prepare('SELECT * FROM gcp_import_provenance WHERE set_id=?').get(created.set.id), before);
    assert.equal(c.counts().gcp_sets, 1); assert.equal(c.counts().gcp_points, 7); assert.equal(c.counts().gcp_import_provenance, 1);
    assert.equal(c.database.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='gcp.set_imported'").get().n, 1);
  });
}

test('stored preview requires real write authorization, but no receipt, and returns bounded canonical points without writes', async (t) => {
  const c = await fixture(t), before = c.counts();
  for (const [who, status] of [['none', 401], ['read', 403], ['expired', 401], ['revoked', 401]])
    assert.equal((await c.preview(undefined, { who })).status, status, who);
  const response = await c.preview();
  assert.equal(response.status, 200);
  const p = await response.json();
  assert.deepEqual(Object.keys(p).sort(), ['fileId', 'name', 'format', 'sourceSha256', 'pointCount', 'controlCount', 'checkpointCount', 'provenance', 'sample', 'confirmationToken'].sort());
  assert.equal(p.fileId, 'source'); assert.equal(p.name, 'survey/points.csv'); assert.equal(p.format, FORMAT);
  assert.equal(p.sourceSha256, sha(csv())); assert.equal(p.pointCount, 7); assert.equal(p.controlCount, 4); assert.equal(p.checkpointCount, 3);
  assert.equal(p.sample.length, 5); assert.deepEqual(p.sample.map((p) => p.role), ['control', 'checkpoint', 'control', 'checkpoint', 'control']);
  assert.equal(p.provenance.linearUnit, 'm'); assert.equal(p.provenance.verticalDatum, 'Local grid');
  assert.equal(p.sample[0].elevationM, 820);
  assert.match(p.confirmationToken, /^[a-f0-9]{64}$/);
  assert.deepEqual(await (await c.preview()).json(), p, 'preview is deterministic');
  assert.deepEqual(c.counts(), before);
});

test('only missing Emlid units are typed, preserving diagnostics and refusing guessing in discovery and import', async (t) => {
  const c = await fixture(t, [['source', 'points.csv', csv()], ['one', 'one.csv', csv('Grid (m)')],
    ['mixed', 'mixed.csv', csv('Grid (m) height (ftUS)')], ['cs', 'cs.csv', csv().replace('Local grid', 'Other grid')],
    ['bad', 'bad.csv', csv('Grid (m) height (m)').replace('1000,2000', 'bad,2000')]]);
  assert.throws(() => parseGcpInterchange({ format: FORMAT, content: csv() }),
    (e) => e.code === 'gcp_units_required' && e.message === 'Emlid units are not explicit; preview and confirm linearUnit');
  const sources = await (await fetch(`${c.base}/api/v1/datasets/${c.dataset.id}/gcp-sources`, { headers: { authorization: `Bearer ${c.tokens.read}` } })).json();
  for (const s of sources.sources) {
    assert.equal(s.importable, false);
    assert.equal(s.errorCode, ['source', 'one'].includes(s.fileId) ? 'gcp_units_required' : 'invalid_gcp_input');
    assert.match(s.error, /units|coordinates/i); assert.doesNotMatch(s.error, /\/home|private/);
    const response = await c.importSource({ fileId: s.fileId });
    assert.equal(response.status, 400); assert.equal((await response.json()).code, s.errorCode);
  }
});

test('stored declaration imports require matching confirmation and preserve real middleware receipts and reuse', async (t) => {
  const c = await fixture(t), declarations = { linearUnit: 'ftUS' };
  const p = await (await c.preview({ fileId: 'source', declarations })).json();
  for (const confirmationToken of [undefined, 'x', null, [], 42]) {
    const response = await c.importSource({ fileId: 'source', declarations, ...(confirmationToken === undefined ? {} : { confirmationToken }) });
    assert.equal(response.status, 409); assert.equal((await response.json()).code, 'gcp_preview_confirmation_required');
    assert.equal(c.counts().gcp_sets, 0);
  }
  const body = { fileId: 'source', declarations, confirmationToken: p.confirmationToken }, key = 'stored-original-receipt';
  for (const [who, status] of [['none', 401], ['read', 403], ['expired', 401], ['revoked', 401]])
    assert.equal((await c.importSource(body, { who })).status, status);
  assert.equal((await c.post('import-source', body)).status, 428);
  const createdResponse = await c.importSource(body, { key }); assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  assert.equal(created.set.sourceFileId, 'source'); assert.equal(created.points.length, 7);
  assert.equal(created.points.filter((p) => p.role === 'checkpoint').length, 3);
  assert.ok(Math.abs(created.points[0].elevationM - 820 * 1200 / 3937) < 1e-9);
  const replay = await c.importSource(body, { key }); assert.equal(replay.status, 201);
  assert.equal(replay.headers.get('idempotency-replayed'), 'true'); assert.deepEqual(await replay.json(), created);
  const reused = await c.importSource(body); assert.equal(reused.status, 200); assert.equal((await reused.json()).set.id, created.set.id);
  assert.equal((await c.importSource({ ...body, displayName: 'different' }, { key })).status, 409, 'raw request bodies are fingerprinted');
  assert.equal(c.counts().gcp_sets, 1); assert.equal(c.counts().gcp_import_provenance, 1); assert.equal(c.counts().gcp_points, 7);
  assert.equal(c.database.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='gcp.set_imported'").get().n, 1);
  fs.writeFileSync(path.join(c.storage.roots.datasets, c.dataset.relativePath, 'survey/points.csv'), 'changed');
  const original = await c.importSource(body, { key }); assert.equal(original.status, 201); assert.deepEqual(await original.json(), created);
});

test('stored bodies reject nonprimitive declarations, overrides, caller bytes and paths with closed keys', async (t) => {
  const c = await fixture(t), before = c.counts();
  const declarations = [null, [], 'm', 1, true, {}, { linearUnit: null }, { linearUnit: ['m'] }, { linearUnit: { toString: 'm' } },
    { linearUnit: 1 }, { linearUnit: true }, { linearUnit: 'M' }, { linearUnit: ' m' }, { linearUnit: 'ft' },
    { linearUnit: 'm', coordinateSystem: 'Local grid' }, { linearUnit: 'm', verticalDatum: 'NAVD88' }, { linearUnit: 'm', extra: 1 }];
  const bodies = [null, [], {}, { fileId: null }, { fileId: [] }, { fileId: '' }, { fileId: 'x'.repeat(129) },
    ...declarations.map((declarations) => ({ fileId: 'source', declarations })),
    ...['content', 'path', 'relativePath', 'rootKey', 'coordinateSystem', 'verticalDatum'].map((key) => ({ fileId: 'source', [key]: 'caller input' }))];
  for (const body of bodies) {
    assert.equal((await c.preview(body)).status, 400, JSON.stringify(body));
    assert.equal((await c.importSource(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await c.preview({ fileId: 'source', confirmationToken: 'x' })).status, 400);
  const after = c.counts(); delete before.admin_idempotency; delete after.admin_idempotency;
  assert.deepEqual(after, before);
});

test('zero, one and two consistent unit markers accept only explicit or self-described units, retaining conversions and roles', async (t) => {
  const entries = [];
  for (const unit of ['m', 'ftUS']) for (const n of [0, 1, 2]) entries.push([`${unit}-${n}`, `${unit}-${n}.csv`, csv(`NAVD88 label${` (${unit})`.repeat(n)}`)]);
  const c = await fixture(t, entries);
  for (const unit of ['m', 'ftUS']) for (const n of [0, 1, 2]) {
    const fileId = `${unit}-${n}`, declarations = { linearUnit: unit };
    const bare = await c.preview({ fileId }); assert.equal(bare.status, n < 2 ? 400 : 200);
    if (n < 2) assert.equal((await bare.json()).code, 'gcp_units_required');
    const response = await c.preview({ fileId, declarations }); assert.equal(response.status, 200);
    const p = await response.json();
    assert.equal(p.provenance.verticalDatum, `NAVD88 label${` (${unit})`.repeat(n)}`, 'preserve legacy source text, not a datum certification');
    assert.equal(p.provenance.linearUnit, unit);
    assert.ok(Math.abs(p.sample[0].elevationM - 820 * (unit === 'm' ? 1 : 1200 / 3937)) < 1e-9);
    if (n) {
      const opposite = await c.preview({ fileId, declarations: { linearUnit: unit === 'm' ? 'ftUS' : 'm' } });
      assert.equal(opposite.status, 400); assert.equal((await opposite.json()).code, 'invalid_gcp_input');
    }
    const imported = await c.importSource({ fileId, ...(n < 2 ? { declarations, confirmationToken: p.confirmationToken } : {}) });
    assert.equal(imported.status, 201);
    assert.equal((await imported.json()).points.filter((p) => p.role === 'checkpoint').length, 3);
  }
});

test('non-Emlid declarations and mixed units, inconsistent CS and invalid coordinates remain hard failures', async (t) => {
  const c = await fixture(t, [['generic', 'generic.csv', GENERIC], ['unsupported', 'other.csv', 'flight,battery\n1,99\n'],
    ['mixed', 'mixed.csv', csv('Grid (m) height (ftUS)')], ['cs', 'cs.csv', csv().replace('Local grid', 'Other grid')],
    ['bad', 'bad.csv', csv().replace('1000,2000', '/private/source,2000')]]);
  for (const fileId of ['generic', 'unsupported', 'mixed', 'cs', 'bad']) for (const linearUnit of ['m', 'ftUS']) {
    const body = { fileId, declarations: { linearUnit } };
    for (const response of [await c.preview(body), await c.importSource(body)]) {
      assert.equal(response.status, 400);
      const e = await response.json(); assert.equal(e.code, fileId === 'unsupported' ? 'unsupported_gcp_format' : 'invalid_gcp_input');
      assert.doesNotMatch(e.error, /private|\/home|source,/);
    }
  }
  const p = await (await c.preview({ fileId: 'generic' })).json();
  assert.equal(p.pointCount, 1); assert.equal(p.controlCount, 0); assert.equal(p.checkpointCount, 1);
  assert.equal((await c.importSource({ fileId: 'generic', confirmationToken: 'wrong' })).status, 409);
  assert.equal((await c.importSource({ fileId: 'generic', confirmationToken: p.confirmationToken })).status, 201);
  assert.equal((await c.importSource({ fileId: 'generic' })).status, 200);
});

test('tokens bind exact dataset, file, normalized declaration and stored protocol, not the manual token', async (t) => {
  const content = csv('Grid (m) height (m)'), c = await fixture(t, [['source', 'points.csv', content], ['copy', 'copy.csv', content]]);
  const other = c.addDataset([['foreign', 'points.csv', content]]), declarations = { linearUnit: 'm' };
  const p = await (await c.preview({ fileId: 'source', declarations })).json();
  const parsed = parseGcpInterchange({ format: FORMAT, content, declarations });
  const expected = sha(JSON.stringify({ domain: 'gcp-stored-source-preview', version: 1, datasetId: c.dataset.id, fileId: 'source',
    sourceSha256: sha(content), format: FORMAT, declarations, provenance: parsed.provenance, pointCount: 7,
    rootKey: 'datasets', datasetRelativePath: c.dataset.relativePath, fileRelativePath: 'points.csv' }));
  assert.equal(p.confirmationToken, expected);
  const manual = await (await c.post('import-preview', { format: FORMAT, content, declarations })).json();
  assert.equal(manual.confirmationToken, confirmationToken(parsed), 'old manual encoder is unchanged');
  assert.notEqual(manual.confirmationToken, p.confirmationToken);
  const bare = await (await c.preview({ fileId: 'source' })).json(); assert.notEqual(bare.confirmationToken, p.confirmationToken);
  for (const [fileId, datasetId, token, decl] of [
    ['copy', c.dataset.id, p.confirmationToken, declarations], ['foreign', other.id, p.confirmationToken, declarations],
    ['source', c.dataset.id, manual.confirmationToken, declarations], ['source', c.dataset.id, bare.confirmationToken, declarations],
    ['source', c.dataset.id, p.confirmationToken, undefined], ['source', c.dataset.id, p.confirmationToken.toUpperCase(), declarations],
  ]) {
    const response = await c.importSource({ fileId, ...(decl ? { declarations: decl } : {}), confirmationToken: token }, { datasetId });
    assert.equal(response.status, 409); assert.equal((await response.json()).code, 'gcp_preview_confirmation_required');
  }
  assert.equal(c.counts().gcp_sets, 0);
  assert.equal((await c.importSource({ fileId: 'source', confirmationToken: bare.confirmationToken })).status, 201);
});

test('preview and import use exact lookup beyond fifty and refuse foreign or non-CSV file identities', async (t) => {
  const c = await fixture(t, [...Array.from({ length: 51 }, (_, i) => [`f${i}`, `${String(i).padStart(3, '0')}.csv`, 'other\n']),
    ['source', 'z/points.CsV', csv()], ['photo', 'points.jpg', csv()]]);
  const other = c.addDataset([['foreign', 'foreign.csv', csv()]]);
  for (const fileId of ['foreign', 'photo', 'missing']) assert.equal((await c.preview({ fileId })).status, 404);
  assert.equal((await c.preview({ fileId: 'source' }, { datasetId: other.id })).status, 404);
  const response = await c.preview(); assert.equal(response.status, 200);
  const p = await response.json(); assert.equal(p.name, 'z/points.CsV');
  assert.equal((await c.importSource({ fileId: 'source', declarations: { linearUnit: 'm' }, confirmationToken: p.confirmationToken })).status, 201);
});

test('current stored bytes and every observed location field invalidate old confirmation', async (t) => {
  for (const drift of ['bytes', 'root', 'dataset', 'file']) {
    const c = await fixture(t), declarations = { linearUnit: 'm' };
    const p = await (await c.preview()).json();
    const old = path.join(c.storage.roots.datasets, c.dataset.relativePath, 'survey/points.csv');
    if (drift === 'bytes') {
      const content = csv().replace('820', '821'); fs.writeFileSync(old, content);
      const changed = await c.preview(); assert.equal(changed.status, 409); assert.equal((await changed.json()).code, 'gcp_source_changed');
      c.database.prepare('UPDATE dataset_files SET sha256=?,byte_size=? WHERE id=?').run(sha(content), Buffer.byteLength(content), 'source');
    } else if (drift === 'root') c.database.prepare('UPDATE datasets SET root_key=? WHERE id=?').run('alternate', c.dataset.id);
    else if (drift === 'dataset') {
      fs.renameSync(path.dirname(path.dirname(old)), path.join(c.storage.roots.datasets, 'moved'));
      c.database.prepare('UPDATE datasets SET relative_path=? WHERE id=?').run('moved', c.dataset.id);
    } else {
      fs.renameSync(old, path.join(path.dirname(old), 'renamed.csv'));
      c.database.prepare('UPDATE dataset_files SET relative_path=? WHERE id=?').run('survey/renamed.csv', 'source');
    }
    const fresh = await c.preview(); assert.equal(fresh.status, 200, drift);
    assert.notEqual((await fresh.json()).confirmationToken, p.confirmationToken, drift);
    const response = await c.importSource({ fileId: 'source', declarations, confirmationToken: p.confirmationToken });
    assert.equal(response.status, 409, drift); assert.equal((await response.json()).code, 'gcp_preview_confirmation_required');
    assert.equal(c.counts().gcp_sets, 0);
  }
});

test('preview preserves descriptor bounds and safe errors, including oversized and unavailable stored inputs', async (t) => {
  const c = await fixture(t, [['source', 'points.csv', csv()], ['large', 'large.csv', Buffer.alloc(MAX_SOURCE_BYTES + 1)], ['missing', 'missing.csv', csv()]]);
  fs.unlinkSync(path.join(c.storage.roots.datasets, c.dataset.relativePath, 'missing.csv'));
  const before = c.counts(), open = fs.promises.open.bind(fs.promises), records = [];
  t.mock.method(fs.promises, 'readFile', async () => { throw new Error('unbounded read'); });
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args), r = { bytes: 0, closed: false }; records.push(r);
    return { stat: () => handle.stat(), async read(buffer, offset, length, position) {
      assert.ok(buffer.length <= MAX_SOURCE_BYTES + 1); const result = await handle.read(buffer, offset, Math.min(length, 19), position); r.bytes += result.bytesRead; return result;
    }, async close() { await handle.close(); r.closed = true; } };
  });
  assert.equal((await c.preview()).status, 200);
  for (const [fileId, code] of [['large', 'gcp_input_too_large'], ['missing', 'gcp_source_unavailable']]) {
    const response = await c.preview({ fileId }); assert.equal(response.status, 400);
    const e = await response.json(); assert.equal(e.code, code); assert.doesNotMatch(e.error, /ENOENT|\/home|gcp-stored/);
  }
  assert.ok(records.length && records.every((r) => r.closed && r.bytes <= MAX_SOURCE_BYTES + 1));
  assert.deepEqual(c.counts(), before);
});

test('units-required is not a promise that declaration repairs coordinates, point limits or vertical cross-checks', async (t) => {
  const c = await fixture(t, [['bad', 'bad.csv', csv().replace('1000,2000', 'bad,2000')],
    ['many', 'many.csv', csv('Grid (m) height (m)', 5001)], ['vertical', 'vertical.csv', csv().replace('706.6', '2000')]]);
  assert.equal((await (await c.preview({ fileId: 'bad' })).json()).code, 'gcp_units_required');
  for (const [fileId, code] of [['bad', 'invalid_gcp_input'], ['many', 'gcp_input_too_large'], ['vertical', 'invalid_gcp_input']]) {
    const response = await c.preview({ fileId, declarations: { linearUnit: 'm' } });
    assert.equal(response.status, 400); assert.equal((await response.json()).code, code);
  }
  assert.equal(c.counts().gcp_sets, 0);
});

test('confirmed import revalidates locations after reading and keeps archived reuse policy', async (t) => {
  for (const drift of ['root', 'dataset', 'file']) {
    const c = await fixture(t), p = await (await c.preview()).json(), open = fs.promises.open.bind(fs.promises);
    let changed = false;
    const mock = t.mock.method(fs.promises, 'open', async (...args) => {
      const handle = await open(...args);
      return { stat: () => handle.stat(), read: (...values) => handle.read(...values), async close() {
        await handle.close();
        if (!changed) {
          changed = true;
          if (drift === 'root') c.database.prepare('UPDATE datasets SET root_key=? WHERE id=?').run('alternate', c.dataset.id);
          if (drift === 'dataset') c.database.prepare('UPDATE datasets SET relative_path=? WHERE id=?').run('other', c.dataset.id);
          if (drift === 'file') c.database.prepare('UPDATE dataset_files SET relative_path=? WHERE id=?').run('other/points.csv', 'source');
        }
      } };
    });
    try {
      const response = await c.importSource({ fileId: 'source', declarations: { linearUnit: 'm' }, confirmationToken: p.confirmationToken });
      assert.equal(response.status, 400, drift); assert.equal((await response.json()).code, 'invalid_source_file');
      assert.equal(c.counts().gcp_sets, 0);
      assert.equal(c.database.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='gcp.set_imported'").get().n, 0);
    } finally { mock.mock.restore(); }
  }
  const c = await fixture(t, [['source', 'points.csv', csv()], ['fresh', 'fresh.csv', csv()]]);
  const p = await (await c.preview()).json(), body = { fileId: 'source', declarations: { linearUnit: 'm' }, confirmationToken: p.confirmationToken };
  assert.equal((await c.importSource(body)).status, 201);
  c.database.prepare("UPDATE datasets SET status='archived' WHERE id=?").run(c.dataset.id);
  assert.equal((await c.importSource(body)).status, 200);
  const fresh = await (await c.preview({ fileId: 'fresh', declarations: { linearUnit: 'm' } })).json();
  assert.equal((await c.importSource({ ...body, fileId: 'fresh', confirmationToken: fresh.confirmationToken })).status, 409);
});
