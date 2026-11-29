'use strict';

// Control points vs checkpoints, and the NAVD88 height contract of gcp_list.txt.
// Every coordinate here is invented; no client data.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { openDatabase } = require('../server/database');
const { ProcessingRepository } = require('../server/processingRepository');
const { GcpRepository } = require('../server/gcpRepository');
const { parseGcpInterchange } = require('../server/gcpImport');

const FT_US = 1200 / 3937;
const CS = 'NAD83(2011) / WISCRS Dodge and Jefferson (ftUS) + NAVD88 height (ftUS)';
// Emlid Flow "CSV" export columns (subset that matters plus extras Emlid writes).
const EMLID = [
  'Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,Origin,Easting RMS,Northing RMS,Elevation RMS,CS name',
  `GCP1,GCP,1000.000,2000.000,820.000,nail,-89.5000000,44.5000000,706.600,Global,0.03,0.03,0.05,${CS}`,
  `GCP2,,1100.000,2000.000,821.000,nail,-89.4996000,44.5000000,707.600,Global,0.03,0.03,0.05,${CS}`,
  `CHK1,CP,1050.000,2050.000,822.500,nail,-89.4998000,44.5001500,709.100,Global,0.03,0.03,0.05,${CS}`,
].join('\n') + '\n';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ltds-gcp-roles-'));
  const database = openDatabase(path.join(root, 'viewer.sqlite'));
  t.after(() => { database.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { database, processing: new ProcessingRepository(database), gcp: new GcpRepository(database) };
}

function datasetWithPhotos(c, names) {
  const project = c.processing.createProject({ displayName: 'Survey' });
  const draft = c.processing.createDataset({ projectId: project.id, displayName: 'Flight', storageMode: 'managed', rootKey: 'datasets', relativePath: crypto.randomUUID() });
  const files = names.map((name, index) => ({ id: `img${index}`, relativePath: name, byteSize: 10, sha256: crypto.createHash('sha256').update(name).digest('hex'),
    contentType: 'image/jpeg', metadata: { width: 4000, height: 3000, gps: { latitude: 44.5, longitude: -89.5 } } }));
  c.processing.finalizeDataset(draft.id, files, 'a'.repeat(64));
  return { project, dataset: draft, files };
}

function importEmlid(c, datasetId, content = EMLID, declarations) {
  const parsed = parseGcpInterchange({ format: 'emlid-all-columns-v1', content, declarations });
  return c.gcp.importSet({ datasetId, displayName: 'Emlid', sourceFormat: 'emlid-all-columns-v1', sourceSha256: parsed.sourceSha256,
    sourceContent: content, crs: parsed.crs, elevationUnits: parsed.elevationUnits, provenance: parsed.provenance, points: parsed.points });
}

test('schema 93 adds a control/checkpoint role that defaults to control', (t) => {
  const c = fixture(t);
  assert.equal(c.database.prepare('SELECT name FROM schema_migrations WHERE version=93').get()?.name, 'gcp_point_roles');
  const column = c.database.prepare('PRAGMA table_info(gcp_points)').all().find((row) => row.name === 'role');
  assert.equal(column?.notnull, 1);
  assert.equal(column?.dflt_value, "'control'");
  assert.ok(c.database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='processing_attempt_gcp_checkpoints'").get());
});

test('Emlid Code column marks checkpoints; blank or other codes stay control', () => {
  const parsed = parseGcpInterchange({ format: 'emlid-all-columns-v1', content: EMLID });
  assert.deepEqual(parsed.points.map((point) => [point.externalId, point.role]), [['GCP1', 'control'], ['GCP2', 'control'], ['CHK1', 'checkpoint']]);
});

test('generic CSV accepts an optional role column and rejects unknown roles', () => {
  const base = 'point_id,label,latitude,longitude,elevation_m,role\n';
  const parsed = parseGcpInterchange({ format: 'generic-csv-v1', content: `${base}A,A,44.5,-89.5,250,control\nB,B,44.5,-89.4,251,checkpoint\nC,C,44.4,-89.5,252,\n` });
  assert.deepEqual(parsed.points.map((point) => point.role), ['control', 'checkpoint', 'control']);
  assert.throws(() => parseGcpInterchange({ format: 'generic-csv-v1', content: `${base}A,A,44.5,-89.5,250,maybe\n` }),
    (error) => error.code === 'invalid_gcp_input');
});

test('a point role can be changed and is returned with the point', (t) => {
  const c = fixture(t), { dataset } = datasetWithPhotos(c, ['a.jpg']);
  const set = importEmlid(c, dataset.id), point = set.points.find((row) => row.externalId === 'GCP2');
  assert.equal(point.role, 'control');
  assert.equal(c.gcp.updatePoint(point.id, { role: 'checkpoint' }).role, 'checkpoint');
  assert.throws(() => c.gcp.updatePoint(point.id, { role: 'other' }), (error) => error.code === 'invalid_gcp_point');
});

test('submit sends controls only, with labels and NAVD88 heights, and freezes checkpoints separately', (t) => {
  const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['DJI_0001.JPG', 'DJI_0002.JPG']);
  const set = importEmlid(c, dataset.id), byName = Object.fromEntries(set.points.map((point) => [point.externalId, point]));
  const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
  c.gcp.createCorrespondence({ taskId: task.id, pointId: byName.GCP1.id, imageFileId: 'img0', pixelX: 100, pixelY: 200 });
  c.gcp.createCorrespondence({ taskId: task.id, pointId: byName.GCP2.id, imageFileId: 'img1', pixelX: 300, pixelY: 400 });
  c.gcp.createCorrespondence({ taskId: task.id, pointId: byName.CHK1.id, imageFileId: 'img0', pixelX: 500, pixelY: 600 });
  const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  const attempt = c.processing.createAttempt({ taskId: task.id, providerId: provider.id, options: { 'use-exif': true, 'feature-quality': 'high' } });

  const list = c.processing.getAttemptGcpSnapshot(attempt.id);
  const lines = list.content.trimEnd().split('\n');
  assert.equal(lines[0], 'EPSG:6318');
  assert.equal(lines.length, 3, 'checkpoint CHK1 must not reach the solve');
  assert.ok(!list.content.includes('CHK1'));
  // Height contract: z is the Emlid Elevation (NAVD88) in metres, never the ellipsoidal height.
  // 820.000 ftUS = 249.936500 m; the ellipsoidal 706.600 ftUS (215.37 m) would sit ~34.6 m lower.
  const [x, y, z, px, py, image, label] = lines[1].split(' ');
  assert.deepEqual([x, y, px, py, image, label], ['-89.5', '44.5', '100', '200', 'DJI_0001.JPG', 'GCP1']);
  assert.ok(Math.abs(Number(z) - 820 * FT_US) < 1e-6, `z ${z} is NAVD88 metres`);
  assert.ok(Math.abs(Number(z) - 706.6 * FT_US) > 30);
  assert.equal(lines[2].split(' ')[6], 'GCP2');

  const checkpoints = c.processing.getAttemptGcpCheckpoints(attempt.id);
  assert.equal(checkpoints.content.verticalDatum, CS);
  assert.deepEqual(checkpoints.content.points.map((point) => point.externalId), ['CHK1']);
  const chk = checkpoints.content.points[0];
  assert.deepEqual([chk.coordinateSystem, chk.sourceFormat, chk.outputCrs, chk.frameStatus, chk.elevationSource, chk.linearUnit],
    [CS, 'emlid-all-columns-v1', 'EPSG:6318', 'declared', 'Elevation', 'ftUS']);
  const getMetadata = () => c.processing.getAttemptProvenance(attempt.id).submission.generatedGcp;
  const metadata = getMetadata();
  assert.deepEqual(metadata, { outputCrs: 'EPSG:6318', frameStatus: 'declared', sourceFrames: [{
    sourceFormat: chk.sourceFormat, coordinateSystem: CS, verticalDatum: CS, linearUnit: 'ftUS', elevationSource: 'Elevation',
    outputCrs: 'EPSG:6318', frameStatus: 'declared',
  }] });
  const {snapshotSha256, ...payload} = c.processing.getAttemptProvenance(attempt.id).submission;
  const canonical = JSON.stringify(payload, (_key, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  assert.equal(snapshotSha256, crypto.createHash('sha256').update(canonical).digest('hex'));
  assert.ok(Math.abs(chk.elevationM - 822.5 * FT_US) < 1e-6);
  assert.ok(Math.abs(chk.ellipsoidalHeightM - 709.1 * FT_US) < 1e-6);
  assert.deepEqual(chk.marks, [{ image: 'DJI_0001.JPG', pixelX: 500, pixelY: 600 }]);
  assert.throws(() => c.database.prepare('DELETE FROM processing_attempt_gcp_checkpoints WHERE attempt_id=?').run(attempt.id), /immutable/);

  // ODM ignores gcp_list.txt when use-exif is on, so a GCP attempt always turns it off.
  const stored = c.processing.getAttempt(attempt.id).options;
  assert.equal(stored['use-exif'], false);
  assert.equal(stored['feature-quality'], 'high');
  c.gcp.updatePoint(byName.CHK1.id, { elevationM: 123 });
  c.database.prepare('UPDATE gcp_import_provenance SET coordinate_system=?,vertical_datum=? WHERE set_id=?').run('WGS84', 'changed', set.id);
  assert.deepEqual(c.processing.getAttemptGcpSnapshot(attempt.id), list);
  assert.deepEqual(c.processing.getAttemptGcpCheckpoints(attempt.id), checkpoints);
  assert.deepEqual(getMetadata(), metadata);
});

test('an attempt with only checkpoint marks sends no gcp_list.txt but keeps the checkpoints', (t) => {
  const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['a.jpg']);
  const set = importEmlid(c, dataset.id), chk = set.points.find((point) => point.externalId === 'CHK1');
  const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
  c.gcp.createCorrespondence({ taskId: task.id, pointId: chk.id, imageFileId: 'img0', pixelX: 5, pixelY: 6 });
  const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  const attempt = c.processing.createAttempt({ taskId: task.id, providerId: provider.id, options: { 'use-exif': true } });
  assert.equal(c.processing.getAttemptGcpSnapshot(attempt.id), null);
  assert.equal(c.processing.getAttemptGcpCheckpoints(attempt.id).content.points.length, 1);
  assert.equal(c.processing.getAttempt(attempt.id).options['use-exif'], true);
});

test('Include independently freezes enabled controls and checkpoints without removing either role’s marks', (t) => {
  const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['a.jpg']);
  const set = importEmlid(c, dataset.id);
  const [excludedCheckpoint, enabledControl, excludedControl] = set.points;
  const enabledCheckpoint = c.gcp.updatePoint(excludedControl.id, { role: 'checkpoint' });
  // Use a second set so both control states and both checkpoint states are present.
  const other = importEmlid(c, dataset.id).points.find(point=>point.externalId==='GCP2');
  const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
  const points = [excludedCheckpoint, enabledControl, enabledCheckpoint, other];
  const marks = points.map((point,index)=>c.gcp.createCorrespondence({taskId:task.id,pointId:point.id,imageFileId:'img0',pixelX:10+index,pixelY:20}));
  const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  const start = () => c.processing.createAttempt({taskId:task.id,providerId:provider.id,options:{'use-exif':true}});
  const snapshot = id => [c.processing.getAttemptGcpSnapshot(id),c.processing.getAttemptGcpCheckpoints(id)];
  const save = (point,included)=>c.gcp.setPointInclusion({datasetId:dataset.id,setId:point.setId,pointId:point.id,included});
  const before = start(), original = snapshot(before.id);
  c.processing.cancelAttempt(before.id);
  save(excludedCheckpoint,false);save(other,false);
  const filtered = start(), [solve, report] = snapshot(filtered.id);
  assert.equal(solve.correspondenceCount,1);
  const [header,line]=solve.content.trimEnd().split('\n');
  assert.equal(header,'EPSG:6318');
  const [x,y,z,px,py,image,label]=line.split(' ');
  assert.deepEqual([x,y,px,py,image,label],['-89.5','44.5','11','20','a.jpg','GCP1']);
  assert.ok(Math.abs(Number(z)-820*FT_US)<1e-6);
  assert.deepEqual(report.content.points.map(point=>point.pointId),[enabledCheckpoint.id]);
  assert.deepEqual(snapshot(before.id),original);
  c.processing.cancelAttempt(filtered.id);
  for(const point of [enabledControl,enabledCheckpoint])save(point,false);
  const off=start();assert.deepEqual(snapshot(off.id),[null,null]);
  assert.equal(off.options['use-exif'],true);
  c.processing.cancelAttempt(off.id);
  for(const point of points)save(point,true);
  const again=start(), [restoredSolve,restoredReport]=snapshot(again.id);
  assert.equal(restoredSolve.sha256,original[0].sha256);
  assert.deepEqual(restoredReport.content.points,original[1].content.points);
  assert.deepEqual(snapshot(filtered.id),[solve,report]);
  assert.deepEqual(marks.map(mark=>c.gcp.getCorrespondence(mark.id)),marks);
});

test('mixed marked frames block attempt creation until the incompatible control is excluded', (t) => {
  const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['a.jpg']);
  const nad = importEmlid(c, dataset.id).points.find(point => point.role === 'control');
  const content = 'point_id,label,latitude,longitude,elevation_m\nWGS,WGS,44.5,-89.5,250\n';
  const parsed = parseGcpInterchange({ format: 'generic-csv-v1', content });
  const [wgs] = c.gcp.importSet({ ...parsed, datasetId: dataset.id, sourceFormat:'generic-csv-v1', sourceContent: content }).points;
  const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
  for (const point of [nad, wgs]) c.gcp.createCorrespondence({ taskId: task.id, pointId: point.id, imageFileId: 'img0', pixelX: 5, pixelY: 6 });
  const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  const start = () => c.processing.createAttempt({ taskId: task.id, providerId: provider.id });
  assert.throws(start, { code: 'gcp_incompatible_frames' });
  assert.equal(c.database.prepare('SELECT COUNT(*) n FROM processing_attempts').get().n, 0);
  assert.equal(c.database.prepare('SELECT COUNT(*) n FROM processing_jobs').get().n, 0);
  c.gcp.setPointInclusion({ datasetId: dataset.id, setId: wgs.setId, pointId: wgs.id, included: false });
  const attempt = start();
  assert.match(c.processing.getAttemptGcpSnapshot(attempt.id).content, /^EPSG:6318\n[^\n]+ GCP1\n$/);
  assert.equal(c.gcp.listCorrespondences(task.id).length, 2);
});

