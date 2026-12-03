'use strict';

// Server photo imports move the selected photos out of the import folder into the
// dataset store, so the Viewer holds the only copy.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { safeRelativePath } = require('./processingSecurity');
const { jpegMetadata } = require('./storageManager');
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
// csvOnly: only the survey CSVs under the given folders (no photos needed or taken), for the recorded folders of a saved copy.
function selectPhotos(storage, paths, maxFiles = 20000, { checkSpace = true, csvOnly = false } = {}) {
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
  const walkSelected = (relative, ...rest) => {
    try { walk(relative, ...rest); }
    catch (error) {
      // A selected file or folder that vanished while the import root is still there is a settled source change;
      // a missing root, mount or any other fault keeps its own code.
      if (error.code !== 'ENOENT') throw error;
      let rootPresent = false;
      try { rootPresent = fs.statSync(fs.realpathSync.native(storage.roots.dataset_import)).isDirectory(); } catch { /* root fault: keep ENOENT */ }
      if (rootPresent) fail('import_source_changed');
      throw error;
    }
  };
  for (const relative of explicitPaths) walkSelected(relative, true, 0, csvOnly);
  if (csvOnly) return { files: [], sources: [...sources.values()].sort((a, b) => a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0), byteSize };
  // Photos picked one by one inside a folder still bring that folder's survey CSVs, at any depth, without its other photos.
  const folders = [...new Set(explicitPaths.filter(relative => IMAGE.test(relative)).map(relative => path.posix.dirname(relative)).filter(folder => folder && folder !== '.'))]
    .filter((folder, index, all) => !all.some(other => other !== folder && folder.startsWith(`${other}/`)) && !explicitPaths.some(selected => folder === selected || folder.startsWith(`${selected}/`)));
  for (const folder of folders) walkSelected(folder, false, 0, true);
  // A photo picked at the import root brings only the CSVs lying directly beside it, never a sweep of the whole mount.
  if (explicitPaths.some(relative => IMAGE.test(relative) && !relative.includes('/'))) {
    const root = fs.opendirSync(locate(storage, '', true));
    // Every root entry counts against the same visit and time budget as a walk, not only the CSVs.
    try { for (let entry; (entry = root.readSync());) {
      if (++visited > maxFiles * 4 || Date.now() >= deadline) fail('import_selection_too_large');
      if (entry.isFile() && !entry.name.startsWith('.') && CSV.test(entry.name)) walkSelected(entry.name, false, 0, true);
    } }
    finally { root.closeSync(); }
  }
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
  const choices = [
    { label: name(one), paths: [one, ...rest] },
    { label: others.size === 1 ? name([...others][0]) : `The other ${others.size} folders`, folders: [...others].sort().map(name), paths: [...[...others].sort(), ...rest] },
  ];
  // A side is offered only if it keeps a copy of every distinct photo; otherwise Use all photos is the only answer.
  const keepsEveryPhoto = (choice) => [...groups.values()].every((group) => group.some((file) => choice.paths.includes(folderOf(file))));
  return choices.every(keepsEveryPhoto) ? { count, repeated: name(one), choices } : { count, choices: [] };
}

