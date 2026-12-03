// Satellite fill for orthophoto exports: Esri World Imagery under the
// orthophoto so the export fills its whole rectangle. Collected pixels are
// kept exactly; only pixels without imagery take the satellite. Tiles are
// fetched per output chunk, through a small cache with bounded concurrency.

export const SATELLITE_TILE_URL = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';
export const SATELLITE_MAX_ZOOM = 19;
// Esri World Imagery credit line, as its terms require on printed output.
export const SATELLITE_ATTRIBUTION = 'Satellite fill: Esri, Maxar, Earthstar Geographics, and the GIS User Community';
export const FILL_CHUNK = 2048;
const TILE = 256, EARTH = 40075016.686;
// Exact projection every STEP output pixels, bilinear between: UTM to Web
// Mercator is smooth, so the error is far below a satellite pixel.
const STEP = 32;

const failed = () => Object.assign(new Error('Satellite imagery could not be loaded. Check the connection and try again, or turn off Satellite fill.'), { code: 'print_satellite' });

/** Zoom whose tile pixels are closest to `gsd` metres at `lat`, capped at the native maximum (finer output is upscaled). */
export function satelliteZoom(gsd, lat, maxZoom = SATELLITE_MAX_ZOOM) {
  const z = Math.round(Math.log2(EARTH * Math.cos(lat * Math.PI / 180) / TILE / gsd));
  return Math.max(0, Math.min(maxZoom, Number.isFinite(z) ? z : maxZoom));
}

/**
 * Web Mercator pixel positions (zoom z) of the output pixel centres in the
 * chunk at output column cx, row cy, w x h, as a coarse node grid.
 */
export function mercatorNodes({ grid, toLatLon, z, cx, cy, w, h }) {
  const nx = Math.max(1, Math.ceil((w - 1) / STEP)) + 1, ny = Math.max(1, Math.ceil((h - 1) / STEP)) + 1;
  const gx = new Float64Array(nx * ny), gy = new Float64Array(nx * ny), world = TILE * 2 ** z;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const e = grid.extent.minE + (cx + i * STEP + 0.5) * grid.gsdE, n = grid.extent.maxN - (cy + j * STEP + 0.5) * grid.gsdN;
    const [lat, lon] = toLatLon(e, n), s = Math.sin(lat * Math.PI / 180);
    gx[j * nx + i] = (lon + 180) / 360 * world;
    gy[j * nx + i] = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world;
  }
  return { nx, ny, gx, gy, z };
}

/** Tiles a chunk samples (one pixel margin for bilinear sampling), clamped to the world. */
export function chunkTiles({ gx, gy, z }) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < gx.length; i++) {
    if (gx[i] < minX) minX = gx[i]; if (gx[i] > maxX) maxX = gx[i]; if (gy[i] < minY) minY = gy[i]; if (gy[i] > maxY) maxY = gy[i];
  }
  const last = 2 ** z - 1, clamp = v => Math.max(0, Math.min(last, Math.floor(v / TILE)));
  return { z, x0: clamp(minX - 1), x1: clamp(maxX + 1), y0: clamp(minY - 1), y1: clamp(maxY + 1) };
}

