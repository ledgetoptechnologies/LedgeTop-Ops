'use strict';

// Raw-photo copies intentionally never use adoption: the mounted originals belong
// to the operator and must survive both successful imports and failed retries.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { safeRelativePath } = require('./processingSecurity');
const { jpegMetadata, readHead } = require('./storageManager');
const { parsePhotoExif } = require('./photoExif.mjs');
const { fsyncDirectory, fsyncDirectoryTree } = require('./durableFs');

const IMAGE = /\.(?:jpe?g|png|tiff?)$/i, CSV = /\.csv$/i;
// Survey exports ride along for GCP discovery as gcp_source files, which are never sent to the node.
const { MAX_SOURCE_BYTES } = require('./gcpImport');
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
function locate(storage, relative, allowRoot = false) {
  if (typeof relative !== 'string' || (!relative && !allowRoot) || (relative && (safeRelativePath(relative) !== relative || relative.includes('\\')))) fail('invalid_import_path');
  if (!storage.roots.dataset_import) fail('import_mount_unavailable');
  const root = fs.realpathSync.native(storage.roots.dataset_import);
  let current = root;
  for (const component of relative ? relative.split('/') : []) {
    current = path.join(current, component);
    if (fs.lstatSync(current).isSymbolicLink()) fail('invalid_import_path');
  }
  if (fs.realpathSync.native(current) !== current) fail('invalid_import_path');
  return current;
}
function browsePhotos(storage, { relativePath = '', offset = 0, limit = 100 } = {}) {
  if (!Number.isInteger(offset) || offset < 0 || offset > 100000 || !Number.isInteger(limit) || limit < 1 || limit > 100) fail('invalid_page');
  const absolute = locate(storage, relativePath, true);
  if (!fs.statSync(absolute).isDirectory()) fail('invalid_import_path');
  const names = [], directory = fs.opendirSync(absolute);
  try { for (let entry; (entry = directory.readSync());) { if (names.length >= 100000) fail('import_directory_too_large'); names.push(entry.name); } }
  finally { directory.closeSync(); }
  const entries = [];
  for (const name of names) {
    if (name.startsWith('.') || /[\u0000-\u001f]/.test(name)) continue;
    const stat = fs.lstatSync(path.join(absolute, name));
    if (stat.isSymbolicLink()) continue;
    const kind = stat.isDirectory() ? 'folder' : stat.isFile() && IMAGE.test(name) ? 'image' : stat.isFile() && CSV.test(name) ? 'source' : null;
    if (kind) entries.push({ name, relativePath: relativePath ? `${relativePath}/${name}` : name, kind, ...(kind === 'image' ? { byteSize: stat.size } : {}) });
  }
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  return { path: relativePath, parentPath: relativePath ? relativePath.split('/').slice(0, -1).join('/') : null, entries: entries.slice(offset, offset + limit), nextOffset: offset + limit < entries.length ? offset + limit : null };
}
function identity(stat) { return { byteSize: stat.size, dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs }; }
function sameIdentity(a, b) { return ['byteSize', 'dev', 'ino', 'mtimeMs', 'ctimeMs'].every(key => a[key] === b[key]); }
function selectPhotos(storage, paths, maxFiles = 20000, { checkSpace = true } = {}) {
  if (!Array.isArray(paths) || !paths.length || paths.length > maxFiles) fail('invalid_raw_selection');
  const files = new Map(), sources = new Map();
  let visited = 0, byteSize = 0;
  const deadline = Date.now() + 10000;
  function walk(relative, explicit = false, depth = 0, csvOnly = false) {
    if (++visited > maxFiles * 4 || depth > 64 || Date.now() >= deadline) fail('import_selection_too_large');
    const absolute = locate(storage, relative), stat = fs.lstatSync(absolute);
    if (stat.isDirectory()) {
      const directory = fs.opendirSync(absolute);
      try { for (let entry; (entry = directory.readSync());) {
        if (Date.now() >= deadline) fail('import_selection_too_large');
        if (entry.name.startsWith('.')) continue;
        walk(`${relative}/${entry.name}`, false, depth + 1, csvOnly);
      } } finally { directory.closeSync(); }
    } else if (stat.isFile() && IMAGE.test(relative)) {
      if (csvOnly || files.has(relative)) return;
      if (files.size + sources.size >= maxFiles) fail('import_selection_too_large');
      if (!Number.isSafeInteger(stat.size) || stat.size <= 0) fail('invalid_image_size');
      byteSize += stat.size;
      if (!Number.isSafeInteger(byteSize)) fail('import_selection_too_large');
      files.set(relative, { sourcePath: relative, relativePath: relative, ...identity(stat) });
    } else if (stat.isFile() && CSV.test(relative)) {
      if (sources.has(relative) || stat.size > MAX_SOURCE_BYTES) return;
      if (files.size + sources.size >= maxFiles) fail('import_selection_too_large');
      byteSize += stat.size;
      sources.set(relative, { sourcePath: relative, relativePath: relative, ...identity(stat) });
    } else if (explicit || !stat.isFile()) fail('invalid_raw_image');
  }
  const explicitPaths = [...new Set(paths)].sort();
  for (const relative of explicitPaths) walk(relative, true);
  // Photos picked one by one inside a folder still bring that folder's survey CSVs, at any depth, without its other photos.
  const folders = [...new Set(explicitPaths.filter(relative => IMAGE.test(relative)).map(relative => path.posix.dirname(relative)).filter(folder => folder && folder !== '.'))]
    .filter((folder, index, all) => !all.some(other => other !== folder && folder.startsWith(`${other}/`)) && !explicitPaths.some(selected => folder === selected || folder.startsWith(`${selected}/`)));
  for (const folder of folders) walk(folder, false, 0, true);
  if (!files.size) fail('no_raw_images');
  if (checkSpace) storage.requireSpace('datasets', byteSize);
  const selected = [...files.values()].sort((a, b) => a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0), counts = new Map();
  for (const file of selected) { const base = path.posix.basename(file.sourcePath).toLowerCase(); counts.set(base, (counts.get(base) || 0) + 1); }
  const names = new Set(counts.keys());
  selected.forEach((file, index) => {
    const base = path.posix.basename(file.sourcePath);
    if (counts.get(base.toLowerCase()) < 2) return;
    const extension = path.posix.extname(base), stem = base.slice(0, -extension.length);
    let suffix = 0, name;
    do { name = `${stem}--photo-${index + 1}${suffix ? `-${suffix}` : ''}${extension}`; suffix++; } while (names.has(name.toLowerCase()));
    names.add(name.toLowerCase());
    file.relativePath = file.sourcePath.slice(0, -base.length) + name;
  });
  return { files: selected, sources: [...sources.values()].sort((a, b) => a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0), byteSize };
}