const qualified = (grid, unit, height) => `NAD83(2011) / ${grid} (${unit}) + ${height} height (${unit})`;
const model = 'NAVD88(GEOID18)', dodge = 'WISCRS Dodge and Jefferson', dane = 'WISCRS Dane';
for (const [name, sources, expected] of [
  ['contradictory geography', [[qualified('GDA2020', 'ftUS', model)]], 'gcp_unsupported_frame'],
  ['WGS84 contradicts EPSG:6318', [['WGS84 / EPSG:6318']], 'gcp_unsupported_frame'],
  ['unsupported separate height', [['EPSG:6318', 'NGVD29']], 'gcp_unsupported_frame'],
  ['unsupported compound height', [[qualified(dane, 'm', 'NGVD29')]], 'gcp_unsupported_frame'],
  ['contradictory separate height', [[qualified(dodge, 'ftUS', model), 'NAVD88']], 'gcp_unsupported_frame'],
  ['mixed vertical datums', [[CS], [qualified(dane, 'm', 'EGM96')]], 'gcp_incompatible_frames'],
  ['mixed vertical qualifiers', [[CS], [qualified(dane, 'm', model)]], 'gcp_incompatible_frames'],
  ['two named unsupported sets', [['Local grid'], ['Local grid']], 'gcp_unsupported_frame'],
  ['separate WISCRS grids and original units', [[qualified(dodge, 'ftUS', model)], [qualified(dane, 'm', model), model]], 'EPSG:6318'],
  ['one named unsupported set', [['Local grid']], 'gcp_unsupported_frame'],
  ['excluded contradictory geography', [[qualified(dodge, 'ftUS', model)], [qualified('GDA2020', 'm', model), undefined, false]], 'EPSG:6318'],
]) test(`attempt admission: ${name}`, t => {
  const c = fixture(t), {project, dataset} = datasetWithPhotos(c, ['a.jpg', 'b.jpg']);
  const task = c.processing.createTask({projectId:project.id, datasetId:dataset.id, displayName:'Model'});
  const provider = c.processing.upsertProvider({type:'nodeodm', displayName:'ODM', endpoint:'http://127.0.0.1:3000', enabled:true});
  sources.forEach(([cs, verticalDatum, included = true], index) => {
    const content = `Name,Easting,Northing,Elevation,Latitude,Longitude,Ellipsoidal height,CS name\nS${index},870661.1088786493,647909.6551044215,890,43.25,-88.75,910,${cs}\n`;
    const [point] = importEmlid(c, dataset.id, content, {linearUnit:cs.includes('(m)')?'m':'ftUS', verticalDatum}).points;
    if (!included) c.gcp.setPointInclusion({datasetId:dataset.id,setId:point.setId,pointId:point.id,included});
    for (const imageFileId of index ? ['img1'] : ['img0', 'img1'])
      c.gcp.createCorrespondence({taskId:task.id,pointId:point.id,imageFileId,pixelX:10,pixelY:20});
  });
  const start = () => c.processing.createAttempt({taskId:task.id,providerId:provider.id});
  if (expected.startsWith('gcp_')) {
    assert.throws(start, {code:expected});
    for (const suffix of ['attempts','jobs','attempt_gcp_snapshots','attempt_gcp_checkpoints'])
      assert.equal(c.database.prepare(`SELECT COUNT(*) n FROM processing_${suffix}`).get().n, 0);
    assert.deepEqual(c.processing.getTask(task.id), task);
  } else {
    const lines = c.processing.getAttemptGcpSnapshot(start().id).content.trimEnd().split('\n');
    assert.equal(lines.shift(), expected);
    assert.deepEqual(lines, ['-88.75 43.25 271.27254255 10 20 a.jpg S0', '-88.75 43.25 271.27254255 10 20 b.jpg S0',
      ...(sources.length > 1 && sources[1][2] !== false ? ['-88.75 43.25 890 10 20 b.jpg S1'] : [])]);
  }
});

