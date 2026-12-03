'use strict';

// Finding the Emlid file among a dataset's uploaded files and importing it without a re-upload.
// Synthetic files only.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { mountGcpRoutes } = require('../server/gcpApi');
const { StorageManager } = require('../server/storageManager');
const { MAX_SOURCE_BYTES } = require('../server/gcpImport');

const CS = 'NAD83(2011) / Synthetic Zone (ftUS) + NAVD88 height (ftUS)';
const EMLID = [
  'Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,CS name',
  `GCP1,GCP,1000,2000,820,nail,-89.5,44.5,706.6,${CS}`,
  `GCP2,,1100,2000,821,nail,-89.4996,44.5,707.6,${CS}`,
  `CHK1,CP,1050,2050,822.5,nail,-89.4998,44.50015,709.1,${CS}`,
].join('\r\n') + '\r\n';
const NO_UNITS = EMLID.split(CS).join('Local grid');
const NOT_GCP = 'flight,battery\n1,98\n';

async function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ltds-gcp-auto-')), database = openDatabase(path.join(root, 'viewer.sqlite'));
  const processing = new ProcessingRepository(database), project = processing.createProject({ displayName: 'Survey' }), relativePath = crypto.randomUUID();
  const dataset = processing.createDataset({ projectId: project.id, displayName: 'Flight', storageMode: 'managed', rootKey: 'datasets', relativePath });
  const manifest = [];
  for (const [id, name, content, contentType] of files) {
    const bytes = Buffer.from(content), file = path.join(root, 'datasets', relativePath, name);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
    manifest.push({ id, relativePath: name, byteSize: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), contentType });
  }
  processing.finalizeDataset(dataset.id, manifest, 'a'.repeat(64));
  const app = express(); app.set('query parser', 'extended'); app.use(express.json({ limit: '3mb' })); const router = express.Router();
  const respond = (res, status, code, message = code) => res.status(status).json({ code, error: message });
  const authorize = () => (req, res, next) => { if (req.get('authorization') !== 'Bearer admin') return respond(res, 401, 'unauthorized'); req.actorId = 'ops:1'; next(); };
  const mutate = (req, res, next) => req.get('idempotency-key') ? next() : respond(res, 400, 'idempotency_key_required');
  mountGcpRoutes(router, { repository: { audit() {} }, processing,
    storage: { resolve: StorageManager.prototype.resolve, roots: { datasets: path.join(root, 'datasets') } }, authorize, mutate, error: respond });
  app.use(router);
  const server = await new Promise((resolve) => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`, auth = { authorization: 'Bearer admin' };
  const post = (fileId, key = crypto.randomUUID()) => fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sets/import-source`,
    { method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': key }, body: JSON.stringify({ fileId }) });
  const sources = async () => (await (await fetch(`${base}/api/v1/datasets/${dataset.id}/gcp-sources`, { headers: auth })).json()).sources;
  const page = (query = '', datasetId = dataset.id) => fetch(`${base}/api/v1/datasets/${datasetId}/gcp-sources${query}`, { headers: auth });
  return { base, dataset, root, relativePath, auth, post, sources, page, database, processing, project };
}

test('the Emlid file uploaded with the photos is found, described and ready to import', async (t) => {
  const c = await fixture(t, [['photo', 'DJI_0001.JPG', 'jpeg', 'image/jpeg'], ['emlid', 'survey/points.csv', EMLID, 'text/csv'], ['other', 'flight.csv', NOT_GCP, 'text/csv']]);
  assert.equal((await fetch(`${c.base}/api/v1/datasets/${c.dataset.id}/gcp-sources`)).status, 401);
  const sources = await c.sources();
  assert.deepEqual(sources.map((source) => source.fileId).sort(), ['emlid', 'other']);
  const emlid = sources.find((source) => source.fileId === 'emlid'), other = sources.find((source) => source.fileId === 'other');
  assert.equal(emlid.name, 'survey/points.csv');
  assert.equal(emlid.format, 'emlid-all-columns-v1');
  assert.equal(emlid.pointCount, 3);
  assert.equal(emlid.checkpointCount, 1);
  assert.equal(emlid.linearUnit, 'ftUS');
  assert.equal(emlid.importable, true);
  assert.equal(emlid.importedSetId, null);
  assert.equal(other.format, null);
  assert.equal(other.importable, false);
});

test('importing the found file creates one set from the stored bytes, once', async (t) => {
  const c = await fixture(t, [['emlid', 'points.csv', EMLID, 'text/csv']]);
  const first = await c.post('emlid');
  assert.equal(first.status, 201);
  const created = await first.json();
  assert.equal(created.set.sourceFileId, 'emlid');
  assert.equal(created.set.displayName, 'points.csv');
  assert.deepEqual(created.points.map((point) => [point.externalId, point.role]).sort(), [['CHK1', 'checkpoint'], ['GCP1', 'control'], ['GCP2', 'control']]);
  assert.ok(Math.abs(created.points.find((point) => point.externalId === 'GCP1').elevationM - 820 * 1200 / 3937) < 1e-9);
  const again = await c.post('emlid');
  assert.equal(again.status, 200);
  assert.equal((await again.json()).set.id, created.set.id);
  assert.equal((await c.sources())[0].importedSetId, created.set.id);
});

test('a file changed after upload, one without units, or an unknown file is refused', async (t) => {
  const c = await fixture(t, [['emlid', 'points.csv', EMLID, 'text/csv'], ['local', 'local.csv', NO_UNITS, 'text/csv']]);
  const local = (await c.sources()).find((source) => source.fileId === 'local');
  assert.equal(local.format, 'emlid-all-columns-v1');
  assert.equal(local.importable, false);
  assert.match(local.error, /units/i);
  assert.equal((await c.post('local')).status, 400);
  fs.writeFileSync(path.join(c.root, 'datasets', c.relativePath, 'points.csv'), EMLID.replace('820', '830'));
  const changed = await c.post('emlid');
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).code, 'gcp_source_changed');
  assert.equal((await c.post('missing')).status, 404);
});

