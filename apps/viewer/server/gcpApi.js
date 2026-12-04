'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream');
const crypto = require('node:crypto');
const { GcpRepository, MAX_RANKED_IMAGES } = require('./gcpRepository');
const storageManager = require('./storageManager');
const hashFile = (...args) => storageManager.hashFile(...args);
const { gcpOutputFrame } = require('./gcpOdm');
const { parseGcpInterchange, confirmationToken, storedConfirmationToken, detectGcpFormat, gcpHeaderReadable, MAX_SOURCE_BYTES } = require('./gcpImport');
const { selectPhotos, locate } = require('./taskPhotoImports');
const { DEFAULT_GCP_SEARCH_MODE, DEFAULT_GCP_RADIUS_M, MAX_GCP_RADIUS_M } = require('./gcpSearchPolicy.mjs');

function onlyKeys(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key));
}

function failure(error) {
  const code = error?.code || 'invalid_gcp_request';
  const conflict = new Set(['dataset_not_available', 'correspondence_exists', 'gcp_dataset_mismatch', 'gcp_source_conflict']);
  const safeValidationCodes=new Set(['invalid_gcp_input','gcp_units_required','gcp_input_too_large','unsupported_gcp_format','invalid_source_file',
    'invalid_gcp_point','invalid_pixel_coordinates','invalid_gcp_image','gcp_pixel_out_of_bounds','correspondence_exists','gcp_dataset_mismatch']);
  const message=safeValidationCodes.has(code)?String(error?.message||code).replace(/[\r\n\t]+/g,' ').slice(0,400):code;
  return { status: conflict.has(code) ? 409 : 400, body: { error: message, code } };
}

function fail(error, res, respond) {
  const { status, body } = failure(error);
  return respond(res, status, body.code, body.error);
}

