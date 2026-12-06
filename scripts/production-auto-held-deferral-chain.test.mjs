// Bounded local chain for the held-candidate recovery (docs/production-auto-held-candidate-recovery.md), synthetic only:
// a persisted Client deferral, the Operations job's pre-intent checks on it, then a full new verified-candidate cycle
// through the real coordinator, persisted in the real Operations journal and read back as Sync's predecessor proof.
// GitHub is an in-memory git-data fake and Cloudflare effects are an adapter fake; no network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProductionAutoJournal, readDeferredProductionAutoPredecessor,
  readVerifiedProductionAutoPredecessor } from './production-auto-journal.mjs';
import { parseProductionAutoPredecessorHandoff, validateDeferredProductionAutoPredecessor,
  validateProductionAutoPredecessorProof } from './production-auto-predecessor.mjs';
import { coordinateProductionAutoRelease } from './production-auto-coordinate.mjs';
import { ownedInactiveV5BaselineAllowed } from './production-auto-owned-inactive-v5.mjs';
import { mintOwnedInactiveV5, STAGED_DEPLOYMENT_ID } from './test-fixtures/owned-inactive-v5-fixture.mjs';
import { NATIVE_STAFF_PRODUCTION_TARGET } from './native-staff-cutover-readiness.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const ACCOUNT = NATIVE_STAFF_PRODUCTION_TARGET.accountId;
const BASE = 'a'.repeat(40), SOURCE = 'c'.repeat(40), HELD_SOURCE = 'e'.repeat(40);
const TOKEN = `ghs_${'A'.repeat(40)}`;
const PARENT = '11111111-1111-4111-8111-111111111111', HELD = '22222222-2222-4222-8222-222222222222';
const NEW = '77777777-7777-4777-8777-777777777777', ACTIVE_DEPLOYMENT = '88888888-8888-4888-8888-888888888888';
const ZERO_DEPLOYMENT = '99999999-9999-4999-8999-999999999999';
const CLIENT = '55555555-5555-4555-8555-555555555555', CLIENT_DEPLOYMENT = '66666666-6666-4666-8666-666666666666';
const MODULE = 'd'.repeat(64), CONTROLS = '5'.repeat(64);
const CI = { runId: 101, runAttempt: 1 }, WORKFLOW = { runId: 124, runAttempt: 1 };