test('source pages traverse 49, 50, 51 and 103 CSV rows, including unsupported rows', async (t) => {
  for (const count of [49, 50, 51, 103]) {
    const files = Array.from({ length: count }, (_, i) => [`id-${i}`, `${String(i).padStart(3, '0')}.csv`, i === count - 1 ? EMLID : NOT_GCP, 'text/csv']);
    const c = await fixture(t, files), seen = [];
    let cursor = null, pages = 0;
    do {
      const response = await c.page(cursor ? `?cursor=${cursor}` : '');
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.ok(Object.hasOwn(page, 'nextCursor'), 'exhaustion must be explicit');
      assert.equal(page.sources.length, Math.min(50, count - seen.length));
      seen.push(...page.sources.map((source) => source.fileId));
      for (const source of page.sources.slice(0, -1)) assert.equal(source.error, null);
      cursor = page.nextCursor;
      if (!cursor) {
        assert.equal(cursor, null);
        assert.equal(page.sources.at(-1).importable, true);
      }
      assert.ok(++pages < 5);
    } while (cursor);
    assert.deepEqual(seen, files.map(([id]) => id));
    const short = await (await c.page('?limit=1')).json();
    assert.equal(short.sources.length, 1);
    assert.equal(typeof short.nextCursor, 'string');
  }
});