/** Default tile loader: anonymous CORS fetch, decoded to 256 x 256 RGBA. */
export async function loadEsriTile(z, x, y, signal) {
  const response = await fetch(SATELLITE_TILE_URL.replace('{z}', z).replace('{y}', y).replace('{x}', x), { mode: 'cors', credentials: 'omit', signal });
  if (!response.ok) throw new Error(`tile ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob());
  const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(TILE, TILE) : Object.assign(document.createElement('canvas'), { width: TILE, height: TILE });
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, TILE, TILE);
  bitmap.close?.();
  return ctx.getImageData(0, 0, TILE, TILE).data;
}

/** A tile still loading after this long fails the export (a stalled request must not hang it). */
export const TILE_DEADLINE_MS = 20000;

/** LRU tile cache (`limit` tiles) with at most `concurrency` loads in flight, each given `deadlineMs`. */
export function createSatelliteTiles({ loadTile = loadEsriTile, limit = 128, concurrency = 6, deadlineMs = TILE_DEADLINE_MS } = {}) {
  const cache = new Map(); let active = 0; const queue = [];
  const slot = () => (active < concurrency ? (active++, Promise.resolve()) : new Promise(resolve => queue.push(resolve)));
  const release = () => { const next = queue.shift(); if (next) next(); else active--; };
  function get(z, x, y, signal) {
    const key = `${z}/${x}/${y}`;
    let entry = cache.get(key);
    if (entry) { cache.delete(key); cache.set(key, entry); return entry; }
    entry = slot().then(async () => {
      // The load gets its own signal: cancelled with the export, or when its deadline passes.
      const own = new AbortController(), stop = () => own.abort();
      signal?.addEventListener('abort', stop, { once: true });
      let timer;
      try {
        if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
        const late = new Promise((_, reject) => { timer = setTimeout(() => { own.abort(); reject(new Error('tile timed out')); }, deadlineMs); });
        const loading = Promise.resolve().then(() => loadTile(z, x, y, own.signal));
        loading.catch(() => {}); // a load that ends after its deadline has nobody left to tell
        const data = await Promise.race([loading, late]);
        if (!(data?.length === TILE * TILE * 4)) throw new Error('bad tile');
        return data;
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', stop); release(); }
    });
    entry.catch(() => cache.delete(key)); // a failed tile is retried next time, never kept
    cache.set(key, entry);
    while (cache.size > limit) cache.delete(cache.keys().next().value);
    return entry;
  }
  /** One RGBA mosaic covering a tile range. */
  async function mosaic({ z, x0, x1, y0, y1 }, signal) {
    const cols = x1 - x0 + 1, rows = y1 - y0 + 1, width = cols * TILE, data = new Uint8ClampedArray(width * rows * TILE * 4);
    const jobs = [];
    for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
      jobs.push(get(z, tx, ty, signal).then(tile => {
        for (let r = 0; r < TILE; r++) data.set(tile.subarray(r * TILE * 4, (r + 1) * TILE * 4), (((ty - y0) * TILE + r) * width + (tx - x0) * TILE) * 4);
      }));
    }
    try { await Promise.all(jobs); } catch (error) { if (signal?.aborted || error?.name === 'AbortError') throw new DOMException('Export cancelled.', 'AbortError'); throw failed(); }
    return { data, width, height: rows * TILE, ox: x0 * TILE, oy: y0 * TILE };
  }
  return { get, mosaic, get size() { return cache.size; } };
}

const opaque = (rgba, width, cx, cw, rows) => {
  for (let y = 0; y < rows; y++) for (let i = (y * width + cx) * 4 + 3, end = i + cw * 4; i < end; i += 4) if (rgba[i] !== 255) return false;
  return true;
};

/**
 * Fills rows [r0, r1) of an RGBA strip (straight alpha) with satellite
 * imagery under the orthophoto. Fully opaque pixels are left untouched;
 * the strip comes back opaque. `fill`: { toLatLon(e, n) → [lat, lon], tiles }.
 */
export async function fillWithSatellite(rgba, { grid, r0, r1, fill, signal }) {
  const { width } = grid, rows = r1 - r0;
  const [lat] = fill.toLatLon((grid.extent.minE + grid.extent.maxE) / 2, (grid.extent.minN + grid.extent.maxN) / 2);
  const z = satelliteZoom(Math.min(grid.gsdE, grid.gsdN), lat);
  for (let cx = 0; cx < width; cx += FILL_CHUNK) {
    const cw = Math.min(FILL_CHUNK, width - cx);
    if (opaque(rgba, width, cx, cw, rows)) continue;
    const nodes = mercatorNodes({ grid, toLatLon: fill.toLatLon, z, cx, cy: r0, w: cw, h: rows });
    const range = chunkTiles(nodes);
    // A matched zoom needs about a hundred tiles per chunk at most; more means a broken projection, not a bigger download.
    if ((range.x1 - range.x0 + 1) * (range.y1 - range.y0 + 1) > 256) throw Object.assign(new Error('Satellite fill could not be placed for this area.'), { code: 'print_satellite' });
    const m = await fill.tiles.mosaic(range, signal);
    if (signal?.aborted) throw new DOMException('Export cancelled.', 'AbortError');
    const { nx, gx, gy } = nodes, mw = m.width, mh = m.height, src = m.data;
    for (let y = 0; y < rows; y++) {
      const j = Math.floor(y / STEP), ty = (y - j * STEP) / STEP;
      for (let x = 0; x < cw; x++) {
        const o = (y * width + cx + x) * 4, a = rgba[o + 3];
        if (a === 255) continue;
        const i = Math.floor(x / STEP), tx = (x - i * STEP) / STEP, k = j * nx + i;
        const lerp = (g) => (g[k] * (1 - tx) + g[k + 1] * tx) * (1 - ty) + (g[k + nx] * (1 - tx) + g[k + nx + 1] * tx) * ty;
        const fx = Math.max(0, Math.min(mw - 1, lerp(gx) - m.ox - 0.5)), fy = Math.max(0, Math.min(mh - 1, lerp(gy) - m.oy - 0.5));
        const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(mw - 1, x0 + 1), y1 = Math.min(mh - 1, y0 + 1), u = fx - x0, v = fy - y0;
        const p00 = (y0 * mw + x0) * 4, p10 = (y0 * mw + x1) * 4, p01 = (y1 * mw + x0) * 4, p11 = (y1 * mw + x1) * 4;
        const w = a / 255;
        for (let c = 0; c < 3; c++) {
          const s = (src[p00 + c] * (1 - u) + src[p10 + c] * u) * (1 - v) + (src[p01 + c] * (1 - u) + src[p11 + c] * u) * v;
          rgba[o + c] = rgba[o + c] * w + s * (1 - w);
        }
        rgba[o + 3] = 255;
      }
    }
  }
}

/** Small credit line in the bottom-right corner (whole-image coordinates). */
export function drawSatelliteAttribution(ctx, { width, height, scale }) {
  const size = 10 * scale, pad = 4 * scale;
  ctx.save();
  ctx.font = `500 ${size}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  const textW = ctx.measureText(SATELLITE_ATTRIBUTION).width;
  const x = width - textW - pad * 2, y = height - size - pad * 2;
  ctx.fillStyle = 'rgba(255,255,255,0.8)'; ctx.fillRect(x, y, textW + pad * 2, size + pad * 2);
  ctx.fillStyle = '#1b1b1b'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillText(SATELLITE_ATTRIBUTION, x + pad, y + pad + size / 2);
  ctx.restore();
}
