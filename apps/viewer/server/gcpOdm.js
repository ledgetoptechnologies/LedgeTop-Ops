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

const verticalPart = /^(NAVD88(?:\(GEOID18\))?|EGM96|EGM2008)(?:\s+height)?(?:\s*\((?:m|ftUS)\))?$/i;
const heightIdentity = label => verticalPart.exec(label)?.[1].toUpperCase() ?? null;
const wgs84 = /^(?:EPSG:4326|WGS ?84)$/i;
const nad83 = /^(?:EPSG:6318|NAD83\s*\(2011\))$/i;
const countyGrid = /^NAD83\s*\(2011\)\s*\/\s*WISCRS [a-z]+(?: [a-z]+)*\s+\((?:m|ftUS)\)$/i;
const competing = /\b(?:NAD[ _-]*\d+|WGS[ _-]*\d+|ITRF\w*|EPSG|ETRS\w*|GDA[ _-]*\d+)\b/i;
const verticalCue = /\b(?:(?:NGVD|NAVD|EGM)|(?:height|ellipsoidal|geoid)\b)/i;
const legacyQualifier = /^[a-z]+(?:\s+[a-z]+)*$/i;

function parseDeclaration({ sourceFormat, coordinateSystem, verticalDatum }) {
  const label = typeof coordinateSystem === 'string' ? coordinateSystem.trim() : '';
  const parts = label.split('+').map(part => part.trim());
  const unsupported = { frame: { outputCrs: null, frameStatus: 'unsupported' }, admissible: false };
  if (parts.length > 2 || (parts.length === 2 && parts.some(part => !part))) return unsupported;
  const [name, suffix] = parts;
  const emlid = sourceFormat === 'emlid-all-columns-v1';
  const nadQualifier = /^NAD83\s*\(2011\)\s*\/\s*(.*)$/i.exec(name);
  const isWgs = wgs84.test(name);
  const isNad = nad83.test(name);
  const isCounty = countyGrid.test(name);
  // A plain, unmarked qualifier (e.g. "local survey grid") can be part of
  // a legacy unknown label. After a qualified county grid, '+' starts a height.
  const explicit = suffix !== undefined && (isCounty || verticalCue.test(suffix) || !legacyQualifier.test(suffix));

  // Keep legacy unknown qualifiers distinct from a recognized frame with
  // leftover text or competing horizontal declarations.
  if ((suffix && competing.test(suffix)) || (nadQualifier && competing.test(nadQualifier[1])) ||
      (!isWgs && /^(?:EPSG:4326|WGS ?84)/i.test(name)) ||
      (!isNad && /^EPSG:6318/i.test(name)) ||
      (!isNad && !nadQualifier && /^NAD83\s*\(2011\)[^\w-]/i.test(name)) ||
      (nadQualifier && /^WISCRS\b/i.test(nadQualifier[1]) && !isCounty) ||
      /^(?:WGS[ _-]*84\s*\/\s*(?:EPSG:6318|NAD83)|ITRF\w*\b)/i.test(name) ||
      (emlid && !isWgs && !isNad && /^(?:EPSG:\d+|NAD83(?:\s*\((?:HARN|HPGN|NSRS2007|CSRS\d*|CORS96|PA11|MA11)\))?)(?:\s*$|\s*[/+])/i.test(name)) ||
      (explicit && !isWgs && !isNad && !isCounty)) return unsupported;

  const compoundHeight = explicit ? heightIdentity(suffix) : null;
  // An exact copied CS is not independent evidence. Other non-placeholder
  // vertical declarations must match the full vertical grammar on their own.
  const separate = String(verticalDatum ?? '').trim();
  const independent = separate !== label && !/^(?:declared by source|unspecified)?$/i.test(separate);
  const separateHeight = independent ? heightIdentity(separate) : null;
  const admissible = (!explicit || Boolean(compoundHeight)) && (!independent ||
    (Boolean(separateHeight) && (!compoundHeight || separateHeight === compoundHeight)));

  // Preview describes the horizontal part, not whether its vertical part can solve.
  const declared = suffix === undefined || explicit;
  const outputCrs = declared && emlid && (isNad || (explicit && isCounty)) ? 'EPSG:6318' : 'EPSG:4326';
  const frameStatus = declared && (isWgs || outputCrs === 'EPSG:6318') ? 'declared' : 'unverified_fallback';
  return { frame: { outputCrs, frameStatus }, admissible, height: separateHeight || compoundHeight };
}

function gcpOutputFrame(source) {
  return parseDeclaration(source).frame;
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
      const declaration = parseDeclaration(source);
      if (!declaration.admissible)
        throw Object.assign(new Error('An included control declares an unsupported or contradictory frame.'), { code: 'gcp_unsupported_frame' });
      frame = { ...source, ...declaration.frame };
      heights.add(declaration.height);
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
