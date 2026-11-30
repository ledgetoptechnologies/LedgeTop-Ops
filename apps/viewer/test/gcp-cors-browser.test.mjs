import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { launchBrowser } from './browser-launch.mjs';
import { waitForDevToolsPort } from './devtools-port.mjs';
import { BoundedTestCdp } from './bounded-test-cdp.mjs';

async function listen(t, app) {
  const server = await new Promise((resolve, reject) => {
    const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
    handle.once('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

test('real processing router permits the exact GCP preview header only from the configured origin', async t => {
  const chrome = [process.env.CHROME_PATH, process.env.EDGE_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(fs.existsSync);
  assert.ok(chrome && fs.existsSync(chrome), 'set CHROME_PATH or EDGE_PATH to an installed Chromium executable');
  const page = express();
  page.get('/', (_req, res) => res.send('<!doctype html><title>Local CORS test</title>'));
  const allowed = await listen(t, page), denied = await listen(t, page);
  process.env.NODE_ENV = 'test';
  process.env.OPS_BASE_URL = allowed;
  process.env.OPS_CONTROLLER_ORIGINS = allowed;
  const { openDatabase } = (await import('../server/database.js')).default;
  const { ViewerRepository } = (await import('../server/repository.js')).default;
  const { ProcessingRepository } = (await import('../server/processingRepository.js')).default;
  const { createProcessingApi } = (await import('../server/processingApi.js')).default;
  const database = openDatabase(':memory:'), app = express(), requests = [];
  t.after(() => database.close());
  app.use((req, res, next) => {
    res.once('finish', () => requests.push({ method: req.method, origin: req.get('origin'), status: res.statusCode,
      requested: req.get('access-control-request-headers'), allowHeaders: res.getHeader('access-control-allow-headers'),
      allowOrigin: res.getHeader('access-control-allow-origin') }));
    next();
  });
  app.use(express.json());
  app.use(createProcessingApi({ repository: new ViewerRepository(database), processing: new ProcessingRepository(database), storage: {} }));
  const base = await listen(t, app);
  const url = `${base}/api/v1/datasets/synthetic-dataset/gcp-sets/import-source-preview`;
  const browser = launchBrowser(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-proxy-server',
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank'], { prefix: 'ltds-gcp-cors-' });
  const clients = [];
  try {
    const port = await waitForDevToolsPort(path.join(browser.profile, 'DevToolsActivePort'));
    async function request(origin, headers) {
      const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
      const cdp = await BoundedTestCdp.connect(target.webSocketDebuggerUrl);
      clients.push(cdp);
      await cdp.command('Page.navigate', { url: origin });
      const deadline = Date.now() + 10000;
      while (await cdp.evaluate('location.origin') !== origin || await cdp.evaluate('document.readyState') !== 'complete') {
        assert.ok(Date.now() < deadline, 'fixture page did not load');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      // Isolate the preflights: Chromium can cache all allow-listed headers from
      // the no-header control and otherwise skip OPTIONS for the custom request.
      const targetUrl = headers['X-Viewer-GCP-Frame'] ? url : `${url}?control=1`;
      return cdp.evaluate(`(async()=>{try{const r=await fetch(${JSON.stringify(targetUrl)},{method:'POST',headers:${JSON.stringify(headers)},body:'{}'});return {status:r.status,code:(await r.json()).code};}catch(e){return {error:e.name};}})()`);
    }
    const control = await request(allowed, { 'Content-Type': 'application/json' });
    const custom = { 'Content-Type': 'application/json', 'X-Viewer-GCP-Frame': '1' };
    const accepted = await request(allowed, custom);
    const rejected = await request(denied, custom);
    t.diagnostic(JSON.stringify({ control, accepted, rejected, requests }));
    assert.deepEqual(control, { status: 401, code: 'authentication_required' });
    assert.deepEqual(accepted, control);
    assert.deepEqual(rejected, { error: 'TypeError' });
    assert.equal(requests.filter(r => r.method === 'POST' && r.origin === allowed && r.status === 401).length, 2);
    assert.equal(requests.filter(r => r.method === 'POST' && r.origin === denied).length, 0);
    const optIn = requests.find(r => r.method === 'OPTIONS' && r.origin === allowed && r.requested?.includes('x-viewer-gcp-frame'));
    assert.equal(optIn?.status, 204);
    assert.equal(optIn.allowOrigin, allowed);
    assert.deepEqual(optIn.allowHeaders.split(','), ['Authorization', 'Content-Type', 'Idempotency-Key', 'X-Upload-Token', 'X-Chunk-SHA256', 'X-Viewer-GCP-Frame']);
    const refusal = requests.find(r => r.method === 'OPTIONS' && r.origin === denied);
    assert.equal(refusal?.status, 403);
    assert.equal(refusal.allowOrigin, undefined);
  } finally {
    clients.forEach(cdp => cdp.close());
    browser.cleanup();
  }
});
