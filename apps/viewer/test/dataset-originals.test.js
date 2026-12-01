'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const auth = require('../server/auth');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { ViewerRepository } = require('../server/repository');
const { StorageManager } = require('../server/storageManager');
const { createProcessingApi } = require('../server/processingApi');
const { extractZipDescriptor } = require('../server/safeZip');
const { originalFiles, sendOriginalsZip, zipEntries, zipLength } = require('../server/datasetOriginals');

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const PHOTOS = { 'flight-a/DJI_0001.JPG': 'first photo', 'flight-a/DJI_0002.JPG': 'second photo', 'flight-b/DJI_0003.JPG': 'third photo' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'originals-'));
  const config = { datasetsMount: path.join(root, 'datasets'), modelsMount: path.join(root, 'models'), cacheMount: path.join(root, 'cache'), trashMount: path.join(root, 'trash'), datasetImportMount: path.join(root, 'imports'), storageReserveBytes: 0, storageReservePercent: 0 };
  Object.values(config).filter(value => typeof value === 'string').forEach(dir => fs.mkdirSync(dir, { recursive: true }));
  const database = openDatabase(path.join(root, 'viewer.sqlite'));
  const processing = new ProcessingRepository(database), repository = new ViewerRepository(database), storage = new StorageManager(config);
  const project = processing.createProject({ displayName: 'Example project' });
  const dataset = processing.createDataset({ projectId: project.id, displayName: 'Example flight', storageMode: 'managed', rootKey: 'datasets', status: 'finalizing' });
  const files = Object.entries({ ...PHOTOS, 'flight-a/notes.txt': 'not a photo' }).map(([relativePath, body]) => {
    const absolute = path.join(config.datasetsMount, dataset.relativePath, relativePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true }); fs.writeFileSync(absolute, body);
    return { relativePath, byteSize: Buffer.byteLength(body), sha256: sha256(body), processingRole: relativePath.endsWith('.JPG') ? 'image' : 'administrative' };
  });
  const finalized = processing.finalizeDataset(dataset.id, files, sha256('manifest'));
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, config, processing, repository, storage, dataset: finalized, datasetRoot: path.join(config.datasetsMount, dataset.relativePath) };
}

async function collect(iterable) { const parts = []; for await (const part of iterable) parts.push(part); return Buffer.concat(parts); }

