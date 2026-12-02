// Benchmark a New task server import on one filesystem: time until the dataset is usable (finalized)
// and until every photo hash is verified, on synthetic photos.
//   node scripts/bench-server-import.mjs [--count 3000] [--mb 2] [--dir /tmp] [--drop-caches] [--old <taskPhotoImports.js>]
// --drop-caches (Linux, root) empties the page cache before each run so reads come from disk; if it cannot, the run
// fails before any timing instead of reporting a warm run as cold.
// --old runs an earlier copyTaskPhotos (for example one exported with git show into an older server
// folder) on the same number and size of photos first, for comparison.
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { StorageManager } = require('../server/storageManager');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { selectPhotos, copyTaskPhotos } = require('../server/taskPhotoImports');

const arg = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index > 0 ? process.argv[index + 1] : fallback; };
const count = Number(arg('count', 3000)), bytes = Math.round(Number(arg('mb', 2)) * 1024 * 1024), base = arg('dir', os.tmpdir());
const dropCaches = process.argv.includes('--drop-caches'), old = arg('old', null);
if (!Number.isInteger(count) || count < 1 || !Number.isInteger(bytes) || bytes < 64) throw new Error('invalid --count or --mb');

// root is created (and later removed) by the caller, so a failure anywhere in setup still cleans up.
function setup(root, label) {
  const config = { datasetsMount: path.join(root, 'datasets'), modelsMount: path.join(root, 'models'), cacheMount: path.join(root, 'cache'), trashMount: path.join(root, 'trash'), datasetImportMount: path.join(root, 'imports'), storageReserveBytes: 0, storageReservePercent: 0 };
  for (const dir of Object.values(config)) if (typeof dir === 'string') fs.mkdirSync(dir, { recursive: true });
  const filler = crypto.randomBytes(bytes);
  for (let index = 0; index < count; index++) {
    filler.writeUInt32BE(index, 0); // distinct content per photo
    const file = path.join(config.datasetImportMount, 'flight', `folder-${Math.floor(index / 500)}`, `DJI_${String(index).padStart(5, '0')}.JPG`);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, filler);
    if (dropCaches) { const fd = fs.openSync(file, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } // dirty pages are not dropped, so a cold run syncs its own fixture first
  }
  const storage = new StorageManager(config), database = openDatabase(':memory:'), processing = new ProcessingRepository(database);
  const project = processing.createProject({ displayName: 'Benchmark' }), selected = selectPhotos(storage, ['flight'], count + 1);
  const dataset = processing.createDataset({ projectId: project.id, displayName: `Benchmark ${label}`, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', status: 'finalizing' });
  const payload = { rawPhotoCopy: true, moveSources: true, files: selected.files, sources: selected.sources, byteSize: selected.byteSize };
  // Queue the import as the copy endpoint does and claim it like the worker, so finalize, hash and seal writes hold a real lease.
  const t = new Date().toISOString();
  database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt','bench',NULL,?,?,'queued',?,?,?)").run(crypto.randomUUID(), dataset.id, JSON.stringify(payload), t, t, t);
  const operation = processing.claimDatasetOperation('bench-worker');
  if (operation?.dataset_id !== dataset.id || operation.lease_owner !== 'bench-worker') throw new Error('benchmark operation was not claimed');
  return { storage, processing, dataset, selected, operation };
}
function drop() {
  if (!dropCaches) return;
  fs.writeFileSync('/proc/sys/vm/drop_caches', '3'); // throws (EACCES/EROFS/ENOENT) when the cache cannot be dropped
}
const seconds = (from, to) => (Number(to - from) / 1e9);
const report = (label, toUsable, toVerified) => console.log(`${label.padEnd(9)} ${dropCaches ? 'page cache dropped, ' : ''}usable after ${toUsable.toFixed(2)} s, verified after ${toVerified.toFixed(2)} s, ${(count * bytes / 1048576 / toVerified).toFixed(1)} MB/s over the import`);

console.log(`${count} photos x ${(bytes / 1048576).toFixed(2)} MiB = ${(count * bytes / 1073741824).toFixed(2)} GiB on ${base}${dropCaches ? ' (cold: requesting a page cache drop before each timed run)' : ' (page cache warm)'}`);

async function run(label, copy) {
  const root = fs.mkdtempSync(path.join(base, `bench-import-${label}-`));
  let timing;
  try {
    const target = setup(root, label), finalize = target.processing.finalizeDataset.bind(target.processing); let usable;
    target.processing.finalizeDataset = (...args) => { const result = finalize(...args); usable = process.hrtime.bigint(); return result; };
    drop();
    const started = process.hrtime.bigint(), result = await copy(target.operation, { processing: target.processing, storage: target.storage }, async () => {}, new AbortController().signal);
    const done = process.hrtime.bigint();
    // Report only a complete import: every selected photo recorded, verified and sealed into the manifest.
    const saved = target.processing.getDataset(target.dataset.id, true), files = saved?.files || [];
    const bytesSaved = files.reduce((sum, file) => sum + file.byteSize, 0), expected = target.selected.files.length + target.selected.sources.length;
    if (files.length !== expected || files.length !== count || bytesSaved !== count * bytes || saved.hashState !== 'verified'
      || !/^[a-f0-9]{64}$/.test(saved.manifestSha256 || '') || saved.manifestSha256 !== result.dataset.manifestSha256 || files.some(file => file.hashState !== 'verified'))
      throw new Error(`${label}: the import did not record, verify and seal every photo (${files.length}/${count} files, ${bytesSaved}/${count * bytes} bytes)`);
    timing = [seconds(started, usable), seconds(started, done)];
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  report(label, ...timing);
}
if (old) await run('before', require(path.resolve(old)).copyTaskPhotos);
await run('after', copyTaskPhotos);
