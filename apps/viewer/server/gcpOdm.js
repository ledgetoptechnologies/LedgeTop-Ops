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

const heightLabel = value => String(value ?? '').trim().toUpperCase()
  .replace(/\s*\((?:M|FTUS)\)$/, '').replace(/\s+HEIGHT$/, '').trim();
const heightIdentity = label => /^(?:NAVD88(?:\(GEOID18\))?|EGM96|EGM2008)$/.test(label) ? label : null;
const compoundHeight = /^([^+]+?)\s*\+\s*([^+]+\s+height(?:\s+\([^()]+\))?)$/i;
const heightFamily = /^(?:NGVD29|NAVD88|EGM96|EGM2008)(?:$|\s*\()/;
const countyGrid = /^NAD83\s*\(2011\)\s*\/\s*WISCRS [a-z]+(?: [a-z]+)*\s+\((?:m|ftUS)\)$/i;

function gcpOutputFrame({ sourceFormat, coordinateSystem }) {
  const label = typeof coordinateSystem === 'string' ? coordinateSystem.trim() : '';
  const compound = compoundHeight.exec(label);
  const name = compound ? compound[1].trim() : label;
  const unsupported = { outputCrs: null, frameStatus: 'unsupported' };
  if (/^(?:EPSG:4326|WGS ?84)$/i.test(name)) return { outputCrs: 'EPSG:4326', frameStatus: 'declared' };
  if (/^WGS[ _-]*84\s*[/+]\s*EPSG:6318\b/i.test(name)) return unsupported;
  if (sourceFormat === 'emlid-all-columns-v1') {
    if (/^(?:EPSG:6318|NAD83\s*\(2011\))$/i.test(name)) return { outputCrs: 'EPSG:6318', frameStatus: 'declared' };
    if (/^(?:EPSG:\d+|NAD83(?:\s*\((?:HARN|HPGN|NSRS2007|CSRS\d*|CORS96|PA11|MA11)\))?)(?:\s*$|\s*[/+])/i.test(name)) return unsupported;
    const nad = /^NAD83\s*\(2011\)\s*[/+]\s*(.+)$/i.exec(name);
    const competing = /\b(?:NAD[ _-]*\d+|WGS[ _-]*\d+|ITRF\w*|EPSG|ETRS\w*|GDA[ _-]*\d+)\b/i;
    if ((nad && competing.test(nad[1])) || /^WGS[ _-]*84\s*[/+]\s*NAD83\b/i.test(name)) return unsupported;
    // Admit the supported county-grid syntax, not arbitrary qualifiers on a datum name.
    if (compound && countyGrid.test(name)) return { outputCrs: 'EPSG:6318', frameStatus: 'declared' };
  }
  return { outputCrs: 'EPSG:4326', frameStatus: 'unverified_fallback' };
}

// Rows are enabled controls only. ODM/GDAL receives longitude, latitude and
// the selected Elevation in metres as XYZ. A horizontal-only EPSG header does
// not request vertical/geoid conversion, or prove untouched Z or output datum.
function buildOdmGcpInput(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const sourceFrames = new Map();
  const sets = new Set();
  const heights = new Set();
  const incompatible = () => Object.assign(new Error('Included controls use incompatible or unverified frames.'), { code: 'gcp_incompatible_frames' });
  let outputCrs, frameStatus = 'declared';
  const lines = [];
  for (const row of rows) {
    if (row.included === false) continue;
    sets.add(row.setId);
    const source = { sourceFormat: row.sourceFormat ?? null, coordinateSystem: row.coordinateSystem ?? null,
      verticalDatum: row.verticalDatum ?? null, linearUnit: row.linearUnit ?? null, elevationSource: row.elevationSource ?? null };
    const key = JSON.stringify(source);
    let frame = sourceFrames.get(key);
    if (!frame) {
      frame = { ...source, ...gcpOutputFrame(source) };
      // Emlid copies the entire CS name to verticalDatum when no separate height is supplied.
      const name = String(source.coordinateSystem ?? '').trim();
      const compound = compoundHeight.exec(name);
      const suffix = heightLabel(compound ? compound[2] : name.split('+')[1]);
      const separate = String(source.verticalDatum ?? '').trim() === name ? '' : heightLabel(source.verticalDatum);
      const explicit = heightIdentity(suffix);
      // The generic parser and older repository imports used literal placeholders.
      const independent = ['DECLARED BY SOURCE', 'UNSPECIFIED'].includes(separate) ? '' : separate;
      // A known height family in the CS suffix is explicit for solve admission
      // even without the word "height". Leave horizontal preview unchanged.
      if (!frame.outputCrs || ((compound || heightFamily.test(suffix)) && !explicit) ||
          (frame.frameStatus === 'declared' && independent && !heightIdentity(independent)) ||
          (explicit && independent && independent !== suffix))
        throw Object.assign(new Error('An included control declares an unsupported or contradictory frame.'), { code: 'gcp_unsupported_frame' });
      heights.add(heightIdentity(independent) || explicit);
      sourceFrames.set(key, frame);
    }
    if (outputCrs && outputCrs !== frame.outputCrs) throw incompatible();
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
  if ([...heights].filter(Boolean).length > 1 || (sets.size > 1 && (frameStatus !== 'declared' || heights.has(null)))) throw incompatible();
  if (!lines.length) return null;
  return { content: `${outputCrs}\n${lines.join('\n')}\n`, outputCrs, frameStatus, sourceFrames: [...sourceFrames.values()] };
}

function odmGcpList(rows) { return buildOdmGcpInput(rows)?.content ?? null; }

module.exports = { odmGcpList, buildOdmGcpInput, gcpOutputFrame, labelToken };
