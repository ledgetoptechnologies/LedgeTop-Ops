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

const sha256 = (value) => require('node:crypto').createHash('sha256').update(value).digest('hex');
// An in-memory stand-in for the repository's finalize and hash methods: pending rows carry no sha256.
function fakeProcessing(initial, { onFinalize } = {}) {
  let dataset = initial;
  const hashState = () => dataset.files.some(file => file.hashState === 'failed') ? 'failed' : dataset.files.some(file => file.hashState === 'pending') ? 'pending' : 'verified';
  return {
    finalized: null,
    getDataset: () => dataset,
    finalizeDataset(id, files, manifestSha256) {
      onFinalize?.(files);
      dataset = { ...dataset, status: 'finalized', manifestSha256, files: files.map(file => ({ ...file, sha256: file.hashState === 'pending' ? null : file.sha256 })) };
      dataset.hashState = hashState();
      this.finalized = structuredClone(dataset);
      return dataset;
    },
    recordDatasetFileHashes(id, results) {
      for (const result of results) { const file = dataset.files.find(item => item.id === result.id); if (file?.hashState === 'pending') Object.assign(file, { hashState: result.hashState, sha256: result.hashState === 'verified' ? result.sha256 : null }); }
      dataset.hashState = hashState();
    },
    completeDatasetHashes(id, manifestSha256) { assert.equal(hashState(), 'verified'); dataset = { ...dataset, manifestSha256 }; return dataset; },
  };
}

test('import moves photos into the managed dataset with verified SHA-256, removes emptied folders and keeps sidecars', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo, config } = fixture(t), source = photo('job/raw/a.jpg'), sidecar = photo('job/flight/notes.txt'); photo('job/flight/b.jpg', 'second');
  const sourceIno = fs.statSync(source).ino;
  const selected = selectPhotos(storage, ['job']);
  const dataset = { id: 'dataset-one', relativePath: 'dataset-one', status: 'finalizing', storageMode: 'managed' };
  const processing = fakeProcessing(dataset);
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) };
  const saved = (await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal)).dataset;
  const moved = storage.resolve('datasets', 'dataset-one/job/raw/a.jpg');
  assert.equal(fs.existsSync(source), false, 'the import source is gone');
  assert.equal(fs.statSync(moved).ino, sourceIno, 'same filesystem uses a rename, not a second copy');
  assert.equal(fs.readFileSync(moved, 'utf8'), 'photo bytes');
  assert.equal(saved.files.find(file => file.relativePath === 'job/raw/a.jpg').sha256, sha256('photo bytes'));
  assert.equal(saved.files[0].metadata.sourcePath, 'job/flight/b.jpg');
  assert.equal(saved.files[0].processingRole, 'image');
  assert.equal(fs.existsSync(path.join(config.datasetImportMount, 'job/raw')), false, 'emptied folders are removed');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'photo bytes', 'files that were not imported stay');
});

test('import across filesystems copies, verifies the copy and only then removes the source', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t), source = photo('raw/a.jpg');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'cross', relativePath: 'cross', status: 'finalizing', storageMode: 'managed' };
  const processing = fakeProcessing(dataset);
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => { if (from === source) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); return rename(from, to); };
  await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal);
  assert.equal(fs.existsSync(source), false);
  assert.equal(fs.readFileSync(storage.resolve('datasets', 'cross/raw/a.jpg'), 'utf8'), 'photo bytes');
  assert.equal(processing.finalized.files[0].sha256, sha256('photo bytes'), 'a verified cross-filesystem copy is finalized with its hash');
  assert.equal(processing.finalized.files[0].hashState, 'verified');
});

test('a cross-filesystem copy interrupted after its source was removed resumes from the recorded copy', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t), first = photo('raw/a.jpg', 'first'), second = photo('raw/b.jpg', 'second');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'cross-retry', relativePath: 'cross-retry', status: 'finalizing', storageMode: 'managed' };
  const processing = fakeProcessing(dataset);
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) };
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  t.after(() => { fs.renameSync = rename; fs.unlinkSync = unlink; });
  fs.renameSync = (from, to) => { if (from === first || from === second) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); return rename(from, to); };
  // The worker stops right after removing the first source, before the second photo is copied.
  fs.unlinkSync = target => { unlink(target); if (target === first) throw Object.assign(new Error('worker stopped'), { code: 'EINTR' }); };
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal), /worker stopped/);
  fs.unlinkSync = unlink;
  assert.equal(fs.existsSync(first), false);
  assert.notEqual(fs.statSync(storage.resolve('datasets', 'cross-retry/raw/a.jpg')).ino, undefined);
  const result = await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal);
  assert.deepEqual(result.dataset.files.map(file => file.sha256), [sha256('first'), sha256('second')]);
  assert.equal(fs.existsSync(second), false);
  assert.equal(fs.existsSync(path.join(storage.roots.cache, 'raw-photo-moves', 'cross-retry')), false, 'the recovery evidence is removed once finalized');
});

test('a cross-filesystem move makes new destination and evidence folders durable before the unlink, and the import side before finalizing', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo, config } = fixture(t), source = photo('job/raw/a.jpg'); photo('job/raw/notes.txt');
  const selected = selectPhotos(storage, ['job']);
  const synced = new Set(), openSync = fs.openSync, rename = fs.renameSync, unlink = fs.unlinkSync;
  t.after(() => { fs.openSync = openSync; fs.renameSync = rename; fs.unlinkSync = unlink; });
  fs.openSync = (target, flags, ...rest) => { if (typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) synced.add(path.resolve(String(target))); return openSync(target, flags, ...rest); };
  fs.renameSync = (from, to) => { if (from === source) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); return rename(from, to); };
  const datasets = path.resolve(config.datasetsMount), cache = path.resolve(config.cacheMount), imports = fs.realpathSync.native(config.datasetImportMount);
  let atUnlink, atFinalize;
  fs.unlinkSync = target => { if (target === source) atUnlink = new Set(synced); return unlink(target); };
  const dataset = { id: 'durable', relativePath: 'durable', status: 'finalizing', storageMode: 'managed' };
  const processing = fakeProcessing(dataset, { onFinalize: () => { atFinalize = new Set(synced); } });
  await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal);
  for (const dir of [path.join(datasets, 'durable', 'job', 'raw'), path.join(datasets, 'durable', 'job'), path.join(datasets, 'durable'), datasets,
    path.join(cache, 'raw-photo-moves', 'durable'), path.join(cache, 'raw-photo-moves'), cache]) assert.ok(atUnlink.has(dir), `${dir} synced before the source is removed`);
  for (const dir of [path.join(imports, 'job', 'raw'), path.join(imports, 'job'), imports]) assert.ok(atFinalize.has(dir), `${dir} synced before finalizing`);
});

