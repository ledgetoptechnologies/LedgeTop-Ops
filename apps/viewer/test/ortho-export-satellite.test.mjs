// Satellite fill: the export covers the area's whole rectangle, collected
// orthophoto pixels always win, only the tiles a chunk needs are fetched
// (bounded cache and concurrency), the Esri credit is drawn, and a tile
// that fails to load fails the export. Tile loads are mocked: no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { fromArrayBuffer } from 'geotiff';
import { createBlobSink, exportGrid, renderExportPreview, ringsExtent, streamOrthoExport } from '../ortho-export-stream.mjs';
import { chunkTiles, createSatelliteTiles, SATELLITE_ATTRIBUTION, SATELLITE_MAX_ZOOM, satelliteZoom } from '../ortho-export-satellite.mjs';
import { createUtmProjection } from '../utm-conversion.mjs';

globalThis.ImageData ||= class ImageData { constructor(data, width, height) { this.data = data; this.width = width; this.height = height; } };
const { utmToLatLon } = createUtmProjection({ zoneLon0Deg: -87, hemisphere: 'N' });
const SAT = [0, 0, 200];

// 300 x 200 m orthophoto at 0.1 m in UTM 16N. Red = column, green = row (mod 256); alpha 0 in the first 10 columns.
function ortho() {
  const image = (w, h) => ({
    getWidth: () => w, getHeight: () => h,
    async readRasters({ window: [x0, y0, x1, y1] }) {
      assert.ok(x0 >= 0 && y0 >= 0 && x1 <= w && y1 <= h, 'reads stay inside the image');
      const ww = x1 - x0, wh = y1 - y0, bands = [0, 1, 2, 3].map(() => new Uint8Array(ww * wh));
      for (let y = 0; y < wh; y++) for (let x = 0; x < ww; x++) {
        const i = y * ww + x; bands[0][i] = (x0 + x) % 256; bands[1][i] = (y0 + y) % 256; bands[2][i] = 40; bands[3][i] = x0 + x < 10 ? 0 : 255;
      }
      return bands;
    },
  });
  return { minE: 500000, maxE: 500300, minN: 4700000, maxN: 4700200, nodata: NaN, images: [image(3000, 2000), image(1500, 1000)] };
}

function recordingCanvas(texts) {
  return () => {
    let data = null;
    const canvas = { width: 0, height: 0 };
    const ctx = new Proxy({
      canvas, putImageData(image) { data = image.data; }, getImageData: () => ({ data }),
      measureText: text => ({ width: text.length * 6 }), fillText: text => texts.push(text),
    }, { get: (target, key) => (key in target ? target[key] : () => {}), set: () => true });
    canvas.getContext = () => ctx;
    return canvas;
  };
}

function tiles(log = [], { fail = false } = {}) {
  return createSatelliteTiles({ loadTile: async (z, x, y) => {
    log.push(`${z}/${x}/${y}`);
    if (fail) throw new TypeError('Failed to fetch');
    const data = new Uint8ClampedArray(256 * 256 * 4);
    for (let i = 0; i < data.length; i += 4) { data[i] = SAT[0]; data[i + 1] = SAT[1]; data[i + 2] = SAT[2]; data[i + 3] = 255; }
    return data;
  } });
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0; const idat = [];
  while (at < bytes.length) {
    const length = view.getUint32(at), type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === 'IHDR') { width = view.getUint32(at + 8); height = view.getUint32(at + 12); }
    if (type === 'IDAT') idat.push(bytes.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = width * 3 + 1, rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) for (let x = 0; x < width * 3; x++) rgb[y * width * 3 + x] = (raw[y * stride + 1 + x] + (x >= 3 ? rgb[y * width * 3 + x - 3] : 0)) & 255;
  return { width, height, px: (x, y) => [...rgb.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)] };
}

