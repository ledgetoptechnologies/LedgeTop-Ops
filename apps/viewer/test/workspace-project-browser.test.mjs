import { waitForDevToolsPort } from './devtools-port.mjs';
import { BoundedTestCdp as CdpClient } from './bounded-test-cdp.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { writeArrayBuffer } from 'geotiff';
import { acquireBrowserHarnessLock } from './browser-lock.mjs';
import { spawnBrowser, stopBrowser } from './browser-launch.mjs';
import { FINE_POINTER_SWITCH, assertFinePointer } from './fine-pointer.mjs';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const token = 'browser_workspace_token_1234567890abcdef';
const manualFixture = process.env.LTDS_WORKSPACE_MANUAL_QA === '1';
const manualFixtureGrant = 'local_fixture_grant_00000000000000000000';
// Manual mode serves only the synthetic API/compiled UI; it never launches a browser.
// Browser interaction remains with the user's selected in-app browser.
if (manualFixture) setImmediate(async () => {
  const fixture = await startFixtureServer();
  console.log(`Synthetic workspace QA: ${fixture.origin}/workspace/${manualFixtureGrant}`);
  console.log(`Responsive synthetic QA: ${fixture.origin}/manual-responsive?width=390`);
  const stop = () => fixture.server.close(() => process.exit(0));
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
});
const orthophotoFixture = Buffer.from(writeArrayBuffer(new Uint8Array([
  238,80,7, 255,150,48,
  34,97,74, 109,190,140,
]), { width:2, height:2, SamplesPerPixel:3, BitsPerSample:[8,8,8], PhotometricInterpretation:2, PlanarConfiguration:1 }));

const fixtures = {
  projects: [
    { id: 'project-johnson', displayName: 'Johnson Road Survey', description: 'Road corridor reconstruction', status: 'active' },
    { id: 'project-quarry', displayName: 'Alpha Quarry', description: 'Quarry progress capture', status: 'active' },
  ],
  datasets: [
    { id: 'dataset-johnson', projectId: 'project-johnson', displayName: 'Johnson imagery', status: 'finalized', fileCount: 48, byteSize: 7340032 },
    { id: 'dataset-quarry', projectId: 'project-quarry', displayName: 'Quarry imagery', status: 'finalized', fileCount: 12, byteSize: 1048576 },
  ],
  tasks: [
    {
      id: 'task-johnson', projectId: 'project-johnson', datasetId: 'dataset-johnson', displayName: 'Johnson reconstruction',
      status: 'processing', createdAt: '2026-08-19T12:00:00.000Z',
      metrics: { sourceImageCount: 48 },
      latestAttempt: {
        id: 'attempt-johnson', attemptNumber: 2, providerId: 'provider-nodeodm', status: 'running',
        createdAt: '2026-08-19T12:00:00.000Z', startedAt: '2026-08-19T12:01:00.000Z', updatedAt: '2026-08-19T12:05:00.000Z',
      },
    },
    {
      id: 'task-quarry', projectId: 'project-quarry', datasetId: 'dataset-quarry', displayName: 'Quarry reconstruction',
      status: 'ready_for_review', createdAt: '2026-08-18T12:00:00.000Z', metrics: { sourceImageCount: 12 },
      latestAttempt: { id: 'attempt-quarry', attemptNumber: 1, providerId: 'provider-nodeodm', status: 'ready_for_review', createdAt: '2026-08-18T12:00:00.000Z', updatedAt: '2026-08-18T12:05:00.000Z' },
    },
  ],
  providers: [
    {
      id: 'provider-nodeodm', displayName: 'TrueNAS NodeODM', type: 'nodeodm', endpoint: 'https://nodeodm.example.test',
      enabled: true, admissionLimit: 2, runtimeHealth: 'healthy', capabilityFingerprint: 'browser-fingerprint', credential: { configured: true, mode: 'token' },
      capabilities: {
        providerType: 'nodeodm', apiVersion: '2.2.3', engine: 'ODM', engineVersion: '3.5.0', taskQueueCount: 1,
        maxParallelTasks: 99999999999, options: [
          { name: 'orthophoto-resolution', type: 'float', value: 5, domain: 'float > 0', help: 'Orthophoto resolution in cm/pixel.' },
          { name: 'dsm', type: 'bool', value: false, help: 'Generate a digital surface model.' },
          { name: 'feature-quality', type: 'string', value: 'high', domain: ['ultra', 'high', 'medium', 'low', 'lowest'], help: 'Feature extraction quality.' },
          { name: 'min-num-features', type: 'int', value: 10000, help: 'Minimum number of features per image.' },
        ],
      },
    },
  ],
  presets: [{ id: 'preset-fast', displayName: 'Fast', description: '', providerType: 'nodeodm', capabilityFingerprint: 'browser-fingerprint', options: {}, enabled: true, builtIn: false }],
  outputs: [{
    id: 'output-johnson', taskId: 'task-johnson', modelId: 'model-johnson', displayName: 'Johnson output',
    status: 'published', activePublished: true, byteSize: 4096, assetCount: 3, assetKinds: ['glb', 'ortho', 'report'],
    downloadProducts: [
      { kind: 'glb', label: 'Textured model (glTF)', format: 'GLB', byteSize: 2048, fileName: 'johnson-model.glb', grantUrl: '/api/v1/processing/outputs/output-johnson/products/glb/download-grants' },
      { kind: 'ortho', label: 'Orthophoto', format: 'GeoTIFF', byteSize: 1024, fileName: 'johnson-orthophoto.tif', grantUrl: '/api/v1/processing/outputs/output-johnson/products/ortho/download-grants' },
      { kind: 'report', label: 'Quality report', format: 'PDF', byteSize: 1024, fileName: 'johnson-report.pdf', grantUrl: '/api/v1/processing/outputs/output-johnson/products/report/download-grants' },
    ],
    lod: { status: 'fallback', canGenerate: false, canRetry: true, jobId: 'derivative-stale-fallback', reason: 'Imported tiles did not verify.', recoveryAction: { kind: 'new_version', eligible: true, sourceVersionId: 'output-johnson', endpoint: '/api/v1/processing/outputs/output-johnson/lod-recovery-attempts', reason: 'Create a new immutable recovery version.' } },
    downloadUrl: '/api/v1/processing/outputs/output-johnson/assets/glb',
    reportUrl: '/api/v1/processing/outputs/output-johnson/assets/report',
    viewSessionUrl: '/api/v1/processing/outputs/output-johnson/view-sessions',
  }, {
    id: 'output-johnson-archived', taskId: 'task-johnson', modelId: 'model-johnson-old', displayName: 'Johnson archived output',
    status: 'archived', activePublished: false, byteSize: 2048, assetCount: 1, assetKinds: [],
  }, {
    id: 'output-quarry-ready', taskId: 'task-quarry', modelId: 'model-quarry', attemptId: 'attempt-quarry', displayName: 'Quarry ready output',
    status: 'ready', activePublished: false, byteSize: 3072, assetCount: 3, assetKinds: ['glb', 'ortho', 'report'],
    lod: { status: 'eligible', canGenerate: true },
    downloadUrl: '/api/v1/processing/outputs/output-quarry-ready/assets/glb',
    reportUrl: '/api/v1/processing/outputs/output-quarry-ready/assets/report',
  }],
  operations: [{
    id: 'operation-running', type: 'webodm_task_import', subject: 'server import', projectId: 'project-johnson',
    status: 'leased', phase: 'adopting', progress: .35, source: { kind: 'server_zip', browserTransferRequired: false, transferComplete: true },
    attemptCount: 1, heartbeatAt: '2026-08-19T13:04:00.000Z', createdAt: '2026-08-19T13:00:00.000Z', updatedAt: '2026-08-19T13:04:00.000Z',
  }, {
    id: 'operation-failed', type: 'webodm_task_import', subject: 'failed import', projectId: 'project-quarry',
    status: 'failed', phase: 'failed', progress: .25, source: { kind: 'server_folder', browserTransferRequired: false, transferComplete: true },
    attemptCount: 1, errorCode: 'invalid_archive', errorMessage: 'The archive could not be imported.', createdAt: '2026-08-19T11:00:00.000Z', updatedAt: '2026-08-19T11:02:00.000Z',
  }, {
    id: 'operation-recovery-failed', type: 'lod_recovery', subject: 'failed recovery', projectId: 'project-johnson',
    sourceOutputId: 'output-johnson',
    status: 'failed', phase: 'failed', progress: .6, source: { kind: 'existing_model', browserTransferRequired: false, transferComplete: true },
    attemptCount: 1, errorCode: 'lod_recovery_source_changed', errorMessage: 'Recovery source validation failed; the existing model remains safe.', createdAt: '2026-08-19T10:00:00.000Z', updatedAt: '2026-08-19T10:02:00.000Z',
  }],
  derivatives: [
    { id: 'derivative-running', attemptId: 'attempt-running', type: 'lod_audit', status: 'leased', optional: true, result: {}, taskId: 'task-running', taskDisplayName: 'Existing tile audit', projectId: 'project-johnson', projectDisplayName: 'Johnson Road Survey', heartbeatAt: '2026-08-19T13:04:00.000Z', createdAt: '2026-08-19T13:00:00.000Z', updatedAt: '2026-08-19T13:04:00.000Z' },
    { id: 'derivative-queued', attemptId: 'attempt-queued', type: 'mesh_tiles', status: 'pending', optional: true, result: {}, taskId: 'task-queued', taskDisplayName: 'Queued tile model', projectId: 'project-quarry', projectDisplayName: 'Alpha Quarry', createdAt: '2026-08-19T12:00:00.000Z', updatedAt: '2026-08-19T12:00:00.000Z' },
    { id: 'derivative-failed', attemptId: 'attempt-johnson', type: 'mesh_tiles', status: 'failed', optional: true, result: { error: 'Tile conversion failed; the original model remains available.' }, taskId: 'task-johnson', taskDisplayName: 'Johnson task', projectId: 'project-johnson', projectDisplayName: 'Johnson Road Survey', createdAt: '2026-08-19T11:00:00.000Z', updatedAt: '2026-08-19T11:02:00.000Z' },
  ],
};

function browserPath() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find(existsSync) || null;
}

async function removeBrowserProfile(profile, t) {
  if (!profile) return;
  const resolved = path.resolve(profile);
  const expectedPrefix = path.resolve(tmpdir(), 'ltds-viewer-browser-');
  if (!resolved.startsWith(expectedPrefix)) throw new Error(`refusing to remove unexpected browser profile: ${resolved}`);
  // Kills any browser still on this run's own profile (Edge relaunches itself on Windows).
  stopBrowser(resolved, { removeProfile: false });
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(resolved, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  if (process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(lastError?.code)) {
    t.diagnostic(`Windows retained a lock on temporary browser profile ${resolved}; functional browser assertions completed.`);
    return;
  }
  throw lastError;
}

function json(response, status = 200) {
  return { status, body: Buffer.from(JSON.stringify(response)), type: 'application/json; charset=utf-8' };
}

function apiResponse(url, runtime, method = 'GET', body = {}) {
  const pathname = url.pathname;
  if (pathname === '/api/v1/admin-sessions/current') {
    return json({
      controllerOrigin: 'https://ops.example.test',
      session: {
        id: 'browser-session', subject: 'ops:browser-audit', displayUnits: 'imperial',
        permissions: runtime.permissions || ['viewer.projects.read','viewer.projects.write','viewer.datasets.read','viewer.datasets.write','viewer.datasets.import','viewer.processing.read','viewer.processing.write','viewer.processing.publish','viewer.providers.read','viewer.providers.write','viewer.storage.purge','viewer.gcp.read','viewer.gcp.write','viewer.shares.read','viewer.shares.create','viewer.shares.revoke','viewer.client_grants.manage'],
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
    });
  }
  if(pathname==='/api/v1/admin-sessions/redeem'&&method==='POST'&&runtime.gcpRenewal&&body.grant==='synthetic_browser_renewal_grant_01'){
    const envelope=JSON.parse(apiResponse(new URL('/api/v1/admin-sessions/current',url),runtime).body);
    envelope.session.expiresAt=new Date(Date.now()+7200000+1000*++runtime.gcpRenewal).toISOString();
    return json({...envelope,accessToken:token});
  }
  if (pathname === '/api/v1/projects') return json({ projects: fixtures.projects.filter(item=>!runtime.archivedProjects.has(item.id)), nextCursor: null });
  const projectFolders = pathname.match(/^\/api\/v1\/projects\/([^/]+)\/folders$/);
  if (projectFolders && method === 'GET') return json({folders:[]});
  if (pathname === '/api/v1/datasets') return json({ datasets: fixtures.datasets, nextCursor: null });
  if (pathname === '/api/v1/tasks') {
    const projectId=url.searchParams.get('projectId');
    const tasks=[...fixtures.tasks.map(item=>runtime.taskOverrides?.[item.id]?{...item,...runtime.taskOverrides[item.id]}:item),...runtime.submittedTasks].filter(item=>!runtime.archivedTasks.has(item.id))
      .map(item=>{
        const stored=runtime.folderProcessing?.getTask(item.id);
        return stored?{...item,projectId:stored.projectId,folderId:stored.folderId,folderRevision:stored.folderRevision,status:stored.status}:item;
      })
      .filter(item=>!projectId||item.projectId===projectId);
    return json({tasks,nextCursor:null});
  }
  // A submission (New task or Duplicate) adds a queued task to the list; nothing processes.
  if (pathname === '/api/v1/task-submissions' && method === 'POST') {
    const createdAt=new Date().toISOString(),attempt={id:`attempt-submitted-${runtime.submittedTasks.length+1}`,attemptNumber:1,providerId:body.providerId,presetId:body.presetId||null,options:body.options||{},status:'pending',createdAt,updatedAt:createdAt};
    const task={id:`task-submitted-${runtime.submittedTasks.length+1}`,projectId:body.projectId,folderId:body.folderId??null,folderRevision:0,datasetId:body.datasetId,displayName:body.taskDisplayName,status:'queued',createdAt,metrics:{},latestAttempt:attempt};
    runtime.submittedTasks.push(task);return json({task,attempt,replayed:false},201);
  }
  const submitted=runtime.submittedTasks.find(item=>pathname===`/api/v1/tasks/${item.id}`);
  if (submitted) return json({task:submitted});
  const fixtureDataset=fixtures.datasets.find(item=>pathname===`/api/v1/datasets/${item.id}`);
  if (fixtureDataset && method === 'GET') return json({dataset:fixtureDataset});
  if (pathname === '/api/v1/processing/providers' && method === 'GET') return json({ providers: runtime.providers || fixtures.providers });
  if (pathname === '/api/v1/processing/providers/provider-nodeodm' && method === 'PATCH') return json({ provider: { ...fixtures.providers[0], ...body } });
  if (pathname === '/api/v1/processing/providers/provider-nodeodm/credential' && ['PUT', 'DELETE'].includes(method)) return json({ provider: fixtures.providers[0] });
  // The fixture has one enabled node, so the Viewer refuses to remove it.
  if (pathname === '/api/v1/processing/providers/provider-nodeodm' && method === 'DELETE') return json({ error: 'This is the only enabled node, so new tasks would have nowhere to run. Enable another node first, or disable this one, then remove it.', code: 'provider_last_enabled' }, 409);
  if (pathname === '/api/v1/processing/providers/provider-nodeodm/capabilities/probe' && method === 'POST') return json({ capabilities: fixtures.providers[0].capabilities, fingerprint: 'browser-fingerprint' });
  if (pathname === '/api/v1/processing/providers/provider-nodeodm/capabilities/refresh' && method === 'POST') return json({ capabilities: fixtures.providers[0].capabilities, fingerprint: 'browser-fingerprint' });
  if (pathname === '/api/v1/processing/presets' && method === 'GET') return json({ presets: fixtures.presets });
  if (pathname === '/api/v1/processing/presets' && method === 'POST') return json({ preset: { id: 'preset-new', providerType: 'nodeodm', capabilityFingerprint: 'browser-fingerprint', ...body } }, 201);
  if (pathname.startsWith('/api/v1/processing/presets/') && ['PATCH', 'DELETE'].includes(method)) return method === 'DELETE' ? { status: 204, body: Buffer.alloc(0), type: 'application/json' } : json({ preset: { ...fixtures.presets[0], ...body } });
  if (pathname === '/api/v1/processing/outputs') return json({ outputs: runtime.outputs, nextCursor: null });
  const shareMatch = pathname.match(/^\/api\/v1\/processing\/outputs\/([^/]+)\/shares$/);
  if (shareMatch) {
    const output = runtime.outputs.find(item => item.id === shareMatch[1]);
    if (!output) return json({ error: 'output_not_found' }, 404);
    if (method === 'GET') return json({ shares: runtime.shares.filter(item => item.outputId === output.id),
      publicationRequired: !output.activePublished, existingAccessUpdateRequired: false,
      eligibleAssetKinds: output.assetKinds.filter(kind => kind !== 'report') });
    if (manualFixture && method === 'POST') {
      if (!output.activePublished && body.publishIfReady !== true) return json({ error: 'publication_confirmation_required' }, 409);
      output.activePublished = true; output.status = 'published';
      const share = { id: `synthetic-share-${runtime.shares.length + 1}`, outputId: output.id,
        label: body.label, hasPassword: Boolean(body.password), revokedAt: null,
        expiresAt: body.expiresAt || null, permissions: body.permissions,
        allowedViews: body.allowedViews ?? null, accessCount: 0 };
      runtime.shares.push(share);
      return json({ share, viewUrl: `/share/synthetic-${share.id}` }, 201);
    }
  }
  const managedShare = pathname.match(/^\/api\/v1\/processing\/shares\/([^/]+)(\/link)?$/);
  if (manualFixture && managedShare && ['GET', 'PATCH'].includes(method)) {
    const share = runtime.shares.find(item => item.id === managedShare[1]);
    if (!share || share.revokedAt) return json({ error: 'share_not_found' }, 404);
    if (managedShare[2] && method === 'GET') return json({ viewUrl: `/share/synthetic-${share.id}` });
    if (!managedShare[2] && method === 'PATCH') {
      for (const key of ['label', 'expiresAt', 'permissions', 'allowedViews']) {
        if (Object.hasOwn(body, key)) share[key] = body[key];
      }
      if (Object.hasOwn(body, 'password')) share.hasPassword = Boolean(body.password);
      return json({ share });
    }
  }
  if (manualFixture && pathname.startsWith('/api/v1/processing/shares/') && method === 'DELETE') {
    const share = runtime.shares.find(item => pathname.endsWith(`/${item.id}`));
    if (!share) return json({ error: 'share_not_found' }, 404);
    share.revokedAt = new Date().toISOString();
    return json({ share });
  }
  if (pathname === '/api/v1/processing/outputs/output-johnson/view-sessions' && method === 'POST') return json({ grant: '99999999-8888-4777-8666-555555555555', sessionMode: 'published', sessionTtlSeconds: 1800, modelId: 'model-johnson', modelVersionId: 'output-johnson', embedUrl: '/session/99999999-8888-4777-8666-555555555555' }, 201);
  if (pathname === '/api/v1/attempts/attempt-quarry/review-sessions' && method === 'POST') return json({ grant: '11111111-2222-4333-8444-555555555555', sessionMode: 'review', sessionTtlSeconds: 1800, attemptId: 'attempt-quarry', modelId: 'model-quarry', modelVersionId: 'output-quarry-ready', embedUrl: '/session/11111111-2222-4333-8444-555555555555', assetKinds: ['glb', 'ortho', 'report'] }, 201);
  const productGrant = pathname.match(/^\/api\/v1\/processing\/outputs\/([^/]+)\/products\/([^/]+)\/download-grants$/);
  if (productGrant && method === 'POST') {
    const product = runtime.outputs.find(output => output.id === productGrant[1])?.downloadProducts?.find(item => item.kind === productGrant[2]);
    if (!product) return json({ error: 'product_not_found' }, 404);
    return json({ url: `/api/v1/processing/product-downloads/synthetic-${product.kind}`, fileName: product.fileName }, 201);
  }
  if (pathname === '/api/v1/processing/outputs/output-johnson/assets/glb') return { status: 200, body: Buffer.from('browser-glb'), type: 'model/gltf-binary' };
  if (pathname === '/api/v1/processing/outputs/output-johnson/assets/ortho') return { status: 200, body: orthophotoFixture, type: 'image/tiff' };
  if (pathname === '/api/v1/processing/outputs/output-johnson/assets/report') return { status: 200, body: Buffer.from('%PDF-browser'), type: 'application/pdf' };
  if (pathname === '/api/v1/processing/outputs/output-johnson' && method === 'DELETE') return json({ output: fixtures.outputs[0], trash: { id: 'trash-output-live' } });
  if (pathname === '/api/v1/processing/outputs/output-johnson-archived' && method === 'DELETE') return json({ output: fixtures.outputs[1], trash: { id: 'trash-output' } });
  if (pathname === '/api/v1/projects/project-quarry' && method === 'DELETE') { runtime.archivedProjects.add('project-quarry'); runtime.failNextStorage = true; return json({ trash: { id: 'trash-project', entityType: 'project' } }); }
  const taskDelete = pathname.match(/^\/api\/v1\/tasks\/([^/]+)$/);
  if (taskDelete && method === 'DELETE') { runtime.archivedTasks.add(taskDelete[1]); return json({ trash: { id: `trash-task-${taskDelete[1]}`, entityType: 'task' } }); }
  const taskRestore = pathname.match(/^\/api\/v1\/storage\/trash\/trash-task-([^/]+)\/restore$/);
  if (taskRestore && method === 'POST' && runtime.archivedTasks.delete(taskRestore[1])) return json({ task: { id: taskRestore[1] } });
  if (pathname === '/api/v1/datasets/dataset-johnson' && method === 'DELETE') return json({ trash: { id: 'trash-dataset' } });
  if (pathname === '/api/v1/storage') {
    if (runtime.failNextStorage) { runtime.failNextStorage = false; return json({ error: 'storage_inventory_unavailable', message: 'Storage inventory is temporarily unavailable.' }, 503); }
    return url.searchParams.get('cursor')
      ? json({ storage: {}, trash: { items: [{ id: 'trash-second-page', entityId: 'output-trash', entityType: 'output', displayName: 'Old output', byteSize: 1024, purgeAfter: '2026-10-01T00:00:00.000Z' }], nextCursor: null } })
      : json({ storage: {
        datasets: { total: 10 * 1024 ** 2, available: 6 * 1024 ** 2, reserve: 1024 },
        models: { total: 20 * 1024 ** 2, available: 12 * 1024 ** 2, reserve: 1024 },
        cache: { total: 30 * 1024 ** 2, available: 18 * 1024 ** 2, reserve: 1024 },
        trash: { total: 40 * 1024 ** 2, available: 24 * 1024 ** 2, reserve: 1024 },
      }, usage: { status: 'complete', measuredAt: '2026-09-05T12:00:00.000Z', totalBytes: 40 * 1024 ** 2,
        categories: Object.fromEntries(['sources', 'products', 'cache', 'trash', 'other'].map((name, index) => [name, { bytes: [4, 8, 12, 16, 0][index] * 1024 ** 2, files: index + 1 }])),
        filesystems: [{ availableBytes: 60 * 1024 ** 2, totalBytes: 100 * 1024 ** 2, roots: ['datasets', 'models', 'cache', 'trash'] }],
      }, trash: { items: [{ id: 'trash-johnson', entityId: 'dataset-trash', entityType: 'dataset', displayName: 'Discarded draft', byteSize: 0, purgeAfter: '2026-10-02T00:00:00.000Z' }], nextCursor: 'trash-page-two' } });
  }
  if (pathname === '/api/v1/storage/mutations') return json({ mutations: [{ id: 'mutation-failed', type: 'restore', entityType: 'output', entityId: 'output-conflict', status: 'failed', errorCode: 'storage_conflict', errorMessage: 'destination conflicts with the recorded item' }], nextCursor: null });
  if (pathname === '/api/v1/storage/mutations/mutation-failed/retry' && method === 'POST') return json({ mutation: { id: 'mutation-failed', status: 'complete' } });
  if (pathname === '/api/v1/storage/trash/trash-johnson/restore' && method === 'POST') return json({ dataset: { id: 'dataset-trash', status: 'archived' } });
  if (pathname === '/api/v1/storage/trash/trash-johnson' && method === 'DELETE') return { status: 204, body: Buffer.alloc(0), type: 'application/json' };
  if (pathname === '/api/v1/processing/ready') return json({ ok: true });
  if (pathname === '/api/v1/workspace/native-client-grants') return json({targets:[],grants:[]});
  if (pathname === '/api/v1/workspace/client-grants') return json({ projects: [], associations: [], grants: [] });
  if (pathname === '/api/v1/operations' && method === 'GET') return json({ operations: runtime.operations, nextCursor: null });
  if (pathname === '/api/v1/processing/derivatives' && method === 'GET') return json({ derivatives: runtime.derivatives });
  if (pathname === '/api/v1/diagnostics/runs' && method === 'GET') return url.searchParams.get('cursor')
    ? json({ runs: [{ attemptId: 'attempt-global-older', attemptNumber: 1, taskId: 'task-quarry', taskDisplayName: 'Quarry reconstruction', projectId: 'project-quarry', projectDisplayName: 'Alpha Quarry', status: 'succeeded', phase: 'complete', derivativeCount: 1, failedDerivativeCount: 0, createdAt: '2026-08-16T12:00:00.000Z', updatedAt: '2026-08-16T12:05:00.000Z', completedAt: '2026-08-16T12:05:00.000Z' }], nextCursor: null })
    : json({ runs: [
      { attemptId: 'attempt-johnson', attemptNumber: 2, taskId: 'task-johnson', taskDisplayName: 'Johnson reconstruction', projectId: 'project-johnson', projectDisplayName: 'Johnson Road Survey', status: 'running', phase: 'processing', derivativeCount: 0, failedDerivativeCount: 0, createdAt: '2026-08-18T12:00:00.000Z', updatedAt: '2026-08-18T12:04:00.000Z' },
      { attemptId: 'attempt-johnson-old', attemptNumber: 1, taskId: 'task-johnson', taskDisplayName: 'Johnson reconstruction', projectId: 'project-johnson', projectDisplayName: 'Johnson Road Survey', status: 'failed', phase: 'obj2tiles_generate', error: { code: 'obj2tiles_exit_nonzero', message: 'Textured tile conversion failed.' }, derivativeCount: 1, failedDerivativeCount: 1, createdAt: '2026-08-17T12:00:00.000Z', updatedAt: '2026-08-17T12:04:00.000Z', completedAt: '2026-08-17T12:04:00.000Z' },
      { attemptId: 'attempt-global-flaky', attemptNumber: 2, taskId: 'task-quarry', taskDisplayName: 'Quarry reconstruction', projectId: 'project-quarry', projectDisplayName: 'Alpha Quarry', status: 'failed', phase: 'materializing_recovery', error: { code: 'recovery_failed', message: 'Recovery diagnostics are available.' }, derivativeCount: 0, failedDerivativeCount: 0, createdAt: '2026-08-18T12:00:00.000Z', updatedAt: '2026-08-18T12:03:00.000Z', completedAt: '2026-08-18T12:03:00.000Z' },
    ], nextCursor: 'diagnostic-page-two' });
  if (pathname === '/api/v1/processing/derivatives/derivative-failed/retry' && method === 'POST') {
    runtime.derivatives = runtime.derivatives.map(job => job.id === 'derivative-failed' ? { ...job, status: 'pending', result: {} } : job);
    return json({ derivative: runtime.derivatives.find(job => job.id === 'derivative-failed') }, 202);
  }
  if (pathname === '/api/v1/processing/derivatives/derivative-stale-fallback/retry' && method === 'POST') {
    return json({ derivative: { id: 'derivative-stale-fallback', status: 'pending', manualRetryCount: 1 } }, 202);
  }
  if (pathname === '/api/v1/processing/outputs/output-quarry-ready/derivatives/tiles' && method === 'POST') {
    const derivative = { id: 'derivative-quarry', attemptId: 'attempt-quarry', type: 'mesh_tiles', status: 'pending', optional: true, result: {}, taskId: 'task-quarry', taskDisplayName: 'Quarry reconstruction', projectId: 'project-quarry', projectDisplayName: 'Alpha Quarry', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    runtime.derivatives = [derivative, ...runtime.derivatives];
    return json({ derivative }, 202);
  }
  if (pathname === '/api/v1/processing/outputs/output-johnson/lod-recovery-attempts' && method === 'POST') {
    const queued = { id: 'operation-recovery-new', type: 'lod_recovery', subject: 'ops:browser-audit', projectId: 'project-johnson', status: 'queued', phase: 'queued', progress: 0, source: { kind: 'existing_model', browserTransferRequired: false, transferComplete: true }, attemptCount: 0, heartbeatAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    runtime.operations = [{ ...queued, status: 'leased', phase: 'validating_source', progress: .25, attemptCount: 1, heartbeatAt: new Date().toISOString(), processingAttemptId: 'attempt-recovery-new' }, ...runtime.operations];
    return json({ operation: queued }, 202);
  }
  if (pathname === '/api/v1/processing/outputs/output-johnson/companion-repair-attempts' && method === 'POST') {
    if (runtime.rejectCompanionRepair) return json({ error: 'companion_source_changed', message: 'Retained companion source verification failed.' }, 409);
    const operation = {
      id: 'operation-companion', type: 'lod_recovery', companionRepair: true, sourceOutputId: 'output-johnson',
      projectId: 'project-johnson', status: 'queued', phase: 'queued', progress: 0,
      source: { kind: 'existing_model', browserTransferRequired: false, transferComplete: true },
      attemptCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    runtime.operations = [operation, ...runtime.operations];
    return json({ operation }, 202);
  }
  if (pathname === '/api/v1/operations/operation-companion/retry' && method === 'POST') {
    runtime.operations = runtime.operations.map(operation => operation.id === 'operation-companion'
      ? { ...operation, status: 'queued', phase: 'queued', progress: 0, errorCode: null, errorMessage: null, updatedAt: new Date().toISOString() }
      : operation);
    return json({ operation: runtime.operations.find(operation => operation.id === 'operation-companion') }, 202);
  }
  if (pathname === '/api/v1/operations/operation-failed/retry' && method === 'POST') {
    runtime.operations = runtime.operations.map(operation => operation.id === 'operation-failed' ? { ...operation, status: 'queued', phase: 'queued', progress: 0, heartbeatAt: null, errorCode: null, errorMessage: null, updatedAt: new Date().toISOString() } : operation);
    return json({ operation: runtime.operations.find(operation => operation.id === 'operation-failed') }, 202);
  }
  if (pathname === '/api/v1/operations/operation-recovery-failed/retry' && method === 'POST') {
    runtime.operations = runtime.operations.map(operation => operation.id === 'operation-recovery-failed' ? { ...operation, status: 'queued', phase: 'queued', progress: 0, heartbeatAt: null, errorCode: null, errorMessage: null, updatedAt: new Date().toISOString() } : operation);
    return json({ operation: runtime.operations.find(operation => operation.id === 'operation-recovery-failed') }, 202);
  }
  if (pathname === '/api/v1/processing/server-task-imports/browse' && method === 'GET') return json({ path: '', entries: [{ name: 'church-backup.zip', relativePath: 'church-backup.zip', kind: 'zip', byteSize: 4096 }], nextCursor: null });
  if (pathname === '/api/v1/processing/webodm-task-imports' && method === 'POST') {
    const operation = { id: 'operation-new', type: 'webodm_task_import', subject: body.taskDisplayName, projectId: body.projectId, status: 'queued', phase: 'queued', progress: 0, source: { kind: 'server_zip', browserTransferRequired: false, transferComplete: true }, attemptCount: 0, heartbeatAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    runtime.operations = [operation, ...runtime.operations];
    return json({ operation }, 202);
  }
  if (pathname === '/api/v1/tasks/task-johnson') {
    return json({ task: { ...fixtures.tasks[0], metrics: {
      averageGsdM: 0.021, surveyedAreaM2: 18000, sourceImageCount: 48, reconstructedPointCount: 1250000,
      georeferencingCrs: 'EPSG:32616', processingDurationMs: 240000, processingStatus: 'running', outputCount: 1,
      taskDiskUsageBytes: 9437184,
    }, outputs: runtime.outputs } });
  }
  // Like the task list, the detail follows a task the folder backend stores (its project, folder and revision).
  if (pathname === '/api/v1/tasks/task-quarry') return json({ task: { ...fixtures.tasks[1], ...(stored => stored ? { projectId: stored.projectId, folderId: stored.folderId, folderRevision: stored.folderRevision } : {})(runtime.folderProcessing?.getTask('task-quarry')), status: runtime.archivedTasks.has('task-quarry')?'archived':'ready_for_review', metrics: { sourceImageCount: 12, processingStatus: 'ready_for_review', outputCount: 1 }, outputs: [fixtures.outputs[2]] } });
  if (pathname === '/api/v1/tasks/task-johnson/storage') return json({ task: { totalBytes: 9437184 } });
  if (pathname === '/api/v1/tasks/task-quarry/storage') return json({ task: { totalBytes: 1048576 } });
  if (pathname === '/api/v1/tasks/task-johnson/attempts') return url.searchParams.get('cursor')
    ? json({ attempts: [{ id: 'attempt-johnson-old', attemptNumber: 1, providerId: 'provider-nodeodm', providerTaskId: 'nodeodm-41', status: 'failed', errorCode: 'obj2tiles_exit_nonzero', errorMessage: 'Textured tile conversion failed.', createdAt: '2026-08-17T12:00:00.000Z', startedAt: '2026-08-17T12:01:00.000Z', completedAt: '2026-08-17T12:04:00.000Z' }], nextCursor: null })
    : json({ attempts: [fixtures.tasks[0].latestAttempt], nextCursor: 'older-johnson-runs' });
  if (pathname === '/api/v1/tasks/task-quarry/attempts') return json({ attempts: [fixtures.tasks[1].latestAttempt], nextCursor: null });
  const gcpSet = { id: 'gcp-set-johnson', displayName: 'Rome Dam control', pointCount: 1, crs: 'EPSG:32616', provenance: { coordinateSystem: 'NAD83 / UTM zone 16N', verticalDatum: 'NAVD88', linearUnit: 'ftUS' } };
  const gcpPoint = { id: 'gcp-point-1', externalId: 'ltds-1', label: 'ltds-1', latitude: 44.1, longitude: -88.2, elevationM: 220 };
  if (pathname === '/api/v1/datasets/dataset-johnson/gcp-sets') return json({ sets: [gcpSet] });
  if (pathname === '/api/v1/gcp-sets/gcp-set-johnson') return json({ set: gcpSet, points: [gcpPoint] });
  if (pathname === '/api/v1/tasks/task-johnson/gcp-correspondences' && method === 'GET') return json({ correspondences: runtime.correspondences });
  if (pathname === '/api/v1/tasks/task-johnson/gcp-correspondences' && method === 'POST') {
    const correspondence = { id: 'gcp-mark-1', ...body };
    runtime.correspondences = [correspondence];
    return json({ correspondence }, 201);
  }
  if (pathname === '/api/v1/gcp-correspondences/gcp-mark-1' && method === 'PATCH') {
    runtime.correspondences = runtime.correspondences.map(item => ({ ...item, ...body }));
    return json({ correspondence: runtime.correspondences[0] });
  }
  if (pathname === '/api/v1/gcp-correspondences/gcp-mark-1' && method === 'DELETE') {
    runtime.correspondences = [];
    return { status: 204, body: Buffer.alloc(0), type: 'application/json' };
  }
  if (pathname === '/api/v1/datasets/dataset-johnson/gcp-images') return json({ images: [{ id: 'image-1', relativePath: 'DJI_0001.JPG', distanceM: 4.2, width: 100, height: 80 }], ranking: { mode: 'auto', notice: 'Adaptive camera spacing', warnings: [] } });
  if (pathname === '/api/v1/datasets/dataset-johnson/gcp-images/image-1/content') return { status: 200, body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"><rect width="100" height="80" fill="#555"/></svg>'), type: 'image/svg+xml' };
  if (pathname === '/api/v1/attempts/attempt-johnson') {
    const sequence = ++runtime.logSequence;
    const createdAt = new Date().toISOString();
    return json({
      attempt: fixtures.tasks[0].latestAttempt,
      logs: [
        ...Array.from({ length: runtime.longTaskOutput ? 50 : 0 }, (_, index) => ({ createdAt, level: 'info', message: `Fixture output line ${index}` })),
        { createdAt, level: 'info', message: `Running stage odm_dem · browser refresh ${sequence}` },
      ],
    });
  }
  if (runtime.testIngestRecovery && pathname === '/api/v1/attempts/attempt-johnson-old/recover-ingest' && method === 'POST') {
    runtime.recoveryPosts = (runtime.recoveryPosts || 0) + 1;
    if (runtime.recoveryPosts === 1) return json({error:'synthetic_uncertain'},503);
    runtime.recoveryDone = true; return json({attempt:{id:'attempt-johnson-old',status:'ingesting'}},202);
  }
  if (pathname === '/api/v1/attempts/attempt-johnson-old/diagnostics') return json({ diagnostics: {
    ...(runtime.testIngestRecovery ? {recovery:{kind:'ingest',available:!runtime.recoveryDone,remainingRequests:3}} : {}),
    attempt: { id: 'attempt-johnson-old', attemptNumber: 1, status: 'failed' },
    errorDetail: { errorCode: 'obj2tiles_exit_nonzero', errorMessage: 'Textured tile conversion failed.', stage: 'obj2tiles_generate', diagnosticId: 'diag-browser-41' },
    events: [
      { stage: 'source_validate', state: 'succeeded', summary: 'Textured OBJ source verified.', createdAt: '2026-08-17T12:02:00.000Z' },
      { stage: 'obj2tiles_generate', state: 'failed', summary: 'Obj2Tiles exited with code 1.', createdAt: '2026-08-17T12:04:00.000Z' },
    ],
    derivativeJobs: [{ id: 'derivative-old', type: 'mesh_tiles', status: 'failed', errorMessage: 'Tile conversion failed.' }],
    processingJobs: [], operations: [], logs: [{ createdAt: '2026-08-17T12:04:00.000Z', level: 'error', message: 'Obj2Tiles exited with code 1 [REDACTED PATH]' }],
    logsTruncated: false, logRetentionDays: 30,
  } });
  if (pathname === '/api/v1/attempts/attempt-global-flaky/diagnostics') {
    runtime.flakyDiagnosticRequests += 1;
    if (runtime.flakyDiagnosticRequests === 1) return json({ error: 'diagnostics_temporarily_unavailable', message: 'Run diagnostics are temporarily unavailable.' }, 503);
    return json({ diagnostics: {
      attempt: { id: 'attempt-global-flaky', attemptNumber: 2, status: 'failed' },
      events: [{ eventType: 'materializing_recovery', status: 'failed', message: 'Recovery materialization failed.', createdAt: '2026-08-18T12:03:00.000Z' }],
      derivatives: [], operation: null,
      logs: [{ createdAt: '2026-08-18T12:03:00.000Z', level: 'error', message: 'Retained sanitized recovery output [REDACTED PATH]' }],
      logsTruncated: false, logRetentionDays: 30,
    } });
  }
  if (pathname === '/api/v1/attempts/attempt-global-older/diagnostics') return json({ diagnostics: {
    attempt: { id: 'attempt-global-older', attemptNumber: 1, status: 'ready_for_review' },
    events: [{ eventType: 'processing.ready_for_review', status: 'succeeded', message: 'Verified derivative registered.', createdAt: '2026-08-16T12:05:00.000Z' }],
    derivativeJobs: [{
      id: 'derivative-rome-v4', type: 'mesh_tiles', status: 'complete', summary: 'Verified derivative registered and ready for the Viewer.',
      auditEvidence: { policyRevision: 'ltds-controlled-surface-policy-v4', acceptance: 'gray-zone', metric: 'areaRelativeDelta', observed: 0.000010618457348535776, limit: 0.00001, grayZoneLimit: 0.000012, numericalAgreement: 0, equivalenceSha256: 'e'.repeat(64) },
    }],
    processingJobs: [], operations: [], logs: [], logsTruncated: false, logRetentionDays: 30,
  } });
  return json({ error: `Unhandled fixture route: ${pathname}` }, 404);
}

function startFixtureServer() {
  const runtime = { logSequence: 0, flakyDiagnosticRequests: 0, correspondences: [], shares: [], requests: [], permissions: null, outputs: structuredClone(fixtures.outputs), archivedProjects: new Set(), archivedTasks: new Set(), submittedTasks: [], failNextStorage: false, operations: structuredClone(fixtures.operations), derivatives: structuredClone(fixtures.derivatives) };
  const builtRoot = path.resolve(process.env.VIEWER_BROWSER_DIST || path.join(root, 'dist'));
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    let result;
    if (manualFixture && url.pathname === '/manual-responsive') {
      // A real nested viewport exercises production media queries without
      // changing the user's browser window. This is layout QA, not touch-device
      // emulation. The route and grant exist only in the local synthetic fixture.
      const width = [320, 390, 1200].includes(Number(url.searchParams.get('width'))) ? Number(url.searchParams.get('width')) : 390;
      result = { status: 200, type: 'text/html; charset=utf-8', body: Buffer.from(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Synthetic responsive Viewer QA</title><style>body{margin:8px;background:#333;color:white;font:14px sans-serif}nav{margin-bottom:8px}a{color:white;margin-right:16px}iframe{display:block;border:1px solid #888;width:${width}px;height:844px;max-width:none}</style><nav>Synthetic layout viewport: <a href="?width=320">320px</a><a href="?width=390">390px</a><a href="?width=1200">1200px</a></nav><iframe title="Synthetic Viewer workspace" src="/workspace/${manualFixtureGrant}"></iframe>`) };
    } else if (url.pathname.startsWith('/api/')) {
      if (manualFixture && url.pathname === '/api/v1/admin-sessions/redeem' && request.method === 'POST') {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
        const session = apiResponse(new URL('/api/v1/admin-sessions/current', url), runtime, 'GET', {});
        result = body.grant === manualFixtureGrant ? json({ ...JSON.parse(session.body.toString()), accessToken: token }) : json({ error: 'invalid_fixture_grant' }, 401);
      } else if (request.headers.authorization !== `Bearer ${token}`) result = json({ error: 'authorization_required' }, 401);
      else {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const raw = Buffer.concat(chunks).toString();
        let body = {};
        if (raw) try { body = JSON.parse(raw); } catch {}
        const received = { method: request.method, path: url.pathname, query: url.search, rawBody: raw, body, idempotencyKey: request.headers['idempotency-key']||null };
        runtime.requests.push(received);
        const trace = runtime.gcpBaselineTrace?.(received);
        if(trace)response.once('finish',()=>trace('sent',{status:response.statusCode}));
        if (url.pathname === '/api/v1/processing/outputs/output-johnson/assets/ortho' && runtime.orthophotoResponseGate) {
          await runtime.orthophotoResponseGate;
        }
        if (url.pathname === '/api/v1/tasks/task-johnson' && runtime.taskDetailResponseGate) {
          await runtime.taskDetailResponseGate;
        }
        if(url.pathname.endsWith('/gcp-sets')&&runtime.gcpSetListGate)await runtime.gcpSetListGate;
        if(url.pathname.endsWith('/gcp-sources')&&url.searchParams.has('cursor')&&runtime.gcpSourcePageGate){
          await runtime.gcpSourcePageGate;
          if(runtime.gcpSourcePageFailure){response.writeHead(400,{'Content-Type':'application/json'});response.end(JSON.stringify({code:'invalid_cursor',message:'Synthetic invalid cursor'}));return;}
        }
        if(runtime.gcpMarkerResponseGate&&request.method==='GET'&&/^\/api\/v1\/gcp-sets\/[^/]+$/.test(url.pathname)){
          const gate=runtime.gcpMarkerResponseGate;runtime.gcpMarkerResponseGate=null;trace?.('held-before-upstream');await gate;
        }
        if (manualFixture && request.method !== 'GET') console.log(`Synthetic mutation: ${request.method} ${url.pathname}`);
        if(runtime.gcpBackend&&/\/(?:gcp-sources|gcp-sets|gcp-points|gcp-correspondences|gcp-images|gcp-checkpoints)(?:\/|$)/.test(url.pathname)){
          if(runtime.gcpIncludeDispatchGate&&request.method==='PATCH'&&url.pathname.endsWith('/inclusion')){
            const gate=runtime.gcpIncludeDispatchGate;runtime.gcpIncludeDispatchGate=null;trace?.('held-before-upstream');await gate;
          }
          if(runtime.gcpRejectIncludeOnce&&request.method==='PATCH'&&url.pathname.endsWith('/inclusion')){runtime.gcpRejectIncludeOnce=false;response.writeHead(400,{'Content-Type':'application/json'});response.end(JSON.stringify({code:'invalid_gcp_point',error:'synthetic_include_rejected'}));return;}
          if(runtime.gcpFailMarkerReadOnce&&request.method==='GET'&&/^\/api\/v1\/gcp-sets\/[^/]+$/.test(url.pathname)){runtime.gcpFailMarkerReadOnce=false;response.writeHead(503,{'Content-Type':'application/json'});response.end(JSON.stringify({error:'synthetic_marker_read_failed'}));return;}
          trace?.('upstream-admitted');
          const upstream=await fetch(`${runtime.gcpBackend}${url.pathname}${url.search}`,{method:request.method,headers:{authorization:request.headers.authorization,'content-type':request.headers['content-type']||'application/json',...(request.headers['idempotency-key']?{'idempotency-key':request.headers['idempotency-key']}:{}),...(request.headers['x-viewer-gcp-frame']!==undefined?{'x-viewer-gcp-frame':request.headers['x-viewer-gcp-frame']}:{})},...(raw?{body:raw}:{})}).catch(()=>null);
          // Teardown can close the backend under a request still in flight; answer it instead of leaking an unhandled rejection.
          if(!upstream){runtime.gcpProxyErrors.push(url.pathname);if(!response.headersSent)response.writeHead(502);response.end();return;}
          const bytes=Buffer.from(await upstream.arrayBuffer());
          const captured={path:url.pathname,status:upstream.status,replayed:upstream.headers.get('Idempotency-Replayed'),body:bytes.toString()};
          runtime.gcpReplies.push(captured);
          trace?.('upstream-captured',captured);
          if(runtime.gcpCapturedSetGate?.path===url.pathname&&request.method==='GET'){
            const {promise}=runtime.gcpCapturedSetGate;runtime.gcpCapturedSetGate=null;trace?.('held-after-capture');await promise;
          }
          if(request.method==='PATCH'&&url.pathname.includes('/gcp-correspondences/')&&runtime.gcpMarkReplyGate){
            const gate=runtime.gcpMarkReplyGate;runtime.gcpMarkReplyGate=null;await gate;
          }
          // Chrome can transparently retry a socket closed before headers. Lose the
          // receipt body instead, so fetch sees an ambiguous acknowledgement and
          // only the user's explicit retry can replay the original request.
          if(runtime.gcpLoseReplyOnce&&url.pathname.endsWith('/import-source')){runtime.gcpLoseReplyOnce=false;response.writeHead(upstream.status,{'Content-Type':'application/json'});response.end('{"set":');return;}
          if(request.method==='PATCH'&&url.pathname.endsWith('/inclusion')){
            if(runtime.gcpIncludeReplyGate){const gate=runtime.gcpIncludeReplyGate;runtime.gcpIncludeReplyGate=null;trace?.('held-after-capture');await gate;}
            if(runtime.gcpLoseIncludeOnce){runtime.gcpLoseIncludeOnce=false;trace?.('reply-lost',{status:upstream.status,body:'{"point":'});response.writeHead(upstream.status,{'Content-Type':'application/json'});response.end('{"point":');return;}
          }
          trace?.('deliver',{status:upstream.status,body:captured.body});
          result={status:upstream.status,type:upstream.headers.get('content-type')||'application/json',body:bytes};
          if(runtime.gcpCandidateForPoint&&url.pathname.endsWith('/gcp-images'))result=json({images:[{id:runtime.gcpCandidateForPoint(url.searchParams.get('pointId')),relativePath:'Synthetic target image'}]});
        }else if(runtime.realGcpSession&&['/api/v1/admin-sessions/current','/api/v1/admin-sessions/redeem'].includes(url.pathname)){
          const upstream=await fetch(`${runtime.gcpBackend}${url.pathname}`,{method:request.method,headers:{authorization:request.headers.authorization,'content-type':'application/json'},...(raw?{body:raw}:{})});
          result={status:upstream.status,type:'application/json',body:Buffer.from(await upstream.arrayBuffer())};
        }else if(runtime.folderBackend&&(/^\/api\/v1\/projects\/[^/]+\/folders(?:\/[^/]+)?$/.test(url.pathname)||/^\/api\/v1\/tasks\/[^/]+\/(?:folder|project)$/.test(url.pathname))){
          if(runtime.taskMoveResponseGate&&/^\/api\/v1\/tasks\/[^/]+\/(?:folder|project)$/.test(url.pathname))await runtime.taskMoveResponseGate;
          const upstream=await fetch(`${runtime.folderBackend}${url.pathname}`,{method:request.method,headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':request.headers['idempotency-key']||'folder-browser-fixture-key'},...(raw?{body:raw}:{})});
          result={status:upstream.status,type:'application/json',body:Buffer.from(await upstream.arrayBuffer())};
        }else result = url.pathname === '/api/v1/processing/outputs/output-johnson/assets/ortho' && runtime.failOrthophotoResponse
          ? json({ error: 'synthetic_preview_unavailable' }, 503)
          : apiResponse(url, runtime, request.method, body);
      }
    } else {
      const relative = url.pathname === '/workspace' || url.pathname === '/' || (manualFixture && url.pathname === `/workspace/${manualFixtureGrant}`) ? 'workspace.html' : decodeURIComponent(url.pathname.slice(1));
      const absolute = path.resolve(builtRoot, relative);
      if (!absolute.startsWith(builtRoot + path.sep) || !existsSync(absolute)) result = json({ error: 'not_found' }, 404);
      else {
        const extension = path.extname(absolute);
        const type = extension === '.html' ? 'text/html; charset=utf-8'
          : extension === '.css' ? 'text/css; charset=utf-8'
            : ['.js', '.mjs'].includes(extension) ? 'text/javascript; charset=utf-8'
              : 'application/octet-stream';
        result = { status: 200, body: readFileSync(absolute), type };
      }
    }
    if(url.pathname==='/api/v1/tasks/task-johnson')runtime.taskDetailReplies=(runtime.taskDetailReplies||0)+1;
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d+)$/);
    if (result.status === 200 && range) {
      const start = Number(range[1]), end = Math.min(Number(range[2]), result.body.length - 1);
      if (start <= end) result = { ...result, status: 206, body: result.body.subarray(start, end + 1), headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${result.body.length}` } };
    }
    response.writeHead(result.status, { 'Content-Type': result.type, 'Cache-Control': 'no-store', ...(result.headers || {}) });
    response.end(result.body);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, runtime, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function createDevToolsTarget(devTools, label = 'create browser target') {
  const origin = new URL(devTools);
  assert.equal(origin.protocol, 'http:');
  assert.equal(origin.hostname, '127.0.0.1');
  const response = await fetch(new URL('/json/new?about:blank', origin), {
    method: 'PUT',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.ok, true, label);
  const target = await response.json();
  const socket = new URL(target.webSocketDebuggerUrl);
  assert.equal(socket.protocol, 'ws:');
  assert.equal(socket.host, origin.host);
  return target;
}

async function closeDevToolsTarget(client) {
  try {
    await client.command('Page.close').catch(() => {});
  } finally {
    client.close();
  }
}

async function waitFor(client, expression, message, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await client.evaluate(expression);
    if (last) return last;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const diagnostics = await client.evaluate(`({
    readyState: document.readyState,
    title: document.title,
    content: document.querySelector('#workspace-content')?.textContent?.trim().slice(0, 240),
    tokenPresent: Boolean(sessionStorage.getItem('ltds-viewer-admin-token')),
    viewerActions: window.__viewerActions?.slice(-12),
  })`).catch(error => ({ evaluationError: error.message }));
  const exceptions = client.events
    .filter(event => event.method === 'Runtime.exceptionThrown')
    .map(event => ({
      description: event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text,
      url: event.params?.exceptionDetails?.url,
      line: event.params?.exceptionDetails?.lineNumber,
      column: event.params?.exceptionDetails?.columnNumber,
    }))
    .slice(-3);
  throw new Error(`${message}; last result: ${JSON.stringify(last)}; diagnostics: ${JSON.stringify(diagnostics)}; exceptions: ${JSON.stringify(exceptions)}`);
}

async function waitForRequest(runtime, start, method, pathname, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (runtime.requests.slice(start).some(item => item.method === method && item.path === pathname)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`missing browser mutation ${method} ${pathname}`);
}

// Times a task-list change from the page's own records, not from polling (CI poll gaps reach
// 50-70 ms): Resource Timing's responseEnd for the move request to the MutationObserver record
// that removes (or adds) the row. Arm before the action whose response is measured.
function armRowChange(client, selector, present) {
  return client.evaluate(`(()=>{
    window.__rowObserver?.disconnect();performance.clearResourceTimings();window.__rowChange=null;
    const observer=new MutationObserver(()=>{if(window.__rowChange===null&&Boolean(document.querySelector(${JSON.stringify(selector)}))===${Boolean(present)}){window.__rowChange=performance.now();observer.disconnect();}});
    window.__rowObserver=observer;observer.observe(document.documentElement,{childList:true,subtree:true});
  })()`);
}
async function assertRowChangeWithin(client, pathname, message, bound = 300) {
  const timing = await client.evaluate(`(()=>{
    const entry=performance.getEntriesByType('resource').filter(item=>new URL(item.name).pathname===${JSON.stringify(pathname)}).at(-1);
    return {change:window.__rowChange,responseEnd:entry?entry.responseEnd:null};
  })()`);
  assert.notEqual(timing.change, null, `${message}: the task list never changed`);
  assert.notEqual(timing.responseEnd, null, `${message}: the move response was not recorded`);
  const elapsed = timing.change - timing.responseEnd;
  assert.ok(elapsed <= bound, `${message}: the task list changed ${Math.round(elapsed)} ms after the move response (bound ${bound} ms)`);
}

async function waitForDevTools(profile) {
  const port = await waitForDevToolsPort(path.join(profile, 'DevToolsActivePort'), {label:'Browser did not expose a DevTools endpoint'});
  return `http://127.0.0.1:${port}`;
}

// Drive the shipped in-app dialog in the isolated CI browser; never bypass its
// cancel/typed-identifier validation with native confirm/prompt replacements.
async function confirmAppAction(client, runtime, selector, { title, fields = {}, cancelFirst = false, invalidFields } = {}) {
  const mutations = () => runtime.requests.filter(item => item.method !== 'GET').length;
  const before = mutations();
  const open = async () => {
    await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await waitFor(client, 'Boolean(document.querySelector("dialog.workspace-decision[open]"))', `Confirmation did not open: ${selector}`);
    if (title) assert.equal(await client.evaluate('document.querySelector(".workspace-decision h2").textContent'), title);
    assert.equal(mutations(), before, 'Opening a confirmation must not mutate state');
  };
  const submit = async values => client.evaluate(`(() => {
    const form=document.querySelector('.workspace-decision[open] form');
    for(const [name,value] of Object.entries(${JSON.stringify(values)})) {
      form.elements.namedItem(name).value=value;
      form.elements.namedItem(name).dispatchEvent(new Event('input',{bubbles:true}));
    }
    form.querySelector('button[type="submit"]').click();
  })()`);
  await open();
  if (cancelFirst) {
    await client.evaluate(`document.querySelector('.workspace-decision [aria-label="Cancel and close dialog"]').click()`);
    await waitFor(client, '!document.querySelector(".workspace-decision")', 'Cancel did not close the confirmation');
    assert.equal(mutations(), before, 'Cancelling must not mutate state');
    await open();
  }
  if (invalidFields) {
    await submit(invalidFields);
    await waitFor(client, `Boolean(document.querySelector('.workspace-decision [aria-invalid="true"]'))`, 'Invalid identifier was not rejected');
    assert.equal(mutations(), before, 'Invalid confirmation must not issue a mutation');
  }
  await submit(fields);
  await waitFor(client, '!document.querySelector(".workspace-decision")', 'Confirmation did not close after valid submit');
}

// A project row can show 3-5 parts: name, summary, activity chips (only when
// something is happening), a status badge (only when not active) and the
// chevron. Rows are laid out by the project list's width: 720px or wider is one
// line; narrower (phones, or a small window with the sidebar open) stacks into
// name/summary on the left, status/chevron on the right and activity below.
// Either way no part may wrap out of place, spill, or squeeze the name away.
async function verifyProjectRowColumns(client, viewport) {
  const cases = [
    { name: 'inactive with activity', status: 'archived', activity: true },
    { name: 'inactive, no activity', status: 'archived', activity: false },
    { name: 'active with activity', status: null, activity: true },
  ];
  try {
    for (const width of viewport.mobile ? [viewport.width] : [721, 1000, 1101, 1280, 1440, 1600]) {
      await client.command('Emulation.setDeviceMetricsOverride', { width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile, screenWidth: width, screenHeight: viewport.height });
      const results = await client.evaluate(`(() => {
        const source = document.querySelector('.project-row');
        const listWidth = source.parentElement.getBoundingClientRect().width;
        const out = [];
        for (const item of ${JSON.stringify(cases)}) {
          const row = source.cloneNode(true);
          row.classList.remove('selected');
          row.querySelector('.project-detail')?.remove();
          const button = row.querySelector('.project-open');
          button.querySelector('.project-name strong').textContent = 'A long synthetic project name for the row layout check ' + item.name;
          button.querySelector('.project-open > .status')?.remove();
          button.querySelector('.project-activity').innerHTML = item.activity ? '<span class="activity-chip processing">2 processing</span><span class="activity-chip failed">1 needs attention</span>' : '';
          if (item.status) button.querySelector('.project-chevron').insertAdjacentHTML('beforebegin', '<span class="status ' + item.status + '">' + item.status + '</span>');
          source.parentElement.append(row);
          const box = button.getBoundingClientRect();
          const parts = Object.fromEntries([...button.children].filter(child => getComputedStyle(child).display !== 'none').map(child => [child.classList[0], child.getBoundingClientRect()]));
          const rects = Object.values(parts), name = parts['project-name'];
          out.push({ name: item.name, listWidth, count: rects.length, nameWidth: name.width,
            layout: Object.entries(parts).map(([cls, r]) => cls + '@' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)).join(' | '),
            oneLine: rects.every(r => r.top < name.bottom && r.bottom > name.top),
            chevronLast: rects.every(r => r === parts['project-chevron'] || r.right <= parts['project-chevron'].left + 0.5),
            stacked: parts['project-summary'].top >= name.bottom - 0.5 && Math.abs(parts['project-summary'].left - name.left) < 1
              && parts['project-chevron'].left >= name.right - 0.5 && (!parts.status || parts.status.left >= name.right - 0.5)
              && (!parts['project-activity'] || parts['project-activity'].top >= parts['project-summary'].bottom - 0.5),
            inside: rects.every(r => r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
            overflow: button.scrollWidth > button.clientWidth + 1 });
          row.remove();
        }
        return out;
      })()`);
      for (const result of results) {
        const label = `${viewport.name} at ${width}px (list ${Math.round(result.listWidth)}px), ${result.name}: ${result.layout}`;
        assert.equal(result.count, result.name === 'inactive with activity' ? 5 : 4, `${label}: unexpected visible part count`);
        if (result.listWidth >= 720) {
          assert.equal(result.oneLine, true, `${label}: project row parts wrapped onto a second line`);
          assert.equal(result.chevronLast, true, `${label}: chevron is not the right-most part`);
          assert.ok(result.nameWidth >= 180, `${label}: project name squeezed`);
        } else {
          assert.equal(result.stacked, true, `${label}: narrow project row is not stacked`);
          assert.ok(result.nameWidth >= 120, `${label}: project name squeezed`);
        }
        assert.equal(result.inside, true, `${label}: project row parts spill outside the row`);
        assert.equal(result.overflow, false, `${label}: project row overflows`);
      }
    }
  } finally {
    await client.command('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile, screenWidth: viewport.width, screenHeight: viewport.height });
  }
}

async function verifyViewport(devTools, origin, viewport, runtime) {
  runtime.archivedProjects.clear();
  runtime.archivedTasks.clear();
  runtime.failNextStorage = false;
  runtime.flakyDiagnosticRequests = 0;
  runtime.operations = structuredClone(fixtures.operations);
  runtime.derivatives = structuredClone(fixtures.derivatives);
  const requestStart = runtime.requests.length;
  const target = await createDevToolsTarget(devTools, `create browser target for ${viewport.name}`);
  const client = await CdpClient.connect(target.webSocketDebuggerUrl);
  try {
    await client.command('Page.enable');
    await client.command('Runtime.enable');
    await client.command('Log.enable');
    await client.command('Emulation.setDeviceMetricsOverride', {
      width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: viewport.mobile,
      screenWidth: viewport.width, screenHeight: viewport.height,
    });
    await client.command('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        sessionStorage.setItem('ltds-viewer-admin-token', ${JSON.stringify(token)});
        window.__viewerActions=[];
        window.__broadcastChannels=new Map();
        window.BroadcastChannel=class FakeBroadcastChannel{
          constructor(name){this.name=name;this.onmessage=null;this.closed=false;const channels=window.__broadcastChannels.get(name)||[];channels.push(this);window.__broadcastChannels.set(name,channels)}
          postMessage(message){window.__viewerActions.push({type:'post',name:this.name,message});for(const channel of window.__broadcastChannels.get(this.name)||[])if(channel!==this&&!channel.closed)queueMicrotask(()=>channel.onmessage?.({data:structuredClone(message)}))}
          close(){this.closed=true;const channels=window.__broadcastChannels.get(this.name)||[];window.__broadcastChannels.set(this.name,channels.filter(channel=>channel!==this))}
        };
        window.open=(url,name,features)=>{window.__viewerActions.push({type:'launcher',url,name,features});if(window.__blockNextLauncher){window.__blockNextLauncher=false;return null}const channelId=decodeURIComponent(new URL(url,location.origin).hash.slice(1).split('=')[1]),launcher=new BroadcastChannel('ltds-viewer-review:'+channelId);launcher.onmessage=event=>{if(event.data?.type==='ltds-viewer:navigate'){window.__viewerActions.push({type:'open',url:event.data.url});launcher.close()}};setTimeout(()=>launcher.postMessage({version:1,type:'ltds-viewer:launcher-ready',channelId}),25);return null};
        const originalAnchorClick=HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click=function(){window.__viewerActions.push({type:'download',name:this.download,url:this.href});};
      `,
    });
    await client.command('Page.navigate', { url: `${origin}/workspace` });
    await waitFor(client, "document.querySelectorAll('[data-project-name]').length === 2", `${viewport.name}: workspace did not load`);
    // Viewports share one browser profile; start each with every project closed in the tree.
    if (await client.evaluate(`Boolean(localStorage.getItem('ltds-viewer-tree:v1:ops:browser-audit'))`)) {
      await client.evaluate(`localStorage.removeItem('ltds-viewer-tree:v1:ops:browser-audit')`);
      await client.command('Page.reload');
      await waitFor(client, "document.querySelectorAll('[data-project-name]').length === 2 && !document.querySelector('.project-row.selected')", `${viewport.name}: workspace did not reload with closed projects`);
    }
    await verifyProjectRowColumns(client, viewport);

    await waitFor(client, "document.querySelector('#background-work-count')?.textContent === '4'", `${viewport.name}: background work count did not include active processing, imports, and derivatives`);
    await client.evaluate(`document.querySelector('[data-section="background"]').click()`);
    await waitFor(client, "document.querySelectorAll('#import-activity .operation-row').length === 3", `${viewport.name}: dedicated import and recovery activity did not load`);
    const activityText = await client.evaluate(`document.querySelector('#import-activity').textContent`);
    for (const expected of ['Import activity', '35%', 'Server ZIP', 'Phase: adopting', 'Worker heartbeat', 'The archive could not be imported.', 'Existing model', 'Retry recovery', 'existing model remains safe']) assert.ok(activityText.includes(expected), `${viewport.name}: missing operation detail ${expected}`);
    const derivativeText = await client.evaluate(`document.querySelector('#workspace-content').textContent`);
    for (const expected of ['Model derivatives', 'Validate imported 3D tiles', 'Generate streaming 3D tiles', 'Running', 'Queued', 'Tile conversion failed']) assert.ok(derivativeText.includes(expected), `${viewport.name}: missing derivative detail ${expected}`);
    assert.equal(await client.evaluate(`document.querySelector('[data-derivative-id="derivative-running"] progress')?.hasAttribute('value')`), false, `${viewport.name}: running derivative progress was not indeterminate`);
    assert.equal(activityText.includes('server import'), false, `${viewport.name}: internal operation subject leaked into the activity title`);
    await client.evaluate(`document.querySelector('[data-action="retry-operation"][data-id="operation-failed"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/operations/operation-failed/retry');
    await waitFor(client, "document.querySelector('[data-operation-id=\"operation-failed\"]')?.textContent.includes('queued')", `${viewport.name}: failed import retry did not return to queued`);
    await waitFor(client, "document.querySelector('[data-action=\"retry-derivative\"][data-id=\"derivative-failed\"]')", `${viewport.name}: failed optional derivative did not expose manual retry`);
    await client.evaluate(`document.querySelector('[data-action="retry-derivative"][data-id="derivative-failed"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/processing/derivatives/derivative-failed/retry');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: failed derivative retry did not settle`);
    await client.evaluate(`document.querySelector('[data-section="dashboard"]').click()`);

    const noOverflow = `Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= window.innerWidth`;
    assert.equal(await client.evaluate(noOverflow), true, `${viewport.name}: dashboard overflows horizontally`);

    await client.evaluate(`(() => { const input=document.querySelector('#project-filter'); input.value='Johnson'; input.dispatchEvent(new Event('input',{bubbles:true})); return true })()`);
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('[data-project-name]')].map(row=>({name:row.dataset.projectName,hidden:row.hidden}))`), [
      { name: 'johnson road survey', hidden: false },
      { name: 'alpha quarry', hidden: true },
    ], `${viewport.name}: project search result visibility`);

    await client.evaluate(`document.querySelector('[data-action="open-project"][data-id="project-johnson"]').click()`);
    await waitFor(client, "document.querySelector('.project-detail')?.getAttribute('aria-label') === 'Johnson Road Survey tasks and actions'", `${viewport.name}: project selection failed`);
    assert.equal(await client.evaluate(`(() => { const card=document.querySelector('.project-row.selected'),toggle=card?.querySelector('[data-action="open-project"]'),detail=card?.querySelector(':scope > .project-detail'); return Boolean(detail && toggle?.getAttribute('aria-expanded')==='true' && toggle.getAttribute('aria-controls')===detail.id && !detail.querySelector('.project-title')); })()`), true, `${viewport.name}: selected project tasks must expand inside their own card`);
    assert.equal(await client.evaluate(`new URL(location.href).searchParams.get('project')`), 'project-johnson', `${viewport.name}: selected project was not encoded in the URL`);
    assert.equal(await client.evaluate(`document.body.textContent.includes('Project datasets')`), false, `${viewport.name}: redundant project datasets card remained visible`);
    assert.equal(await client.evaluate(noOverflow), true, `${viewport.name}: selected project overflows horizontally`);

    if (!viewport.mobile) {
      // The sidebar changes the list width independently of the window width.
      // Exercise the previously uncovered range on both sidebar settings.
      for (const width of [721, 800, 950]) {
        await client.command('Emulation.setDeviceMetricsOverride', { width, height: viewport.height, deviceScaleFactor: 1, mobile: false, screenWidth: width, screenHeight: viewport.height });
        for (const collapsed of [false, true]) {
          await client.evaluate(`(() => { const shell=document.querySelector('#workspace'); if (shell.classList.contains('nav-collapsed') !== ${collapsed}) document.querySelector('#nav-collapse').click(); })()`);
          await new Promise(resolve => setTimeout(resolve, 400)); // sidebar width transition
          const layout = await client.evaluate(`(() => {
            const list=document.querySelector('.tree-body'), panel=list.querySelector('.task-panel'), toggle=panel.querySelector('.task-summary-toggle'), status=toggle.querySelector('.status'), actions=panel.querySelector('.task-quick-actions');
            const bounds=panel.getBoundingClientRect(), fits=el=>{const r=el.getBoundingClientRect();return r.width>0 && r.left>=bounds.left-1 && r.right<=bounds.right+1};
            const controls=actions ? [...actions.querySelectorAll(':scope > button, :scope > details > summary')] : [];
            return { listWidth:list.getBoundingClientRect().width, overflow:panel.scrollWidth>panel.clientWidth+1, status:!!status && fits(status), labels:controls.map(el=>el.getAttribute('aria-label') || el.textContent.trim()), actions:controls.length===4 && controls.every(fits) };
          })()`);
          assert.equal(layout.overflow, false, `${width}px sidebar collapsed=${collapsed}: task row overflows`);
          assert.equal(layout.status, true, `${width}px sidebar collapsed=${collapsed}: status is clipped or missing`);
          assert.deepEqual(layout.labels, ['View', 'Model report', 'Share', 'More task actions'], `${width}px sidebar collapsed=${collapsed}: expected visible task shortcuts`);
          assert.equal(layout.actions, true, `${width}px sidebar collapsed=${collapsed}: task actions are clipped or missing`);
        }
      }
      await client.evaluate(`(() => { if (document.querySelector('#workspace').classList.contains('nav-collapsed')) document.querySelector('#nav-collapse').click(); })()`);
      await client.command('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: false, screenWidth: viewport.width, screenHeight: viewport.height });
    }

    await client.evaluate(`document.querySelector('[data-action="project-import"][data-id="project-johnson"]').click()`);
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === true", `${viewport.name}: import dialog did not open`);
    await client.evaluate(`document.querySelector('[data-import-tab="server"]').click()`);
    await waitFor(client, "document.querySelector('[data-select-path=\"church-backup.zip\"]') !== null", `${viewport.name}: server import browser did not load`);
    await client.evaluate(`document.querySelector('[data-select-path="church-backup.zip"]').click()`);
    await client.evaluate(`document.querySelector('#server-import-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/processing/webodm-task-imports');
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === false && Number(document.querySelector('#background-work-count')?.textContent) >= 1", `${viewport.name}: modal import did not update the background work count`);

    await client.evaluate(`document.querySelector('[data-action="toggle-task"][data-id="task-johnson"]').click()`);
    await waitFor(client, "document.querySelector('.compact-task-detail .task-facts') !== null", `${viewport.name}: task details did not expand`);
    assert.match(await client.evaluate(`document.querySelector('.task-authority-note').textContent`), /separate from node connection health/, `${viewport.name}: missing survey statistics must not be presented as a node connection failure`);
    assert.deepEqual(await client.evaluate(`({section:new URL(location.href).searchParams.get('section'),project:new URL(location.href).searchParams.get('project'),task:new URL(location.href).searchParams.get('task')})`),
      { section: 'dashboard', project: 'project-johnson', task: 'task-johnson' }, `${viewport.name}: expanded task route state`);
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.task-quick-actions > button')].map(button=>button.textContent)`),
      ['View', 'Model report', 'Share'], `${viewport.name}: published task shortcuts must remain focused on viewing and sharing`);
    await client.evaluate(`document.querySelector('.task-more-actions > summary').click()`);
    assert.equal(await client.evaluate(`(() => { const menu=document.querySelector('.task-more-actions[open] .project-more-menu'),r=menu.getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth&&getComputedStyle(menu.closest('.task-panel')).overflow==='visible' })()`),true,`${viewport.name}: task menu must open without horizontal clipping`);
    // "⋯" holds the rest: Rename (F2), Move to…, Duplicate, the task pages, then Delete.
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.task-more-actions[open] button')].map(button=>[button.firstChild.textContent,button.getAttribute('aria-disabled')==='true'])`),[['Rename',false],['Move to…',false],['Duplicate',false],['Reprocess',true],['Download model files',false],['Details & processing',false],['Files & versions',false],['Processing history',false],['Ground control points',false],['Delete',true]]);
    await client.evaluate(`document.querySelector('[data-action="task-history"]').click()`);
    await waitFor(client, "new URL(location.href).searchParams.get('section')==='diagnostics' && document.querySelector('[data-action=\"load-more-diagnostic-runs\"]') !== null", `${viewport.name}: task history did not route to paginated Diagnostics`);
    assert.equal(await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-johnson"]')?.textContent.includes('Run #2')`), true, `${viewport.name}: current run number was not rendered`);
    await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-johnson-old"] [data-action="open-global-attempt-diagnostics"]').click()`);
    await waitFor(client, "document.querySelector('#global-attempt-diagnostic-attempt-johnson-old')?.textContent.includes('Obj2Tiles exited with code 1')", `${viewport.name}: historical run diagnostics did not load`);
    const runDiagnosticText = await client.evaluate(`document.querySelector('#global-attempt-diagnostic-attempt-johnson-old').textContent`);
    for (const expected of ['obj2tiles_exit_nonzero', 'obj2tiles generate', 'diag-browser-41', '[REDACTED PATH]']) assert.equal(runDiagnosticText.toLowerCase().includes(expected.toLowerCase()), true, `${viewport.name}: missing run diagnostic ${expected}`);
    await waitForRequest(runtime, requestStart, 'GET', '/api/v1/attempts/attempt-johnson-old/diagnostics');
    await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-johnson-old"] [data-action="open-global-attempt-diagnostics"]').click(); history.back()`);
    await waitFor(client, "document.querySelector('[data-action=\"task-settings\"]') !== null", `${viewport.name}: returning from Diagnostics did not restore task tools`);
    await client.evaluate(`document.querySelector('[data-action="task-settings"]').click()`);
    await waitFor(client, "new URL(location.href).searchParams.get('panel')==='settings' && document.querySelector('[data-action=\"retry-operation\"][data-id=\"operation-recovery-failed\"]') !== null", `${viewport.name}: Settings did not expose retry of the existing recovery`);
    await client.evaluate(`document.querySelector('[data-action="retry-operation"][data-id="operation-recovery-failed"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/operations/operation-recovery-failed/retry');
    assert.equal(runtime.requests.some(item => item.method === 'POST' && item.path === '/api/v1/processing/outputs/output-johnson/lod-recovery-attempts'), false,
      `${viewport.name}: failed recovery quick action created a second immutable version instead of retrying in place`);
    await waitFor(client, "document.querySelector('#workspace-toast')?.textContent.includes('existing model remains safe')", `${viewport.name}: recovery retry confirmation did not preserve the old-version safety message`);
    await client.evaluate(`history.back()`);
    await waitFor(client, "document.querySelector('.compact-task-detail') !== null", `${viewport.name}: Settings back did not restore the compact task`);
    await client.evaluate(`document.querySelector('[data-section="background"]').click()`);
    await waitFor(client, "document.querySelector('[data-operation-id=\"operation-recovery-failed\"]')?.textContent.includes('queued')", `${viewport.name}: failed recovery retry did not return to queued`);
    const recoveryActivity = await client.evaluate(`document.querySelector('[data-operation-id="operation-recovery-failed"]').textContent`);
    for (const expected of ['3D tile recovery version', 'Existing model', 'queued']) assert.ok(recoveryActivity.includes(expected), `${viewport.name}: missing recovery activity ${expected}`);
    await client.evaluate(`history.back()`);
    await waitFor(client, "new URL(location.href).searchParams.get('task')==='task-johnson' && document.querySelector('.task-lod-notice')?.textContent.includes('Preparing streaming tiles')", `${viewport.name}: returning from recovery activity did not restore the unobtrusive streaming status`);
    assert.equal(await client.evaluate(`document.querySelectorAll('button button').length`), 0, `${viewport.name}: task shortcuts were nested inside a button`);
    // Compact density: 32px shortcuts on a desktop pointer, 44px at phone widths.
    const minimumTarget = viewport.mobile ? 44 : 32;
    assert.equal(await client.evaluate(`[...document.querySelectorAll('.task-quick-actions > button,.task-more-actions > summary')].every(button=>button.getBoundingClientRect().height>=${minimumTarget})`), true, `${viewport.name}: task shortcuts have sub-${minimumTarget}px targets`);
    await client.evaluate(`history.back()`);
    await waitFor(client, "new URL(location.href).searchParams.get('project')==='project-johnson' && !new URL(location.href).searchParams.has('task') && document.querySelector('[data-action=\"toggle-task\"][data-id=\"task-johnson\"]')?.getAttribute('aria-expanded')==='false'", `${viewport.name}: browser Back did not collapse the task in place`);
    await client.evaluate(`history.forward()`);
    await waitFor(client, "new URL(location.href).searchParams.get('task')==='task-johnson' && document.querySelector('[data-action=\"toggle-task\"][data-id=\"task-johnson\"]')?.getAttribute('aria-expanded')==='true'", `${viewport.name}: browser Forward did not restore the task`);
    await client.command('Page.reload');
    await waitFor(client, "new URL(location.href).searchParams.get('task')==='task-johnson' && document.querySelector('.compact-task-detail .task-facts') !== null", `${viewport.name}: refresh did not restore the selected project and expanded task`);
    await waitFor(client, "document.querySelector('.task-detail .task-live-output .log-tail')?.textContent.includes('browser refresh')", `${viewport.name}: expanded task must show current task output`);
    assert.equal(await client.evaluate(`document.querySelector('.task-live-output .task-output-status strong')?.textContent`), 'Elevation models', `${viewport.name}: reported processing stage must be human-readable`);
    assert.equal(await client.evaluate(`document.querySelector('.task-live-output progress') === null`), true, `${viewport.name}: absent node progress must not be fabricated`);
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.task-live-output .row-actions button')].map(button=>button.textContent)`), ['Download tail', 'Fullscreen'], `${viewport.name}: task output must expose its own viewing/export controls`);
    assert.equal(await client.evaluate(`document.querySelector('.task-live-output .log-tail')?.getAttribute('tabindex')`), '0', `${viewport.name}: task output must be keyboard-scrollable`);
    await client.evaluate(`document.querySelector('.task-live-output [data-action="fullscreen-logs"]').click()`);
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === true && document.querySelector('.fullscreen-log')?.textContent.includes('Running stage odm_dem')", `${viewport.name}: task output fullscreen did not preserve recorded lines`);
    await client.evaluate(`document.querySelector('.modal-close').click()`);
    // Expanded task output refreshes in place; full historical diagnostics
    // remain available through the separately exercised Diagnostics route.
    const fullscreen = '.task-live-output [data-action="fullscreen-logs"]';
    const tailSelector = '.task-live-output .log-tail';
    const focusTargets = viewport.mobile ? [fullscreen] : [
      fullscreen, '.task-live-output [data-action="download-logs"]', tailSelector, '#project-filter',
    ];
    runtime.longTaskOutput = true;
    try {
      for (const selector of focusTargets) {
        if (selector === tailSelector) {
          await waitFor(client, `document.querySelector(${JSON.stringify(tailSelector)})?.textContent.includes('Fixture output line 49')`, 'Long task output did not render');
        }
        assert.equal(await client.evaluate(`(() => {
          const target = document.querySelector(${JSON.stringify(selector)});
          window.__taskOutputFocus = target;
          target.focus({preventScroll:true});
          if (target.matches('.log-tail')) target.scrollTop = 24;
          return document.activeElement === target && (!target.matches('.log-tail') || target.scrollTop === 24);
        })()`), true, `${viewport.name}: fixture could not focus ${selector}`);
        const firstLog = runtime.logSequence;
        const refreshStart = runtime.requests.length;
        await waitForRequest(runtime, refreshStart, 'GET', '/api/v1/attempts/attempt-johnson');
        assert.ok(runtime.logSequence > firstLog, `${viewport.name}: running-task log data did not refresh`);
        await waitFor(client, `document.querySelector('.task-live-output .log-tail')?.textContent.endsWith('browser refresh ${runtime.logSequence}')`, `${viewport.name}: refreshed task output did not reach the visible panel (${selector})`);
        assert.equal(await client.evaluate(`document.activeElement === window.__taskOutputFocus && document.querySelector(${JSON.stringify(selector)}) === window.__taskOutputFocus`), true, `${viewport.name}: task output refresh replaced or blurred ${selector}`);
        if (selector === tailSelector) assert.equal(await client.evaluate('window.__taskOutputFocus.scrollTop'), 24, 'Refresh moved the scrolled log tail');
      }
    } finally {
      runtime.longTaskOutput = false;
    }
    assert.equal(await client.evaluate(noOverflow), true, `${viewport.name}: expanded task overflows horizontally`);
    await waitFor(client, "document.querySelector('.task-ortho-preview canvas')?.getAttribute('aria-label') === 'Published orthophoto preview' || document.querySelector('.task-ortho-preview img') !== null", `${viewport.name}: real orthophoto preview did not render`);
    assert.equal(await client.evaluate(`(() => { const canvas=document.querySelector('.task-ortho-preview canvas'); if(!canvas)return true; return [...canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data].some(value=>value>0) })()`), true, `${viewport.name}: orthophoto preview canvas is empty`);

    await client.evaluate(`document.querySelector('[data-action="task-gcp"]').click()`);
    await waitFor(client, "new URL(location.href).searchParams.get('panel')==='gcp' && document.querySelector('.task-workspace-page') !== null", `${viewport.name}: dedicated GCP page did not open`);
    await waitFor(client, "document.querySelector('[data-action=\"gcp-open-image\"][data-id=\"image-1\"]') !== null", `${viewport.name}: GCP image candidates did not load`);
    await client.evaluate(`document.querySelector('[data-action="gcp-open-image"][data-id="image-1"]').click()`);
    await waitFor(client, "document.querySelector('.gcp-mark-form') !== null", `${viewport.name}: private GCP image did not open`);
    await client.evaluate(`(() => { const form=document.querySelector('.gcp-mark-form'); form.elements.pixelX.value='12'; form.elements.pixelY.value='14'; form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); return true })()`);
    await waitFor(client, "document.querySelector('.gcp-mark-row')?.textContent.includes('x 12, y 14')", `${viewport.name}: GCP correspondence was not created`);
    await client.evaluate(`(() => { const form=document.querySelector('.gcp-mark-form'); form.elements.pixelX.value='13'; form.elements.pixelY.value='15'; form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); return true })()`);
    await waitFor(client, "document.querySelector('.gcp-mark-row')?.textContent.includes('x 13, y 15')", `${viewport.name}: GCP correspondence was not updated`);
    await confirmAppAction(client, runtime, '[data-action="gcp-delete-mark"]', { title: 'Delete image mark', cancelFirst: true });
    await waitFor(client, "document.querySelector('.gcp-mark-row') === null", `${viewport.name}: GCP correspondence was not deleted`);

    await client.evaluate(`document.querySelector('[data-action="task-return"]').click()`);
    await waitFor(client, "!new URL(location.href).searchParams.has('panel') && document.querySelector('.task-quick-actions') !== null", `${viewport.name}: GCP Back to task did not restore shortcuts`);
    await client.evaluate(`document.querySelector('.task-quick-actions [data-action="download-output"]').click()`);
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === true && document.querySelectorAll('.product-download-item').length === 3", `${viewport.name}: registered product chooser did not open`);
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.product-download-item strong')].map(item=>item.textContent)`), ['Textured model (glTF)', 'Orthophoto', 'Quality report']);
    await client.evaluate(`document.querySelector('[data-product-index="1"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/processing/outputs/output-johnson/products/ortho/download-grants');
    await waitFor(client, "window.__viewerActions.some(item=>item.type==='download'&&item.name==='johnson-orthophoto.tif'&&new URL(item.url).pathname==='/api/v1/processing/product-downloads/synthetic-ortho')", `${viewport.name}: selected orthophoto did not use its secure download ticket`);
    await client.evaluate(`document.querySelector('.modal-close').click()`);
    await client.evaluate(`document.querySelector('.task-quick-actions [data-action="download-report"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/processing/outputs/output-johnson/products/report/download-grants');
    await waitFor(client, "window.__viewerActions.some(item=>item.type==='download'&&item.name.includes('report.pdf'))", `${viewport.name}: authenticated report download did not complete`);
    await client.evaluate(`document.querySelector('.task-quick-actions [data-action="view-output"]').click()`);
    await waitFor(client, "window.__viewerActions.some(item=>item.type==='open'&&item.url.includes('/session/99999999-8888-4777-8666-555555555555#reviewController='))", `${viewport.name}: renewable published output session did not open`);
    await client.evaluate(`document.querySelector('.task-quick-actions [data-action="share-output"]').click()`);
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === true && document.querySelector('.share-form')?.dataset.outputId === 'output-johnson'", `${viewport.name}: task Share shortcut did not target the published output`);
    await client.evaluate(`document.querySelector('[data-share-mode="internal"]').focus()`);
    await client.command('Input.dispatchKeyEvent',{type:'keyDown',key:'End',code:'End',windowsVirtualKeyCode:35});
    await client.command('Input.dispatchKeyEvent',{type:'keyUp',key:'End',code:'End',windowsVirtualKeyCode:35});
    assert.deepEqual(await client.evaluate(`({focused:document.activeElement?.id,selected:document.querySelector('#share-tab-public')?.getAttribute('aria-selected'),publicVisible:!document.querySelector('#share-panel-public')?.hidden,internalHidden:document.querySelector('#share-panel-internal')?.hidden})`),{focused:'share-tab-public',selected:'true',publicVisible:true,internalHidden:true},`${viewport.name}: Public link tab must activate and receive keyboard focus`);
    await client.command('Input.dispatchKeyEvent',{type:'keyDown',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
    await client.command('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowRight',code:'ArrowRight',windowsVirtualKeyCode:39});
    assert.deepEqual(await client.evaluate(`({focused:document.activeElement?.id,selected:document.querySelector('#share-tab-internal')?.getAttribute('aria-selected'),internalVisible:!document.querySelector('#share-panel-internal')?.hidden,publicHidden:document.querySelector('#share-panel-public')?.hidden})`),{focused:'share-tab-internal',selected:'true',internalVisible:true,publicHidden:true},`${viewport.name}: Client Workspace tab must activate and receive keyboard focus`);
    await client.evaluate(`document.querySelector('.modal-close').click()`);

    await client.evaluate(`document.querySelector('[data-action="task-files"]').click()`);
    await waitFor(client, "new URL(location.href).searchParams.get('panel')==='files' && document.querySelector('.task-workspace-page')?.textContent.includes('Model files')", `${viewport.name}: dedicated Files page did not open`);

    await confirmAppAction(client, runtime, '[data-action="trash-output"][data-id="output-johnson"]', { title: 'Move to Recycle Bin', cancelFirst: true });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/processing/outputs/output-johnson');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: output delete did not settle`);
    await confirmAppAction(client, runtime, '[data-action="trash-output"][data-id="output-johnson-archived"]', { title: 'Move to Recycle Bin' });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/processing/outputs/output-johnson-archived');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: output trash did not settle`);
    await client.evaluate(`document.querySelector('[data-action="task-return"]').click(); document.querySelector('[data-action="task-settings"]').click()`);
    await waitFor(client, "new URL(location.href).searchParams.get('panel')==='settings' && document.querySelector('[data-action=\"trash-dataset\"]') !== null", `${viewport.name}: dedicated Task settings did not open`);
    await confirmAppAction(client, runtime, '[data-action="trash-dataset"][data-id="dataset-johnson"]', { title: 'Move to Recycle Bin' });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/datasets/dataset-johnson');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: dataset trash did not settle`);

    await client.evaluate(`document.querySelector('[data-action="task-return"]').click()`);
    await client.evaluate(`(() => { const input=document.querySelector('#project-filter'); input.value=''; input.dispatchEvent(new Event('input',{bubbles:true})); return true })()`);
    await waitFor(client, "document.querySelector('[data-action=\"open-project\"][data-id=\"project-quarry\"]') !== null", `${viewport.name}: project filter did not clear`);
    await client.evaluate(`document.querySelector('[data-action="open-project"][data-id="project-quarry"]').click()`);
    // Johnson stays open too: several projects can be open at once.
    await waitFor(client, "document.querySelector('#project-detail-project-quarry')?.getAttribute('aria-label') === 'Alpha Quarry tasks and actions' && document.querySelectorAll('.project-row.selected').length === 2", `${viewport.name}: terminal project selection failed`);
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('#project-detail-project-quarry .task-quick-actions > button')].map(button=>button.textContent)`),
      ['View', 'Model report', 'Share'], `${viewport.name}: ready output did not expose focused View, report, and Share shortcuts`);
    await client.evaluate(`document.querySelector('[data-action="toggle-task"][data-id="task-quarry"]').click()`);
    await waitFor(client, "document.querySelector('[data-action=\"task-settings\"][data-id=\"task-quarry\"]') !== null", `${viewport.name}: ready task tools did not load`);
    await client.evaluate(`document.querySelector('[data-action="task-settings"][data-id="task-quarry"]').click()`);
    await waitFor(client, "document.querySelector('[data-action=\"generate-tiles\"]') !== null", `${viewport.name}: Task settings did not expose tile generation`);
    await client.evaluate(`document.querySelector('[data-action="generate-tiles"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/processing/outputs/output-quarry-ready/derivatives/tiles');
    await waitFor(client, "document.querySelector('.task-workspace-page')?.textContent.includes('3D tiles queued')", `${viewport.name}: queued tile derivative did not replace the generate action`);
    await client.evaluate(`document.querySelector('[data-action="task-return"]').click()`);
    await client.evaluate(`document.querySelector('.task-quick-actions [data-action="open-review"]').click()`);
    await waitFor(client, "window.__viewerActions.some(item=>item.type==='open'&&item.url.includes('/session/11111111-2222-4333-8444-555555555555#reviewController='))", `${viewport.name}: ready output View did not open its isolated review session`);
    await client.evaluate(`(() => {
      const launch=window.__viewerActions.filter(item=>item.type==='launcher').at(-1),channelId=new URL(launch.url,location.origin).hash.slice(1).split('=')[1],channel=new BroadcastChannel('ltds-viewer-review:'+decodeURIComponent(channelId)),expiresAt=new Date(Date.now()+4*60*1000).toISOString();
      window.__reviewViewerChannel=channel;
      channel.postMessage({version:1,type:'ltds-viewer:ready',modelId:'model-quarry',expiresAt});
      channel.postMessage({version:1,type:'ltds-viewer:session-expiring',requestId:'22222222-3333-4444-8555-666666666666',modelId:'model-quarry',expiresAt});
      return true;
    })()`);
    await waitFor(client, "window.__viewerActions.some(item=>item.type==='post'&&item.message?.type==='ltds-viewer:renew-session'&&item.message?.requestId==='22222222-3333-4444-8555-666666666666'&&item.message?.grant==='11111111-2222-4333-8444-555555555555')", `${viewport.name}: review child did not receive its exact scoped renewal grant`);
    if (viewport.name === 'desktop') {
      const grantsBeforeBlockedPopup = runtime.requests.filter(item => item.method === 'POST' && item.path === '/api/v1/attempts/attempt-quarry/review-sessions').length;
      await client.evaluate(`(() => { window.__blockNextLauncher=true; document.querySelector('.task-quick-actions [data-action="open-review"]').click(); return true; })()`);
      await waitFor(client, "document.querySelector('#workspace-toast')?.textContent.includes('Viewer popup was blocked or failed to initialize')", `${viewport.name}: blocked popup did not fail through the bounded launcher timeout`, 10_000);
      const grantsAfterBlockedPopup = runtime.requests.filter(item => item.method === 'POST' && item.path === '/api/v1/attempts/attempt-quarry/review-sessions').length;
      assert.equal(grantsAfterBlockedPopup, grantsBeforeBlockedPopup, `${viewport.name}: blocked popup minted a review grant before readiness`);
    }
    await client.evaluate(`document.querySelector('[data-action="task-settings"][data-id="task-quarry"]').click()`);
    await waitFor(client, "document.querySelector('[data-action=\"trash-task\"][data-id=\"task-quarry\"]') !== null", `${viewport.name}: terminal task Delete was not reachable`);
    // An unpublished task goes to the Recycle Bin at once, with Undo instead of a confirmation.
    await client.evaluate(`document.querySelector('[data-action="trash-task"][data-id="task-quarry"]').click()`);
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/tasks/task-quarry');
    assert.equal(await client.evaluate(`Boolean(document.querySelector('.workspace-decision'))`), false, `${viewport.name}: task Delete asked for a confirmation`);
    await waitFor(client, "document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Recycle Bin')", `${viewport.name}: task Delete did not offer Undo`);
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: task Delete did not settle`);
    assert.equal(runtime.archivedTasks.has('task-quarry'), true, `${viewport.name}: fixture did not archive the deleted task`);
    const remainingTasks = JSON.parse(apiResponse(new URL('/api/v1/tasks', origin), runtime).body).tasks;
    assert.equal(remainingTasks.some(task => task.id === 'task-quarry'), false, `${viewport.name}: deleted task remained in the active task list`);
    await waitFor(client, "new URL(location.href).searchParams.get('project')==='project-quarry' && !new URL(location.href).searchParams.has('task') && !new URL(location.href).searchParams.has('panel') && document.querySelector('.task-workspace-page') === null", `${viewport.name}: deleting the selected task did not leave Settings and restore its project`);
    await waitFor(client, "document.querySelector('[data-action=\"trash-project\"][data-id=\"project-quarry\"]') !== null", `${viewport.name}: project Delete was not reachable`);
    await confirmAppAction(client, runtime, '[data-action="trash-project"][data-id="project-quarry"]', { title: 'Move to Recycle Bin' });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/projects/project-quarry');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: project Delete did not settle`);
    await waitFor(client, "document.querySelector('#workspace-toast .toast-action')?.textContent === 'View Recycle Bin'", `${viewport.name}: Delete did not expose a direct Recycle Bin action`);
    await client.evaluate(`document.querySelector('#workspace-toast .toast-action').click()`);
    await waitFor(client, "new URL(location.href).searchParams.get('section')==='trash' && document.querySelector('[data-action=\"retry-trash-load\"]') !== null", `${viewport.name}: Recycle Bin did not distinguish a storage load failure from an empty bin`);
    assert.equal(await client.evaluate(`document.querySelector('[role="alert"]')?.textContent.includes('Storage inventory is temporarily unavailable.')`), true, `${viewport.name}: Recycle Bin omitted the storage load error`);
    await client.evaluate(`document.querySelector('[data-action="retry-trash-load"]').click()`);
    await waitFor(client, "document.querySelectorAll('.trash-group').length === 2 && document.querySelectorAll('[data-action=\"restore-trash\"]').length === 2", `${viewport.name}: Recycle Bin retry did not render grouped recoverable items`);

    await client.evaluate(`document.querySelector('[data-section="providers"]').click()`);
    await waitFor(client, "document.querySelector('.provider-workspace [data-action=\"select-provider\"][data-id=\"provider-nodeodm\"]') !== null", `${viewport.name}: provider section did not render`);
    assert.equal(await client.evaluate(`Number(document.querySelector('#background-work-count')?.textContent) >= 1`), true, `${viewport.name}: background count did not persist across navigation`);
    await client.evaluate(`document.querySelector('[data-action="select-provider"][data-id="provider-nodeodm"]').click()`);
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === false && document.querySelector('#provider-inline-detail .provider-detail') !== null", `${viewport.name}: provider selection must show inline, not in a modal`);
    assert.equal(await client.evaluate(`document.querySelector('.provider-detail h3')?.textContent`), 'TrueNAS NodeODM', `${viewport.name}: provider inline selection`);
    assert.match(await client.evaluate(`document.querySelector('.provider-detail').textContent`), /Cluster-managed capacity/);
    assert.equal(await client.evaluate(`document.querySelector('.provider-detail').textContent.includes('99999999999')`), false, `${viewport.name}: cluster sentinel must not imply real upstream slots`);
    assert.match(await client.evaluate(`document.querySelector('.provider-detail').textContent`), /Viewer upload admission2 concurrent task uploads/, `${viewport.name}: Viewer upload limit stays separate from cluster-managed capacity`);
    assert.match(await client.evaluate(`document.querySelector('.provider-detail').textContent`), /coordinator owns its queued and running work/, `${viewport.name}: coordinator queue ownership is explicit`);
    assert.equal(await client.evaluate(`document.querySelector('[data-action="select-provider"][data-id="provider-nodeodm"]').getAttribute('aria-pressed')`), 'true');
    assert.equal(await client.evaluate(`getComputedStyle(document.querySelector('.provider-workspace .provider-list')).overflowY`), 'auto', `${viewport.name}: node list must scroll independently`);
    assert.equal(await client.evaluate(`(()=>{const left=document.querySelector('.provider-workspace>aside').getBoundingClientRect(),right=document.querySelector('#provider-inline-detail').getBoundingClientRect();return innerWidth>720?left.right<right.left:right.top>=left.bottom;})()`),true,`${viewport.name}: node list/detail must be side-by-side on desktop and stacked on mobile`);
    if(process.env.LTDS_PROVIDER_SCREENSHOTS==='1'){
      await client.evaluate(`document.querySelector('.provider-workspace').scrollIntoView({block:'start'})`);
      const shot=await client.command('Page.captureScreenshot',{format:'png'}),directory=path.join(root,'tmp','provider-browser-qa');
      mkdirSync(directory,{recursive:true});writeFileSync(path.join(directory,`${viewport.name.replace(/[^a-z0-9]+/gi,'-')}.png`),Buffer.from(shot.data,'base64'));
    }
    await client.evaluate(`document.querySelector('[data-action="edit-provider"]').click()`);
    await waitFor(client, "document.querySelector('#provider-edit-form') !== null", `${viewport.name}: provider edit form did not open`);
    await client.evaluate(`window.__providerBeforeChange=document.querySelector('#provider-inline-detail')`);
    await client.evaluate(`(() => { const form=document.querySelector('#provider-edit-form'); form.elements.admissionLimit.value='3'; form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); return true })()`);
    await waitFor(client, "!window.__providerBeforeChange.isConnected && document.querySelector('#workspace-modal')?.open === false && document.querySelector('[data-action=\"replace-provider-token\"]') !== null", `${viewport.name}: provider edit did not return to refreshed node detail`);
    await client.evaluate(`document.querySelector('[data-action="replace-provider-token"]').click()`);
    await waitFor(client, "document.querySelector('#provider-token-form') !== null", `${viewport.name}: provider token form did not open`);
    await client.evaluate(`window.__providerBeforeChange=document.querySelector('#provider-inline-detail')`);
    await client.evaluate(`(() => { const form=document.querySelector('#provider-token-form'); form.elements.token.value='browser-secret-token'; form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); return true })()`);
    await waitFor(client, "!window.__providerBeforeChange.isConnected && document.querySelector('#workspace-modal')?.open === false && document.querySelector('[data-action=\"new-preset\"]') !== null", `${viewport.name}: provider token update did not return to refreshed node detail`);
    await client.evaluate(`document.querySelector('[data-action="new-preset"]').click()`);
    await waitFor(client, "document.querySelector('#preset-form') !== null", `${viewport.name}: preset form did not open`);
    await client.evaluate(`window.__providerBeforeChange=document.querySelector('#provider-inline-detail')`);
    await client.evaluate(`(() => { const form=document.querySelector('#preset-form'); form.elements.displayName.value='Browser preset'; form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})); return true })()`);
    await waitFor(client, "!window.__providerBeforeChange.isConnected && document.querySelector('#workspace-modal')?.open === false && document.querySelector('[data-action=\"delete-preset\"]') !== null", `${viewport.name}: preset creation did not return to refreshed node detail`);
    await confirmAppAction(client, runtime, '[data-action="delete-preset"]', { title: 'Delete preset', cancelFirst: true });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/processing/presets/preset-fast');
    await waitFor(client, "document.querySelector('#workspace-modal')?.open === false && document.querySelector('#provider-inline-detail') !== null", `${viewport.name}: preset deletion did not return to inline node detail`);
    // Returning to the node starts a capability refresh; let it settle so the
    // removal confirmation is the only mutation under test.
    const presetDeleted = runtime.requests.findLastIndex(item => item.method === 'DELETE' && item.path === '/api/v1/processing/presets/preset-fast');
    await waitForRequest(runtime, presetDeleted + 1, 'POST', '/api/v1/processing/providers/provider-nodeodm/capabilities/refresh');
    await waitFor(client, "document.querySelector('.provider-detail [role=\"status\"]')?.textContent.startsWith('Capabilities refreshed')", `${viewport.name}: node capability refresh did not settle`);
    await confirmAppAction(client, runtime, '[data-action="remove-provider"][data-id="provider-nodeodm"]', { title: 'Remove node', cancelFirst: true });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/processing/providers/provider-nodeodm');
    await waitFor(client, "document.querySelector('#workspace-toast')?.textContent.includes('only enabled node') && document.querySelector('.provider-detail h3')?.textContent === 'TrueNAS NodeODM'", `${viewport.name}: a refused node removal must explain why and keep the node`);
    assert.equal(await client.evaluate(noOverflow), true, `${viewport.name}: provider workspace overflows horizontally`);

    await client.evaluate(`document.querySelector('[data-section="diagnostics"]').click()`);
    await waitFor(client, "document.querySelector('[data-action=\"open-trash\"]') !== null", `${viewport.name}: diagnostics did not link to the dedicated Recycle Bin`);
    assert.deepEqual(await client.evaluate(`Object.fromEntries([...document.querySelectorAll('#storage-usage-cards .metric-card')].slice(0,6).map(card=>[card.querySelector('p').textContent,card.querySelector('strong').textContent]))`), {
      'Total Viewer files': '40.0 MB', 'Original photos & source inputs': '4.0 MB',
      'Model products': '8.0 MB', 'Temporary cache & import ZIPs': '12.0 MB',
      'Recycle Bin files': '16.0 MB', 'Other retained files': '0 B',
    }, `${viewport.name}: diagnostics did not show non-overlapping measured file usage`);
    const storageText = await client.evaluate(`document.querySelector('#storage-usage-cards').textContent`);
    for (const expected of ['Shared filesystem 1', '60.0 MB free', 'not a folder subtotal', 'Categories do not overlap', 'snapshots']) assert.ok(storageText.includes(expected), `${viewport.name}: storage accounting omitted ${expected}`);
    assert.deepEqual(await client.evaluate(`[...document.querySelectorAll('.diagnostic-project-group>h3')].map(item=>item.textContent)`), ['Johnson Road Survey', 'Alpha Quarry'], `${viewport.name}: global diagnostic runs were not grouped by project`);
    assert.equal(await client.evaluate(`document.querySelectorAll('.diagnostic-task-group').length`), 2, `${viewport.name}: global diagnostic runs were not grouped by task`);
    await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-johnson-old"] [data-action="open-global-attempt-diagnostics"]').click()`);
    await waitFor(client, "document.querySelector('#global-attempt-diagnostic-attempt-johnson-old')?.textContent.includes('[REDACTED PATH]')", `${viewport.name}: retained sanitized diagnostics log did not render`);
    assert.equal(await client.evaluate(`(() => { const button=document.querySelector('[data-diagnostic-attempt-id="attempt-johnson-old"] [data-action="open-global-attempt-diagnostics"]'); return document.getElementById(button.getAttribute('aria-controls')) !== null })()`), true, `${viewport.name}: run disclosure did not reference its stable diagnostic panel`);
    await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-global-flaky"] [data-action="open-global-attempt-diagnostics"]').click()`);
    await waitFor(client, "document.querySelector('#global-attempt-diagnostic-attempt-global-flaky.load-error [data-action=\"retry-global-attempt-diagnostics\"]') !== null", `${viewport.name}: diagnostic load failure did not expose Retry`);
    const flakyRequestsBeforeRetry = runtime.requests.filter(item => item.path === '/api/v1/attempts/attempt-global-flaky/diagnostics').length;
    await client.evaluate(`document.querySelector('#global-attempt-diagnostic-attempt-global-flaky [data-action="retry-global-attempt-diagnostics"]').click()`);
    await waitFor(client, "document.querySelector('#global-attempt-diagnostic-attempt-global-flaky')?.textContent.includes('Retained sanitized recovery output')", `${viewport.name}: diagnostic Retry toggled closed instead of reloading`);
    assert.equal(runtime.requests.filter(item => item.path === '/api/v1/attempts/attempt-global-flaky/diagnostics').length, flakyRequestsBeforeRetry + 1, `${viewport.name}: diagnostic Retry did not issue a fresh request`);
    await client.evaluate(`document.querySelector('[data-action="load-more-diagnostic-runs"]').click()`);
    await waitFor(client, "document.querySelector('[data-diagnostic-attempt-id=\"attempt-global-older\"]') !== null", `${viewport.name}: older global diagnostic runs did not append`);
    await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-global-older"] [data-action="open-global-attempt-diagnostics"]').click()`);
    await waitFor(client, "document.querySelector('#global-attempt-diagnostic-attempt-global-older')?.textContent.includes('Audit acceptance: gray-zone')", `${viewport.name}: successful v4 gray-zone audit acceptance was not exposed`);
    const acceptedAuditText = await client.evaluate(`document.querySelector('#global-attempt-diagnostic-attempt-global-older').textContent`);
    for (const expected of ['areaRelativeDelta', '0.000010618457348535776', 'ltds-controlled-surface-policy-v4']) assert.ok(acceptedAuditText.includes(expected), `${viewport.name}: successful v4 diagnostics omitted ${expected}`);
    await confirmAppAction(client, runtime, '[data-action="retry-storage-mutation"][data-id="mutation-failed"]', { title: 'Confirm action', cancelFirst: true });
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/storage/mutations/mutation-failed/retry');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: lifecycle retry did not settle`);
    await client.evaluate(`document.querySelector('[data-action="open-trash"]').click()`);
    await waitFor(client, "document.querySelector('[data-action=\"purge-trash\"]') !== null", `${viewport.name}: trash lifecycle controls did not render`);
    assert.equal(await client.evaluate(`new URL(location.href).searchParams.get('section')`), 'trash', `${viewport.name}: Recycle Bin was not a top-level routed section`);
    assert.equal(await client.evaluate(`document.querySelectorAll('[data-action="restore-trash"]').length`), 2, `${viewport.name}: paginated trash was not fully rendered`);
    await client.evaluate(`document.querySelector('[data-action="restore-trash"][data-id="trash-johnson"]').click()`);
    await waitForRequest(runtime, requestStart, 'POST', '/api/v1/storage/trash/trash-johnson/restore');
    await waitFor(client, "!document.querySelector('#workspace').hasAttribute('aria-busy')", `${viewport.name}: trash restore did not settle`);
    assert.equal(await client.evaluate(`document.querySelector('[data-action="purge-trash"][data-id="trash-johnson"]').dataset.entityId`), 'dataset-trash', `${viewport.name}: trash confirmation must bind the exact entity identifier`);
    await confirmAppAction(client, runtime, '[data-action="purge-trash"][data-id="trash-johnson"]', {
      title: 'Permanently delete item', cancelFirst: true,
      invalidFields: { typedId: 'wrong-id' }, fields: { typedId: 'dataset-trash' },
    });
    await waitForRequest(runtime, requestStart, 'DELETE', '/api/v1/storage/trash/trash-johnson');
    assert.deepEqual(runtime.requests.slice(requestStart).find(item => item.method === 'DELETE' && item.path === '/api/v1/storage/trash/trash-johnson').body, { typedId: 'dataset-trash' });

    const recent = runtime.requests.slice(requestStart);
    for (const expected of [
      ['POST', '/api/v1/tasks/task-johnson/gcp-correspondences'],
      ['PATCH', '/api/v1/gcp-correspondences/gcp-mark-1'],
      ['DELETE', '/api/v1/gcp-correspondences/gcp-mark-1'],
      ['POST', '/api/v1/processing/outputs/output-johnson/view-sessions'],
      ['POST', '/api/v1/operations/operation-recovery-failed/retry'],
      ['DELETE', '/api/v1/processing/outputs/output-johnson'],
      ['POST', '/api/v1/processing/outputs/output-quarry-ready/derivatives/tiles'],
      ['DELETE', '/api/v1/processing/outputs/output-johnson-archived'],
      ['DELETE', '/api/v1/datasets/dataset-johnson'],
      ['DELETE', '/api/v1/tasks/task-quarry'],
      ['DELETE', '/api/v1/projects/project-quarry'],
      ['PATCH', '/api/v1/processing/providers/provider-nodeodm'],
      ['PUT', '/api/v1/processing/providers/provider-nodeodm/credential'],
      ['POST', '/api/v1/processing/presets'],
      ['DELETE', '/api/v1/processing/presets/preset-fast'],
      ['POST', '/api/v1/storage/trash/trash-johnson/restore'],
      ['POST', '/api/v1/storage/mutations/mutation-failed/retry'],
      ['DELETE', '/api/v1/storage/trash/trash-johnson'],
    ]) assert.ok(recent.some(item => item.method === expected[0] && item.path === expected[1]), `${viewport.name}: missing browser mutation ${expected.join(' ')}`);

    const exceptions = client.events.filter(event => event.method === 'Runtime.exceptionThrown');
    assert.deepEqual(exceptions, [], `${viewport.name}: uncaught browser exceptions`);
  } finally {
    await closeDevToolsTarget(client);
  }
}

// ---- Folder drill-down tree, in a real browser against the real folder and move API ----
const TREE_PERMISSIONS=['viewer.projects.read','viewer.projects.write','viewer.datasets.write','viewer.processing.read','viewer.processing.write','viewer.processing.publish'];
const KEY_CODES={ArrowDown:40,ArrowUp:38,ArrowLeft:37,ArrowRight:39,Home:36,End:35,Enter:13,Escape:27,F2:113,F10:121,Delete:46,Space:32};
async function pressKey(client,name,{shift=false}={}){
  for(const type of ['keyDown','keyUp'])await client.command('Input.dispatchKeyEvent',{type,key:name==='Space'?' ':name,code:name,windowsVirtualKeyCode:KEY_CODES[name],nativeVirtualKeyCode:KEY_CODES[name],modifiers:shift?8:0,...(type==='keyDown'&&name==='Enter'?{text:'\r'}:{})});
}
async function until(read,message,timeout=10_000){
  for(const deadline=Date.now()+timeout;Date.now()<deadline;){const value=read();if(value)return value;await new Promise(resolve=>setTimeout(resolve,50));}
  throw new Error(message);
}
const treeRow=key=>`[data-tree-key="${key}"]`;
const focusedTreeKey=client=>client.evaluate(`document.activeElement?.closest('[data-tree-key]')?.dataset.treeKey||null`);
const centreOf=(client,selector)=>client.evaluate(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});element.scrollIntoView({block:'center'});const box=element.getBoundingClientRect();return{x:Math.round(box.left+box.width/2),y:Math.round(box.top+box.height/2)}})()`);
async function treeScreenshot(client,name){
  const directory=process.env.LTDS_FOLDER_TREE_SCREENSHOTS;
  if(!directory)return;
  mkdirSync(directory,{recursive:true});
  await new Promise(resolve=>setTimeout(resolve,300)); // let menu and row transitions finish
  const shot=await client.command('Page.captureScreenshot',{format:'png'});
  writeFileSync(path.join(directory,name),Buffer.from(shot.data,'base64'));
}
// Two projects on the real processing API; task-johnson (published in the fixture outputs) in
// Johnson Road Survey, task-quarry in Alpha Quarry unless the test puts it beside task-johnson.
async function withTreeBrowser(t,{name,width=1280,height=860,mobile=false,fine=!mobile,quarryInJohnson=false,seed,configure,storedSources=false,retainedUnits=false,storedSourceCs,sessionControllerOrigin},run){
  const executable=browserPath();if(!executable)return t.skip('Chromium-family browser required');
  const release=await acquireBrowserHarnessLock({root});let server,runtime,origin,profile,browser,client,folderServer,folderDb,folderRoot;
  try{
    const express=require('express'),auth=require('../server/auth'),{openDatabase}=require('../server/database'),{ViewerRepository}=require('../server/repository'),{ProcessingRepository}=require('../server/processingRepository'),{createProcessingApi}=require('../server/processingApi');
    folderRoot=mkdtempSync(path.join(tmpdir(),`viewer-${name}-api-`));folderDb=openDatabase(path.join(folderRoot,'viewer.sqlite'));
    const repository=new ViewerRepository(folderDb),processing=new ProcessingRepository(folderDb);
    processing.createAdminSession({tokenHash:auth.hashToken(token),subject:'ops:browser-audit',permissions:storedSources?[...TREE_PERMISSIONS,'viewer.gcp.read','viewer.gcp.write']:TREE_PERMISSIONS,displayUnits:'imperial',expiresAt:new Date(Date.now()+(sessionControllerOrigin?3600_000:180000)).toISOString(),controllerOrigin:sessionControllerOrigin});
    processing.createProject({id:'project-johnson',displayName:'Johnson Road Survey'});processing.createProject({id:'project-quarry',displayName:'Alpha Quarry'});
    const johnson=processing.createDataset({id:'dataset-johnson',projectId:'project-johnson',displayName:'Source',rootKey:'datasets',relativePath:'synthetic',storageMode:'managed'});
    processing.finalizeDataset(johnson.id,storedSources?storedSourceBrowserFiles(folderRoot,retainedUnits,storedSourceCs):[],'a'.repeat(64));
    processing.createTask({id:'task-johnson',projectId:'project-johnson',datasetId:johnson.id,displayName:'Johnson reconstruction'});
    const quarryProject=quarryInJohnson?'project-johnson':'project-quarry';
    const quarry=processing.createDataset({id:'dataset-quarry',projectId:quarryProject,displayName:'Quarry source',rootKey:'datasets',relativePath:'synthetic-quarry',storageMode:'managed'});processing.finalizeDataset(quarry.id,[],'b'.repeat(64));
    processing.createTask({id:'task-quarry',projectId:quarryProject,datasetId:quarry.id,displayName:'Quarry reconstruction'});
    const seeded=(await seed?.(processing))||{};
    const storage=storedSources?{resolve:require('../server/storageManager').StorageManager.prototype.resolve,roots:{datasets:path.join(folderRoot,'datasets')}}:{};
    const app=express();app.use(express.json({verify:(req,_res,bytes)=>{req.rawBody=Buffer.from(bytes);}}));app.use(createProcessingApi({repository,processing,storage}));folderServer=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    ({server,runtime,origin}=await startFixtureServer());runtime.folderProcessing=processing;runtime.folderBackend=`http://127.0.0.1:${folderServer.address().port}`;
    if(storedSources){runtime.gcpBackend=runtime.folderBackend;runtime.gcpReplies=[];runtime.gcpProxyErrors=[];runtime.taskOverrides={'task-johnson':{status:'draft',latestAttempt:null}};}
    configure?.(runtime);
    profile=mkdtempSync(path.join(tmpdir(),'ltds-viewer-browser-'));
    browser=spawnBrowser(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-sandbox',...(fine?[FINE_POINTER_SWITCH]:[]),'--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{windowsHide:true,stdio:'ignore'});
    const devTools=await waitForDevTools(profile),target=await createDevToolsTarget(devTools);client=await CdpClient.connect(target.webSocketDebuggerUrl);
    await client.command('Page.enable');await client.command('Runtime.enable');await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`sessionStorage.setItem('ltds-viewer-admin-token',${JSON.stringify(token)});`});
    await client.command('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile,screenWidth:width,screenHeight:height});
    if(mobile)await client.command('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
    if(fine)await assertFinePointer(expression=>client.evaluate(expression),name);
    await run({client,runtime,origin,processing,database:folderDb,...seeded});
    assert.deepEqual(runtime.gcpProxyErrors??[],[],'no GCP proxy request failed before teardown');
    assert.deepEqual(client.events.filter(event=>event.method==='Runtime.exceptionThrown').map(event=>event.params?.exceptionDetails?.exception?.description),[]);
  }finally{
    if(client)client.close();
    if(browser&&browser.exitCode===null&&browser.signalCode===null){const exited=new Promise(resolve=>browser.once('exit',resolve));if(process.platform==='win32')spawnSync('taskkill',['/PID',String(browser.pid),'/T','/F'],{stdio:'ignore',timeout:10000});else browser.kill();await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,5000))]);}
    if(server){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}if(folderServer){folderServer.closeAllConnections?.();await new Promise(resolve=>folderServer.close(resolve));}folderDb?.close();if(folderRoot)rmSync(folderRoot,{recursive:true,force:true});try{await removeBrowserProfile(profile,t);}finally{release();}
  }
}
function storedSourceBrowserFiles(root,retainedUnits=false,cs='Local synthetic grid'){
  const entries=Array.from({length:20},(_,i)=>({id:`unsupported-${i}`,relativePath:`${String(i).padStart(2,'0')}-unsupported.csv`,content:'not,a,survey\n'}));
  entries.push({id:'later-survey',relativePath:'zz-unitless.csv',content:`Name,Code,Easting,Northing,Elevation,Description,Longitude,Latitude,Ellipsoidal height,CS name\nCTRL,GCP,1000,2000,820,nail,-89.5,44.5,700,${cs}\nCHECK,CP,1010,2010,822,nail,-89.50001,44.50001,702,${cs}\n`});
  if(retainedUnits)entries.push({...entries.at(-1),id:'retained-unitless',relativePath:'00-unitless.csv'});
  entries.push({id:'synthetic-image',relativePath:'image.svg',content:'<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"><rect width="100" height="80" fill="#555"/></svg>',contentType:'image/svg+xml',metadata:{width:100,height:80,gps:{latitude:44.5,longitude:-89.5}}});
  return entries.map(({content,...entry})=>{const file=path.join(root,'datasets','synthetic',entry.relativePath);mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,content);return{...entry,byteSize:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex')};});
}

async function storedSourceNativeTouch(client,selector){
  // CDP input is visual-viewport relative. DOM boxes and hit-testing are layout relative.
  const geometry=await client.evaluate(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});element.scrollIntoView({block:'center'});const r=element.getBoundingClientRect(),v=visualViewport,x=Math.round(r.left+r.width/2),y=Math.round(r.top+r.height/2);window.__gcpNativePointer=null;document.addEventListener('pointerdown',event=>{window.__gcpNativePointer={target:Boolean(event.target.closest(${JSON.stringify(selector)})),trusted:event.isTrusted};},{once:true,capture:true});return{point:{x:x-v.offsetLeft,y:y-v.offsetTop},offsetLeft:v.offsetLeft,offsetTop:v.offsetTop,width:v.width,height:v.height,visible:r.left>=v.offsetLeft&&r.right<=v.offsetLeft+v.width&&r.top>=v.offsetTop&&r.bottom<=v.offsetTop+v.height&&!element.disabled,hit:element.contains(document.elementFromPoint(x,y))};})()`);
  const {point}=geometry;
  if(!geometry.visible)console.log('GCP native visibility failure',JSON.stringify({selector,geometry,detail:await client.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)}),r=e.getBoundingClientRect(),v=visualViewport;return{rect:r.toJSON(),disabled:e.disabled,viewport:{width:v.width,height:v.height,offsetLeft:v.offsetLeft,offsetTop:v.offsetTop,scale:v.scale},layout:{width:innerWidth,height:innerHeight},hitTag:document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.outerHTML};})()`)}));
  assert.equal(geometry.visible,true,'native action visible and enabled in visual viewport');
  assert.ok(point.x>=0&&point.x<geometry.width&&point.y>=0&&point.y<geometry.height,'native touch coordinates inside visual viewport');
  assert.equal(geometry.hit,true,'native touch center must hit requested action');
  await client.command('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});await client.command('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  assert.deepEqual(await client.evaluate('window.__gcpNativePointer'),{target:true,trusted:true},'native touch must land on the requested action');
  return geometry;
}
test('GCP stored sources native DOM: cancelled old settlement preserves newer unit choice and focus', {timeout:120000}, async t => withTreeBrowser(t, {name:'gcp-native-dom'}, async ({client,origin}) => {
  t.diagnostic('Isolated Chromium real-DOM harness using shipped stored-source handlers, not compiled-app acceptance. The full compiled matrix is retained separately.');
  const source = readFileSync(path.join(root, 'workspace-projects.js'), 'utf8');
  const shipped = [source.match(/^const esc=.+$/m)[0], source.match(/^const button=.+$/m)[0], source.match(/^function gcpWorkspace\(.+$/m)[0], source.slice(source.indexOf('// Stored GCP sources:'), source.indexOf('// End stored GCP sources'))].join('\n');
  await client.command('Page.navigate', {url:`${origin}/worker-native-dom-harness`});
  await waitFor(client, `location.pathname==='/worker-native-dom-harness'&&document.readyState==='complete'`, 'local DOM harness document did not load');
  await client.evaluate(`(() => {
    document.body.innerHTML='<main><section data-stored-gcp-sources></section></main>';
    const content=document.querySelector('main'),workspaceAuthorizationClearing=false,DEFAULT_GCP_SEARCH_MODE='radius',DEFAULT_GCP_RADIUS_M=15.24;
    const state={section:'dashboard',taskPage:'gcp',selectedProjectId:'project',expandedTaskId:'task',token:'synthetic',adminSession:{id:'session',subject:'synthetic',permissions:['viewer.gcp.read','viewer.gcp.write']},projects:[{id:'project',status:'active'}],tasks:[{id:'task',projectId:'project',datasetId:'dataset',status:'draft'}],datasets:[{id:'dataset',projectId:'project',status:'finalized'}],taskDetails:{task:{gcp:{sets:[]}}},gcpWorkspaces:{}};
    const can=permission=>state.adminSession.permissions.includes(permission);
    let resolveOld,writes=0,settled=false;
    const held=new Promise(resolve=>{resolveOld=resolve;});
    const api=async(url,options={})=>{
      if(url.endsWith('/import-source')){await held;(await options.beforeDispatch())();writes++;return {};}
      if(url.endsWith('/import-source-preview'))return {fileId:options.body.fileId,confirmationToken:'fixture-token',sample:[]};
      return url.includes('/gcp-sources')?{sources:[{fileId:'self',name:'Self describing',importable:true},{fileId:'unitless',name:'Unitless',errorCode:'gcp_units_required'}],nextCursor:null}:{sets:[]};
    };
    ${shipped}
    syncStoredGcpEntry();
    window.__dom={release:()=>resolveOld(),get writes(){return writes;},get settled(){return settled;}};
    // Observe completion without replacing any shipped handler or DOM painting behavior.
    const realConfirm=confirmStoredGcpSource;
    confirmStoredGcpSource=(...args)=>realConfirm(...args).finally(()=>{settled=true;});
  })()`);
  const activate = async selector => {
    await waitFor(client, `Boolean(document.querySelector(${JSON.stringify(selector)}))`, `missing native DOM action ${selector}`);
    await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
    await pressKey(client, 'Enter');
  };
  await activate('[data-action="stored-gcp-review"][data-id="self"]');
  await activate('[data-action="stored-gcp-confirm"]');
  await waitFor(client, "document.querySelector('[data-stored-gcp-sources]').textContent.includes('pending')", 'confirmation must wait before dispatch');
  await activate('[data-action="stored-gcp-cancel"]');
  await activate('[data-action="stored-gcp-review"][data-id="unitless"]');
  await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').focus();window.__unitInput=null;document.addEventListener('input',event=>{window.__unitInput={trusted:event.isTrusted,value:event.target.value};},{once:true});window.__unitControl=document.activeElement;`);
  await pressKey(client, 'End');
  assert.deepEqual(await client.evaluate('window.__unitInput'), {trusted:true,value:'ftUS'});
  assert.equal(await client.evaluate("document.querySelector('[data-stored-gcp-units] select').value"), 'ftUS');
  await client.evaluate('window.__dom.release()');
  await waitFor(client, 'window.__dom.settled', 'old request did not settle');
  assert.equal(await client.evaluate('window.__dom.writes'), 0);
  assert.equal(await client.evaluate("document.querySelector('[data-stored-gcp-units] select').value"), 'ftUS', 'old settlement must not erase native unit choice');
  assert.equal(await client.evaluate('document.activeElement===window.__unitControl'), true, 'old settlement must not replace the focused control');
}));

test('GCP stored sources native DOM: invalid cursor Retry retains page and Restart drops cursor', {timeout:120000}, async t => withTreeBrowser(t, {name:'gcp-native-cursor'}, async ({client,origin}) => {
  t.diagnostic('Isolated Chromium DOM test of rendered shipped controls and captured requests, not compiled-app acceptance.');
  const source=readFileSync(path.join(root,'workspace-projects.js'),'utf8');
  const shipped=[source.match(/^const esc=.+$/m)[0],source.match(/^const button=.+$/m)[0],source.slice(source.indexOf('// Stored GCP sources:'),source.indexOf('// End stored GCP sources'))].join('\n');
  await client.command('Page.navigate',{url:`${origin}/worker-native-dom-harness`});
  await waitFor(client,`location.pathname==='/worker-native-dom-harness'&&document.readyState==='complete'`,'cursor harness missing');
  await client.evaluate(`(()=>{
    document.body.innerHTML='<main><section data-stored-gcp-sources></section></main>';
    const content=document.querySelector('main'),workspaceAuthorizationClearing=false;
    const state={section:'dashboard',taskPage:'gcp',selectedProjectId:'project',expandedTaskId:'task',token:'synthetic',adminSession:{id:'session',subject:'synthetic'},projects:[{id:'project',status:'active'}],tasks:[{id:'task',projectId:'project',datasetId:'dataset',status:'draft'}],datasets:[{id:'dataset',projectId:'project',status:'finalized'}],taskDetails:{task:{gcp:{sets:[]}}}};
    const can=()=>true;let page=0;const requests=[];
    const api=async url=>{if(!url.includes('/gcp-sources'))return {sets:[]};requests.push(url);if(++page===1)return {sources:[{fileId:'first',name:'Retained row'}],nextCursor:'opaque+/='};if(page===2||page===3)throw Object.assign(Error('invalid cursor'),{code:'invalid_cursor'});return {sources:[],nextCursor:null};};
    ${shipped}
    syncStoredGcpEntry();window.__cursor={requests,get rows(){return storedGcpEntry.rows.length;}};
  })()`);
  const activate=async action=>{
    const selector='[data-action="'+action+'"]';
    await waitFor(client,`Boolean(document.querySelector(${JSON.stringify(selector)}))`,'missing rendered '+action);
    await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);await pressKey(client,'Enter');
  };
  await activate('stored-gcp-more');
  await waitFor(client,`Boolean(document.querySelector('[data-action="stored-gcp-restart"]'))`,'restart absent');
  await activate('stored-gcp-more');
  await waitFor(client,'window.__cursor.requests.length===3','Retry did not request retained page');
  assert.equal(await client.evaluate('window.__cursor.rows'),1);
  assert.equal(new URL((await client.evaluate('window.__cursor.requests'))[2],'https://test').searchParams.get('cursor'),'opaque+/=');
  await activate('stored-gcp-restart');
  await waitFor(client,'window.__cursor.requests.length===4','Restart did not request first page');
  assert.equal(new URL((await client.evaluate('window.__cursor.requests'))[3],'https://test').searchParams.has('cursor'),false);
}));

test('GCP stored sources native DOM: retired receipt stays private in replacement entry on later paints', {timeout:120000}, async t => withTreeBrowser(t, {name:'gcp-native-private-receipt'}, async ({client,origin}) => {
  t.diagnostic('Isolated Chromium rendered-DOM test using shipped handlers, not compiled-app acceptance.');
  const source=readFileSync(path.join(root,'workspace-projects.js'),'utf8');
  const shipped=[source.match(/^const esc=.+$/m)[0],source.match(/^const button=.+$/m)[0],source.match(/^function gcpWorkspace\(.+$/m)[0],source.slice(source.indexOf('// Stored GCP sources:'),source.indexOf('// End stored GCP sources'))].join('\n');
  await client.command('Page.navigate',{url:`${origin}/worker-native-dom-harness`});
  await waitFor(client,`location.pathname==='/worker-native-dom-harness'&&document.readyState==='complete'`,'receipt harness missing');
  await client.evaluate(`(()=>{
    document.body.innerHTML='<main><section data-stored-gcp-sources></section></main>';
    const content=document.querySelector('main'),workspaceAuthorizationClearing=false,DEFAULT_GCP_SEARCH_MODE='radius',DEFAULT_GCP_RADIUS_M=15.24;
    const state={section:'dashboard',taskPage:'gcp',selectedProjectId:'project',expandedTaskId:'task',token:'synthetic',adminSession:{id:'session',subject:'synthetic'},projects:[{id:'project',status:'active'}],tasks:[{id:'task',projectId:'project',datasetId:'dataset',status:'draft'}],datasets:[{id:'dataset',projectId:'project',status:'finalized'}],taskDetails:{task:{gcp:{sets:[]}}},gcpWorkspaces:{}};
    const can=()=>true;let release,writes=0,settled=false,old;
    const held=new Promise(resolve=>{release=resolve;});
    const api=async(url,options={})=>{
      if(url.endsWith('/import-source')){(await options.beforeDispatch())();writes++;return held;}
      if(url.endsWith('/import-source-preview'))return {fileId:'source',confirmationToken:'token',sample:[]};
      return url.includes('/gcp-sources')?{sources:[{fileId:'source',name:'Survey',importable:true}],nextCursor:null}:{sets:[]};
    };
    ${shipped}
    const realConfirm=confirmStoredGcpSource;confirmStoredGcpSource=(...args)=>realConfirm(...args).finally(()=>{settled=true;});
    syncStoredGcpEntry();
    window.__receipt={get writes(){return writes;},get settled(){return settled;},replace:()=>{old=storedGcpEntry.attempt;retireStoredGcpEntry();syncStoredGcpEntry();},release:()=>release({set:{id:'private-ack',datasetId:'dataset'},points:[{id:'p',role:'checkpoint'}]}),paint:()=>paintStoredGcpSources(),get archived(){return storedGcpReceipts.get(old.key)===old&&old.result.points[0].role==='checkpoint';},get published(){return storedGcpEntry.sets.length||state.taskDetails.task.gcp.sets.length;}};
  })()`);
  for(const action of ['stored-gcp-review','stored-gcp-confirm']){
    await waitFor(client,`Boolean(document.querySelector('[data-action="${action}"]'))`,'missing '+action);
    await client.evaluate(`document.querySelector('[data-action="${action}"]').focus()`);await pressKey(client,'Enter');
  }
  await waitFor(client,'window.__receipt.writes===1','import was not dispatched');
  await client.evaluate('window.__receipt.replace()');
  await waitFor(client,`document.querySelector('[data-stored-gcp-sources]').textContent.includes('Survey')`,'replacement discovery absent');
  assert.doesNotMatch(await client.evaluate(`document.querySelector('[data-stored-gcp-sources]').innerHTML`),/Import acknowledged|stored-gcp-read|stored-gcp-retry|stored-gcp-confirm/);
  await client.evaluate('window.__receipt.release()');
  await waitFor(client,'window.__receipt.settled','old acknowledgement did not settle');
  for(let paint=0;paint<2;paint++){
    await client.evaluate('window.__receipt.paint()');
    assert.doesNotMatch(await client.evaluate(`document.querySelector('[data-stored-gcp-sources]').innerHTML`),/Import acknowledged|stored-gcp-read|stored-gcp-retry/);
  }
  assert.equal(await client.evaluate('window.__receipt.archived'),true);
  assert.equal(await client.evaluate('window.__receipt.published'),0);
  assert.equal(await client.evaluate('window.__receipt.writes'),1);
}));

for (const kind of ['initial', 'recovery', 'image', 'selection', 'renewal', 'current-image', 'admitted']) for (const reject of (['renewal','admitted'].includes(kind)?[false]:[false, true])) {
test(`GCP stored sources native DOM: retired ${kind} ${reject ? 'failure' : 'success'} preserves fresh review and manual file`, {timeout:120000}, async t => withTreeBrowser(t, {name:`gcp-native-${kind}-${reject}`}, async ({client,origin}) => {
  t.diagnostic('Isolated Chromium real-DOM/native-input regression with shipped handlers, not a compiled-app test.');
  const source = readFileSync(path.join(root, 'workspace-projects.js'), 'utf8');
  const renewal = source.slice(source.indexOf('function repaintFolderAuthorization('),source.indexOf('async function mutateFolder('))+'\nconst renewSameSession='+source.match(/onSession:(value=>\{[^\n]+?\}),onExpired:/)[1]+';';
  const shipped = [source.match(/^const esc=.+$/m)[0], source.match(/^const button=.+$/m)[0], source.match(/^function gcpWorkspace\(.+$/m)[0], source.slice(source.indexOf('// Stored GCP sources:'), source.indexOf('// End stored GCP sources')), source.match(/^function releaseGcpImage\(.+$/m)[0], source.slice(source.indexOf('async function refreshGcpWorkspace('), source.indexOf('async function refreshGcpCandidates(')), source.slice(source.indexOf('async function openGcpImage('), source.indexOf('function configureGcpImage('))].join('\n');
  const panelCode=['empty','field','badge'].map(name=>source.match(new RegExp('^const '+name+'=.+$','m'))[0]).join('\n')+'\n'+source.slice(source.indexOf('function gcpImageName('),source.indexOf('function outputPanel('))+'\n'+source.slice(source.indexOf('function configureGcpImage('),source.indexOf('async function editGcpMark('));
  await client.command('Page.navigate', {url:`${origin}/worker-native-dom-harness`});
  await waitFor(client, `location.pathname==='/worker-native-dom-harness'&&document.readyState==='complete'`, 'DOM harness missing');
  await client.evaluate(`(() => {
    document.body.innerHTML='<main></main>';
    const content=document.querySelector('main'),workspaceAuthorizationClearing=false,DEFAULT_GCP_SEARCH_MODE='radius',DEFAULT_GCP_RADIUS_M=15.24;
    const state={section:'dashboard',taskPage:'gcp',selectedProjectId:'project',expandedTaskId:'task',token:'synthetic',adminSession:{id:'session',subject:'synthetic',permissions:['viewer.gcp.read','viewer.gcp.write']},projects:[{id:'project',status:'active'}],tasks:[{id:'task',projectId:'project',datasetId:'dataset',status:'draft'}],datasets:[{id:'dataset',projectId:'project',status:'finalized'}],taskDetails:{task:{gcp:{sets:[{id:'A',datasetId:'dataset'}]}}},gcpWorkspaces:{}};
    const can=permission=>state.adminSession.permissions.includes(permission),dialogs={confirm:async()=>true},toast=()=>{};
    let folderAuthorizationGeneration=0;const openProjectIds=()=>['project'],invalidateFolderAuthorization=()=>{},rememberWorkspaceSession=()=>{},invalidatePublicationAuthority=()=>{};
    let release,fail,heldRead=false,settled=false,writes=0;const held=new Promise((resolve,reject)=>{release=resolve;fail=reject;});
    window.__unhandled=[];window.addEventListener('unhandledrejection',event=>window.__unhandled.push(String(event.reason)));
    const revoked=[];URL.revokeObjectURL=url=>revoked.push(url);
    const privateGcpImage=()=>held;
    const formatGcpDistance=String,gcpRadiusLabel=()=> 'Radius',gcpRadiusValue=value=>value,MAX_GCP_RADIUS_M=1000;
    ${panelCode}
    const api=async(url,options={})=>{
      if(url.endsWith('/import-source')){(await options.beforeDispatch())();writes++;return {set:{id:'A',datasetId:'dataset'},points:[{id:'a'}]};}
      if(url.endsWith('/A')){if(heldRead)return held;throw Error('initial read failure');}
      return url.includes('/gcp-sources')?{sources:[{fileId:'unitless',name:'Unitless',errorCode:'gcp_units_required'}],nextCursor:null}:{sets:[{id:'A',datasetId:'dataset'}],correspondences:[],images:${JSON.stringify(kind)}==='admitted'?[{id:'admitted-candidate'}]:[]};
    };
    ${shipped}
    // Real DOM reconstruction, not a no-op render stub. A broad settlement paint
    ${renewal}
    // therefore destroys focus and the selected FileList, just as the app does.
    function render(){content.innerHTML='<section class="task-subsection"><section data-stored-gcp-sources></section><form class="gcp-import-form"><input type="file"></form>'+(${JSON.stringify(kind)}==='admitted'?'':'<div class="gcp-image-column"><div class="empty-state">'+(gcpWorkspace('task').imageLoading?'Loading the private source image…':'Select a suggested image to mark.')+'</div></div>')+'</section>';paintStoredGcpSources();}
    render();syncStoredGcpEntry();
    const realRetry=retryStoredGcpRead;retryStoredGcpRead=(...args)=>realRetry(...args).finally(()=>{settled=true;});
    window.__dom={get settled(){return settled;},get writes(){return writes;},get revoked(){return revoked;},get loading(){return gcpWorkspace('task').imageLoading;},start:async()=>{
      if(${JSON.stringify(kind)}==='selection'){
        storedGcpEntry.rows.push({fileId:'imported',importedSetId:'A'});storedGcpEntry.sets=[{id:'A',datasetId:'dataset'}];heldRead=true;
        void selectStoredGcpSet(storedGcpEntry,'imported').finally(()=>{settled=true;});
      }else if(${JSON.stringify(kind)}==='renewal'){
        // Renew only after native unit and file controls have been filled.
      }else if(['initial','admitted'].includes(${JSON.stringify(kind)})){
        storedGcpEntry.sourceId='unitless';storedGcpEntry.review={scope:storedGcpReceiptScope(),body:{fileId:'unitless'},preview:{confirmationToken:'token'}};
        heldRead=true;
        void confirmStoredGcpSource(storedGcpEntry).finally(()=>{settled=true;});
      }else if(${JSON.stringify(kind)}==='recovery'){
        storedGcpEntry.sourceId='unitless';storedGcpEntry.review={scope:storedGcpReceiptScope(),body:{fileId:'unitless'},preview:{confirmationToken:'token'}};
        await confirmStoredGcpSource(storedGcpEntry);heldRead=true;

      }else{
        gcpWorkspace('task').pointId='a';openGcpImage('task','old').finally(()=>{settled=true;});
        if(${JSON.stringify(kind)}!=='current-image'){state.adminSession={...state.adminSession,id:'replacement'};syncStoredGcpEntry();}
      }
    },release:()=>${kind==='renewal'?"{renewSameSession({session:{...state.adminSession}});queueMicrotask(()=>{settled=true;});}":reject ? "fail(Error('retired failure'))" : kind === 'image' ? "release('blob:retired')" : kind==='current-image'?"release('data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22200%22 height=%22100%22%3E%3C/svg%3E')":"release({set:{id:'A',datasetId:'dataset'},points:[{id:'a',role:'checkpoint'}]})"}};
  })()`);
  await waitFor(client, `Boolean(document.querySelector('[data-action="stored-gcp-review"]'))`, 'source not ready');
  if(kind==='current-image'){
    const {root:doc}=await client.command('DOM.getDocument');const {nodeId}=await client.command('DOM.querySelector',{nodeId:doc.nodeId,selector:'.gcp-import-form input[type=file]'});
    await client.command('DOM.setFileInputFiles',{nodeId,files:[path.join(root,'test/workspace-gcp-marking.test.js')]});
    await client.evaluate(`window.__preActivationFile=document.querySelector('.gcp-import-form input');window.__preActivationFiles=window.__preActivationFile.files;`);
  }
  await client.evaluate('window.__dom.start()');
  if(kind==='current-image')assert.equal(await client.evaluate(`document.querySelector('.gcp-import-form input')===window.__preActivationFile&&window.__preActivationFile.files===window.__preActivationFiles&&window.__preActivationFiles.length===1`),true,'image activation preserves an already-selected native FileList');
  if(kind==='recovery'){
    await client.evaluate(`document.querySelector('[data-action="stored-gcp-read"]').focus()`);await pressKey(client,'Enter');
  }
  await waitFor(client, `Boolean(document.querySelector('[data-action="stored-gcp-review"]'))`, 'fresh review unavailable');
  await client.evaluate(`document.querySelector('[data-action="stored-gcp-review"]').focus()`); await pressKey(client, 'Enter');
  const {root:doc}=await client.command('DOM.getDocument');
  const {nodeId}=await client.command('DOM.querySelector',{nodeId:doc.nodeId,selector:'.gcp-import-form input[type=file]'});
  await client.command('DOM.setFileInputFiles',{nodeId,files:[path.join(root,'test/workspace-gcp-marking.test.js')]});
  await client.evaluate(`window.__manualFile=document.querySelector('.gcp-import-form input');window.__manualFiles=window.__manualFile.files;document.querySelector('[data-stored-gcp-units] select').focus();window.__unitControl=document.activeElement;window.__nativeUnit=null;document.addEventListener('input',e=>{window.__nativeUnit={trusted:e.isTrusted,value:e.target.value};},{once:true});`);
  await pressKey(client, 'End');
  assert.deepEqual(await client.evaluate('window.__nativeUnit'),{trusted:true,value:'ftUS'});
  await client.evaluate('window.__dom.release()'); await waitFor(client, 'window.__dom.settled', 'retired request did not settle');
  assert.equal(await client.evaluate('document.activeElement===window.__unitControl'),true,'retired settlement preserves native focus');
  assert.equal(await client.evaluate(`document.querySelector('[data-stored-gcp-units] select')===window.__unitControl`),true,'mounted native unit control survives');
  assert.equal(await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').value`),'ftUS');
  assert.equal(await client.evaluate(`document.querySelector('.gcp-import-form input')===window.__manualFile&&window.__manualFile.files.length===1`),true,'selected manual file survives');
  assert.equal(await client.evaluate('window.__manualFile.files===window.__manualFiles'),true,'actual FileList identity survives');
  assert.deepEqual(await client.evaluate('window.__unhandled'),[],'retired read has no unhandled rejection');
  assert.equal(await client.evaluate('window.__dom.writes'),(kind==='recovery'||kind==='initial'||kind==='admitted')?1:0,'no import replay');
  if(kind==='image'){
    assert.equal(await client.evaluate('window.__dom.loading'),false);
    assert.deepEqual(await client.evaluate('window.__dom.revoked'),reject?[]:['blob:retired']);
    assert.doesNotMatch(await client.evaluate(`document.querySelector('.gcp-image-column').textContent`),/Loading/);
  }
  if(kind==='current-image'){
    assert.equal(await client.evaluate('window.__dom.loading'),false,'current settlement stops loading');
    if(reject){assert.equal(await client.evaluate(`Boolean(document.querySelector('.gcp-mark-form'))`),false);assert.match(await client.evaluate(`document.querySelector('.gcp-image-column').textContent`),/retired failure/);}
    else{await waitFor(client,`document.querySelector('.gcp-mark-image')?.naturalWidth===200`,'current image really decodes');assert.equal(await client.evaluate(`Boolean(document.querySelector('.gcp-mark-form'))`),true,'current mark form is usable');}
  }
  if(kind==='admitted'){
    assert.equal(await client.evaluate(`document.querySelector('.gcp-point-select')?.value`),'a');
    assert.equal(await client.evaluate(`document.querySelector('.gcp-role-select')?.value`),'checkpoint');
    assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-id="admitted-candidate"]'))`),true,'current admitted markers paint alongside native units and FileList');
  }
}));
}

for(const failure of [false,true])test(`GCP stored sources compiled pagination overlap preserves native units: failure ${failure}`,{timeout:120000},async t=>withTreeBrowser(t,{name:`gcp-page-focus-${failure}`,storedSources:true,retainedUnits:true,width:390,height:844,mobile:true},async({client,runtime,origin})=>{
 let release;runtime.gcpSourcePageGate=new Promise(resolve=>{release=resolve;});runtime.gcpSourcePageFailure=failure;
 const activate=async selector=>{await waitFor(client,`Boolean(document.querySelector(${JSON.stringify(selector)}))`,'missing '+selector);await storedSourceNativeTouch(client,selector);};
 try{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`Boolean(document.querySelector('[data-action="stored-gcp-review"][data-id="retained-unitless"]'))`,'retained unitless source absent');
  const {root:doc}=await client.command('DOM.getDocument');const {nodeId}=await client.command('DOM.querySelector',{nodeId:doc.nodeId,selector:'.gcp-import-form input[type=file]'});
  await client.command('DOM.setFileInputFiles',{nodeId,files:[path.join(root,'test/workspace-gcp-marking.test.js')]});
  await client.evaluate(`window.__manualFile=document.querySelector('.gcp-import-form input[type=file]');window.__manualFiles=window.__manualFile.files;`);
  await activate('[data-action="stored-gcp-more"]');
  await waitFor(client,`document.querySelector('[data-stored-gcp-sources]').textContent.includes('Loading stored sources')`,'later page must be held');
  await activate('[data-action="stored-gcp-review"][data-id="retained-unitless"]');
  await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').focus();window.__unitControl=document.activeElement;window.__nativeUnit=null;document.addEventListener('input',e=>{window.__nativeUnit={trusted:e.isTrusted,value:e.target.value};},{once:true});`);
  await pressKey(client,'End');assert.deepEqual(await client.evaluate('window.__nativeUnit'),{trusted:true,value:'ftUS'});
  release();
  await waitFor(client,failure?`Boolean(document.querySelector('[data-action="stored-gcp-restart"]'))`:`Boolean(document.querySelector('[data-action="stored-gcp-review"][data-id="later-survey"]'))&&!document.querySelector('[data-stored-gcp-sources]').textContent.includes('Loading stored sources')`,'page outcome must commit visibly');
  assert.equal(await client.evaluate(`document.querySelector('[data-stored-gcp-units] select')===window.__unitControl&&document.activeElement===window.__unitControl&&window.__unitControl.value==='ftUS'`),true,'page settlement must preserve the focused native review node and value');
  assert.equal(await client.evaluate(`document.querySelector('.gcp-import-form input[type=file]')===window.__manualFile&&window.__manualFile.files===window.__manualFiles&&window.__manualFiles.length===1`),true,'pagination preserves manual FileList');
  assert.equal(runtime.requests.filter(r=>r.path.endsWith('/import-source')).length,0);
  await pressKey(client,'Home');assert.equal(await client.evaluate('window.__unitControl.value'),'','next native keyboard action still reaches the same control');
  await pressKey(client,'End');await activate('[data-stored-gcp-units] button');
  await waitFor(client,`Boolean(document.querySelector('[data-action="stored-gcp-confirm"]'))`,'separate reviewed confirmation is reachable');
  assert.equal(runtime.requests.filter(r=>r.path.endsWith('/import-source')).length,0,'Review is read-only');
  assert.equal(await client.evaluate('Math.max(document.documentElement.scrollWidth,document.body.scrollWidth)<=innerWidth'),true);
  await activate('[data-action="stored-gcp-cancel"]');await waitFor(client,`!document.querySelector('[data-action="stored-gcp-confirm"]')`,'Cancel retires confirmation');
 }finally{release();}
}));

for(const viewport of [{name:'desktop',width:1280,height:860,mobile:false},{name:'phone',width:390,height:844,mobile:true},{name:'small-phone',width:320,height:720,mobile:true},{name:'tablet',width:768,height:1024,mobile:true}]){
const declaredFrame=['desktop','phone'].includes(viewport.name),storedSourceCs=declaredFrame?'NAD83(2011) / WISCRS Dodge and Jefferson (ftUS) + NAVD88 height':'Local synthetic grid';
const outputFrame=declaredFrame?'EPSG:6318':'Unsupported horizontal frame';
test(`GCP stored sources ${viewport.name}: real receipts, later-page review, explicit units and marking`,{timeout:120000},async t=>withTreeBrowser(t,{...viewport,name:`gcp-${viewport.name}`,storedSources:true,storedSourceCs},async({client,runtime,origin,processing,database})=>{
  const writes=()=>runtime.requests.filter(request=>request.path.endsWith('/import-source'));
  const count=()=>database.prepare('SELECT COUNT(*) n FROM gcp_sets').get().n;
  let nonzeroConfirmationOffset=false;
  const click=async selector=>{
    await waitFor(client,`Boolean(document.querySelector(${JSON.stringify(selector)}))`,`missing action ${selector}`);
    if(viewport.mobile){
      const geometry=await storedSourceNativeTouch(client,selector);
      if(selector==='[data-action="stored-gcp-confirm"]'){
        nonzeroConfirmationOffset ||= geometry.offsetTop!==0||geometry.offsetLeft!==0;
        t.diagnostic(JSON.stringify({viewport:viewport.name,nativeConfirmation:geometry}));
      }

    }
    else{
      await centreOf(client,selector);
      assert.equal(await client.evaluate(`(()=>{const element=document.querySelector(${JSON.stringify(selector)}),r=element.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&!element.disabled;})()`),true,'native action visible and enabled');
      await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);assert.equal(await client.evaluate(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`),true);await pressKey(client,'Enter');
    }
  };
  const chooseUnits=async()=>{
    await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').focus()`);
    assert.equal(await client.evaluate(`document.activeElement?.name`),'linearUnit');
    await pressKey(client,'End');
    assert.equal(await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').value`),'ftUS');
    await click('[data-stored-gcp-units] button');
  };
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,"document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('Unsupported')",'source discovery did not settle');
  assert.equal(count(),0);
  assert.equal(runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length,1);
  await click('[data-action="stored-gcp-more"]');
  await waitFor(client,"Boolean(document.querySelector('[data-action=\"stored-gcp-review\"][data-id=\"later-survey\"]'))",'later page missing');
  assert.ok(runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).at(-1).query.includes('cursor='));
  await client.evaluate(`window.__manualFile=document.querySelector('.gcp-import-form input[type=file]');window.__manualName=document.querySelector('.gcp-import-form input[name=displayName]');window.__manualName.value='Unsubmitted manual fallback';`);
  await click('[data-action="stored-gcp-review"][data-id="later-survey"]');
  assert.equal(await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').value`),'','no display-unit default');
  assert.equal(writes().length,0);
  await client.evaluate(`document.querySelector('[data-stored-gcp-units] select').focus()`);
  await pressKey(client,'Escape');
  await waitFor(client,"!document.querySelector('[data-stored-gcp-units]')",'Escape must cancel unit choice');
  await click('[data-action="stored-gcp-review"][data-id="later-survey"]');
  await click('[data-action="stored-gcp-cancel"]');
  await click('[data-action="stored-gcp-review"][data-id="later-survey"]');
  await chooseUnits();
  await waitFor(client,"Boolean(document.querySelector('[data-action=\"stored-gcp-confirm\"]'))",'separate review missing');
  assert.equal(count(),0,'preview is read-only');assert.equal(writes().length,0,'no mutation before confirmation');
  assert.equal(await client.evaluate(`window.__manualFile===document.querySelector('.gcp-import-form input[type=file]')&&window.__manualName.value==='Unsubmitted manual fallback'`),true,'source region patch preserves manual controls');
  assert.match(await client.evaluate(`document.querySelector('.gcp-preview').textContent`),/2 total · 1 controls · 1 checkpoints/);
  const previewLabels=await client.evaluate(`document.querySelector('.gcp-preview').innerText`);
  assert.ok(previewLabels.split('\n').includes(`Source CS: ${storedSourceCs}`));
  assert.ok(previewLabels.split('\n').includes(`Output frame: ${outputFrame}`));
  assert.equal(await client.evaluate(`(()=>{const b=document.querySelector('[data-action="stored-gcp-confirm"]');b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight&&document.documentElement.scrollWidth<=innerWidth;})()`),true,'Confirm reachable without overflow');
  if(viewport.mobile&&viewport.width<768){
    // DevTools page scale establishes the driver's coordinate-space regression
    // on phones. Tablet coverage uses its ordinary 768x1024 viewport: forcing
    // 1.1 zoom there clips Confirm's right edge, not its native touch center.
    await client.command('Emulation.setPageScaleFactor',{pageScaleFactor:1.1});
    await client.evaluate(`document.querySelector('[data-action="stored-gcp-confirm"]').scrollIntoView({block:'center'})`);
    await waitFor(client,'visualViewport.scale>1 && (visualViewport.offsetTop>0 || visualViewport.offsetLeft>0)','deterministic visual viewport offset');
  }
  runtime.gcpLoseReplyOnce=true;await click('[data-action="stored-gcp-confirm"]');
  if(viewport.mobile&&viewport.width<768)assert.equal(nonzeroConfirmationOffset,true,'native confirmation must exercise a nonzero visual viewport offset');
  if(viewport.mobile)await client.command('Emulation.setPageScaleFactor',{pageScaleFactor:1});
  try{await waitFor(client,"Boolean(document.querySelector('[data-action=\"stored-gcp-retry\"]'))",'lost reply must offer same-request retry');}
  catch(error){t.diagnostic(JSON.stringify({sources:await client.evaluate(`document.querySelector('[data-stored-gcp-sources]')?.textContent`),writes:writes(),replies:runtime.gcpReplies.filter(r=>r.path.includes('import-source'))}));throw error;}
  assert.equal(count(),1);assert.equal(runtime.gcpReplies.find(r=>r.path.endsWith('/import-source')).status,201);
  runtime.gcpFailMarkerReadOnce=true;
  await click('[data-action="stored-gcp-retry"]');
  await waitFor(client,"document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('Import acknowledged')",'same-key replay not acknowledged');
  assert.equal(writes().length,2);assert.equal(writes()[0].rawBody,writes()[1].rawBody);assert.equal(writes()[0].idempotencyKey,writes()[1].idempotencyKey);
  const replay=runtime.gcpReplies.filter(r=>r.path.endsWith('/import-source'))[1];assert.equal(replay.status,201);assert.equal(replay.replayed,'true');
  const set=JSON.parse(replay.body).set;
  await waitFor(client,"document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('synthetic_marker_read_failed')",'real marker read failure missing');
  const writesBeforeReadRetry=writes().length,readsBeforeRetry=runtime.requests.filter(r=>r.path===`/api/v1/gcp-sets/${set.id}`).length;
  const exactSetSelected=`document.querySelector('.gcp-set-select')?.value===${JSON.stringify(set.id)}`;
  const replacementMarkers=`Boolean(document.querySelector('.gcp-marker-workspace'))&&document.querySelector('.gcp-marker-workspace')!==window.__beforeMarkerRetry`;
  await client.evaluate(`window.__beforeMarkerRetry=document.querySelector('.gcp-marker-workspace')`);
  let releaseMarkerRetry;
  runtime.gcpMarkerResponseGate=new Promise(resolve=>{releaseMarkerRetry=resolve;});
  try{
    await click('[data-action="stored-gcp-read"]');
    await until(()=>runtime.gcpMarkerResponseGate===null&&runtime.requests.filter(r=>r.path===`/api/v1/gcp-sets/${set.id}`).length===readsBeforeRetry+1,'replacement marker read did not reach the gate');
    await waitFor(client,exactSetSelected,'actual acknowledged set not selected');
    // Both the old set ID and a new marker container can be visible before the held response.
    assert.equal(await client.evaluate(`${exactSetSelected}&&${replacementMarkers}&&Boolean(document.querySelector('[data-gcp-read-status][role="status"]'))`),true,'matching set and new marker DOM still show a pending read');
  }finally{releaseMarkerRetry();runtime.gcpMarkerResponseGate=null;}
  const acknowledgedPointIds=JSON.parse(replay.body).points.map(point=>point.id);
  await waitFor(client,`${exactSetSelected}&&${replacementMarkers}&&!document.querySelector('[data-gcp-read-status]')&&!document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('synthetic_marker_read_failed')&&${JSON.stringify(acknowledgedPointIds)}.every(id=>Array.from(document.querySelector('.gcp-point-select')?.options||[]).some(option=>option.value===id))`,'replacement marker read must render the acknowledged set and points without pending/error status');
  t.diagnostic('Marker Retry gate confirmed matching set ID and replacement container while pending, then settled the acknowledged points.');
  const selectedLabels=await client.evaluate(`document.querySelector('.gcp-provenance').innerText`);
  assert.ok(selectedLabels.split('\n').includes(`Source CS: ${storedSourceCs}`));
  assert.ok(selectedLabels.split('\n').includes(`Output frame: ${outputFrame}`));
  assert.equal(writes().length,writesBeforeReadRetry,'marker recovery never replays import');
  assert.equal(runtime.requests.filter(r=>r.path===`/api/v1/gcp-sets/${set.id}`).length,readsBeforeRetry+1,'read action retries actual marker endpoint');
  await click('[data-action="stored-gcp-review"][data-id="later-survey"]');
  await chooseUnits();
  await client.evaluate(`window.__beforeFreshRead=document.querySelector('.gcp-marker-workspace')`);
  await click('[data-action="stored-gcp-confirm"]');
  await waitFor(client,"document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('Import acknowledged')",'fresh-key reuse not acknowledged');
  assert.equal(writes().length,3);assert.notEqual(writes()[2].idempotencyKey,writes()[1].idempotencyKey);
  const reused=runtime.gcpReplies.filter(r=>r.path.endsWith('/import-source'))[2];assert.equal(reused.status,200);assert.equal(JSON.parse(reused.body).set.id,set.id);assert.equal(count(),1);
  assert.equal(database.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='gcp.set_imported'").get().n,1);
  const points=JSON.parse(reused.body).points;assert.deepEqual(Object.fromEntries(points.map(p=>[p.externalId,p.role])),{CHECK:'checkpoint',CTRL:'control'});
  const control=points.find(p=>p.role==='control');
  await waitFor(client,`Boolean(document.querySelector('.gcp-marker-workspace'))&&document.querySelector('.gcp-marker-workspace')!==window.__beforeFreshRead`,'latest target read must apply replacement marker DOM, not reuse old same-ID controls');
  // The import receipt can precede marker rendering; wait for the exact set and control.
  await waitFor(client,'(()=>{const point=document.querySelector(".gcp-point-select"),set=document.querySelector(".gcp-set-select");return Boolean(point&&set&&set.value==='+JSON.stringify(set.id)+'&&Array.from(point.options).some(option=>option.value==='+JSON.stringify(control.id)+'));})()','acknowledged import must settle into exact marker set and control');
  await client.evaluate(`(()=>{const select=document.querySelector('.gcp-point-select');select.value=${JSON.stringify(control.id)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(control.id)}`,'control selection did not settle');
  await click('[data-action="gcp-open-image"][data-id="synthetic-image"]');
  await waitFor(client,"Boolean(document.querySelector('.gcp-mark-form'))",'real private image did not open');
  await client.evaluate(`(()=>{const form=document.querySelector('.gcp-mark-form');form.elements.pixelX.value='12';form.elements.pixelY.value='14';form.dispatchEvent(new Event('input',{bubbles:true}));window.__dirtyImage=document.querySelector('.gcp-mark-image');document.querySelector('.gcp-point-select').focus();})()`);
  await pressKey(client,'Home');
  await waitFor(client,"Boolean(document.querySelector('dialog[open]'))",'dirty point selection must ask');
  await pressKey(client,'Escape');
  await waitFor(client,"!document.querySelector('dialog[open]')",'decline point dialog');
  assert.equal(await client.evaluate(`document.querySelector('.gcp-point-select').value`),control.id,'declined native point selection restored');
  assert.equal(await client.evaluate(`document.querySelector('.gcp-mark-image')===window.__dirtyImage&&document.querySelector('.gcp-mark-form').elements.pixelX.value==='12'`),true,'decline retains image/draft');
  await client.evaluate(`document.querySelector('.gcp-mark-form').requestSubmit()`);
  await waitFor(client,"document.querySelector('.gcp-mark-row')?.textContent.includes('x 12, y 14')",'control marking failed');
  const checkpoint=points.find(p=>p.role==='checkpoint');
  await client.evaluate(`(()=>{const select=document.querySelector('.gcp-point-select');select.value=${JSON.stringify(checkpoint.id)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(checkpoint.id)}&&!document.querySelector('.gcp-mark-form')`,'checkpoint selection did not settle');
  await click('[data-action="gcp-open-image"][data-id="synthetic-image"]');
  await waitFor(client,"Boolean(document.querySelector('.gcp-mark-form'))",'checkpoint image missing');
  await client.evaluate(`(()=>{const form=document.querySelector('.gcp-mark-form');form.elements.pixelX.value='22';form.elements.pixelY.value='24';form.requestSubmit();})()`);
  await waitFor(client,"document.querySelectorAll('.gcp-mark-row').length===2",'checkpoint marking failed');
  const provider=processing.upsertProvider({type:'nodeodm',displayName:'Synthetic no-network',endpoint:'http://127.0.0.1:1',enabled:true});
  const solve=()=>processing.createAttempt({taskId:'task-johnson',providerId:provider.id,options:{}});
  if(declaredFrame){
    const attempt=solve();
    assert.match(processing.getAttemptGcpSnapshot(attempt.id).content,/CTRL/);assert.doesNotMatch(processing.getAttemptGcpSnapshot(attempt.id).content,/CHECK/);
    assert.deepEqual(processing.getAttemptGcpCheckpoints(attempt.id).content.points.map(p=>p.externalId),['CHECK']);
  }else{
    const solveState=()=>['processing_attempts','processing_jobs','processing_attempt_gcp_snapshots','processing_attempt_gcp_checkpoints','processing_tasks']
      .map(table=>database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before=solveState();
    assert.throws(solve,{code:'gcp_unsupported_frame'});
    assert.deepEqual(solveState(),before,'refusal must not change processing attempts, jobs, snapshots, checkpoints or task state');
  }
  const discoveries=runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length;
  await new Promise(resolve=>setTimeout(resolve,5200));assert.equal(runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length,discoveries,'five-second polling must not discover sources');
  await click('[data-action="task-return"]');await client.evaluate('history.back()');
  await waitFor(client,"Boolean(document.querySelector('[data-stored-gcp-sources]'))&&new URL(location.href).searchParams.get('panel')==='gcp'",'Back entry missing');
  await until(()=>runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length>discoveries,'Back must discover in a new entry');
  await waitFor(client,"Boolean(document.querySelector('.gcp-import-form'))",'manual fallback form missing');
  await client.evaluate(`(()=>{document.querySelector('.gcp-import-disclosure').open=true;const form=document.querySelector('.gcp-import-form'),transfer=new DataTransfer();transfer.items.add(new File(['point_id,label,latitude,longitude,elevation_m,role\\nMANUAL,Manual,44.5,-89.5,250,control\\n'],'manual.csv',{type:'text/csv'}));form.elements.file.files=transfer.files;form.elements.displayName.value='Manual fallback';form.elements.format.value='generic-csv-v1';form.requestSubmit();})()`);
  await waitFor(client,"Boolean(document.querySelector('dialog[open] .gcp-confirm'))",'manual preview must retain separate confirmation');
  assert.equal(count(),1,'manual preview must not import');
  await client.evaluate(`document.querySelector('dialog[open] .gcp-confirm').click()`);
  await until(()=>count()===2,'manual fallback did not create its set');
  await waitFor(client,"document.querySelector('.gcp-set-select')?.options.length===2",'second set missing');
  await click('[data-action="gcp-open-image"][data-id="synthetic-image"]');
  await waitFor(client,"Boolean(document.querySelector('.gcp-mark-form'))",'dirty set image missing');
  const actualSet=await client.evaluate(`document.querySelector('.gcp-set-select').value`);
  const chooseOther=await client.evaluate(`(()=>{const form=document.querySelector('.gcp-mark-form');form.elements.pixelX.value='31';form.elements.pixelY.value='33';form.dispatchEvent(new Event('input',{bubbles:true}));window.__dirtySetImage=document.querySelector('.gcp-mark-image');const select=document.querySelector('.gcp-set-select');select.focus();return select.selectedIndex===0?'End':'Home';})()`);
  await pressKey(client,chooseOther);
  await waitFor(client,"Boolean(document.querySelector('dialog[open]'))",'dirty set selection must ask');
  await pressKey(client,'Escape');await waitFor(client,"!document.querySelector('dialog[open]')",'decline set dialog');
  assert.equal(await client.evaluate(`document.querySelector('.gcp-set-select').value`),actualSet,'declined native set selection restored');
  assert.equal(await client.evaluate(`document.querySelector('.gcp-mark-image')===window.__dirtySetImage&&document.querySelector('.gcp-mark-form').elements.pixelX.value==='31'`),true);
  const edit='[data-action="gcp-edit-mark"]',cancel='dialog.workspace-decision[open] .row-actions button[type="button"]';
  const activateTrusted=async selector=>{
    await waitFor(client,`Boolean(document.querySelector(${JSON.stringify(selector)}))`,`missing action ${selector}`);
    await client.evaluate(`window.__editClickTrusted=null;document.querySelector(${JSON.stringify(selector)}).addEventListener('click',event=>{window.__editClickTrusted=event.isTrusted;},{once:true})`);
    await click(selector);
    assert.equal(await client.evaluate('window.__editClickTrusted'),true,'Edit/Cancel must use trusted browser input');
  };
  const writesBeforeEdit=runtime.requests.filter(r=>r.method!=='GET'&&r.path.includes('gcp')).length;
  const correspondenceRows=await client.evaluate(`Array.from(document.querySelectorAll('.gcp-mark-row'),row=>row.textContent)`);
  assert.equal(correspondenceRows.length,2,'both saved marks remain available in the task');
  const beforeEdit=await client.evaluate(`(()=>{window.__editForm=document.querySelector('.gcp-mark-form');return {point:document.querySelector('.gcp-point-select').value,src:window.__dirtySetImage.src};})()`);
  await activateTrusted(edit);
  await waitFor(client,`document.querySelector('dialog.workspace-decision[open] h2')?.textContent==='Unsaved image mark'`,'saved-mark Edit must prompt before discarding the draft');
  assert.equal(await client.evaluate(`document.querySelector(${JSON.stringify(cancel)})?.textContent`),'Cancel');
  await activateTrusted(cancel);
  await waitFor(client,"!document.querySelector('dialog.workspace-decision[open]')",'native Edit Cancel closes the dialog');
  assert.deepEqual(await client.evaluate(`(()=>{const form=document.querySelector('.gcp-mark-form'),image=document.querySelector('.gcp-mark-image');return {sameForm:form===window.__editForm,sameImage:image===window.__dirtySetImage,src:image.src,set:document.querySelector('.gcp-set-select').value,point:document.querySelector('.gcp-point-select').value,x:form.elements.pixelX.value,y:form.elements.pixelY.value,rows:Array.from(document.querySelectorAll('.gcp-mark-row'),row=>row.textContent)};})()`),
    {sameForm:true,sameImage:true,src:beforeEdit.src,set:actualSet,point:beforeEdit.point,x:'31',y:'33',rows:correspondenceRows});
  assert.equal(runtime.requests.filter(r=>r.method!=='GET'&&r.path.includes('gcp')).length,writesBeforeEdit,'declined Edit does not mutate GCP data');
  if(declaredFrame){
    const repo=new (require('../server/gcpRepository').GcpRepository)(database);
    const [a,b]=[control,checkpoint].map(point=>repo.listCorrespondences('task-johnson').find(mark=>mark.pointId===point.id));
    const choose=async mark=>{
      await activateTrusted(`${edit}[data-id="${mark.id}"]`);
      await waitFor(client,`Boolean(document.querySelector('dialog.workspace-decision[open]'))`,'discard dialog');
      await activateTrusted('dialog.workspace-decision[open] button[type="submit"]');
      await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(mark.pointId)}&&document.querySelector('.gcp-mark-form')?.elements.pixelX.value==='${mark.pixelX}'`,'Edit selects exact saved mark');
    };
    const save=async (x,y)=>{
      await client.evaluate(`(()=>{const f=document.querySelector('.gcp-mark-form');f.elements.pixelX.value=${x};f.elements.pixelY.value=${y};f.dispatchEvent(new Event('input',{bubbles:true}));const submit=f.onsubmit;f.onsubmit=async e=>{try{await submit(e)}finally{window.__markSettled=true}};window.__markSettled=false;})()`);
      await activateTrusted('.gcp-mark-form button');
    };
    await choose(a);
    let release;runtime.gcpMarkReplyGate=new Promise(resolve=>{release=resolve});
    try{
      await save(51,61);
      await until(()=>!runtime.gcpMarkReplyGate&&repo.getCorrespondence(a.id).pixelX===51,'A committed before its actual response');
      await choose(b);release();
      await waitFor(client,'window.__markSettled','held mark handler completed');
      assert.equal(await client.evaluate(`document.querySelector('.gcp-mark-form').elements.pixelX.value`),String(b.pixelX));
      assert.equal(await client.evaluate(`Array.from(document.querySelectorAll('.gcp-mark-row')).some(row=>row.textContent.includes('x 51, y 61'))`),true);
      await save(31,41);await waitFor(client,'window.__markSettled','B mark handler completed');
      assert.deepEqual(runtime.requests.filter(r=>r.method==='PATCH'&&r.path.includes('/gcp-correspondences/')).slice(-2).map(r=>[r.path,r.body]),[[`/api/v1/gcp-correspondences/${a.id}`,{pixelX:51,pixelY:61}],[`/api/v1/gcp-correspondences/${b.id}`,{pixelX:31,pixelY:41}]]);
      assert.deepEqual([a,b].map(({id})=>{const {pixelX,pixelY}=repo.getCorrespondence(id);return [pixelX,pixelY]}),[[51,61],[31,41]]);
    }finally{release();}
  }
}));
}

async function createBrowserGcpSet(origin,label,role='control'){
 const response=await fetch(`${origin}/api/v1/datasets/dataset-johnson/gcp-sets/import`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify({displayName:label,format:'generic-csv-v1',fileName:`${label}.csv`,content:`point_id,label,latitude,longitude,elevation_m,role\n${label},${label},44.5,-89.5,250,${role}\n`})});
 assert.equal(response.status,201);return response.json();
}
test('GCP stored sources native Include reserves a held write across a set round trip', {timeout:120000}, async t=>withTreeBrowser(t,{name:'gcp-include-roundtrip',storedSources:true},async({client,runtime,origin,database})=>{
  const other=await createBrowserGcpSet(origin,'Other point'),{set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
  const box=`document.querySelector('.gcp-include-checkbox[data-point-id="${point.id}"]')`;
  const otherBox=`document.querySelector('.gcp-include-checkbox[data-point-id="${other.points[0].id}"]')`;
  const writes=()=>runtime.requests.filter(r=>r.method==='PATCH'&&r.path.endsWith('/inclusion'));
  const stored=()=>database.prepare('SELECT included FROM gcp_points WHERE id=?').get(point.id).included;
  const audit=()=>database.prepare("SELECT json_extract(details_json,'$.included') included FROM audit_events WHERE action='gcp.point_inclusion_updated' AND entity_id=? ORDER BY rowid").all(point.id).map(row=>row.included);
  const toggle=async()=>{
    await client.evaluate(`${box}.focus();window.__roundtripTrusted=false;${box}.addEventListener('change',e=>window.__roundtripTrusted=e.isTrusted,{once:true})`);
    await pressKey(client,'Space');assert.equal(await client.evaluate('window.__roundtripTrusted'),true);
  };
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`${box}?.checked===true`,'initial Include point');
  const start=runtime.requests.length,setPath=`/api/v1/gcp-sets/${set.id}`;
  let release;runtime.gcpIncludeDispatchGate=new Promise(resolve=>{release=resolve});
  try{
    await toggle();await until(()=>!runtime.gcpIncludeDispatchGate,'first PATCH held before real endpoint');
    assert.equal(stored(),1);assert.deepEqual(audit(),[]);
    await client.evaluate("document.querySelector('.gcp-set-select').focus()");await pressKey(client,'End');
    await waitFor(client,`${otherBox}?.checked===true`,'other set loaded');
    await client.evaluate("document.querySelector('.gcp-set-select').focus()");await pressKey(client,'Home');
    await waitFor(client,`${box}?.checked===true`,'returned set reads old value');
    assert.equal(await client.evaluate(`${box}.getAttribute('aria-disabled')`),'true');
    await toggle();assert.equal(await client.evaluate(`document.activeElement===${box}&&${box}.checked`),true);
    assert.equal(writes().length,1);assert.equal(stored(),1);assert.deepEqual(audit(),[]);
    release();await waitFor(client,`${box}?.checked===false&&${box}.getAttribute('aria-disabled')==='false'`,'original receipt settled on the current view');
    assert.equal(stored(),0);assert.deepEqual(audit(),[0]);
    assert.deepEqual(runtime.requests.slice(start).filter(r=>r.path===setPath||r.path===writes()[0].path).map(r=>r.method),['PATCH','GET','GET']);
    assert.equal(writes()[0].rawBody,'{"included":false}');
    await toggle();await waitFor(client,`${box}?.checked===true`,'fresh choice following definitive receipt');
    assert.equal(stored(),1);assert.deepEqual(audit(),[0,1]);
    assert.deepEqual(writes().map(r=>[r.path,r.body]),[false,true].map(included=>[`/api/v1/datasets/dataset-johnson/gcp-sets/${set.id}/points/${point.id}/inclusion`,{included}]));
    assert.equal(new Set(writes().map(r=>r.idempotencyKey)).size,2);
  }finally{release();}
}));

for(const inflight of [false,true])test(`GCP stored sources delayed direct Include receipt with ${inflight?'inflight':'applied'} competing read`,{timeout:45000},async t=>withTreeBrowser(t,{name:`gcp-direct-contest-${inflight}`,storedSources:true},async({client,runtime,origin,database})=>{
  const {set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
  const selector=`.gcp-include-checkbox[data-point-id="${point.id}"]`,box=`document.querySelector(${JSON.stringify(selector)})`;
  const setPath=`/api/v1/gcp-sets/${set.id}`,route=`/api/v1/datasets/dataset-johnson/gcp-sets/${set.id}/points/${point.id}/inclusion`;
  const stored=()=>database.prepare('SELECT included FROM gcp_points WHERE id=?').get(point.id).included;
  const audit=()=>database.prepare("SELECT json_extract(details_json,'$.included') included FROM audit_events WHERE action='gcp.point_inclusion_updated' AND entity_id=? ORDER BY rowid").all(point.id).map(row=>row.included);
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`${box}?.checked===true`,'initial point');
  const start=runtime.requests.length,replyStart=runtime.gcpReplies.length;
  const requests=()=>runtime.requests.slice(start).filter(r=>r.path===route||r.path===setPath);
  // The page's own source-list read can land after replyStart; count only this point's Include and set replies.
  const replies=()=>runtime.gcpReplies.slice(replyStart).filter(r=>r.path===route||r.path===setPath);
  let release,releaseRead;
  runtime.gcpIncludeReplyGate=new Promise(resolve=>{release=resolve});
  try{
    await centreOf(client,selector);
    await client.evaluate(`(()=>{const c=${box},change=c.onchange;c.focus();c.onchange=async e=>{window.__directTrusted=e.isTrusted;try{await change(e)}finally{window.__directSettled=true}}})()`);
    await pressKey(client,'Space');
    assert.equal(await client.evaluate('window.__directTrusted'),true);
    await until(()=>!runtime.gcpIncludeReplyGate,'real direct receipt held after commit');
    assert.equal(replies()[0].status,200);assert.equal(JSON.parse(replies()[0].body).point.included,false);
    assert.equal(stored(),0);assert.deepEqual(audit(),[0]);
    const newerKey=crypto.randomUUID();
    const newer=await fetch(`${origin}${route}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':newerKey},body:'{"included":true}'});
    assert.equal(newer.status,200);assert.equal((await newer.json()).point.included,true);
    assert.equal(stored(),1);assert.deepEqual(audit(),[0,1]);
    if(inflight)runtime.gcpCapturedSetGate={path:setPath,promise:new Promise(resolve=>{releaseRead=resolve})};
    await client.evaluate("document.querySelector('.gcp-candidate-form').requestSubmit()");
    await until(()=>replies().some(r=>r.path===setPath),'competing read reached real SQLite');
    assert.equal(JSON.parse(replies().find(r=>r.path===setPath).body).points[0].included,true);
    if(inflight)assert.equal(await client.evaluate(`Boolean(${box})`),false,'marker application is still held');
    else await waitFor(client,`${box}?.checked===true&&${box}.getAttribute('aria-busy')==='true'`,'opposite value painted before receipt delivery');
    assert.deepEqual(requests().map(r=>r.method),['PATCH','PATCH','GET']);
    release();await waitFor(client,'window.__directSettled===true','direct handler completed');
    if(!inflight)assert.equal(await client.evaluate(`${box}.checked`),true,'historical direct receipt must not replace marker paint');
    assert.deepEqual(requests().map(r=>r.method),['PATCH','PATCH','GET','GET'],'contested receipt requires a fresh observation');
    releaseRead?.();
    await waitFor(client,`${box}?.checked===true&&${box}.getAttribute('aria-disabled')==='false'`,'settled value matches SQLite');
    const [first,second]=requests();
    assert.deepEqual([first.path,first.rawBody,second.path,second.rawBody],[route,'{"included":false}',route,'{"included":true}']);
    assert.ok(first.idempotencyKey);assert.notEqual(first.idempotencyKey,newerKey);assert.equal(second.idempotencyKey,newerKey);
    assert.equal(stored(),1);assert.deepEqual(audit(),[0,1]);
  }finally{release();releaseRead?.();}
}));

for(const mobile of [false,true])test(`GCP stored sources compiled Include survives keyboard, failed save and reload: mobile ${mobile}`,{timeout:120000},async t=>withTreeBrowser(t,{name:`gcp-include-${mobile}`,storedSources:true,mobile,width:mobile?390:1280},async({client,runtime,origin,database})=>{
  const old=await createBrowserGcpSet(origin,'Other point','checkpoint'),{set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
  const url=`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`;
  const selector=`.gcp-include-checkbox[data-point-id="${point.id}"]`, element=`document.querySelector(${JSON.stringify(selector)})`;
  const saved=()=>database.prepare('SELECT included FROM gcp_points WHERE id=?').get(point.id).included;
  const writes=()=>runtime.requests.filter(r=>r.method==='PATCH'&&r.path.endsWith('/inclusion'));
  const setPath=`/api/v1/gcp-sets/${set.id}`;
  const reads=()=>runtime.requests.filter(r=>r.method==='GET'&&r.path===setPath).length;
  const settled=(value)=>waitFor(client,`${element}?.checked===${value} && ${element}?.getAttribute('aria-disabled')!=='true'`,'Include did not settle');
  const toggle=async()=>{
    await centreOf(client,selector);
    await client.evaluate(`${element}.focus();window.__nativeInclude=null;${element}.addEventListener('change',e=>window.__nativeInclude=e.isTrusted,{once:true})`);
    await pressKey(client,'Space');
    assert.equal(await client.evaluate('window.__nativeInclude'),true);
  };
  runtime.gcpRenewal=1;
  await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`
    (()=>{const now=Date.now.bind(Date), origin='https://ops.example.test';
    const controller={closed:false,postMessage(message,target){
      if(target!==origin)return;
      if(message.type==='ltds-viewer:workspace-session-expiring')queueMicrotask(()=>window.dispatchEvent(Object.assign(new Event('message'),{source:controller,origin,data:{version:1,type:'ltds-viewer:renew-workspace-session',requestId:message.requestId,grant:'synthetic_browser_renewal_grant_01'}})));
      if(message.type==='ltds-viewer:workspace-session-renewed')window.__renewed=message.expiresAt;
    }};
    Object.defineProperty(window,'opener',{value:controller});
    window.__renewInclude=()=>{const before=JSON.parse(sessionStorage.getItem('ltds-viewer-workspace-session'));Date.now=()=>Date.parse(before.expiresAt)-60000;document.dispatchEvent(new Event('resume'));Date.now=now;return before.expiresAt;};})();`});
  const renew=async()=>{
    const previous=await client.evaluate('window.__renewInclude()');
    await waitFor(client,`window.__renewed && window.__renewed!==${JSON.stringify(previous)}`,'compiled session renewal redeemed and applied');
  };
  await client.command('Page.navigate',{url});
  await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(point.id)}`,'point did not load');
  assert.deepEqual(await client.evaluate(`(()=>{const c=${element};return c&&[c.type,c.checked,c.disabled,c.labels[0].textContent.trim()];})()`),['checkbox',true,false,'Include Synthetic point']);
  await client.evaluate(`document.querySelector('[data-action="gcp-open-image"][data-id="synthetic-image"]').click()`);
  await waitFor(client,"Boolean(document.querySelector('.gcp-mark-form'))",'source image did not load');
  await client.evaluate(`(()=>{const form=document.querySelector('.gcp-mark-form');form.elements.pixelX.value='12';form.elements.pixelY.value='14';form.dispatchEvent(new Event('input',{bubbles:true}));window.__includeForm=form;window.__includeImage=document.querySelector('.gcp-mark-image');const manual=document.querySelector('.gcp-import-form input[type=file]'),files=new DataTransfer();files.items.add(new File(['synthetic'],'unsent.csv'));manual.files=files.files;window.__includeFile=manual;})()`);
  await toggle();await settled(false);assert.equal(saved(),0);
  assert.deepEqual(writes().map(r=>r.body),[{included:false}]);assert.ok(writes()[0].idempotencyKey);
  assert.equal(await client.evaluate(`document.activeElement===${element}&&window.__includeForm===document.querySelector('.gcp-mark-form')&&window.__includeForm.elements.pixelX.value==='12'&&window.__includeImage===document.querySelector('.gcp-mark-image')&&window.__includeFile===document.querySelector('.gcp-import-form input[type=file]')&&window.__includeFile.files[0].name==='unsent.csv'`),true);
  const beforeReject=reads();runtime.gcpRejectIncludeOnce=true;
  await toggle();await settled(false);assert.equal(saved(),0);assert.equal(reads(),beforeReject+1);
  assert.match(await client.evaluate(`document.querySelector('.gcp-include-list [role=alert]:not([hidden])')?.textContent`),/include change was refused/i);
  await client.evaluate(`window.__renewedCheckbox=${element}`);await renew();
  assert.equal(await client.evaluate(`window.__renewedCheckbox===${element}&&document.activeElement===${element}&&window.__includeFile.files[0].name==='unsent.csv'`),true);
  const beforeLost=reads(),beforeWrite=writes().length,beforeRequests=runtime.requests.length;
  let finishLost;runtime.gcpLoseIncludeOnce=true;runtime.gcpIncludeReplyGate=new Promise(resolve=>{finishLost=resolve});
  try{
    await toggle();await until(()=>!runtime.gcpIncludeReplyGate&&saved()===1,'lost-reply write committed');
    await renew();assert.equal(await client.evaluate(`${element}?.getAttribute('aria-busy')`),'true');
    finishLost();await settled(true);assert.equal(saved(),1);assert.equal(reads(),beforeLost+2);assert.equal(writes().length,beforeWrite+2);
    const [original,recovery]=writes().slice(beforeWrite);
    assert.deepEqual([recovery.path,recovery.idempotencyKey,recovery.rawBody],[original.path,original.idempotencyKey,original.rawBody]);
    assert.deepEqual(runtime.requests.slice(beforeRequests).filter(r=>[original.path,setPath].includes(r.path)).map(r=>r.method),['PATCH','GET','PATCH','GET']);
    assert.equal(JSON.parse(runtime.gcpReplies.filter(reply=>reply.path===setPath).at(-1).body).points.find(p=>p.id===point.id).included,true);
    assert.equal(runtime.gcpReplies.filter(reply=>reply.path===original.path).at(-1).replayed,'true');
  }finally{finishLost();}
  assert.match(await client.evaluate(`document.querySelector('.gcp-include-list [role=alert]:not([hidden])')?.textContent`),/original request was recovered/i);
  await toggle();await settled(false);
  await client.command('Page.reload');await settled(false);
  assert.equal(await client.evaluate(`document.querySelector('.gcp-point-select')?.value`),point.id,'excluded point remains selectable');
  await toggle();await settled(true);assert.equal(saved(),1);
  assert.equal(await client.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  if(!mobile){
    let release;runtime.gcpIncludeReplyGate=new Promise(resolve=>{release=resolve});
    try{
      await client.evaluate(`(()=>{window.__includeSettled=false;const checkbox=${element};const original=checkbox.onchange;checkbox.onchange=async function(event){try{return await original.call(this,event)}finally{window.__includeSettled=true}}})()`);
      await toggle();await until(()=>!runtime.gcpIncludeReplyGate&&saved()===0,'inclusion write before held response');
      await client.evaluate(`document.querySelector('.gcp-set-select').focus()`);await pressKey(client,'End');
      const other=`document.querySelector('.gcp-include-checkbox[data-point-id="${old.points[0].id}"]')`;
      await waitFor(client,`${other}?.checked===true`,'replacement set did not settle');
      await client.evaluate(`window.__replacementInclude=${other};${other}.focus()`);
      release();
      await waitFor(client,`window.__includeSettled===true`,'retired acknowledgement did not settle');
      assert.equal(await client.evaluate(`window.__replacementInclude===${other}&&document.activeElement===${other}&&${other}.checked&&!document.querySelector('.gcp-include-list [role=alert]:not([hidden])')`),true);
    }finally{release();}
  }
}));

for(const superseded of [false,true])test(`GCP stored sources compiled Include ${superseded?'superseded refusal':'historical receipt'}`,{timeout:120000},async t=>withTreeBrowser(t,{name:`gcp-include-settlement-${superseded}`,storedSources:true,mobile:superseded,width:superseded?390:1280},async({client,runtime,origin,database})=>{
  const other=await createBrowserGcpSet(origin,'Other point'),{set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
  const selector=`.gcp-include-checkbox[data-point-id="${point.id}"]`,element=`document.querySelector(${JSON.stringify(selector)})`;
  const setPath=`/api/v1/gcp-sets/${set.id}`,route=`/api/v1/datasets/dataset-johnson/gcp-sets/${set.id}/points/${point.id}/inclusion`;
  const stored=()=>database.prepare('SELECT included FROM gcp_points WHERE id=?').get(point.id).included;
  const audit=()=>database.prepare("SELECT json_extract(details_json,'$.included') included FROM audit_events WHERE action='gcp.point_inclusion_updated' AND entity_id=? ORDER BY rowid").all(point.id).map(row=>row.included);
  const settled=value=>waitFor(client,`${element}?.checked===${value}&&${element}.getAttribute('aria-disabled')==='false'`,'Include current value did not settle');
  const toggle=async()=>{
    await centreOf(client,selector);
    await client.evaluate(`${element}.focus();window.__settlementTrusted=false;${element}.addEventListener('change',e=>window.__settlementTrusted=e.isTrusted,{once:true})`);
    await pressKey(client,'Space');assert.equal(await client.evaluate('window.__settlementTrusted'),true);
  };
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await settled(true);
  const start=runtime.requests.length,replyStart=runtime.gcpReplies.length;
  const requests=()=>runtime.requests.slice(start).filter(r=>r.path===route||r.path===setPath);
  const replies=()=>runtime.gcpReplies.slice(replyStart).filter(r=>r.path===route||r.path===setPath);
  const writes=()=>requests().filter(r=>r.method==='PATCH');
  let release;runtime.gcpIncludeReplyGate=new Promise(resolve=>{release=resolve});
  if(superseded)database.exec(`CREATE TEMP TRIGGER browser_include_fault BEFORE UPDATE ON main.admin_idempotency
    WHEN NEW.response_status=200 AND NEW.path LIKE '%/inclusion' BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END`);
  try{
    await toggle();await until(()=>!runtime.gcpIncludeReplyGate,'original real response reached gate');
    assert.equal(replies().find(r=>r.path===route).status,superseded?503:200);
    assert.equal(stored(),superseded?1:0);assert.deepEqual(audit(),superseded?[]:[0]);
    if(superseded)database.exec('DROP TRIGGER temp.browser_include_fault');
    const newerKey=crypto.randomUUID();
    const newer=await fetch(`${origin}${route}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':newerKey},body:JSON.stringify({included:true})});
    assert.equal(newer.status,200);assert.equal((await newer.json()).point.included,true);assert.equal(stored(),1);
    assert.equal(await client.evaluate(`${element}.getAttribute('aria-disabled')`),'true');
    runtime.gcpLoseIncludeOnce=true;release();
    await until(()=>replies().filter(r=>r.path===route).length===3,'same-key recovery reached real router');
    const [original,newerWrite,recovery]=writes();
    assert.ok(original.idempotencyKey);assert.equal(newerWrite.idempotencyKey,newerKey);assert.notEqual(newerKey,original.idempotencyKey);
    assert.deepEqual([recovery.idempotencyKey,recovery.rawBody],[original.idempotencyKey,original.rawBody]);
    const receipt=replies().filter(r=>r.path===route).at(-1);
    if(superseded){assert.equal(receipt.status,409);assert.equal(JSON.parse(receipt.body).code,'gcp_inclusion_superseded');}
    else{assert.equal(receipt.status,200);assert.equal(receipt.replayed,'true');assert.equal(JSON.parse(receipt.body).point.included,false);}
    await settled(true);
    assert.deepEqual(requests().map(r=>r.method),['PATCH','PATCH','GET','PATCH','GET']);
    assert.deepEqual(replies().filter(r=>r.path===setPath).map(r=>JSON.parse(r.body).points.find(p=>p.id===point.id).included),[true,true]);
    assert.deepEqual(audit(),superseded?[1]:[0,1]);assert.equal(stored(),1);
    assert.equal(await client.evaluate(`document.activeElement===${element}`),true);
    if(!superseded){
      const followupKey=crypto.randomUUID();
      const followup=await fetch(`${origin}${route}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':followupKey},body:'{"included":false}'});
      assert.equal(followup.status,200);assert.equal((await followup.json()).point.included,false);
      await client.evaluate("document.querySelector('.gcp-candidate-form').requestSubmit()");await settled(false);
      assert.doesNotMatch(await client.evaluate(`${element}.closest('div').querySelector('[role=alert]').textContent`),/(?:currently|still) (?:included|excluded)/i);
      assert.deepEqual(requests().slice(-2).map(r=>r.method),['PATCH','GET']);
      assert.equal(stored(),0);assert.deepEqual(audit(),[0,1,0]);
      const restore=await fetch(`${origin}${route}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:'{"included":true}'});
      assert.equal(restore.status,200);assert.equal((await restore.json()).point.included,true);
      await client.evaluate("document.querySelector('.gcp-candidate-form').requestSubmit()");await settled(true);
    }
    if(superseded){
      assert.match(await client.evaluate(`${element}.closest('div').querySelector('[role=alert]').textContent`),/not applied.*superseded/i);
      const select='document.querySelector(".gcp-set-select")';
      const away=await client.evaluate(`${select}.focus();${select}.selectedIndex===0?'End':'Home'`);
      await pressKey(client,away);
      await waitFor(client,`Boolean(document.querySelector('.gcp-include-checkbox[data-point-id="${other.points[0].id}"]'))`,'other set loaded');
      await client.evaluate(`${select}.focus()`);await pressKey(client,away==='End'?'Home':'End');await settled(true);
    }
    const beforeToggle=writes().length;
    assert.equal(beforeToggle,superseded?3:5,'only explicit writes and exact replay');
    await toggle();await settled(false);
    assert.equal(writes().length,beforeToggle+1);assert.notEqual(writes().at(-1).idempotencyKey,original.idempotencyKey);
    assert.deepEqual(writes().at(-1).body,{included:false});assert.equal(stored(),0);assert.deepEqual(audit(),superseded?[1,0]:[0,1,0,1,0]);
  }finally{release();database.exec('DROP TRIGGER IF EXISTS temp.browser_include_fault');}
}));

for(const mode of ['late refusal','replacement uncertainty','newer marker observation','ambiguous replay','unknown 409'])test(`GCP stored sources compiled Include ordering: ${mode}`,{timeout:45000},async t=>withTreeBrowser(t,{name:`gcp-order-${mode}`,storedSources:true,mobile:mode==='late refusal',width:mode==='late refusal'?390:1280},async({client,runtime,origin,database})=>{
  const other=await createBrowserGcpSet(origin,'Other point'),{set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
  const selector=`.gcp-include-checkbox[data-point-id="${point.id}"]`,box=`document.querySelector(${JSON.stringify(selector)})`;
  const message=`${box}.closest('div').querySelector('[role=alert]')`;
  const route=`/api/v1/datasets/dataset-johnson/gcp-sets/${set.id}/points/${point.id}/inclusion`,setPath=`/api/v1/gcp-sets/${set.id}`;
  const newerKey=crypto.randomUUID(),writes=()=>runtime.requests.filter(r=>r.path===route&&r.idempotencyKey!==newerKey);
  const replies=()=>runtime.gcpReplies.filter(r=>r.path===route);
  const stored=()=>database.prepare('SELECT included FROM gcp_points WHERE id=?').get(point.id).included;
  const update=async included=>{
    const response=await fetch(`${origin}${route}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':newerKey},body:JSON.stringify({included})});
    assert.equal(response.status,200);assert.equal((await response.json()).point.included,included);
  };
  const toggle=async()=>{
    await centreOf(client,selector);
    await client.evaluate(`${box}.focus();window.__includeTrusted=false;${box}.addEventListener('change',e=>window.__includeTrusted=e.isTrusted,{once:true})`);
    await pressKey(client,'Space');assert.equal(await client.evaluate('window.__includeTrusted'),true);
  };
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`${box}?.checked===true`,'initial point');
  await client.evaluate(`(()=>{const c=${box},change=c.onchange;c.onchange=async e=>{try{await change(e)}finally{window.__orderingSettled=true}}})()`);
  const abortOriginal=mode!=='newer marker observation';
  if(abortOriginal)database.exec(`CREATE TEMP TRIGGER browser_include_order_fault BEFORE UPDATE ON main.admin_idempotency
    WHEN NEW.response_status=200 AND NEW.path LIKE '%/inclusion' BEGIN SELECT RAISE(ABORT,'synthetic receipt failure'); END`);
  let original,replay,captured;
  runtime.gcpIncludeReplyGate=new Promise(resolve=>{original=resolve});
  try{
    await toggle();await until(()=>!runtime.gcpIncludeReplyGate,'original arrived at response gate');
    assert.equal(replies()[0].status,abortOriginal?503:200);assert.equal(stored(),abortOriginal?1:0);
    database.exec('DROP TRIGGER IF EXISTS temp.browser_include_order_fault');
    if(abortOriginal)runtime.gcpIncludeDispatchGate=new Promise(resolve=>{replay=resolve});
    else runtime.gcpIncludeReplyGate=new Promise(resolve=>{replay=resolve});
    runtime.gcpLoseIncludeOnce=true;original();
    await until(()=>abortOriginal?!runtime.gcpIncludeDispatchGate:!runtime.gcpIncludeReplyGate,'same-key replay held');
    const [first,recovery]=writes();
    assert.ok(first.idempotencyKey);assert.deepEqual([recovery.idempotencyKey,recovery.rawBody],[first.idempotencyKey,first.rawBody]);
    assert.deepEqual(first.body,{included:false});
    const observed=()=>JSON.parse(runtime.gcpReplies.filter(r=>r.path===setPath).at(-1).body).points.find(p=>p.id===point.id).included;
    assert.equal(observed(),abortOriginal,'first observation is before the replay');
    if(mode==='ambiguous replay'||mode==='unknown 409'){
      if(mode==='ambiguous replay')runtime.gcpLoseIncludeOnce=true;
      else assert.equal(database.prepare('UPDATE admin_idempotency SET response_json=NULL WHERE idempotency_key=? AND response_status IS NULL').run(first.idempotencyKey).changes,1);
      replay();await waitFor(client,'window.__orderingSettled===true','ambiguous replay settled locally');
      const committed=mode==='ambiguous replay';
      assert.equal(replies().at(-1).status,committed?200:409);
      if(!committed)assert.equal(JSON.parse(replies().at(-1).body).code,'idempotency_in_progress');
      assert.equal(stored(),committed?0:1);
      assert.deepEqual(database.prepare("SELECT json_extract(details_json,'$.included') included FROM audit_events WHERE action='gcp.point_inclusion_updated' AND entity_id=?").all(point.id).map(row=>row.included),committed?[0]:[]);
      assert.deepEqual(runtime.requests.filter(r=>r.path===route).map(r=>[r.path,r.idempotencyKey,r.rawBody]),Array.from({length:2},()=>[route,first.idempotencyKey,'{"included":false}']));
      assert.match(await client.evaluate(`${message}.textContent`),/unconfirmed.*blocked/i);
      assert.doesNotMatch(await client.evaluate(`${message}.textContent`),/(?:currently|still) (?:included|excluded)/i);
      assert.equal(await client.evaluate(`${box}.indeterminate&&${box}.checked`),true,'pre-replay value is only a last observation');
      await client.evaluate("document.querySelector('.gcp-candidate-form').requestSubmit()");
      await waitFor(client,`${box}?.indeterminate&&${box}.checked===${!committed}`,'valid marker read cannot settle an unknown write');
      await toggle();assert.equal(writes().length,2);assert.equal(stored(),committed?0:1);
      return;
    }else if(mode==='late refusal'){
      await update(false);assert.equal(stored(),0);
      replay();
    }else if(mode==='replacement uncertainty'){
      const select=`document.querySelector('.gcp-set-select')`;
      const away=await client.evaluate(`${select}.focus();${select}.selectedIndex===0?'End':'Home'`);
      await pressKey(client,away);
      await waitFor(client,`Boolean(document.querySelector('.gcp-include-checkbox[data-point-id="${other.points[0].id}"]'))`,'set B mounted');
      assert.equal(await client.evaluate("Boolean(document.querySelector('.gcp-include-list [role=alert]:not([hidden])'))"),false);
      await client.evaluate(`${select}.focus()`);await pressKey(client,away==='End'?'Home':'End');
      await waitFor(client,`${box}?.checked===true&&${box}.getAttribute('aria-disabled')==='true'`,'successor A locked at old value');
      runtime.gcpFailMarkerReadOnce=true;replay();
    }else{
      runtime.gcpCapturedSetGate={path:setPath,promise:new Promise(resolve=>{captured=resolve;})};
      replay();await until(()=>!runtime.gcpCapturedSetGate,'post-receipt GET captured old value');
      assert.equal(observed(),false);
      await update(true);
      await client.evaluate("document.querySelector('.gcp-candidate-form').requestSubmit()");
      await waitFor(client,`${box}?.checked===true&&${box}.getAttribute('aria-disabled')==='true'`,'newer marker refresh applied');
      assert.equal(observed(),true);captured();
    }
    await waitFor(client,'window.__orderingSettled===true','original Include lifecycle settled');
    assert.equal(await client.evaluate(`${box}.getAttribute('aria-disabled')`),'false');assert.equal(writes().length,2);
    if(mode==='late refusal'){
      const refusal=replies().at(-1);assert.equal(refusal.status,409);assert.equal(JSON.parse(refusal.body).code,'gcp_inclusion_superseded');
      assert.match(await client.evaluate(`${message}.textContent`),/not applied.*superseded/i);
      assert.equal(await client.evaluate(`${box}.checked`),false,'checkbox must reflect the post-refusal observation');
      assert.equal(observed(),false);
      await toggle();await waitFor(client,`${box}?.checked===true`,'new user choice acknowledged');
      assert.equal(writes().length,3);assert.notEqual(writes()[2].idempotencyKey,first.idempotencyKey);
      assert.deepEqual(writes()[2].body,{included:true});assert.equal(stored(),1);
    }else if(mode==='replacement uncertainty'){
      assert.equal(replies().at(-1).status,200);assert.equal(stored(),0);assert.equal(runtime.gcpFailMarkerReadOnce,false);
      assert.equal(await client.evaluate(`${message}.hidden`),false,'the successor must show uncertainty');
      assert.match(await client.evaluate(`${message}.textContent`),/current.*could not be verified/i);
      await client.evaluate("document.querySelector('.gcp-candidate-form').requestSubmit()");
      await waitFor(client,`${box}?.checked===false&&${message}.hidden`,'a later observation clears the scoped warning');
      assert.equal(writes().length,2);assert.equal(stored(),0);
    }else{
      assert.equal(stored(),1);assert.equal(await client.evaluate(`${box}.checked`),true,'older Include GET must not replace the marker refresh');
      assert.doesNotMatch(await client.evaluate(`${message}.textContent`),/currently excluded/i);
    }
    assert.equal(await client.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
  }finally{original();replay?.();captured?.();database.exec('DROP TRIGGER IF EXISTS temp.browser_include_order_fault');}
}));

test('GCP stored sources compiled Include grant revoked before dispatch',{timeout:45000},async t=>withTreeBrowser(t,{name:'gcp-include-grant-revoked',storedSources:true},async({client,runtime,origin,database})=>{
  const {set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
  const selector=`.gcp-include-checkbox[data-point-id="${point.id}"]`,box=`document.querySelector(${JSON.stringify(selector)})`;
  const route=`/api/v1/datasets/dataset-johnson/gcp-sets/${set.id}/points/${point.id}/inclusion`,setPath=`/api/v1/gcp-sets/${set.id}`;
  const requests=()=>runtime.requests.filter(r=>r.path===route||r.path===setPath);
  const stored=()=>database.prepare('SELECT included FROM gcp_points WHERE id=?').get(point.id).included;
  const audit=()=>database.prepare("SELECT json_extract(details_json,'$.included') included FROM audit_events WHERE action='gcp.point_inclusion_updated' AND entity_id=? ORDER BY rowid").all(point.id).map(row=>row.included);
  runtime.gcpRenewal=1;
  await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
    const now=Date.now, origin='https://ops.example.test';
    const controller={closed:false,postMessage(message,target){
      if(target!==origin)return;
      if(message.type==='ltds-viewer:workspace-session-expiring'){Date.now=now;window.__grantRequest=message.requestId;}
      if(message.type==='ltds-viewer:workspace-session-renewed')window.__includeGrantRenewed=true;
    }};
    Object.defineProperty(window,'opener',{value:controller});
    window.__includeGrantClock=offset=>{const expiry=Date.parse(JSON.parse(sessionStorage.getItem('ltds-viewer-workspace-session')).expiresAt);Date.now=()=>expiry+offset;};
    window.__deliverIncludeGrant=()=>window.dispatchEvent(Object.assign(new Event('message'),{source:controller,origin,data:{version:1,type:'ltds-viewer:renew-workspace-session',requestId:window.__grantRequest,grant:'synthetic_browser_renewal_grant_01'}}));
  })()`});
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`${box}?.checked===true`,'initial Include point');
  const start=requests().length;
  await centreOf(client,selector);
  await client.evaluate(`(()=>{const c=${box},change=c.onchange;c.focus();c.onchange=async e=>{window.__grantTrusted=e.isTrusted;try{await change(e)}finally{window.__grantSettled=true}};window.__includeGrantClock(1);})()`);
  await pressKey(client,'Space');assert.equal(await client.evaluate('window.__grantTrusted'),true);
  await waitFor(client,'Boolean(window.__grantRequest)','renewal requested before protected dispatch');
  assert.deepEqual(requests().slice(start).map(r=>r.method),[]);
  runtime.permissions=[...new Set([...TREE_PERMISSIONS,'viewer.gcp.read'])];
  await client.evaluate('window.__deliverIncludeGrant()');
  await waitFor(client,'window.__includeGrantRenewed===true','replacement grant installed');
  const settledStart=requests().length;
  await waitFor(client,'window.__grantSettled===true','retired operation settled');
  await waitFor(client,`${box}?.checked===true&&${box}.disabled&&${box}.getAttribute('aria-busy')==='false'`,'retired operation does not change new grant markers');
  assert.equal(await client.evaluate(`Boolean(${box}.closest('div').querySelector('[role=alert]:not([hidden])'))`),false);
  assert.ok(requests().slice(settledStart).every(r=>r.method==='GET'),'retired operation does not dispatch recovery');
  assert.deepEqual(requests().slice(start).filter(r=>r.method==='PATCH'),[]);
  assert.equal(stored(),1);assert.deepEqual(audit(),[]);
}));

for(const mode of ['grant replaced while in flight','grant replaced while in flight (read-only)','direct success','marker before sample','marker after sample','cached audit refusal','changed grant lost reply','combined refusal unchanged grant','combined refusal changed grant'])test(`GCP stored sources compiled ${mode.startsWith('grant replaced')?`Include ${mode}`:`baseline: ${mode}`}`,{timeout:45000},async t=>{
  assert.ok(browserPath(),'compiled baseline requires Chromium');
  const readOnly=mode.endsWith('(read-only)'),mobile=readOnly||mode==='cached audit refusal';
  const combined=mode.startsWith('combined'),changed=mode==='combined refusal changed grant';
  const retiredSuccess=mode.startsWith('grant replaced'),realGrant=combined||retiredSuccess;
  const controllerOrigin=realGrant?require('../server/config').config.opsBaseUrl:'https://ops.example.test';
  await withTreeBrowser(t,{name:`gcp-baseline-${mode}`,storedSources:true,mobile,width:mobile?390:1280,sessionControllerOrigin:realGrant?controllerOrigin:undefined},async({client,runtime,origin,database,processing})=>{
    const {set,points:[point]}=await createBrowserGcpSet(origin,'Synthetic point');
    const selector=`.gcp-include-checkbox[data-point-id="${point.id}"]`,box=`document.querySelector(${JSON.stringify(selector)})`;
    const setPath=`/api/v1/gcp-sets/${set.id}`,route=`/api/v1/datasets/dataset-johnson/gcp-sets/${set.id}/points/${point.id}/inclusion`;
    const pointRow=database.prepare('SELECT included FROM gcp_points WHERE id=?');
    const auditRows=database.prepare("SELECT json_extract(details_json,'$.included') included FROM audit_events WHERE action='gcp.point_inclusion_updated' AND entity_id=? ORDER BY rowid");
    const state=()=>({stored:pointRow.get(point.id).included,audit:auditRows.all(point.id).map(row=>row.included)});
    const receipt=key=>database.prepare('SELECT method,path,request_hash,response_status,response_json FROM admin_idempotency WHERE idempotency_key=?').get(key);
    const update=async (key,included)=>{
      const response=await fetch(`${origin}${route}`,{method:'PATCH',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':key},body:JSON.stringify({included}),signal:AbortSignal.timeout(8000)});
      assert.equal(response.status,200);assert.equal((await response.json()).point.included,included);
    };
    const reverse=mode==='marker after sample',grant=mode==='changed grant lost reply',refusal=combined||mode==='cached audit refusal';
    if(reverse)await update(crypto.randomUUID(),false);
    const sessionHash=()=>require('../server/auth').hashToken(token);
    if(realGrant)runtime.realGcpSession=true;
    if(grant||changed||retiredSuccess){
      if(grant)runtime.gcpRenewal=1;
      await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`(()=>{
        const now=Date.now,origin=${JSON.stringify(controllerOrigin)};
        const controller={closed:false,postMessage(message,target){
          if(target!==origin)return;
          if(message.type==='ltds-viewer:workspace-session-expiring'){Date.now=now;window.__baselineGrantRequest=message.requestId;}
          if(message.type==='ltds-viewer:workspace-session-renewed')window.__baselineGrantRenewed=true;
        }};
        Object.defineProperty(window,'opener',{value:controller});
        window.__baselineRenew=()=>{
          const expiry=Date.parse(JSON.parse(sessionStorage.getItem('ltds-viewer-workspace-session')).expiresAt);
          Date.now=()=>expiry-60000;document.dispatchEvent(new Event('resume'));
        };
        window.__baselineDeliverGrant=(grant='synthetic_browser_renewal_grant_01')=>window.dispatchEvent(Object.assign(new Event('message'),{source:controller,origin,data:{version:1,type:'ltds-viewer:renew-workspace-session',requestId:window.__baselineGrantRequest,grant}}));
      })()`});
    }
    await client.command('Network.enable');
    // Prevent Chromium's HTTP cache from serializing overlapping same-URL GETs.
    await client.command('Network.setCacheDisabled',{cacheDisabled:true});
    await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
    await waitFor(client,`${box}?.checked===${!reverse}&&!document.querySelector('[data-gcp-read-status]')`,'initial compiled point');
    const browserStart=client.events.length,trace=[],requests=[],releases=[];
    const note=(phase,detail={})=>trace.push({phase,...detail,...state()});
    runtime.gcpBaselineTrace=request=>{
      if(request.path!==setPath&&request.path!==route)return;
      const id=requests.push(request);
      note('proxy-received',{id,request});
      return (phase,detail)=>note(phase,{id,...detail});
    };
    const event=(id,phase)=>trace.find(entry=>entry.id===id&&entry.phase===phase);
    const seen=(id,phase)=>until(()=>event(id,phase),`inconclusive: request ${id} never reached ${phase}`,7500);
    const read=async(id,value)=>{
      const entry=await seen(id,'upstream-captured');
      assert.equal(entry.path,setPath);assert.equal(entry.status,200);
      assert.equal(JSON.parse(entry.body).points.find(p=>p.id===point.id).included,value,'actual router sample');
      assert.equal(entry.stored,Number(value),'point state at captured sample');
      return entry;
    };
    const gate=(name,captured=false)=>{
      let release;const promise=new Promise(resolve=>{release=resolve;});releases.push(release);
      runtime[name]=captured?{path:setPath,promise}:promise;return release;
    };
    const assertWrites=expected=>{
      assert.ok(expected.every(([key])=>/^[A-Za-z0-9._:-]{8,128}$/.test(key??'')));
      assert.deepEqual(requests.filter(r=>r.path===route).map(r=>[r.method,r.path,r.query,r.idempotencyKey,r.rawBody]),
        expected.map(([key,included])=>['PATCH',route,'',key,JSON.stringify({included})]));
    };
    const focus=async target=>{
      await centreOf(client,target);
      assert.equal(await client.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(target)}),r=e.getBoundingClientRect(),v=visualViewport;
        e.focus({preventScroll:true});return document.activeElement===e&&r.left>=v.offsetLeft&&r.right<=v.offsetLeft+v.width&&r.top>=v.offsetTop&&r.bottom<=v.offsetTop+v.height&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})()`),true,'native control focused, bounded and hit-testable');
    };
    const toggle=async()=>{
      await focus(selector);
      await client.evaluate(`${box}.addEventListener('change',e=>window.__baselineTrusted=e.isTrusted,{once:true});window.__baselineTrusted=null;`);
      await pressKey(client,'Space');assert.equal(await client.evaluate('window.__baselineTrusted'),true);
    };
    let refreshSequence=0;
    const refresh=async()=>{
      const button='.gcp-candidate-form button';await focus(button);
      const sequence=++refreshSequence;
      await client.evaluate(`(()=>{const form=document.querySelector('.gcp-candidate-form'),submit=form.onsubmit;
        window.__baselineSubmit=null;form.addEventListener('submit',e=>window.__baselineSubmit=e.isTrusted,{once:true});
        form.onsubmit=async e=>{try{await submit(e)}finally{window.__baselineMarkerSettled=${sequence}}};})()`);
      await pressKey(client,'Enter');assert.equal(await client.evaluate('window.__baselineSubmit'),true);
      return ()=>waitFor(client,`window.__baselineMarkerSettled===${sequence}`,'marker handler completed');
    };
    const visible=async phase=>{
      const dom=await client.evaluate(`(()=>{const c=${box},a=c?.closest('div').querySelector('[role=alert]');
        return c?{checked:c.checked,mixed:c.indeterminate,disabled:c.disabled,locked:c.getAttribute('aria-disabled'),busy:c.getAttribute('aria-busy'),focused:document.activeElement===c,warning:a?.textContent,warningVisible:Boolean(a?.getClientRects().length&&!a.hidden)}:null;})()`);
      note(phase,{dom});
      t.diagnostic(JSON.stringify({mode,phase,dom,...state()}));
      return dom;
    };
    const qualified=dom=>dom.warningVisible&&/current.*could not be verified|uncertain|last observed|unconfirmed/i.test(dom.warning);
    const settled=()=>waitFor(client,'window.__baselineSettled===true','original Include handler completed');
    const painted=()=>waitFor(client,`Boolean(${box})&&!document.querySelector('[data-gcp-read-status]')`,'marker DOM applied');
    const browserWrites=()=>client.events.slice(browserStart).filter(e=>e.method==='Network.requestWillBeSent').flatMap(({params:{request}})=>{
      const url=new URL(request.url);
      return request.method==='PATCH'&&url.pathname===route?[[url.pathname+url.search,Object.entries(request.headers).find(([name])=>name.toLowerCase()==='idempotency-key')?.[1],request.postData]]:[];
    });
    const replaceGrant=async()=>{
      const before=processing.getAdminSessionByHash(sessionHash());
      const permissions=before.permissions.filter(p=>p!==(readOnly?'viewer.gcp.write':'viewer.processing.publish'));
      assert.notDeepEqual(permissions,before.permissions);
      const expiresAt=new Date(Date.now()+60_000).toISOString(),authorizationExpiresAt=new Date(Date.now()+3600_000).toISOString();
      const renewal=processing.createAdminGrant({controllerOrigin,targetSessionId:before.id,subject:before.subject,permissions,displayUnits:before.displayUnits,expiresAt,authorizationExpiresAt});
      await client.evaluate('window.__baselineRenew()');
      await waitFor(client,'Boolean(window.__baselineGrantRequest)','real grant requested');
      const start=client.events.length;
      await client.evaluate(`window.__baselineDeliverGrant(${JSON.stringify(renewal.token)})`);
      await waitFor(client,'window.__baselineGrantRenewed===true','real replacement grant installed');
      const redeemPath='/api/v1/admin-sessions/redeem';
      assert.ok(client.events.slice(start).some(e=>e.method==='Network.responseReceived'&&new URL(e.params.response.url).pathname===redeemPath&&e.params.response.status===200));
      const after=processing.getAdminSessionByHash(sessionHash());
      assert.deepEqual([after.id,after.subject,after.permissions],[before.id,before.subject,permissions]);
      assert.ok(after.permissions.includes('viewer.gcp.read'));
      assert.equal(after.permissions.includes('viewer.gcp.write'),!readOnly);
      const replayGrant=await fetch(`${origin}${redeemPath}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify({grant:renewal.token}),signal:AbortSignal.timeout(8000)});
      assert.equal(replayGrant.status,410);assert.equal((await replayGrant.json()).code,'grant_unavailable');
      await waitFor(client,`${box}&&${box}!==window.__baselineOriginal&&${box}.disabled===${readOnly}&&${box}.getAttribute('aria-busy')==='true'&&!document.querySelector('[data-gcp-read-status]')`,'eligible replacement mounted with unresolved Include');
    };
    try{
      await client.evaluate(`(()=>{const c=${box},change=c.onchange;window.__baselineOriginal=c;c.onchange=async e=>{try{await change(e)}finally{window.__baselineSettled=true}};})()`);
      if(refusal)database.exec(`CREATE TEMP TRIGGER browser_baseline_audit_fault BEFORE INSERT ON main.audit_events
        WHEN NEW.action='gcp.point_inclusion_updated' AND NEW.entity_id='${point.id}'
        BEGIN SELECT RAISE(ABORT,'synthetic audit insert failure'); END`);
      const release=gate('gcpIncludeReplyGate');
      await toggle();
      await seen(1,'held-after-capture');
      const original=event(1,'upstream-captured'),key=requests[0].idempotencyKey;
      assertWrites([[key,reverse]]);
      assert.equal(original.status,refusal?400:200);
      assert.deepEqual(state(),refusal?{stored:1,audit:[]}:{stored:Number(reverse),audit:reverse?[0,1]:[0]});
      assert.equal(event(1,'sent'),undefined);
      const durable=receipt(key);
      assert.deepEqual({...durable},{method:'PATCH',path:route,request_hash:createHash('sha256').update(`PATCH\n${route}\n${requests[0].rawBody}`).digest('hex'),response_status:original.status,response_json:original.body});
      note('original durable receipt',{durable});

      if(retiredSuccess){
        assert.deepEqual([JSON.parse(original.body).point.id,JSON.parse(original.body).point.included],[point.id,false]);
        await replaceGrant();
        const marker=requests.length+1,markerDone=await refresh();
        await read(marker,false);await markerDone();await painted();
        const held=await visible('replacement marker sampled while receipt held');
        assert.deepEqual([held.checked,held.locked,held.busy],[false,'true','true']);
        assert.equal(event(1,'sent'),undefined);
        if(readOnly){
          assert.equal(held.disabled,true);
          await client.evaluate(`window.__heldReadonlyInclude=${box}`);
          // Change only the synthetic durable value, with no additional API write or key.
          assert.equal(database.prepare('UPDATE gcp_points SET included=1 WHERE id=?').run(point.id).changes,1);
          assert.deepEqual(state(),{stored:1,audit:[0]});
          release();await settled();
          const dom=await visible('retired successful Include settled in read-only replacement');
          assert.equal(event(1,'sent').status,200);
          assert.equal(await client.evaluate(`${box}===window.__heldReadonlyInclude`),true,'settlement repaints the existing node');
          assert.deepEqual(requests.map(r=>[r.method,r.path]),[['PATCH',route],['GET',setPath]],'no retired-grant traffic');
          assert.deepEqual(state(),{stored:1,audit:[0]});
          assert.deepEqual(receipt(key),durable);
          assertWrites([[key,false]]);
          assert.equal(dom.busy,'false','PRODUCT: settled receipt clears busy on the mounted read-only replacement');
          assert.deepEqual([dom.checked,dom.disabled,dom.locked,dom.mixed],[false,true,'false',false]);
          assert.equal(dom.warningVisible,true);
          assert.equal(dom.warning,'The current Include setting could not be verified.','only the scoped warning is public');
          const fresh=requests.length+1,freshDone=await refresh();
          await read(fresh,true);await freshDone();await painted();
          const later=await visible('fresh read-only marker settled');
          assert.deepEqual([later.checked,later.disabled,later.locked,later.busy,later.warningVisible,later.warning],[true,true,'false','false',false,'']);
          assert.deepEqual(requests.map(r=>[r.method,r.path]),[['PATCH',route],['GET',setPath],['GET',setPath]]);
          assertWrites([[key,false]]);
          assert.deepEqual(browserWrites(),[[route,key,'{"included":false}']]);
          assert.deepEqual(state(),{stored:1,audit:[0]});
          assert.deepEqual(receipt(key),durable);
          return;
        }
        const otherKey=crypto.randomUUID();assert.notEqual(otherKey,key);
        await update(otherKey,true);note('intervening Include write acknowledged');
        assert.deepEqual(state(),{stored:1,audit:[0,1]});
        const beforeSettlement=requests.length;
        release();await settled();
        const dom=await visible('retired successful Include settled');
        assert.equal(event(1,'sent').status,200);
        assert.equal(requests.length,beforeSettlement,'retired receipt does not dispatch scoped traffic');
        assert.deepEqual(receipt(key),durable);
        assert.deepEqual(state(),{stored:1,audit:[0,1]});
        assert.deepEqual([dom.checked,dom.disabled,dom.locked,dom.busy,dom.mixed],[false,false,'false','false',false]);
        assertWrites([[key,false],[otherKey,true]]);
        assert.deepEqual(browserWrites(),[[route,key,'{"included":false}']]);
        assert.equal(dom.warningVisible,true,'PRODUCT: retired terminal success must visibly qualify the held sample');
        assert.equal(dom.warning,'The current Include setting could not be verified.','only the scoped warning is public');
        const fresh=requests.length+1,freshDone=await refresh();
        await read(fresh,true);await freshDone();await painted();
        const later=await visible('fresh current-grant marker settled');
        assert.deepEqual([later.checked,later.warningVisible,later.locked],[true,false,'false']);
        assert.equal(requests.length,fresh);
        assertWrites([[key,false],[otherKey,true]]);
        assert.deepEqual(browserWrites(),[[route,key,'{"included":false}']]);
        assert.deepEqual(state(),{stored:1,audit:[0,1]});
        assert.deepEqual(receipt(key),durable);
      }else if(mode==='direct success'){
        release();await settled();
        const dom=await visible('direct settled');
        assert.deepEqual(requests.map(r=>r.method),['PATCH']);
        assert.deepEqual(state(),{stored:0,audit:[0]});
        assert.deepEqual(dom,{checked:false,mixed:false,disabled:false,locked:'false',busy:'false',focused:true,warning:'',warningVisible:false});
      }else if(combined){
        assert.equal(JSON.parse(original.body).code,'ERR_SQLITE_ERROR');
        database.exec('DROP TRIGGER temp.browser_baseline_audit_fault');
        const replay=gate('gcpIncludeReplyGate');
        runtime.gcpLoseIncludeOnce=true;release();
        await seen(3,'held-after-capture');await read(2,true);
        const cached=event(3,'upstream-captured');
        assert.deepEqual([cached.status,cached.replayed,cached.body],[400,'true',original.body]);
        assert.equal(event(1,'reply-lost').body,'{"point":');
        assert.equal(event(3,'sent'),undefined);
        assertWrites([[key,false],[key,false]]);
        assert.deepEqual(state(),{stored:1,audit:[]});
        if(changed){
          await replaceGrant();
          const markerDone=await refresh();
          await read(4,true);
          await markerDone();await painted();
        }
        const beforeWrite=await visible('combined pre-settlement true');
        assert.deepEqual([beforeWrite.checked,beforeWrite.locked,beforeWrite.busy],[true,'true','true']);
        const otherKey=crypto.randomUUID();assert.notEqual(otherKey,key);
        await update(otherKey,false);note('intervening Include write acknowledged');
        assert.deepEqual(state(),{stored:0,audit:[0]});
        const beforeSettlement=requests.length;
        replay();await settled();
        const dom=await visible('combined cached refusal settled');
        assert.equal(event(3,'sent').status,400);
        assert.deepEqual(receipt(key),durable);
        assert.deepEqual(state(),{stored:0,audit:[0]});
        assert.deepEqual([dom.disabled,dom.locked,dom.busy,dom.mixed],[false,'false','false',false]);
        if(changed){
          assert.equal(requests.length,beforeSettlement,'old grant must not dispatch recovery after settlement');
          assert.equal(dom.checked,true,'retired refusal preserves the held marker sample');
          assert.ok(qualified(dom),'PRODUCT: the held Include value needs visible uncertainty');
          assert.doesNotMatch(dom.warning,/refused|superseded|recovered/i,'retired outcome remains private');
        }else{
          await read(beforeSettlement+1,false);
          assert.ok(!dom.checked&&dom.warningVisible&&/refused/i.test(dom.warning),'unchanged grant observes the intervening value and reports the refusal');
        }
        const fresh=requests.length+1,freshDone=await refresh();
        await read(fresh,false);await freshDone();await painted();
        const later=await visible('combined fresh observation');
        assert.ok(!later.checked&&!qualified(later)&&later.locked==='false','fresh marker observes the stored value and clears uncertainty');
        assertWrites([[key,false],[key,false],[otherKey,false]]);
        assert.deepEqual(browserWrites(),[[route,key,'{"included":false}'],[route,key,'{"included":false}']],'only two exact browser PATCHes; the intervening write comes from the independent actor');
        assert.deepEqual(state(),{stored:0,audit:[0]});

      }else if(refusal){
        assert.equal(JSON.parse(original.body).code,'ERR_SQLITE_ERROR');
        database.exec('DROP TRIGGER temp.browser_baseline_audit_fault');
        const replay=gate('gcpIncludeDispatchGate');
        runtime.gcpLoseIncludeOnce=true;release();
        await seen(3,'held-before-upstream');
        await read(2,true);
        assert.deepEqual(state(),{stored:1,audit:[]});
        assert.equal(event(1,'reply-lost').body,'{"point":');
        assert.equal(event(3,'upstream-admitted'),undefined);
        assertWrites([[key,false],[key,false]]);
        const otherKey=crypto.randomUUID();assert.notEqual(otherKey,key);
        await update(otherKey,false);note('opposite write acknowledged');
        assert.deepEqual(state(),{stored:0,audit:[0]});
        replay();await settled();
        const cached=await seen(3,'upstream-captured'),dom=await visible('cached refusal settled');
        assert.deepEqual([cached.status,cached.replayed,cached.body],[400,'true',original.body]);
        assert.deepEqual(receipt(key),durable);
        assertWrites([[key,false],[key,false],[otherKey,false]]);
        assert.deepEqual(state(),{stored:0,audit:[0]});
        assert.ok(dom.focused&&dom.locked==='false'&&!dom.mixed,'definitive refusal releases reservation in place');
        assert.ok(dom.warningVisible&&/refused/i.test(dom.warning),'refusal must remain visible');
        assert.ok(qualified(dom)||(!dom.checked&&trace.some(entry=>entry.phase==='upstream-captured'&&entry.path===setPath&&trace.indexOf(entry)>trace.indexOf(cached)&&JSON.parse(entry.body).points.find(p=>p.id===point.id).included===false)),'PRODUCT: cached refusal requires a post-settlement value observation or explicit uncertainty');
      }else if(grant){
        const sessionHint=`JSON.parse(sessionStorage.getItem('ltds-viewer-workspace-session'))`;
        // The stored hint omits permissions. Read the actual fixture envelopes
        // from Chromium, project just their grant, and never log the bearer.
        const browserGrant=async path=>{
          const {requestId}=await until(()=>client.events.find(e=>e.method==='Network.responseReceived'&&new URL(e.params.response.url).pathname===path&&e.params.response.status===200)?.params,`inconclusive: missing browser session response ${path}`);
          await until(()=>client.events.some(e=>e.method==='Network.loadingFinished'&&e.params.requestId===requestId),`inconclusive: incomplete browser session response ${path}`);
          const {body,base64Encoded}=await client.command('Network.getResponseBody',{requestId});
          const {id,subject,permissions}=JSON.parse(base64Encoded?Buffer.from(body,'base64').toString():body).session;
          return {id,subject,permissions};
        };
        const before=await browserGrant('/api/v1/admin-sessions/current');
        await client.evaluate('window.__baselineRenew()');
        await waitFor(client,'Boolean(window.__baselineGrantRequest)','refresh handshake requested');
        runtime.permissions=[...before.permissions.filter(p=>p!=='viewer.shares.create')];
        await client.evaluate('window.__baselineDeliverGrant()');
        await waitFor(client,'window.__baselineGrantRenewed===true','changed grant installed');
        const after=await browserGrant('/api/v1/admin-sessions/redeem');
        const hint=await client.evaluate(sessionHint);
        assert.equal(after.id,before.id);assert.equal(after.subject,before.subject);
        assert.deepEqual([hint.id,hint.subject],[after.id,after.subject]);
        assert.notDeepEqual([...after.permissions].sort(),[...before.permissions].sort());
        assert.ok(['viewer.gcp.read','viewer.gcp.write'].every(p=>after.permissions.includes(p)));
        note('changed grant installed',{before,after});
        await waitFor(client,`${box}&&${box}!==window.__baselineOriginal&&!${box}.disabled&&${box}.getAttribute('aria-busy')==='true'&&!document.querySelector('[data-gcp-read-status]')`,'eligible replacement mounted before response loss');
        await visible('replacement mounted');
        assert.equal(event(1,'sent'),undefined);
        const readCount=()=>requests.filter(r=>r.path===setPath).length;
        const beforeLoss=readCount();
        runtime.gcpLoseIncludeOnce=true;release();await settled();
        const unknown=await visible('retired response lost');
        assert.equal(event(1,'reply-lost').body,'{"point":');
        assert.equal(readCount(),beforeLoss,'retired operation cannot reconcile');
        assertWrites([[key,false]]);
        assert.ok(unknown.mixed&&unknown.locked==='true'&&unknown.busy==='false'&&!unknown.disabled,'replacement retains unresolved reservation');
        const next=requests.length+1;
        const markerDone=await refresh();await read(next,false);await markerDone();await painted();
        await toggle();const final=await visible('trusted toggle after replacement GET');
        assertWrites([[key,false]]);assert.deepEqual(state(),{stored:0,audit:[0]});
        assert.ok(final.focused&&!final.checked&&final.mixed&&final.locked==='true','a valid GET cannot unlock the row');
        assert.ok([unknown,final].every(dom=>dom.warningVisible&&/unconfirmed|unknown|blocked|could not be verified/i.test(dom.warning)),'PRODUCT: eligible replacement must explain its retained unknown lock');
      }else{
        const file=`document.querySelector('.gcp-import-form input[type=file]')`;
        await client.evaluate(`window.__baselineFile=${file};window.__baselineFiles=${file}.files;`);
        const marker=reverse?gate('gcpCapturedSetGate',true):gate('gcpMarkerResponseGate');
        const markerDone=await refresh();
        await seen(2,reverse?'held-after-capture':'held-before-upstream');
        if(reverse)await read(2,true);
        else assert.equal(event(2,'upstream-admitted'),undefined);
        assert.equal(event(2,'sent'),undefined);
        const otherKey=crypto.randomUUID();assert.notEqual(key,otherKey);
        if(reverse){await update(otherKey,false);note('opposite write acknowledged');}
        release();
        const includeId=reverse?4:3;
        await read(includeId,false);await settled();
        await visible('Include observation handler completed before marker paint');
        assert.equal(event(2,'deliver'),undefined);
        if(!reverse){await update(otherKey,true);note('opposite write acknowledged');}
        assert.deepEqual(state(),reverse?{stored:0,audit:[0,1,0]}:{stored:1,audit:[0,1]});
        marker();await read(2,true);await markerDone();await painted();
        const dom=await visible('conflicting marker painted');
        assertWrites([[key,reverse],[otherKey,!reverse]]);
        assert.deepEqual(requests.map(r=>r.method),reverse?['PATCH','GET','PATCH','GET']:['PATCH','GET','GET','PATCH']);
        assert.equal(await client.evaluate(`${file}===window.__baselineFile&&${file}.files===window.__baselineFiles`),true);
        assert.equal(dom.locked,'false');
        if(reverse)assert.ok(!dom.checked||qualified(dom),'after-sample control: late marker delivery must not silently replace the Include observation');
        else assert.ok(dom.checked||qualified(dom),'PRODUCT: a later marker sample must not be silently overwritten by an older conflicting Include sample');
        assert.ok(dom.warningVisible&&/current.*could not be verified/i.test(dom.warning),'PRODUCT: conflicting overlapping samples require visible value uncertainty in either delivery schedule');
        const freshDone=await refresh();await read(5,!reverse);await freshDone();await painted();
        const later=await visible('non-overlapping refresh painted');
        assert.ok(later.checked===!reverse&&!later.warningVisible,'subsequent non-overlapping read observes the saved value and clears uncertainty');
      }
    }finally{
      const browser=client.events.slice(browserStart).filter(e=>e.method==='Network.requestWillBeSent').flatMap(({params:{request,requestId,timestamp}})=>{
        const {pathname,search}=new URL(request.url);return pathname===route||pathname===setPath?[{requestId,timestamp,method:request.method,path:pathname+search,rawBody:request.postData??'',key:Object.entries(request.headers).find(([name])=>name.toLowerCase()==='idempotency-key')?.[1]}]:[];
      });
      t.diagnostic(JSON.stringify({mode,browser,patchCount:requests.filter(r=>r.method==='PATCH').length,trace}));
      releases.forEach(release=>release());
      if(refusal)database.exec('DROP TRIGGER IF EXISTS temp.browser_baseline_audit_fault');
    }
  });
});

for(const mobile of [false,true])test(`GCP stored sources compiled failed B never offers A points: mobile ${mobile}`,{timeout:120000},async t=>withTreeBrowser(t,{name:`gcp-failed-b-${mobile}`,storedSources:true,mobile,width:mobile?390:1280},async({client,runtime,origin})=>{
 const b=await createBrowserGcpSet(origin,'B-checkpoint','checkpoint'),a=await createBrowserGcpSet(origin,'A-control');
 await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
 await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(a.points[0].id)}`,'initial A is committed');
 runtime.gcpFailMarkerReadOnce=true;
 await client.evaluate(`document.querySelector('.gcp-set-select').focus();window.__setInput=null;document.addEventListener('input',e=>{window.__setInput={trusted:e.isTrusted,value:e.target.value};},{once:true});`);await pressKey(client,'End');
 assert.deepEqual(await client.evaluate('window.__setInput'),{trusted:true,value:b.set.id});
 await waitFor(client,`document.querySelector('.gcp-marker-workspace [role="alert"]')?.textContent.includes('synthetic_marker_read_failed')`,'B failure visibly settled');
 assert.equal(await client.evaluate(`document.querySelector('.gcp-set-select').value`),b.set.id);
 assert.equal(await client.evaluate(`Array.from(document.querySelector('.gcp-point-select')?.options||[]).some(o=>o.value===${JSON.stringify(a.points[0].id)})`),false,'failed B must not expose A point/role targets');
 assert.equal(await client.evaluate(`Boolean(document.querySelector('.gcp-role-select,.gcp-mark-form,.gcp-mark-image'))`),false);
 await client.evaluate(`document.querySelector('.gcp-candidate-form button').focus()`);await pressKey(client,'Enter');
 await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(b.points[0].id)}&&document.querySelector('.gcp-role-select')?.value==='checkpoint'&&!document.querySelector('[data-gcp-read-status]')`,'explicit read retry commits exact B role/action targets');
 assert.equal(await client.evaluate(`document.querySelector('.gcp-role-select').dataset.pointId`),b.points[0].id);
 assert.equal(runtime.requests.filter(r=>r.path.endsWith('/import-source')).length,0);
}));

for(const mobile of [false,true])test(`GCP stored sources compiled cold Back before list publication: mobile ${mobile}`,{timeout:120000},async t=>withTreeBrowser(t,{name:`gcp-cold-back-${mobile}`,storedSources:true,mobile,width:mobile?390:1280},async({client,runtime,origin})=>{
 const imported=await createBrowserGcpSet(origin,'Cold-control');let release;const gate=new Promise(resolve=>{release=resolve;});runtime.taskDetailResponseGate=gate;runtime.gcpSetListGate=gate;
 const activate=async selector=>{await waitFor(client,`Boolean(document.querySelector(${JSON.stringify(selector)}))`,'missing '+selector);if(mobile)await storedSourceNativeTouch(client,selector);else{await client.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);await pressKey(client,'Enter');}};
 try{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`document.querySelector('.task-workspace-page')?.textContent.includes('Loading authoritative task details')`,'cold loading is visible');
  await until(()=>runtime.requests.some(r=>r.path==='/api/v1/tasks/task-johnson'),'cold detail is held');
  await activate('[data-action="task-settings"]');await waitFor(client,`new URL(location.href).searchParams.get('panel')==='settings'`,'leave old GCP entry');
  await client.evaluate('history.back()');await waitFor(client,`new URL(location.href).searchParams.get('panel')==='gcp'&&document.querySelector('.task-workspace-page')?.textContent.includes('Loading authoritative task details')`,'Back replaces the cold entry before set list publication');
  release();
  await waitFor(client,`document.querySelector('.gcp-set-select')?.value===${JSON.stringify(imported.set.id)}&&document.querySelector('.gcp-point-select')?.value===${JSON.stringify(imported.points[0].id)}&&!document.querySelector('[data-gcp-read-status]')`,'successor cold hydration commits visible exact markers');
  await waitFor(client,`document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('Unsupported')&&!document.querySelector('[data-stored-gcp-sources]').textContent.includes('Loading stored sources')`,'Back source discovery commits');
  assert.equal(runtime.requests.filter(r=>r.path==='/api/v1/tasks/task-johnson').length,2,'one cold successor, no poll rescue');
  assert.equal(runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length,2,'one source request per entry');
  assert.equal(await client.evaluate('Math.max(document.documentElement.scrollWidth,document.body.scrollWidth)<=innerWidth'),true);
 }finally{release();runtime.taskDetailResponseGate=null;runtime.gcpSetListGate=null;}
}));

for(const pollFirst of [true,false])test(`GCP stored sources compiled quiet poll overlap: poll settles first ${pollFirst}`,{timeout:120000},async t=>withTreeBrowser(t,{name:`gcp-poll-${pollFirst}`,storedSources:true},async({client,runtime,origin})=>{
  const response=await fetch(`${origin}/api/v1/datasets/dataset-johnson/gcp-sets/import`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify({displayName:'Poll ownership',format:'generic-csv-v1',fileName:'poll.csv',content:'point_id,label,latitude,longitude,elevation_m,role\nA,Point A,44.5,-89.5,250,control\nB,Point B,44.5,-89.5,251,checkpoint\n'})});
  assert.equal(response.status,201);const imported=await response.json(),[a,b]=imported.points;
  runtime.gcpCandidateForPoint=id=>id===b.id?'B-only-image':'A-only-image';
  await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`window.__polls=new Map();const interval=window.setInterval.bind(window),clear=window.clearInterval.bind(window);window.setInterval=(callback,ms,...args)=>{const id=interval(callback,ms,...args);if(ms===5000)window.__polls.set(id,callback);return id;};window.clearInterval=id=>{window.__polls.delete(id);clear(id);};`});
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(a.id)}&&Boolean(document.querySelector('[data-id="A-only-image"]'))`,'initial exact A markers');
  let releaseMarker,releasePoll;runtime.gcpMarkerResponseGate=new Promise(resolve=>{releaseMarker=resolve;});runtime.taskDetailResponseGate=new Promise(resolve=>{releasePoll=resolve;});
  const replies=runtime.taskDetailReplies,reads=runtime.requests.filter(r=>r.path===`/api/v1/gcp-sets/${imported.set.id}`).length;
  try{
    await client.evaluate(`document.querySelector('.gcp-point-select').value=${JSON.stringify(b.id)};document.querySelector('.gcp-point-select').dispatchEvent(new Event('change',{bubbles:true}));`);
    await until(()=>runtime.requests.filter(r=>r.path===`/api/v1/gcp-sets/${imported.set.id}`).length===reads+1,'B read is held');
    assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-id="A-only-image"]'))`),false,'pending B cannot expose A actions');
    await waitFor(client,'window.__polls.size>0','real task quiet poll timer exists');
    const taskReads=runtime.requests.filter(r=>r.path==='/api/v1/tasks/task-johnson').length;
    // CDP awaits returned promises; dispatch without awaiting our held reply.
    await client.evaluate('void Array.from(window.__polls.values()).at(-1)()');
    await until(()=>runtime.requests.filter(r=>r.path==='/api/v1/tasks/task-johnson').length===taskReads+1,'real quiet refresh starts');
    if(pollFirst){releasePoll();await until(()=>runtime.taskDetailReplies===replies+1,'quiet detail response settles');}
    releaseMarker();
    await waitFor(client,`document.querySelector('.gcp-point-select')?.value===${JSON.stringify(b.id)}&&Boolean(document.querySelector('[data-id="B-only-image"]'))`,'B response applies to live DOM');
    if(!pollFirst){releasePoll();await until(()=>runtime.taskDetailReplies===replies+1,'older poll returns after marker commit');}
    await client.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    assert.equal(await client.evaluate(`document.querySelector('.gcp-point-select').value`),b.id);
    assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-id="B-only-image"]'))&&!document.querySelector('[data-id="A-only-image"]')`),true);
    assert.equal(runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length,1,'quiet polling never rediscovers sources');
    await waitFor(client,`!document.querySelector('[data-stored-gcp-sources]').textContent.includes('Loading stored sources')`,'source work settles before teardown');
  }finally{releaseMarker();releasePoll();runtime.taskDetailResponseGate=null;}
}));

for(const viewport of [{name:'desktop',width:1280,height:860,mobile:false},{name:'phone',width:390,height:844,mobile:true}]){
test(`GCP stored sources ${viewport.name}: compiled entry replaces incomplete hydration marker owner`,{timeout:120000},async t=>withTreeBrowser(t,{...viewport,name:`gcp-hydration-${viewport.name}`,storedSources:true},async({client,runtime,origin})=>{
  const response=await fetch(`${origin}/api/v1/datasets/dataset-johnson/gcp-sets/import`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify({displayName:'Hydration control',format:'generic-csv-v1',fileName:'hydration.csv',content:'point_id,label,latitude,longitude,elevation_m,role\nHYDRATE,Hydration control,44.5,-89.5,250,control\n'})});
  assert.equal(response.status,201);const imported=await response.json();
  const target=`/api/v1/gcp-sets/${imported.set.id}`;
  let release;runtime.gcpMarkerResponseGate=new Promise(resolve=>{release=resolve;});
  try{
    await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=settings`});
    await until(()=>runtime.requests.some(r=>r.path===target),'non-GCP hydration must start its marker read');
    assert.equal(runtime.gcpReplies.filter(r=>r.path===target).length,0,'old hydration marker response is still held');
    const gcp='[data-action="task-gcp"]';
    await waitFor(client,`Boolean(document.querySelector('${gcp}'))`,'GCP navigation missing');
    if(viewport.mobile)await storedSourceNativeTouch(client,gcp);
    else{await client.evaluate(`document.querySelector('${gcp}').focus()`);await pressKey(client,'Enter');}
    await waitFor(client,`document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('Unsupported')`,'new GCP source entry must mount while old marker read is held');
    // Chromium may serialize same-URL GETs while the first awaits headers.
    // Match the original reproduction: enter first, then release the old read.
    release();
    await waitFor(client,`document.querySelector('.gcp-set-select')?.value===${JSON.stringify(imported.set.id)}&&Array.from(document.querySelector('.gcp-point-select')?.options||[]).some(option=>option.value===${JSON.stringify(imported.points[0].id)})`,'new GCP entry must apply replacement markers after old read settles');
    assert.equal(runtime.requests.filter(r=>r.path===target).length,2,'incomplete cached detail has one replacement read');
    assert.equal(runtime.gcpReplies.filter(r=>r.path===target).length,2,'both old and replacement target reads completed before exact new-entry DOM acceptance');
    assert.equal(runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length,1,'entry owns one source discovery');
    await client.evaluate(`document.querySelector('[data-action="task-settings"]').focus()`);await pressKey(client,'Enter');
    await waitFor(client,`new URL(location.href).searchParams.get('panel')==='settings'`,'leave GCP');
    await client.evaluate('history.back()');
    await waitFor(client,`new URL(location.href).searchParams.get('panel')==='gcp'&&document.querySelector('.gcp-set-select')?.value===${JSON.stringify(imported.set.id)}&&Array.from(document.querySelector('.gcp-point-select')?.options||[]).some(option=>option.value===${JSON.stringify(imported.points[0].id)})`,'Back must restore cached complete exact markers');
    await until(()=>runtime.requests.filter(r=>r.path.endsWith('/gcp-sources')).length===2,'Back creates exactly one new source entry');
    await until(()=>runtime.gcpReplies.filter(r=>r.path.endsWith('/gcp-sources')).length===2,'Back source discovery response completes');
    await waitFor(client,`Boolean(document.querySelector('[data-stored-gcp-sources]'))&&!document.querySelector('[data-stored-gcp-sources]').textContent.includes('Loading stored sources')&&document.querySelector('[data-stored-gcp-sources]').textContent.includes('Unsupported')`,'Back source discovery and set-list read settle before teardown');
  }catch(error){t.diagnostic(JSON.stringify({imported,requests:runtime.requests.filter(r=>/gcp/.test(r.path)),replies:runtime.gcpReplies,dom:await client.evaluate(`document.querySelector('.task-workspace-page')?.textContent`)}));throw error;}finally{release();}
}));
}

test('GCP stored sources read-only staff: compiled discovery and verified selection never offer writes',{timeout:120000},async t=>withTreeBrowser(t,{name:'gcp-readonly',width:390,height:844,mobile:true,storedSources:true},async({client,runtime,origin,processing,database})=>{
  const request=async(pathname,body)=>{
    const response=await fetch(`${origin}${pathname}`,{method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json','idempotency-key':crypto.randomUUID()},body:JSON.stringify(body)});
    assert.equal(response.ok,true);return response.json();
  };
  const prefix='/api/v1/datasets/dataset-johnson/gcp-sets/';
  const preview=await request(`${prefix}import-source-preview`,{fileId:'later-survey',declarations:{linearUnit:'m'}});
  const imported=await request(`${prefix}import-source`,{fileId:'later-survey',declarations:{linearUnit:'m'},confirmationToken:preview.confirmationToken});
  // Set hydration is newest-first. Only B is associated with the later-page source.
  const a=await request(`${prefix}import`,{displayName:'Hydrated set A',format:'generic-csv-v1',fileName:'a.csv',content:'point_id,label,latitude,longitude,elevation_m,role\nA,Distinct hydrated A,44.5,-89.5,250,control\n'});
  const setsBefore=database.prepare('SELECT * FROM gcp_sets ORDER BY id').all(),auditBefore=database.prepare('SELECT * FROM audit_events ORDER BY id').all();
  runtime.permissions=['viewer.projects.read','viewer.datasets.read','viewer.processing.read','viewer.gcp.read'];
  const session=processing.getAdminSessionByHash(require('../server/auth').hashToken(token));
  processing.renewAdminSession(session.id,{permissions:runtime.permissions,displayUnits:'imperial',expiresAt:new Date(Date.now()+180000).toISOString()});
  const before=runtime.requests.length;
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson&panel=gcp`});
  await waitFor(client,"document.querySelector('[data-stored-gcp-sources]')?.textContent.includes('Unsupported')",'readonly source discovery');
  await waitFor(client,`document.querySelector('.gcp-set-select')?.value===${JSON.stringify(a.set.id)} && document.querySelector('.gcp-point-select')?.textContent.includes('Distinct hydrated A')`,'actual hydrated A before recorded selection');
  const tap=selector=>storedSourceNativeTouch(client,selector);
  await tap('[data-action="stored-gcp-more"]');
  await waitFor(client,"Boolean(document.querySelector('[data-action=\"stored-gcp-select\"][data-id=\"later-survey\"]'))",'verified readonly imported source');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-action="stored-gcp-review"],[data-action="stored-gcp-confirm"],.gcp-import-form,.gcp-role-select'))`),false);
  const markerReads=runtime.requests.filter(r=>r.method==='GET'&&r.path===`/api/v1/gcp-sets/${imported.set.id}`).length;
  await tap('[data-action="stored-gcp-select"][data-id="later-survey"]');
  await waitFor(client,`document.querySelector('.gcp-set-select')?.value===${JSON.stringify(imported.set.id)}`,'readonly verified selection');
  await waitFor(client,`document.querySelector('.gcp-point-select')?.textContent.includes('CTRL') && !document.querySelector('.gcp-point-select')?.textContent.includes('Distinct hydrated A')`,'B distinct displayed point');
  assert.deepEqual(await client.evaluate(`Array.from(document.querySelectorAll('.gcp-include-checkbox'),c=>[c.checked,c.disabled])`),[[true,true],[true,true]]);
  assert.equal(runtime.requests.filter(r=>r.method==='GET'&&r.path===`/api/v1/gcp-sets/${imported.set.id}`).length,markerReads+1,'selection fetches B markers rather than crediting hydration');
  assert.equal(database.prepare('SELECT COUNT(*) n FROM gcp_sets').get().n,2);
  assert.deepEqual(database.prepare('SELECT * FROM gcp_sets ORDER BY id').all(),setsBefore);
  assert.deepEqual(database.prepare('SELECT * FROM audit_events ORDER BY id').all(),auditBefore);
  assert.equal(runtime.requests.slice(before).filter(r=>r.method!=='GET'&&/gcp/.test(r.path)).length,0,'read-only user performs no preview/import/mark mutation');
}));

const nestedFolders=processing=>{
  const top=processing.createProjectFolder('project-johnson',{displayName:'Client folder'},'staff');
  const site=processing.createProjectFolder('project-johnson',{displayName:'Site folder',parentId:top.id},'staff');
  return{top,site};
};

test('folder tree opens folders in place, keeps them per user, and is one keyboard tab stop with arrow keys', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-keys',seed:processing=>{const folders=nestedFolders(processing);processing.moveTaskToFolder('task-johnson',folders.site.id,'staff');return folders;}},async({client,origin,top,site})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`document.querySelector('${treeRow(`f:${top.id}`)}')?.getAttribute('aria-expanded')==='false'`,'top folder unavailable');
  assert.equal(await client.evaluate(`document.querySelector('#project-list').getAttribute('role')`),'treegrid');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('${treeRow('t:task-johnson')}'))`),false,'a task in a closed folder is hidden');
  assert.equal(await client.evaluate(`document.querySelectorAll('#project-list [tabindex="0"]').length`),1,'the tree is one tab stop');
  assert.match(await client.evaluate(`document.querySelector('${treeRow(`f:${top.id}`)}').textContent`),/Client folder1 task/,'name on the left with a muted count');
  await client.evaluate(`document.querySelector('${treeRow('p:project-johnson')} [data-tree-focus]').focus()`);
  await pressKey(client,'ArrowDown');assert.equal(await focusedTreeKey(client),`f:${top.id}`);
  await pressKey(client,'ArrowRight');
  await waitFor(client,`document.querySelector('${treeRow(`f:${site.id}`)}')?.getAttribute('aria-level')==='3'`,'Right did not open the folder in place');
  assert.equal(await focusedTreeKey(client),`f:${top.id}`,'focus stays on the folder it opened');
  await pressKey(client,'ArrowRight');assert.equal(await focusedTreeKey(client),`f:${site.id}`,'Right enters the first child');
  await pressKey(client,'ArrowRight');
  await waitFor(client,`document.querySelector('${treeRow('t:task-johnson')}')?.getAttribute('aria-level')==='4'`,'the nested task did not appear');
  await pressKey(client,'ArrowDown');assert.equal(await focusedTreeKey(client),'t:task-johnson');
  await pressKey(client,'ArrowRight');
  assert.equal(await client.evaluate(`document.activeElement.closest('.task-quick-actions')!==null&&document.activeElement.textContent==='View'`),true,'Right on a task steps into its buttons');
  await pressKey(client,'ArrowRight');assert.equal(await client.evaluate(`document.activeElement.textContent`),'Model report');
  await pressKey(client,'Escape');assert.equal(await client.evaluate(`document.activeElement.matches('[data-tree-focus]')`),true,'Escape returns to the row');
  await pressKey(client,'ArrowLeft');assert.equal(await focusedTreeKey(client),`f:${site.id}`,'Left goes to the parent');
  await pressKey(client,'ArrowLeft');
  await waitFor(client,`!document.querySelector('${treeRow('t:task-johnson')}')&&document.querySelector('${treeRow(`f:${site.id}`)}').getAttribute('aria-expanded')==='false'`,'Left did not close the folder');
  await pressKey(client,'Home');assert.equal(await focusedTreeKey(client),'p:project-johnson');
  await pressKey(client,'End');assert.equal(await focusedTreeKey(client),'p:project-quarry');
  assert.equal(await client.evaluate(`document.activeElement.tabIndex===0&&document.querySelectorAll('#project-list [tabindex="0"]').length===1`),true,'the tab stop follows focus');
  // Expanded state is saved per user and survives a reload.
  await client.command('Page.reload');
  await waitFor(client,`document.querySelector('${treeRow(`f:${top.id}`)}')?.getAttribute('aria-expanded')==='true'&&document.querySelector('${treeRow(`f:${site.id}`)}')?.getAttribute('aria-expanded')==='false'`,'expanded folders were not restored');
  assert.deepEqual(await client.evaluate(`JSON.parse(localStorage.getItem('ltds-viewer-tree:v1:ops:browser-audit')).folders`),[top.id]);
  // An old ?folder= link still opens that folder.
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson&folder=${site.id}`});
  await waitFor(client,`document.querySelector('${treeRow(`f:${site.id}`)}')?.getAttribute('aria-expanded')==='true'&&Boolean(document.querySelector('${treeRow('t:task-johnson')}'))&&!new URL(location.href).searchParams.has('folder')`,'an old folder link did not open its folder');
}));

test('New folder and Rename happen inline, and an empty folder deletes with Undo', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-inline',seed:processing=>{const folders=nestedFolders(processing);processing.moveTaskToFolder('task-johnson',folders.site.id,'staff');return folders;}},async({client,runtime,origin,processing,top})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow(`f:${top.id}`)} [data-tree-focus]'))`,'top folder unavailable');
  // New subfolder from the folder's "⋯", opened with Shift+F10, named inline.
  await client.evaluate(`document.querySelector('${treeRow(`f:${top.id}`)} [data-tree-focus]').focus()`);
  await pressKey(client,'F10',{shift:true});
  await waitFor(client,`document.activeElement?.dataset.action==='folder-new'`,'Shift+F10 did not open the folder menu');
  await pressKey(client,'Enter');
  await waitFor(client,`document.activeElement?.matches('.tree-inline-name[data-tree-new-folder="${top.id}"]')&&document.activeElement.value==='New folder'&&document.activeElement.selectionEnd===10`,'the inline New folder row did not take focus');
  let start=runtime.requests.length;
  await client.command('Input.insertText',{text:'Flights'});
  await pressKey(client,'Enter');
  await waitForRequest(runtime,start,'POST','/api/v1/projects/project-johnson/folders');
  const flights=await until(()=>processing.projectFolders('project-johnson').find(folder=>folder.displayName==='Flights'),'the folder was not created');
  assert.equal(flights.parentId,top.id);
  await waitFor(client,`document.activeElement?.closest('[data-tree-key]')?.dataset.treeKey==='f:${flights.id}'`,'focus did not move to the new folder');
  await waitFor(client,`document.querySelector('#workspace-tree-live').textContent.includes('Created folder Flights')`,'the new folder was not announced');
  // F2 renames in place; Escape cancels without a request.
  await pressKey(client,'F2');
  await waitFor(client,`document.activeElement?.matches('.tree-inline-name[data-tree-rename="${flights.id}"]')`,'F2 did not start renaming');
  start=runtime.requests.length;
  await client.command('Input.insertText',{text:'Ignored'});
  await pressKey(client,'Escape');
  await waitFor(client,`!document.querySelector('.tree-inline-name')&&document.activeElement?.closest('[data-tree-key]')?.dataset.treeKey==='f:${flights.id}'`,'Escape did not cancel the rename');
  assert.equal(runtime.requests.slice(start).some(request=>request.method==='PATCH'),false);
  await pressKey(client,'F2');
  await waitFor(client,`document.activeElement?.matches('.tree-inline-name[data-tree-rename="${flights.id}"]')`,'F2 did not start renaming again');
  await client.command('Input.insertText',{text:'Drone flights'});
  await pressKey(client,'Enter');
  await waitFor(client,`document.querySelector('${treeRow(`f:${flights.id}`)} strong')?.textContent==='Drone flights'&&document.activeElement?.closest('[data-tree-key]')?.dataset.treeKey==='f:${flights.id}'`,'the rename did not land on the row');
  assert.equal(processing.projectFolders('project-johnson').find(folder=>folder.id===flights.id).displayName,'Drone flights');
  // Leaving the name for another control saves it there and leaves focus where the user went.
  await pressKey(client,'F2');
  await waitFor(client,`document.activeElement?.matches('.tree-inline-name[data-tree-rename="${flights.id}"]')`,'F2 did not start renaming a third time');
  await client.command('Input.insertText',{text:'Survey flights'});
  start=runtime.requests.length;
  await client.evaluate(`document.querySelector('#project-filter').focus()`);
  await waitForRequest(runtime,start,'PATCH',`/api/v1/projects/project-johnson/folders/${flights.id}`);
  await waitFor(client,`document.querySelector('${treeRow(`f:${flights.id}`)} strong')?.textContent==='Survey flights'&&!document.querySelector('#workspace').hasAttribute('aria-busy')`,'the blur rename did not land');
  assert.equal(await client.evaluate(`document.activeElement?.id`),'project-filter','saving on blur pulled focus back into the tree');
  await client.evaluate(`document.querySelector('${treeRow(`f:${flights.id}`)} [data-tree-focus]').focus()`);
  // An empty folder deletes without a confirmation and comes back with Undo; a folder with tasks cannot be deleted.
  assert.equal(await client.evaluate(`document.querySelector('${treeRow(`f:${top.id}`)} [data-action="folder-delete"]').getAttribute('aria-disabled')`),'true');
  start=runtime.requests.length;
  await client.evaluate(`(()=>{const menu=document.querySelector('${treeRow(`f:${flights.id}`)} details');menu.open=true;menu.querySelector('[data-action="folder-delete"]').click();})()`);
  await waitForRequest(runtime,start,'DELETE',`/api/v1/projects/project-johnson/folders/${flights.id}`);
  assert.equal(await client.evaluate(`Boolean(document.querySelector('.workspace-decision'))`),false,'folder Delete asked for a confirmation');
  await waitFor(client,`!document.querySelector('${treeRow(`f:${flights.id}`)}')&&document.querySelector('#workspace-folder-undo')?.textContent.includes('Folder deleted')`,'folder Delete did not offer Undo');
  await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
  await waitFor(client,`[...document.querySelectorAll('.folder-tree-row[aria-level="3"] strong')].some(name=>name.textContent==='Survey flights')`,'Undo did not restore the folder');
  assert.ok(processing.projectFolders('project-johnson').some(folder=>folder.displayName==='Survey flights'&&folder.parentId===top.id));
  // The project's "⋯" adds a top-level folder.
  await client.evaluate(`(()=>{const menu=document.querySelector('${treeRow('p:project-johnson')} details');menu.open=true;menu.querySelector('[data-action="folder-create"]').click();})()`);
  await waitFor(client,`document.activeElement?.matches('.tree-inline-name[data-tree-new-folder=""]')`,'project New folder did not open an inline row');
  await client.command('Input.insertText',{text:'Archive'});
  await pressKey(client,'Enter');
  await waitFor(client,`[...document.querySelectorAll('.folder-tree-row[aria-level="2"] strong')].some(name=>name.textContent==='Archive')`,'the top-level folder was not created');
  assert.equal(processing.projectFolders('project-johnson').find(folder=>folder.displayName==='Archive').parentId,null);
}));

test('a real mouse drag of the whole task row: blocked drops, a closed folder opens on hover, auto-scroll, moves with Undo', {timeout:120000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-drag',width:1440,height:640,seed:nestedFolders,configure:runtime=>{runtime.outputs=runtime.outputs.filter(output=>output.taskId!=='task-johnson');}},async({client,runtime,origin,processing,top,site})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  const task='t:task-johnson',atRoot=`${treeRow(task)}[data-tree-parent="p:project-johnson"]`;
  await waitFor(client,`Boolean(document.querySelector('${atRoot} .task-summary[draggable="true"]'))&&Boolean(document.querySelector('${treeRow(`f:${top.id}`)}'))`,'task and folder unavailable');
  assert.equal(await client.evaluate(`document.querySelector('${treeRow(task)} [data-action="folder-move-task"]')?.closest('.task-quick-actions > button')??null`),null,'no separate Move button on the row');
  await treeScreenshot(client,'desktop-1440-drag-ready.png');
  const startDrag=async selector=>{
    await client.command('Input.setInterceptDrags',{enabled:true});
    const from=await centreOf(client,selector);
    await client.command('Input.dispatchMouseEvent',{type:'mouseMoved',x:from.x,y:from.y});
    await client.command('Input.dispatchMouseEvent',{type:'mousePressed',x:from.x,y:from.y,button:'left',buttons:1,clickCount:1});
    const eventsBefore=client.events.length;
    for(let step=1;step<=6;step++)await client.command('Input.dispatchMouseEvent',{type:'mouseMoved',x:from.x+step*6,y:from.y+step*4,button:'left',buttons:1});
    let intercepted=null;
    for(const deadline=Date.now()+5000;!intercepted&&Date.now()<deadline;){intercepted=client.events.slice(eventsBefore).find(event=>event.method==='Input.dragIntercepted');if(!intercepted)await new Promise(resolve=>setTimeout(resolve,25));}
    assert.ok(intercepted,`the browser started a real drag from ${selector}`);
    return intercepted.params.data;
  };
  const over=async(data,selector)=>{const to=await centreOf(client,selector);for(const type of ['dragEnter','dragOver'])await client.command('Input.dispatchDragEvent',{type,x:to.x,y:to.y,data});return to;};
  const finish=async(data,to)=>{
    await client.command('Input.dispatchDragEvent',{type:'drop',x:to.x,y:to.y,data});
    await client.command('Input.dispatchMouseEvent',{type:'mouseReleased',x:to.x,y:to.y,button:'left',buttons:0,clickCount:1});
    await client.command('Input.setInterceptDrags',{enabled:false});
  };
  // 1. Drag from the row's image count: no handle needed, the whole row moves.
  let data=await startDrag(`${atRoot} .task-summary-stat`);
  await waitFor(client,`document.body.classList.contains('tree-dragging')`,'the row did not enter the dragging state');
  // The task's current place (its own project's top level) is not a drop target.
  await over(data,treeRow('p:project-johnson'));
  assert.equal(await client.evaluate(`document.querySelector('${treeRow('p:project-johnson')}').classList.contains('folder-drop-active')`),false,'the current location must not accept the drop');
  // Near the bottom edge the page scrolls.
  await client.evaluate(`(()=>{const spacer=document.createElement('div');spacer.id='drag-scroll-spacer';spacer.style.height='1600px';document.querySelector('#workspace-content').append(spacer);window.scrollTo(0,0);})()`);
  for(let step=0;step<6;step++)await client.command('Input.dispatchDragEvent',{type:'dragOver',x:400,y:636,data});
  assert.ok(await client.evaluate('window.scrollY')>0,'a drag near the bottom edge did not scroll');
  // Hovering a closed folder highlights it and opens it after about 700 ms.
  let to=await over(data,treeRow(`f:${top.id}`));
  assert.equal(await client.evaluate(`document.querySelector('${treeRow(`f:${top.id}`)}').classList.contains('folder-drop-active')`),true,'the target folder did not highlight');
  assert.equal(await client.evaluate(`document.querySelector('${treeRow(`f:${top.id}`)}').getAttribute('aria-expanded')`),'false');
  const hoverStart=Date.now();
  for(let ticks=0;ticks<12;ticks++){await client.command('Input.dispatchDragEvent',{type:'dragOver',x:to.x,y:to.y,data});await new Promise(resolve=>setTimeout(resolve,100));}
  await waitFor(client,`document.querySelector('${treeRow(`f:${top.id}`)}').getAttribute('aria-expanded')==='true'&&Boolean(document.querySelector('${treeRow(`f:${site.id}`)}'))`,'hovering did not open the closed folder');
  assert.ok(Date.now()-hoverStart>=600,'the folder opened before the hover delay');
  to=await over(data,treeRow(`f:${site.id}`));
  assert.equal(await client.evaluate(`document.querySelector('${treeRow(`f:${site.id}`)}').classList.contains('folder-drop-active')&&!document.querySelector('${treeRow(`f:${top.id}`)}').classList.contains('folder-drop-active')`),true,'the highlight did not follow the pointer');
  await treeScreenshot(client,'desktop-1440-drag-hover.png');
  let start=runtime.requests.length;
  await armRowChange(client,atRoot,false);
  await finish(data,to);
  await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/folder');
  await waitFor(client,`!document.querySelector('#workspace').hasAttribute('aria-busy')&&!document.querySelector('${atRoot}')`,'the moved row stayed at the top level');
  await assertRowChangeWithin(client,'/api/v1/tasks/task-johnson/folder','drag');
  assert.equal(processing.getTask('task-johnson').folderId,site.id);
  await waitFor(client,`document.querySelector('${treeRow(task)}')?.dataset.treeParent==='f:${site.id}'&&document.querySelector('${treeRow(task)}').getAttribute('aria-level')==='4'`,'the moved row did not appear in its folder');
  assert.equal(await focusedTreeKey(client),task,'focus followed the moved row');
  await waitFor(client,`document.querySelector('#workspace-tree-live').textContent.includes('Moved Johnson reconstruction to Johnson Road Survey / Client folder / Site folder')`,'the move was not announced');
  await waitFor(client,`document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Johnson Road Survey / Client folder / Site folder')`,'the move did not offer Undo');
  await client.evaluate(`document.getElementById('drag-scroll-spacer')?.remove()`);
  await treeScreenshot(client,'desktop-1440-moved-undo.png');
  start=runtime.requests.length;
  await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
  await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/folder');
  await waitFor(client,`Boolean(document.querySelector('${atRoot}'))&&!document.querySelector('#workspace').hasAttribute('aria-busy')`,'Undo did not return the task to the top level');
  assert.equal(processing.getTask('task-johnson').folderId,null);
  // 2. Another project: hover its closed row to open it, drop on its folder; unpublished, so no confirmation.
  const quarryFolder=processing.createProjectFolder('project-quarry',{displayName:'2026 reprocess'},'staff');
  data=await startDrag(`${atRoot} .task-summary-stat`);
  to=await over(data,treeRow('p:project-quarry'));
  for(let ticks=0;ticks<12;ticks++){await client.command('Input.dispatchDragEvent',{type:'dragOver',x:to.x,y:to.y,data});await new Promise(resolve=>setTimeout(resolve,100));}
  await waitFor(client,`document.querySelector('${treeRow('p:project-quarry')}').getAttribute('aria-expanded')==='true'&&Boolean(document.querySelector('${treeRow(`f:${quarryFolder.id}`)}'))`,'hovering did not open the other project and load its folders');
  to=await over(data,treeRow(`f:${quarryFolder.id}`));
  start=runtime.requests.length;
  await finish(data,to);
  await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('.workspace-decision'))`),false,'an unpublished task moves without a confirmation');
  assert.deepEqual(runtime.requests.slice(start).filter(request=>request.path==='/api/v1/tasks/task-johnson/project').map(request=>request.body),[{projectId:'project-quarry',folderId:quarryFolder.id,expectedProjectId:'project-johnson',expectedFolderId:null,expectedFolderRevision:2,confirmSharingChange:false}]);
  await waitFor(client,`document.querySelector('${treeRow(task)}')?.dataset.treeParent==='f:${quarryFolder.id}'&&!document.querySelector('#workspace').hasAttribute('aria-busy')`,'the task did not appear in the other project');
  assert.equal(processing.getTask('task-johnson').projectId,'project-quarry');
  await waitFor(client,`document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Alpha Quarry')`,'the project move did not offer Undo');
  start=runtime.requests.length;
  await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
  await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
  await waitFor(client,`Boolean(document.querySelector('${atRoot}'))`,'Undo did not bring the task back');
  assert.equal(processing.getTask('task-johnson').projectId,'project-johnson');
}));

test('a published task confirms before a cross-project drop, and Undo asks again', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-published'},async({client,runtime,origin,processing})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`Boolean(document.querySelector('[data-folder-drag][data-id="task-johnson"]'))`,'task unavailable');
  const drop=()=>client.evaluate(`(()=>{
    const transfer=new DataTransfer(),row=document.querySelector('[data-folder-drag][data-id="task-johnson"]');
    row.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    const target=document.querySelector('${treeRow('p:project-quarry')}');
    target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    if(!target.classList.contains('folder-drop-active'))throw Error('another project row did not accept the drop');
    target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
  })()`);
  let start=runtime.requests.length;
  await drop();
  await waitFor(client,'Boolean(document.querySelector("dialog.workspace-decision[open]"))','the published move did not ask first');
  assert.equal(await client.evaluate('document.querySelector(".workspace-decision h2").textContent'),'Move published task');
  await client.evaluate(`document.querySelector('.workspace-decision [aria-label="Cancel and close dialog"]').click()`);
  await waitFor(client,'!document.querySelector(".workspace-decision")','Cancel did not close the confirmation');
  assert.equal(runtime.requests.slice(start).some(request=>request.method!=='GET'),false,'cancelling must not move the task');
  await drop();
  await waitFor(client,'Boolean(document.querySelector("dialog.workspace-decision[open]"))','the published move did not ask again');
  await client.evaluate(`document.querySelector('.workspace-decision form button[type="submit"]').click()`);
  await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
  assert.deepEqual(runtime.requests.slice(start).filter(request=>request.path==='/api/v1/tasks/task-johnson/project').map(request=>request.body.confirmSharingChange),[true]);
  await waitFor(client,`document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Alpha Quarry')`,'the move did not offer Undo');
  assert.equal(processing.getTask('task-johnson').projectId,'project-quarry');
  start=runtime.requests.length;
  await confirmAppAction(client,runtime,'#workspace-folder-undo button',{title:'Move published task back'});
  await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
  await until(()=>processing.getTask('task-johnson').projectId==='project-johnson','Undo did not move the task back');
}));

test('several projects stay open together and load their folders only when opened', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-projects',width:1440,height:900,seed:processing=>{const folders=nestedFolders(processing);processing.createProjectFolder('project-quarry',{displayName:'2026 reprocess'},'staff');return folders;}},async({client,runtime,origin,top})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard`});
  await waitFor(client,`document.querySelectorAll('[data-project-name]').length===2`,'projects unavailable');
  const folderReads=project=>runtime.requests.filter(request=>request.method==='GET'&&request.path===`/api/v1/projects/${project}/folders`).length;
  assert.equal(folderReads('project-johnson')+folderReads('project-quarry'),0,'closed projects load no folders');
  await client.evaluate(`document.querySelector('[data-action="open-project"][data-id="project-johnson"]').click()`);
  await waitFor(client,`Boolean(document.querySelector('${treeRow(`f:${top.id}`)}'))`,'the first project did not open');
  assert.equal(folderReads('project-quarry'),0);
  await client.evaluate(`document.querySelector('[data-action="open-project"][data-id="project-quarry"]').click()`);
  await waitFor(client,`document.querySelectorAll('.project-row.selected').length===2&&Boolean(document.querySelector('#project-detail-project-quarry .folder-tree-row'))&&Boolean(document.querySelector('${treeRow(`f:${top.id}`)}'))`,'the second project did not open beside the first');
  assert.equal(folderReads('project-quarry'),1);
  assert.equal(await client.evaluate(`new URL(location.href).searchParams.get('project')`),'project-quarry');
  await client.evaluate(`document.querySelector('[data-action="folder-toggle"][data-id="${top.id}"]').click()`);
  await waitFor(client,`Boolean(document.querySelector('[data-tree-parent="f:${top.id}"]'))`,'the folder did not open');
  await client.command('Page.reload');
  await waitFor(client,`document.querySelectorAll('.project-row.selected').length===2&&Boolean(document.querySelector('[data-tree-parent="f:${top.id}"]'))`,'open projects and folders were not restored');
  await client.evaluate(`window.scrollTo(0,document.querySelector('#project-list').getBoundingClientRect().top+scrollY-80)`);
  await treeScreenshot(client,'desktop-1440-tree.png');
  // Closing one project leaves the other open.
  await client.evaluate(`document.querySelector('[data-action="open-project"][data-id="project-johnson"]').click()`);
  await waitFor(client,`!document.querySelector('#project-detail-project-johnson')&&Boolean(document.querySelector('#project-detail-project-quarry'))`,'closing one project closed the other');
  await client.evaluate(`(()=>{const menu=document.querySelector('${treeRow('p:project-quarry')} details');menu.open=true;})()`);
  await treeScreenshot(client,'desktop-1440-project-menu.png');
}));

test('Delete moves a task to the Recycle Bin with Undo and no confirmation', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-delete',width:1440,height:900,quarryInJohnson:true},async({client,runtime,origin})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))&&Boolean(document.querySelector('${treeRow('t:task-johnson')}'))`,'tasks unavailable');
  // Live processing disables Delete, not Duplicate.
  assert.equal(await client.evaluate(`document.querySelector('${treeRow('t:task-johnson')} [data-action="delete-task"]').getAttribute('aria-disabled')`),'true');
  assert.equal(await client.evaluate(`document.querySelector('${treeRow('t:task-johnson')} [data-action="duplicate-task"]').getAttribute('aria-disabled')`),null);
  await client.evaluate(`(()=>{const menu=document.querySelector('${treeRow('t:task-quarry')} details.task-more-actions');menu.open=true;menu.querySelector('[data-action="delete-task"]').focus();})()`);
  await treeScreenshot(client,'desktop-1440-task-menu.png');
  let start=runtime.requests.length;
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} [data-action="delete-task"]').click()`);
  await waitForRequest(runtime,start,'DELETE','/api/v1/tasks/task-quarry');
  assert.equal(await client.evaluate(`Boolean(document.querySelector('.workspace-decision'))`),false,'Delete asked for a confirmation');
  await waitFor(client,`!document.querySelector('${treeRow('t:task-quarry')}')&&document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Recycle Bin')`,'the deleted row stayed or Undo was not offered');
  assert.equal(await focusedTreeKey(client),'t:task-johnson','focus moved to the neighbouring row');
  await waitFor(client,`document.querySelector('#workspace-tree-live').textContent.includes('Moved Quarry reconstruction to the Recycle Bin')`,'the delete was not announced');
  start=runtime.requests.length;
  await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
  await waitForRequest(runtime,start,'POST','/api/v1/storage/trash/trash-task-task-quarry/restore');
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))`,'Undo did not restore the task');
  assert.equal(runtime.archivedTasks.has('task-quarry'),false);
  // The Delete key on a focused row does the same.
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} [data-tree-focus]').focus()`);
  start=runtime.requests.length;
  await pressKey(client,'Delete');
  await waitForRequest(runtime,start,'DELETE','/api/v1/tasks/task-quarry');
  await waitFor(client,`!document.querySelector('${treeRow('t:task-quarry')}')`,'the Delete key did not delete the task');
}));

test('a task menu near the bottom opens clear of the toast and upload tray', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-menu-notices',width:1280,height:620,quarryInJohnson:true},async({client,origin})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))&&Boolean(document.querySelector('${treeRow('t:task-johnson')}'))`,'tasks unavailable');
  const overlap=`(()=>{const menu=document.querySelector('details.task-more-actions[open] > .project-more-menu').getBoundingClientRect();return[...document.querySelectorAll('#workspace-notices > *')].filter(item=>{const r=item.getBoundingClientRect();return r.width&&r.height&&r.left<menu.right&&r.right>menu.left&&r.top<menu.bottom&&r.bottom>menu.top;}).length;})()`;
  // A tray the size of the real one, and the toast above it.
  await client.evaluate(`(()=>{const tray=document.createElement('aside');tray.className='task-transfer-tray';tray.innerHTML='<strong>Testing and Examples</strong><p>copying photos</p><progress max="100" value="40"></progress><div class="row-actions"><button type="button">View upload</button><button type="button">Stop / discard</button></div>';document.querySelector('#workspace-notices').append(tray);const toast=document.querySelector('#workspace-toast');toast.textContent='Task restarted';toast.style.display='flex';})()`);
  for(const key of ['t:task-quarry','t:task-johnson']){
    await client.evaluate(`(()=>{const row=document.querySelector('${treeRow(key)}');row.scrollIntoView({block:'end'});window.scrollBy(0,0);})()`);
    await client.evaluate(`document.querySelector('${treeRow(key)} details.task-more-actions > summary').click()`);
    await waitFor(client,`Boolean(document.querySelector('${treeRow(key)} details.task-more-actions[open]'))`,'menu did not open');
    await new Promise(resolve=>setTimeout(resolve,50));
    const debug=await client.evaluate(`JSON.stringify({menu:document.querySelector('details.task-more-actions[open] > .project-more-menu').getBoundingClientRect(),up:document.querySelector('details.task-more-actions[open]').className,max:document.querySelector('details.task-more-actions[open] > .project-more-menu').style.maxHeight,notices:[...document.querySelectorAll('#workspace-notices > *')].map(n=>n.getBoundingClientRect()),h:innerHeight})`);
    assert.equal(await client.evaluate(overlap),0,`${key}: the open menu overlaps a notice ${debug}`);
    const box=await client.evaluate(`(()=>{const r=document.querySelector('details.task-more-actions[open] > .project-more-menu').getBoundingClientRect();return{top:r.top,bottom:r.bottom,height:innerHeight};})()`);
    assert.ok(box.top>=0&&box.bottom<=box.height,`${key}: the menu leaves the window`);
    await treeScreenshot(client,`desktop-1280-task-menu-notices-${key.slice(2)}.png`);
    await client.evaluate(`document.querySelector('${treeRow(key)} details.task-more-actions > summary').click()`);
  }
  // The toast and the tray stack instead of overlapping each other.
  assert.equal(await client.evaluate(`(()=>{const a=document.querySelector('#workspace-toast').getBoundingClientRect(),b=document.querySelector('#workspace-notices > .task-transfer-tray').getBoundingClientRect();return a.bottom<=b.top;})()`),true);
}));

test('a task menu clamped by a short window scrolls inside itself', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-menu-clamped',width:1280,height:400,quarryInJohnson:true},async({client,origin})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-johnson')}'))`,'tasks unavailable');
  await client.evaluate(`(()=>{const toast=document.querySelector('#workspace-toast');toast.textContent='Task restarted';toast.style.display='flex';document.querySelector('${treeRow('t:task-johnson')}').scrollIntoView({block:'center'});})()`);
  await client.evaluate(`document.querySelector('${treeRow('t:task-johnson')} details.task-more-actions > summary').click()`);
  await waitFor(client,`document.querySelector('details.task-more-actions[open] > .project-more-menu')?.hasAttribute('data-max-height')`,'the menu was not clamped');
  await client.evaluate(`(()=>{const menu=document.querySelector('details.task-more-actions[open] > .project-more-menu');menu.scrollTop=60;menu.dispatchEvent(new Event('scroll'));})()`);
  await new Promise(resolve=>setTimeout(resolve,80));
  assert.equal(await client.evaluate(`document.querySelector('details.task-more-actions[open] > .project-more-menu').scrollTop`),60);
}));

test('Duplicate opens a pre-filled task dialog and creates the copy in the same folder only when started', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-duplicate',width:1440,height:900,
  seed:processing=>{const folder=processing.createProjectFolder('project-quarry',{displayName:'Benches'},'staff');processing.moveTaskToFolder('task-quarry',folder.id,'staff');return{folder};},
  configure:runtime=>{
    // A node that can take a submission now: Viewer outputs supported and a fresh health check.
    const node=structuredClone(fixtures.providers[0]);node.runtimeHealthAt=new Date().toISOString();node.capabilities.options.push(...['pc-ept','gltf','3d-tiles'].map(name=>({name,type:'bool',value:true})));runtime.providers=[node];
    runtime.taskOverrides={'task-quarry':{latestAttempt:{id:'attempt-quarry',attemptNumber:1,providerId:'provider-nodeodm',presetId:'preset-fast',status:'ready_for_review',options:{dsm:true,'feature-quality':'medium','pc-ept':true,gltf:true,'3d-tiles':true},createdAt:'2026-08-18T12:00:00.000Z',updatedAt:'2026-08-18T12:05:00.000Z'}}};}},
  async({client,runtime,origin,folder})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-quarry&folder=${folder.id}`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))`,'task unavailable');
  const parentOf=key=>client.evaluate(`document.querySelector('${treeRow(key)}')?.dataset.treeParent||null`);
  const originalParent=await parentOf('t:task-quarry');assert.match(String(originalParent),/^f:/,'the original sits in a folder');
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} details.task-more-actions').open=true`);
  const start=runtime.requests.length;
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} [data-action="duplicate-task"]').click()`);
  await waitFor(client,`document.querySelector('dialog.new-task-modal[open] h2')?.textContent==='Duplicate task'`,'Duplicate did not open the task dialog');
  await waitFor(client,`document.querySelector('dialog.new-task-modal [name="providerId"]')?.value==='provider-nodeodm'`,'the original node was not selected');
  const form=await client.evaluate(`(()=>{const dialog=document.querySelector('dialog.new-task-modal'),form=dialog.querySelector('form');
    const modified=[...dialog.querySelectorAll('.task-options-list fieldset')].filter(row=>row.querySelector('span.form-note')?.textContent).map(row=>{const control=row.querySelector('select,input');return[row.querySelector('legend').textContent,control.type==='checkbox'?control.checked:control.value]});
    return{name:form.elements.taskDisplayName.value,source:[...form.elements.existingDataset.options].map(option=>option.value),sourceVisible:!dialog.querySelector('[data-source-panel="existing"]').hidden,
      otherSourcesHidden:[...dialog.querySelectorAll('[data-source-panel="pc"],[data-source-panel="server"],.task-source-actions')].every(element=>element.hidden),
      selection:dialog.querySelector('[data-selection]').textContent,sharedNote:dialog.querySelector('[data-shared-source-note]')?.textContent,preset:form.elements.presetId.value,modified,submit:form.querySelector('button[type="submit"]').textContent}})()`);
  assert.deepEqual(form,{name:'Quarry reconstruction (copy)',source:['dataset-quarry'],sourceVisible:true,otherSourcesHidden:true,selection:'Uses the same source photos as the original task. Nothing is copied.',sharedNote:'Tasks that share source photos can’t be moved to another project.',preset:'preset-fast',modified:[['dsm',true],['feature-quality','medium']],submit:'Start processing'});
  // Opening the dialog creates nothing and starts nothing.
  assert.deepEqual(runtime.requests.slice(start).filter(item=>item.method!=='GET'&&!item.path.endsWith('/capabilities/refresh')),[]);
  await client.evaluate(`document.querySelector('dialog.new-task-modal button[type="submit"]').click()`);
  await waitForRequest(runtime,start,'POST','/api/v1/task-submissions');
  const submission=runtime.requests.slice(start).find(item=>item.method==='POST'&&item.path==='/api/v1/task-submissions');
  assert.deepEqual({...submission.body,submissionId:typeof submission.body.submissionId},{submissionId:'string',projectId:'project-quarry',datasetId:'dataset-quarry',taskDisplayName:'Quarry reconstruction (copy)',providerId:'provider-nodeodm',presetId:'preset-fast',options:{dsm:true,'feature-quality':'medium'},folderId:folder.id,duplicateOfTaskId:'task-quarry'});
  assert.equal(runtime.requests.slice(start).filter(item=>item.method==='POST'&&item.path==='/api/v1/datasets').length,0,'no source set is created');
  // The copy appears beside the original, in the same folder, and opens.
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-submitted-1')}'))&&!document.querySelector('dialog.new-task-modal')`,'the copy did not appear');
  assert.equal(await parentOf('t:task-submitted-1'),originalParent);
  await waitFor(client,`new URL(location.href).searchParams.get('task')==='task-submitted-1'`,'the copy did not open');
}));

test('Reprocess reruns a published task on its photos with changed options', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-reprocess',width:1440,height:900,
  configure:runtime=>{
    const node=structuredClone(fixtures.providers[0]);node.runtimeHealthAt=new Date().toISOString();node.capabilities.options.push(...['pc-ept','gltf','3d-tiles'].map(name=>({name,type:'bool',value:true})));runtime.providers=[node];
    runtime.taskOverrides={'task-quarry':{latestAttempt:{id:'attempt-quarry',attemptNumber:1,providerId:'provider-nodeodm',presetId:'preset-fast',status:'published',options:{dsm:true,'feature-quality':'medium','pc-ept':true,gltf:true,'3d-tiles':true},createdAt:'2026-08-18T12:00:00.000Z',updatedAt:'2026-08-18T12:05:00.000Z'}}};}},
  async({client,runtime,origin})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-quarry`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))`,'task unavailable');
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} details.task-more-actions').open=true`);
  assert.equal(await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} [data-action="reprocess-task"]').getAttribute('aria-disabled')`),null);
  const start=runtime.requests.length;
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} [data-action="reprocess-task"]').click()`);
  await waitFor(client,`document.querySelector('dialog[aria-label="Reprocess task"][open] [name="providerId"]')?.value==='provider-nodeodm'`,'Reprocess did not open with the last node');
  const form=await client.evaluate(`(()=>{const dialog=document.querySelector('dialog[aria-label="Reprocess task"]');
    const modified=[...dialog.querySelectorAll('.task-options-list fieldset')].filter(row=>row.querySelector('span.form-note')?.textContent).map(row=>{const control=row.querySelector('select,input');return[row.querySelector('legend').textContent,control.type==='checkbox'?control.checked:control.value]});
    return{title:dialog.querySelector('h2').textContent,preset:dialog.querySelector('[name="presetId"]').value,modified,photoControls:dialog.querySelectorAll('[data-source],input[type="file"]').length,optionsOpen:dialog.querySelector('.task-options-editor').open,submit:dialog.querySelector('button[type="submit"]').textContent}})()`);
  assert.deepEqual(form,{title:'Reprocess',preset:'preset-fast',modified:[['dsm',true],['feature-quality','medium']],photoControls:0,optionsOpen:true,submit:'Reprocess'});
  assert.deepEqual(runtime.requests.slice(start).filter(item=>item.method!=='GET'&&!item.path.endsWith('/capabilities/refresh')),[],'opening starts nothing');
  await treeScreenshot(client,'desktop-1440-reprocess-dialog.png');
  // Change one option, then rerun.
  await client.evaluate(`(()=>{const row=[...document.querySelectorAll('dialog[aria-label="Reprocess task"] .task-options-list fieldset')].find(item=>item.querySelector('legend').textContent==='dsm');const box=row.querySelector('input');box.checked=false;box.dispatchEvent(new Event('change'));document.querySelector('dialog[aria-label="Reprocess task"] button[type="submit"]').click();})()`);
  await waitForRequest(runtime,start,'POST','/api/v1/tasks/task-quarry/attempts');
  const rerun=runtime.requests.slice(start).find(item=>item.method==='POST'&&item.path==='/api/v1/tasks/task-quarry/attempts');
  assert.deepEqual(rerun.body,{providerId:'provider-nodeodm',presetId:'preset-fast',options:{'feature-quality':'medium'}});
  assert.equal(runtime.requests.slice(start).filter(item=>item.method==='POST'&&['/api/v1/datasets','/api/v1/task-submissions','/api/v1/dataset-imports/copy'].includes(item.path)).length,0,'no photos are uploaded or copied');
  await waitFor(client,`!document.querySelector('dialog[aria-label="Reprocess task"]')`,'the dialog did not close');
  await treeScreenshot(client,'desktop-1440-reprocess-done.png');
}));

test('on a phone, Reprocess fits the screen', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-reprocess-phone',width:390,height:844,mobile:true,
  configure:runtime=>{const node=structuredClone(fixtures.providers[0]);node.runtimeHealthAt=new Date().toISOString();node.capabilities.options.push(...['pc-ept','gltf','3d-tiles'].map(name=>({name,type:'bool',value:true})));runtime.providers=[node];
    runtime.taskOverrides={'task-quarry':{latestAttempt:{id:'attempt-quarry',attemptNumber:1,providerId:'provider-nodeodm',presetId:'preset-fast',status:'failed',options:{dsm:true},createdAt:'2026-08-18T12:00:00.000Z',updatedAt:'2026-08-18T12:05:00.000Z'}}};}},
  async({client,origin})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-quarry`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))`,'task unavailable');
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} details.task-more-actions').open=true`);
  await treeScreenshot(client,'phone-390-task-menu-reprocess.png');
  await client.evaluate(`document.querySelector('${treeRow('t:task-quarry')} [data-action="reprocess-task"]').click()`);
  await waitFor(client,`document.querySelector('dialog[aria-label="Reprocess task"][open] [name="providerId"]')?.value==='provider-nodeodm'`,'Reprocess did not open');
  assert.equal(await client.evaluate(`(()=>{const r=document.querySelector('dialog[aria-label="Reprocess task"]').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth;})()`),true,'the dialog overflows a 390px screen');
  await treeScreenshot(client,'phone-390-reprocess-dialog.png');
}));

test('on a phone, rows are 44px touch targets, drag is not offered and Move to… opens as a bottom sheet', {timeout:90000,skip:manualFixture}, async t=>withTreeBrowser(t,{name:'tree-phone',width:390,height:844,mobile:true,seed:processing=>{const folders=nestedFolders(processing);processing.moveTaskToFolder('task-quarry',folders.site.id,'staff');return folders;},quarryInJohnson:true},async({client,origin,top,site})=>{
  await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-johnson')}'))&&Boolean(document.querySelector('${treeRow(`f:${top.id}`)}'))`,'tree unavailable');
  assert.equal(await client.evaluate(`matchMedia('(pointer: coarse)').matches`),true);
  assert.equal(await client.evaluate(`document.querySelectorAll('[draggable="true"],[data-folder-drag]').length`),0,'drag is not offered on a phone');
  await client.evaluate(`document.querySelector('[data-action="folder-toggle"][data-id="${top.id}"]').click()`);
  await waitFor(client,`Boolean(document.querySelector('${treeRow(`f:${site.id}`)}'))`,'the folder did not open');
  await client.evaluate(`document.querySelector('[data-action="folder-toggle"][data-id="${site.id}"]').click()`);
  await waitFor(client,`Boolean(document.querySelector('${treeRow('t:task-quarry')}'))`,'the nested folder did not open');
  const small=await client.evaluate(`[...document.querySelectorAll('#project-list [data-tree-focus], #project-list .row-actions > button, #project-list .row-actions > details > summary, #project-list .task-quick-actions > button')].filter(element=>element.getClientRects().length).map(element=>[element.dataset.action||element.getAttribute('aria-label')||element.textContent.trim(),Math.round(element.getBoundingClientRect().height),Math.round(element.getBoundingClientRect().width)]).filter(([,height,width])=>height<44||width<44)`);
  assert.deepEqual(small,[],'every row target is at least 44px');
  assert.equal(await client.evaluate(`Math.max(document.documentElement.scrollWidth,document.body.scrollWidth)<=innerWidth`),true,'the tree overflows the phone width');
  await client.evaluate(`window.scrollTo(0,document.querySelector('#project-list').getBoundingClientRect().top+scrollY-120)`);
  await treeScreenshot(client,'phone-390-tree.png');
  // Row menus and Move to… open as bottom sheets.
  await client.evaluate(`(()=>{const menu=document.querySelector('${treeRow('t:task-johnson')} details.task-more-actions');menu.open=true;})()`);
  const menuBox=await client.evaluate(`(()=>{const box=document.querySelector('${treeRow('t:task-johnson')} .project-more-menu').getBoundingClientRect();return{left:Math.round(box.left),right:Math.round(box.right),bottom:Math.round(box.bottom),width:innerWidth,height:innerHeight}})()`);
  assert.ok(menuBox.left<=8&&menuBox.right>=menuBox.width-8&&menuBox.bottom>=menuBox.height-16,`the row menu is not a bottom sheet: ${JSON.stringify(menuBox)}`);
  await treeScreenshot(client,'phone-390-menu.png');
  await client.evaluate(`document.querySelector('${treeRow('t:task-johnson')} [data-action="folder-move-task"]').click()`);
  await waitFor(client,`document.querySelector('#workspace-modal')?.open&&Boolean(document.querySelector('#folder-move-form'))`,'Move to… did not open');
  const sheet=await client.evaluate(`(()=>{const modal=document.querySelector('#workspace-modal'),box=modal.getBoundingClientRect();return{sheet:modal.classList.contains('sheet-modal'),left:Math.round(box.left),width:Math.round(box.width),bottom:Math.round(box.bottom),viewport:innerWidth,height:innerHeight}})()`);
  assert.equal(sheet.sheet,true);
  assert.ok(sheet.left===0&&sheet.width===sheet.viewport&&Math.abs(sheet.bottom-sheet.height)<=1,`Move to… is not a bottom sheet: ${JSON.stringify(sheet)}`);
  await treeScreenshot(client,'phone-390-move-sheet.png');
}));

test('Move to… picks a project, then a folder, and asks before moving a published task in a real browser', {timeout:60000,skip:manualFixture}, async t=>{
  const executable=browserPath();if(!executable)return t.skip('Chromium-family browser required');
  const release=await acquireBrowserHarnessLock({root});let server,runtime,origin,profile,browser,client,folderServer,folderDb,folderRoot;
  try{
    const express=require('express'),auth=require('../server/auth'),{openDatabase}=require('../server/database'),{ViewerRepository}=require('../server/repository'),{ProcessingRepository}=require('../server/processingRepository'),{createProcessingApi}=require('../server/processingApi');
    folderRoot=mkdtempSync(path.join(tmpdir(),'viewer-move-api-'));folderDb=openDatabase(path.join(folderRoot,'viewer.sqlite'));
    const repository=new ViewerRepository(folderDb),processing=new ProcessingRepository(folderDb);
    processing.createAdminSession({tokenHash:auth.hashToken(token),subject:'ops:browser-audit',permissions:['viewer.projects.read','viewer.projects.write','viewer.datasets.write','viewer.processing.read','viewer.processing.write','viewer.processing.publish'],displayUnits:'imperial',expiresAt:new Date(Date.now()+60000).toISOString()});
    processing.createProject({id:'project-johnson',displayName:'Johnson Road Survey'});processing.createProject({id:'project-quarry',displayName:'Alpha Quarry'});
    const dataset=processing.createDataset({id:'dataset-johnson',projectId:'project-johnson',displayName:'Source',rootKey:'datasets',relativePath:'synthetic',storageMode:'managed'});processing.finalizeDataset(dataset.id,[],'a'.repeat(64));
    processing.createTask({id:'task-johnson',projectId:'project-johnson',datasetId:dataset.id,displayName:'Johnson reconstruction'});
    processing.createProjectFolder('project-johnson',{displayName:'Client folder'},'staff');
    const quarryFolder=processing.createProjectFolder('project-quarry',{displayName:'2026 reprocess'},'staff');
    const app=express();app.use(express.json());app.use(createProcessingApi({repository,processing,storage:{}}));folderServer=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    ({server,runtime,origin}=await startFixtureServer());runtime.folderProcessing=processing;runtime.folderBackend=`http://127.0.0.1:${folderServer.address().port}`;profile=mkdtempSync(path.join(tmpdir(),'ltds-viewer-browser-'));
    browser=spawnBrowser(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-sandbox','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{windowsHide:true,stdio:'ignore'});
    const devTools=await waitForDevTools(profile),target=await createDevToolsTarget(devTools);client=await CdpClient.connect(target.webSocketDebuggerUrl);
    await client.command('Page.enable');await client.command('Runtime.enable');await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`sessionStorage.setItem('ltds-viewer-admin-token',${JSON.stringify(token)});`});
    await client.command('Emulation.setDeviceMetricsOverride',{width:1280,height:860,deviceScaleFactor:1,mobile:false});
    await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
    await waitFor(client,`Boolean(document.querySelector('.task-more-actions [data-action="folder-move-task"][data-id="task-johnson"]:not([aria-disabled="true"])'))`,'Move to… menu action unavailable');
    assert.equal(await client.evaluate(`document.querySelector('.task-more-actions [data-action="folder-move-task"][data-id="task-johnson"]').textContent`),'Move to…');
    await client.evaluate(`(()=>{const menu=document.querySelector('[data-project-task="task-johnson"] .task-more-actions');menu.open=true;menu.querySelector('[data-action="folder-move-task"]').click();})()`);
    await waitFor(client,`Boolean(document.querySelector('#folder-move-form select[name="projectId"]'))`,'project picker unavailable');
    assert.deepEqual(await client.evaluate(`[...document.querySelector('#folder-move-form').elements.projectId.options].map(option=>[option.value,option.textContent])`),
      [['project-johnson','Johnson Road Survey (current)'],['project-quarry','Alpha Quarry']]);
    await client.evaluate(`(()=>{const select=document.querySelector('#folder-move-form').elements.projectId;select.value='project-quarry';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client,`(()=>{const f=document.querySelector('#folder-move-form');return !f.elements.folderId.disabled&&[...f.elements.folderId.options].some(option=>option.value==='${quarryFolder.id}')})()`,'destination project folders unavailable');
    assert.deepEqual(await client.evaluate(`[...document.querySelector('#folder-move-form').elements.folderId.options].map(option=>option.textContent)`),['Project root','2026 reprocess']);
    assert.equal(await client.evaluate(`document.querySelector('[data-move-project-note]').hidden`),false,'the cross-project note is shown');
    // A confirmation given for one destination is cleared when the destination project changes.
    await client.evaluate(`(()=>{const f=document.querySelector('#folder-move-form');f.elements.confirmSharingChange.checked=true;f.elements.projectId.value='project-johnson';f.elements.projectId.dispatchEvent(new Event('change',{bubbles:true}));f.elements.projectId.value='project-quarry';f.elements.projectId.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client,`!document.querySelector('#folder-move-form').elements.folderId.disabled`,'destination folders did not reload');
    assert.equal(await client.evaluate(`document.querySelector('#folder-move-form').elements.confirmSharingChange.checked`),false,'switching projects clears the sharing confirmation');
    await client.evaluate(`document.querySelector('#folder-move-form').elements.folderId.value='${quarryFolder.id}'`);
    if(process.env.LTDS_MOVE_PICKER_SCREENSHOT){const shot=await client.command('Page.captureScreenshot',{format:'png'});writeFileSync(process.env.LTDS_MOVE_PICKER_SCREENSHOT,Buffer.from(shot.data,'base64'));}
    // The fixture output is published, so the picker requires the sharing confirmation before any request.
    const beforeUnconfirmed=runtime.requests.length;
    await client.evaluate(`document.querySelector('#folder-move-form').requestSubmit()`);
    await waitFor(client,`!document.querySelector('[data-move-folder-status]').hidden`,'sharing confirmation was not requested');
    assert.equal(runtime.requests.slice(beforeUnconfirmed).some(request=>request.path==='/api/v1/tasks/task-johnson/project'),false);
    await client.evaluate(`(()=>{const f=document.querySelector('#folder-move-form');f.elements.confirmSharingChange.checked=true;f.requestSubmit();})()`);
    await waitFor(client,`!document.querySelector('#project-detail-project-johnson [data-project-task="task-johnson"]')&&document.querySelector('[data-tree-key="t:task-johnson"]')?.dataset.treeParent?.startsWith('f:')&&document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Alpha Quarry')`,'task did not leave the source project');
    const before=processing.getTask('task-johnson');
    assert.equal(before.projectId,'project-quarry');assert.equal(before.folderId,quarryFolder.id);assert.equal(processing.getDataset('dataset-johnson').projectId,'project-quarry');
    const moves=runtime.requests.filter(request=>request.path==='/api/v1/tasks/task-johnson/project');
    assert.deepEqual(moves.map(request=>request.body),[{projectId:'project-quarry',folderId:quarryFolder.id,expectedProjectId:'project-johnson',expectedFolderId:null,expectedFolderRevision:0,confirmSharingChange:true}]);
    // The fixture output is published, so Undo asks the same sharing question before it sends a confirmed request.
    const beforeUndo=runtime.requests.length;
    await confirmAppAction(client,runtime,'#workspace-folder-undo button',{title:'Move published task back'});
    await waitFor(client,`Boolean(document.querySelector('[data-tree-key="t:task-johnson"][data-tree-parent="p:project-johnson"]'))`,'Undo did not bring the task back');
    assert.deepEqual(runtime.requests.slice(beforeUndo).filter(request=>request.path==='/api/v1/tasks/task-johnson/project').map(request=>request.body),
      [{projectId:'project-johnson',folderId:null,expectedProjectId:'project-quarry',expectedFolderId:quarryFolder.id,expectedFolderRevision:1,undo:true,confirmSharingChange:true}]);
    assert.equal(processing.getTask('task-johnson').projectId,'project-johnson');assert.equal(processing.getTask('task-johnson').folderId,null);
  }finally{
    if(client)client.close();
    if(browser&&browser.exitCode===null&&browser.signalCode===null){const exited=new Promise(resolve=>browser.once('exit',resolve));if(process.platform==='win32')spawnSync('taskkill',['/PID',String(browser.pid),'/T','/F'],{stdio:'ignore',timeout:10000});else browser.kill();await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,5000))]);assert.ok(browser.exitCode!==null||browser.signalCode!==null,'owned browser must exit');}
    if(server){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}if(folderServer){folderServer.closeAllConnections?.();await new Promise(resolve=>folderServer.close(resolve));}folderDb?.close();if(folderRoot)rmSync(folderRoot,{recursive:true,force:true});try{await removeBrowserProfile(profile,t);}finally{release();}
  }
});

// While a move or Undo is in flight the user may focus something else; the landing move must leave it there.
test('a delayed move or Undo keeps focus on the control the user chose meanwhile in a real browser', {timeout:60000,skip:manualFixture}, async t=>{
  const executable=browserPath();if(!executable)return t.skip('Chromium-family browser required');
  const release=await acquireBrowserHarnessLock({root});let server,runtime,origin,profile,browser,client,folderServer,folderDb,folderRoot,openGate=null;
  try{
    const express=require('express'),auth=require('../server/auth'),{openDatabase}=require('../server/database'),{ViewerRepository}=require('../server/repository'),{ProcessingRepository}=require('../server/processingRepository'),{createProcessingApi}=require('../server/processingApi');
    folderRoot=mkdtempSync(path.join(tmpdir(),'viewer-move-held-api-'));folderDb=openDatabase(path.join(folderRoot,'viewer.sqlite'));
    const repository=new ViewerRepository(folderDb),processing=new ProcessingRepository(folderDb);
    processing.createAdminSession({tokenHash:auth.hashToken(token),subject:'ops:browser-audit',permissions:['viewer.projects.read','viewer.projects.write','viewer.datasets.write','viewer.processing.read','viewer.processing.write','viewer.processing.publish'],displayUnits:'imperial',expiresAt:new Date(Date.now()+60000).toISOString()});
    processing.createProject({id:'project-johnson',displayName:'Johnson Road Survey'});processing.createProject({id:'project-quarry',displayName:'Alpha Quarry'});
    const dataset=processing.createDataset({id:'dataset-johnson',projectId:'project-johnson',displayName:'Source',rootKey:'datasets',relativePath:'synthetic',storageMode:'managed'});processing.finalizeDataset(dataset.id,[],'a'.repeat(64));
    processing.createTask({id:'task-johnson',projectId:'project-johnson',datasetId:dataset.id,displayName:'Johnson reconstruction'});
    // A second task in the same list gives the user another task control to move to.
    const otherDataset=processing.createDataset({id:'dataset-quarry',projectId:'project-johnson',displayName:'Other source',rootKey:'datasets',relativePath:'synthetic-other',storageMode:'managed'});processing.finalizeDataset(otherDataset.id,[],'b'.repeat(64));
    processing.createTask({id:'task-quarry',projectId:'project-johnson',datasetId:otherDataset.id,displayName:'Quarry reconstruction'});
    const folder=processing.createProjectFolder('project-johnson',{displayName:'Client folder'},'staff');
    const app=express();app.use(express.json());app.use(createProcessingApi({repository,processing,storage:{}}));folderServer=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
    ({server,runtime,origin}=await startFixtureServer());runtime.folderProcessing=processing;runtime.folderBackend=`http://127.0.0.1:${folderServer.address().port}`;profile=mkdtempSync(path.join(tmpdir(),'ltds-viewer-browser-'));
    // Unpublished, so moves across projects and their Undo need no sharing confirmation.
    runtime.outputs=runtime.outputs.filter(output=>output.taskId!=='task-johnson');
    browser=spawnBrowser(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-sandbox',FINE_POINTER_SWITCH,'--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{windowsHide:true,stdio:'ignore'});
    const devTools=await waitForDevTools(profile),target=await createDevToolsTarget(devTools);client=await CdpClient.connect(target.webSocketDebuggerUrl);
    await client.command('Page.enable');await client.command('Runtime.enable');await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`sessionStorage.setItem('ltds-viewer-admin-token',${JSON.stringify(token)});`});
    await client.command('Emulation.setDeviceMetricsOverride',{width:1280,height:860,deviceScaleFactor:1,mobile:false});
    await client.command('Page.navigate',{url:`${origin}/workspace?section=dashboard&project=project-johnson`});
    // The moved row at the project's top level; a move into the folder takes it out of that list.
    const moved='[data-tree-key="t:task-johnson"][data-tree-parent="p:project-johnson"]',otherTask='[data-action="toggle-task"][data-id="task-quarry"]',filter='#project-filter';
    await waitFor(client,`Boolean(document.querySelector('${moved}'))&&Boolean(document.querySelector('${otherTask}'))&&Boolean(document.querySelector('[data-tree-key="f:${folder.id}"]'))`,'tasks and folder unavailable');
    const hold=()=>{let open;runtime.taskMoveResponseGate=new Promise(resolve=>{open=resolve;});openGate=()=>{runtime.taskMoveResponseGate=null;openGate=null;open();};};
    const focusOn=async selector=>assert.equal(await client.evaluate(`(()=>{const element=document.querySelector(${JSON.stringify(selector)});element.focus();return document.activeElement===element})()`),true,`could not focus ${selector}`);
    const focusedOn=selector=>client.evaluate(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`);
    const land=async(label,rowPresent,pathname)=>{
      await armRowChange(client,moved,rowPresent);
      openGate();
      await waitFor(client,`!document.querySelector('#workspace').hasAttribute('aria-busy')`,`${label}: move did not settle`);
      await waitFor(client,`${rowPresent?'':'!'}document.querySelector('${moved}')`,`${label}: task list did not update`);
      await assertRowChangeWithin(client,pathname,label);
    };
    const folderPath='/api/v1/tasks/task-johnson/folder',projectPath='/api/v1/tasks/task-johnson/project';
    const dragTaskTo=folderId=>client.evaluate(`(()=>{
      const transfer=new DataTransfer(),handle=document.querySelector('[data-folder-drag][data-id="task-johnson"]');
      handle.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:transfer}));
      const target=document.querySelector(${JSON.stringify(`[data-tree-key="f:${folder.id}"]`)});
      target.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:transfer}));
      target.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
    })()`);

    // 1. Folder move: the user moves to another task's control before the response.
    hold();let start=runtime.requests.length;
    await dragTaskTo(folder.id);
    await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/folder');
    await focusOn(otherTask);
    await land('folder move',false,folderPath);
    assert.equal(processing.getTask('task-johnson').folderId,folder.id);
    assert.equal(await focusedOn(otherTask),true,'folder move kept focus on the other task');

    // 2. Folder Undo: the user moves to the project filter before the response.
    await waitFor(client,`Boolean(document.querySelector('#workspace-folder-undo button'))`,'folder Undo unavailable');
    hold();start=runtime.requests.length;
    await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
    await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/folder');
    await focusOn(filter);
    await land('folder Undo',true,folderPath);
    assert.equal(processing.getTask('task-johnson').folderId,null);
    assert.equal(await focusedOn(filter),true,'folder Undo kept focus on the filter');

    // 3. Move to another project: the user closes the dialog and moves to the filter before the response.
    await waitFor(client,`Boolean(document.querySelector('.task-more-actions [data-action="folder-move-task"][data-id="task-johnson"]:not([aria-disabled="true"])'))`,'Move to… unavailable');
    await client.evaluate(`(()=>{const menu=document.querySelector('${moved} .task-more-actions');menu.open=true;menu.querySelector('[data-action="folder-move-task"]').click();})()`);
    await waitFor(client,`Boolean(document.querySelector('#folder-move-form select[name="projectId"]'))`,'project picker unavailable');
    await client.evaluate(`(()=>{const select=document.querySelector('#folder-move-form').elements.projectId;select.value='project-quarry';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client,`!document.querySelector('#folder-move-form').elements.folderId.disabled`,'destination folders unavailable');
    hold();start=runtime.requests.length;
    await client.evaluate(`document.querySelector('#folder-move-form').requestSubmit()`);
    await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
    await client.evaluate(`document.querySelector('#workspace-modal').close()`);
    await focusOn(filter);
    await client.evaluate(`(()=>{const input=document.querySelector('${filter}');input.value='Jo';input.dispatchEvent(new Event('input',{bubbles:true}));input.setSelectionRange(1,1);})()`);
    await land('project move',false,projectPath);
    assert.equal(processing.getTask('task-johnson').projectId,'project-quarry');
    assert.deepEqual(await client.evaluate(`[document.activeElement.id,document.activeElement.value,document.activeElement.selectionStart]`),['project-filter','Jo',1],'project move kept focus, text and caret in the filter');
    await client.evaluate(`(()=>{const input=document.querySelector('${filter}');input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);

    // 4. Undo of the project move: the user moves to another task's control before the response.
    await waitFor(client,`document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Alpha Quarry')`,'project Undo unavailable');
    hold();start=runtime.requests.length;
    await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
    await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
    await focusOn(otherTask);
    await land('project Undo',true,projectPath);
    assert.equal(processing.getTask('task-johnson').projectId,'project-johnson');
    assert.equal(await focusedOn(otherTask),true,'project Undo kept focus on the other task');

    // 5. Nothing held focus and the move removed no focused control: focus stays where it was.
    await client.evaluate(`document.activeElement.blur()`);
    hold();start=runtime.requests.length;
    await dragTaskTo(folder.id);
    await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/folder');
    await land('unfocused move',false,folderPath);
    assert.equal(await client.evaluate(`document.activeElement===document.body`),true,'an unfocused move does not take focus');

    // 6. Undo of a project move while another, expanded task's menu has focus: the render replaces it.
    // The move opened the folder, so the task is visible inside it.
    await waitFor(client,`document.querySelector('[data-tree-key="t:task-johnson"]')?.dataset.treeParent==='f:${folder.id}'&&Boolean(document.querySelector('.task-more-actions [data-action="folder-move-task"][data-id="task-johnson"]:not([aria-disabled="true"])'))`,'Move to… unavailable in the folder');
    await client.evaluate(`(()=>{const menu=document.querySelector('[data-tree-key="t:task-johnson"] .task-more-actions');menu.open=true;menu.querySelector('[data-action="folder-move-task"]').click();})()`);
    await waitFor(client,`Boolean(document.querySelector('#folder-move-form select[name="projectId"]'))`,'project picker unavailable');
    await client.evaluate(`(()=>{const select=document.querySelector('#folder-move-form').elements.projectId;select.value='project-quarry';select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await waitFor(client,`!document.querySelector('#folder-move-form').elements.folderId.disabled`,'destination folders unavailable');
    await client.evaluate(`document.querySelector('#folder-move-form').requestSubmit()`);
    await waitFor(client,`document.querySelector('#workspace-folder-undo')?.textContent.includes('Task moved to Alpha Quarry')&&!document.querySelector('#workspace').hasAttribute('aria-busy')`,'second project move did not settle');
    await waitFor(client,`Boolean(document.querySelector('${otherTask}'))`,'other task unavailable at the top level');
    await client.evaluate(`document.querySelector('${otherTask}').click()`);
    const otherMenu='[data-project-task="task-quarry"] .task-more-actions > summary';
    // Expanding loads the task, repaints and focuses its toggle; let that finish before the user moves on.
    await waitFor(client,`document.querySelector('[data-project-task="task-quarry"]')?.classList.contains('expanded')&&Boolean(document.querySelector('[data-project-task="task-quarry"] .task-facts'))&&document.activeElement===document.querySelector('${otherTask}')&&Boolean(document.querySelector('${otherMenu}'))`,'other task did not finish expanding');
    await client.evaluate(`(()=>{const summary=document.querySelector('${otherMenu}');window.__heldFocus=summary;summary.focus();})()`);
    assert.equal(await client.evaluate(`document.activeElement===window.__heldFocus`),true);
    hold();start=runtime.requests.length;
    await client.evaluate(`document.querySelector('#workspace-folder-undo button').click()`);
    await waitForRequest(runtime,start,'PATCH','/api/v1/tasks/task-johnson/project');
    await land('project Undo with a task menu focused',false,projectPath);
    assert.equal(processing.getTask('task-johnson').projectId,'project-johnson');
    assert.equal(await client.evaluate(`!window.__heldFocus.isConnected&&document.activeElement===document.querySelector('${otherMenu}')`),true,'the re-rendered menu of the same task keeps focus');

    // 7. The shipped focus locator, run in this browser on the shipped disclosure markup: a full
    // render finds the same non-first disclosure again; an unnamed or ambiguous control is never guessed.
    const shipped=readFileSync(path.join(root,'workspace-projects.js'),'utf8');
    const slice=(from,to)=>{const start=shipped.indexOf(from),end=shipped.indexOf(to,start);assert.ok(start>=0&&end>start,`missing ${from}`);return shipped.slice(start,end);};
    const helpers=slice('function disclosureAttributes(','\nfunction bindTaskDisclosures(')+'\n'+slice('function focusLocator(','\n// A move moves focus only');
    const located=await client.evaluate(`(()=>{
      const content=document.createElement('div');document.body.append(content);
      const state={taskDisclosures:{}},esc=value=>String(value).replace(/[&<>"']/g,character=>'&#'+character.charCodeAt(0)+';');
      ${helpers}
      const markup='<article data-project-task="task-quarry"><details class="task-more-actions"><summary>Other</summary></details>'+
        taskDisclosurePanel('task-quarry','settings','Settings','<p>One</p>')+taskDisclosurePanel('task-quarry','history','History','<p>Two</p>')+
        '<button type="button" data-action="same">Same</button><button type="button" data-action="same">Same</button></article>';
      content.innerHTML=markup;
      const disclosure=content.querySelector('[data-task-disclosure="history"] > summary'),generic=content.querySelector('.task-more-actions > summary'),twin=content.querySelector('button');
      const locate=[focusLocator(disclosure),focusLocator(generic),focusLocator(twin)];
      content.innerHTML=markup;
      const found=locate[0]?.();
      const result={disclosure:Boolean(found&&found!==disclosure&&found===content.querySelector('[data-task-disclosure="history"] > summary')),generic:locate[1],twin:locate[2]};
      content.remove();return result;
    })()`);
    assert.deepEqual(located,{disclosure:true,generic:null,twin:null},'disclosures are found by name; unnamed and ambiguous controls are not guessed');
    assert.deepEqual(client.events.filter(event=>event.method==='Runtime.exceptionThrown'),[]);
  }finally{
    openGate?.();
    if(client)client.close();
    if(browser&&browser.exitCode===null&&browser.signalCode===null){const exited=new Promise(resolve=>browser.once('exit',resolve));if(process.platform==='win32')spawnSync('taskkill',['/PID',String(browser.pid),'/T','/F'],{stdio:'ignore',timeout:10000});else browser.kill();await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,5000))]);assert.ok(browser.exitCode!==null||browser.signalCode!==null,'owned browser must exit');}
    if(server){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}if(folderServer){folderServer.closeAllConnections?.();await new Promise(resolve=>folderServer.close(resolve));}folderDb?.close();if(folderRoot)rmSync(folderRoot,{recursive:true,force:true});try{await removeBrowserProfile(profile,t);}finally{release();}
  }
});

test('project-first workspace is interactive and overflow-free in real desktop and mobile browsers', { timeout: 180_000, skip: manualFixture }, async t => {
  const executable = browserPath();
  if (!executable) {
    t.skip('Set CHROME_PATH or EDGE_PATH to a Chromium-family browser to run the real browser verification.');
    return;
  }

  const releaseBrowserLock = await acquireBrowserHarnessLock({ root });
  let server, runtime, origin, profile, browser;
  try {
    ({ server, runtime, origin } = await startFixtureServer());
    profile = mkdtempSync(path.join(tmpdir(), 'ltds-viewer-browser-'));
    browser = spawnBrowser(executable, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--no-sandbox',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    const devTools = await waitForDevTools(profile);
    const requestedViewport = process.env.LTDS_WORKSPACE_BROWSER_VIEWPORT;
    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, mobile: false },
      { name: '390px mobile', width: 390, height: 844, mobile: true },
      { name: '320px mobile', width: 320, height: 720, mobile: true },
    ].filter(viewport => !requestedViewport || viewport.name === requestedViewport)) await t.test(viewport.name, () => verifyViewport(devTools, origin, viewport, runtime));
  } finally {
    try {
      if (browser && browser.exitCode === null && browser.signalCode === null) {
        const exited = new Promise(resolve => browser.once('exit', resolve));
        // The whole process tree: a plain kill leaves Edge's browser process running on Windows.
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 });
        else browser.kill();
        await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5_000))]);
      }
    } finally {
      releaseBrowserLock();
    }
    if (server) await new Promise(resolve => server.close(resolve));
    await removeBrowserProfile(profile, t);
  }
});

test('orthophoto preview settles on the mounted task after navigation during decoding', { timeout: 60_000, skip: manualFixture }, async t => {
  const executable = browserPath();
  if (!executable) { t.skip('Chrome or Edge is required for preview lifecycle browser QA.'); return; }
  const releaseBrowserLock = await acquireBrowserHarnessLock({ root });
  let server, runtime, origin, profile, browser, releaseResponse;
  try {
    ({ server, runtime, origin } = await startFixtureServer());
    profile = mkdtempSync(path.join(tmpdir(), 'ltds-viewer-browser-'));
    browser = spawnBrowser(executable, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--no-sandbox',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    const devTools = await waitForDevTools(profile);
    for (const fail of [false, true]) await t.test(fail ? 'failed response updates replacement preview' : 'decoded response updates replacement preview', async () => {
      runtime.requests = [];
      runtime.failOrthophotoResponse = fail;
      runtime.orthophotoResponseGate = new Promise(resolve => { releaseResponse = resolve; });
      const target = await createDevToolsTarget(devTools);
      const client = await CdpClient.connect(target.webSocketDebuggerUrl);
      try {
        await client.command('Page.enable');
        await client.command('Runtime.enable');
        await client.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await client.command('Page.addScriptToEvaluateOnNewDocument', { source: `sessionStorage.setItem('ltds-viewer-admin-token', ${JSON.stringify(token)});` });
        await client.command('Page.navigate', { url: `${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson` });
        await waitForRequest(runtime, 0, 'GET', '/api/v1/processing/outputs/output-johnson/assets/ortho');
        await waitFor(client, "document.querySelector('.compact-task-detail .task-facts') !== null", 'Initial task details did not settle');
        await client.evaluate(`window.__firstPreview=document.querySelector('.task-ortho-preview canvas'); document.querySelector('[data-section="background"]').click()`);
        await waitFor(client, "document.querySelector('#import-activity') !== null", 'Background route did not replace the task');
        await client.evaluate(`history.back()`);
        await waitFor(client, "Boolean(document.querySelector('.task-ortho-preview canvas'))", 'Returning to Dashboard did not restore the pending preview');
        assert.equal(await client.evaluate(`!window.__firstPreview.isConnected && window.__firstPreview !== document.querySelector('.task-ortho-preview canvas')`), true, 'Navigation must replace the captured preview while its response is pending');
        releaseResponse();
        if (fail) {
          await waitFor(client, "document.querySelector('.task-ortho-preview.unavailable')?.textContent.includes('Preview unavailable')", 'Failed decode did not update the mounted replacement preview');
          assert.equal(await client.evaluate(`document.querySelector('.task-ortho-preview.loading') === null`), true);
        } else {
          await waitFor(client, "document.querySelector('.task-ortho-preview canvas')?.getAttribute('aria-label') === 'Published orthophoto preview' || (()=>{const image=document.querySelector('.task-ortho-preview img');return Boolean(image?.complete && image.naturalWidth>0)})()", 'Successful decode did not update the mounted replacement preview');
          assert.equal(await client.evaluate(`(() => {const canvas=document.querySelector('.task-ortho-preview canvas'),image=document.querySelector('.task-ortho-preview img');return canvas ? [...canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data].some(value=>value>0) : Boolean(image?.complete && image.naturalWidth>0)})()`), true, 'Mounted preview must contain decoded pixels');
        }
        assert.equal(runtime.requests.filter(item => item.path === '/api/v1/processing/outputs/output-johnson/assets/ortho').length, 1, 'Rerender must reuse one in-flight decode rather than issuing duplicate reads');
      } finally {
        releaseResponse?.();
        await closeDevToolsTarget(client);
      }
    });
  } finally {
    releaseResponse?.();
    if (browser && browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise(resolve => browser.once('exit', resolve));
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 });
      else browser.kill();
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5_000))]);
    }
    releaseBrowserLock();
    if (server) await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
    await removeBrowserProfile(profile, t);
  }
});

test('companion product restore is explicit, immutable-version scoped, and permission-safe in a real browser', { timeout: 120_000, skip: manualFixture }, async t => {
  const executable = browserPath();
  if (!executable) { t.skip('Chrome or Edge is required for companion repair browser QA.'); return; }
  const releaseBrowserLock = await acquireBrowserHarnessLock({ root });
  let server, runtime, origin, profile, browser;
  try {
    ({ server, runtime, origin } = await startFixtureServer());
    profile = mkdtempSync(path.join(tmpdir(), 'ltds-viewer-browser-'));
    browser = spawnBrowser(executable, [
      '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--no-sandbox',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    const devTools = await waitForDevTools(profile);
    const endpoint = '/api/v1/processing/outputs/output-johnson/companion-repair-attempts';
    const readOnly = ['viewer.projects.read', 'viewer.datasets.read', 'viewer.processing.read', 'viewer.providers.read'];
    const cases = [
      { name: 'explicit new-version restore', click: 'create' },
      { name: 'pending restore suppresses duplicate creation', status: 'queued' },
      { name: 'failed restore retries its existing operation', status: 'failed', click: 'retry' },
      { name: 'legacy companion operation still retries correctly', status: 'failed', click: 'retry', legacy: true },
      { name: 'read-only does not expose creation', readOnly: true },
      { name: 'read-only does not expose failed-operation retry', status: 'failed', readOnly: true },
      { name: 'exhausted retry remains failed without offering another version', status: 'failed', retryable: false },
      { name: 'source rejection restores an actionable control', click: 'create', reject: true },
    ];
    for (const scenario of cases) await t.test(scenario.name, async () => {
      let releaseTaskDetail;
      // Force one slow detail response so opening Settings cannot accidentally
      // rely on the speed of the synthetic server or Chromium scheduling.
      runtime.taskDetailResponseGate = scenario.reject
        ? new Promise(resolve => { releaseTaskDetail = resolve; }) : null;
      runtime.requests = [];
      runtime.permissions = scenario.readOnly ? readOnly : null;
      runtime.rejectCompanionRepair = Boolean(scenario.reject);
      runtime.derivatives = [];
      runtime.outputs = structuredClone(fixtures.outputs);
      Object.assign(runtime.outputs[0], {
        assetKinds: ['tiles'], lod: { status: 'available' },
        companionRepairAction: { kind: 'new_version', eligible: true, endpoint, missingAssetKinds: ['ortho', 'dsm', 'dtm', 'ept'] },
      });
      runtime.operations = scenario.status ? [{
        id: 'operation-companion', type: scenario.legacy ? 'companion_repair' : 'lod_recovery',
        companionRepair: !scenario.legacy, projectId: 'project-johnson',
        sourceOutputId: 'output-johnson', status: scenario.status, phase: scenario.status,
        retryable: scenario.retryable !== false, progress: 0,
        errorMessage: scenario.status === 'failed' ? 'Retained companion source verification failed.' : null,
        source: { kind: 'existing_model', browserTransferRequired: false, transferComplete: true },
        attemptCount: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      }] : [];
      const originalOutput = structuredClone(runtime.outputs[0]);
      const target = await createDevToolsTarget(devTools);
      const client = await CdpClient.connect(target.webSocketDebuggerUrl);
      try {
        await client.command('Page.enable');
        await client.command('Runtime.enable');
        await client.command('Page.addScriptToEvaluateOnNewDocument', {
          source: `sessionStorage.setItem('ltds-viewer-admin-token', ${JSON.stringify(token)});`,
        });
        await client.command('Page.navigate', { url: `${origin}/workspace?section=dashboard&project=project-johnson&task=task-johnson` });
        await waitFor(client, `Boolean(document.querySelector('.task-quick-actions')) && !document.querySelector('#workspace').hasAttribute('aria-busy')`, 'Task output actions did not load');
        assert.equal(runtime.requests.filter(request => request.method === 'POST').length, 0, 'Page load must never create/retry/import/publish work');
        assert.equal(await client.evaluate(`Boolean(document.querySelector('.task-quick-actions [data-action="restore-products"], .task-quick-actions [data-action="retry-operation"]'))`), false, 'Recovery actions belong in Task settings, not beside View');
        await waitFor(client, `Boolean(document.querySelector('[data-action="task-settings"]'))`, 'Task settings navigation did not load');
        await client.evaluate(`document.querySelector('[data-action="task-settings"]').click()`);
        await waitFor(client, `new URL(location.href).searchParams.get('panel')==='settings' && Boolean(document.querySelector('.task-workspace-page'))`, 'Task settings route did not load');
        if (scenario.reject) {
          await waitForRequest(runtime, 0, 'GET', '/api/v1/tasks/task-johnson');
          assert.equal(await client.evaluate(`document.querySelector('.task-workspace-page')?.textContent.includes('Loading authoritative task details')`), true, 'Settings must expose the pending detail state');
          assert.equal(await client.evaluate(`document.querySelectorAll('.task-workspace-page button').length`), 0, 'The loading placeholder is not the settled action list');
          releaseTaskDetail();
        }
        await waitFor(client, `Boolean(document.querySelector('.task-workspace-page .task-options'))`, 'Authoritative task settings did not finish loading');
        assert.equal(runtime.requests.filter(request => request.method === 'POST').length, 0, 'Opening settings must never create/retry/import/publish work');
        const actions = await client.evaluate(`Array.from(document.querySelectorAll('.task-workspace-page button'), button => ({ text: button.textContent, action: button.dataset.action, disabled: button.disabled, title: button.title }))`);
        if (scenario.readOnly) {
          assert.equal(actions.some(button => ['restore-products', 'retry-operation'].includes(button.action)), false, JSON.stringify(actions));
        } else if (scenario.status === 'queued') {
          assert.ok(actions.some(button => button.text === 'Restoring products…' && button.disabled), JSON.stringify(actions));
          assert.equal(actions.some(button => button.action === 'restore-products'), false);
        } else if (scenario.retryable === false) {
          assert.ok(actions.some(button => button.text === 'Product restore failed' && button.disabled), JSON.stringify(actions));
        } else if (scenario.click === 'retry') {
          assert.ok(actions.some(button => button.action === 'retry-operation' && button.text === 'Retry product restore'), JSON.stringify(actions));
          await client.evaluate(`document.querySelector('.task-workspace-page [data-action="retry-operation"]').click()`);
          await waitForRequest(runtime, 0, 'POST', '/api/v1/operations/operation-companion/retry');
          assert.equal(runtime.requests.some(request => request.path === endpoint), false, 'Retry must not create a second restore version');
        } else {
          assert.ok(actions.some(button => button.action === 'restore-products' && button.title.includes('new version')), JSON.stringify(actions));
          await client.evaluate(`(() => { const button=document.querySelector('.task-workspace-page [data-action="restore-products"]');button.click();button.click();return true; })()`);
          await waitForRequest(runtime, 0, 'POST', endpoint);
          const mutations = runtime.requests.filter(request => request.method === 'POST');
          assert.equal(mutations.length, 1, 'A double click must submit only one version-bound repair');
          assert.equal(mutations[0].path, endpoint);
          assert.deepEqual(mutations[0].body, {}, 'The browser must not supply filesystem paths or trusted hashes');
          assert.match(mutations[0].idempotencyKey, /^[0-9a-f-]{36}$/i);
          if (scenario.reject) {
            await waitFor(client, `document.querySelector('#workspace-toast')?.textContent.includes('verification failed')`, 'Source failure was not exposed');
            assert.equal(await client.evaluate(`document.querySelector('.task-workspace-page [data-action="restore-products"]').disabled`), false);
            assert.equal(runtime.operations.length, 0, 'Failed admission must not enqueue a fake repair');
          } else {
            await waitFor(client, `document.querySelector('#workspace-toast')?.textContent.includes('Existing versions and publications are unchanged')`, 'New-version safety message was absent');
            assert.equal(runtime.operations.length, 1);
            assert.equal(runtime.operations[0].type, 'lod_recovery');
            assert.equal(runtime.operations[0].companionRepair, true);
            assert.equal(runtime.operations[0].sourceOutputId, originalOutput.id);
          }
        }
        assert.deepEqual(runtime.outputs[0], originalOutput, 'The source version and its publication must remain unchanged');
        await client.evaluate(`document.querySelector('[data-section="background"]').click()`);
        await waitFor(client, `Boolean(document.querySelector('#import-activity'))`, 'Background work did not load');
        if (runtime.operations.length) {
          const row = await client.evaluate(`document.querySelector('[data-operation-id="operation-companion"]')?.textContent`);
          assert.ok(row.includes('Restore missing products'), row);
          if (scenario.readOnly || scenario.retryable === false || runtime.operations[0].status !== 'failed') {
            assert.equal(await client.evaluate(`Boolean(document.querySelector('[data-operation-id="operation-companion"] [data-action="retry-operation"]'))`), false);
          }
        }
        const unexpectedMutations = runtime.requests.filter(request => request.method !== 'GET'
          && ![endpoint, '/api/v1/operations/operation-companion/retry'].includes(request.path));
        assert.deepEqual(unexpectedMutations, [], 'No provider restart, re-import, publication or deletion is allowed');
        const exceptions = client.events.filter(event => event.method === 'Runtime.exceptionThrown');
        assert.deepEqual(exceptions, []);
      } finally {
        releaseTaskDetail?.();
        await closeDevToolsTarget(client);
      }
    });
  } finally {
    try {
      if (browser && browser.exitCode === null && browser.signalCode === null) {
        const exited = new Promise(resolve => browser.once('exit', resolve));
        // The whole process tree: a plain kill leaves Edge's browser process running on Windows.
        if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(browser.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 });
        else browser.kill();
        await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5_000))]);
      }
    } finally { releaseBrowserLock(); }
    if (server) await new Promise(resolve => server.close(resolve));
    await removeBrowserProfile(profile, t);
  }
});

test('recovery UI keeps one request identity across an uncertain response in a real browser', {timeout:60000,skip:manualFixture}, async t=>{
 const executable=browserPath();if(!executable)return t.skip('Chromium-family browser required');
 const release=await acquireBrowserHarnessLock({root});let server,runtime,origin,profile,browser,client;
 try{
  ({server,runtime,origin}=await startFixtureServer());runtime.testIngestRecovery=true;profile=mkdtempSync(path.join(tmpdir(),'ltds-viewer-browser-'));
  browser=spawnBrowser(executable,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--no-sandbox','--remote-debugging-port=0',`--user-data-dir=${profile}`,'about:blank'],{windowsHide:true,stdio:'ignore'});
  const devTools=await waitForDevTools(profile),target=await createDevToolsTarget(devTools);client=await CdpClient.connect(target.webSocketDebuggerUrl);
  await client.command('Page.enable');await client.command('Runtime.enable');await client.command('Page.addScriptToEvaluateOnNewDocument',{source:`sessionStorage.setItem('ltds-viewer-admin-token',${JSON.stringify(token)});`});
  await client.command('Page.navigate',{url:`${origin}/workspace?section=diagnostics`});
  await waitFor(client,`Boolean(document.querySelector('[data-diagnostic-attempt-id="attempt-johnson-old"] [data-action="open-global-attempt-diagnostics"]'))`,'diagnostic row unavailable');
  await client.evaluate(`document.querySelector('[data-diagnostic-attempt-id="attempt-johnson-old"] [data-action="open-global-attempt-diagnostics"]').click()`);
  await waitFor(client,`Boolean(document.querySelector('[data-action="recover-existing-result"]'))`,'eligible recovery action unavailable');
  assert.equal(runtime.requests.filter(r=>r.method==='POST').length,0,'loading never starts recovery');
  await client.evaluate(`(()=>{const b=document.querySelector('[data-action="recover-existing-result"]');b.click();b.click()})()`);
  await waitFor(client,`Boolean(document.querySelector('[data-action="recover-existing-result"]')) && !document.querySelector('#workspace').hasAttribute('aria-busy')`,'diagnostics did not refresh after uncertain response');
  assert.equal(runtime.requests.filter(r=>r.path.endsWith('/recover-ingest')).length,1,'concurrent click sent only one request');
  await client.evaluate(`document.querySelector('[data-action="recover-existing-result"]').click()`);
  await waitFor(client,`!document.querySelector('[data-action="recover-existing-result"]') && !document.querySelector('#workspace').hasAttribute('aria-busy')`,'accepted recovery did not clear action');
  const requests=runtime.requests.filter(r=>r.path.endsWith('/recover-ingest'));assert.equal(requests.length,2);assert.ok(requests[0].idempotencyKey);assert.equal(requests[1].idempotencyKey,requests[0].idempotencyKey);
  assert.deepEqual(runtime.requests.filter(r=>r.method==='POST'&&!r.path.endsWith('/recover-ingest')),[],'no provider restart or unrelated mutation');
 }finally{
  if(client)client.close();
  if(browser&&browser.exitCode===null&&browser.signalCode===null){const exited=new Promise(resolve=>browser.once('exit',resolve));if(process.platform==='win32')spawnSync('taskkill',['/PID',String(browser.pid),'/T','/F'],{stdio:'ignore',timeout:10000});else browser.kill();await Promise.race([exited,new Promise(resolve=>setTimeout(resolve,5000))]);assert.ok(browser.exitCode!==null||browser.signalCode!==null,'owned browser must exit');}
  if(server){server.closeAllConnections?.();await new Promise(resolve=>server.close(resolve));}try{await removeBrowserProfile(profile,t);}finally{release();}
 }
});