test('symlinked dataset and cache roots bound every durability walk at the canonical root', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { root, photo, config } = fixture(t), source = photo('job/raw/a.jpg');
  const realDatasets = path.join(root, 'real-datasets'), realCache = path.join(root, 'real-cache');
  fs.mkdirSync(realDatasets); fs.mkdirSync(realCache);
  fs.symlinkSync(realDatasets, path.join(root, 'datasets-link'), 'dir'); fs.symlinkSync(realCache, path.join(root, 'cache-link'), 'dir');
  const storage = new StorageManager({ ...config, datasetsMount: path.join(root, 'datasets-link'), cacheMount: path.join(root, 'cache-link') });
  const selected = selectPhotos(storage, ['job']), synced = [], openSync = fs.openSync, rename = fs.renameSync;
  t.after(() => { fs.openSync = openSync; fs.renameSync = rename; });
  fs.openSync = (target, flags, ...rest) => { if (typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY) && !String(target).startsWith('/proc/')) synced.push(path.resolve(String(target))); return openSync(target, flags, ...rest); };
  fs.renameSync = (from, to) => { if (from === source) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); return rename(from, to); };
  const dataset = { id: 'linked', relativePath: 'linked', status: 'finalizing', storageMode: 'managed' };
  const processing = fakeProcessing(dataset);
  const { dataset: saved } = await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal);
  assert.equal(saved.files.length, 1);
  const imports = fs.realpathSync.native(config.datasetImportMount), inside = (dir, top) => dir === top || dir.startsWith(top + path.sep);
  assert.ok(synced.length > 0);
  for (const dir of synced) assert.ok(inside(dir, realDatasets) || inside(dir, realCache) || inside(dir, imports), `${dir} is outside the canonical roots`);
  for (const dir of [realDatasets, realCache, path.join(realDatasets, 'linked')]) assert.ok(synced.includes(dir), `${dir} synced`);
});

test('a fault while inspecting or syncing an import folder fails the import instead of being skipped as removed', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo, config } = fixture(t); photo('job/raw/a.jpg'); photo('job/raw/notes.txt');
  const selected = selectPhotos(storage, ['job']), openSync = fs.openSync, existsSync = fs.existsSync, faulty = path.join(fs.realpathSync.native(config.datasetImportMount), 'job');
  t.after(() => { fs.openSync = openSync; fs.existsSync = existsSync; });
  // The folder is still there, but inspecting it fails (existsSync reports false) and opening it is denied.
  fs.existsSync = target => path.resolve(String(target)) === faulty ? false : existsSync(target);
  fs.openSync = (target, flags, ...rest) => {
    if (path.resolve(String(target)) === faulty && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) throw Object.assign(new Error('synthetic permission fault'), { code: 'EACCES' });
    return openSync(target, flags, ...rest);
  };
  const dataset = { id: 'faulty', relativePath: 'faulty', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal),
    error => error.code === 'import_durability_failed' && error.cause?.code === 'EACCES');
});

test('an import root that cannot be opened for syncing is refused before any photo moves', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo, config } = fixture(t), original = photo('job/raw/a.jpg');
  const selected = selectPhotos(storage, ['job']), openSync = fs.openSync, importRoot = fs.realpathSync.native(config.datasetImportMount);
  t.after(() => { fs.openSync = openSync; });
  fs.openSync = (target, flags, ...rest) => {
    if (path.resolve(String(target)) === importRoot && typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) throw Object.assign(new Error('synthetic root open denial'), { code: 'EACCES' });
    return openSync(target, flags, ...rest);
  };
  const dataset = { id: 'preflight', relativePath: 'preflight', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal),
    error => error.code === 'import_durability_failed' && error.cause?.code === 'EACCES');
  assert.equal(fs.readFileSync(original, 'utf8'), 'photo bytes', 'the original is still in the import folder');
});

test('a linked evidence folder never lets cleanup reach outside the cache, whether moving or already finalized', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { root, storage, photo, config } = fixture(t), original = photo('job/raw/a.jpg');
  const outside = path.join(root, 'outside-cache'), marker = path.join(outside, 'linked', 'protected.txt');
  fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, 'unrelated retained bytes');
  fs.symlinkSync(outside, path.join(config.cacheMount, 'raw-photo-moves'), 'dir');
  const selected = selectPhotos(storage, ['job']);
  let dataset = { id: 'linked', relativePath: 'linked', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) };
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal), /invalid_storage_location|escapes/);
  assert.equal(fs.readFileSync(original, 'utf8'), 'photo bytes', 'nothing moved');
  dataset = { ...dataset, status: 'finalized' };
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal), /invalid_storage_location|escapes/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'unrelated retained bytes', 'the outside marker survives');
});

test('a recorded copy whose bytes changed afterwards is refused on retry', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t), first = photo('raw/a.jpg', 'first');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'cross-changed', relativePath: 'cross-changed', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) };
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  t.after(() => { fs.renameSync = rename; fs.unlinkSync = unlink; });
  fs.renameSync = (from, to) => { if (from === first) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); return rename(from, to); };
  fs.unlinkSync = target => { unlink(target); if (target === first) throw Object.assign(new Error('worker stopped'), { code: 'EINTR' }); };
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal), /worker stopped/);
  fs.unlinkSync = unlink;
  const copy = storage.resolve('datasets', 'cross-changed/raw/a.jpg'), before = fs.statSync(copy);
  const fd = fs.openSync(copy, 'r+'); fs.writeSync(fd, 'FIRST', 0); fs.closeSync(fd); // same size, same inode
  fs.utimesSync(copy, before.atime, before.mtime);
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal), /import_source_changed/);
});