/** In-memory GitHub git-data API: refs, commits, trees and blobs with non-force CAS, as the journal uses it. */
function github() {
  const refs = new Map(), commits = new Map(), trees = new Map(), blobs = new Map(), requests = [];
  let serial = 1;
  trees.set('b'.repeat(40), { tree: [] });
  for (const commit of [BASE, SOURCE]) commits.set(commit, { sha: commit, tree: { sha: 'b'.repeat(40) }, parents: [] });
  const id = () => String(serial++).padStart(40, '0'), api = 'https://api.github.com/repos/ledgetoptechnologies/LedgeTop-Ops';
  const reply = (status, value, extra = {}) => new Response(value === null ? '' : JSON.stringify(value),
    { status, headers: { 'content-type': 'application/json', ...extra } });
  const created = (where, value) => reply(201, value, { Location: `${api}${where}` });
  const fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname.replace('/repos/ledgetoptechnologies/LedgeTop-Ops', ''), method = init.method ?? 'GET';
    requests.push(`${method} ${p}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (p.startsWith('/git/ref/heads/') && method === 'GET') {
      const name = p.slice('/git/ref/heads/'.length);
      return refs.has(name) ? reply(200, { ref: `refs/heads/${name}`, object: { sha: refs.get(name) } }) : reply(404, null);
    }
    if (p.startsWith('/git/refs/heads/') && method === 'PATCH') {
      const name = p.slice('/git/refs/heads/'.length);
      if (!refs.has(name) || body.force !== false || commits.get(body.sha)?.parents?.[0] !== refs.get(name)) return reply(422, {});
      refs.set(name, body.sha); return reply(200, { object: { sha: body.sha } });
    }
    if (p === '/git/refs' && method === 'POST') {
      const name = body.ref.replace('refs/heads/', ''); if (refs.has(name)) return reply(422, {});
      refs.set(name, body.sha); return created(`/git/refs/heads/${name}`, { object: { sha: body.sha } });
    }
    if (p === '/git/blobs' && method === 'POST') { const b = id(); blobs.set(b, Buffer.from(body.content, 'base64')); return created(`/git/blobs/${b}`, { sha: b }); }
    if (p === '/git/trees' && method === 'POST') { const t = id(); trees.set(t, { tree: body.tree }); return created(`/git/trees/${t}`, { sha: t }); }
    if (p === '/git/commits' && method === 'POST') { const c = id(); commits.set(c, { sha: c, tree: { sha: body.tree }, parents: body.parents }); return created(`/git/commits/${c}`, { sha: c }); }
    if (p.startsWith('/git/commits/')) { const c = commits.get(p.split('/').at(-1)); return c ? reply(200, c) : reply(404, {}); }
    if (p.startsWith('/git/trees/')) { const t = trees.get(p.split('/').at(-1)); return t ? reply(200, t) : reply(404, {}); }
    if (p.startsWith('/git/blobs/')) { const b = blobs.get(p.split('/').at(-1)); return b ? reply(200, { encoding: 'base64', content: b.toString('base64'), size: b.length }) : reply(404, {}); }
    return reply(500, {});
  };
  return { fetchImpl, refs, requests };
}
function recipient() {
  const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
  return { schemaVersion: 1, keyIdSha256: sha(pair.publicKey.export({ type: 'spki', format: 'der' })),
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
}
const journal = (api, dir, workerName, extra = {}) => new ProductionAutoJournal({ token: TOKEN, workerName, sourceCommit: SOURCE,
  ciRunId: CI.runId, ciRunAttempt: CI.runAttempt, workflowRunId: WORKFLOW.runId, workflowRunAttempt: WORKFLOW.runAttempt,
  recipient: recipient(), responseDirectory: dir, fetchImpl: api.fetchImpl, now: () => new Date().toISOString(), ...extra });

/** The Operations job's provider writes, recorded through the real journal exactly in the verified write order. */
function opsWrites(opsJournal) {
  let n = 0;
  const write = async (phase, row) => {
    const requestId = randomUUID(), method = row.method ?? 'POST';
    await opsJournal.recordIntent({ requestId, method, phase, automaticRetry: false, ...row });
    await opsJournal.persistResponse({ requestId, method, path: row.path, status: 200,
      rawResponse: Buffer.from(JSON.stringify({ success: true, result: { id: `synthetic-${n++}` }, errors: [] })) });
  };
  const verifier = async () => {
    const name = `ops-ui-verify-${randomUUID().replaceAll('-', '').slice(0, 24)}`;
    await write('temporary-verifier-create', { name, method: 'PUT', workerName: 'ledgetop-ops', sourceSHA256: 'a'.repeat(64), path: `/workers/scripts/${name}` });
    await write('temporary-verifier-enable', { name, path: `/workers/scripts/${name}/subdomain` });
    await write('temporary-verifier-delete', { name, method: 'DELETE', path: `/workers/scripts/${name}` });
  };
  return { write, verifier };
}

function opsAdapter({ opsJournal, check, allowance, client }) {
  const oldPayloads = new Map([['/index.html', Buffer.from('old index')]]);
  const newPayloads = new Map([['/index.html', Buffer.from('new index')], ['/assets/new.js', Buffer.from('new js')]]);
  const entries = payloads => [...payloads].map(([p, bytes]) => ({ path: p, size: bytes.length, sha256: sha(bytes),
    mime: p.endsWith('.html') ? 'text/html' : 'application/javascript', providerHash: sha(bytes).slice(0, 32) }))
    .sort((a, b) => a.path < b.path ? -1 : 1);
  const previous = { schemaVersion: 1, workerName: 'ledgetop-ops', accountId: ACCOUNT, sourceCommit: 'f'.repeat(40),
    parentVersionId: PARENT, observedAt: '2026-11-30T00:00:00.000Z', minimumRetentionHours: 48, automaticPruning: false,
    assets: entries(oldPayloads) };
  // The held run's own staged split: parent at 100%, its candidate at 0%.
  let current = { activeVersionId: PARENT, latestVersionId: HELD, controlsSHA256: CONTROLS, deploymentId: STAGED_DEPLOYMENT_ID,
    deployedAt: '2026-11-27T23:24:00.000000Z', versions: [{ versionId: PARENT, percentage: 100 }, { versionId: HELD, percentage: 0 }] };
  const { write, verifier } = opsWrites(opsJournal), stats = { predecessorChecks: 0, verifies: [] };
  const fence = () => { check(client()); stats.predecessorChecks++; };
  let ledgerSHA256, journalOpen = false;
  const adapter = {
    ownedInactiveInitialStateAllowed: ({ baseline }) => ownedInactiveV5BaselineAllowed(allowance,
      { workerName: 'ledgetop-ops', sourceCommit: SOURCE, baseline }),
    sourceFence: async () => { fence(); return { sourceCommit: SOURCE, mainCommit: SOURCE, clean: true }; },
    ciGate: async () => ({ sourceCommit: SOURCE, passed: true }),
    capture: async () => { fence(); return structuredClone(current); },
    staffReadiness: async () => ({ schemaVersion: 2, sourceCommit: SOURCE, accountId: ACCOUNT,
      databaseId: NATIVE_STAFF_PRODUCTION_TARGET.databaseId, reviewSha256: '1'.repeat(64), cohortSha256: '2'.repeat(64),
      controlPlaneSha256: '3'.repeat(64), observedAt: new Date().toISOString(), staffCount: 2, generation: 0 }),
    build: async () => ({ sourceCommit: SOURCE, moduleSHA256: MODULE, assets: { entries: entries(newPayloads), payloads: newPayloads } }),
    readLedger: async () => structuredClone(previous),
    // As in the runtime, the release is claimed with its own started receipt just before the first write.
    readOldAssets: async () => {
      journalOpen = true;
      await opsJournal.receipt({ schemaVersion: 1, sourceCommit: SOURCE, workerName: 'ledgetop-ops', status: 'started', phase: 'prepare',
        parentVersionId: PARENT, controlsSHA256: CONTROLS, writesAttempted: false, ownedUploadTagBaseline: null });
      await verifier(); return new Map([...oldPayloads].map(([p, b]) => [p, Buffer.from(b)])); },
    upload: async input => {
      await input.recordIntent({ phase: 'asset-session', hashes: Object.values(input.manifest).map(row => row.hash) });
      await write('asset-session', { path: '/workers/scripts/ledgetop-ops/assets-upload-session', hashes: Object.values(input.manifest).map(row => row.hash) });
      await input.recordIntent({ phase: 'asset-bucket', hashes: Object.values(input.manifest).map(row => row.hash) });
      await write('asset-bucket', { path: '/workers/assets/upload?base64=true', hashes: Object.values(input.manifest).map(row => row.hash) });
      await input.recordIntent({ phase: 'worker-version-upload', hashes: [] });
      ledgerSHA256 = opsJournal.snapshot().operations.at(-1).runtime.ledgerSha256;
      await write('worker-version-upload', { workerName: 'ledgetop-ops', parentVersionId: PARENT, path: '/workers/scripts/ledgetop-ops/versions',
        modules: { 'index.js': MODULE, 'index.js.map': '4'.repeat(64), '__ops_release_ledger.json': ledgerSHA256 } });
      current.latestVersionId = NEW;
      return { candidateVersionId: NEW, moduleSHA256: MODULE };
    },
    candidateReadback: async input => ({ verified: true, candidateVersionId: NEW, moduleSHA256: MODULE,
      ledgerSHA256: input.ledgerSHA256, controlsSHA256: CONTROLS }),
    stageZero: async input => {
      await write('stage-zero-percent', { workerName: 'ledgetop-ops', parentVersionId: PARENT, candidateVersionId: NEW,
        versions: input.versions.map(row => ({ version_id: row.versionId, percentage: row.percentage })),
        path: '/workers/scripts/ledgetop-ops/deployments' });
      current = { ...current, deploymentId: ZERO_DEPLOYMENT, versions: structuredClone(input.versions), deployedAt: '2026-12-01T22:00:00.123456Z' };
    },
    verifyAssets: async input => { await verifier(); stats.verifies.push(input.stage);
      return { verified: true, versionRoutingVerified: true, routingDeploymentId: input.routingDeploymentId, versionId: input.versionId,
        ledgerSHA256: input.ledgerSHA256, files: input.ledger.assets.length, bytes: input.ledger.assets.reduce((sum, row) => sum + row.size, 0) }; },
    activate: async input => {
      await write('activate-candidate', { workerName: 'ledgetop-ops', parentVersionId: PARENT, candidateVersionId: NEW,
        versions: [{ version_id: NEW, percentage: 100 }], path: '/workers/scripts/ledgetop-ops/deployments' });
      current = { ...current, deploymentId: ACTIVE_DEPLOYMENT, activeVersionId: NEW, versions: structuredClone(input.versions),
        deployedAt: '2026-12-01T22:01:00.938465Z' };
    },
    readDeployment: async () => structuredClone(current),
    recordIntent: async () => {},
    receipt: async value => { if (journalOpen) await opsJournal.receipt(value); },
  };
  return { adapter, stats, current: () => current };
}

test('persisted Client deferral, Operations pre-intent proof, then a new verified candidate Sync can consume', async () => {
  const api = github(), dir = mkdtempSync(path.join(os.tmpdir(), 'auto-deferral-chain-'));
  try {
    const { custody, allowance } = mintOwnedInactiveV5({ workerName: 'ledgetop-ops', parentVersionId: PARENT, supersededVersionId: HELD,
      newSourceCommit: SOURCE, oldSourceCommit: HELD_SOURCE, staged: true });
    // 1. Client journal already holds an earlier release; this run appends only its deferral (one CAS commit).
    const earlier = new ProductionAutoJournal({ token: TOKEN, workerName: 'ledgetop-clients', sourceCommit: BASE, ciRunId: 90, ciRunAttempt: 1,
      workflowRunId: 91, workflowRunAttempt: 1, runtime: { profileSha256: '1'.repeat(64), moduleSha256: '2'.repeat(64), ledgerSha256: '3'.repeat(64) },
      recipient: recipient(), responseDirectory: dir, fetchImpl: api.fetchImpl });
    await earlier.recordIntent({ requestId: randomUUID(), method: 'POST', phase: 'asset-session', path: '/workers/scripts/ledgetop-clients/assets-upload-session',
      workerName: 'ledgetop-clients', hashes: ['a'.repeat(32)], automaticRetry: false });
    const deferral = { heldWorkerName: 'ledgetop-ops', heldReleaseId: custody.oldReleaseId, heldSourceCommit: custody.oldSourceCommit,
      heldWorkflowRunId: custody.oldWorkflowRunId, heldJournalHead: custody.journalHead, heldOperationSHA256: custody.operationSHA256,
      parentVersionId: custody.parentVersionId, candidateVersionId: custody.candidateVersionId, stagedDeploymentId: custody.stagedDeploymentId,
      controlsSHA256: custody.controlsSHA256, clientVersionId: CLIENT, clientDeploymentId: CLIENT_DEPLOYMENT };
    const clientRef = 'ltds-production-auto-journal-ledgetop-clients', before = api.requests.length;
    const record = await journal(api, dir, 'ledgetop-clients').recordClientDeferral(deferral);
    assert.deepEqual(api.requests.slice(before).filter(row => !row.startsWith('GET')),
      ['POST /git/blobs', 'POST /git/trees', 'POST /git/commits', `PATCH /git/refs/heads/${clientRef}`]);
    assert.equal(record.journalHead, api.refs.get(clientRef));

    // 2. Operations: the workflow handoff, the persisted record read back with GETs only, and its own custody.
    const env = { PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'client-deferred', PRODUCTION_AUTO_PREDECESSOR_SOURCE_SHA: SOURCE,
      PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: record.releaseId, GITHUB_RUN_ID: String(WORKFLOW.runId), GITHUB_RUN_ATTEMPT: String(WORKFLOW.runAttempt) };
    const expected = parseProductionAutoPredecessorHandoff(env, { workerName: 'ledgetop-ops', sourceCommit: SOURCE,
      triggerRun: { sourceCommit: SOURCE, ...CI } });
    const reads = api.requests.length;
    const persisted = await readDeferredProductionAutoPredecessor({ token: TOKEN, sourceCommit: SOURCE, releaseId: expected.releaseId,
      ciRunId: expected.ciRunId, ciRunAttempt: expected.ciRunAttempt, workflowRunId: expected.workflowRunId,
      workflowRunAttempt: expected.workflowRunAttempt, fetchImpl: api.fetchImpl });
    assert.ok(api.requests.slice(reads).every(row => row.startsWith('GET ')), 'the predecessor read is GET-only');
    assert.deepEqual({ ...persisted.deferral }, deferral);
    const clientState = { client: { version: { id: CLIENT }, modern: { id: CLIENT }, latest: CLIENT,
      deployment: { id: CLIENT_DEPLOYMENT, versions: [{ version_id: CLIENT, percentage: 100 }] } } };
    const check = snapshot => validateDeferredProductionAutoPredecessor({ record: persisted, expected, custody, snapshot });

    // 3. The real coordinator: its initial gate admits only the held staged split, every fence re-proves the deferral,
    //    and the cycle stages, verifies and activates a new candidate, persisted through the real Operations journal.
    const opsJournal = journal(api, dir, 'ledgetop-ops', { runtime: { profileSha256: '1'.repeat(64), moduleSha256: MODULE, ledgerSha256: null } });
    const ops = opsAdapter({ opsJournal, check, allowance, client: () => clientState });
    const result = await coordinateProductionAutoRelease({ accountId: ACCOUNT, workerName: 'ledgetop-ops', sourceCommit: SOURCE, adapter: ops.adapter });
    assert.equal(result.verifiedActive, true);
    assert.ok(ops.stats.predecessorChecks >= 5, `the deferral was re-proven at every fence (${ops.stats.predecessorChecks})`);
    assert.deepEqual(ops.stats.verifies, ['zero-percent', 'active']);
    assert.deepEqual(ops.current().versions, [{ versionId: NEW, percentage: 100 }], 'the new candidate is active; the held one is gone');
    const op = opsJournal.snapshot().operations.at(-1);
    assert.deepEqual(op.receipts.map(row => row.status), ['started', 'prepared', 'inactive-verified', 'zero-percent-verified',
      'candidate-assets-verified', 'verified']);
    assert.equal(op.receipts[0].parentVersionId, PARENT);
    assert.equal(op.receipts.at(-1).candidateVersionId, NEW);
    assert.ok(op.intents.every(intent => op.responses.some(row => row.requestId === intent.requestId && row.providerAcknowledged)));
    assert.ok(!op.intents.some(intent => intent.candidateVersionId === HELD || intent.versions?.some(row => row.version_id === HELD)),
      'the held candidate is never staged or activated');
    await opsJournal.attachArtifact({ artifactId: 905, artifactDigest: 'f'.repeat(64), runId: WORKFLOW.runId, runAttempt: WORKFLOW.runAttempt,
      name: `production-auto-${opsJournal.releaseId}`, status: 'success', releaseStatus: 'success' });

    // 4. Sync's ordinary predecessor: the verified Operations release of the same source and run.
    const syncExpected = parseProductionAutoPredecessorHandoff({ ...env, PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'success',
      PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: opsJournal.releaseId }, { workerName: 'ledgetop-ops-sync', sourceCommit: SOURCE,
      triggerRun: { sourceCommit: SOURCE, ...CI } });
    const proof = await readVerifiedProductionAutoPredecessor({ token: TOKEN, workerName: 'ledgetop-ops', releaseKind: 'retained-assets',
      sourceCommit: SOURCE, releaseId: syncExpected.releaseId, ciRunId: CI.runId, ciRunAttempt: CI.runAttempt,
      workflowRunId: WORKFLOW.runId, workflowRunAttempt: WORKFLOW.runAttempt, fetchImpl: api.fetchImpl });
    assert.equal(validateProductionAutoPredecessorProof(proof, syncExpected), proof);
    assert.equal(proof.finalReceipt.candidateVersionId, NEW);
    assert.equal(proof.startedReceipt.parentVersionId, PARENT);
    // Sync never accepts a deferral as its own predecessor.
    assert.throws(() => parseProductionAutoPredecessorHandoff({ ...env, PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: opsJournal.releaseId },
      { workerName: 'ledgetop-ops-sync', sourceCommit: SOURCE, triggerRun: { sourceCommit: SOURCE, ...CI } }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the Operations cycle stops before any write when Client changed after its deferral or the record is for another run', async () => {
  const api = github(), dir = mkdtempSync(path.join(os.tmpdir(), 'auto-deferral-chain-'));
  try {
    const { custody, allowance } = mintOwnedInactiveV5({ workerName: 'ledgetop-ops', parentVersionId: PARENT, supersededVersionId: HELD,
      newSourceCommit: SOURCE, oldSourceCommit: HELD_SOURCE, staged: true });
    const earlier = new ProductionAutoJournal({ token: TOKEN, workerName: 'ledgetop-clients', sourceCommit: BASE, ciRunId: 90, ciRunAttempt: 1,
      workflowRunId: 91, workflowRunAttempt: 1, runtime: { profileSha256: '1'.repeat(64), moduleSha256: '2'.repeat(64), ledgerSha256: '3'.repeat(64) },
      recipient: recipient(), responseDirectory: dir, fetchImpl: api.fetchImpl });
    await earlier.recordIntent({ requestId: randomUUID(), method: 'POST', phase: 'asset-session', path: '/workers/scripts/ledgetop-clients/assets-upload-session',
      workerName: 'ledgetop-clients', hashes: ['a'.repeat(32)], automaticRetry: false });
    const record = await journal(api, dir, 'ledgetop-clients').recordClientDeferral({ heldWorkerName: 'ledgetop-ops',
      heldReleaseId: custody.oldReleaseId, heldSourceCommit: custody.oldSourceCommit, heldWorkflowRunId: custody.oldWorkflowRunId,
      heldJournalHead: custody.journalHead, heldOperationSHA256: custody.operationSHA256, parentVersionId: PARENT, candidateVersionId: HELD,
      stagedDeploymentId: custody.stagedDeploymentId, controlsSHA256: custody.controlsSHA256, clientVersionId: CLIENT, clientDeploymentId: CLIENT_DEPLOYMENT });
    const env = { PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'client-deferred', PRODUCTION_AUTO_PREDECESSOR_SOURCE_SHA: SOURCE,
      PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: record.releaseId, GITHUB_RUN_ID: String(WORKFLOW.runId), GITHUB_RUN_ATTEMPT: String(WORKFLOW.runAttempt) };
    const expected = parseProductionAutoPredecessorHandoff(env, { workerName: 'ledgetop-ops', sourceCommit: SOURCE, triggerRun: { sourceCommit: SOURCE, ...CI } });
    const read = changes => readDeferredProductionAutoPredecessor({ token: TOKEN, sourceCommit: SOURCE, releaseId: expected.releaseId,
      ciRunId: CI.runId, ciRunAttempt: CI.runAttempt, workflowRunId: WORKFLOW.runId, workflowRunAttempt: WORKFLOW.runAttempt, fetchImpl: api.fetchImpl, ...changes });
    // A rerun attempt or another CI run finds no deferral of its own.
    await assert.rejects(read({ workflowRunAttempt: 2 }));
    await assert.rejects(read({ ciRunId: 102 }));
    const persisted = await read({});
    for (const [why, client] of [
      ['Client released after the deferral', { version: { id: NEW }, modern: { id: NEW }, latest: NEW,
        deployment: { id: ACTIVE_DEPLOYMENT, versions: [{ version_id: NEW, percentage: 100 }] } }],
      ['Client uploaded a new inactive version', { version: { id: CLIENT }, modern: { id: CLIENT }, latest: NEW,
        deployment: { id: CLIENT_DEPLOYMENT, versions: [{ version_id: CLIENT, percentage: 100 }] } }],
    ]) {
      const opsJournal = journal(api, dir, 'ledgetop-ops', { runtime: { profileSha256: '1'.repeat(64), moduleSha256: MODULE, ledgerSha256: null } });
      const ops = opsAdapter({ opsJournal, allowance, client: () => ({ client }),
        check: snapshot => validateDeferredProductionAutoPredecessor({ record: persisted, expected, custody, snapshot }) });
      await assert.rejects(coordinateProductionAutoRelease({ accountId: ACCOUNT, workerName: 'ledgetop-ops', sourceCommit: SOURCE,
        adapter: ops.adapter }), /held/u, why);
      assert.equal(opsJournal.snapshot(), null, `${why}: nothing was written to the Operations journal`);
      assert.deepEqual(ops.current().versions, [{ versionId: PARENT, percentage: 100 }, { versionId: HELD, percentage: 0 }], why);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
