// Checkpoint accuracy against the processed DSM. Synthetic points and rasters only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fromFile, writeArrayBuffer } from 'geotiff';
import { createUtmProjection } from '../utm-conversion.mjs';
import { checkpointReport } from '../server/gcpCheckpointReport.mjs';
import { openDatabase } from '../server/database.js';
import { parseGcpInterchange } from '../server/gcpImport.js';
import { GcpRepository } from '../server/gcpRepository.js';
import { ProcessingRepository } from '../server/processingRepository.js';

const zone16 = createUtmProjection({ zoneLon0Deg: -87, hemisphere: 'N' });

// A 6 x 6, 1 m DSM whose top-left corner sits 3 m west and 3 m north of (lat, lon).
function dsmAround(t, lat, lon, values, extra = {}) {
  const [e, n] = zone16.latLonToUtm(lat, lon);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-checkpoints-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'dsm.tif');
  fs.writeFileSync(file, Buffer.from(writeArrayBuffer(new Float32Array(values), {
    width: 6, height: 6, ModelPixelScale: [1, 1, 0], ModelTiepoint: [0, 0, 0, e - 3, n + 3, 0],
    ProjectedCSTypeGeoKey: 32616, GTModelTypeGeoKey: 1, GTRasterTypeGeoKey: 1, ...extra,
  })));
  return file;
}

const point = (externalId, latitude, longitude, elevationM) => ({ externalId, label: externalId, latitude, longitude, elevationM, marks: [{ image: 'a.jpg', pixelX: 1, pixelY: 1 }] });

test('vertical residual is DSM minus surveyed NAVD88 elevation, with RMSE over the points inside the DSM', async (t) => {
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(250));
  const report = await checkpointReport({ checkpoints: [point('CHK1', 44.5, -89.5, 249.97), point('CHK2', 44.50001, -89.50001, 250.05), point('FAR', 44.6, -89.5, 250)], dsmPath: file });
  const byId = Object.fromEntries(report.points.map((row) => [row.externalId, row]));
  assert.ok(Math.abs(byId.CHK1.dzM - 0.03) < 1e-4, JSON.stringify(byId.CHK1));
  assert.ok(Math.abs(byId.CHK2.dzM + 0.05) < 1e-4);
  assert.equal(byId.CHK1.status, 'measured');
  assert.equal(byId.FAR.status, 'outside_dsm');
  assert.equal(byId.FAR.dzM, null);
  assert.equal(report.summary.measuredCount, 2);
  assert.ok(Math.abs(report.summary.rmseZM - Math.sqrt((0.03 ** 2 + 0.05 ** 2) / 2)) < 1e-4);
  assert.ok(Math.abs(report.summary.meanZM - (-0.01)) < 1e-4);
  assert.ok(Math.abs(report.summary.maxAbsZM - 0.05) < 1e-4);
  assert.equal(report.summary.horizontal, 'not_measured');
  assert.equal(report.dsm.crs, 'EPSG:32616');
});

test('bilinear sampling follows a sloped DSM between pixel centres', async (t) => {
  // Each column is 0.1 m higher than the one to its west.
  const values = []; for (let row = 0; row < 6; row += 1) for (let col = 0; col < 6; col += 1) values.push(250 + col * 0.1);
  const file = dsmAround(t, 44.5, -89.5, values);
  const report = await checkpointReport({ checkpoints: [point('CHK1', 44.5, -89.5, 250.3)], dsmPath: file });
  // The point is exactly 3 m east of the west edge: between centres 2.5 (250.2) and 3.5 (250.3), halfway.
  assert.ok(Math.abs(report.points[0].dsmZM - 250.25) < 1e-3, JSON.stringify(report.points[0]));
});

const gridLatitude = 44.5, gridLongitude = -89.5;
const [gridEast, gridNorth] = zone16.latLonToUtm(gridLatitude, gridLongitude);
const gridValues = Array.from({ length: 36 }, (_, index) => 100 + 10 * (index % 6) + 20 * Math.floor(index / 6));

function testGrid(t, rasterType, x, y) {
  return dsmAround(t, gridLatitude, gridLongitude, gridValues, {
    GTRasterTypeGeoKey: rasterType,
    ModelTiepoint: [0, 0, 0, gridEast - x, gridNorth + y, 0],
  });
}

async function sampleGrid(file) {
  const { points: [row] } = await checkpointReport({
    checkpoints: [point('GRID', gridLatitude, gridLongitude, 100)], dsmPath: file,
  });
  return [row.status, row.dsmZM, row.dzM];
}