test('a cross-filesystem fallback checks space before copying and leaves the source', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t), source = photo('raw/a.jpg');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'cross-full', relativePath: 'cross-full', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  const rename = fs.renameSync;
  t.after(() => { fs.renameSync = rename; });
  fs.renameSync = (from, to) => { if (from === source) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' }); return rename(from, to); };
  storage.requireSpace = () => { throw Object.assign(new Error('insufficient storage headroom'), { code: 'insufficient_storage' }); };
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal), /insufficient storage/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'photo bytes');
});

test('a copy queued before imports moved their sources is refused and its photos stay', async t => {
  const { storage, photo } = fixture(t), source = photo('raw/a.jpg');
  const dataset = { id: 'legacy', relativePath: 'legacy', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify(selectPhotos(storage, ['raw'])) }, { storage, processing }, async () => {}, new AbortController().signal), /raw_copy_predates_move/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'photo bytes');
  assert.equal(fs.existsSync(storage.resolve('datasets', 'legacy/raw/a.jpg')), false);
});

test('a changed source is refused and left in place', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t), source = photo('raw/a.jpg');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'changed', relativePath: 'changed', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  fs.writeFileSync(source, 'changed data');
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal), /import_source_changed/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'changed data');
  assert.equal(fs.existsSync(storage.resolve('datasets', 'changed/raw/a.jpg')), false);
});

test('symlinks and pre-cancelled copies are rejected', async t => {
  const { storage, photo, config } = fixture(t); photo('raw/a.jpg');
  try { fs.symlinkSync(path.join(config.datasetImportMount, 'raw'), path.join(config.datasetImportMount, 'link'), 'junction'); }
  catch (error) { if (error.code === 'EPERM') { t.skip('symlink permission unavailable'); return; } throw error; }
  assert.throws(() => selectPhotos(storage, ['link']), /invalid_import_path/);
  const selected = selectPhotos(storage, ['raw']), controller = new AbortController(); controller.abort();
  await assert.rejects(copyTaskPhotos({ dataset_id: 'one', payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing: { getDataset: () => ({ status: 'finalizing', storageMode: 'managed' }) } }, async () => {}, controller.signal), /operation_lease_lost/);
});

test('partial move retry resumes from photos already moved and finalized replay needs no originals', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t); const first = photo('raw/a.jpg', 'first'); const second = photo('raw/b.jpg', 'second');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'retry-one', relativePath: 'retry-one', status: 'finalizing', storageMode: 'managed' };
  const processing = fakeProcessing(dataset);
  const operation = { dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) };
  // The first progress report comes right after the first photo moved.
  await assert.rejects(copyTaskPhotos(operation, { storage, processing }, async () => { throw new Error('simulated lease loss'); }, new AbortController().signal), /simulated lease loss/);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(storage.resolve('datasets', 'retry-one/raw/a.jpg'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(second, 'utf8'), 'second');
  const result = await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal);
  assert.deepEqual(result.dataset.files.map(file => file.sha256), [sha256('first'), sha256('second')]);
  assert.equal(fs.existsSync(second), false);
  assert.equal((await copyTaskPhotos(operation, { storage, processing }, async () => {}, new AbortController().signal)).dataset.status, 'finalized');
});

test('a retry refuses a dataset file that is not the photo it moved', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t); const first = photo('raw/a.jpg', 'first');
  const selected = selectPhotos(storage, ['raw']);
  const dataset = { id: 'retry-two', relativePath: 'retry-two', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  fs.unlinkSync(first);
  const planted = storage.resolve('datasets', 'retry-two/raw/a.jpg'); fs.mkdirSync(path.dirname(planted), { recursive: true }); fs.writeFileSync(planted, 'first');
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal), /import_source_changed/);
});