async function previewPhotos(storage, paths, maxFiles = 20000) {
  const selected = selectPhotos(storage, paths, maxFiles, { checkSpace: false });
  // One walk answers both: where the photos are, and whether the selection holds the same photos twice.
  const duplicates = duplicatePhotos(paths, selected.files);
  const deadline = Date.now() + 10000, points = [];
  let scannedCount = 0, missingGpsCount = 0;
  // Read at most 2,048 bounded EXIF headers (512 MiB), never full image pixels.
  for (const file of selected.files) {
    if (scannedCount >= 2048 || Date.now() >= deadline) break;
    const source = locate(storage, file.sourcePath);
    if (!sameIdentity(file, identity(fs.statSync(source)))) fail('import_source_changed');
    let descriptor, gps;
    try {
      descriptor = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      if (!sameIdentity(file, identity(fs.fstatSync(descriptor))) || locate(storage, file.sourcePath) !== source) fail('import_source_changed');
      const bytes = Buffer.alloc(Math.min(file.byteSize, 256 * 1024));
      const length = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
      if (!sameIdentity(file, identity(fs.fstatSync(descriptor)))) fail('import_source_changed');
      gps = parsePhotoExif(bytes.subarray(0, length));
    } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
    scannedCount++;
    if (gps) points.push({ ...gps, name: path.posix.basename(file.sourcePath) });
    else missingGpsCount++;
    if (scannedCount % 32 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  return { duplicates, photoCount: selected.files.length, scannedCount, locatedCount: points.length, missingGpsCount, unscannedCount: selected.files.length - scannedCount, points, truncated: scannedCount < selected.files.length };
}

// The same photo twice in one selection (a folder that repeats others, as renamed copies): same byte size and modified
// time, which a file copy keeps. When one folder under a selected path repeats other folders, the two choices keep one
// side each, plus everything that is not repeated.
function duplicatePhotos(paths, files) {
  const groups = new Map();
  for (const file of files) { const key = `${file.byteSize}:${file.mtimeMs}`; groups.set(key, [...(groups.get(key) || []), file]); }
  const twins = new Map();
  let count = 0;
  for (const group of groups.values()) if (group.length > 1) { count += group.length - 1; for (const file of group) twins.set(file.sourcePath, group); }
  if (!count) return { count: 0, choices: [] };
  const roots = [...new Set(paths)].sort((a, b) => b.length - a.length);
  const folderOf = (file) => {
    const root = roots.find((candidate) => file.sourcePath === candidate || file.sourcePath.startsWith(`${candidate}/`));
    const rest = file.sourcePath.slice(root.length + 1), child = rest.includes('/') ? rest.split('/')[0] : '';
    return child ? `${root}/${child}` : root;
  };
  const folders = new Map();
  for (const file of files) { const folder = folderOf(file); folders.set(folder, [...(folders.get(folder) || []), file]); }
  const repeated = [...folders].filter(([folder, list]) => !roots.includes(folder) && list.every((file) => twins.has(file.sourcePath)))
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  if (!repeated.length) return { count, choices: [] };
  const [one, list] = repeated[0], others = new Set();
  for (const file of list) for (const twin of twins.get(file.sourcePath)) if (folderOf(twin) !== one) others.add(folderOf(twin));
  if (!others.size || [...others].some((folder) => roots.includes(folder))) return { count, choices: [] };
  const rest = [...folders.keys()].filter((folder) => folder !== one && !others.has(folder)).sort();
  const name = (folder) => path.posix.basename(folder);
  return { count, repeated: name(one), choices: [
    { label: name(one), paths: [one, ...rest] },
    { label: others.size === 1 ? name([...others][0]) : `The other ${others.size} folders`, folders: [...others].sort().map(name), paths: [...[...others].sort(), ...rest] },
  ] };
}

// A finalized dataset in the project whose recorded copy holds exactly these photos (same paths, sizes and modified
// times): New task uses it again instead of copying the same folder a second time.
function earlierCopy(processing, projectId, files) {
  const wanted = new Map(files.map((file) => [file.sourcePath, file]));
  const rows = processing.database.prepare(`SELECT operations.id,operations.dataset_id,operations.payload_json FROM dataset_operations operations
    JOIN datasets ON datasets.id=operations.dataset_id WHERE datasets.project_id=? AND datasets.status='finalized' AND operations.status='succeeded'
    AND json_extract(operations.payload_json,'$.rawPhotoCopy')=1 AND json_array_length(operations.payload_json,'$.files')=?
    ORDER BY operations.created_at DESC`).all(projectId, files.length);
  for (const row of rows) {
    const recorded = JSON.parse(row.payload_json).files || [];
    if (recorded.every((file) => { const now = wanted.get(file.sourcePath); return now && now.byteSize === file.byteSize && now.mtimeMs === file.mtimeMs; }))
      return { operationId: row.id, datasetId: row.dataset_id };
  }
  return null;
}

function mountTaskPhotoImports(router, { processing, storage, authorize, mutate, subjectReceipt, config }) {
  router.post('/api/v1/dataset-imports/photo-preview', authorize('viewer.datasets.import'), async (req, res) => {
    try {
      if (Object.keys(req.body || {}).some(key => key !== 'paths')) fail('invalid_raw_selection');
      res.json(await previewPhotos(storage, req.body?.paths, config.uploadMaxFiles || 20000));
    } catch (error) { res.status(400).json({ code: error.code || 'photo_preview_failed', error: 'Photo locations could not be inspected.' }); }
  });
  router.post('/api/v1/dataset-imports/duplicates', authorize('viewer.datasets.import'), (req, res) => {
    try {
      if (Object.keys(req.body || {}).some(key => key !== 'paths')) fail('invalid_raw_selection');
      res.json(duplicatePhotos(req.body.paths, selectPhotos(storage, req.body?.paths, config.uploadMaxFiles || 20000, { checkSpace: false }).files));
    } catch (error) { res.status(error.code === 'import_mount_unavailable' ? 503 : 400).json({ code: error.code || 'duplicate_check_failed', error: 'The selection could not be checked.' }); }
  });
  router.get('/api/v1/dataset-imports/browse', authorize('viewer.datasets.import'), (req, res) => {
    try { res.json(browsePhotos(storage, { relativePath: req.query.path || '', offset: Number(req.query.offset || 0), limit: Number(req.query.limit || 100) })); }
    catch (error) { res.status(error.code === 'import_mount_unavailable' ? 503 : 400).json({ code: error.code || 'import_path_unavailable', error: 'The import folder is unavailable.' }); }
  });
  router.post('/api/v1/dataset-imports/copy', authorize('viewer.datasets.import'), mutate, (req, res) => {
    try {
      const body = req.body || {}, project = processing.getProject(body.projectId);
      if (!project || project.status !== 'active') fail('invalid_project');
      if (Object.keys(body).some(key => !['projectId', 'displayName', 'paths'].includes(key)) || typeof body.displayName !== 'string' || !body.displayName.trim() || body.displayName.length > 240) fail('invalid_raw_import');
      const selected = selectPhotos(storage, body.paths, config.uploadMaxFiles || 20000, { checkSpace: false });
      const result = processing.transaction(() => {
        const earlier = earlierCopy(processing, project.id, selected.files);
        if (earlier) {
          processing.attachSubjectOperationReceipt(subjectReceipt(req), earlier.operationId);
          processing.insertAudit({ actorId: req.actorId, action: 'dataset_operation.raw_copy_reused', entityType: 'dataset', entityId: earlier.datasetId, details: { operationId: earlier.operationId, fileCount: selected.files.length } });
          return { dataset: processing.getDataset(earlier.datasetId), operation: processing.getDatasetOperation(earlier.operationId), reused: true };
        }
        storage.requireSpace('datasets', selected.byteSize);
        const id = crypto.randomUUID(), datasetId = crypto.randomUUID(), timestamp = new Date().toISOString();
        const dataset = processing.createDataset({ id: datasetId, projectId: project.id, displayName: body.displayName.trim(), uniqueName: true, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', relativePath: datasetId, status: 'finalizing', createdBy: req.actorId, metadata: { rawPhotoCopy: true, originalsPreserved: true, ...(selected.sources.length ? { gcpSourceCount: selected.sources.length } : {}) } });
        // Each photo's dataset file id is chosen here, so a retried finalize keeps the same ids.
        const payload = { rawPhotoCopy: true, request: { projectId: project.id }, files: selected.files.map((file) => ({ ...file, id: crypto.randomUUID() })), sources: selected.sources.map((file) => ({ ...file, id: crypto.randomUUID() })), byteSize: selected.byteSize };
        processing.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt',?,?,?,?,'queued',?,?,?)").run(id, req.actorId, req.adminPrincipal?.id || null, datasetId, JSON.stringify(payload), timestamp, timestamp, timestamp);
        processing.attachSubjectOperationReceipt(subjectReceipt(req), id);
        processing.insertAudit({ actorId: req.actorId, action: 'dataset_operation.raw_copy_enqueued', entityType: 'dataset_operation', entityId: id, details: { datasetId, fileCount: selected.files.length } });
        return { dataset, operation: processing.getDatasetOperation(id) };
      });
      res.status(202).set('Location', `/api/v1/operations/${result.operation.id}`).set('Retry-After', '2').json(result);
    } catch (error) { res.status(error.code === 'dataset_name_conflict' ? 409 : 400).json({ code: error.code || 'raw_import_failed', error: error.code || 'Raw images could not be selected.' }); }
  });
}

async function copyTaskPhotos(operation, { processing, storage }, updateProgress, signal) {
  const payload = JSON.parse(operation.payload_json), dataset = processing.getDataset(operation.dataset_id, true);
  if (dataset?.status === 'finalized') return { dataset };
  if (!dataset || dataset.status !== 'finalizing' || dataset.storageMode !== 'managed') fail('dataset_unavailable');
  storage.requireSpace('datasets', payload.byteSize);
  const files = [], copies = [...payload.files, ...(payload.sources || []).map(file => ({ ...file, role: 'gcp_source' }))];
  for (let index = 0; index < copies.length; index++) {
    if (signal?.aborted) fail('operation_lease_lost');
    const file = copies[index], source = locate(storage, file.sourcePath);
    const destination = storage.resolve('datasets', `${dataset.relativePath}/${file.relativePath}`), temp = `${destination}.${crypto.randomUUID()}.raw-copy-incomplete`;
    const handle = await fs.promises.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      if (locate(storage, file.sourcePath) !== source || !sameIdentity(file, identity(await handle.stat())) || !sameIdentity(file, identity(fs.statSync(source)))) fail('import_source_changed');
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      const hash = crypto.createHash('sha256');
      const digest = new Transform({ transform(chunk, encoding, done) { hash.update(chunk); done(null, chunk); } });
      await pipeline(handle.createReadStream({ autoClose: false }), digest, fs.createWriteStream(temp, { flags: 'w' }), { signal });
      if (!sameIdentity(file, identity(await handle.stat())) || locate(storage, file.sourcePath) !== source || !sameIdentity(file, identity(fs.statSync(source)))) fail('import_source_changed');
      const copied = fs.statSync(temp);
      if (copied.size !== file.byteSize) fail('import_source_changed');
      await updateProgress(0.05 + 0.9 * index / copies.length);
      fs.renameSync(temp, destination);
      files.push({ id: crypto.randomUUID(), relativePath: file.relativePath, byteSize: file.byteSize, sha256: hash.digest('hex'), processingRole: file.role || 'image', metadata: file.role ? { sourcePath: file.sourcePath } : { ...jpegMetadata(readHead(destination)), sourcePath: file.sourcePath } });
    } finally { await handle.close(); if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    await updateProgress(0.05 + 0.9 * (index + 1) / copies.length);
  }
  fsyncDirectoryTree(storage.resolve('datasets', dataset.relativePath), { code: 'import_durability_failed' });
  fsyncDirectory(storage.roots.datasets, { code: 'import_durability_failed' });
  await updateProgress(0.99);
  const manifestHash = crypto.createHash('sha256').update(JSON.stringify(files.map(({ relativePath, byteSize, sha256 }) => ({ relativePath, byteSize, sha256 })))).digest('hex');
  return { dataset: processing.finalizeDataset(dataset.id, files, manifestHash) };
}
module.exports = { browsePhotos, selectPhotos, previewPhotos, mountTaskPhotoImports, copyTaskPhotos, locate, duplicatePhotos };