async function unzip(t, bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'originals-zip-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archive = path.join(dir, 'a.zip'); fs.writeFileSync(archive, bytes);
  const fd = fs.openSync(archive, 'r');
  try { await extractZipDescriptor(fd, bytes.length, path.join(dir, 'out'), { maxEntries: 100, maxBytes: 1024 * 1024 }); } finally { fs.closeSync(fd); }
  const read = (relative = '') => fs.readdirSync(path.join(dir, 'out', relative), { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? read(path.posix.join(relative, entry.name)) : [[path.posix.join(relative, entry.name), fs.readFileSync(path.join(dir, 'out', relative, entry.name), 'utf8')]]);
  return Object.fromEntries(read());
}

test('originals ZIP holds every photo byte-for-byte, has the announced length and skips non-photos', async t => {
  const c = fixture(t), files = originalFiles(c.dataset);
  assert.deepEqual(files.map(file => file.relativePath), Object.keys(PHOTOS));
  const bytes = await collect(zipEntries(c.datasetRoot, files));
  assert.equal(bytes.length, zipLength(files));
  assert.deepEqual(await unzip(t, bytes), PHOTOS);
  assert.deepEqual(originalFiles(c.dataset, 'flight-b').map(file => file.relativePath), ['flight-b/DJI_0003.JPG']);
});

test('a photo whose bytes no longer match its SHA-256 aborts the archive', async t => {
  const c = fixture(t);
  fs.writeFileSync(path.join(c.datasetRoot, 'flight-a/DJI_0002.JPG'), 'SECOND PHOTO');
  await assert.rejects(collect(zipEntries(c.datasetRoot, originalFiles(c.dataset))), /original photo changed/);
});

test('a revalidation that throws closes the opened photo, keeps its error and sends nothing', async t => {
  const c = fixture(t), open = fs.promises.open, fault = new Error('synthetic resolver fault');
  let closed = 0, headers = 0;
  fs.promises.open = async (...args) => { const handle = await open(...args), close = handle.close.bind(handle); handle.close = async () => { closed++; return close(); }; return handle; };
  t.after(() => { fs.promises.open = open; });
  const res = { status() { headers++; return this; }, set() { headers++; return this; } };
  for (const [beforeSend, expected] of [[async () => { throw fault; }, fault], [async () => false, undefined]]) {
    closed = 0;
    let observed;
    try { await sendOriginalsZip(res, { root: c.datasetRoot, dataset: c.dataset, files: originalFiles(c.dataset), beforeSend }); } catch (error) { observed = error; }
    assert.equal(observed, expected);
    assert.equal(closed, 1, 'the first photo is closed exactly once');
  }
  assert.equal(headers, 0, 'no status or headers were set');
});

test('the revalidation error survives a close that also fails', async t => {
  const c = fixture(t), open = fs.promises.open, fault = new Error('synthetic resolver fault');
  let closed = 0, headers = 0;
  fs.promises.open = async (...args) => { const handle = await open(...args), close = handle.close.bind(handle); handle.close = async () => { closed++; await close(); throw new Error('synthetic close failure'); }; return handle; };
  t.after(() => { fs.promises.open = open; });
  const res = { status() { headers++; return this; }, set() { headers++; return this; } };
  await assert.rejects(sendOriginalsZip(res, { root: c.datasetRoot, dataset: c.dataset, files: originalFiles(c.dataset), beforeSend: async () => { throw fault; } }), error => error === fault);
  assert.equal(closed, 1);
  assert.equal(headers, 0);
});

test('WebODM datasets offer only their root photos, never their products', () => {
  const dataset = { sourceType: 'webodm', files: [
    { relativePath: 'DJI_0001.JPG', processingRole: 'image' },
    { relativePath: 'assets/odm_orthophoto/odm_orthophoto.tif', processingRole: 'image' },
    { relativePath: 'assets/textured_model.png', processingRole: 'image' },
  ] };
  assert.deepEqual(originalFiles(dataset).map(file => file.relativePath), ['DJI_0001.JPG']);
});

test('staff download grant streams the originals; a missing permission or session is refused', async t => {
  const c = fixture(t), token = 'test-originals-token-0000000000000000000', reader = 'test-originals-noperm-00000000000000000';
  c.processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:staff', permissions: ['viewer.datasets.read'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  c.processing.createAdminSession({ tokenHash: auth.hashToken(reader), subject: 'ops:other', permissions: ['viewer.processing.read'], expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } }));
  app.use(createProcessingApi({ repository: c.repository, processing: c.processing, storage: c.storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`, url = `${base}/api/v1/datasets/${c.dataset.id}/originals/download-grants`;
  const grant = (bearer, body = {}) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await grant(reader)).status, 403);
  assert.equal((await grant(token, { folder: '../escape' })).status, 400);
  assert.equal((await grant(token, { folder: 'missing' })).status, 404);

  const issued = await grant(token), body = await issued.json();
  assert.equal(issued.status, 201, JSON.stringify(body));
  assert.equal(body.fileName, 'Example-flight-originals.zip');
  const download = await fetch(new URL(body.url, base));
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(Number(download.headers.get('content-length')), bytes.length);
  assert.deepEqual(await unzip(t, bytes), PHOTOS);

  const folder = await (await grant(token, { folder: 'flight-a' })).json();
  assert.equal(folder.fileName, 'Example-flight-flight-a-originals.zip');
  assert.deepEqual(Object.keys(await unzip(t, Buffer.from(await (await fetch(new URL(folder.url, base))).arrayBuffer()))), ['flight-a/DJI_0001.JPG', 'flight-a/DJI_0002.JPG']);
  assert.equal((await fetch(`${base}/api/v1/processing/product-downloads/${'x'.repeat(43)}`)).status, 403);

  // Revoked while the first photo is being opened (after the ticket was admitted): no archive bytes.
  const late = await (await grant(token)).json(), open = fs.promises.open;
  fs.promises.open = async (...args) => {
    if (String(args[0]).endsWith('DJI_0001.JPG')) c.processing.revokeAdminSession(c.processing.getAdminSessionByHash(auth.hashToken(token)).id);
    return open(...args);
  };
  t.after(() => { fs.promises.open = open; });
  const refused = await fetch(new URL(late.url, base));
  fs.promises.open = open;
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, 'download_authorization_expired');
});