test('fill grids are the bounding rectangle of each area, not clamped to the orthophoto', () => {
  const ds = ortho();
  const full = exportGrid(ds, ds, { fill: true });
  assert.deepEqual([full.x0, full.y0, full.width, full.height], [0, 0, 3000, 2000], 'whole orthophoto: its own footprint');
  const view = { minE: 499990, maxE: 500310, minN: 4699990, maxN: 4700210 };
  const viewGrid = exportGrid(ds, view, { fill: true });
  assert.deepEqual([viewGrid.x0, viewGrid.y0, viewGrid.width, viewGrid.height], [-100, -100, 3200, 2200], 'current view: the whole view rectangle');
  assert.equal(exportGrid(ds, view).width, 3000, 'without fill it stays cut to the orthophoto');
  const parcels = [[[[500250, 4700150], [500350, 4700150], [500350, 4700250], [500250, 4700250]]], [[[500100, 4700100], [500120, 4700100], [500120, 4700120]]]];
  const parcelGrid = exportGrid(ds, ringsExtent(parcels.flat()), { fill: true });
  assert.deepEqual([parcelGrid.x0, parcelGrid.y0, parcelGrid.width, parcelGrid.height], [1000, -500, 2500, 1500], 'selected parcels: the union\'s bounding box');
  assert.equal(exportGrid(ds, { minE: 0, maxE: 1, minN: 0, maxN: 1 }, { fill: true }), null, 'an area off the orthophoto is still refused');
  assert.equal(exportGrid(ds, view, { fill: true, longEdge: 640 }).width, 640, 'capped plans cover the same rectangle');
});

test('the orthophoto always wins; nodata and the area beyond it take the satellite, and the credit is drawn', async () => {
  const ds = ortho(), texts = [], log = [];
  // 100 x 100 px: columns 0-49 beyond the orthophoto, 50-59 its nodata, 60-99 collected imagery.
  const grid = exportGrid(ds, { minE: 499995, maxE: 500005, minN: 4700100, maxN: 4700110 }, { fill: true });
  assert.equal(grid.x0, -50);
  const png = await streamOrthoExport({ ds, grid, format: 'png', layers: { fill: { toLatLon: utmToLatLon, tiles: tiles(log) } },
    sink: createBlobSink({ type: 'image/png' }), createCanvas: recordingCanvas(texts) });
  const { px } = decodePng(new Uint8Array(await png.arrayBuffer()));
  assert.deepEqual(px(10, 10), SAT, 'beyond the orthophoto');
  assert.deepEqual(px(55, 10), SAT, 'orthophoto nodata');
  assert.deepEqual(px(70, 10), [20, (grid.y0 + 10) % 256, 40], 'collected pixels are untouched');
  assert.deepEqual(px(99, 99), [49, (grid.y0 + 99) % 256, 40]);
  assert.ok(texts.includes(SATELLITE_ATTRIBUTION), 'Esri credit drawn');
  assert.ok(log.length > 0 && log.every(key => key.startsWith(`${SATELLITE_MAX_ZOOM}/`)), '0.1 m output uses the native max zoom');

  const tif = await streamOrthoExport({ ds, grid, format: 'tif', epsg: 32616, layers: { fill: { toLatLon: utmToLatLon, tiles: tiles() } },
    sink: createBlobSink({ type: 'image/tiff' }), createCanvas: recordingCanvas([]) });
  const [r, g, b, a] = await (await (await fromArrayBuffer(await tif.arrayBuffer())).getImage()).readRasters();
  assert.ok(a.every(v => v === 255), 'TIFF is opaque with fill');
  assert.deepEqual([r[10 * 100 + 70], g[10 * 100 + 70], b[10 * 100 + 70]], [20, (grid.y0 + 10) % 256, 40]);
  assert.deepEqual([r[10], g[10], b[10]], SAT);
});

test('the preview covers the same rectangle as the filled export', async () => {
  const ds = ortho(), view = { minE: 499990, maxE: 500310, minN: 4699990, maxN: 4700210 };
  const { grid } = await renderExportPreview({ ds, extent: view, longEdge: 320, layers: { fill: { toLatLon: utmToLatLon, tiles: tiles() } }, createCanvas: recordingCanvas([]) });
  assert.deepEqual([grid.extent.minE, grid.extent.maxE, grid.extent.minN, grid.extent.maxN], [view.minE, view.maxE, view.minN, view.maxN]);
});

