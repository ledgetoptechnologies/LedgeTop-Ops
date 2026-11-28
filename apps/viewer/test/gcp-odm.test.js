'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { odmGcpList, gcpOutputFrame } = require('../server/gcpOdm');
const { parseGcpInterchange } = require('../server/gcpImport');

test('canonical WGS84 correspondences serialize in ODM documented coordinate and pixel order', () => {
  assert.equal(odmGcpList([{
    longitude: -88.1002, latitude: 44.5001, elevationM: 243.84,
    pixelX: 120.5, pixelY: 240.25, relativePath: 'flight/IMG_0001.JPG',
  }]), 'EPSG:4326\n-88.1002 44.5001 243.84 120.5 240.25 IMG_0001.JPG\n');
  assert.equal(odmGcpList([]), null);
});

test('ODM serialization fails closed for ambiguous whitespace-delimited image names', () => {
  assert.throws(() => odmGcpList([{
    longitude: -88, latitude: 44, elevationM: 1, pixelX: 1, pixelY: 1,
    relativePath: 'image with spaces.jpg',
  }]), (error) => error.code === 'invalid_gcp_image_name');
});

const row = { longitude: -88.75, latitude: 43.25, elevationM: 271.25,
  ellipsoidalHeightM: 300, pixelX: 10, pixelY: 20, relativePath: 'a.jpg' };
const emlid = (coordinateSystem) => ({ ...row, coordinateSystem, sourceFormat: 'emlid-all-columns-v1' });

test('the NAD83(2011) declaration selects EPSG:6318 without changing XYZ', () => {
  assert.equal(odmGcpList([emlid('NAD83(2011) / WISCRS Dodge and Jefferson (ftUS) + NAVD88(GEOID18) height (ftUS)')]),
    'EPSG:6318\n-88.75 43.25 271.25 10 20 a.jpg\n');
  assert.match(odmGcpList([emlid('NAD83 (2011)')]), /^EPSG:6318\n/);
});

test('legacy, WGS84 and misleading declarations retain the 4326 wire fallback, not 6318', () => {
  for (const name of [null, 'WGS 84', 'Local grid', 'XNAD83(2011)', 'NAD83(2011ish)',
    'NAD83(2011)-like', 'NAD83(2011) /', 'NAD83(2011) / Grid (ftUS'])
    assert.match(odmGcpList([emlid(name)]), /^EPSG:4326\n/, String(name));
  // Known contradictory declarations, unlike malformed or unknown metadata, are refused.
  for (const name of ['NAD83(2011) / WGS84', 'WGS84 / NAD83(2011)',
    'NAD83(2011) / WGS_84', 'NAD83(2011) / Grid + WGS-84'])
    assert.throws(() => odmGcpList([emlid(name)]), {code:'gcp_unsupported_frame'}, name);
  assert.match(odmGcpList([{...row, sourceFormat:'generic-csv-v1', coordinateSystem:'NAD83(2011)'}]), /^EPSG:4326\n/);
});

test('incompatible controls and other declared NAD83 realizations cannot be serialized together', () => {
  assert.throws(() => odmGcpList([emlid('NAD83(2011)'), emlid('WGS84')]), {code:'gcp_incompatible_frames'});
  assert.throws(() => odmGcpList([emlid('NAD83(2011)'), emlid('Local grid')]), {code:'gcp_incompatible_frames'});
  for (const name of ['NAD83', 'NAD83(HARN) / Synthetic Zone (m)', 'NAD83(NSRS2007)', 'NAD83(CSRS)'])
    assert.throws(() => odmGcpList([emlid(name)]), {code:'gcp_unsupported_frame'});
});

test('solve refuses explicit unsupported declarations independently of horizontal preview', () => {
  const compound = emlid('NAD83(2011) / WISCRS Dane (m) + NGVD29 height (m)');
  for (const point of [emlid('WGS84 / EPSG:6318'),
    { ...emlid('EPSG:6318'), verticalDatum: 'NGVD29' }, compound])
    assert.throws(() => odmGcpList([point]), { code: 'gcp_unsupported_frame' }, point.coordinateSystem);
  assert.deepEqual(gcpOutputFrame(compound), { outputCrs: 'EPSG:6318', frameStatus: 'declared' });
  for (const verticalDatum of ['declared by source', 'unspecified'])
    assert.match(odmGcpList([{ ...emlid('EPSG:6318'), verticalDatum }]), /^EPSG:6318\n/);
  assert.match(odmGcpList([{ ...emlid('Local grid'), verticalDatum: 'Local grid' }]), /^EPSG:4326\n/);
});