test('the same world point interpolates the same samples on area, point and untyped grids', async (t) => {
  // The three rasters place the same sample centres at identical world coordinates.
  // Their tiepoints differ by half a cell because the area formats reference a corner.
  for (const [rasterType, offset] of [[1, 0.5], [2, 0], [undefined, 0.5]]) {
    const file = testGrid(t, rasterType, 1.25 + offset, 2.5 + offset);
    const tiff = await fromFile(file);
    try {
      assert.equal((await tiff.getImage()).getGeoKeys().GTRasterTypeGeoKey, rasterType);
    } finally {
      await tiff.close();
    }
    assert.deepEqual(await sampleGrid(file), ['measured', 162.5, 62.5]);
  }
});

test('point grids end at the last sample while area grids retain their outer cell edges', async (t) => {
  for (const [x, y, expected] of [[0, 0, 100], [5, 5, 250]]) {
    assert.deepEqual(await sampleGrid(testGrid(t, 2, x, y)), ['measured', expected, expected - 100]);
  }
  for (const [x, y] of [[-0.25, 2], [2, -0.25], [5.25, 2], [2, 5.25]]) {
    assert.deepEqual(await sampleGrid(testGrid(t, 2, x, y)), ['outside_dsm', null, null]);
  }
  for (const [x, y, expected] of [[0, 0, 100], [6, 6, 250]]) {
    assert.deepEqual(await sampleGrid(testGrid(t, 1, x, y)), ['measured', expected, expected - 100]);
  }
  assert.deepEqual(await sampleGrid(testGrid(t, 1, 6.25, 2)), ['outside_dsm', null, null]);
});

test('fractional point grids measure their final projected samples without admitting exterior points', async (t) => {
  const latitude = 0, longitude = -87, spacing = 0.1;
  const [east, north] = zone16.latLonToUtm(latitude, longitude);
  const lastColumn = east - 2 * spacing, lastRow = north + 3 * spacing;
  const heights = Array.from({ length: 12 }, (_, i) => 100 + i);
  const checkpoint = point('FRACTIONAL-EDGE', latitude, longitude, 100);

  const cases = [
    { origin: [lastColumn, north + spacing], values: heights, expected: ['measured', 105, 5] },
    { origin: [east, lastRow], values: heights, expected: ['measured', 109, 9] },
    { origin: [lastColumn, lastRow], values: heights, expected: ['measured', 111, 11] },
    { origin: [lastColumn - 0.01, lastRow], values: heights, expected: ['outside_dsm', null, null] },
    { origin: [lastColumn, lastRow + 0.01], values: heights, expected: ['outside_dsm', null, null] },
    {
      // The existing no-data policy refuses an invalid neighbor even when its weight is zero.
      origin: [lastColumn, lastRow], values: heights.map((height, i) => i === 7 ? -9999 : height),
      expected: ['no_dsm_value', null, null],
    },
  ];
  for (const { origin: [x, y], values, expected } of cases) {
    const dsmPath = dsmAround(t, latitude, longitude, values, {
      width: 3, height: 4, ModelPixelScale: [spacing, spacing, 0], ModelTiepoint: [0, 0, 0, x, y, 0],
      GTRasterTypeGeoKey: 2, GDAL_NODATA: '-9999',
    });
    const { points: [row] } = await checkpointReport({ checkpoints: [checkpoint], dsmPath });
    assert.deepEqual([row.status, row.dsmZM, row.dzM], expected, 'fractional grid sample');
  }
});

test('nodata around a checkpoint is reported, not guessed', async (t) => {
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(-9999), { GDAL_NODATA: '-9999' });
  const report = await checkpointReport({ checkpoints: [point('CHK1', 44.5, -89.5, 250)], dsmPath: file });
  assert.equal(report.points[0].status, 'no_dsm_value');
  assert.equal(report.summary.measuredCount, 0);
  assert.equal(report.summary.rmseZM, null);
});

test('DSM heights in US survey feet are converted to metres', async (t) => {
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(820), { VerticalUnitsGeoKey: 9003 });
  const report = await checkpointReport({ checkpoints: [point('CHK1', 44.5, -89.5, 820 * 1200 / 3937)], dsmPath: file });
  assert.ok(Math.abs(report.points[0].dzM) < 1e-4);
});