test('authenticated copy endpoint is durable/idempotent and worker moves photos into a fresh managed dataset', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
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
  assert.equal(body.operation.source.originalsPreserved, undefined);
  assert.equal(body.operation.projectId, project.id);
  const replay = await fetch(url, request), replayBody = await replay.json(); assert.equal(replay.status, 202); assert.equal(replayBody.operation.id, body.operation.id);
  await processOneDatasetOperation({ processing, repository, storage: context.storage, config: context.config }, 'test-worker');
  const complete = processing.getDatasetOperation(body.operation.id); assert.equal(complete.status, 'succeeded', JSON.stringify(complete));
  assert.deepEqual(processing.getDataset(body.dataset.id, true).files.map(file => [file.relativePath, file.processingRole]).sort(), [['raw/day/a.jpg', 'image'], ['raw/day/survey/nested/points.csv', 'gcp_source']]);
  assert.equal(fs.existsSync(path.join(context.config.datasetImportMount, 'raw')), false, 'the photo and its survey CSV moved; emptied folders are gone');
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
async function sourceServer(t, storage, { permissions = ['viewer.datasets.import', 'viewer.datasets.read', 'viewer.datasets.write'] } = {}) {
  const database = openDatabase(':memory:'), processing = new ProcessingRepository(database), repository = new ViewerRepository(database), token = 'test-source-receipt-token-00000000000000';
  const project = processing.createProject({ displayName: 'Receipt project' });
  processing.createAdminSession({ tokenHash: auth.hashToken(token), subject: 'ops:receipt', permissions, expiresAt: new Date(Date.now() + 600000).toISOString() });
  const app = express(); app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = bytes; } })); app.use(createProcessingApi({ repository, processing, storage }));
  const server = await new Promise(resolve => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); database.close(); });
  const post = (route, key, body) => fetch(`http://127.0.0.1:${server.address().port}/api/v1${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'Idempotency-Key': key }, body: JSON.stringify(body) });
  const get = (route) => fetch(`http://127.0.0.1:${server.address().port}/api/v1${route}`, { headers: { authorization: `Bearer ${token}` } });
  return { database, processing, project, post, get };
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
  const { database, processing, project, post, get } = await sourceServer(t, context.storage);
  // An earlier copy of raw/site by another operator, finished: its operation records the photos it copied.
  const earlier = processing.createDataset({ projectId: project.id, displayName: 'Site photos', status: 'finalizing', sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets' });
  processing.finalizeDataset(earlier.id, [], 'a'.repeat(64));
  const selected = selectPhotos(context.storage, ['raw/site']), at = new Date().toISOString(), operationId = crypto.randomUUID();
  database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:someone-else',NULL,?,?,'succeeded',?,?,?)")
    .run(operationId, earlier.id, JSON.stringify({ rawPhotoCopy: true, request: { projectId: project.id }, files: selected.files, sources: selected.sources, byteSize: selected.byteSize }), at, at, at);
  const datasets = () => database.prepare('SELECT COUNT(*) n FROM datasets').get().n;
  const reused = await post('/dataset-imports/copy', 'copy-reuse-key-00000001', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] }), body = await reused.json();
  assert.equal(reused.status, 202); assert.deepEqual(body.dataset, { id: earlier.id }, 'by id only, even with dataset read'); assert.equal(body.reused, true);
  assert.equal(datasets(), 1, 'nothing copied again');
  // The requester gets its own finished operation for the reuse; the other operator's operation is never exposed.
  assert.notEqual(body.operation.id, operationId); assert.equal(body.operation.status, 'succeeded'); assert.equal(body.operation.datasetId, earlier.id);
  assert.equal(JSON.stringify(body).includes(operationId), false, 'no foreign operation id in the reply');
  assert.equal((await get(`/operations/${operationId}`)).status, 404, 'the foreign operation stays subject-scoped');
  assert.equal((await (await get(`/operations/${body.operation.id}`)).json()).operation.datasetId, earlier.id);
  const replay = await (await post('/dataset-imports/copy', 'copy-reuse-key-00000001', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] })).json();
  assert.equal(replay.operation.id, body.operation.id);
  // An exact replay after the stored reply was pruned (or never recorded) still answers 202 from the requester's own record.
  database.prepare("UPDATE subject_operation_receipts SET response_status=NULL,response_json=NULL WHERE client_key='copy-reuse-key-00000001'").run();
  const afterPrune = await post('/dataset-imports/copy', 'copy-reuse-key-00000001', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] });
  assert.equal(afterPrune.status, 202); assert.equal((await afterPrune.json()).operation.id, body.operation.id);
  assert.equal(datasets(), 1, 'still no copy');
  // One photo picked, a survey CSV added since, or a photo changed since: a real copy, so nothing new is dropped.
  assert.notEqual((await (await post('/dataset-imports/copy', 'copy-reuse-key-00000002', { projectId: project.id, displayName: 'One photo', paths: ['raw/site/a.jpg'] })).json()).dataset.id, earlier.id);
  // A survey CSV added since: the same photos are reused (no recopy) and the new CSV is recorded on the reuse, so it is
  // found and imported; a CSV changed since is recorded the same way.
  context.photo('raw/site/survey/new.csv', 'Name,Easting');
  const withCsv = await (await post('/dataset-imports/copy', 'copy-reuse-key-00000004', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] })).json();
  assert.equal(withCsv.dataset.id, earlier.id, 'no photo recopy'); assert.equal(withCsv.reused, true);
  const recordedNew = JSON.parse(database.prepare('SELECT payload_json FROM dataset_operations WHERE id=?').get(withCsv.operation.id).payload_json).sources.map(file => file.sourcePath);
  assert.deepEqual(recordedNew, ['raw/site/survey/new.csv'], 'only the new CSV is recorded for capture');
  fs.writeFileSync(path.join(context.config.datasetImportMount, 'raw/site/points.csv'), 'Name,Easting,changed');
  const changedCsv = await (await post('/dataset-imports/copy', 'copy-reuse-key-00000005', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] })).json();
  assert.equal(changedCsv.dataset.id, earlier.id);
  assert.deepEqual(JSON.parse(database.prepare('SELECT payload_json FROM dataset_operations WHERE id=?').get(changedCsv.operation.id).payload_json).sources.map(file => file.sourcePath).sort(), ['raw/site/points.csv', 'raw/site/survey/new.csv']);
  fs.unlinkSync(path.join(context.config.datasetImportMount, 'raw/site/survey/new.csv'));
  const later = new Date(Date.now() + 60000); fs.utimesSync(path.join(context.config.datasetImportMount, 'raw/site/b.jpg'), later, later);
  assert.notEqual((await (await post('/dataset-imports/copy', 'copy-reuse-key-00000003', { projectId: project.id, displayName: 'Site photos', paths: ['raw/site'] })).json()).dataset.id, earlier.id);
  assert.equal(datasets(), 3, 'only the one-photo pick and the changed photo were copied');
});