for (const [cs, verticalDatum] of [
  ['EPSG:26916 (m)'],
  ['NAD83(2011) / Grid (ftUS)'],
  ['WGS84 + local survey grid'],
  ['WGS84 + NGVD29 (m)'],
  ['WGS84 + NGVD29 height (m)'],
  ['WGS84 + Ordnance Datum Newlyn'],
  ['WGS84', 'NGVD29'],
  ['WGS84 + NAVD88 (m) + NGVD29 (m)'],
  ['WGS84 + NAVD88 (m) + NAVD88 (m)'],
  ['WGS84 + NAVD88 (m) + EPSG:4326'],
  ['WGS84 + NAVD88 (m) +'],
  ['WGS84 ++ NAVD88 (m)'],
  ['WGS84 + NAVD88 (m) junk'],
  ['WGS84 + NAVD88(GEOID12) (m)'],
  ['WGS84 + NAVD88 (m)', 'NAVD88 (m) + NGVD29 (m)'],
  ['WGS84 + NAVD88 (m)', 'EGM96'],
]) test(`attempt refuses ${verticalDatum ?? cs} without writing solve or checkpoint state`, t => {
  const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['a.jpg']);
  const content = EMLID.replaceAll(CS, cs);
  const linearUnit = cs.includes('(ftUS)') ? 'ftUS' : 'm';
  const set = importEmlid(c, dataset.id, content, { linearUnit, verticalDatum });
  assert.deepEqual(set.provenance, {
    adapter: 'emlid-all-columns-v1', coordinateSystem: cs, verticalDatum: verticalDatum ?? cs,
    linearUnit, elevationSource: 'Elevation', geographicCrossCheck: 'Latitude/Longitude/Ellipsoidal height',
  });
  const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
  const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  for (const role of ['control', 'checkpoint']) {
    const point = set.points.find(row => row.role === role);
    c.gcp.createCorrespondence({ taskId: task.id, pointId: point.id, imageFileId: 'img0', pixelX: 5, pixelY: 6 });
  }
  const taskBefore = c.processing.getTask(task.id);
  assert.throws(() => c.processing.createAttempt({ taskId: task.id, providerId: provider.id }), { code: 'gcp_unsupported_frame' });
  for (const suffix of ['attempts', 'jobs', 'attempt_gcp_snapshots', 'attempt_gcp_checkpoints'])
    assert.equal(c.database.prepare(`SELECT COUNT(*) n FROM processing_${suffix}`).get().n, 0, suffix);
  assert.deepEqual(c.processing.getTask(task.id), taskBefore);
});