test('the serializer does not treat a known horizontal contradiction as absent adapter metadata', () => {
  assert.throws(() => odmGcpList([{ ...row, coordinateSystem: 'WGS84 / EPSG:6318' }]), { code: 'gcp_unsupported_frame' });
});

test('a recognized geographic label with an unsupported compound height stays horizontal-only in preview', () => {
  const compound = emlid('NAD83(2011) + NGVD29 height (m)');
  assert.throws(() => odmGcpList([compound]), { code: 'gcp_unsupported_frame' });
  assert.deepEqual(gcpOutputFrame(compound), { outputCrs: 'EPSG:6318', frameStatus: 'declared' });
});

function parsedEmlidRow(coordinateSystem, verticalDatum) {
  const format = 'emlid-all-columns-v1';
  const content = `Name,Easting,Northing,Elevation,Latitude,Longitude,Ellipsoidal height,CS name\nA,1000,2000,271.25,43.25,-88.75,300,${coordinateSystem}\n`;
  const { points: [point], provenance } = parseGcpInterchange({ format, content, declarations: { linearUnit: 'm', verticalDatum } });
  assert.deepEqual([provenance.coordinateSystem, provenance.verticalDatum, provenance.linearUnit, provenance.elevationSource],
    [coordinateSystem, verticalDatum ?? coordinateSystem, 'm', 'Elevation']);
  return { ...row, ...point, ...provenance, sourceFormat: format };
}

for (const [cs, verticalDatum] of [
  ['WGS84 + NGVD29 (m)'],
  ['WGS84 + NGVD29 height (m)'],
  ['WGS84 + NGVD29 (m)', 'NAVD88'],
  ['WGS84', 'NGVD29'],
  ['WGS84 + NAVD88(GEOID12) (m)'],
]) test(`solve refuses explicit height metadata: ${cs} / ${verticalDatum ?? 'copied CS'}`, () => {
  const point = parsedEmlidRow(cs, verticalDatum);
  assert.throws(() => odmGcpList([point]), { code: 'gcp_unsupported_frame' });
});

test('supported height identities stay distinct and preserve exact ODM bytes', () => {
  const names = ['NAVD88', 'NAVD88(GEOID18)', 'EGM96', 'EGM2008'];
  const points = names.map(name => parsedEmlidRow(`WGS84 + ${name} height (m)`));
  for (const [index, point] of points.entries()) {
    assert.equal(odmGcpList([point]), 'EPSG:4326\n-88.75 43.25 271.25 10 20 a.jpg A\n');
    const short = parsedEmlidRow(`WGS84 + ${names[index]} (m)`, `${names[index]} height (m)`);
    assert.deepEqual(gcpOutputFrame(short), { outputCrs: 'EPSG:4326', frameStatus: 'declared' });
    assert.equal(odmGcpList([short]), odmGcpList([point]));
    assert.equal(odmGcpList([{ ...point, setId: 'a' }, { ...short, setId: 'b' }]),
      'EPSG:4326\n-88.75 43.25 271.25 10 20 a.jpg A\n-88.75 43.25 271.25 10 20 a.jpg A\n');
    for (const other of points.slice(index + 1))
      assert.throws(() => odmGcpList([{ ...point, setId: 'a' }, { ...other, setId: 'b' }]), { code: 'gcp_incompatible_frames' });
  }
  const county = parsedEmlidRow('NAD83(2011) / WISCRS Dane (m) + NAVD88(GEOID18) height (m)');
  assert.equal(odmGcpList([county]), 'EPSG:6318\n-88.75 43.25 271.25 10 20 a.jpg A\n');
  assert.deepEqual(gcpOutputFrame(parsedEmlidRow('NAD83(2011) / WISCRS Dane (m) + NAVD88(GEOID18) (m)')),
    { outputCrs: 'EPSG:6318', frameStatus: 'declared' });
});