test('long quoted and Unicode paths traverse with path-independent bounded cursors', async (t) => {
  const longPath = ('a' + '"'.repeat(180) + '/').repeat(19) + '測量-é.csv';
  assert.ok(longPath.split('/').every((part) => Buffer.byteLength(part) < 255));
  const c = await fixture(t, [['long', longPath, EMLID, 'text/csv'], ['last', 'z-last.csv', EMLID, 'text/csv']]);
  assert.ok(Buffer.byteLength(path.join(c.root, 'datasets', c.relativePath, longPath)) < 4096);
  const firstResponse = await c.page('?limit=1');
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.deepEqual(first.sources.map((s) => [s.fileId, s.name, s.importable, s.error]), [['long', longPath, true, null]]);
  const nextResponse = await c.page(`?limit=1&cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.equal(nextResponse.status, 200, 'a server-emitted cursor must traverse the next manifest row');
  const next = await nextResponse.json();
  assert.deepEqual(next.sources.map((s) => [s.fileId, s.name, s.importable]), [['last', 'z-last.csv', true]]);
  assert.equal(next.nextCursor, null);
  const expected = { v: 2, datasetId: c.dataset.id, manifestSha256: 'a'.repeat(64), afterId: 'long' };
  assert.equal(first.nextCursor, Buffer.from(JSON.stringify(expected)).toString('base64url'));
  assert.ok(Buffer.byteLength(first.nextCursor) <= 8192);
  fs.renameSync(path.join(c.root, 'datasets', c.relativePath, longPath), path.join(c.root, 'datasets', c.relativePath, 'a.csv'));
  c.database.prepare('UPDATE dataset_files SET relative_path=? WHERE id=?').run('a.csv', 'long');
  const short = await (await c.page('?limit=1')).json();
  assert.deepEqual(short.sources.map((s) => [s.fileId, s.importable, s.error]), [['long', true, null]]);
  assert.equal(short.nextCursor, first.nextCursor, 'token bytes must be independent of anchor path length');
});

test('source pagination rejects non-single or invalid decimal limits', async (t) => {
  const c = await fixture(t, [['id', 'a.csv', NOT_GCP, 'text/csv']]);
  for (const query of ['limit=0', 'limit=51', 'limit=-1', 'limit=1.5', 'limit=1e1', 'limit=', 'limit=abc', 'limit=1&limit=2', 'limit[]=1', 'limit[x]=1', 'limit=%201', 'limit=999999999999999999']) {
    const response = await c.page(`?${query}`);
    assert.equal(response.status, 400, query);
    assert.equal((await response.json()).code, 'invalid_limit');
  }
  for (const limit of ['1', '49', '50']) assert.equal((await c.page(`?limit=${limit}`)).status, 200);
});

test('source cursors are canonical, bounded and bound to the dataset manifest', async (t) => {
  const c = await fixture(t, [['first', 'A/é.csv', NOT_GCP, 'text/csv'], ['last', 'z.csv', EMLID, 'text/csv']]);
  const { nextCursor } = await (await c.page('?limit=1')).json();
  const value = { v: 2, datasetId: c.dataset.id, manifestSha256: 'a'.repeat(64), afterId: 'first' };
  const encode = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
  assert.equal(nextCursor, encode(value));
  const other = c.processing.createDataset({ projectId: c.project.id, displayName: 'Other', storageMode: 'managed', rootKey: 'datasets', relativePath: crypto.randomUUID() });
  assert.equal((await c.page(`?cursor=${nextCursor}`, other.id)).status, 400);
  const invalid = ['', '!', 'a', 'a'.repeat(8193), `${nextCursor}=`, encode('not JSON'), encode('null'), encode('[]'), encode({ ...value, v: 1 }),
    encode({ ...value, extra: true }), encode({ ...value, datasetId: other.id }), encode({ ...value, manifestSha256: null }),
    encode({ ...value, manifestSha256: 'b'.repeat(64) }), encode({ ...value, afterId: '' }), encode({ ...value, afterId: 'x'.repeat(129) }),
    encode({ ...value, afterId: 'bad\0id' }), encode({ ...value, afterId: 1 }), encode({ ...value, afterPath: 'x'.repeat(4097) }),
    encode({ ...value, afterPath: '/a.csv' }), encode({ ...value, afterPath: '../a.csv' }), encode({ ...value, afterPath: 'a/../b.csv' }),
    encode({ ...value, afterPath: 'a//b.csv' }), encode({ ...value, afterPath: 'a\\b.csv' }), encode({ ...value, afterPath: 'a\0.csv' }),
    encode({ ...value, afterPath: '' }), encode({ ...value, afterPath: 1 }), encode({ ...value, afterPath: 'C:/a.csv' }),
    encode(JSON.stringify(value).replace('"v":2', '"v":2,"v":2')), encode(` ${JSON.stringify(value)}`),
    encode(JSON.stringify(value).replace('first', '\\u0066irst')), encode({ afterId: value.afterId, ...value }),
    encode({ ...value, v: '2' }), encode({ ...value, afterId: null }), encode({ ...value, afterId: [] }),
    encode({ ...value, datasetId: '' }), encode({ ...value, datasetId: 'x'.repeat(129) }), encode({ ...value, datasetId: 'bad\0id' }),
    encode({ ...value, datasetId: 1 }), encode({ ...value, manifestSha256: 'A'.repeat(64) }),
    encode({ ...value, manifestSha256: 'a'.repeat(63) }), encode({ ...value, manifestSha256: 1 }),
    encode(JSON.stringify(value).replace('"v":2', '"v":2.0')), encode(JSON.stringify(value, null, 2))];
  // A nonzero unused base64 pad bit decodes to the same bytes, but is not canonical.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  assert.notEqual(nextCursor.length % 4, 0);
  const padBits = nextCursor.slice(0, -1) + alphabet[alphabet.indexOf(nextCursor.at(-1)) + 1];
  assert.deepEqual(Buffer.from(padBits, 'base64url'), Buffer.from(nextCursor, 'base64url'));
  invalid.push(padBits);
  for (const key of Object.keys(value)) { const missing = { ...value }; delete missing[key]; invalid.push(encode(missing)); }
  for (const cursor of invalid) {
    const response = await c.page(`?cursor=${encodeURIComponent(cursor)}`);
    assert.equal(response.status, 400, `invalid cursor ${cursor.slice(0, 50)}`);
    assert.equal((await response.json()).code, 'invalid_cursor');
  }
  assert.equal((await c.page(`?cursor=${nextCursor}&cursor=${nextCursor}`)).status, 400);
  assert.equal((await c.page(`?cursor[]=${nextCursor}`)).status, 400);
  assert.deepEqual((await (await c.page(`?cursor=${nextCursor}`)).json()).sources.map((s) => s.fileId), ['last']);
  c.database.prepare('UPDATE datasets SET manifest_sha256=? WHERE id=?').run('b'.repeat(64), c.dataset.id);
  assert.equal((await c.page(`?cursor=${nextCursor}`)).status, 400);
  c.database.prepare('UPDATE datasets SET manifest_sha256=NULL WHERE id=?').run(c.dataset.id);
  const nullable = await (await c.page('?limit=1')).json();
  assert.equal(JSON.parse(Buffer.from(nullable.nextCursor, 'base64url')).manifestSha256, null);
  assert.equal((await c.page(`?cursor=${nullable.nextCursor}`)).status, 200);
});

test('continuations require an existing CSV anchor in the original dataset', async (t) => {
  const c = await fixture(t, [['first', 'A/測量.CsV', NOT_GCP, 'text/csv'], ['last', 'z.csv', EMLID, 'text/csv'],
    ['photo', 'photo.jpg', EMLID, 'image/jpeg']]);
  const other = c.processing.createDataset({ projectId: c.project.id, displayName: 'Foreign', storageMode: 'managed', rootKey: 'datasets', relativePath: crypto.randomUUID() });
  c.processing.finalizeDataset(other.id, [{ id: 'foreign', relativePath: 'points.csv', byteSize: Buffer.byteLength(EMLID), sha256: crypto.createHash('sha256').update(EMLID).digest('hex') }], 'a'.repeat(64));
  const firstResponse = await c.page('?limit=1');
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.deepEqual(first.sources.map((s) => s.fileId), ['first']);
  const value = JSON.parse(Buffer.from(first.nextCursor, 'base64url'));
  const prepare = c.database.prepare.bind(c.database), queries = [];
  t.mock.method(c.database, 'prepare', (sql) => {
    const statement = prepare(sql);
    if (!sql.includes('FROM dataset_files')) return statement;
    return {
      get(...args) { const row = statement.get(...args); queries.push({ sql, method: 'get', args, count: row ? 1 : 0 }); return row; },
      all(...args) { const rows = statement.all(...args); queries.push({ sql, method: 'all', args, count: rows.length }); return rows; },
    };
  });
  const open = fs.promises.open.bind(fs.promises), paths = [];
  t.mock.method(fs.promises, 'open', async (filename, ...args) => { paths.push(filename); return open(filename, ...args); });
  for (const afterId of ['missing', 'foreign', 'photo']) {
    queries.length = 0;
    const cursor = Buffer.from(JSON.stringify({ ...value, afterId })).toString('base64url');
    const response = await c.page(`?cursor=${cursor}`);
    assert.equal(response.status, 400, afterId);
    assert.equal((await response.json()).code, 'invalid_cursor');
    assert.equal(queries.length, 1);
    assert.equal(queries[0].method, 'get');
    assert.equal(queries[0].count, 0);
    assert.match(queries[0].sql, /files\.dataset_id=\? AND files\.id=\? AND lower\(files\.relative_path\) LIKE '%\.csv'/);
    assert.deepEqual(queries[0].args, [c.dataset.id, afterId]);
  }
  assert.deepEqual(paths, [], 'invalid anchors must not read files');
  queries.length = 0;
  const nextResponse = await c.page(`?limit=1&cursor=${first.nextCursor}`);
  assert.equal(nextResponse.status, 200);
  assert.deepEqual((await nextResponse.json()).sources.map((s) => s.fileId), ['last']);
  assert.deepEqual(queries.map((q) => [q.method, q.count]), [['get', 1], ['all', 1]]);
  assert.deepEqual(queries[1].args, [c.dataset.id, 'A/測量.CsV', 'A/測量.CsV', 'first', 2]);
  assert.deepEqual(paths.map((p) => path.basename(p)), ['z.csv']);
  prepare('DELETE FROM dataset_files WHERE id=?').run('first');
  const removed = await c.page(`?cursor=${first.nextCursor}`);
  assert.equal(removed.status, 400);
  assert.equal((await removed.json()).code, 'invalid_cursor');
});

test('direct source import finds an uppercase CSV past page one without listing', async (t) => {
  const c = await fixture(t, [...Array.from({ length: 101 }, (_, i) => [`id-${i}`, `${String(i).padStart(3, '0')}.csv`, NOT_GCP, 'text/csv']),
    ['target', 'z/Survey.CsV', EMLID, 'text/csv'], ['fresh', 'z/fresh.csv', EMLID, 'text/csv'], ['photo', 'z/points.jpg', EMLID, 'image/jpeg']]);
  const other = c.processing.createDataset({ projectId: c.project.id, displayName: 'Foreign', storageMode: 'managed', rootKey: 'datasets', relativePath: crypto.randomUUID() });
  c.processing.finalizeDataset(other.id, [{ id: 'foreign', relativePath: 'points.csv', byteSize: Buffer.byteLength(EMLID), sha256: crypto.createHash('sha256').update(EMLID).digest('hex') }], 'b'.repeat(64));
  assert.equal((await c.post('foreign')).status, 404);
  assert.equal((await c.post('photo')).status, 404);
  assert.equal((await c.post('missing')).status, 404);
  const first = await c.post('target');
  assert.equal(first.status, 201);
  const created = await first.json();
  assert.equal(created.set.sourceFileId, 'target');
  assert.equal((await c.post('target')).status, 200);
  c.database.prepare("UPDATE datasets SET status='archived' WHERE id=?").run(c.dataset.id);
  // Early existing-set reuse deliberately remains unchanged in this slice.
  assert.equal((await c.post('target')).status, 200);
  assert.equal((await c.post('fresh')).status, 409);
});

test('stored CSV reads are bounded descriptor reads and close on success and read errors', async (t) => {
  const c = await fixture(t, [['source', 'points.csv', EMLID, 'text/csv']]);
  const originalOpen = fs.promises.open.bind(fs.promises), opened = [], reads = [];
  let injectError = false;
  t.mock.method(fs.promises, 'readFile', async () => { throw new Error('unbounded read forbidden'); });
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await originalOpen(...args), record = { closed: false, bytes: 0 }; opened.push(record);
    return {
      stat: (...values) => handle.stat(...values),
      async read(buffer, offset, length, position) {
        reads.push({ capacity: buffer.length, length });
        if (injectError) throw new Error(`private read failure at ${c.root}`);
        const result = await handle.read(buffer, offset, Math.min(length, 17), position); record.bytes += result.bytesRead; return result;
      },
      async close() { record.closed = true; return handle.close(); },
    };
  });
  assert.equal((await c.sources())[0].importable, true);
  assert.equal((await c.post('source')).status, 201);
  assert.equal(opened.length, 2);
  assert.ok(opened.every((record) => record.closed && record.bytes <= MAX_SOURCE_BYTES + 1));
  assert.ok(reads.length > 0 && reads.every((read) => read.capacity <= MAX_SOURCE_BYTES + 1 && read.length <= MAX_SOURCE_BYTES + 1));
  injectError = true;
  const failed = (await c.sources())[0];
  assert.equal(failed.importable, false);
  assert.equal(failed.errorCode, 'gcp_source_unavailable');
  assert.doesNotMatch(failed.error, /private|\/home|ltds|read failure/);
  assert.ok(opened.every((record) => record.closed));
});

test('changed, oversized, missing, nonregular and symlink inputs fail safely', async (t) => {
  const cases = ['digest', 'truncated', 'oversized', 'declared', 'invalid-size', 'missing', 'directory', 'symlink', 'escape'];
  const c = await fixture(t, cases.map((id) => [id, `${id}.csv`, EMLID, 'text/csv']));
  const filename = (id) => path.join(c.root, 'datasets', c.relativePath, `${id}.csv`);
  fs.writeFileSync(filename('digest'), EMLID.replace('820', '830'));
  fs.writeFileSync(filename('truncated'), 'short');
  fs.writeFileSync(filename('oversized'), Buffer.alloc(MAX_SOURCE_BYTES + 1));
  c.database.prepare('UPDATE dataset_files SET byte_size=? WHERE id=?').run(MAX_SOURCE_BYTES + 1, 'declared');
  c.database.prepare('UPDATE dataset_files SET byte_size=? WHERE id=?').run(0.5, 'invalid-size');
  for (const id of ['missing', 'directory', 'symlink', 'escape']) fs.unlinkSync(filename(id));
  fs.mkdirSync(filename('directory'));
  const validTarget = path.join(c.root, 'datasets', c.relativePath, 'target.csv'); fs.writeFileSync(validTarget, EMLID);
  fs.symlinkSync(validTarget, filename('symlink'));
  const outside = path.join(c.root, 'outside.csv'); fs.writeFileSync(outside, EMLID);
  fs.symlinkSync(outside, filename('escape'));
  const sources = await c.sources();
  assert.deepEqual(sources.map((source) => source.fileId).sort(), [...cases].sort());
  for (const source of sources) {
    assert.equal(source.importable, false, source.fileId);
    assert.equal(typeof source.errorCode, 'string');
    assert.ok(source.error.length <= 200);
    assert.doesNotMatch(source.error, /ENOENT|EISDIR|ELOOP|\/home|ltds|outside\.csv|symlink escapes/);
    const response = await c.post(source.fileId);
    assert.ok([400, 409].includes(response.status), source.fileId);
    assert.doesNotMatch((await response.json()).error, /ENOENT|EISDIR|ELOOP|\/home|ltds|outside\.csv/);
  }
  assert.equal(sources.find((s) => s.fileId === 'digest').errorCode, 'gcp_source_changed');
  // A file that grew past its recorded size changed after upload; only a manifest-known oversize is "too large".
  assert.equal(sources.find((s) => s.fileId === 'oversized').errorCode, 'gcp_source_changed');
  assert.equal(sources.find((s) => s.fileId === 'declared').errorCode, 'gcp_input_too_large');
  assert.equal(sources.find((s) => s.fileId === 'symlink').errorCode, 'gcp_source_unavailable');
});

test('descriptor reads stop at the cap if a regular file grows after stat and always close', async (t) => {
  const c = await fixture(t, [['source', 'points.csv', EMLID, 'text/csv']]);
  const originalOpen = fs.promises.open.bind(fs.promises), records = [];
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await originalOpen(...args), record = { bytes: 0, closed: false }; records.push(record);
    return {
      async stat() {
        const stat = await handle.stat();
        fs.writeFileSync(args[0], Buffer.alloc(MAX_SOURCE_BYTES + 100));
        return stat;
      },
      async read(...values) { const result = await handle.read(...values); record.bytes += result.bytesRead; return result; },
      async close() { record.closed = true; return handle.close(); },
    };
  });
  const source = (await c.sources())[0];
  assert.equal(source.importable, false);
  assert.equal(source.errorCode, 'gcp_source_changed', 'a file that grew past its upload size changed; it is not a known oversize survey');
  assert.equal(records.length, 1);
  assert.ok(records.every((r) => r.closed && r.bytes <= MAX_SOURCE_BYTES + 1));
  assert.equal(records[0].bytes, MAX_SOURCE_BYTES + 1);
});

test('invalid parser input stays unimportable with safe coordinates or units text', async (t) => {
  const invalid = EMLID.replace('1000,2000', '/private/host/input,2000');
  const c = await fixture(t, [['invalid', 'invalid.csv', invalid, 'text/csv'], ['units', 'units.csv', NO_UNITS, 'text/csv']]);
  const sources = await c.sources();
  assert.deepEqual(sources.map((source) => source.fileId).sort(), ['invalid', 'units']);
  for (const source of sources) {
    assert.equal(source.importable, false);
    assert.equal(source.errorCode, source.fileId === 'units' ? 'gcp_units_required' : 'invalid_gcp_input');
    assert.match(source.error, /coordinates|units/i);
    assert.doesNotMatch(source.error, /private|host|input,/);
    const response = await c.post(source.fileId);
    assert.equal(response.status, 400);
    assert.doesNotMatch((await response.json()).error, /private|host|input,/);
  }
});

test('discovery queries only limit plus one rows and opens only the returned page', async (t) => {
  const c = await fixture(t, Array.from({ length: 104 }, (_, i) => [`id-${i}`, `${String(i).padStart(3, '0')}.csv`, NOT_GCP, 'text/csv']));
  const prepare = c.database.prepare.bind(c.database), open = fs.promises.open.bind(fs.promises), queries = [], anchors = [], paths = [];
  t.mock.method(c.database, 'prepare', (sql) => {
    const statement = prepare(sql);
    if (!sql.includes("lower(files.relative_path) LIKE '%.csv'")) return statement;
    return {
      all(...args) { const rows = statement.all(...args); queries.push({ sql, args, count: rows.length }); return rows; },
      get(...args) { const row = statement.get(...args); anchors.push({ sql, args, count: row ? 1 : 0 }); return row; },
    };
  });
  t.mock.method(fs.promises, 'open', async (filename, ...args) => { paths.push(filename); return open(filename, ...args); });
  const first = await (await c.page('?limit=2')).json();
  assert.equal(first.sources.length, 2);
  assert.deepEqual(anchors, [], 'initial pages must not look up an anchor');
  assert.deepEqual(paths.map((p) => path.basename(p)), ['000.csv', '001.csv']);
  const second = await (await c.page(`?limit=2&cursor=${first.nextCursor}`)).json();
  assert.deepEqual(second.sources.map((s) => s.fileId), ['id-2', 'id-3']);
  assert.deepEqual(queries.map((q) => q.count), [3, 3]);
  assert.ok(queries.every((q) => /LIMIT \?/.test(q.sql) && q.args.at(-1) === 3));
  assert.equal(anchors.length, 1);
  assert.equal(anchors[0].count, 1);
  assert.deepEqual(anchors[0].args, [c.dataset.id, 'id-1']);
  assert.match(anchors[0].sql, /files\.dataset_id=\? AND files\.id=\?/);
  assert.deepEqual(queries[1].args, [c.dataset.id, '001.csv', '001.csv', 'id-1', 3]);
  assert.deepEqual(paths.map((p) => path.basename(p)), ['000.csv', '001.csv', '002.csv', '003.csv']);
});

test('descriptor close errors cannot expose filesystem details on source import', async (t) => {
  const c = await fixture(t, [['source', 'points.csv', EMLID, 'text/csv']]);
  const open = fs.promises.open.bind(fs.promises);
  let closed = 0;
  t.mock.method(fs.promises, 'open', async (...args) => {
    const handle = await open(...args);
    return {
      stat: (...values) => handle.stat(...values), read: (...values) => handle.read(...values),
      async close() { await handle.close(); closed++; throw Object.assign(new Error(`private descriptor failure at ${c.root}`), { code: 'ERR_INVALID_STATE' }); },
    };
  });
  const response = await c.post('source');
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.code, 'gcp_source_unavailable');
  assert.doesNotMatch(body.error, /private|descriptor|\/home|ltds/);
  assert.equal(closed, 1);
});

test('discovery reports an unreadable CSV header as uncertain, and a readable non-survey CSV as a clean negative', async (t) => {
  const broken = 'Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,CS name,"notes\r\nGCP1,,1,2,3,,-89.5,44.5,4,x\r\n';
  const c = await fixture(t, [['broken', 'survey.csv', broken, 'text/csv'], ['log', 'flight-log.csv', 'time,battery\r\n1,90\r\n', 'text/csv']]);
  const sources = await c.sources(), row = (id) => sources.find((source) => source.fileId === id);
  assert.equal(row('broken').importable, false);
  assert.equal(row('broken').errorCode, 'gcp_header_unreadable', 'a header that cannot be parsed is not evidence of "no survey"');
  assert.deepEqual([row('log').format, row('log').importable, row('log').error, row('log').errorCode], [null, false, null, undefined]);
});

test('discovery finds an Emlid export behind leading blank records, as the importer reads it', async (t) => {
  const c = await fixture(t, [['blank', 'survey.csv', '\r\n,,,\r\n' + EMLID, 'text/csv'], ['log', 'flight-log.csv', '\r\ntime,battery\r\n1,90\r\n', 'text/csv']]);
  const sources = await c.sources(), row = (id) => sources.find((source) => source.fileId === id);
  assert.equal(row('blank').format, 'emlid-all-columns-v1');
  assert.equal(row('blank').importable, true, 'the same file the importer accepts is offered');
  assert.deepEqual([row('log').format, row('log').importable, row('log').error, row('log').errorCode], [null, false, null, undefined]);
  const imported = await c.post('blank');
  assert.ok([200, 201].includes(imported.status), 'and it imports');
});

test('every imported point starts included, instant reads and averages alike; staff exclude what they do not use', async (t) => {
  const rows = [['1a', 1000], ['1', 1000.2], ['2a', 1100], ['3', 1200], ['10a', 1300], ['10', 1300.1], ['1ab', 1400]];
  const csv = [EMLID.split('\r\n')[0], ...rows.map(([name, easting], index) =>
    `${name},,${easting},2000,820,,${-89.5 + index * 0.0003},44.5,706.6,${CS}`)].join('\r\n') + '\r\n';
  const c = await fixture(t, [['emlid', 'nested/deep/points.csv', csv, 'text/csv']]);
  const created = await (await c.post('emlid')).json();
  const included = Object.fromEntries(created.points.map((point) => [point.externalId, point.included]));
  assert.deepEqual(included, { '1a': true, 1: true, '2a': true, 3: true, '10a': true, 10: true, '1ab': true });
});

test('a saved copy finds the survey CSVs beside its photos on the import mount and imports only those, by path', async (t) => {
  const c = await fixture(t, [['photo', 'a.jpg', 'jpeg', 'image/jpeg']]);
  const mount = path.join(c.root, 'imports'), put = (name, content) => { fs.mkdirSync(path.dirname(path.join(mount, name)), { recursive: true }); fs.writeFileSync(path.join(mount, name), content); };
  put('site/a.jpg', 'jpeg'); put('site/survey/points.csv', EMLID); put('site/flight.csv', NOT_GCP); put('elsewhere/points.csv', EMLID);
  // The same name and bytes at another path in the recorded folder: a different file.
  put('site/other/points.csv', EMLID);
  // A survey file in a recognized format that does not parse (units not stated): its format is kept.
  put('site/units/needs-units.csv', NO_UNITS);
  // A CSV whose header cannot be read at all: a failed survey file, never a readable non-survey negative.
  put('site/broken/broken.csv', '"unterminated\n1,2');
  const app = express(); app.use(express.json()); const router = express.Router();
  const respond = (res, status, code, message = code) => res.status(status).json({ code, error: message });
  // Audit rows are written as in the server, in the import's transaction: they record which path a folder set came from.
  const audit = (event) => c.database.prepare('INSERT INTO audit_events(id,actor_type,actor_id,action,entity_type,entity_id,details_json,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(crypto.randomUUID(), event.actorType, event.actorId || null, event.action, event.entityType, event.entityId || null, JSON.stringify(event.details || {}), new Date().toISOString());
  mountGcpRoutes(router, { repository: { audit }, processing: c.processing,
    storage: { resolve: StorageManager.prototype.resolve, roots: { datasets: path.join(c.root, 'datasets'), dataset_import: mount } },
    authorize: () => (req, res, next) => { req.actorId = 'ops:1'; next(); }, mutate: (req, res, next) => next(), error: respond });
  app.use(router);
  const server = await new Promise((resolve) => { const value = app.listen(0, '127.0.0.1', () => resolve(value)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/v1/datasets/${c.dataset.id}`;
  const list = async () => (await (await fetch(`${base}/gcp-folder-sources`)).json()).sources;
  const post = (body) => fetch(`${base}/gcp-sets/import-folder-source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual(await list(), [], 'no copy operation, nothing to look at');
  const at = new Date().toISOString();
  c.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:1',NULL,?,?,'succeeded',?,?,?)")
    .run(crypto.randomUUID(), c.dataset.id, JSON.stringify({ rawPhotoCopy: true, files: [{ sourcePath: 'site/a.jpg', relativePath: 'site/a.jpg' }], sources: [] }), at, at, at);
  const sources = await list();
  assert.deepEqual(sources.map((source) => [source.path, source.importable, source.pointCount]), [['site/broken/broken.csv', false, 0], ['site/flight.csv', false, 0], ['site/other/points.csv', true, 3], ['site/survey/points.csv', true, 3], ['site/units/needs-units.csv', false, 0]]);
  const broken = sources.find((source) => source.path === 'site/broken/broken.csv');
  assert.deepEqual([broken.format, broken.errorCode], [null, 'gcp_header_unreadable'], 'a malformed header is not unsupported_gcp_format');
  assert.equal(sources.find((source) => source.path === 'site/flight.csv').errorCode, 'unsupported_gcp_format', 'a readable non-survey CSV stays the known negative');
  const unparsed = sources.find((source) => source.path === 'site/units/needs-units.csv');
  assert.equal(unparsed.errorCode, 'gcp_units_required'); assert.equal(unparsed.format, 'emlid-all-columns-v1', 'a recognized format survives a parse failure');
  assert.equal(sources.find((source) => source.path === 'site/flight.csv').format, null, 'a readable non-survey CSV stays a negative');
  // Identity is path plus bytes: importing the same-name, same-bytes file at another path does not mark this one imported.
  const alias = await post({ path: 'site/other/points.csv' });
  assert.equal(alias.status, 201); const aliasSet = (await alias.json()).set.id;
  assert.equal((await list()).find((source) => source.path === 'site/survey/points.csv').importedSetId, null, 'another path with the same name and bytes is not this file');
  const first = await post({ path: 'site/survey/points.csv' });
  assert.equal(first.status, 201, 'its own set, not the alias'); const firstBody = await first.json();
  assert.equal(firstBody.set.sourceFilename, 'points.csv'); assert.notEqual(firstBody.set.id, aliasSet);
  const again = await post({ path: 'site/survey/points.csv' });
  assert.equal(again.status, 200, 'the same file again reuses its set'); assert.equal((await again.json()).set.id, firstBody.set.id);
  assert.equal((await list()).find((source) => source.path === 'site/survey/points.csv').importedSetId, firstBody.set.id, 'GET and POST agree on the set');
  // No photo left beside the CSVs (moved or deleted since): the CSVs are still found.
  fs.unlinkSync(path.join(mount, 'site/a.jpg'));
  assert.deepEqual((await list()).map((source) => source.path), ['site/broken/broken.csv', 'site/flight.csv', 'site/other/points.csv', 'site/survey/points.csv', 'site/units/needs-units.csv']);
  assert.equal((await post({ path: 'site/flight.csv' })).status, 400);
  assert.equal((await post({ path: 'elsewhere/points.csv' })).status, 404, 'only CSVs beside the copied photos');
  // A later New task that reused these photos recorded a CSV new since (no recopy): it is found and imports by path.
  c.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,progress,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:1',NULL,?,?,'succeeded',1,?,?,?)")
    .run(crypto.randomUUID(), c.dataset.id, JSON.stringify({ reusedCopy: true, sources: [{ sourcePath: 'elsewhere/points.csv', relativePath: 'elsewhere/points.csv' }] }), at, at, at);
  assert.equal((await list()).find((source) => source.path === 'elsewhere/points.csv')?.importable, true, 'the reuse-recorded CSV is listed');
  assert.equal((await post({ path: 'elsewhere/points.csv' })).status, 201, 'and imports');
  assert.equal((await post({ path: '../outside.csv' })).status, 404);
  assert.equal((await post({ path: 'site/survey/points.csv', extra: 1 })).status, 400);
  // A recorded folder that can no longer be searched is a visible failure, never an empty list.
  fs.renameSync(path.join(mount, 'site'), path.join(mount, 'site-moved'));
  const faulted = await fetch(`${base}/gcp-folder-sources`);
  assert.equal(faulted.status, 503); assert.equal((await faulted.json()).code, 'gcp_folder_scan_failed');
  fs.renameSync(path.join(mount, 'site-moved'), path.join(mount, 'site'));
  // A move import already brought every CSV its folder had: its folder is never searched again.
  c.database.prepare("UPDATE dataset_operations SET payload_json=json_set(payload_json,'$.moveSources',json('true')) WHERE dataset_id=? AND json_extract(payload_json,'$.rawPhotoCopy')=1").run(c.dataset.id);
  assert.deepEqual((await list()).map((source) => source.path), ['elsewhere/points.csv'], 'only the reuse-recorded CSV remains');
  assert.equal((await post({ path: 'site/survey/points.csv' })).status, 404);
  // Each reuse-recorded CSV is the one file recorded: one gone, or replaced by a folder, is that row's error; the others
  // still list and import, and nothing inside the folder is picked up.
  put('elsewhere/dir.csv/inner.csv', EMLID);
  c.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,progress,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:1',NULL,?,?,'succeeded',1,?,?,?)")
    .run(crypto.randomUUID(), c.dataset.id, JSON.stringify({ reusedCopy: true, sources: [{ sourcePath: 'gone/missing.csv' }, { sourcePath: 'elsewhere/dir.csv' }] }), at, at, at);
  const recorded = await list();
  assert.deepEqual(recorded.map((source) => [source.path, source.importable, source.errorCode || null]), [['elsewhere/dir.csv', false, 'gcp_source_unavailable'], ['elsewhere/points.csv', true, null], ['gone/missing.csv', false, 'gcp_source_unavailable']]);
  assert.equal((await post({ path: 'elsewhere/dir.csv/inner.csv' })).status, 404, 'a folder in place of a recorded file is not searched');
  // ?recorded=reuse lists only those, for a dataset whose own survey files came attached.
  c.database.prepare("UPDATE dataset_operations SET payload_json=json_set(payload_json,'$.moveSources',json('false')) WHERE dataset_id=? AND json_extract(payload_json,'$.rawPhotoCopy')=1").run(c.dataset.id);
  const reuseOnly = (await (await fetch(`${base}/gcp-folder-sources?recorded=reuse`)).json()).sources;
  assert.deepEqual(reuseOnly.map((source) => source.path), ['elsewhere/dir.csv', 'elsewhere/points.csv', 'gone/missing.csv'], 'no legacy folder search');
  // The joined list-to-import path: a recorded CSV the reuse-only list offers imports while an unrelated legacy folder
  // cannot be searched; a legacy path still needs that search.
  put('elsewhere/new.csv', EMLID);
  c.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,progress,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:1',NULL,?,?,'succeeded',1,?,?,?)")
    .run(crypto.randomUUID(), c.dataset.id, JSON.stringify({ reusedCopy: true, sources: [{ sourcePath: 'elsewhere/new.csv' }] }), at, at, at);
  fs.renameSync(path.join(mount, 'site'), path.join(mount, 'site-moved'));
  assert.equal((await fetch(`${base}/gcp-folder-sources`)).status, 503, 'the legacy folder cannot be searched');
  const offered = (await (await fetch(`${base}/gcp-folder-sources?recorded=reuse`)).json()).sources.find((source) => source.path === 'elsewhere/new.csv');
  assert.equal(offered?.importable, true, 'the reuse-only list offers it');
  assert.equal((await post({ path: offered.path })).status, 201, 'and its import is not blocked by the legacy folder');
  assert.ok((await post({ path: 'site/survey/points.csv' })).status >= 400, 'a legacy path is still checked against its folder search');
  // A readable recorded CSV whose path is over the import's 1000-character limit is offered as a failed row, never as
  // importable, and its import is refused as before.
  const longPath = `deep/${Array.from({ length: 5 }, (_, n) => `${n}`.repeat(200)).join('/')}/points.csv`;
  assert.ok(longPath.length > 1000);
  put(longPath, EMLID);
  c.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,progress,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:1',NULL,?,?,'succeeded',1,?,?,?)")
    .run(crypto.randomUUID(), c.dataset.id, JSON.stringify({ reusedCopy: true, sources: [{ sourcePath: longPath }] }), at, at, at);
  const tooLong = (await (await fetch(`${base}/gcp-folder-sources?recorded=reuse`)).json()).sources.find((source) => source.path === longPath);
  assert.deepEqual([tooLong?.importable, tooLong?.errorCode], [false, 'gcp_source_path_too_long'], 'a path the import would refuse is not offered');
  assert.equal((await post({ path: longPath })).status, 400);
});
