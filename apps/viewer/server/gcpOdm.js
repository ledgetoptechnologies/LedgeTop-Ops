'use strict';

const path = require('node:path');

function scalar(value, field) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw Object.assign(new Error(`invalid ${field} in GCP correspondence`), { code: 'invalid_gcp_correspondence' });
  return Number.isInteger(number) ? String(number) : number.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
}

// ODM splits lines on whitespace and keeps everything after the image name as
// the point's name, so a label becomes one whitespace-free token.
function labelToken(value) {
  return String(value ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, '').trim().replace(/\s+/g, '_').slice(0, 160);
}

function gcpOutputFrame({ sourceFormat, coordinateSystem }) {
  const name = typeof coordinateSystem === 'string' ? coordinateSystem.trim() : '';
  if (/^(?:EPSG:4326|WGS ?84)$/i.test(name)) return { outputCrs: 'EPSG:4326', frameStatus: 'declared' };
  if (sourceFormat === 'emlid-all-columns-v1') {
    if (/^EPSG:6318$/i.test(name)) return { outputCrs: 'EPSG:6318', frameStatus: 'declared' };
    // Recognize a leading datum declaration, not an occurrence buried in a
    // free-form name. The optional grid and height qualifiers cannot name a
    // second horizontal datum or a competing CRS.
    const qualifier = String.raw`[a-z0-9](?:[a-z0-9 ._-]|\([a-z0-9 ._-]+\))*`;
    const match = new RegExp(String.raw`^(NAD83(?:\s*\([a-z0-9]+\))?)(?:\s*/\s*(${qualifier}))?(?:\s*\+\s*(${qualifier}))?$`, 'i').exec(name);
    if (match && !/\b(?:NAD[ _-]*\d+|WGS[ _-]*\d+|ITRF\w*|EPSG|ETRS\w*)\b/i.test(`${match[2] || ''} ${match[3] || ''}`)) {
      const datum = match[1].toUpperCase().replace(/\s+/g, '');
      if (datum === 'NAD83(2011)') return { outputCrs: 'EPSG:6318', frameStatus: 'declared' };
      if (/^NAD83(?:\((?:HARN|HPGN|NSRS2007|CSRS\d*|CORS96|PA11|MA11)\))?$/.test(datum))
        return { outputCrs: null, frameStatus: 'unsupported' };
    }
  }
  return { outputCrs: 'EPSG:4326', frameStatus: 'unverified_fallback' };
}

// Rows are enabled controls only. ODM/GDAL receives longitude, latitude and
// the selected Elevation in metres as XYZ. A horizontal-only EPSG header does
// not request vertical/geoid conversion, or prove untouched Z or output datum.
function buildOdmGcpInput(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const sourceFrames = new Map();
  let outputCrs, frameStatus = 'declared';
  const lines = [];
  for (const row of rows) {
    const source = { sourceFormat: row.sourceFormat ?? null, coordinateSystem: row.coordinateSystem ?? null,
      verticalDatum: row.verticalDatum ?? null, linearUnit: row.linearUnit ?? null, elevationSource: row.elevationSource ?? null };
    const key = JSON.stringify(source);
    let frame = sourceFrames.get(key);
    if (!frame) {
      frame = { ...source, ...gcpOutputFrame(source) };
      sourceFrames.set(key, frame);
    }
    if (!frame.outputCrs)
      throw Object.assign(new Error('An included control declares an unsupported horizontal frame.'), { code: 'gcp_unsupported_frame' });
    if (outputCrs && outputCrs !== frame.outputCrs)
      throw Object.assign(new Error('Included controls use incompatible horizontal frames.'), { code: 'gcp_incompatible_frames' });
    outputCrs = frame.outputCrs;
    if (frame.frameStatus === 'unverified_fallback') frameStatus = frame.frameStatus;
    const imageName = path.basename(String(row.relativePath || ''));
    if (!imageName || /\s/.test(imageName))
      throw Object.assign(new Error('ODM GCP image basenames cannot contain whitespace'), { code: 'invalid_gcp_image_name' });
    // ODM's documented ordering is geo_x geo_y geo_z im_x im_y image_name.
    // For both supported geographic frames, ODM reads longitude first.
    lines.push([
      scalar(row.longitude, 'longitude'), scalar(row.latitude, 'latitude'), scalar(row.elevationM, 'elevation'),
      scalar(row.pixelX, 'pixel X'), scalar(row.pixelY, 'pixel Y'), imageName,
      ...(labelToken(row.label) ? [labelToken(row.label)] : []),
    ].join(' '));
  }
  return { content: `${outputCrs}\n${lines.join('\n')}\n`, outputCrs, frameStatus, sourceFrames: [...sourceFrames.values()] };
}

function odmGcpList(rows) { return buildOdmGcpInput(rows)?.content ?? null; }

module.exports = { odmGcpList, buildOdmGcpInput, gcpOutputFrame, labelToken };