test('a DSM that is not WGS84 UTM is refused', async (t) => {
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(250), { ProjectedCSTypeGeoKey: 6610 });
  await assert.rejects(checkpointReport({ checkpoints: [point('CHK1', 44.5, -89.5, 250)], dsmPath: file }), { code: 'checkpoint_report_crs_unsupported' });
});

test('a frozen NAD83(2011) point is disclosed but never sampled with the WGS84 transform', async (t) => {
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(250));
  const nad = { ...point('NAD', 44.5, -89.5, 250), outputCrs: 'EPSG:6318', frameStatus: 'declared',
    coordinateSystem: 'NAD83(2011) / Synthetic Grid (ftUS) + NAVD88 height (ftUS)', verticalDatum: 'NAVD88', linearUnit: 'ftUS', elevationSource: 'Elevation' };
  const wgs = { ...point('WGS', 44.5, -89.5, 249), outputCrs: 'EPSG:4326', frameStatus: 'declared' };
  const fallback = { ...point('UNKNOWN', 44.5, -89.5, 250), outputCrs: 'EPSG:4326', frameStatus: 'unverified_fallback' };
  const report = await checkpointReport({ checkpoints: [nad, wgs, fallback], dsmPath: file });
  assert.deepEqual(report.points.map(row => [row.externalId, row.status, row.dsmZM, row.dzM]), [
    ['NAD', 'unsupported_frame', null, null], ['WGS', 'measured', 250, 1], ['UNKNOWN', 'unsupported_frame', null, null],
  ]);
  assert.deepEqual([report.points[0].coordinateSystem, report.points[0].verticalDatum, report.points[0].linearUnit, report.points[0].elevationSource],
    [nad.coordinateSystem, nad.verticalDatum, nad.linearUnit, nad.elevationSource]);
  assert.deepEqual([report.summary.checkpointCount, report.summary.measuredCount, report.summary.rmseZM], [3, 1, 1]);
});

test('an unsupported point stays visible when no checkpoint has a validated transform', async (t) => {
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(250), { ProjectedCSTypeGeoKey: 6610 });
  const nad = { ...point('NAD', 44.5, -89.5, 250), outputCrs: 'EPSG:6318', frameStatus: 'declared' };
  const report = await checkpointReport({ checkpoints: [nad], dsmPath: file });
  assert.deepEqual([report.points[0].status, report.points[0].dsmZM, report.points[0].dzM], ['unsupported_frame', null, null]);
  assert.deepEqual([report.summary.checkpointCount, report.summary.measuredCount, report.summary.rmseZM], [1, 0, null]);
});

const sourceFormat = 'emlid-all-columns-v1';
const supported = { id: 'GOOD', cs: 'WGS84 + NAVD88 (m)', elevation: 249, measured: true };
const compound = { id: 'BAD', cs: 'WGS84 + NGVD29 (m)', elevation: 240 };
const independent = { id: 'BAD', cs: 'WGS84', verticalDatum: 'NGVD29', elevation: 240 };