test('an import-only operator reusing an earlier copy gets the dataset by id only: no description or metadata, fresh, replayed or recovered', async t => {
  const context = fixture(t); context.photo('raw/site/a.jpg');
  const { database, processing, project, post, get } = await sourceServer(t, context.storage, { permissions: ['viewer.datasets.import'] });
  const earlier = processing.createDataset({ projectId: project.id, displayName: 'Saved source', description: 'restricted-description-canary', metadata: { privateCanary: 'restricted-metadata-canary' }, status: 'finalizing', sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets' });
  processing.finalizeDataset(earlier.id, [], 'a'.repeat(64));
  const selected = selectPhotos(context.storage, ['raw/site']), at = new Date().toISOString(), foreign = crypto.randomUUID();
  database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:someone-else',NULL,?,?,'succeeded',?,?,?)")
    .run(foreign, earlier.id, JSON.stringify({ rawPhotoCopy: true, request: { projectId: project.id }, files: selected.files, sources: selected.sources, byteSize: selected.byteSize }), at, at, at);
  assert.equal((await get(`/datasets/${earlier.id}`)).status, 403, 'this operator cannot read the dataset directly');
  const leaks = (text) => /restricted-(description|metadata)-canary/.test(text) || text.includes(foreign);
  const body = { projectId: project.id, displayName: 'Saved source', paths: ['raw/site'] };
  const fresh = await post('/dataset-imports/copy', 'import-only-reuse-0001', body), freshText = await fresh.text(), freshBody = JSON.parse(freshText);
  assert.equal(fresh.status, 202); assert.deepEqual(freshBody.dataset, { id: earlier.id }); assert.equal(freshBody.reused, true); assert.equal(leaks(freshText), false, 'nothing it could not GET');
  assert.equal(freshBody.operation.datasetId, earlier.id); assert.notEqual(freshBody.operation.id, foreign);
  const cached = await post('/dataset-imports/copy', 'import-only-reuse-0001', body), cachedText = await cached.text();
  assert.equal(cached.status, 202); assert.equal(cached.headers.get('Idempotency-Replayed'), 'true'); assert.equal(leaks(cachedText), false);
  database.prepare("UPDATE subject_operation_receipts SET response_status=NULL,response_json=NULL WHERE client_key='import-only-reuse-0001'").run();
  const recovered = await post('/dataset-imports/copy', 'import-only-reuse-0001', body), recoveredText = await recovered.text();
  assert.equal(recovered.status, 202); assert.equal(JSON.parse(recoveredText).operation.id, freshBody.operation.id); assert.equal(leaks(recoveredText), false);
  assert.equal((await get(`/operations/${foreign}`)).status, 403, 'the foreign operation stays refused');
  assert.equal(database.prepare('SELECT COUNT(*) n FROM datasets').get().n, 1, 'no copy');
});

test('a reuse reply replayed after the requester loses dataset read carries nothing that read granted', async t => {
  const context = fixture(t); context.photo('raw/site/a.jpg');
  const { database, processing, project, post, get } = await sourceServer(t, context.storage, { permissions: ['viewer.datasets.import', 'viewer.datasets.read'] });
  const earlier = processing.createDataset({ projectId: project.id, displayName: 'Saved source', description: 'restricted-description-canary', metadata: { privateCanary: 'restricted-metadata-canary' }, status: 'finalizing', sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets' });
  processing.finalizeDataset(earlier.id, [], 'a'.repeat(64));
  const selected = selectPhotos(context.storage, ['raw/site']), at = new Date().toISOString();
  database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','ops:someone-else',NULL,?,?,'succeeded',?,?,?)")
    .run(crypto.randomUUID(), earlier.id, JSON.stringify({ rawPhotoCopy: true, request: { projectId: project.id }, files: selected.files, sources: selected.sources, byteSize: selected.byteSize }), at, at, at);
  const leaks = (text) => /restricted-(description|metadata)-canary/.test(text);
  const body = { projectId: project.id, displayName: 'Saved source', paths: ['raw/site'] };
  assert.equal((await get(`/datasets/${earlier.id}`)).status, 200, 'read is granted at first');
  const fresh = await post('/dataset-imports/copy', 'read-revoked-reuse-01', body), freshText = await fresh.text();
  assert.equal(fresh.status, 202); assert.deepEqual(JSON.parse(freshText).dataset, { id: earlier.id }); assert.equal(leaks(freshText), false);
  database.prepare('UPDATE admin_sessions SET permissions_json=?').run(JSON.stringify(['viewer.datasets.import']));
  assert.equal((await get(`/datasets/${earlier.id}`)).status, 403, 'read is gone');
  const replay = await post('/dataset-imports/copy', 'read-revoked-reuse-01', body), replayText = await replay.text();
  assert.equal(replay.status, 202); assert.equal(replay.headers.get('Idempotency-Replayed'), 'true'); assert.equal(replayText, freshText, 'the exact stored reply');
  assert.equal(leaks(replayText), false, 'nothing the operator can no longer GET');
  assert.equal(database.prepare('SELECT COUNT(*) n FROM datasets').get().n, 1, 'no copy');
});

test('a side that would drop a photo found only on the other side is not offered: Use all photos is the only answer', t => {
  const context = fixture(t), at = new Date('2026-08-04T12:00:00Z');
  const put = (file, bytes) => { context.photo(file, bytes); fs.utimesSync(path.join(context.config.datasetImportMount, file), at, at); };
  put('raw/site/DJI_1/one.jpg', 'one'); put('raw/site/Map All/0001.jpg', 'one');
  put('raw/site/DJI_1/two.jpg', 'two-two'); put('raw/site/Map All/0002.jpg', 'two-two');
  put('raw/site/DJI_1/only-here.jpg', 'a photo with no copy anywhere else');
  const found = duplicatePhotos(['raw/site'], selectPhotos(context.storage, ['raw/site']).files);
  assert.equal(found.count, 2);
  assert.deepEqual(found.choices, [], 'choosing Map All alone would lose only-here.jpg');
});

test('a copy refused at the endpoint is recorded under its key, and New task treats a storage refusal as settled', async t => {
  // Server imports move their photos, so the endpoint no longer refuses for space (a cross-filesystem fallback
  // checks space per file in the worker). The recorded-refusal path is exercised with a selection that has no photos.
  const context = fixture(t); context.photo('raw/day/points.csv', 'Name\n');
  const { post, project } = await sourceServer(t, context.storage);
  const body = { projectId: project.id, displayName: 'Flight photos', paths: ['raw/day'] };
  const refused = await post('/dataset-imports/copy', 'copy-no-space-key-00001', body), payload = await refused.json();
  assert.equal(refused.status, 400); assert.equal(payload.code, 'no_raw_images');
  const replay = await post('/dataset-imports/copy', 'copy-no-space-key-00001', body), replayed = await replay.json();
  assert.equal(replay.status, 400); assert.equal(replay.headers.get('Idempotency-Replayed'), 'true', 'the endpoint recorded it for this key');
  const { settledRefusal } = await import('../workspace-gcp-start.mjs');
  // The client classifier settles the actual response and its replay, not just a code written here.
  assert.equal(settledRefusal({ serverResponse: true, status: refused.status, code: payload.code }, 'copy'), true);
  assert.equal(settledRefusal({ serverResponse: true, status: replay.status, code: replayed.code }, 'copy'), true);
  // Independent control: a storage refusal from the server stays settled.
  assert.equal(settledRefusal({ serverResponse: true, status: 400, code: 'insufficient_storage' }, 'copy'), true);
  for (const code of ['something_new', 'idempotency_in_progress', 'authorization_required']) assert.equal(settledRefusal({ serverResponse: true, status: 409, code }, 'copy'), false, code);
  assert.equal(settledRefusal({ serverResponse: true, status: 503, code: 'insufficient_storage' }, 'copy'), false);
});

test('a selected folder that vanished before the copy request is a settled source change; a missing import root is not', async t => {
  const context = fixture(t); context.photo('raw/day/a.jpg');
  const { post, project } = await sourceServer(t, context.storage);
  fs.renameSync(path.join(context.config.datasetImportMount, 'raw'), path.join(context.root, 'moved-away'));
  const body = { projectId: project.id, displayName: 'Flight photos', paths: ['raw/day'] };
  const refused = await post('/dataset-imports/copy', 'copy-vanished-key-0001', body), payload = await refused.json();
  assert.equal(refused.status, 400); assert.equal(payload.code, 'import_source_changed');
  const replay = await post('/dataset-imports/copy', 'copy-vanished-key-0001', body), replayed = await replay.json();
  assert.equal(replay.headers.get('Idempotency-Replayed'), 'true'); assert.equal(replayed.code, 'import_source_changed');
  const { settledRefusal } = await import('../workspace-gcp-start.mjs');
  assert.equal(settledRefusal({ serverResponse: true, status: refused.status, code: payload.code }, 'copy'), true);
  assert.equal(settledRefusal({ serverResponse: true, status: replay.status, code: replayed.code }, 'copy'), true);
  // Control: with the import root itself gone the fault keeps its raw code and is not settled.
  fs.renameSync(context.config.datasetImportMount, path.join(context.root, 'imports-gone'));
  assert.throws(() => selectPhotos(context.storage, ['raw/day']), error => error.code === 'ENOENT');
  assert.equal(settledRefusal({ serverResponse: true, status: 400, code: 'ENOENT' }, 'copy'), false);
});

// Each case runs in a child process under a parent timeout, so a blocking open can never hang the suite.
function resumeWithRecord(kind) {
  const { spawnSync } = require('node:child_process'), crypto = require('node:crypto');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'raw-copy-leaf-'));
  try {
    const config = { datasetsMount: path.join(root, 'datasets'), modelsMount: path.join(root, 'models'), cacheMount: path.join(root, 'cache'), trashMount: path.join(root, 'trash'), datasetImportMount: path.join(root, 'imports'), storageReserveBytes: 0, storageReservePercent: 0 };
    Object.values(config).filter(value => typeof value === 'string').forEach(dir => fs.mkdirSync(dir, { recursive: true }));
    const original = path.join(config.datasetImportMount, 'raw/a.jpg'); fs.mkdirSync(path.dirname(original)); fs.writeFileSync(original, 'photo bytes');
    const storage = new StorageManager(config), selected = selectPhotos(storage, ['raw']), file = selected.files[0];
    // A cross-filesystem copy that finished and removed its source: only the recorded copy remains.
    const destination = path.join(config.datasetsMount, 'leaf', file.relativePath);
    fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(original, destination); fs.unlinkSync(original);
    const stat = fs.statSync(destination), dir = path.join(config.cacheMount, 'raw-photo-moves', 'leaf'), leaf = path.join(dir, `${crypto.createHash('sha256').update(file.relativePath).digest('hex')}.json`);
    const record = JSON.stringify({ byteSize: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, sourcePath: file.sourcePath, relativePath: file.relativePath, sha256: sha256('photo bytes') });
    fs.mkdirSync(dir, { recursive: true });
    if (kind === 'fifo') assert.equal(spawnSync('mkfifo', [leaf]).status, 0, 'mkfifo');
    else if (kind === 'symlink') { fs.writeFileSync(path.join(root, 'outside.json'), record); fs.symlinkSync(path.join(root, 'outside.json'), leaf); }
    else fs.writeFileSync(leaf, record);
    const child = `const { StorageManager } = require(${JSON.stringify(path.join(__dirname, '../server/storageManager'))});
      const { copyTaskPhotos } = require(${JSON.stringify(path.join(__dirname, '../server/taskPhotoImports'))});
      ${fakeProcessing.toString()}
      const processing = fakeProcessing({ id: 'leaf', relativePath: 'leaf', status: 'finalizing', storageMode: 'managed', files: [] });
      copyTaskPhotos({ dataset_id: 'leaf', payload_json: ${JSON.stringify(JSON.stringify({ ...selected, moveSources: true }))} }, { storage: new StorageManager(${JSON.stringify(config)}), processing }, async () => {}, new AbortController().signal)
        .then(result => console.log('RESULT ' + result.dataset.status), error => console.log('ERROR ' + error.code));`;
    const run = spawnSync(process.execPath, ['-e', child], { encoding: 'utf8', timeout: 15000 });
    return { timedOut: run.error?.code === 'ETIMEDOUT', out: run.stdout.trim() };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('a FIFO at a recovery record path is refused without blocking; a record file resumes and a linked record is refused', { skip: process.platform !== 'linux' && 'FIFO and durable fsync require Linux' }, () => {
  const fifo = resumeWithRecord('fifo');
  assert.equal(fifo.timedOut, false, 'opening the record must not block on a FIFO');
  assert.equal(fifo.out, 'ERROR import_source_changed');
  assert.equal(resumeWithRecord('file').out, 'RESULT finalized', 'control: a regular record file resumes the recorded copy');
  assert.equal(resumeWithRecord('symlink').out, 'ERROR import_source_changed', 'control: a linked record is refused');
});

test('a recovery record that is a link is refused and never read through the link', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { root, storage, photo, config } = fixture(t), original = photo('raw/a.jpg');
  const selected = selectPhotos(storage, ['raw']), file = selected.files[0];
  const destination = storage.resolve('datasets', `link-record/${file.relativePath}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.copyFileSync(original, destination); fs.unlinkSync(original);
  const stat = fs.statSync(destination), crypto = require('node:crypto');
  const record = JSON.stringify({ byteSize: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, sourcePath: file.sourcePath, relativePath: file.relativePath, sha256: sha256('photo bytes') });
  const outside = path.join(root, 'outside-record.json'); fs.writeFileSync(outside, record);
  const dir = path.join(config.cacheMount, 'raw-photo-moves', 'link-record'); fs.mkdirSync(dir, { recursive: true });
  fs.symlinkSync(outside, path.join(dir, `${crypto.createHash('sha256').update(file.relativePath).digest('hex')}.json`));
  const openSync = fs.openSync, readFileSync = fs.readFileSync, cache = fs.realpathSync.native(config.cacheMount);
  let outsideReads = 0;
  t.after(() => { fs.openSync = openSync; fs.readFileSync = readFileSync; });
  const outsideCache = target => { try { const real = fs.realpathSync.native(String(target)); return real !== cache && !real.startsWith(cache + path.sep) && real === fs.realpathSync.native(outside); } catch { return false; } };
  fs.openSync = (target, ...rest) => { const fd = openSync(target, ...rest); if (outsideCache(target)) outsideReads++; return fd; };
  fs.readFileSync = (target, ...rest) => { if (typeof target === 'string' && outsideCache(target)) outsideReads++; return readFileSync(target, ...rest); };
  const dataset = { id: 'link-record', relativePath: 'link-record', status: 'finalizing', storageMode: 'managed' };
  const processing = { getDataset: () => dataset, finalizeDataset: () => { throw new Error('must not finalize'); } };
  await assert.rejects(copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selected, moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal), /import_source_changed/);
  assert.equal(outsideReads, 0, 'the linked record was never opened or read');
  assert.equal(readFileSync(outside, 'utf8'), record, 'the outside file is unchanged');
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

test('a photo picked at the import root brings the CSVs directly beside it, and nothing deeper', t => {
  const { storage, photo } = fixture(t);
  photo('a.jpg'); photo('points.csv', 'Name,Easting'); photo('raw/site/elsewhere.csv', 'Name,Easting'); photo('raw/site/b.jpg');
  const picked = selectPhotos(storage, ['a.jpg']);
  assert.deepEqual(picked.files.map(file => file.relativePath), ['a.jpg']);
  assert.deepEqual(picked.sources.map(file => file.relativePath), ['points.csv']);
  // Ordinary root entries count against the same visit budget: a crowded import root is refused, not swept unbounded.
  for (let index = 0; index < 30; index++) photo(`note-${index}.txt`, 'x');
  assert.throws(() => selectPhotos(storage, ['a.jpg'], 5), /import_selection_too_large/);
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
  const processing = fakeProcessing(dataset);
  await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify({ ...selectPhotos(storage, ['raw']), moveSources: true }) }, { storage, processing }, async () => {}, new AbortController().signal);
  const saved = processing.finalized;
  assert.deepEqual(saved.files.map(file => [file.relativePath, file.processingRole, file.hashState]), [['raw/a.jpg', 'image', 'pending'], ['raw/gcp/points.csv', 'gcp_source', 'verified']], 'a survey CSV is hashed before finalize');
  assert.equal(saved.files[1].sha256, sha256('Name\n'));
  assert.equal(fs.readFileSync(storage.resolve('datasets', 'gcp-one/raw/gcp/points.csv'), 'utf8'), 'Name\n');
});

test('the server browser lists CSVs so one can be picked on its own next to photos', t => {
  const { storage, photo } = fixture(t); photo('raw/a.jpg'); photo('raw/points.csv', 'Name'); photo('raw/notes.txt');
  assert.deepEqual(browsePhotos(storage, { relativePath: 'raw' }).entries.map(entry => [entry.name, entry.kind]), [['a.jpg', 'image'], ['points.csv', 'source']]);
  assert.deepEqual(selectPhotos(storage, ['raw/a.jpg', 'raw/points.csv']).sources.map(file => file.relativePath), ['raw/points.csv']);
});

// Hermes's probe at 949c0966 (reviews/pr878-949c0966-progress-evidence, progress-probe.cjs): 1, 50 and 100 of 100 moved all
// showed "Importing photos: 0 of 100 (0%)". Here the same three points run through the real move, the operation DTO and the text.
test('import progress from the real move reaches New task as photos moved: emitter, operation DTO, then the text', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t); for (let n = 0; n < 100; n++) photo(`raw/p${String(n).padStart(3, '0')}.jpg`, `photo ${n}`);
  const selected = selectPhotos(storage, ['raw']), payload = { ...selected, moveSources: true, rawPhotoCopy: true };
  const dataset = { id: 'progress-one', relativePath: 'progress-one', status: 'finalizing', storageMode: 'managed' };
  // The move reports at most every 2 s; a clock that jumps 2 s per read makes it report after every file.
  const realNow = Date.now; let clock = realNow(); Date.now = () => (clock += 2001); t.after(() => { Date.now = realNow; });
  const reported = [];
  await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify(payload) }, { storage, processing: fakeProcessing(dataset) }, async value => { reported.push(value); }, new AbortController().signal);
  Date.now = realNow;
  const { serverImportText } = await import('../workspace-task-upload.mjs');
  const shown = moved => serverImportText(ProcessingRepository.prototype.datasetOperation.call({}, { id: 'op', operation_type: 'import_adopt', status: 'leased', progress: reported[moved - 1], payload_json: JSON.stringify(payload), created_at: 'x', updated_at: 'x' }));
  const dto = ProcessingRepository.prototype.datasetOperation.call({}, { id: 'op', operation_type: 'import_adopt', status: 'leased', progress: 0, payload_json: JSON.stringify(payload), created_at: 'x', updated_at: 'x' });
  assert.equal(dto.source.kind, 'server_photos');
  assert.equal(dto.source.fileCount, selected.files.length + (selected.sources?.length || 0), 'the count is every moved file: photos plus survey CSVs');
  assert.deepEqual([1, 50, 100].map(shown), ['Importing photos: 1 of 100 (1%)', 'Importing photos: 50 of 100 (50%)', 'Importing photos: 100 of 100 (100%)']);
  // Photo checks come after the move: their reports stay at or above the move's final 95%, so the final count stays in
  // view, and the operation names that phase checking_photos.
  const checks = reported.slice(reported.lastIndexOf(0.95) + 1);
  assert.ok(checks.length >= 1, `photo checks reported: ${JSON.stringify(reported)}`);
  assert.ok(checks.every(value => value > 0.95 && value <= 1), `checks run 95-100%: ${JSON.stringify(checks)}`);
  const checking = ProcessingRepository.prototype.datasetOperation.call({}, { id: 'op', operation_type: 'import_adopt', status: 'leased', progress: checks.at(-1), payload_json: JSON.stringify(payload), created_at: 'x', updated_at: 'x' });
  assert.equal(checking.phase, 'checking_photos');
  assert.match(serverImportText(checking), /^Importing photos: 100 of 100 \(100%\) · Checking photos: \d+%$/);
  assert.equal(ProcessingRepository.prototype.datasetOperation.call({}, { id: 'op', operation_type: 'import_adopt', status: 'leased', progress: reported[49], payload_json: JSON.stringify(payload), created_at: 'x', updated_at: 'x' }).phase, 'copying_photos');
  assert.equal(serverImportText({ ...checking, status: 'succeeded', phase: 'succeeded', progress: 1 }), 'Photos imported: 100 of 100 (100%)');
});

test('at the normal 2 s cadence, the last moved file is still reported: the final count reaches the screen', { skip: process.platform !== 'linux' && 'durable directory fsync requires Linux' }, async t => {
  const { storage, photo } = fixture(t); for (let n = 0; n < 7; n++) photo(`raw/q${n}.jpg`, `photo ${n}`); photo('raw/survey/points.csv', 'Name,Easting');
  const selected = selectPhotos(storage, ['raw']), payload = { ...selected, moveSources: true, rawPhotoCopy: true };
  const dataset = { id: 'progress-two', relativePath: 'progress-two', status: 'finalizing', storageMode: 'managed' }, reported = [];
  await copyTaskPhotos({ dataset_id: dataset.id, payload_json: JSON.stringify(payload) }, { storage, processing: fakeProcessing(dataset) }, async value => { reported.push(value); }, new AbortController().signal);
  const { serverImportText } = await import('../workspace-task-upload.mjs');
  const move = reported.slice(0, reported.indexOf(0.95) + 1);
  assert.ok(move.length >= 2 && move.at(-1) === 0.95, `the move ends on its final count: ${JSON.stringify(reported)}`);
  const dto = ProcessingRepository.prototype.datasetOperation.call({}, { id: 'op', operation_type: 'import_adopt', status: 'leased', progress: move.at(-1), payload_json: JSON.stringify(payload), created_at: 'x', updated_at: 'x' });
  assert.equal(serverImportText(dto), 'Importing photos: 8 of 8 (100%)', 'seven photos and the survey CSV');
});

// Form closed after submit: Background work and the task row are the only views of a server import. Both use the moved
// count, the checks and the final count from the operation itself, and only a preparation operation of the dataset.
test('Background work and a waiting task row show the moved count, photo checks and final count of a server import', async () => {
  const vm = require('node:vm');
  const { serverImportText } = await import('../workspace-task-upload.mjs');
  const { operationPercent, operationPhaseLabel, preparationOperation } = await import('../workspace-operation-progress.mjs');
  const source = fs.readFileSync(path.join(__dirname, '..', 'workspace-projects.js'), 'utf8');
  const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
  const state = { datasets: [], operations: [] };
  const context = vm.createContext({ state, serverImportText, operationPercent, operationPhaseLabel, preparationOperation, OPERATION_ACTIVE: new Set(['queued', 'leased']),
    esc: (value) => String(value), dateTime: () => 'now' });
  vm.runInContext(`${slice('const serverPhotoCounts=', 'function backgroundMatches(')}\n${slice('function taskSourceNotice(', 'function patchTaskSourceNotices(')}\nthis.api={operationProgress,taskSourceNotice};`, context);
  const { operationProgress, taskSourceNotice } = context.api;
  const op = (fields) => ({ id: 'copy', datasetId: 'd', type: 'raw_photo_copy', createdAt: '2026-12-02T00:00:01Z', source: { kind: 'server_photos', fileCount: 101 }, ...fields });
  assert.equal(operationProgress(op({ status: 'leased', phase: 'copying_photos', progress: 0.05 + 0.9 * 40 / 101 })).counts, 'Importing photos: 40 of 101 (40%)');
  assert.equal(operationProgress(op({ status: 'leased', phase: 'checking_photos', progress: 0.975 })).counts, 'Importing photos: 101 of 101 (100%) · Checking photos: 50%');
  assert.equal(operationProgress(op({ status: 'succeeded', phase: 'succeeded', progress: 1 })).counts, 'Photos imported: 101 of 101 (100%)', 'the final count stays');
  assert.equal(operationProgress(op({ status: 'leased', phase: 'checking_photos', progress: 0.975 })).phase, 'checking photos', 'the phase stays beside the counts');
  assert.equal(operationProgress(op({ status: 'leased', phase: 'copying_photos', progress: 0.5, source: { kind: 'browser_upload' } })).counts, '', 'other sources show no count');
  // The row renders the counts beside the phase.
  assert.match(source, /<span>Phase: \$\{esc\(progress\.phase\)\}<\/span>\$\{progress\.counts\?`<span>\$\{esc\(progress\.counts\)\}<\/span>`:''\}/);
  // A finalized dataset whose photos are still checked keeps the task row; a newer reuse receipt or another kind of
  // operation for the same dataset is not the one shown.
  const task = { id: 't', datasetId: 'd', latestAttempt: { status: 'pending' } };
  state.datasets = [{ id: 'd', status: 'finalized', hashState: 'pending' }];
  state.operations = [op({ status: 'leased', phase: 'checking_photos', progress: 0.975 }),
    { id: 'reuse', datasetId: 'd', type: 'import_adopt', status: 'succeeded', progress: 1, createdAt: '2026-12-02T00:00:03Z', result: { reused: true } },
    { id: 'recovery', datasetId: 'd', type: 'lod_recovery', status: 'leased', progress: 0.1, createdAt: '2026-12-02T00:00:02Z' }];
  assert.match(taskSourceNotice(task), /Importing photos: 101 of 101 \(100%\) · Checking photos: 50%/);
  state.datasets = [{ id: 'd', status: 'finalized', hashState: 'verified' }];
  assert.equal(taskSourceNotice(task), '', 'checked photos: nothing left to wait on');
});