function mountGcpRoutes(router, { repository, processing, storage, authorize, mutate, error }) {
  if (repository.database && repository.database !== processing.database)
    throw new Error('GCP import audit must share the processing database');
  const gcp = new GcpRepository(processing.database);

  // CSV files uploaded with a dataset that may hold survey points (an Emlid export, for example).
  const csvFiles = (datasetId, limit, after) => processing.database.prepare(`SELECT files.id,files.relative_path,files.byte_size,files.sha256,
      datasets.root_key,datasets.relative_path dataset_relative_path FROM dataset_files files JOIN datasets ON datasets.id=files.dataset_id
      WHERE files.dataset_id=? AND lower(files.relative_path) LIKE '%.csv'
      AND (? IS NULL OR (files.relative_path,files.id) > (?,?))
      ORDER BY files.relative_path,files.id LIMIT ?`).all(datasetId, after?.afterPath ?? null, after?.afterPath ?? null, after?.afterId ?? null, limit + 1);
  const encodeCursor = (dataset, file) => Buffer.from(JSON.stringify({ v: 2, datasetId: dataset.id,
    manifestSha256: dataset.manifest_sha256 ?? null, afterId: file.id })).toString('base64url');
  const decodeCursor = (token, dataset) => {
    try {
      if (typeof token !== 'string' || token.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
      const value = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      const identifier = (id) => typeof id === 'string' && id.length > 0 && id.length <= 128 && !id.includes('\0');
      if (!value || value.v !== 2 || !identifier(value.datasetId) || value.datasetId !== dataset.id ||
          value.manifestSha256 !== (dataset.manifest_sha256 ?? null) ||
          !(value.manifestSha256 === null || (typeof value.manifestSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.manifestSha256))) ||
          !identifier(value.afterId)) return null;
      // Reconstruct only the protocol fields in their canonical order. This also
      // rejects duplicate/extra keys, JSON spelling alternatives and base64 pad bits.
      return encodeCursor(dataset, { id: value.afterId }) === token ? value : null;
    } catch { return null; }
  };
  const MAX_FOLDER_PATH = 1000;
  const sourceMessages = {
    gcp_input_too_large: 'GCP input is too large.',
    gcp_source_changed: 'The file changed after upload.',
    gcp_source_unavailable: 'The stored source is unavailable.',
    invalid_gcp_input: 'GCP coordinates or units are invalid or ambiguous.',
    gcp_units_required: 'GCP units are not explicit; preview and confirm linearUnit.',
    unsupported_gcp_format: 'This CSV is not an Emlid export or a GCP CSV.',
    gcp_header_unreadable: 'The CSV header could not be read.',
    gcp_source_path_too_long: "This file's path is longer than 1000 characters, so it cannot be imported from here.",
  };
  const sourceError = (caught) => {
    const code = Object.hasOwn(sourceMessages, caught?.code) ? caught.code : 'gcp_source_unavailable';
    return Object.assign(new Error(sourceMessages[code]), { code });
  };
  const readCsv = async (file) => {
    let handle;
    try {
      if (!Number.isSafeInteger(file.byte_size) || file.byte_size < 0) throw sourceError({ code: 'gcp_source_changed' });
      if (file.byte_size > MAX_SOURCE_BYTES) throw sourceError({ code: 'gcp_input_too_large' });
      const relative = path.posix.join(file.dataset_relative_path, file.relative_path);
      // Preserve both resolver boundary checks, but open the lexical final
      // component, not the realpath returned by mustExist, so NOFOLLOW works.
      const absolute = storage.resolve(file.root_key, relative);
      storage.resolve(file.root_key, relative, { mustExist: true });
      handle = await fs.promises.open(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const stat = await handle.stat();
      if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw sourceError({ code: 'gcp_source_unavailable' });
      // The manifest size is within the cap (checked above), so a larger file changed after upload.
      if (stat.size > MAX_SOURCE_BYTES) throw sourceError({ code: 'gcp_source_changed' });
      if (stat.size !== file.byte_size) throw sourceError({ code: 'gcp_source_changed' });
      // Fixed allocation and a hard read budget, independent of manifest size.
      const buffer = Buffer.alloc(MAX_SOURCE_BYTES + 1);
      let count = 0;
      while (count < buffer.length) {
        const { bytesRead } = await handle.read(buffer, count, buffer.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      if (count > MAX_SOURCE_BYTES) throw sourceError({ code: 'gcp_source_changed' });
      const bytes = buffer.subarray(0, count);
      if (count !== file.byte_size || (await handle.stat()).size !== file.byte_size ||
          crypto.createHash('sha256').update(bytes).digest('hex') !== file.sha256)
        throw sourceError({ code: 'gcp_source_changed' });
      const content = bytes.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(bytes)) throw sourceError({ code: 'invalid_gcp_input' });
      return content;
    } catch (caught) { throw sourceError(caught); }
    finally {
      if (handle) {
        try { await handle.close(); }
        catch (caught) { throw sourceError(caught); }
      }
    }
  };
  const importedSetId = (datasetId, fileId) => processing.database.prepare('SELECT id FROM gcp_sets WHERE dataset_id=? AND source_file_id=? ORDER BY created_at LIMIT 1').get(datasetId, fileId)?.id || null;

  const storedFile = (datasetId, fileId) => processing.database.prepare(`SELECT files.id,files.relative_path,files.byte_size,files.sha256,
    datasets.root_key,datasets.relative_path dataset_relative_path FROM dataset_files files JOIN datasets ON datasets.id=files.dataset_id
    WHERE files.dataset_id=? AND files.id=? AND lower(files.relative_path) LIKE '%.csv'`).get(datasetId, fileId);
  const validStoredBody = (body, keys) => onlyKeys(body, keys) && typeof body.fileId === 'string' && body.fileId.length > 0 && body.fileId.length <= 128 &&
    (!Object.hasOwn(body, 'declarations') || (onlyKeys(body.declarations, ['linearUnit']) &&
      typeof body.declarations.linearUnit === 'string' && ['m', 'ftUS'].includes(body.declarations.linearUnit)));
  const parseStored = (content, declarations) => {
    const format = detectGcpFormat(content);
    if (!format) throw sourceError({ code: 'unsupported_gcp_format' });
    if (declarations !== undefined && format !== 'emlid-all-columns-v1')
      throw sourceError({ code: 'invalid_gcp_input' });
    const parsed = parseGcpInterchange({ format, content, declarations });
    return { format, parsed };
  };
  const storedToken = (datasetId, file, format, declarations, parsed) => storedConfirmationToken({ datasetId, fileId: file.id,
    rootKey: file.root_key, datasetRelativePath: file.dataset_relative_path, fileRelativePath: file.relative_path,
    format, declarations: declarations ?? null, parsed });

  // Survey CSVs beside a saved copy's photos on the import mount that the copy did not bring (datasets saved before CSVs
  // travelled with photos): the folders its copy operation recorded, searched at any depth for CSVs only (the photos may
  // be gone). Only these paths import. A move import (moveSources) already brought every CSV the folder had, so it is
  // never searched again. A scan fault is an error, never an empty answer.
  const folderSources = (datasetId) => {
    const row = processing.database.prepare(`SELECT payload_json FROM dataset_operations WHERE dataset_id=? AND status='succeeded'
      AND json_extract(payload_json,'$.rawPhotoCopy')=1 ORDER BY created_at DESC LIMIT 1`).get(datasetId);
    if (!row) return [];
    const payload = JSON.parse(row.payload_json);
    if (payload.moveSources === true) return [];
    const copied = new Set((payload.sources || []).map((file) => file.sourcePath));
    const folders = [...new Set((payload.files || []).map((file) => path.posix.dirname(file.sourcePath)).filter((folder) => folder && folder !== '.'))].sort()
      .filter((folder, index, all) => !all.some((other) => other !== folder && folder.startsWith(`${other}/`)));
    if (!folders.length) return [];
    return selectPhotos(storage, folders, 20000, { checkSpace: false, csvOnly: true }).sources.filter((file) => !copied.has(file.sourcePath));
  };
  // Survey CSVs that were new or changed when a later New task reused this dataset's photos (no recopy): they stay on the
  // import mount, recorded on that reuse operation, and import from there by path like a recorded folder's CSVs. Each is
  // the one file recorded, never searched again: one gone or replaced (a folder now) is that row's error, not the list's.
  const reusedSources = (datasetId) => [...new Set(processing.database.prepare(`SELECT payload_json FROM dataset_operations WHERE dataset_id=? AND status='succeeded'
      AND json_extract(payload_json,'$.reusedCopy')=1`).all(datasetId).flatMap((row) => (JSON.parse(row.payload_json).sources || []).map((file) => file.sourcePath)))]
    .filter((sourcePath) => typeof sourcePath === 'string').sort().map((sourcePath) => ({ sourcePath }));
  const allFolderSources = (datasetId) => {
    const seen = new Set(), list = [];
    for (const file of [...folderSources(datasetId), ...reusedSources(datasetId)]) if (!seen.has(file.sourcePath)) { seen.add(file.sourcePath); list.push(file); }
    return list.sort((a, b) => a.sourcePath < b.sourcePath ? -1 : a.sourcePath > b.sourcePath ? 1 : 0);
  };
  // A folder CSV's identity is its path and its bytes: the set made from it is the one whose import recorded that path.
  const folderSetId = (datasetId, relative, sha256) => processing.database.prepare(`SELECT sets.id FROM gcp_sets sets
    JOIN audit_events audit ON audit.entity_id=sets.id AND audit.entity_type='gcp_set' AND audit.action='gcp.set_imported'
    WHERE sets.dataset_id=? AND sets.source_file_id IS NULL AND sets.source_sha256=? AND json_extract(audit.details_json,'$.importFolderPath')=?
    ORDER BY sets.created_at,sets.id LIMIT 1`).get(datasetId, sha256, relative)?.id || null;
  // One no-follow descriptor, checked and read with a fixed budget (the readCsv pattern), never a size check of the path
  // followed by a separate unbounded read.
  const readFolderCsv = (relative) => {
    let descriptor;
    try { descriptor = fs.openSync(locate(storage, relative), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); }
    catch (caught) { throw sourceError(caught?.code === 'ELOOP' || caught?.code === 'ENOENT' ? { code: 'gcp_source_unavailable' } : caught); }
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile()) throw sourceError({ code: 'gcp_source_unavailable' });
      if (stat.size > MAX_SOURCE_BYTES) throw sourceError({ code: 'gcp_input_too_large' });
      const buffer = Buffer.alloc(MAX_SOURCE_BYTES + 1);
      let count = 0;
      while (count < buffer.length) { const read = fs.readSync(descriptor, buffer, count, buffer.length - count, count); if (!read) break; count += read; }
      if (count > MAX_SOURCE_BYTES) throw sourceError({ code: 'gcp_input_too_large' });
      const bytes = buffer.subarray(0, count), content = bytes.toString('utf8');
      if (!Buffer.from(content, 'utf8').equals(bytes)) throw sourceError({ code: 'invalid_gcp_input' });
      return content;
    } finally { fs.closeSync(descriptor); }
  };
  const listFolderSources = (datasetId) => allFolderSources(datasetId);

  router.get('/api/v1/datasets/:datasetId/gcp-folder-sources', authorize('viewer.gcp.read'), (req, res, next) => {
    if (!gcp.dataset(req.params.datasetId)) return error(res, 404, 'dataset_not_found');
    try {
      // ?recorded=reuse: only the CSVs a reuse recorded, for a dataset whose own survey files are attached.
      const sources = (req.query.recorded === 'reuse' ? reusedSources(req.params.datasetId) : listFolderSources(req.params.datasetId)).map((file) => {
        const source = { path: file.sourcePath, name: file.sourcePath, format: null, pointCount: 0, checkpointCount: 0, importable: false, error: null, importedSetId: null };
        try {
          // The import below admits paths of at most 1000 characters: a longer one is never offered as importable.
          if (file.sourcePath.length > MAX_FOLDER_PATH) throw sourceError({ code: 'gcp_source_path_too_long' });
          const content = readFolderCsv(file.sourcePath);
          // A recognized survey format is kept even when parsing fails, so New task can still ask Edit or Skip.
          source.format = detectGcpFormat(content) || null;
          // A header that cannot be read is a failed survey file (uncertain), not a readable non-survey CSV.
          if (!source.format && !gcpHeaderReadable(content)) throw sourceError({ code: 'gcp_header_unreadable' });
          const { format, parsed } = parseStored(content);
          Object.assign(source, { format, pointCount: parsed.points.length, checkpointCount: parsed.points.filter((point) => point.role === 'checkpoint').length, importable: true,
            importedSetId: folderSetId(req.params.datasetId, file.sourcePath, parsed.sourceSha256) });
        } catch (caught) { const safe = sourceError(caught); source.error = safe.message; source.errorCode = safe.code; }
        return source;
      });
      return res.json({ sources });
    } catch (caught) {
      if (caught?.code === 'import_mount_unavailable') return error(res, 503, 'import_mount_unavailable');
      // The recorded folders could not be searched: say so, so New task treats survey files as uncertain, not absent.
      return error(res, 503, 'gcp_folder_scan_failed', 'The survey files beside this source could not be checked.');
    }
  });

  router.post('/api/v1/datasets/:datasetId/gcp-sets/import-folder-source', authorize('viewer.gcp.write'), mutate, (req, res, next) => {
    if (!onlyKeys(req.body, ['path']) || typeof req.body.path !== 'string' || !req.body.path || req.body.path.length > MAX_FOLDER_PATH)
      return error(res, 400, 'invalid_gcp_import');
    if (!gcp.dataset(req.params.datasetId)) return error(res, 404, 'dataset_not_found');
    try {
      // A CSV a reuse recorded is that one file: it is matched against the recorded list alone, so an unrelated legacy folder
      // that cannot be searched never blocks it. Only another path searches the recorded folders.
      const listed = (list) => list.some((file) => file.sourcePath === req.body.path);
      if (!listed(reusedSources(req.params.datasetId)) && !listed(listFolderSources(req.params.datasetId))) return error(res, 404, 'gcp_source_not_found');
      const content = readFolderCsv(req.body.path), { format, parsed } = parseStored(content);
      // The same file imported again (a retried or repeated request) is the set it made, not another one; a manual import
      // or another path with the same name and bytes is not that file.
      const earlier = folderSetId(req.params.datasetId, req.body.path, parsed.sourceSha256);
      if (earlier) { const set = gcp.getSet(earlier, true); return res.status(200).json({ set, points: set.points }); }
      const { set, reused } = gcp.importSetResult({ datasetId: req.params.datasetId, displayName: path.posix.basename(req.body.path).slice(0, 160), sourceFormat: format,
        sourceFileId: null, sourceFilename: path.posix.basename(req.body.path), sourceSha256: parsed.sourceSha256, sourceContent: content, crs: parsed.crs,
        elevationUnits: parsed.elevationUnits, provenance: parsed.provenance, points: parsed.points, createdBy: req.actorId },
      { auditImport: (set) => repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.set_imported', entityType: 'gcp_set', entityId: set.id,
        details: { datasetId: set.datasetId, sourceFormat: format, pointCount: set.pointCount, importFolderPath: req.body.path } }) });
      return res.status(reused ? 200 : 201).json({ set, points: set.points });
    } catch (caught) {
      if (caught?.code && String(caught.code).startsWith('ERR_')) return next(caught);
      if (caught?.code === 'import_mount_unavailable') return error(res, 503, caught.code);
      if (['dataset_not_available', 'gcp_source_conflict'].includes(caught?.code)) return fail(caught, res, error);
      const safe = sourceError(caught);
      return error(res, 400, safe.code, safe.message);
    }
  });

  router.post('/api/v1/datasets/:datasetId/gcp-sets/import-source-preview', authorize('viewer.gcp.write'), async (req, res) => {
    if (!validStoredBody(req.body, ['fileId', 'declarations'])) return error(res, 400, 'invalid_gcp_preview');
    const file = storedFile(req.params.datasetId, req.body.fileId);
    if (!file) return error(res, 404, 'gcp_source_not_found');
    try {
      const content = await readCsv(file), { format, parsed } = parseStored(content, req.body.declarations);
      const checkpointCount = parsed.points.filter((point) => point.role === 'checkpoint').length;
      // Keep the established preview shape for legacy callers. The workspace
      // opts into derived labels; neither provenance nor token inputs change.
      const frame = req.get('X-Viewer-GCP-Frame') === '1' ? gcpOutputFrame({ sourceFormat: format, coordinateSystem: parsed.provenance.coordinateSystem }) : {};
      return res.json({ fileId: file.id, name: file.relative_path, format, sourceSha256: parsed.sourceSha256,
        pointCount: parsed.points.length, controlCount: parsed.points.length - checkpointCount, checkpointCount,
        provenance: parsed.provenance, ...frame,
        sample: parsed.points.slice(0, 5),
        confirmationToken: storedToken(req.params.datasetId, file, format, req.body.declarations, parsed) });
    } catch (caught) {
      const safe = sourceError(caught);
      return error(res, safe.code === 'gcp_source_changed' ? 409 : 400, safe.code, safe.message);
    }
  });

  router.get('/api/v1/datasets/:datasetId/gcp-sources', authorize('viewer.gcp.read'), async (req, res, next) => {
    const dataset = gcp.dataset(req.params.datasetId);
    if (!dataset) return error(res, 404, 'dataset_not_found');
    const rawLimit = req.query.limit;
    if (rawLimit !== undefined && (typeof rawLimit !== 'string' || !/^\d{1,2}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > 50))
      return error(res, 400, 'invalid_limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    const after = req.query.cursor === undefined ? null : decodeCursor(req.query.cursor, dataset);
    if (req.query.cursor !== undefined && !after) return error(res, 400, 'invalid_cursor');
    try {
      let anchor = null;
      if (after) {
        const file = processing.database.prepare(`SELECT files.id,files.relative_path FROM dataset_files files
          WHERE files.dataset_id=? AND files.id=? AND lower(files.relative_path) LIKE '%.csv'`).get(dataset.id, after.afterId);
        if (!file) return error(res, 400, 'invalid_cursor');
        anchor = { afterPath: file.relative_path, afterId: file.id };
      }
      const rows = csvFiles(dataset.id, limit, anchor), page = rows.slice(0, limit), sources = [];
      for (const file of page) {
        const source = { fileId: file.id, name: file.relative_path, format: null, pointCount: 0, checkpointCount: 0, coordinateSystem: null,
          linearUnit: null, importable: false, error: null, importedSetId: importedSetId(req.params.datasetId, file.id) };
        try {
          const content = await readCsv(file), format = detectGcpFormat(content);
          // An unparsable header is uncertain, not a non-survey CSV.
          if (!format && !gcpHeaderReadable(content)) throw sourceError({ code: 'gcp_header_unreadable' });
          source.format = format;
          if (format) {
            const parsed = parseGcpInterchange({ format, content });
            Object.assign(source, { pointCount: parsed.points.length, checkpointCount: parsed.points.filter((point) => point.role === 'checkpoint').length,
              coordinateSystem: parsed.provenance.coordinateSystem, linearUnit: parsed.provenance.linearUnit, importable: true });
          }
        } catch (caught) { const safe = sourceError(caught); source.error = safe.message; source.errorCode = safe.code; }
        sources.push(source);
      }
      return res.json({ sources, nextCursor: rows.length > limit ? encodeCursor(dataset, page.at(-1)) : null });
    } catch (caught) { return next(caught); }
  });

  // Import a dataset's own uploaded file. Only explicit, unambiguous files: units come from the file, never a guess.
  router.post('/api/v1/datasets/:datasetId/gcp-sets/import-source', authorize('viewer.gcp.write'), mutate, async (req, res, next) => {
    if (!validStoredBody(req.body, ['fileId', 'displayName', 'declarations', 'confirmationToken']))
      return error(res, 400, 'invalid_gcp_import');
    const file = storedFile(req.params.datasetId, req.body.fileId);
    if (!file) return error(res, 404, 'gcp_source_not_found');
    try {
      let content;
      try { content = await readCsv(file); }
      catch (caught) { if (caught?.code === 'gcp_source_changed') return error(res, 409, 'gcp_source_changed', 'The file changed after upload.'); throw caught; }
      const { format, parsed } = parseStored(content, req.body.declarations);
      if ((Object.hasOwn(req.body, 'declarations') || Object.hasOwn(req.body, 'confirmationToken')) &&
          req.body.confirmationToken !== storedToken(req.params.datasetId, file, format, req.body.declarations, parsed))
        return error(res, 409, 'gcp_preview_confirmation_required');
      const displayName = typeof req.body.displayName === 'string' && req.body.displayName.trim() ? req.body.displayName.trim().slice(0, 160) : path.posix.basename(file.relative_path);
      const { set, reused } = gcp.importSetResult({ datasetId: req.params.datasetId, displayName, sourceFormat: format, sourceFileId: file.id, sourceFilename: path.posix.basename(file.relative_path),
        sourceSha256: parsed.sourceSha256, sourceContent: content, crs: parsed.crs, elevationUnits: parsed.elevationUnits, provenance: parsed.provenance,
        points: parsed.points, createdBy: req.actorId }, { allowArchivedSourceReuse: true,
        observedSourceLocation: { rootKey: file.root_key, datasetRelativePath: file.dataset_relative_path, fileRelativePath: file.relative_path },
        auditImport: (set) => repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.set_imported', entityType: 'gcp_set', entityId: set.id,
          details: { datasetId: set.datasetId, sourceFormat: format, pointCount: set.pointCount, sourceFileId: file.id } }) });
      return res.status(reused ? 200 : 201).json({ set, points: set.points });
    } catch (caught) {
      if (caught?.code && String(caught.code).startsWith('ERR_')) return next(caught);
      if (['dataset_not_available', 'gcp_source_conflict', 'invalid_source_file'].includes(caught?.code)) return fail(caught, res, error);
      const safe = sourceError(caught);
      return error(res, 400, safe.code, safe.message);
    }
  });

  router.get('/api/v1/datasets/:datasetId/gcp-sets', authorize('viewer.gcp.read'), (req, res) => {
    if (!gcp.dataset(req.params.datasetId)) return error(res, 404, 'dataset_not_found');
    res.json({ sets: gcp.listSets(req.params.datasetId) });
  });

  router.post('/api/v1/datasets/:datasetId/gcp-sets/import', authorize('viewer.gcp.write'), mutate, (req, res) => {
    if (!onlyKeys(req.body, ['displayName', 'format', 'fileName', 'content', 'sourceFileId', 'declarations', 'confirmationToken']))
      return error(res, 400, 'invalid_gcp_import');
    if (typeof req.body.displayName !== 'string' || !req.body.displayName.trim() || req.body.displayName.trim().length > 160)
      return error(res, 400, 'invalid_gcp_set_name');
    if (req.body.fileName != null && (typeof req.body.fileName !== 'string' || !req.body.fileName.trim() || req.body.fileName.length > 240))
      return error(res, 400, 'invalid_gcp_filename');
    if (req.body.sourceFileId != null && (typeof req.body.sourceFileId !== 'string' || req.body.sourceFileId.length > 128))
      return error(res, 400, 'invalid_source_file');
    try {
      const parsed = parseGcpInterchange({ format: req.body.format, content: req.body.content, declarations: req.body.declarations });
      if (req.body.format === 'emlid-all-columns-v1' && req.body.confirmationToken !== confirmationToken(parsed))
        return error(res, 409, 'gcp_preview_confirmation_required');
      const sourceFileId = req.body.sourceFileId ||
        gcp.findSourceFile(req.params.datasetId, req.body.fileName, parsed.sourceSha256);
      const { set, reused } = gcp.importSetResult({
        datasetId: req.params.datasetId,
        displayName: req.body.displayName.trim(),
        sourceFormat: req.body.format,
        sourceFileId,
        sourceFilename: req.body.fileName?.trim() || null,
        sourceSha256: parsed.sourceSha256,
        sourceContent:req.body.content,
        crs: parsed.crs,
        elevationUnits: parsed.elevationUnits,
        provenance: parsed.provenance,
        points: parsed.points,
        createdBy: req.actorId,
      }, { auditImport: (set) => repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.set_imported', entityType: 'gcp_set', entityId: set.id,
        details: { datasetId: set.datasetId, sourceFormat: set.sourceFormat, pointCount: set.pointCount } }) });
      return res.status(reused ? 200 : 201).json({ set, points: set.points });
    } catch (caught) { return fail(caught, res, error); }
  });

  router.post('/api/v1/datasets/:datasetId/gcp-sets/import-preview', authorize('viewer.gcp.write'), (req, res) => {
    if (!onlyKeys(req.body, ['format', 'content', 'declarations']) || !gcp.dataset(req.params.datasetId))
      return error(res, 400, 'invalid_gcp_preview');
    try {
      const parsed = parseGcpInterchange(req.body);
      return res.json({ sourceSha256: parsed.sourceSha256, pointCount: parsed.points.length,
        columns: { id: 'Name', authoritative: ['Easting', 'Northing', 'Elevation'], crossCheck: ['Latitude', 'Longitude', 'Ellipsoidal height'] },
        provenance: parsed.provenance, ...gcpOutputFrame({ sourceFormat: parsed.provenance.adapter, coordinateSystem: parsed.provenance.coordinateSystem }),
        sample: parsed.points.slice(0, 5), warnings: parsed.points.length < 3 ? ['Fewer than 3 control points were supplied.'] : [],
        confirmationToken: confirmationToken(parsed) });
    } catch (caught) { return fail(caught, res, error); }
  });

  router.get('/api/v1/gcp-sets/:id', authorize('viewer.gcp.read'), (req, res) => {
    const set = gcp.getSet(req.params.id, true);
    if (!set) return error(res, 404, 'gcp_set_not_found');
    const points = withFileExclusion(set);
    return res.json({ set: { ...set, points }, points });
  });

  router.delete('/api/v1/gcp-sets/:id', authorize('viewer.gcp.write'), mutate, (req, res) => {
    const current = gcp.getSet(req.params.id);
    if (!current) return error(res, 404, 'gcp_set_not_found');
    gcp.deleteSet(current.id);
    repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.set_deleted', entityType: 'gcp_set', entityId: current.id,
      details: { datasetId: current.datasetId, pointCount: current.pointCount } });
    return res.status(204).end();
  });

  const includeAuditHead = pointId => processing.database.prepare(`SELECT id FROM audit_events
    WHERE entity_id=? AND action='gcp.point_inclusion_updated' ORDER BY rowid DESC LIMIT 1`).get(pointId)?.id ?? null;
  // via:'file' marks a change made by a survey file's switch: an exclusion it owns, or the restore of one it owns.
  const validInclusion = body => typeof body?.included === 'boolean' &&
    (onlyKeys(body, ['included']) || (onlyKeys(body, ['included', 'via']) && body.via === 'file'));
  // A point is excluded by its file when it is excluded now and its latest inclusion audit is that file exclusion for this
  // dataset and set. A missing, older, malformed or different latest audit (a manual change after it) means it is not.
  // One indexed read of the latest inclusion audit of every point of the set; only the flag leaves this function.
  // One point's current file exclusion, read with the same rule as the set read.
  const fileExcluded = (datasetId, setId, pointId) => {
    const point = processing.database.prepare(`SELECT points.included FROM gcp_points points JOIN gcp_sets sets ON sets.id=points.set_id
      WHERE points.id=? AND points.set_id=? AND sets.dataset_id=?`).get(pointId, setId, datasetId);
    if (!point) return { exists: false };
    const head = processing.database.prepare(`SELECT details_json FROM audit_events WHERE entity_type='gcp_point' AND entity_id=?
      AND action='gcp.point_inclusion_updated' ORDER BY rowid DESC LIMIT 1`).get(pointId);
    let details = null; try { details = JSON.parse(head?.details_json || 'null'); } catch { details = null; }
    return { exists: true, included: point.included !== 0,
      byFile: point.included === 0 && details?.included === false && details.via === 'file' && details.datasetId === datasetId && details.setId === setId };
  };
  const withFileExclusion = (set) => {
    const points = set.points || [];
    // Only a point its file excluded carries the flag (excludedByFile: true); every other point's DTO is unchanged.
    if (!points.some((point) => point.included === false)) return points;
    const ids = points.map((point) => point.id), heads = new Map();
    for (let index = 0; index < ids.length; index += 500) {
      const chunk = ids.slice(index, index + 500), marks = chunk.map(() => '?').join(',');
      for (const row of processing.database.prepare(`SELECT audit.entity_id,audit.details_json FROM audit_events audit JOIN (
          SELECT entity_id,MAX(rowid) head FROM audit_events WHERE entity_type='gcp_point' AND entity_id IN (${marks})
          AND action='gcp.point_inclusion_updated' GROUP BY entity_id) latest ON audit.rowid=latest.head`).all(...chunk)) heads.set(row.entity_id, row.details_json);
    }
    return points.map((point) => {
      let details = null; try { details = JSON.parse(heads.get(point.id) || 'null'); } catch { details = null; }
      const excludedByFile = point.included === false && details?.included === false && details.via === 'file' &&
        details.datasetId === set.datasetId && details.setId === set.id;
      return excludedByFile ? { ...point, excludedByFile: true } : point;
    });
  };
  const claimIdentity = 'session_id=? AND idempotency_key=? AND method=? AND path=? AND request_hash=? AND created_at=?';
  const receiptUnavailable = res => error(res, 503, 'gcp_inclusion_receipt_unavailable');

  function reserveInclusion(req, res, next) {
    const key = req.get('Idempotency-Key'), sessionId = req.adminPrincipal?.id;
    if (!sessionId || req.servicePrincipal || !/^[A-Za-z0-9._:-]{8,128}$/.test(key ?? '') ||
        req.get('X-Viewer-Share-Receipt-Only') !== undefined) return mutate(req, res, next);
    const requestHash = crypto.createHash('sha256').update(`${req.method}\n${req.originalUrl}\n`)
      .update(req.rawBody || Buffer.alloc(0)).digest('hex');
    const matches = row => row?.method === req.method && row.path === req.originalUrl && row.request_hash === requestHash;
    const fields = row => [sessionId, key, req.method, req.originalUrl, requestHash, row.created_at];
    let proceed = false, conflict;
    try {
      processing.transaction(() => {
        const previous = processing.getAdminIdempotency(sessionId, key);
        if (previous?.response_status === null) {
          if (!matches(previous)) { conflict = 'idempotency_conflict'; return; }
          const marker = JSON.parse(previous.response_json || 'null');
          if (marker?.kind !== 'gcp-inclusion-v1') { conflict = 'idempotency_in_progress'; return; }
          req.gcpInclusionClaim = { fields: fields(previous), marker: previous.response_json, auditId: marker.auditId };
          proceed = true;
          return;
        }
        // Let the generic middleware validate, reserve and handle completed replays.
        // Do not run the route until this new claim and its recovery proof commit.
        mutate(req, res, () => {
          if (req.adminIdempotency && validInclusion(req.body)) {
            const row = processing.getAdminIdempotency(sessionId, key);
            if (!matches(row) || row.response_status !== null || row.response_json !== null ||
                (req.adminIdempotency.claimedAt && req.adminIdempotency.claimedAt !== row.created_at))
              throw new Error('Include reservation is unavailable');
            const auditId = includeAuditHead(req.params.pointId), marker = JSON.stringify({ kind: 'gcp-inclusion-v1', auditId });
            // Replace only the exact fresh reservation, under the same write lock.
            // This proof is not a receipt; it must survive a receipt UPDATE fault.
            const inserted = processing.database.prepare(`INSERT OR REPLACE INTO admin_idempotency
              (session_id,idempotency_key,method,path,request_hash,created_at,expires_at,response_json)
              SELECT session_id,idempotency_key,method,path,request_hash,created_at,expires_at,?
              FROM admin_idempotency WHERE ${claimIdentity} AND response_status IS NULL AND response_json IS NULL`)
              .run(marker, ...fields(row));
            if (inserted.changes !== 1) throw new Error('Include recovery proof was not stored');
            req.gcpInclusionClaim = { fields: fields(row), marker, auditId };
          }
          proceed = true;
        });
      });
    } catch (caught) {
      return res.headersSent ? next(caught) : receiptUnavailable(res);
    }
    if (conflict) return error(res, 409, conflict);
    if (proceed) return next();
  }

  function completeInclusion(claim, status, body) {
    if (claim) {
      const stored = JSON.stringify(body);
      const updated = processing.database.prepare(`UPDATE admin_idempotency SET response_status=?,response_json=?
        WHERE ${claimIdentity} AND response_status IS NULL AND response_json=?`).run(status, stored, ...claim.fields, claim.marker);
      const receipt = processing.database.prepare(`SELECT response_status,response_json FROM admin_idempotency
        WHERE ${claimIdentity}`).get(...claim.fields);
      if (updated.changes !== 1 || receipt?.response_status !== status || receipt.response_json !== stored)
        throw new Error('Include receipt was not stored');
    }
    return { status, body };
  }

  router.patch('/api/v1/datasets/:datasetId/gcp-sets/:setId/points/:pointId/inclusion', authorize('viewer.gcp.write'), reserveInclusion, (req, res) => {
    if (!validInclusion(req.body))
      return error(res, 400, 'invalid_gcp_point', 'Include must be a boolean');
    const claim = req.gcpInclusionClaim;
    let finishing = false, outcome;
    try {
      outcome = processing.transaction(() => {
        if (claim && includeAuditHead(req.params.pointId) !== claim.auditId) {
          finishing = true;
          return completeInclusion(claim, 409, { error: 'gcp_inclusion_superseded', code: 'gcp_inclusion_superseded' });
        }
        // A file's switch never takes over a point someone excluded by hand, and never restores one it does not own:
        // either is answered with the point as it is, with no write and no audit.
        if (req.body.via === 'file') {
          const current = fileExcluded(req.params.datasetId, req.params.setId, req.params.pointId);
          if (current.exists && (req.body.included === false ? !current.included : !current.byFile)) {
            const point = gcp.getSet(req.params.setId, true)?.points?.find((item) => item.id === req.params.pointId);
            finishing = true;
            return completeInclusion(claim, 200, { point, unchanged: true });
          }
        }
        const updated = gcp.setPointInclusion({ ...req.params, included: req.body.included });
        if (updated) repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.point_inclusion_updated', entityType: 'gcp_point', entityId: updated.id,
          details: { datasetId: req.params.datasetId, setId: updated.setId, included: updated.included, ...(req.body.via === 'file' ? { via: 'file' } : {}) } });
        finishing = true;
        return updated ? completeInclusion(claim, 200, { point: updated }) :
          completeInclusion(claim, 404, { error: 'gcp_point_not_found', code: 'gcp_point_not_found' });
      });
    } catch (caught) {
      if (!claim) return fail(caught, res, error);
      if (finishing) return receiptUnavailable(res);
      // Preserve cached validation/audit errors, but never race a different
      // completion or cache a transient failure to write the receipt itself.
      const { status, body } = failure(caught);
      try { outcome = processing.transaction(() => completeInclusion(claim, status, body)); }
      catch { return receiptUnavailable(res); }
    }
    if (claim) req.adminIdempotencyCompleted = true;
    return res.status(outcome.status).json(outcome.body);
  });

  router.patch('/api/v1/gcp-points/:id', authorize('viewer.gcp.write'), mutate, (req, res) => {
    if (!onlyKeys(req.body, ['label', 'latitude', 'longitude', 'elevationM', 'description', 'role']))
      return error(res, 400, 'invalid_gcp_point');
    try {
      const point = gcp.updatePoint(req.params.id, req.body);
      if (!point) return error(res, 404, 'gcp_point_not_found');
      repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.point_updated', entityType: 'gcp_point', entityId: point.id });
      return res.json({ point });
    } catch (caught) { return fail(caught, res, error); }
  });

  router.delete('/api/v1/gcp-points/:id', authorize('viewer.gcp.write'), mutate, (req, res) => {
    const current = gcp.getPoint(req.params.id);
    if (!current) return error(res, 404, 'gcp_point_not_found');
    gcp.deletePoint(current.id);
    repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.point_deleted', entityType: 'gcp_point', entityId: current.id,
      details: { setId: current.setId } });
    return res.status(204).end();
  });

  router.get('/api/v1/datasets/:datasetId/gcp-images', authorize('viewer.gcp.read'), (req, res) => {
    if (!gcp.dataset(req.params.datasetId)) return error(res, 404, 'dataset_not_found');
    const rawLimit = String(req.query.limit || '100');
    if (!/^\d{1,4}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_RANKED_IMAGES)
      return error(res, 400, 'invalid_limit');
    try {
      const mode = String(req.query.mode || DEFAULT_GCP_SEARCH_MODE);
      if (!['auto', 'radius', 'nearest'].includes(mode)) return error(res, 400, 'invalid_candidate_mode');
      const radiusM = req.query.radiusM == null ? (mode === 'radius' ? DEFAULT_GCP_RADIUS_M : null) : Number(req.query.radiusM);
      if (radiusM != null && (!Number.isFinite(radiusM) || radiusM <= 0 || radiusM > MAX_GCP_RADIUS_M)) return error(res, 400, 'invalid_radius');
      // A radius read returns every photo within the radius, a page (up to the limit) at a time: nextCursor asks for the
      // next page. The other modes rank the 200 nearest.
      const requested = Number(rawLimit), pointId = req.query.pointId ? String(req.query.pointId) : null;
      let after = null;
      if (req.query.cursor !== undefined) {
        try { after = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8')); } catch { after = null; }
        if (mode !== 'radius' || !after || !Number.isFinite(after.rank) || after.rank < 0 || typeof after.id !== 'string' || !after.id) return error(res, 400, 'invalid_cursor');
        after = { rank: after.rank, id: after.id };
      }
      const ranked = mode === 'radius' ? gcp.listRankedImages(req.params.datasetId, pointId, requested, { radiusM, after }) : gcp.listRankedImages(req.params.datasetId, pointId, 200);
      let images = ranked.images;
      let appliedMode = ranked.selectedPoint ? mode : 'capture_time';
      let appliedRadius = radiusM, reason = 'explicit_mode', confidence = 'user_selected';
      if (ranked.selectedPoint && mode === 'auto') {
        const footprints = images.map((image) => image.footprintRadiusM).filter(Number.isFinite).sort((a, b) => a - b);
        if (footprints.length >= 5) {
          appliedRadius = footprints[Math.floor(footprints.length / 2)];
          reason = 'median_camera_footprint_metadata'; confidence = 'metadata_supported';
        } else if (images.length >= 5) {
          const accuracy = Math.max(0, ...images.slice(0, 5).map((image) => image.horizontalAccuracyM || 0));
          appliedRadius = Math.max(10, Math.min(5000, images[4].distanceM * 1.1 + accuracy));
          reason = 'adaptive_camera_spacing'; confidence = 'proximity_only';
        } else {
          appliedMode = 'nearest_fallback'; reason = 'insufficient_ranked_cameras'; confidence = 'low';
        }
      }
      if (ranked.selectedPoint && mode !== 'nearest') {
        const inRadius = appliedRadius == null ? [] : images.filter((image) => image.distanceM <= appliedRadius);
        if (mode === 'radius' || inRadius.length >= 5) images = inRadius;
        else appliedMode = 'nearest_fallback';
      }
      images = images.slice(0, appliedMode === 'nearest_fallback' ? Math.min(requested, 12) : requested);
      const { next, ...result } = { ...ranked, images };
      return res.json({
        ...result, nextCursor: mode === 'radius' && next ? Buffer.from(JSON.stringify(next)).toString('base64url') : null,
        ranking: {
          basis: result.selectedPoint ? mode === 'auto' ? 'adaptive_camera_proximity' : 'camera_proximity' : 'capture_time', mode: appliedMode,
          radiusM: appliedRadius, reason, confidence,
          targetCount: 5, warnings: images.length < 3 ? ['Fewer than 3 candidate images were found.'] : [],
          visibilityConfirmed: false,
          notice: result.selectedPoint
            ? 'Nearby camera positions are suggestions only; proximity does not prove that the GCP is visible.'
            : 'Select a GCP to rank images by camera GPS proximity.',
        },
      });
    } catch (caught) { return fail(caught, res, error); }
  });

  router.get('/api/v1/datasets/:datasetId/gcp-images/:fileId/content', authorize('viewer.gcp.read'), async (req, res, next) => {
    const image = gcp.getDatasetImage(req.params.datasetId, req.params.fileId);
    if (!image) return error(res, 404, 'dataset_image_not_found');
    if (!['finalized', 'archived'].includes(image.dataset_status)) return error(res, 409, 'dataset_image_unavailable');
    try {
      const relative = path.posix.join(image.dataset_relative_path, image.relative_path);
      const absolute = storage.resolve(image.root_key, relative, { mustExist: true });
      // An identity check, never a per-request hash: the size, inode and mtime recorded for the file. A row from
      // before identities were recorded is hashed once, then pinned to its identity. The bytes served come from the
      // same descriptor that was checked (non-blocking, no-follow open), never from a second open of the path.
      let descriptor, served = false;
      try { descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); }
      catch (caught) { if (caught.code === 'ELOOP') return error(res, 409, 'dataset_image_changed'); throw caught; }
      try {
        const stat = fs.fstatSync(descriptor);
        let recorded = null; try { recorded = JSON.parse(image.metadata_json || '{}').identity || null; } catch { /* no recorded identity */ }
        if (!stat.isFile() || stat.size !== image.byte_size || stat.size === 0 || (recorded && (stat.ino !== recorded.ino || stat.mtimeMs !== recorded.mtimeMs)))
          return error(res, 409, 'dataset_image_changed');
        if (!recorded) {
          if (image.hash_state !== 'verified' || await hashFile(absolute, { fd: descriptor }) !== image.sha256) return error(res, 409, 'dataset_image_changed');
          const after = fs.fstatSync(descriptor);
          if (after.ino !== stat.ino || after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) return error(res, 409, 'dataset_image_changed');
          processing.database.prepare("UPDATE dataset_files SET metadata_json=json_set(metadata_json,'$.identity',json(?)) WHERE id=? AND dataset_id=?")
            .run(JSON.stringify({ byteSize: stat.size, ino: stat.ino, mtimeMs: stat.mtimeMs }), image.id, image.dataset_id);
        }
        const filename = path.posix.basename(image.relative_path).replace(/[\r\n]/g, '_');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Type', image.mime_type);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(filename)}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        // A client that went away during a first-request hash gets nothing; the descriptor is closed below.
        if (req.method === 'HEAD' || res.destroyed) return res.end();
        const stream = fs.createReadStream(null, { fd: descriptor, start: 0, end: stat.size - 1, autoClose: true });
        served = true;
        // pipeline closes the descriptor on end, on a read error and when the client aborts.
        return pipeline(stream, res, (streamError) => { if (streamError && !res.headersSent) next(streamError); });
      } finally { if (!served) fs.closeSync(descriptor); }
    } catch (caught) {
      if (caught?.code === 'ENOENT' || caught?.code === 'invalid_storage_location') return error(res, 409, 'dataset_image_unavailable');
      return next(caught);
    }
  });

  // Checkpoints frozen for an attempt and, once its DSM exists, their vertical residuals.
  router.get('/api/v1/attempts/:id/gcp-checkpoints', authorize('viewer.gcp.read'), async (req, res, next) => {
    const attempt = processing.getAttempt(req.params.id);
    if (!attempt) return error(res, 404, 'attempt_not_found');
    try {
      const frozen = processing.getAttemptGcpCheckpoints(attempt.id);
      if (!frozen) return res.json({ attemptId: attempt.id, checkpoints: [], reportStatus: 'no_checkpoints', report: null });
      const checkpoints = frozen.content.points;
      const dsm = attempt.resultModelVersionId && processing.database.prepare("SELECT root_key,relative_path FROM model_assets WHERE version_id=? AND kind='dsm'").get(attempt.resultModelVersionId);
      if (!dsm) return res.json({ attemptId: attempt.id, checkpoints, reportStatus: attempt.resultModelVersionId ? 'no_dsm' : ['failed', 'cancelled'].includes(attempt.status) ? 'no_output' : 'awaiting_output', report: null });
      let dsmPath;
      try { dsmPath = storage.resolve(dsm.root_key, dsm.relative_path, { mustExist: true }); }
      catch { return res.json({ attemptId: attempt.id, checkpoints, reportStatus: 'dsm_unavailable', report: null }); }
      const { checkpointReport } = await import('./gcpCheckpointReport.mjs');
      try {
        const report = await checkpointReport({ checkpoints, dsmPath });
        return res.json({ attemptId: attempt.id, checkpoints, reportStatus: 'ready', report });
      } catch (caught) {
        if (String(caught?.code || '').startsWith('checkpoint_report_')) return res.json({ attemptId: attempt.id, checkpoints, reportStatus: caught.code, report: null });
        throw caught;
      }
    } catch (caught) { return next(caught); }
  });

  router.get('/api/v1/tasks/:taskId/gcp-correspondences', authorize('viewer.gcp.read'), (req, res) => {
    const task = gcp.task(req.params.taskId);
    if (!task) return error(res, 404, 'task_not_found');
    res.json({ taskId: task.id, datasetId: task.dataset_id, correspondences: gcp.listCorrespondences(task.id) });
  });

  router.post('/api/v1/tasks/:taskId/gcp-correspondences', authorize('viewer.gcp.write'), mutate, (req, res) => {
    if (!onlyKeys(req.body, ['pointId', 'imageFileId', 'pixelX', 'pixelY']))
      return error(res, 400, 'invalid_correspondence');
    if (!gcp.task(req.params.taskId)) return error(res, 404, 'task_not_found');
    try {
      const correspondence = gcp.createCorrespondence({
        taskId: req.params.taskId, pointId: req.body.pointId, imageFileId: req.body.imageFileId,
        pixelX: req.body.pixelX, pixelY: req.body.pixelY, createdBy: req.actorId,
      });
      repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.correspondence_created', entityType: 'gcp_correspondence',
        entityId: correspondence.id, details: { taskId: correspondence.taskId, pointId: correspondence.pointId, imageFileId: correspondence.imageFileId } });
      return res.status(201).json({ correspondence });
    } catch (caught) { return fail(caught, res, error); }
  });

  router.patch('/api/v1/gcp-correspondences/:id', authorize('viewer.gcp.write'), mutate, (req, res) => {
    if (!onlyKeys(req.body, ['pixelX', 'pixelY'])) return error(res, 400, 'invalid_correspondence');
    try {
      const correspondence = gcp.updateCorrespondence(req.params.id, req.body);
      if (!correspondence) return error(res, 404, 'gcp_correspondence_not_found');
      repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.correspondence_updated', entityType: 'gcp_correspondence', entityId: correspondence.id });
      return res.json({ correspondence });
    } catch (caught) { return fail(caught, res, error); }
  });

  router.delete('/api/v1/gcp-correspondences/:id', authorize('viewer.gcp.write'), mutate, (req, res) => {
    const current = gcp.getCorrespondence(req.params.id);
    if (!current) return error(res, 404, 'gcp_correspondence_not_found');
    gcp.deleteCorrespondence(current.id);
    repository.audit({ actorType: 'admin', actorId: req.actorId, action: 'gcp.correspondence_deleted', entityType: 'gcp_correspondence', entityId: current.id,
      details: { taskId: current.taskId, pointId: current.pointId, imageFileId: current.imageFileId } });
    return res.status(204).end();
  });

  return gcp;
}

module.exports = { mountGcpRoutes };