test('horizontal preview and genuine single-source fallbacks remain unchanged', () => {
  for (const cs of ['WGS84 + NGVD29 height (m)', 'WGS84 + NGVD29 (m)'])
    assert.deepEqual(gcpOutputFrame(parsedEmlidRow(cs)), { outputCrs: 'EPSG:4326', frameStatus: 'declared' });
  for (const cs of ['Local grid', 'WGS84 + local survey grid', 'NAVD88 label (m)'])
    assert.deepEqual(gcpOutputFrame(parsedEmlidRow(cs)), { outputCrs: 'EPSG:4326', frameStatus: 'unverified_fallback' });
  for (const cs of ['Local grid', 'WGS84 + local survey grid', 'NAVD88 label (m)'])
    assert.equal(odmGcpList([parsedEmlidRow(cs)]), 'EPSG:4326\n-88.75 43.25 271.25 10 20 a.jpg A\n');
});

test('standalone WISCRS preview and solve use 6318 regardless of supported height placement', () => {
  const cs = 'NAD83(2011) / WISCRS Dane (m)';
  const line = '-88.75 43.25 271.25 10 20 a.jpg A\n';
  for (const verticalDatum of [undefined, 'NAVD88', 'declared by source', 'unspecified']) {
    const point = parsedEmlidRow(cs, verticalDatum);
    assert.deepEqual(gcpOutputFrame(point), { outputCrs: 'EPSG:6318', frameStatus: 'declared' });
    assert.equal(odmGcpList([point]), `EPSG:6318\n${line}`);
  }
  const independent = { ...parsedEmlidRow(cs, 'NAVD88'), setId: 'independent' };
  const inline = { ...parsedEmlidRow(`${cs} + NAVD88`), setId: 'inline' };
  assert.equal(odmGcpList([independent, inline]), `EPSG:6318\n${line}${line}`);
  const withoutHeight = { ...parsedEmlidRow(cs), setId: 'independent' };
  assert.throws(() => odmGcpList([withoutHeight, inline]), { code: 'gcp_incompatible_frames' });
});

test('word-only unsupported compound height allows horizontal preview but refuses solve', () => {
  const point = parsedEmlidRow('WGS84 + Baltic Sea Datum');
  assert.throws(() => odmGcpList([point]), { code: 'gcp_unsupported_frame' });
  assert.deepEqual(gcpOutputFrame(point), { outputCrs: 'EPSG:4326', frameStatus: 'declared' });
});

test('legacy unknown declarations and the generic source boundary preserve exact bytes and fallback status', () => {
  const legacy = [null, 'Local grid', 'XNAD83(2011)', 'NAD83(2011ish)', 'NAD83(2011)-like',
    'NAD83(2011) /', 'NAD83(2011) / Grid (ftUS)'].map(emlid);
  legacy.push(emlid(undefined), { ...emlid('Local grid'), verticalDatum: 'Local grid' },
    { ...row, sourceFormat: 'generic-csv-v1', coordinateSystem: 'NAD83(2011)' });
  for (const point of legacy) {
    assert.deepEqual(gcpOutputFrame(point), { outputCrs: 'EPSG:4326', frameStatus: 'unverified_fallback' });
    assert.equal(odmGcpList([point]), 'EPSG:4326\n-88.75 43.25 271.25 10 20 a.jpg\n');
  }
});

for (const [cs, verticalDatum] of [
  ['WGS84 junk + NAVD88 (m)'], ['WGS84 + NAVD88 (m) - EGM96 (m)'],
  ['NAD83(2011) / WISCRS Dane (m) junk + NAVD88 (m)'],
  ['NAD83(2011) / Arbitrary grid (m) + NAVD88 (m)'], ['WGS84 + arbitrary height (m)'],
  ['Local grid', 'NAVD88 (m) junk'], ['WGS84 + ITRF2014 (m)'],
  ['EPSG:6318 trailing junk'], ['WGS84 + local survey grid -NGVD29'],
  ['NAD83(2011) / WISCRS Dane (m) + unknown datum'],
]) test(`solve refuses unconsumed or unsupported declaration: ${cs} / ${verticalDatum ?? 'copied CS'}`, () => {
  assert.throws(() => odmGcpList([parsedEmlidRow(cs, verticalDatum)]), { code: 'gcp_unsupported_frame' });
});