test('short and canonical WISCRS declarations freeze identical 6318 solve bytes with selected Elevation', t => {
  const snapshots = ['NAD83(2011) / WISCRS Dane (m) + NAVD88(GEOID18) height (m)',
    'NAD83(2011) / WISCRS Dane (m) + NAVD88(GEOID18) (m)'].map(cs => {
    const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['a.jpg']);
    const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
    const set = importEmlid(c, dataset.id, EMLID.replaceAll(CS, cs), { linearUnit: 'm' });
    assert.deepEqual(set.provenance, {
      adapter: 'emlid-all-columns-v1', coordinateSystem: cs, verticalDatum: cs,
      linearUnit: 'm', elevationSource: 'Elevation', geographicCrossCheck: 'Latitude/Longitude/Ellipsoidal height',
    });
    const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
    for (const role of ['control', 'checkpoint']) {
      const point = set.points.find(row => row.role === role);
      c.gcp.createCorrespondence({ taskId: task.id, pointId: point.id, imageFileId: 'img0', pixelX: 5, pixelY: 6 });
    }
    const attempt = c.processing.createAttempt({ taskId: task.id, providerId: provider.id });
    const snapshot = c.processing.getAttemptGcpSnapshot(attempt.id);
    assert.equal(snapshot.content, 'EPSG:6318\n-89.5 44.5 820 5 6 a.jpg GCP1\n');
    return snapshot.content;
  });
  assert.equal(snapshots[0], snapshots[1]);
});