// A finalized dataset in the project whose recorded copy holds exactly these photos (same paths, sizes and modified
// times): New task uses it again instead of copying the same photos a second time. Survey CSVs of this selection that the
// earlier copy lacks, or that changed since, are returned with it: the reuse records them so they are found and imported
// from the import mount (never dropped, never a reason to recopy the photos).
function earlierCopy(processing, projectId, files, sources = []) {
  const wanted = new Map(files.map((file) => [file.sourcePath, file]));
  const rows = processing.database.prepare(`SELECT operations.id,operations.dataset_id,operations.payload_json FROM dataset_operations operations
    JOIN datasets ON datasets.id=operations.dataset_id WHERE datasets.project_id=? AND datasets.status='finalized' AND operations.status='succeeded'
    AND json_extract(operations.payload_json,'$.rawPhotoCopy')=1 AND json_array_length(operations.payload_json,'$.files')=?
    ORDER BY operations.created_at DESC`).all(projectId, files.length);
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json), recorded = payload.files || [], recordedSources = new Map((payload.sources || []).map((file) => [file.sourcePath, file]));
    const same = (a, b) => a && b && a.byteSize === b.byteSize && a.mtimeMs === b.mtimeMs;
    // The photos decide reuse; survey CSVs that are new or changed since are returned so they are captured, not recopied.
    if (recorded.every((file) => same(wanted.get(file.sourcePath), file)))
      return { operationId: row.id, datasetId: row.dataset_id, sources: sources.filter((file) => !same(recordedSources.get(file.sourcePath), file)) };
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
      const selected = selectPhotos(storage, body.paths, config.uploadMaxFiles || 20000, { checkSpace: false }); // a move needs no extra space
      const result = processing.transaction(() => {
        const earlier = earlierCopy(processing, project.id, selected.files, selected.sources);
        if (earlier) {
          // The requester gets its own finished record of the reuse (no copy): the earlier copy's operation, history and
          // results stay with its owner, and an exact replay, even after the receipt's stored reply is pruned, finds this one.
          const id = crypto.randomUUID(), timestamp = new Date().toISOString();
          processing.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,progress,result_json,available_at,created_at,updated_at,completed_at) VALUES (?,'import_adopt',?,?,?,?,'succeeded',1,?,?,?,?,?)")
            .run(id, req.actorId, req.adminPrincipal?.id || null, earlier.datasetId, JSON.stringify({ reusedCopy: true, request: { projectId: project.id }, sources: earlier.sources }), JSON.stringify({ datasetId: earlier.datasetId, reused: true }), timestamp, timestamp, timestamp, timestamp);
          processing.attachSubjectOperationReceipt(subjectReceipt(req), id);
          processing.insertAudit({ actorId: req.actorId, action: 'dataset_operation.raw_copy_reused', entityType: 'dataset', entityId: earlier.datasetId, details: { operationId: id, reusedOperationId: earlier.operationId, fileCount: selected.files.length } });
          // The reply names the dataset by id only: it is stored for exact replay, which checks import but not dataset read.
          return { dataset: { id: earlier.datasetId }, operation: processing.getDatasetOperation(id), reused: true };
        }
        const id = crypto.randomUUID(), datasetId = crypto.randomUUID(), timestamp = new Date().toISOString();
        const dataset = processing.createDataset({ id: datasetId, projectId: project.id, displayName: body.displayName.trim(), uniqueName: true, sourceType: 'server_import', storageMode: 'managed', rootKey: 'datasets', relativePath: datasetId, status: 'finalizing', createdBy: req.actorId, metadata: { rawPhotoCopy: true, ...(selected.sources.length ? { gcpSourceCount: selected.sources.length } : {}) } });
        // Each photo's dataset file id is chosen here, so a retried finalize keeps the same ids.
        const payload = { rawPhotoCopy: true, moveSources: true, newTaskSource: true, request: { projectId: project.id }, files: selected.files.map((file) => ({ ...file, id: crypto.randomUUID() })), sources: selected.sources.map((file) => ({ ...file, id: crypto.randomUUID() })), byteSize: selected.byteSize };
        processing.database.prepare("INSERT INTO dataset_operations(id,operation_type,subject,session_id,dataset_id,payload_json,status,available_at,created_at,updated_at) VALUES (?,'import_adopt',?,?,?,?,'queued',?,?,?)").run(id, req.actorId, req.adminPrincipal?.id || null, datasetId, JSON.stringify(payload), timestamp, timestamp, timestamp);
        processing.attachSubjectOperationReceipt(subjectReceipt(req), id);
        processing.insertAudit({ actorId: req.actorId, action: 'dataset_operation.raw_copy_enqueued', entityType: 'dataset_operation', entityId: id, details: { datasetId, fileCount: selected.files.length } });
        return { dataset, operation: processing.getDatasetOperation(id) };
      });
      res.status(202).set('Location', `/api/v1/operations/${result.operation.id}`).set('Retry-After', '2').json(result);
    } catch (error) { res.status(error.code === 'dataset_name_conflict' ? 409 : 400).json({ code: error.code || 'raw_import_failed', error: error.code || 'Raw images could not be selected.' }); }
  });
}