test('only chunks with missing imagery fetch tiles, and only the tiles they cover', async () => {
  const ds = ortho(), log = [];
  const inside = exportGrid(ds, { minE: 500100, maxE: 500110, minN: 4700100, maxN: 4700110 }, { fill: true });
  await streamOrthoExport({ ds, grid: inside, format: 'png', layers: { fill: { toLatLon: utmToLatLon, tiles: tiles(log) } }, sink: createBlobSink({}), createCanvas: recordingCanvas([]) });
  assert.equal(log.length, 0, 'fully collected: nothing fetched');

  assert.deepEqual(chunkTiles({ gx: [300, 700], gy: [10, 520], z: 3 }), { z: 3, x0: 1, x1: 2, y0: 0, y1: 2 });
  assert.deepEqual(chunkTiles({ gx: [-40, 900], gy: [-5, 600], z: 1 }), { z: 1, x0: 0, x1: 1, y0: 0, y1: 1 }, 'clamped to the world');
  assert.equal(satelliteZoom(0.02, 42.4), SATELLITE_MAX_ZOOM, 'finer than native: capped and upscaled');
  assert.ok(satelliteZoom(10, 42.4) < satelliteZoom(1, 42.4));
});

test('the tile cache is bounded and loads run a few at a time', async () => {
  let active = 0, peak = 0;
  const cache = createSatelliteTiles({ limit: 4, concurrency: 2, loadTile: async () => {
    active++; peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return new Uint8ClampedArray(256 * 256 * 4);
  } });
  const m = await cache.mosaic({ z: 5, x0: 0, x1: 4, y0: 0, y1: 1 });
  assert.deepEqual([m.width, m.height], [5 * 256, 2 * 256]);
  assert.equal(peak, 2);
  assert.ok(cache.size <= 4);
});

test('a tile that fails to load fails the export visibly; nothing is written', async () => {
  const ds = ortho();
  let aborted = 0, closed = 0;
  const sink = { async write() {}, async writeHeader() {}, async close() { closed++; }, abort() { aborted++; } };
  const grid = exportGrid(ds, { minE: 499995, maxE: 500005, minN: 4700100, maxN: 4700110 }, { fill: true });
  await assert.rejects(streamOrthoExport({ ds, grid, format: 'jpg', layers: { fill: { toLatLon: utmToLatLon, tiles: tiles([], { fail: true }) } }, sink, createCanvas: recordingCanvas([]) }),
    (error) => error.code === 'print_satellite' && /Satellite imagery could not be loaded/.test(error.message));
  assert.ok(aborted >= 1 && closed === 0);
});

test('a fill grid is never larger than the whole orthophoto (or 8192 x 8192 for a small one): bigger plans are refused', () => {
  const ds = ortho(); // 3000 x 2000 px at 0.1 m, so the budget is the 8192 x 8192 floor
  const fits = exportGrid(ds, { minE: 500000, maxE: 500800, minN: 4700000, maxN: 4700800 }, { fill: true });
  assert.deepEqual([fits.width, fits.height], [8000, 8000], 'in budget: planned as before');
  assert.throws(() => exportGrid(ds, { minE: 500000, maxE: 501000, minN: 4700000, maxN: 4700700 }, { fill: true }),
    (error) => error.code === 'print_too_large' && /10,000 × 7,000 px/.test(error.message) && /smaller area or turn off Satellite fill/.test(error.message));
  assert.equal(exportGrid(ds, { minE: 500000, maxE: 501000, minN: 4700000, maxN: 4700700 }).width, 3000, 'without fill the grid stays cut to the orthophoto');
  assert.equal(exportGrid(ds, { minE: 500000, maxE: 501000, minN: 4700000, maxN: 4700700 }, { fill: true, longEdge: 2048 }).width, 2048, 'capped plans are already bounded');
});

test('a tile still loading at its deadline fails the export visibly, its load is aborted, and its slot is freed', async () => {
  const signals = [];
  let stalls = 1;
  const cache = createSatelliteTiles({ concurrency: 1, deadlineMs: 30, loadTile: (z, x, y, signal) => {
    signals.push(signal);
    if (stalls-- > 0) return new Promise(() => {}); // never answers
    return Promise.resolve(new Uint8ClampedArray(256 * 256 * 4));
  } });
  await assert.rejects(cache.mosaic({ z: 5, x0: 0, x1: 0, y0: 0, y1: 0 }), (error) => error.code === 'print_satellite' && /Satellite imagery could not be loaded/.test(error.message));
  assert.equal(signals[0].aborted, true, 'the stalled request is aborted');
  const next = await cache.mosaic({ z: 5, x0: 1, x1: 1, y0: 0, y1: 0 });
  assert.equal(next.width, 256, 'the next tile still loads: the stalled one gave its slot back');
  assert.equal(signals[1].aborted, false);
});