test('standalone WISCRS with independent NAVD88 freezes 6318 controls and retains the checkpoint', t => {
  const c = fixture(t), { project, dataset } = datasetWithPhotos(c, ['a.jpg']);
  const cs = 'NAD83(2011) / WISCRS Dane (m)';
  const set = importEmlid(c, dataset.id, EMLID.replaceAll(CS, cs), { linearUnit: 'm', verticalDatum: 'NAVD88' });
  assert.deepEqual(set.provenance, {
    adapter: 'emlid-all-columns-v1', coordinateSystem: cs, verticalDatum: 'NAVD88',
    linearUnit: 'm', elevationSource: 'Elevation', geographicCrossCheck: 'Latitude/Longitude/Ellipsoidal height',
  });
  const task = c.processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Model' });
  const provider = c.processing.upsertProvider({ type: 'nodeodm', displayName: 'ODM', endpoint: 'http://127.0.0.1:3000', enabled: true });
  for (const role of ['control', 'checkpoint']) {
    const point = set.points.find(row => row.role === role);
    c.gcp.createCorrespondence({ taskId: task.id, pointId: point.id, imageFileId: 'img0', pixelX: 5, pixelY: 6 });
  }
  const attempt = c.processing.createAttempt({ taskId: task.id, providerId: provider.id });
  assert.equal(c.processing.getAttemptGcpSnapshot(attempt.id).content, 'EPSG:6318\n-89.5 44.5 820 5 6 a.jpg GCP1\n');
  const checkpoints = c.processing.getAttemptGcpCheckpoints(attempt.id);
  assert.equal(checkpoints.content.verticalDatum, 'NAVD88');
  assert.equal(checkpoints.content.points.length, 1);
  const [point] = checkpoints.content.points;
  assert.deepEqual([point.externalId, point.outputCrs, point.frameStatus, point.elevationM, point.ellipsoidalHeightM],
    ['CHK1', 'EPSG:6318', 'declared', 822.5, 709.1]);
  assert.deepEqual(point.marks, [{ image: 'a.jpg', pixelX: 5, pixelY: 6 }]);
});

