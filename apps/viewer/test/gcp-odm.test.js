'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { odmGcpList, gcpOutputFrame } = require('../server/gcpOdm');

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