// A moved photo keeps its inode, size and mtime (rename only changes ctime).
function sameMovedFile(file, stat) { return ['byteSize', 'dev', 'ino', 'mtimeMs'].every(key => file[key] === identity(stat)[key]); }
async function sha256File(target, signal) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(target), new Transform({ transform(chunk, encoding, done) { hash.update(chunk); done(); } }), { signal });
  return hash.digest('hex');
}
function locateOptional(storage, relative) {
  try { return locate(storage, relative); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
// Evidence of a verified cross-filesystem copy, written durably before its source is removed,
// so a retry after that removal can accept the copy (its inode differs from the source's).
function evidencePath(evidenceDir, file) { return path.join(evidenceDir, `${crypto.createHash('sha256').update(file.relativePath).digest('hex')}.json`); }
// Read without following a link and with a size bound: a record is a small regular file inside the cache.
function readEvidence(target) {
  let fd;
  // Non-blocking so a FIFO at the record path cannot stall the open before the regular-file check below.
  try { fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); }
  catch (error) { if (error.code === 'ENOENT') return null; if (error.code === 'ELOOP') fail('import_source_changed'); throw error; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024) fail('import_source_changed');
    const bytes = Buffer.alloc(stat.size), length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    return JSON.parse(bytes.subarray(0, length).toString('utf8'));
  } finally { fs.closeSync(fd); }
}
// fsync dir and every parent up to and including root, so newly created folders survive a crash.
// The walk is bounded by the canonical root (a configured root may be a symlink); a dir outside it is refused.
function syncUpTo(dir, root) {
  const stop = fs.realpathSync.native(root), inside = path.relative(stop, dir);
  if (inside.startsWith('..') || path.isAbsolute(inside)) throw Object.assign(new Error('durability walk is outside its storage root'), { code: 'import_durability_failed' });
  for (let current = dir; ; current = path.dirname(current)) {
    fsyncDirectory(current, { code: 'import_durability_failed' });
    if (current === stop) return;
  }
}
// Like syncUpTo for the import side, where emptied folders are gone. Only a folder that is
// really absent is skipped; any other fault while opening or syncing one fails the import.
function syncExistingUpTo(dir, root) {
  const stop = fs.realpathSync.native(root), inside = path.relative(stop, dir);
  if (inside.startsWith('..') || path.isAbsolute(inside)) throw Object.assign(new Error('durability walk is outside its storage root'), { code: 'import_durability_failed' });
  for (let current = dir; ; current = path.dirname(current)) {
    try { fsyncDirectory(current, { code: 'import_durability_failed' }); }
    catch (error) { if (error.cause?.code !== 'ENOENT' || current === stop) throw error; }
    if (current === stop) return;
  }
}
function writeEvidence(target, evidence, root) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = `${target}.${crypto.randomUUID()}.tmp`, fd = fs.openSync(temp, 'wx');
  try { fs.writeSync(fd, JSON.stringify(evidence)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, target);
  syncUpTo(path.dirname(target), root);
}
// Same filesystem: an atomic rename, no second copy, hashed after finalize (returns null). Otherwise copy,
// make the copy durable and record it, then remove the source (returns the verified sha256).
async function moveIntoDataset(storage, file, destination, signal, evidenceDir) {
  const source = locateOptional(storage, file.sourcePath), evidenceFile = evidencePath(evidenceDir, file);
  if (!source) {
    // A retry after this file already moved: accept only the exact file that was moved or the recorded copy.
    if (!fs.existsSync(destination)) fail('import_source_changed');
    const stat = fs.lstatSync(destination);
    if (sameMovedFile(file, stat)) return null; // hashed after finalize
    const evidence = readEvidence(evidenceFile);
    if (!evidence || evidence.sourcePath !== file.sourcePath || evidence.relativePath !== file.relativePath || !sameMovedFile(evidence, stat)) fail('import_source_changed');
    const sha256 = await sha256File(destination, signal);
    if (sha256 !== evidence.sha256) fail('import_source_changed');
    return sha256;
  }
  if (!sameIdentity(file, identity(fs.lstatSync(source)))) fail('import_source_changed');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.rmSync(destination, { force: true }); // an earlier attempt's copy, never the source itself
  try {
    fs.renameSync(source, destination);
    if (!sameMovedFile(file, fs.lstatSync(destination))) fail('import_source_changed');
    return null; // hashed after finalize
  } catch (error) { if (error.code !== 'EXDEV') throw error; }
  storage.requireSpace('datasets', file.byteSize); // the move became a copy, which needs room
  const temp = `${destination}.${crypto.randomUUID()}.raw-copy-incomplete`;
  const handle = await fs.promises.open(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!sameIdentity(file, identity(await handle.stat()))) fail('import_source_changed');
    const hash = crypto.createHash('sha256');
    const digest = new Transform({ transform(chunk, encoding, done) { hash.update(chunk); done(null, chunk); } });
    await pipeline(handle.createReadStream({ autoClose: false }), digest, fs.createWriteStream(temp, { flags: 'wx', flush: true }), { signal });
    const sha256 = hash.digest('hex');
    if (!sameIdentity(file, identity(await handle.stat())) || fs.statSync(temp).size !== file.byteSize) fail('import_source_changed');
    fs.renameSync(temp, destination);
    syncUpTo(path.dirname(destination), storage.roots.datasets);
    if (await sha256File(destination, signal) !== sha256) fail('import_copy_mismatch');
    writeEvidence(evidenceFile, { ...identity(fs.lstatSync(destination)), sourcePath: file.sourcePath, relativePath: file.relativePath, sha256 }, storage.roots.cache);
    if (locate(storage, file.sourcePath) !== source || !sameIdentity(file, identity(fs.lstatSync(source)))) fail('import_source_changed');
    fs.unlinkSync(source);
    return sha256;
  } finally { await handle.close(); fs.rmSync(temp, { force: true }); }
}
// Remove folders the import emptied, up to (never including) the import root.
function removeEmptiedFolders(storage, files) {
  const root = fs.realpathSync.native(storage.roots.dataset_import);
  const folders = new Set(files.map(file => path.posix.dirname(file.sourcePath)).filter(folder => folder !== '.'));
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    for (let current = folder; current && current !== '.'; current = path.posix.dirname(current)) {
      try { fs.rmdirSync(path.join(root, ...current.split('/'))); }
      catch (error) { if (error.code === 'ENOENT') continue; if (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') break; throw error; }
    }
  }
}

// The recovery-evidence folder, resolved inside the canonical cache root; a linked component that
// leads out of it, or a linked evidence folder itself, is refused before anything is read, written or removed.
function evidenceFolder(storage, dataset) {
  const dir = storage.resolve('cache', `raw-photo-moves/${dataset.relativePath}`);
  try { if (fs.lstatSync(dir).isSymbolicLink()) fail('invalid_storage_location'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return dir;
}
// Bounded parallel reads after the moves; the counts stay small so a NAS is not flooded.
const HEAD_READS = 4, HASH_READS = 3, HASH_BATCH_FILES = 200, HASH_BATCH_MS = 2000, PROGRESS_MS = 2000;
async function pooled(items, size, run) {
  // The first failure stops new work and is rethrown only after every running read has settled.
  let next = 0, failure = null;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (!failure && next < items.length) { const index = next++; try { await run(items[index], index); } catch (error) { failure ??= { error }; } }
  }));
  if (failure) throw failure.error;
}
async function readHeadAsync(target, maxBytes = 256 * 1024) {
  const handle = await fs.promises.open(target, 'r');
  try { const buffer = Buffer.alloc(maxBytes), { bytesRead } = await handle.read(buffer, 0, maxBytes, 0); return buffer.subarray(0, bytesRead); }
  finally { await handle.close(); }
}
function sameHashedFile(identity, stat) { return stat.isFile() && stat.size === identity.byteSize && stat.ino === identity.ino && stat.mtimeMs === identity.mtimeMs; }
// One full read of a moved photo, pinned to the identity recorded at the move (size, inode, mtime; the device
// number is not compared because a remount may renumber it). A changed, missing or linked file is 'failed'.
// Input identity (managed storage only): after the move, a photo is identified by its byte size, inode and mtime in
// milliseconds, recorded at finalize. The deferred hash and the GCP image route accept a file only while all three match.
// Limits: this assumes nothing but the Viewer writes under the managed datasets root, and a write that keeps the size
// and restores the mtime is not detected until the full hash (deferred pass, processing upload, originals ZIP) reads it.
// The device number is not compared, so a remount does not fail every row; a cross-filesystem copy (EXDEV) is hashed
// while copying and needs no identity.
async function hashMovedFile(storage, dataset, row, signal) {
  const failed = { id: row.id, hashState: 'failed' }, identity = row.metadata?.identity;
  if (!identity || identity.byteSize !== row.byteSize) return failed;
  let handle;
  try {
    handle = await fs.promises.open(storage.resolve('datasets', `${dataset.relativePath}/${row.relativePath}`, { mustExist: true }), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (error) { if (['ENOENT', 'ELOOP', 'invalid_storage_location'].includes(error.code)) return failed; throw error; }
  try {
    if (!sameHashedFile(identity, await handle.stat())) return failed;
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, highWaterMark: 1024 * 1024, signal })) { hash.update(chunk); bytes += chunk.length; }
    if (bytes !== identity.byteSize || !sameHashedFile(identity, await handle.stat())) return failed;
    return { id: row.id, hashState: 'verified', sha256: hash.digest('hex') };
  } finally { await handle.close(); }
}
const manifestOf = (moves, hashes) => crypto.createHash('sha256').update(JSON.stringify(moves.map(({ relativePath, byteSize }) => ({ relativePath, byteSize, sha256: hashes.get(relativePath) })))).digest('hex');
// Hash every pending row once, record results in batches, then store the manifest (same order and shape as
// before: the payload's photos, then its sources). A failed row fails the operation; the dataset stays blocked.
// Photo checks follow the move: above 95% of the operation (95% itself is the move's final count), phase checking_photos.
async function finishHashes(processing, storage, dataset, moves, rows, updateProgress, signal, lease) {
  const total = rows.length, hashes = new Map(rows.filter(row => row.hashState === 'verified').map(row => [row.relativePath, row.sha256]));
  const pending = rows.filter(row => row.hashState === 'pending'), batch = [];
  let failed = rows.some(row => row.hashState === 'failed'), lastFlush = Date.now(), lastProgress = 0;
  const flush = () => { if (batch.length) processing.recordDatasetFileHashes(dataset.id, batch.splice(0), lease); lastFlush = Date.now(); };
  try {
    if (!failed) await pooled(pending, HASH_READS, async (row) => {
      if (signal?.aborted) fail('operation_lease_lost');
      const result = await hashMovedFile(storage, dataset, row, signal);
      batch.push(result);
      if (result.hashState === 'verified') hashes.set(row.relativePath, result.sha256); else failed = true;
      if (batch.length >= HASH_BATCH_FILES || Date.now() - lastFlush >= HASH_BATCH_MS) flush();
      if (Date.now() - lastProgress >= PROGRESS_MS) { lastProgress = Date.now(); await updateProgress(0.95 + 0.05 * hashes.size / total); }
    });
  } finally { if (!signal?.aborted) flush(); }
  if (failed) fail('dataset_hash_failed');
  return processing.completeDatasetHashes(dataset.id, manifestOf(moves, hashes), lease);
}
// The claim this worker holds: operation, dataset, owner and claim generation. Every finalize, hash and seal write checks it.
const operationLease = (operation) => ({ operationId: operation.id, datasetId: operation.dataset_id, owner: operation.lease_owner, attempt: operation.attempt_count });
const importMoves = (payload) => [...payload.files, ...(payload.sources || []).map(file => ({ ...file, role: 'gcp_source' }))];
async function copyTaskPhotos(operation, { processing, storage }, updateProgress, signal) {
  const payload = JSON.parse(operation.payload_json), dataset = processing.getDataset(operation.dataset_id, true);
  if (dataset?.status === 'finalized') {
    fs.rmSync(evidenceFolder(storage, dataset), { recursive: true, force: true });
    // A retry after a crash while hashing resumes with the rows that are still pending.
    if (!dataset.hashState || dataset.hashState === 'verified') return { dataset };
    return { dataset: await finishHashes(processing, storage, dataset, importMoves(payload), dataset.files, updateProgress, signal, operationLease(operation)) };
  }
  if (!dataset || dataset.status !== 'finalizing' || dataset.storageMode !== 'managed') fail('dataset_unavailable');
  // Queued before imports moved their sources: those were promised a copy, so refuse instead of moving.
  if (payload.moveSources !== true) fail('raw_copy_predates_move');
  const evidenceDir = evidenceFolder(storage, dataset);
  // Every durability barrier this import needs must work before the first photo moves.
  for (const root of [storage.roots.datasets, storage.roots.cache, storage.roots.dataset_import]) fsyncDirectory(fs.realpathSync.native(root), { code: 'import_durability_failed' });
  // Survey CSVs move with the photos, so the import folder keeps nothing that was imported.
  const files = [], moves = importMoves(payload);
  let lastProgress = 0;
  for (let index = 0; index < moves.length; index++) {
    if (signal?.aborted) fail('operation_lease_lost');
    const file = moves[index], destination = storage.resolve('datasets', `${dataset.relativePath}/${file.relativePath}`);
    let sha256 = await moveIntoDataset(storage, file, destination, signal, evidenceDir);
    const identity = { byteSize: file.byteSize, dev: file.dev, ino: file.ino, mtimeMs: file.mtimeMs };
    // Survey CSVs (small) are hashed now, so GCP discovery never meets a pending source.
    if (!sha256 && file.role) {
      const result = await hashMovedFile(storage, dataset, { id: null, relativePath: file.relativePath, byteSize: file.byteSize, metadata: { identity } }, signal);
      if (result.hashState !== 'verified') fail('import_source_changed');
      sha256 = result.sha256;
    }
    files.push({ id: file.id || crypto.randomUUID(), relativePath: file.relativePath, byteSize: file.byteSize, sha256, hashState: sha256 ? 'verified' : 'pending', processingRole: file.role || 'image', destination,
      metadata: { sourcePath: file.sourcePath, ...(sha256 ? {} : { identity }) } });
    // The move phase runs from 5% to 95% over every moved file (photos and survey CSVs), the same count New task shows.
    if (Date.now() - lastProgress >= PROGRESS_MS) { lastProgress = Date.now(); await updateProgress(Math.min(0.95, 0.05 + 0.9 * (index + 1) / moves.length)); }
  }
  // The last file's count is always reported, whatever the throttle skipped, before indexing and photo checks begin.
  if (moves.length) await updateProgress(0.95);
  // GPS is needed as soon as the dataset is usable (the GCP editor ranks photos by it): the one deliberate extra read is this 256 KiB head.
  await pooled(files.filter(file => file.processingRole === 'image'), HEAD_READS, async (file) => { file.metadata = { ...jpegMetadata(await readHeadAsync(file.destination)), ...file.metadata }; });
  fsyncDirectoryTree(storage.resolve('datasets', dataset.relativePath), { code: 'import_durability_failed' });
  fsyncDirectory(fs.realpathSync.native(storage.roots.datasets), { code: 'import_durability_failed' });
  removeEmptiedFolders(storage, moves);
  // The renames, unlinks and folder removals on the import side are durable before the dataset is finalized.
  const importRoot = fs.realpathSync.native(storage.roots.dataset_import);
  for (const folder of new Set(moves.map(file => path.posix.dirname(file.sourcePath))))
    syncExistingUpTo(folder === '.' ? importRoot : path.join(importRoot, ...folder.split('/')), importRoot);
  for (const file of files) delete file.destination;
  // Usable now (photo list, GPS, GCP editor); processing and originals wait until every pending row is hashed.
  const verified = files.every(file => file.hashState === 'verified');
  const finalized = processing.finalizeDataset(dataset.id, files, verified ? manifestOf(moves, new Map(files.map(file => [file.relativePath, file.sha256]))) : null, operationLease(operation));
  fs.rmSync(evidenceFolder(storage, dataset), { recursive: true, force: true });
  return { dataset: await finishHashes(processing, storage, finalized, moves, files, updateProgress, signal, operationLease(operation)) };
}
module.exports = { browsePhotos, selectPhotos, previewPhotos, mountTaskPhotoImports, copyTaskPhotos, locate, duplicatePhotos, pooled };
