// Compare the DSM Z with surveyed Elevation where the frozen horizontal frame
// can be projected to the DSM. ODM/GDAL receives XYZ; the horizontal-only GCP
// header requests no vertical/geoid conversion but does not establish the
// output's vertical datum or that Z was untouched. These vertical differences
// are not a measure of horizontal error or absolute survey accuracy.
import { fromFile } from 'geotiff';
import { createUtmProjection } from '../utm-conversion.mjs';
import { isGcpDeclarationAdmissible } from './gcpOdm.js';

const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const VERTICAL_FACTORS = { 9001: 1, 9002: 0.3048, 9003: 1200 / 3937 };

function utmZone(epsg) {
  if (epsg >= 32601 && epsg <= 32660) return { epsg, zone: epsg - 32600, hemisphere: 'N' };
  if (epsg >= 32701 && epsg <= 32760) return { epsg, zone: epsg - 32700, hemisphere: 'S' };
  return null;
}

// Old snapshots lack frame fields and retain the historical WGS84 sampling
// convention. For new snapshots only declared WGS84 is compatible with this
// WGS84 UTM projection; in particular it is not a NAD83(2011) transform.
const canProject = (point) => point.outputCrs === undefined && point.frameStatus === undefined ||
  point.outputCrs === 'EPSG:4326' && point.frameStatus === 'declared';

// A horizontal preview does not admit an unsupported or contradictory height
// declaration. Passing both gates still does not certify the DSM vertical datum.
const canSample = (point) => canProject(point) && isGcpDeclarationAdmissible(point);

function verticalFactor(keys) {
  const key = keys.VerticalUnitsGeoKey;
  if (key === undefined) return 1; // ODM writes metre DSMs without a vertical unit key.
  return VERTICAL_FACTORS[Number(key)] ?? fail('checkpoint_report_vertical_units_unsupported');
}

const round = (value, digits = 4) => value == null ? null : Math.round(value * 10 ** digits) / 10 ** digits;

async function sample(image, { fx, fy, width, height, noData }) {
  // Bilinear between the four nearest pixel centres; any nodata among them makes
  // the sample unavailable rather than leaning on the remaining neighbours.
  const x0 = Math.max(0, Math.min(width - 2, Math.floor(fx))), y0 = Math.max(0, Math.min(height - 2, Math.floor(fy)));
  const [band] = await image.readRasters({ window: [x0, y0, x0 + 2, y0 + 2] });
  const values = Array.from(band);
  if (values.some((value) => !Number.isFinite(value) || (noData != null && value === noData))) return null;
  const tx = Math.max(0, Math.min(1, fx - x0)), ty = Math.max(0, Math.min(1, fy - y0));
  const top = values[0] * (1 - tx) + values[1] * tx, bottom = values[2] * (1 - tx) + values[3] * tx;
  return top * (1 - ty) + bottom * ty;
}

function pointSampleIndex(coordinate, origin, resolution, lastIndex) {
  // Use the representable world endpoint before subtracting the origin. The inverse
  // can round past the last index even when the projected coordinate equals it.
  const lastCoordinate = origin + lastIndex * resolution;
  if (!Number.isFinite(lastCoordinate) || coordinate < Math.min(origin, lastCoordinate)
      || coordinate > Math.max(origin, lastCoordinate)) return NaN;
  if (coordinate !== origin && coordinate === lastCoordinate) return lastIndex;
  return (coordinate - origin) / resolution;
}

export async function checkpointReport({ checkpoints, dsmPath }) {
  if (!Array.isArray(checkpoints)) fail('checkpoint_report_invalid_input');
  const tiff = await fromFile(dsmPath);
  try {
    const image = await tiff.getImage(), keys = image.getGeoKeys() || {};
    const epsg = Number(keys.ProjectedCSTypeGeoKey), utm = utmZone(epsg);
    const compatible = checkpoints.filter(canSample).length;
    if (!utm && compatible === checkpoints.length) fail('checkpoint_report_crs_unsupported');
    let raster = null;
    if (utm && compatible) {
      const [originX, originY] = image.getOrigin(), [dx, dy] = image.getResolution();
      if (![originX, originY, dx, dy].every(Number.isFinite) || dx <= 0 || dy >= 0) fail('checkpoint_report_raster_transform_unsupported');
      const width = image.getWidth(), height = image.getHeight();
      if (width < 2 || height < 2) fail('checkpoint_report_raster_too_small');
      const noDataRaw = image.getGDALNoData?.(), noData = noDataRaw == null ? null : Number(noDataRaw);
      // GeoTIFF tiepoints locate an area pixel's corner or a point pixel's sample.
      // Point grids end at their last sample. Omitted raster type keeps area behavior.
      const pointGrid = keys.GTRasterTypeGeoKey === 2;
      raster = { originX, originY, dx, dy, width, height, noData, pointGrid, factor: verticalFactor(keys),
        projection: createUtmProjection({ zoneLon0Deg: utm.zone * 6 - 183, hemisphere: utm.hemisphere }) };
    }
    const points = [];
    for (const checkpoint of checkpoints) {
      const { externalId, label, elevationM, coordinateSystem, sourceFormat, outputCrs, frameStatus, verticalDatum, linearUnit, elevationSource } = checkpoint;
      const base = { externalId, label, elevationM, markCount: checkpoint.marks?.length || 0,
        coordinateSystem, sourceFormat, outputCrs, frameStatus, verticalDatum, linearUnit, elevationSource };
      if (!canSample(checkpoint) || !raster) {
        points.push({ ...base, status: 'unsupported_frame', dsmZM: null, dzM: null }); continue;
      }
      const { originX, originY, dx, dy, width, height, noData, pointGrid, projection, factor } = raster;
      const [easting, northing] = projection.latLonToUtm(checkpoint.latitude, checkpoint.longitude);
      const maxX = pointGrid ? width - 1 : width, maxY = pointGrid ? height - 1 : height;
      const x = pointGrid ? pointSampleIndex(easting, originX, dx, maxX) : (easting - originX) / dx;
      const y = pointGrid ? pointSampleIndex(northing, originY, dy, maxY) : (northing - originY) / dy;
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > maxX || y > maxY) {
        points.push({ ...base, status: 'outside_dsm', dsmZM: null, dzM: null }); continue;
      }
      const sampleOffset = pointGrid ? 0 : 0.5;
      const raw = await sample(image, { fx: x - sampleOffset, fy: y - sampleOffset, width, height, noData });
      if (raw == null) { points.push({ ...base, status: 'no_dsm_value', dsmZM: null, dzM: null }); continue; }
      const dsmZM = raw * factor;
      points.push({ ...base, status: 'measured', dsmZM: round(dsmZM), dzM: round(dsmZM - checkpoint.elevationM) });
    }
    const measured = points.filter((row) => row.status === 'measured').map((row) => row.dzM);
    const mean = measured.length ? measured.reduce((sum, value) => sum + value, 0) / measured.length : null;
    return {
      schemaVersion: 1,
      dsm: { crs: Number.isFinite(epsg) ? `EPSG:${epsg}` : null, verticalFactor: raster?.factor ?? null },
      points,
      summary: {
        checkpointCount: points.length, measuredCount: measured.length, horizontal: 'not_measured',
        meanZM: round(mean),
        rmseZM: measured.length ? round(Math.sqrt(measured.reduce((sum, value) => sum + value * value, 0) / measured.length)) : null,
        maxAbsZM: measured.length ? round(Math.max(...measured.map(Math.abs))) : null,
      },
    };
  } finally { await tiff.close?.(); }
}