for (const [role, otherPhoto] of [['control', 'another.jpg'], ['checkpoint', 'flight-b/a.jpg']]) {
  test(`foreign marked ${role} blocks override and retry (${otherPhoto}) before attempt effects`, t => {
    const c = fixture(t), {project, dataset} = datasetWithPhotos(c, ['flight-a/a.jpg']);
    const other = c.processing.createDataset({projectId:project.id,displayName:'Other flight',storageMode:'managed',rootKey:'datasets',relativePath:crypto.randomUUID()});
    c.processing.finalizeDataset(other.id,[{id:'other-image',relativePath:otherPhoto,byteSize:10,sha256:'b'.repeat(64),contentType:'image/jpeg'}],'b'.repeat(64));
    const task = c.processing.createTask({projectId:project.id,datasetId:dataset.id,displayName:'Model'});
    const provider = c.processing.upsertProvider({type:'nodeodm',displayName:'ODM',endpoint:'http://127.0.0.1:3000',enabled:true});
    const override = () => c.processing.createAttempt({taskId:task.id,datasetId:other.id,providerId:provider.id});
    const previous = override();
    assert.equal(previous.datasetId,other.id,'unmarked same-project overrides remain legal');
    assert.equal(c.processing.cancelAttempt(previous.id).status,'cancelled');
    const point = importEmlid(c,dataset.id).points.find(p=>p.role===role);
    c.gcp.createCorrespondence({taskId:task.id,pointId:point.id,imageFileId:'img0',pixelX:5,pixelY:6});
    const effects = () => ['attempts','jobs','attempt_gcp_snapshots','attempt_gcp_checkpoints'].map(s=>c.database.prepare(`SELECT * FROM processing_${s} ORDER BY rowid`).all());
    const baseline = effects(), taskBefore = c.processing.getTask(task.id);
    for (const start of [override, ()=>c.processing.retryAttempt(previous.id,'ops:synthetic')]) {
      assert.throws(start, {code:'gcp_dataset_mismatch'});
      assert.deepEqual(effects(),baseline);
      assert.deepEqual(c.processing.getTask(task.id),taskBefore);
    }
    c.gcp.setPointInclusion({datasetId:dataset.id,setId:point.setId,pointId:point.id,included:false});
    const next = c.processing.retryAttempt(previous.id,'ops:synthetic');
    assert.equal(next.datasetId,other.id);
    assert.equal(c.processing.getAttemptGcpSnapshot(next.id),null);
    assert.equal(c.processing.getAttemptGcpCheckpoints(next.id),null);
    assert.equal(c.gcp.listCorrespondences(task.id).length,1,'exclusion does not delete marks');
  });
}