for (const [name, specs, includeControl] of [
  ['supported WGS84 + NAVD88 checkpoint measures 1 m', [supported], false],
  ['checkpoint-only unsupported compound height is disclosed without measurement', [compound], false],
  ['checkpoint-only unsupported independent height is disclosed without measurement', [independent], false],
  ['mixed checkpoints summarize only the supported row, not the unsupported row or solve control', [supported, compound], true],
]) test(`frozen report: ${name}`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-checkpoint-snapshot-'));
  const db = openDatabase(path.join(root, 'viewer.sqlite'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const processing = new ProcessingRepository(db), gcp = new GcpRepository(db);
  const project = processing.createProject({ displayName: 'Synthetic checkpoints' });
  const dataset = processing.createDataset({ projectId: project.id, displayName: 'Synthetic', storageMode: 'managed', rootKey: 'datasets', relativePath: 'synthetic' });
  processing.finalizeDataset(dataset.id, [{ id: 'photo', relativePath: 'a.jpg', byteSize: 10, sha256: 'a'.repeat(64),
    contentType: 'image/jpeg', metadata: { width: 4000, height: 3000, gps: { latitude: 44.5, longitude: -89.5 } } }], 'b'.repeat(64));
  const task = processing.createTask({ projectId: project.id, datasetId: dataset.id, displayName: 'Synthetic report' });
  const expected = new Map(), setIds = [];
  for (const { id, cs, verticalDatum, elevation } of specs) {
    const controlRow = includeControl && id === 'GOOD' ? `CONTROL,GCP,1000,2000,225,-89.5,44.5,200,${cs}\n` : '';
    const content = `Name,Code,Easting,Northing,Elevation,Longitude,Latitude,Ellipsoidal height,CS name\n${id},CP,1000,2000,${elevation},-89.5,44.5,200,${cs}\n${controlRow}`;
    const parsed = parseGcpInterchange({ format: sourceFormat, content, declarations: { linearUnit: 'm', verticalDatum } });
    const set = gcp.importSet({ datasetId: dataset.id, displayName: id, sourceFormat, sourceSha256: parsed.sourceSha256,
      sourceContent: content, crs: parsed.crs, elevationUnits: parsed.elevationUnits, provenance: parsed.provenance, points: parsed.points });
    setIds.push(set.id);
    for (const p of set.points) {
      assert.equal(p.role, p.externalId === 'CONTROL' ? 'control' : 'checkpoint');
      assert.equal(p.included, true);
      gcp.createCorrespondence({ taskId: task.id, pointId: p.id, imageFileId: 'photo', pixelX: 5, pixelY: 6 });
    }
    expected.set(id, { externalId: id, label: id, elevationM: elevation, markCount: 1, coordinateSystem: cs, sourceFormat,
      outputCrs: 'EPSG:4326', frameStatus: 'declared', verticalDatum: verticalDatum ?? cs, linearUnit: 'm', elevationSource: 'Elevation' });
  }
  // Only local queue metadata is created; nothing runs the synthetic provider.
  const provider = processing.upsertProvider({ type: 'nodeodm', displayName: 'Uncontacted synthetic provider', endpoint: 'http://127.0.0.1:1', enabled: true });
  const attempt = processing.createAttempt({ taskId: task.id, providerId: provider.id });
  assert.equal(processing.getAttemptGcpSnapshot(attempt.id)?.content ?? null,
    includeControl ? 'EPSG:4326\n-89.5 44.5 225 5 6 a.jpg CONTROL\n' : null);
  const frozen = processing.getAttemptGcpCheckpoints(attempt.id);
  const stored = db.prepare('SELECT content_json, sha256 FROM processing_attempt_gcp_checkpoints WHERE attempt_id=?');
  const original = stored.get(attempt.id);
  assert.equal(frozen.sha256, createHash('sha256').update(original.content_json).digest('hex'));
  assert.equal(frozen.sha256, original.sha256);
  assert.deepEqual(frozen.content.points.map(p => p.externalId).sort(), [...expected.keys()].sort());
  for (const p of frozen.content.points) {
    assert.deepEqual([p.longitude, p.latitude, p.ellipsoidalHeightM], [-89.5, 44.5, 200]);
  }
  const change = db.prepare('UPDATE gcp_import_provenance SET coordinate_system=?, vertical_datum=? WHERE set_id=?');
  for (const id of setIds) assert.equal(change.run('changed', 'changed', id).changes, 1);
  const retained = processing.getAttemptGcpCheckpoints(attempt.id);
  assert.deepEqual(retained, frozen);
  const file = dsmAround(t, 44.5, -89.5, new Array(36).fill(250), { VerticalUnitsGeoKey: 9001 });
  const report = await checkpointReport({ checkpoints: retained.content.points, dsmPath: file });
  assert.deepEqual(stored.get(attempt.id), original, 'reporting must not change frozen snapshot bytes or digest');
  assert.deepEqual(report.points.map(row => row.externalId).sort(), [...expected.keys()].sort());
  for (const row of report.points) {
    const { status, dsmZM, dzM, ...provenance } = row;
    assert.deepEqual(provenance, expected.get(row.externalId));
    const measured = specs.find(spec => spec.id === row.externalId).measured;
    assert.deepEqual([status, dsmZM, dzM], measured ? ['measured', 250, 1] : ['unsupported_frame', null, null],
      'Unsupported height must remain visible but unmeasured');
  }
  const measuredCount = specs.filter(spec => spec.measured).length;
  const residual = measuredCount ? 1 : null;
  assert.deepEqual(report.summary, { checkpointCount: specs.length, measuredCount, horizontal: 'not_measured',
    meanZM: residual, rmseZM: residual, maxAbsZM: residual });
  assert.equal(report.dsm.verticalFactor, measuredCount ? 1 : null, 'unsupported-only checkpoints must not make the raster eligible');
});
