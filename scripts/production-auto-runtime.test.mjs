import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createProductionAutoReleaseAdapter, productionAutoBuildEnvironment, readProductionAutoTriggerRun,
  productionAutoInstalledPreflight, isProductionAutoCanonicalV4Profile, runProductionAutoRelease,
  readProductionAutoSchemaAdmission, validateDeploymentTransitionIntent } from './production-auto-runtime.mjs';
import { NATIVE_STAFF_PRODUCTION_TARGET } from './native-staff-cutover-readiness.mjs';
import { completeProductionAutoArtifact } from './production-auto-journal-artifact.mjs';
import { PROFILE, canonical } from './production-deploy.mjs';
import { addSourceReleaseProofAsset, ledgerBytes, mergeAssetLedger } from './production-auto-assets.mjs';
import { ProductionCloudflareProvider } from './production-auto-provider.mjs';
import { loadPinnedProductionAutoRecipient, ProductionAutoJournal } from './production-auto-journal.mjs';
import { createJournalGitHttp } from './test-fixtures/production-auto-journal-http.mjs';
import { loadPinnedProductionAutoPost0226PreservationPolicy } from './production-auto-post0226-policy.mjs';
import { POST0226_STAFF_PRESERVATION_CONTRACT } from './ordinary-frontend-authority-post0226.mjs';
import { createProductionAutoCloudflarePacer, PRODUCTION_AUTO_CF_REQUESTS_PER_ASSET_BUCKET,
  PRODUCTION_AUTO_CF_FIXED_REQUEST_HEADROOM } from './production-auto-cloudflare-pacer.mjs';

const sourceCommit = 'a'.repeat(40), runId = 456, attempt = 2;
const hash = value => createHash('sha256').update(value).digest('hex');
function githubRateLimit(remaining = 1_000) {
  const reset = Math.floor(Date.now() / 1_000) + 3_600;
  return new Response(JSON.stringify({ resources: { core: { limit: 1_000, used: 1_000 - remaining, remaining, reset } } }),
    { status: 200, headers: { 'Content-Type': 'application/json', 'X-RateLimit-Resource': 'core',
      'X-RateLimit-Limit': '1000', 'X-RateLimit-Remaining': String(remaining), 'X-RateLimit-Reset': String(reset) } });
}
const preservationPolicy = loadPinnedProductionAutoPost0226PreservationPolicy();
function preservationObservation(commit = sourceCommit, observedAt = new Date().toISOString()) {
  const baseline = structuredClone(preservationPolicy.baseline);
  return { schemaVersion: 1, contract: POST0226_STAFF_PRESERVATION_CONTRACT, sourceCommit: commit,
    accountId: preservationPolicy.accountId, databaseId: preservationPolicy.databaseId, observedAt,
    ...baseline, schemaSha256: baseline.loginSchemaSha256 };
}
function migrationFixture(commit = sourceCommit) {
  return { schemaVersion: 1, sourceCommit: commit, accountId: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
    observedAt: new Date().toISOString(), databases: [
      { databaseId: NATIVE_STAFF_PRODUCTION_TARGET.databaseId, sourceInventorySha256: '1'.repeat(64), ledgerNamesSha256: '2'.repeat(64), migrationCount: 231 },
      { databaseId: '7f40a7b7-c3ec-470e-a626-e798867f71f8', sourceInventorySha256: '3'.repeat(64), ledgerNamesSha256: '4'.repeat(64), migrationCount: 160 },
    ] };
}
function withEvent(change = value => value, verify = () => {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-trigger-'));
  try {
    const file = path.join(directory, 'event.json');
    const run = { name: 'CI', path: '.github/workflows/ci.yml', event: 'push', status: 'completed', conclusion: 'success',
      head_branch: 'main', head_sha: sourceCommit, run_attempt: attempt, id: runId,
      repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' }, head_repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' } };
    fs.writeFileSync(file, JSON.stringify({ workflow_run: change(run) }), { flag: 'wx' });
    verify({ GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: file });
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('only exact successful same-repository main CI completion is admitted as release source', () => {
  withEvent(run => run, env => assert.deepEqual(readProductionAutoTriggerRun(env), { sourceCommit, runId, runAttempt: attempt }));
  for (const workflowPath of ['.github/workflows/ci.yml@main', '.github/workflows/ci.yml@refs/heads/main'])
    withEvent(run => ({ ...run, path: workflowPath }), env => assert.deepEqual(readProductionAutoTriggerRun(env), { sourceCommit, runId, runAttempt: attempt }));
  for (const change of [
    run => ({ ...run, event: 'pull_request' }), run => ({ ...run, head_branch: 'feature' }),
    run => ({ ...run, conclusion: 'failure' }), run => ({ ...run, repository: { full_name: 'fork/repo' } }),
    run => ({ ...run, head_repository: { full_name: 'fork/repo' } }), run => ({ ...run, path: '.github/workflows/other.yml' }),
    run => ({ ...run, path: '.github/workflows/ci.yml@feature' }),
  ]) withEvent(change, env => assert.throws(() => readProductionAutoTriggerRun(env)));
});

test('runtime selects canonical v4 only from its exact profile digest and preserves the selected app identity', () => {
  const v4 = JSON.parse(fs.readFileSync(new URL('./test-fixtures/ordinary-frontend-accepted-profile-v4.test.json', import.meta.url), 'utf8'));
  assert.deepEqual(productionAutoInstalledPreflight(v4, 'operations'), {
    ordinaryFrontendPreflightMode: 'ordinary-frontend-preserve-installed-canonical-v4', ordinaryFrontendApp: 'operations' });
  assert.deepEqual(productionAutoInstalledPreflight(v4, 'ops-sync'), {
    ordinaryFrontendPreflightMode: 'ordinary-frontend-preserve-installed-canonical-v4', ordinaryFrontendApp: 'ops-sync' });
  const changed = structuredClone(v4); changed.workers.operations.assetsSHA256 = 'f'.repeat(64);
  assert.deepEqual(productionAutoInstalledPreflight(changed, 'operations'), {},
    'candidate asset rebasing cannot alter the source profile used to select v4');
});

test('exact v4 runtime replaces stale migration classification with a live preservation session while legacy mode remains strict', async () => {
  assert.equal(isProductionAutoCanonicalV4Profile(PROFILE), true);
  const env = { CLOUDFLARE_ACCOUNT_ID: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
    CLOUDFLARE_API_TOKEN: 'c'.repeat(32), GITHUB_TOKEN: `ghs_${'A'.repeat(260)}.${'B'.repeat(180)}.${'C'.repeat(80)}`, GITHUB_RUN_ID: '789', GITHUB_RUN_ATTEMPT: '1' };
  let schemaCalls = 0, observations = 0, migrationCalls = 0, ciCalls = 0, closed = 0;
  let fakeWall = Date.now();
  const runtime = createProductionAutoReleaseAdapter({ workerName: 'ledgetop-clients', sourceCommit, env,
    triggerRun: { sourceCommit, runId, runAttempt: attempt },
    schemaPreservationSessionFactory: async options => {
      schemaCalls++;
      assert.equal(options.selectedApp, 'client');
      assert.equal(options.allowAssetAssociationRotation, true);
      assert.equal(options.allowUnselectedRecapture, false);
      assert.equal(options.canonicalV4Profile, PROFILE);
      return { observe: async () => { observations++; return { accountId: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
        status: 'preserved-installed-schema-with-pending-source-migrations', observedAt: new Date(fakeWall).toISOString(),
        baselineAgeMs: 5, applicationSchemaReady: false }; }, close: () => { closed++; } };
    },
    schemaPreservationAdmissionCheck: value => value?.status === 'preserved-installed-schema-with-pending-source-migrations'
      && value.applicationSchemaReady === false && fakeWall >= Date.parse(value.observedAt)
      && fakeWall - Date.parse(value.observedAt) <= 60_000,
    migrationReader: async () => { migrationCalls++; throw Error('stale classifier must not run for exact v4'); },
    ciFactory: () => ({ verify: async sha => { ciCalls++; return { sourceCommit: sha, passed: true, runId, runAttempt: attempt }; } }),
    providerFactory: () => { throw Error('provider must not be constructed in Client ciGate'); },
    journalFactory: () => { throw Error('journal must not be constructed in Client ciGate'); } });
  try {
    assert.equal((await runtime.adapter.ciGate()).passed, true);
    assert.equal((await runtime.adapter.ciGate()).passed, true);
    assert.equal(schemaCalls, 1);
    assert.equal(observations, 1, 'fresh same-session schema evidence is reused without redating');
    assert.equal(migrationCalls, 0);
    assert.equal(ciCalls, 2);
    fakeWall += 60_001;
    assert.equal((await runtime.adapter.ciGate()).passed, true);
    assert.equal(observations, 2, 'expired schema evidence triggers a real new observation');
    assert.equal(ciCalls, 3);
  } finally { runtime.close(); }
  assert.equal(closed, 1);

  const savedAssets = PROFILE.workers.operations.assetsSHA256;
  PROFILE.workers.operations.assetsSHA256 = 'f'.repeat(64);
  try {
    assert.equal(isProductionAutoCanonicalV4Profile(PROFILE), false);
    let legacyMigrationCalls = 0, unexpectedSchemaCalls = 0;
    const legacy = createProductionAutoReleaseAdapter({ workerName: 'ledgetop-clients', sourceCommit, env,
      triggerRun: { sourceCommit, runId, runAttempt: attempt },
      schemaPreservationSessionFactory: async () => { unexpectedSchemaCalls++; throw Error('v4 session used for non-v4 profile'); },
      migrationReader: async () => { legacyMigrationCalls++; return migrationFixture(sourceCommit); },
      ciFactory: () => ({ verify: async sha => ({ sourceCommit: sha, passed: true, runId, runAttempt: attempt }) }),
      providerFactory: () => { throw Error('provider must not be constructed in Client ciGate'); } });
    assert.equal((await legacy.adapter.ciGate()).passed, true);
    assert.equal(legacyMigrationCalls, 1);
    assert.equal(unexpectedSchemaCalls, 0);
  } finally { PROFILE.workers.operations.assetsSHA256 = savedAssets; }
});

test('post-journal schema renewal replaces the 55s admission rather than redating it across another9s', async () => {
  let wall = 55_000, observations = 0;
  const original = Object.freeze({ observedAt: 0, baselineId: 'same-session', preserved: true });
  const options = { allowLatest: {}, expectedDeploymentVersions: {} };
  const check = row => row?.preserved === true && row.baselineId === original.baselineId
    && wall >= row.observedAt && wall - row.observedAt <= 60_000;
  const session = { observe: async input => {
    assert.deepEqual(input, options); observations++;
    return Object.freeze({ observedAt: wall, baselineId: original.baselineId, preserved: true });
  } };
  const input = { session, previous: original, previousOptions: options, options, check };
  assert.equal(await readProductionAutoSchemaAdmission(input), original);
  wall += 9_000;
  assert.equal(check(original), false, 'journal/CI latency can stale a previously admitted schema');
  const renewed = await readProductionAutoSchemaAdmission({ ...input, forceFresh: true });
  assert.notEqual(renewed, original);
  assert.equal(renewed.observedAt, 64_000);
  assert.equal(original.observedAt, 0);
  assert.equal(observations, 1);
  // Even a still-valid cached admission must be re-observed after journal CAS.
  wall = 65_000;
  const second = await readProductionAutoSchemaAdmission({ ...input, previous: renewed, forceFresh: true });
  assert.notEqual(second, renewed); assert.equal(observations, 2);
  await assert.rejects(readProductionAutoSchemaAdmission({ ...input, forceFresh: true,
    session: { observe: async () => ({ observedAt: wall, baselineId: 'changed', preserved: true }) } }),
  /runtime_schema_preservation_admission_refused/);
  await assert.rejects(readProductionAutoSchemaAdmission({ ...input, forceFresh: true,
    session: { observe: async () => { const observedAt = wall; wall += 60_001;
      return { observedAt, baselineId: original.baselineId, preserved: true }; } } }),
  /runtime_schema_preservation_admission_refused/);
});

test('frontend build child receives no provider, readiness, workflow-output, or Actions credentials', () => {
  const env = productionAutoBuildEnvironment({ PATH: 'safe-path', GITHUB_TOKEN: 'token', CLOUDFLARE_API_TOKEN: 'cf',
    CLOUDFLARE_ACCOUNT_ID: 'account', NATIVE_STAFF_CUTOVER_REVIEW_JSON: 'review', GITHUB_OUTPUT: 'output',
    GITHUB_EVENT_PATH: 'event', ACTIONS_RUNTIME_TOKEN: 'runtime', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'url', NODE_ENV: 'production' });
  assert.deepEqual(env, { PATH: 'safe-path', NODE_ENV: 'production' });
});

test('Ops adapter reads the fixed post-0226 contract without the legacy review secret', async () => {
  const env = { CLOUDFLARE_ACCOUNT_ID: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
    CLOUDFLARE_API_TOKEN: 'c'.repeat(32), GITHUB_TOKEN: 'g'.repeat(32), GITHUB_RUN_ID: '789', GITHUB_RUN_ATTEMPT: '1',
    PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'success', PRODUCTION_AUTO_PREDECESSOR_SOURCE_SHA: sourceCommit,
    PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: hash(`ledgetop-clients\n${sourceCommit}`) };
  let reads = 0;
  const runtime = createProductionAutoReleaseAdapter({ workerName: 'ledgetop-ops', sourceCommit, env,
    triggerRun: { sourceCommit, runId, runAttempt: attempt },
    preservationReader: async ({ sourceCommit: observedSource }) => { reads++; return preservationObservation(observedSource); },
    ciFactory: () => ({ verify: async () => ({ sourceCommit, passed: true, runId, runAttempt: attempt }) }),
    providerFactory: () => { throw Error('provider must remain unconstructed'); },
    journalFactory: () => { throw Error('journal must remain unconstructed'); } });
  const first = await runtime.adapter.post0226Preservation({ sourceCommit });
  const second = await runtime.adapter.post0226Preservation({ sourceCommit });
  assert.equal(reads, 2);
  assert.equal(first.contract, 'production-auto-post0226-preservation-receipt-v1');
  assert.equal(first.policySha256, '6fafc55a1b69cf9113beb81737faa7ebe7d723c12c7e88e3f30c0229256eedab');
  assert.equal(second.stateSha256, first.stateSha256);
  assert.equal(Object.hasOwn(env, 'NATIVE_STAFF_CUTOVER_REVIEW_JSON'), false);
});

for (const staffTiming of ['fresh', 'elapsed', 'expired-after-journal', 'staff-drift-after-journal', 'overbudget-buckets']) test(
  `Ops default provider real coordinator: ${staffTiming} staff preservation`, async t => {
  let staffJournaled = false, elapsedStaff = 100_000;
  const advanceStaff = ms => { if (staffTiming === 'elapsed') { elapsedStaff += ms; t.mock.timers.tick(ms); } };
  if (staffTiming === 'elapsed') {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    t.mock.method(performance, 'now', () => elapsedStaff);
  }
  const fixture = configuredSnapshotFixture(), source = 'a'.repeat(40), candidateId = '44444444-4444-4444-8444-444444444444';
  const ops = fixture.snapshots.operations, client = fixture.snapshots.client;
  Object.assign(client.version.resources.script, { etag: 'c'.repeat(64), last_deployed_from: 'api' });
  delete client.version.resources.script_runtime.assets.html_handling;
  ops.modern.assets.config.html_handling = 'auto-trailing-slash';
  assert.deepEqual(Object.keys(ops.modern.assets.config).sort(),
    ['base_path', 'html_handling', 'not_found_handling', 'run_worker_first']);
  PROFILE.workers.operations.assetsSHA256 = hash(Buffer.from(canonical(ops.modern.assets)));
  const oldBytes = new Map([['/index.html', Buffer.from('old-operations-index')],
    ['/assets/old.js', Buffer.from('old-operations-script')]]);
  const assetRow = (assetPath, bytes) => ({ path: assetPath, size: bytes.length, sha256: hash(bytes),
    mime: assetPath.endsWith('.html') ? 'text/html' : 'text/javascript', providerHash: hash(bytes).slice(0, 32) });
  const opsLedger = { schemaVersion: 1, workerName: 'ledgetop-ops', accountId: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
    sourceCommit: '9'.repeat(40), parentVersionId: ops.parentId, observedAt: '2026-10-27T05:00:00.000Z',
    minimumRetentionHours: 48, automaticPruning: false,
    assets: [...oldBytes].map(([assetPath, bytes]) => assetRow(assetPath, bytes)).sort((a, b) => a.path.localeCompare(b.path)) };
  ops.ledger = opsLedger;
  ops.modern.modules.push({ name: '__ops_release_ledger.json', content_base64: ledgerBytes(opsLedger).toString('base64') });
  client.ledger.sourceCommit = source;
  client.modern.modules.find(row => row.name === '__ops_release_ledger.json').content_base64 = ledgerBytes(client.ledger).toString('base64');
  const newAssets = new Map([['/index.html', Buffer.from('new-operations-index')]]);
  // Keep this positive logical stress fixture inside the real 45-minute
  // admission envelope; B28 is separately required to hold in pacer tests.
  for (let index = 0; index < (staffTiming === 'overbudget-buckets' ? 24 : 8); index++)
    newAssets.set(`/assets/new-${String(index).padStart(2, '0')}.js`, Buffer.from(`new-asset-${index}`));
  const newAssetEntries = [...newAssets].map(([assetPath, bytes]) => assetRow(assetPath, bytes)).sort((a, b) => a.path.localeCompare(b.path));
  const moduleBytes = Buffer.from('export default {fetch(){return new Response("ops")}};');
  const sourceMap = { version: 3, file: 'index.js', sources: ['ops.ts'], sourcesContent: ['export default {};'], names: [], mappings: 'AAAA' };
  const sourceMapBytes = Buffer.from(JSON.stringify(sourceMap));
  const artifact = { moduleBytes, sourceMapBytes, sourceMap, assets: { entries: newAssetEntries, payloads: newAssets } };
  const triggerRun = { sourceCommit: source, runId: 678, runAttempt: 3 }, workflowRunId = 789, workflowRunAttempt = 1;
  const ciRun = { id: triggerRun.runId, run_number: 99, run_attempt: triggerRun.runAttempt, name: 'CI', path: '.github/workflows/ci.yml@main',
    head_sha: source, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success',
    repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' }, head_repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' } };
  const { REQUIRED_MAIN_JOBS, REQUIRED_OPS_TEST_STEPS } = await import('./production-auto-ci.mjs');
  const jobs = REQUIRED_MAIN_JOBS.map(name => ({ name, status: 'completed', conclusion: 'success', run_id: ciRun.id, run_attempt: ciRun.run_attempt, head_sha: source,
    steps: REQUIRED_OPS_TEST_STEPS[name] ? [{ name: REQUIRED_OPS_TEST_STEPS[name], status: 'completed', conclusion: 'success' }] : [] }));
  const releaseId = hash(`ledgetop-clients\n${source}`), clientLedger = client.ledger;
  const clientModule = client.modern.modules.find(row => row.name === 'index.js');
  const runtime = await import('./production-auto-runtime.mjs');
  const predecessorProof = { workerName: 'ledgetop-clients', releaseKind: 'retained-assets', sourceCommit: source, releaseId,
    ci: { runId: triggerRun.runId, runAttempt: triggerRun.runAttempt }, workflow: { runId: workflowRunId, runAttempt: workflowRunAttempt },
    runtime: { profileSha256: runtime.productionAutoBuildProfileSHA256(), moduleSha256: hash(Buffer.from(clientModule.content_base64, 'base64')),
      ledgerSha256: hash(ledgerBytes(clientLedger)) },
    artifact: { artifactId: 901, digestSha256: 'd'.repeat(64), name: `production-auto-${releaseId}`, runId: workflowRunId,
      runAttempt: workflowRunAttempt, uploadStepConclusion: 'success', releaseStepConclusion: 'success' },
    startedReceipt: { status: 'started', phase: 'prepare', writesAttempted: false, parentVersionId: clientLedger.parentVersionId,
      controlsSHA256: runtime.productionAutoControlsSHA256(fixture.snapshots, 'client') },
    finalReceipt: { status: 'verified', sourceCommit: source, workerName: 'ledgetop-clients', verifiedActive: true,
      candidateVersionId: client.version.id, deploymentId: client.deployment.id, parentVersionId: clientLedger.parentVersionId,
      minimumRetentionHours: 48, automaticPruning: false, allHistoricalAssetsCarried: true,
      moduleSHA256: hash(Buffer.from(clientModule.content_base64, 'base64')), ledgerSHA256: hash(ledgerBytes(clientLedger)) } };
  const intents = [], journalReceipts = [], privateResponses = [], providerCalls = [], verifierVersions = new Map(), activeVerifiers = new Set();
  const verifiedReads = [], verifierSources = new Map(), verifierBindings = new Map();
  let deploymentHeadReads = 0, exactCiRunReads = 0, mainCommitReads = 0, cloudflareGetReads = 0;
  const apiBase = `https://api.cloudflare.com/client/v4/accounts/${NATIVE_STAFF_PRODUCTION_TARGET.accountId}`;
  const appByWorker = Object.fromEntries(Object.entries(PROFILE.workers).map(([app, spec]) => [spec.name, app]));
  const okay = (result, status = 200) => Response.json({ success: true, errors: [], result }, { status });
  let bucketCount = 0, bucketPosts = 0, currentLedger, candidateVersion, candidateModern, currentManifest;
  let releasePacer;
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url), method = init.method ?? 'GET'; providerCalls.push({ url, method });
    if (parsed.origin === 'https://api.github.com') {
      if (parsed.pathname === '/rate_limit') { advanceStaff(1_000); return githubRateLimit(); }
      if (parsed.pathname.endsWith('/commits/main')) { mainCommitReads++; return Response.json({ sha: source }); }
      if (parsed.pathname.endsWith('/actions/workflows/ci.yml/runs')) { exactCiRunReads++; return Response.json({ total_count: 1, workflow_runs: [ciRun] }); }
      if (parsed.pathname.endsWith(`/actions/runs/${ciRun.id}/jobs`)) { exactCiRunReads++; advanceStaff(22_000); return Response.json({ total_count: jobs.length, jobs }); }
      throw Error(`unexpected fake GitHub request ${parsed.pathname}`);
    }
    if (url.startsWith(apiBase)) {
      const suffix = parsed.pathname.slice(new URL(apiBase).pathname.length) + parsed.search;
      if (method === 'GET') {
        cloudflareGetReads++;
        if (Object.values(PROFILE.workers).some(spec => suffix === `/workers/scripts/${spec.name}/deployments?per_page=1`)) deploymentHeadReads++;
      }
      if (suffix === '/workers/subdomain') return okay({ subdomain: 'synthetic-account' });
      const temporary = suffix.match(/^\/workers\/scripts\/(ops-ui-verify-[a-f0-9]{24})(?:\/(.*))?$/u);
      if (temporary) {
        const [, name, tail = ''] = temporary;
        if (method === 'GET' && !tail) return activeVerifiers.has(name) ? okay({ id: name })
          : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
        if (method === 'PUT') {
          const workerSource = await init.body.get('index.js').text(), metadata = JSON.parse(init.body.get('metadata'));
          verifierSources.set(name, workerSource); verifierBindings.set(name, metadata.bindings);
          verifierVersions.set(name, workerSource.includes(candidateId) ? candidateId : ops.parentId); activeVerifiers.add(name);
          return okay({ id: candidateId });
        }
        if (tail === 'versions?per_page=1' && method === 'GET') return okay({ items: [{ id: verifierVersions.get(name) }] });
        const verifierVersion = tail.match(/^versions\/([a-f0-9-]+)$/u);
        if (verifierVersion && method === 'GET') return okay({ id: verifierVersion[1], resources: { bindings: verifierBindings.get(name) } });
        if (tail === 'settings') return okay({ bindings: [{ name: 'SOURCE_ASSETS', type: 'service', service: 'ledgetop-ops', environment: 'production' }] });
        if (tail === 'subdomain' && method === 'POST') return okay({ enabled: true, previews_enabled: false });
        if (tail === 'subdomain') return okay({ enabled: true, previews_enabled: false });
        if (method === 'DELETE') { activeVerifiers.delete(name); return okay({}); }
      }
      const temporaryModern = suffix.match(/^\/workers\/workers\/(ops-ui-verify-[a-f0-9]{24})\/versions\/([a-f0-9-]+)\?include=modules$/u);
      if (temporaryModern && method === 'GET') return okay({ id: temporaryModern[2], modules: [{ name: 'index.js',
        content_base64: Buffer.from(verifierSources.get(temporaryModern[1])).toString('base64') }] });
      if (suffix === '/workers/scripts/ledgetop-ops/assets-upload-session' && method === 'POST') {
        const manifest = JSON.parse(init.body).manifest, hashes = [...new Set(Object.values(manifest).map(row => row.hash))];
        currentManifest = manifest;
        bucketCount = hashes.length;
        return okay({ jwt: 'aGVhZGVy.c2Vzc2lvbg.c2lnbmF0dXJl', buckets: hashes.map(value => [value]) });
      }
      if (suffix === '/workers/assets/upload?base64=true' && method === 'POST') {
        bucketPosts++;
        const rows = [...init.body.entries()]; assert.equal(rows.length, 1);
        const [providerHash, blob] = rows[0];
        const assetPath = Object.keys(currentManifest).find(value => currentManifest[value].hash === providerHash);
        assert.ok(assetPath);
        newAssets.set(assetPath, Buffer.from(await blob.text(), 'base64'));
        return okay({ jwt: bucketPosts === bucketCount ? 'aGVhZGVy.Y29tcGxldGU.c2lnbmF0dXJl' : null }, bucketPosts === bucketCount ? 201 : 200);
      }
      if (suffix === '/workers/scripts/ledgetop-ops/versions?bindings_inherit=strict' && method === 'POST') {
        const metadata = JSON.parse(init.body.get('metadata'));
        assert.equal(metadata.assets.jwt, 'aGVhZGVy.Y29tcGxldGU.c2lnbmF0dXJl');
        currentLedger = JSON.parse(await init.body.get('__ops_release_ledger.json').text());
        ops.latest = candidateId;
        candidateVersion = { id: candidateId, annotations: { ...metadata.annotations, 'workers/triggered_by': 'version_upload' },
          resources: structuredClone(ops.version.resources) };
        Object.assign(ops.settings.annotations, candidateVersion.annotations);
        Object.assign(candidateVersion.resources.script, { etag: 'b'.repeat(64), last_deployed_from: 'api' });
        delete candidateVersion.resources.script_runtime.assets.html_handling;
        candidateModern = { id: candidateId, assets: { config: { ...structuredClone(ops.modern.assets.config), ...structuredClone(metadata.assets.config),
          html_handling: 'auto-trailing-slash', base_path: '/' }, jwt: metadata.assets.jwt }, modules: [
          { name: 'index.js', content_base64: moduleBytes.toString('base64') },
          { name: 'index.js.map', content_type: 'application/source-map', content_base64: Buffer.from(JSON.stringify({ ...sourceMap,
            sources: sourceMap.sources.map(value => `../../${value}`) }, null, 2)).toString('base64') },
          { name: '__ops_release_ledger.json', content_base64: ledgerBytes(currentLedger).toString('base64') },
        ] };
        return okay({ id: candidateId });
      }
      const deployment = suffix.match(/^\/workers\/scripts\/(ledgetop-[a-z-]+)\/deployments$/u);
      if (deployment && method === 'POST') {
        const state = fixture.snapshots[appByWorker[deployment[1]]], versions = JSON.parse(init.body).versions;
        const staged = versions.some(row => row.version_id === candidateId && row.percentage === 0);
        state.deployment = { id: staged ? '66666666-6666-4666-8666-666666666666' : '77777777-7777-4777-8777-777777777777',
          created_on: staged ? '2026-10-27T06:00:00.123456Z' : '2026-10-27T07:20:51.938465Z', versions, strategy: 'percentage' };
        return okay({ id: state.deployment.id });
      }
      const match = suffix.match(/^\/workers\/(scripts|workers)\/([^/]+)(?:\/(.*))?$/u);
      if (!match) throw Error(`unexpected fake Cloudflare endpoint ${suffix}`);
      const [, family, worker, tail = ''] = match, state = fixture.snapshots[appByWorker[worker]];
      if (!state) throw Error(`unknown fake Worker ${worker}`);
      if (family === 'scripts' && tail === 'deployments?per_page=1') return okay({ deployments: [state.deployment] });
      if (family === 'scripts' && tail === 'versions?per_page=1') return okay({ items: [{ id: state.latest }] });
      if (family === 'scripts' && tail === 'settings') return okay(state.settings);
      if (family === 'scripts' && tail === 'schedules') return okay(state.schedules);
      const versionMatch = tail.match(/^versions\/([a-f0-9-]+)$/u);
      if (family === 'scripts' && versionMatch) return okay(versionMatch[1] === candidateId ? candidateVersion : state.version);
      const modernMatch = tail.match(/^versions\/([a-f0-9-]+)\?include=modules(,sourcemaps)?$/u);
      if (family === 'workers' && modernMatch) {
        const projection = modernMatch[1] === candidateId ? candidateModern : state.modern;
        return okay(modernMatch[2] ? projection : { ...projection,
          modules: projection.modules.filter(row => row.name !== 'index.js.map') });
      }
      throw Error(`unexpected fake capture route ${suffix}`);
    }
    const verifier = parsed.hostname.match(/^(ops-ui-verify-[a-f0-9]{24})\.synthetic-account\.workers\.dev$/u);
    if (verifier) {
      const version = verifierVersions.get(verifier[1]);
      const archived = /^\/_ui\/operations\/[a-f0-9]{40}\/index\.html$/u.test(parsed.pathname);
      const bytes = parsed.pathname === '/' || parsed.pathname === '/index.html'
        ? (version === candidateId ? newAssets.get('/index.html') : oldBytes.get('/index.html'))
        : archived ? oldBytes.get('/index.html') : newAssets.get(parsed.pathname) ?? oldBytes.get(parsed.pathname);
      assert.ok(bytes, `missing fake static byte for ${parsed.pathname}`);
      verifiedReads.push({ version, path: parsed.pathname, method, sha256: hash(bytes) });
      return new Response(method === 'HEAD' ? null : bytes, { status: 200, headers: {
        'Content-Type': parsed.pathname.endsWith('/release.json') ? 'application/json'
          : parsed.pathname === '/' || parsed.pathname === '/index.html' || parsed.pathname.startsWith('/_ui/')
            ? 'text/html' : 'text/javascript', 'Content-Length': String(bytes.length) } });
    }
    throw Error(`unexpected fake provider URL ${url}`);
  };
  let preservationReads = 0, predecessorReads = 0, initialPreservationObservation = true;
  const buildDelay = new Int32Array(new SharedArrayBuffer(4));
  const env = { PRODUCTION_AUTO_RELEASE_ENABLED: 'true', PRODUCTION_AUTO_WORKER: 'ledgetop-ops',
    CLOUDFLARE_ACCOUNT_ID: NATIVE_STAFF_PRODUCTION_TARGET.accountId, CLOUDFLARE_API_TOKEN: 'c'.repeat(32), GITHUB_TOKEN: 'g'.repeat(32),
    GITHUB_RUN_ID: String(workflowRunId), GITHUB_RUN_ATTEMPT: String(workflowRunAttempt),
    PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'success', PRODUCTION_AUTO_PREDECESSOR_SOURCE_SHA: source,
    PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: releaseId };
  try {
    const pendingRelease = runProductionAutoRelease({ workerName: 'ledgetop-ops', env, fetchImpl,
      recipientLoader: () => ({ synthetic: true }), triggerReader: () => triggerRun, sourceReader: () => source,
      runtimeFactory: options => createProductionAutoReleaseAdapter({ ...options, fetchImpl, sourceReader: () => source,
        cloudflarePacerFactory: options => (releasePacer = createProductionAutoCloudflarePacer({ ...options, noWait: true })),
        recipientLoader: () => ({ synthetic: true }), journalFactory: () => ({
          receipt: async value => { journalReceipts.push(structuredClone(value)); },
          recordIntent: async value => { intents.push(structuredClone(value));
            if (intents.length === 1) staffJournaled = true; advanceStaff(10_000); },
          persistResponse: async value => { privateResponses.push({ method: value.method, status: value.status }); },
        }), migrationReader: async () => migrationFixture(source),
        preservationReader: async ({ sourceCommit, token, fetchImpl: preservationFetch }) => {
          assert.equal(token, env.CLOUDFLARE_API_TOKEN);
          assert.equal(preservationFetch, releasePacer.fetchImpl,
            'every preservation read, including stale post-build renewal, uses the shared paced transport');
          preservationReads++;
          const observedAt = new Date(Date.now() - (staffJournaled && staffTiming === 'expired-after-journal'
            ? 61_000 : initialPreservationObservation ? 59_000 : 0)).toISOString();
          initialPreservationObservation = false;
          const observed = preservationObservation(sourceCommit, observedAt);
          if (staffJournaled && staffTiming === 'staff-drift-after-journal') observed.bridgeMismatchCount++;
          return observed;
        },
        predecessorReader: async () => { predecessorReads++; return predecessorProof; },
        buildRunner: () => { if (staffTiming === 'elapsed') advanceStaff(1_200); else Atomics.wait(buildDelay, 0, 0, 1_200); }, buildArtifactsReader: () => artifact }) });
    if (staffTiming === 'overbudget-buckets') {
      await assert.rejects(pendingRelease, error => {
        assert.equal(error.holdPhase, 'upload');
        assert.equal(error.holdCause, 'runtime_cloudflare_projected_request_budget_exceeded'); return true;
      });
      assert.equal(bucketCount, 28); assert.equal(bucketPosts, 0);
      assert.equal(intents.some(row => ['asset-bucket', 'worker-version-upload', 'stage-zero-percent', 'activate-candidate'].includes(row.phase)), false);
      assert.equal(providerCalls.filter(row => row.method === 'POST' && row.url.endsWith('/assets-upload-session')).length, 1,
        'the acknowledged session is not retried after projection refusal');
      assert.equal(journalReceipts.at(-1).status, 'held'); return;
    }
    if (['expired-after-journal', 'staff-drift-after-journal'].includes(staffTiming)) {
      await assert.rejects(pendingRelease, /Automatic release held/);
      assert.equal(intents.length, 1, 'one durable intent, no replay after staff evidence expires');
      assert.equal(providerCalls.some(row => row.url.startsWith(apiBase) && row.method !== 'GET'), false);
      assert.equal(journalReceipts.at(-1).status, 'held');
      assert.equal(preservationReads, 3, 'one initial, one post-build and one post-journal read; no timestamp extension or retry');
      return;
    }
    const result = await pendingRelease;
    const buckets = intents.filter(row => row.phase === 'asset-bucket');
    assert.ok(buckets.length > 10);
    assert.equal(bucketPosts, bucketCount);
    assert.equal(buckets.length, bucketCount);
    assert.equal(preservationReads, 2 * buckets.length + 18,
      'the aged pre-build preservation receipt is refreshed once at the post-build verifier preparation boundary');
    assert.ok(preservationReads <= 2 * bucketCount + 18, 'post-journal reads stay within the exact bounded2B+18 envelope');
    assert.equal(deploymentHeadReads % 6, 0, 'each complete stable capture rereads the three deployment heads twice');
    const fullCaptures = deploymentHeadReads / 6;
    assert.equal(fullCaptures, 2 * bucketCount + 30, 'two capture fences per bucket plus the fixed lifecycle in this legacy-schema fixture');
    assert.equal(cloudflareGetReads, 48 * bucketCount + 824, '24 GETs per stable capture plus fixed verifier/candidate readbacks');
    assert.equal(releasePacer.stats().cloudflareApiRequests,
      providerCalls.filter(call => call.url.startsWith(apiBase)).length,
      'every concrete Cloudflare request in the joined release flowed through the shared pacer');
    assert.ok(releasePacer.stats().cloudflareApiRequests <= buckets.length * PRODUCTION_AUTO_CF_REQUESTS_PER_ASSET_BUCKET
      + PRODUCTION_AUTO_CF_FIXED_REQUEST_HEADROOM,
      'the measured joined request envelope fits the source-derived per-bucket admission estimate');
    assert.equal(releasePacer.stats().mutations,
      providerCalls.filter(call => call.url.startsWith(apiBase) && call.method !== 'GET').length,
      'every Cloudflare mutation consumed an exact dispatch permit');
    assert.equal(exactCiRunReads, 4 * bucketCount + 54, 'two exact main-CI run/jobs proofs per bucket plus fixed lifecycle');
    assert.equal(mainCommitReads, 5 * bucketCount + 61, 'exact main-CI and standalone coordinator source fences');
    assert.equal(predecessorReads, 1, 'the immutable exact-main predecessor artifact is fetched once per run');
    assert.equal(result.verifiedActive, true);
    assert.equal(journalReceipts.at(-1).status, 'verified');
    assert.ok(verifiedReads.some(row => row.path === '/index.html' && row.version === ops.parentId));
    assert.ok(verifiedReads.some(row => row.path === '/index.html' && row.version === candidateId));
    assert.ok(verifiedReads.some(row => row.path === '/assets/old.js'));
    assert.ok(verifiedReads.some(row => row.path === '/assets/new-07.js'));
    assert.ok(privateResponses.length > 0);
    assert.ok(intents.some(row => row.phase === 'temporary-verifier-delete'));
  } finally { fixture.restore(); }
});

function fakeReleaseAdapter(workerName, commit, evidence) {
  const accountId = NATIVE_STAFF_PRODUCTION_TARGET.accountId;
  const parent = '11111111-1111-4111-8111-111111111111', candidate = '22222222-2222-4222-8222-222222222222';
  const firstDeployment = '33333333-3333-4333-8333-333333333333', stagedDeployment = '44444444-4444-4444-8444-444444444444';
  const activeDeployment = '55555555-5555-4555-8555-555555555555', controls = 'c'.repeat(64), module = 'd'.repeat(64);
  const oldBytes = Buffer.from('old'), newBytes = Buffer.from('new');
  const entry = (bytes, assetPath = '/index.html') => ({ path: assetPath, size: bytes.length, sha256: hash(bytes),
    mime: 'text/html', providerHash: hash(bytes).slice(0, 32) });
  const old = { schemaVersion: 1, workerName, accountId, sourceCommit: '9'.repeat(40), parentVersionId: parent,
    observedAt: '2026-10-23T00:00:00.000Z', minimumRetentionHours: 48, automaticPruning: false, assets: [entry(oldBytes)] };
  let current = { activeVersionId: parent, latestVersionId: parent, controlsSHA256: controls, deploymentId: firstDeployment,
    deployedAt: '2026-10-27T05:00:00.000000Z', versions: [{ versionId: parent, percentage: 100 }] };
  let candidateLedger;
  const copy = value => structuredClone(value);
  const adapter = {
    capture: async () => copy(current),
    sourceFence: async () => ({ sourceCommit: commit, mainCommit: commit, clean: true }),
    ciGate: async () => ({ sourceCommit: commit, passed: true }),
    build: async () => ({ sourceCommit: commit, moduleSHA256: module, assets: { entries: [entry(newBytes)], payloads: new Map([['/index.html', newBytes]]) } }),
    readLedger: async () => copy(old),
    readOldAssets: async () => new Map([['/index.html', Buffer.from(oldBytes)]]),
    upload: async input => {
      candidateLedger = input.ledger;
      for (const phase of ['asset-session', 'asset-bucket', 'worker-version-upload'])
        await input.recordIntent({ phase, hashes: [] });
      current.latestVersionId = candidate;
      return { candidateVersionId: candidate, moduleSHA256: module };
    },
    candidateReadback: async input => ({ verified: true, candidateVersionId: candidate, moduleSHA256: module,
      ledgerSHA256: input.ledgerSHA256, controlsSHA256: controls }),
    stageZero: async input => { current = { ...current, deploymentId: stagedDeployment, versions: copy(input.versions), deployedAt: '2026-10-27T06:00:00.123456Z' }; },
    verifyAssets: async input => ({ verified: true, versionRoutingVerified: true, routingDeploymentId: input.routingDeploymentId,
      versionId: input.versionId, ledgerSHA256: input.ledgerSHA256, files: input.ledger.assets.length,
      bytes: input.ledger.assets.reduce((sum, row) => sum + row.size, 0) }),
    activate: async input => { current = { ...current, deploymentId: activeDeployment, activeVersionId: candidate,
      versions: copy(input.versions), deployedAt: '2026-10-27T07:20:51.938465Z' }; },
    readDeployment: async () => copy(current),
    recordIntent: async value => { evidence.intents.push(value.phase); },
    receipt: async value => { evidence.receipts.push(value.status); },
  };
  return adapter;
}

test('runtime entrypoint drives the real coordinator through a complete fake-provider release', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-runtime-success-'));
  try {
    const eventPath = path.join(directory, 'event.json');
    const releaseRunId = 789, releaseAttempt = 1, workerName = 'ledgetop-clients';
    const event = { workflow_run: { name: 'CI', path: '.github/workflows/ci.yml@main', event: 'push', status: 'completed',
      conclusion: 'success', head_branch: 'main', head_sha: sourceCommit, run_attempt: attempt, id: runId,
      repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' },
      head_repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' } } };
    fs.writeFileSync(eventPath, JSON.stringify(event), { flag: 'wx' });
    const env = { PRODUCTION_AUTO_RELEASE_ENABLED: 'true', PRODUCTION_AUTO_WORKER: workerName,
      CLOUDFLARE_ACCOUNT_ID: NATIVE_STAFF_PRODUCTION_TARGET.accountId, CLOUDFLARE_API_TOKEN: 'c'.repeat(32),
      GITHUB_TOKEN: 'g'.repeat(32), GITHUB_RUN_ID: String(releaseRunId), GITHUB_RUN_ATTEMPT: String(releaseAttempt),
      GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: eventPath };
    const evidence = { intents: [], receipts: [] }, recipient = { fixture: 'pinned recipient' };
    let adapterConfig;
    const result = await runProductionAutoRelease({ workerName, env, fetchImpl: async () => { throw Error('unexpected network'); },
      recipientLoader: () => recipient, sourceReader: () => sourceCommit,
      runtimeFactory: options => { adapterConfig = options; return { adapter: fakeReleaseAdapter(workerName, sourceCommit, evidence) }; } });
    assert.equal(result.verifiedActive, true);
    assert.equal(result.minimumRetentionHours, 48);
    assert.equal(result.earliestPermittedPruningAt, '2026-10-29T07:20:51.939Z');
    assert.equal(result.automaticPruning, false);
    assert.equal(adapterConfig.workerName, workerName);
    assert.equal(adapterConfig.sourceCommit, sourceCommit);
    assert.equal(adapterConfig.triggerRun.runId, runId);
    assert.equal(adapterConfig.triggerRun.runAttempt, attempt);
    assert.equal(adapterConfig.recipientLoader(), recipient);
    assert.ok(evidence.intents.includes('activate'));
    assert.equal(evidence.receipts.at(-1), 'verified');
    assert.ok(evidence.receipts.includes('prepared'));
    assert.ok(evidence.receipts.includes('zero-percent-verified'));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

function configuredSnapshotFixture() {
  const accountId = NATIVE_STAFF_PRODUCTION_TARGET.accountId;
  const parentIds = { operations: '11111111-1111-4111-8111-111111111111', client: '22222222-2222-4222-8222-222222222222',
    'ops-sync': '33333333-3333-4333-8333-333333333333' };
  const values = structuredClone(PROFILE), snapshots = {};
  // This synthetic legacy fixture exercises the strict legacy lane, not the
  // separately pinned canonical-v4 installed-profile acceptance.
  values.onboardingAdminOrigin = undefined;
  for (const [app, spec] of Object.entries(values.workers)) {
    const defaults = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'apps', app, 'wrangler.jsonc'), 'utf8')).vars;
    const vars = Object.fromEntries(spec.plainNames.map(key => [key, defaults[key] ?? 'synthetic-fixture']));
    if (app === 'operations') Object.assign(vars, { DELIVERY_BASE_URL: 'https://portal.ledgetopdroneservices.com',
      CLIENT_ONBOARDING_ADMIN_ENABLED: 'true', CLIENT_ONBOARDING_ADMIN_ORIGIN: 'https://ops.ledgetopdroneservices.com',
      CLIENT_ONBOARDING_RECIPIENT_BRIDGE_ENABLED: 'true', CLIENT_ONBOARDING_NOTIFICATIONS_ENABLED: 'true',
      CLIENT_ONBOARDING_NOTIFICATION_STAFF_IDS: '["synthetic-owner"]',
      CLIENT_ONBOARDING_NOTIFICATIONS_NOT_BEFORE: '2026-10-20T00:00:00.000Z',
      PROJECT_ALPHA_DIRECTORY_CREATE_GENERATION_RECOVERY_ENABLED: 'true' });
    if (app === 'client') vars.CLIENT_ONBOARDING_RECIPIENT_BRIDGE_ENABLED = 'true';
    for (const key of Object.keys(spec.plainValueSHA256)) spec.plainValueSHA256[key] = hash(vars[key]);
    const bindings = [...structuredClone(spec.bindings), ...Object.entries(vars).map(([name, text]) => ({ name, type: 'plain_text', text }))];
    const parentId = parentIds[app], ledger = app === 'client' ? {
      schemaVersion: 1, workerName: 'ledgetop-clients', accountId, sourceCommit: '9'.repeat(40), parentVersionId: parentId,
      observedAt: '2026-10-23T00:00:00.000Z', minimumRetentionHours: 48, automaticPruning: false,
      assets: [{ path: '/index.html', size: 3, sha256: hash(Buffer.from('old')), mime: 'text/html', providerHash: hash(Buffer.from('old')).slice(0, 32) }],
    } : null;
    const assets = app === 'ops-sync' ? null : { config: { ...structuredClone(spec.metadata.assets.config), base_path: '/' }, opaque: `${app}-synthetic-existing-association` };
    spec.assetsSHA256 = hash(Buffer.from(canonical(assets)));
    const resources = { script: { ...structuredClone(spec.script), etag: 'a'.repeat(64), last_deployed_from: 'wrangler' },
      script_runtime: structuredClone(spec.runtime), bindings };
    const modules = app === 'client' ? [
      { name: 'index.js', content_base64: Buffer.from('old module').toString('base64') },
      { name: '__ops_release_ledger.json', content_base64: ledgerBytes(ledger).toString('base64') },
    ] : [{ name: 'index.js', content_base64: Buffer.from('old module').toString('base64') }];
    snapshots[app] = { parentId, latest: parentId,
      deployment: { id: parentId, created_on: '2026-10-27T05:00:00.000000Z', versions: [{ version_id: parentId, percentage: 100 }], strategy: 'percentage' },
      version: { id: parentId, resources },
      modern: { id: parentId, assets, modules },
      settings: { ...structuredClone(spec.settings), annotations: { 'workers/message': 'fixture', 'workers/triggered_by': 'fixture' }, bindings: structuredClone(bindings) },
      schedules: { schedules: spec.crons.map(cron => ({ cron, created_on: 'synthetic' })) }, ledger };
  }
  const original = structuredClone(PROFILE);
  Object.assign(PROFILE, values);
  return { snapshots, restore: () => Object.assign(PROFILE, original) };
}

test('deployment transition intent binds verified candidate, original parent, coordinator fence and exact weights', () => {
  const parentVersionId = '11111111-1111-4111-8111-111111111111';
  const candidateVersionId = '22222222-2222-4222-8222-222222222222';
  const intent = { phase: 'stage-zero-percent', parentVersionId, candidateVersionId,
    versions: [{ version_id: parentVersionId, percentage: 100 }, { version_id: candidateVersionId, percentage: 0 }] };
  const coordinatorFence = { parentVersionId, candidateVersionId };
  const args = { intent, candidateVersionId, parentVersionId, baselineVersionId: parentVersionId,
    coordinatorFence, candidateReadbackVerified: true };
  assert.deepEqual(validateDeploymentTransitionIntent(args), { activeVersionId: parentVersionId, latestVersionId: candidateVersionId,
    versions: [{ versionId: parentVersionId, percentage: 100 }, { versionId: candidateVersionId, percentage: 0 }] });
  for (const mutate of [
    value => { value.parentVersionId = '33333333-3333-4333-8333-333333333333'; },
    value => { value.candidateVersionId = '33333333-3333-4333-8333-333333333333'; },
    value => { value.intent.versions[1].version_id = '33333333-3333-4333-8333-333333333333'; },
    value => { value.intent.versions[1].percentage = 1; value.intent.versions[0].percentage = 99; },
    value => { value.intent.versions[1].version_id = parentVersionId; },
    value => { value.coordinatorFence.candidateVersionId = '33333333-3333-4333-8333-333333333333'; },
    value => { value.candidateReadbackVerified = false; },
  ]) { const changed = structuredClone(args); mutate(changed); assert.throws(() => validateDeploymentTransitionIntent(changed)); }
  const activate = { ...structuredClone(args), intent: { phase: 'activate-candidate', parentVersionId, candidateVersionId,
    versions: [{ version_id: candidateVersionId, percentage: 100 }] } };
  assert.equal(validateDeploymentTransitionIntent(activate).activeVersionId, candidateVersionId);
  activate.intent.versions.push({ version_id: parentVersionId, percentage: 0 });
  assert.throws(() => validateDeploymentTransitionIntent(activate));
});

for (const scenario of ['success', 'real-journal-held-history', 'real-journal-cas-latency', 'real-journal-post-cleanup-schema-error', 'real-journal-post-cleanup-type-error',
  'real-journal-post-upload-unselected-head-drift',
  'real-journal-candidate-map-missing', 'real-journal-candidate-map-duplicate', 'real-journal-candidate-map-extra',
  'real-journal-candidate-map-encoding', 'real-journal-candidate-map-source', 'real-journal-candidate-map-names',
  'real-journal-candidate-map-mappings', 'real-journal-candidate-map-content',
  'real-journal-candidate-tag-foreign', 'real-journal-candidate-tag-missing', 'real-journal-candidate-tag-message',
  'real-journal-candidate-tag-trigger', 'real-journal-candidate-tag-classic', 'real-journal-candidate-tag-unselected',
  'real-journal-candidate-resources-bindings', 'real-journal-candidate-resources-runtime', 'real-journal-candidate-resources-exports',
  'real-journal-candidate-resources-html', 'real-journal-candidate-resources-provenance', 'real-journal-candidate-resources-etag',
  'real-journal-candidate-resources-modern-assets',
  'real-journal-candidate-resources-extra-root', 'real-journal-candidate-resources-extra-script',
  'real-journal-post-cas-source-drift', 'real-journal-post-cas-ci-drift',
  'real-journal-post-cas-control-drift', 'real-journal-post-cas-schema-drift', 'real-journal-post-cas-slow-read', 'subsequent-release', 'backend-only', 'backend-only-override-ignored', 'quota-insufficient-after-session',
  'quota-drop-after-verifier-created', 'ledger-tampered', 'ledger-version-mismatch', 'old-index-mismatch',
  'known-manual-version-no-bootstrap', 'first-write-drift', 'activation-drift']) test(
  scenario.startsWith('real-journal-')
    ? `real runtime provider journal lifecycle: ${scenario}`
    : scenario === 'activation-drift'
    ? 'frontend migration drift at activation intent blocks dispatch after earlier writes without retry'
    : scenario === 'subsequent-release'
      ? 'a subsequent P-to-C release reads predecessor ledger lineage from exact active-version modules and verifies old bytes'
      : scenario === 'backend-only'
        ? 'backend-only source changes with identical frontend bytes route through the source release proof asset'
        : scenario === 'backend-only-override-ignored'
          ? 'backend-only candidate proof fails when the version override is ignored'
          : scenario === 'quota-insufficient-after-session'
            ? 'live GitHub quota re-admission holds before any bucket payload or candidate write'
            : scenario === 'quota-drop-after-verifier-created'
              ? 'quota hold still deletes and journals the exact owned candidate verifier'
      : scenario === 'ledger-tampered'
        ? 'tampered active-version ledger bytes fail before journal claim or provider writes'
        : scenario === 'ledger-version-mismatch'
          ? 'ledger module metadata from a different version fails closed before journal claim or provider writes'
          : scenario === 'old-index-mismatch'
            ? 'an old index body mismatch cleans the verifier and prevents application mutation intents'
            : scenario === 'known-manual-version-no-bootstrap'
              ? 'a known manual-static version with a missing bootstrap pin holds before helper, journal or upload'
    : scenario === 'first-write-drift'
      ? 'frontend migration drift before first mutation prevents journal claim and provider writes'
      : 'real runtime adapter drives provider protocol over fake HTTP with microsecond deployment timestamps', async t => {
  const realJournal = scenario.startsWith('real-journal-');
  const postCasCase = scenario.startsWith('real-journal-post-cas-');
  const postCleanupCase = scenario.startsWith('real-journal-post-cleanup-');
  const candidateMapCase = scenario.startsWith('real-journal-candidate-map-');
  const candidateResourceCase = scenario.startsWith('real-journal-candidate-resources-');
  const candidateTagCase = scenario.startsWith('real-journal-candidate-tag-');
  let helperDeleted = false;
  let afterCas = false, elapsed = 100_000;
  if (scenario === 'real-journal-cas-latency' || postCasCase) t.mock.method(performance, 'now', () => elapsed);
  const fixture = configuredSnapshotFixture();
  const clientState = fixture.snapshots.client;
  if (['subsequent-release','backend-only','backend-only-override-ignored'].includes(scenario)) {
    const predecessor = clientState.parentId;
    const currentActive = '33333333-3333-4333-8333-333333333333';
    clientState.parentId = currentActive;
    clientState.latest = currentActive;
    clientState.deployment = { id: '99999999-9999-4999-8999-999999999999',
      created_on: '2026-10-27T05:00:00.000000Z', versions: [{ version_id: currentActive, percentage: 100 }], strategy: 'percentage' };
    clientState.version.id = currentActive;
    clientState.modern.id = currentActive;
    const priorModule = clientState.modern.modules.find(row => row.name === '__ops_release_ledger.json');
    assert.notEqual(JSON.parse(Buffer.from(priorModule.content_base64, 'base64').toString()).parentVersionId, currentActive,
      'the live ledger records the predecessor version, not its own active version');
    assert.equal(JSON.parse(Buffer.from(priorModule.content_base64, 'base64').toString()).parentVersionId, predecessor);
  } else if (scenario === 'ledger-tampered') {
    const priorModule = clientState.modern.modules.find(row => row.name === '__ops_release_ledger.json');
    priorModule.content_base64 = Buffer.from('tampered').toString('base64');
  } else if (scenario === 'ledger-version-mismatch') {
    clientState.modern.id = '33333333-3333-4333-8333-333333333333';
  } else if (scenario === 'known-manual-version-no-bootstrap') {
    const currentActive = '1c606164-9a98-495a-87c9-3be251658d00';
    clientState.parentId = currentActive;
    clientState.latest = currentActive;
    clientState.deployment = { id: '99999999-9999-4999-8999-999999999999',
      created_on: '2026-10-27T05:00:00.000000Z', versions: [{ version_id: currentActive, percentage: 100 }], strategy: 'percentage' };
    clientState.version.id = currentActive;
    clientState.modern.id = currentActive;
  }
  const priorReleaseCommit = '9'.repeat(40);
  if (['backend-only','backend-only-override-ignored'].includes(scenario)) {
    const indexBytes = Buffer.from('old'), digest = hash(indexBytes);
    const priorBuild = addSourceReleaseProofAsset({ application: 'client', sourceCommit: priorReleaseCommit,
      parentVersionId: clientState.version.id, current: { entries: [{ path: '/index.html', size: indexBytes.length,
        sha256: digest, mime: 'text/html', providerHash: digest.slice(0, 32) }], payloads: new Map([['/index.html', indexBytes]]) } });
    clientState.ledger = mergeAssetLedger({ previous: clientState.ledger, current: priorBuild,
      workerName: 'ledgetop-clients', accountId: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
      sourceCommit: priorReleaseCommit, parentVersionId: clientState.version.id, observedAt: '2026-10-27T00:00:00.000Z' });
    clientState.modern.modules.find(row => row.name === '__ops_release_ledger.json').content_base64 = ledgerBytes(clientState.ledger).toString('base64');
  }
  const calls = [], intents = [], publicReceipts = [], privateResponses = [], verifierVersions = new Map(), activeVerifiers = new Set();
  const sourceCommit = ['backend-only','backend-only-override-ignored'].includes(scenario) ? 'b'.repeat(40) : 'a'.repeat(40);
  const heldSource = '6bcd6c15148a3c92c41ba93b808e7c09385d78eb', journalHttp = createJournalGitHttp([sourceCommit, heldSource]);
  let concreteJournal, heldOperation;
  const candidateId = '44444444-4444-4444-8444-444444444444';
  const priorReleaseProofPath = `/_ui/client/${priorReleaseCommit}/release.json`;
  const priorReleaseProofBytes = Buffer.from(`${JSON.stringify({ schemaVersion: 1, workerName: 'ledgetop-clients',
    sourceCommit: priorReleaseCommit, parentVersionId: clientState.version.id })}\n`);
  let uploadedLedger, uploadedReleaseProof;
  const moduleBytes = Buffer.from(['subsequent-release','backend-only','backend-only-override-ignored'].includes(scenario)
    ? 'export default {fetch(){return new Response("backend source changed")}};'
    : 'export default {fetch(){return new Response("synthetic")}};');
  const sourceMap = { version: 3, file: 'index.js', sources: ['synthetic.ts'], sourcesContent: ['export default {};'], names: [], mappings: 'AAAA' };
  const sourceMapBytes = Buffer.from(JSON.stringify(sourceMap)), newAsset = Buffer.from(
    ['subsequent-release','backend-only','backend-only-override-ignored'].includes(scenario) ? 'old' : 'new');
  const releaseProofPath = `/_ui/client/${sourceCommit}/release.json`;
  const releaseProofBytes = Buffer.from(`${JSON.stringify({ schemaVersion: 1, workerName: 'ledgetop-clients', sourceCommit,
    parentVersionId: clientState.version.id })}\n`);
  const artifact = { moduleBytes, sourceMapBytes, sourceMap, assets: {
    entries: [{ path: '/index.html', size: newAsset.length, sha256: hash(newAsset), mime: 'text/html', providerHash: hash(newAsset).slice(0, 32) }],
    payloads: new Map([['/index.html', newAsset]]),
  } };
  const ciRun = { id: 678, run_number: 99, run_attempt: 3, name: 'CI', path: '.github/workflows/ci.yml@main', head_sha: sourceCommit,
    head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' },
    head_repository: { full_name: 'ledgetoptechnologies/LedgeTop-Ops' } };
  const { REQUIRED_MAIN_JOBS, REQUIRED_OPS_TEST_STEPS } = await import('./production-auto-ci.mjs');
  const jobs = REQUIRED_MAIN_JOBS.map(name => ({ name, status: 'completed', conclusion: 'success', run_id: ciRun.id, run_attempt: ciRun.run_attempt, head_sha: sourceCommit,
    steps: REQUIRED_OPS_TEST_STEPS[name] ? [{ name: REQUIRED_OPS_TEST_STEPS[name], status: 'completed', conclusion: 'success' }] : [] }));
  const ok = (result, status = 200) => Response.json({ success: true, errors: [], result }, { status });

  const apiBase = `https://api.cloudflare.com/client/v4/accounts/${NATIVE_STAFF_PRODUCTION_TARGET.accountId}`;
  const appByWorker = Object.fromEntries(Object.entries(PROFILE.workers).map(([app, spec]) => [spec.name, app]));
  const now = () => fixture.snapshots.client;
  let lateDriftHeads = 0;
  let candidateLegacyReadAttempts = 0, candidateVisibility404s = 1, migrationDrift = false, activationMethodCalls = 0,
    activationDispatches = 0, assetSessionReturned = false, candidateVerifierCreated = false, candidateVerifierName;
  const verifierSources = new Map(), verifierBindings = new Map();
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url); calls.push({ url, method: init.method ?? 'GET', headers: init.headers });
    if (parsed.origin === 'https://api.github.com') {
      if (realJournal) {
        const gitResponse = await journalHttp.fetch(url, init);
        if (gitResponse) return gitResponse;
      }
      if (scenario === 'real-journal-cas-latency') {
        if (parsed.pathname === '/rate_limit') elapsed += 1_000;
        if (parsed.pathname.endsWith(`/actions/runs/${ciRun.id}/jobs`)) elapsed += 22_000;
      }
      if (afterCas && scenario === 'real-journal-post-cas-slow-read'
        && parsed.pathname.endsWith(`/actions/runs/${ciRun.id}/jobs`)) elapsed += 31_000;
      if (parsed.pathname === '/rate_limit') return githubRateLimit(
        scenario === 'quota-insufficient-after-session' && assetSessionReturned
          || scenario === 'quota-drop-after-verifier-created' && candidateVerifierCreated ? 0 : 1_000);
      if (parsed.pathname.endsWith('/commits/main')) return Response.json({ sha:
        afterCas && scenario === 'real-journal-post-cas-ci-drift' ? 'd'.repeat(40) : sourceCommit });
      if (parsed.pathname.endsWith('/actions/workflows/ci.yml/runs')) return Response.json({ total_count: 1, workflow_runs: [ciRun] });
      if (parsed.pathname.endsWith(`/actions/runs/${ciRun.id}/jobs`)) return Response.json({ total_count: jobs.length, jobs });
      throw Error('unexpected synthetic GitHub request');
    }
    if (url.startsWith(apiBase)) {
      const suffix = parsed.pathname.slice(new URL(apiBase).pathname.length) + parsed.search;
      if (suffix === '/workers/subdomain') return ok({ subdomain: 'synthetic-account' });
      const temp = suffix.match(/^\/workers\/scripts\/(ops-ui-verify-[a-f0-9]{24})(?:\/(.*))?$/u);
      if (temp) {
        const [, name, tail = ''] = temp;
        if (init.method === 'GET' && !tail) return activeVerifiers.has(name) ? ok({ id: name })
          : Response.json({ success: false, errors: [{ code: 10007 }] }, { status: 404 });
        if (init.method === 'PUT') {
          const source = await init.body.get('index.js').text(), metadata = JSON.parse(init.body.get('metadata'));
          verifierSources.set(name, source); verifierBindings.set(name, metadata.bindings);
          if (source.includes(candidateId)) { candidateVerifierCreated = true; candidateVerifierName = name; }
          verifierVersions.set(name, source.includes(candidateId) ? candidateId : fixture.snapshots.client.parentId);
          activeVerifiers.add(name);
          return ok({ id: candidateId });
        }
        if (tail === 'versions?per_page=1') return ok({ items: [{ id: verifierVersions.get(name) }] });
        const verifierVersion = tail.match(/^versions\/([a-f0-9-]+)$/u);
        if (verifierVersion) return ok({ id: verifierVersion[1], resources: { bindings: verifierBindings.get(name) } });
        if (tail === 'settings') return ok({ bindings: [{ name: 'SOURCE_ASSETS', type: 'service', service: 'ledgetop-clients', environment: 'production' }] });
        if (tail === 'subdomain' && init.method === 'POST') return ok({ enabled: true, previews_enabled: false });
        if (tail === 'subdomain') return ok({ enabled: true, previews_enabled: false });
        if (init.method === 'DELETE') { activeVerifiers.delete(name); helperDeleted = true; return ok({}); }
      }
      const temporaryModern = suffix.match(/^\/workers\/workers\/(ops-ui-verify-[a-f0-9]{24})\/versions\/([a-f0-9-]+)\?include=modules$/u);
      if (temporaryModern) return ok({ id: temporaryModern[2], modules: [{ name: 'index.js',
        content_base64: Buffer.from(verifierSources.get(temporaryModern[1])).toString('base64') }] });
      if (suffix === '/workers/scripts/ledgetop-clients/assets-upload-session' && init.method === 'POST') {
        assert.match(init.headers.Authorization, /^Bearer [A-Za-z0-9_-]{32,}$/u);
        const manifest = JSON.parse(init.body).manifest;
        assert.equal(manifest[releaseProofPath].size, releaseProofBytes.length);
        assetSessionReturned = true;
        return ok({ jwt: 'synthetic.uploadsession.jwt', buckets: [[manifest[releaseProofPath].hash]] });
      }
      if (suffix === '/workers/assets/upload?base64=true' && init.method === 'POST') {
        const rows = [...init.body.entries()]; assert.equal(rows.length, 1);
        uploadedReleaseProof = Buffer.from(await rows[0][1].text(), 'base64');
        assert.deepEqual(uploadedReleaseProof, releaseProofBytes);
        return ok({ jwt: 'synthetic.uploadcomplete.jwt' }, 201);
      }
      if (suffix === '/workers/scripts/ledgetop-clients/versions?bindings_inherit=strict' && init.method === 'POST') {
        const metadata = JSON.parse(init.body.get('metadata'));
        assert.equal(metadata.assets.jwt, 'synthetic.uploadcomplete.jwt');
        const newLedger = JSON.parse(await init.body.get('__ops_release_ledger.json').text());
        uploadedLedger = newLedger;
        assert.equal(newLedger.minimumRetentionHours, 48);
        const state = now(); state.latest = candidateId;
        state.candidateVersion = { id: candidateId, annotations: { ...metadata.annotations, 'workers/triggered_by': 'version_upload' },
          resources: structuredClone(state.version.resources) };
        Object.assign(state.settings.annotations, state.candidateVersion.annotations);
        if (candidateTagCase) {
          const change = scenario.slice('real-journal-candidate-tag-'.length);
          if (change === 'foreign') state.settings.annotations['workers/tag'] = 'auto-eeeeeeeeeeee';
          if (change === 'missing') delete state.settings.annotations['workers/tag'];
          if (change === 'message') state.candidateVersion.annotations['workers/message'] = 'foreign';
          if (change === 'trigger') state.settings.annotations['workers/triggered_by'] = 'manual';
          if (change === 'classic') state.candidateVersion.annotations['workers/tag'] = 'auto-eeeeeeeeeeee';
          if (change === 'unselected') fixture.snapshots.operations.settings.annotations['workers/tag'] = 'auto-eeeeeeeeeeee';
        }
        Object.assign(state.candidateVersion.resources.script, { etag: 'b'.repeat(64), last_deployed_from: 'api' });
        delete state.candidateVersion.resources.script_runtime.assets.html_handling;
        state.candidateModern = { id: candidateId, assets: structuredClone(state.modern.assets), modules: [
          { name: 'index.js', content_base64: moduleBytes.toString('base64') },
          { name: 'index.js.map', content_type: 'application/source-map', content_base64: Buffer.from(JSON.stringify({ ...sourceMap,
            sources: sourceMap.sources.map(value => `../../${value}`) }, null, 2)).toString('base64') },
          { name: '__ops_release_ledger.json', content_base64: Buffer.from(await init.body.get('__ops_release_ledger.json').arrayBuffer()).toString('base64') },
        ] };
        if (candidateMapCase) {
          const modules = state.candidateModern.modules, map = modules.find(row => row.name === 'index.js.map');
          const change = scenario.slice('real-journal-candidate-map-'.length);
          if (change === 'missing') state.candidateModern.modules = modules.filter(row => row !== map);
          else if (change === 'duplicate') modules.push({ ...map });
          else if (change === 'extra') modules.push({ name: 'unexpected.js', content_base64: 'eA==' });
          else if (change === 'encoding') map.content_base64 += '\n';
          else {
            const value = JSON.parse(Buffer.from(map.content_base64, 'base64').toString('utf8'));
            if (change === 'source') value.sources = ['different.ts'];
            if (change === 'names') value.names = ['different'];
            if (change === 'mappings') value.mappings = 'AAAB';
            if (change === 'content') value.sourcesContent = ['different source'];
            map.content_base64 = Buffer.from(JSON.stringify(value)).toString('base64');
          }
        }
        if (candidateResourceCase) {
          const resources = state.candidateVersion.resources;
          const change = scenario.slice('real-journal-candidate-resources-'.length);
          if (change === 'bindings') resources.bindings.pop();
          if (change === 'runtime') resources.script_runtime.compatibility_date = '2026-08-01';
          if (change === 'exports') resources.script.named_handlers.push({ name: 'Unexpected', handlers: ['fetch'] });
          if (change === 'html') resources.script_runtime.assets.html_handling = 'drop-trailing-slash';
          if (change === 'provenance') resources.script.last_deployed_from = 'wrangler';
          if (change === 'etag') resources.script.etag = '';
          if (change === 'modern-assets') state.candidateModern.assets.config.not_found_handling = 'none';
          if (change === 'extra-root') resources.unreviewedResource = true;
          if (change === 'extra-script') resources.script.unreviewedField = true;
        }
        return ok({ id: candidateId });
      }
      const deploymentMatch = suffix.match(/^\/workers\/scripts\/(ledgetop-[a-z-]+)\/deployments$/u);
      if (deploymentMatch && init.method === 'POST') {
        const app = appByWorker[deploymentMatch[1]], state = fixture.snapshots[app], requested = JSON.parse(init.body).versions;
        const candidateRow = requested.find(row => row.version_id === candidateId);
        if (candidateRow?.percentage === 0) state.deployment = { id: '66666666-6666-4666-8666-666666666666', created_on: '2026-10-27T06:00:00.123456Z', versions: requested };
        else { activationDispatches++; state.deployment = { id: '77777777-7777-4777-8777-777777777777', created_on: '2026-10-27T07:20:51.938465Z', versions: requested }; }
        return ok({ id: state.deployment.id });
      }
      const match = suffix.match(/^\/workers\/(scripts|workers)\/([^/]+)(?:\/(.*))?$/u);
      if (!match) throw Error(`unexpected synthetic Cloudflare endpoint: ${suffix}`);
      const [, family, name, tail = ''] = match, app = appByWorker[name], state = fixture.snapshots[app];
      if (!state) throw Error(`unexpected synthetic Worker: ${name}`);
      if (family === 'workers' && tail === `versions/${candidateId}?include=modules,sourcemaps`) return ok(state.candidateModern);
      if (family === 'workers' && tail === `versions/${candidateId}?include=modules`) return ok({ ...state.candidateModern,
        modules: state.candidateModern.modules.filter(row => row.name !== 'index.js.map') });
      if (family === 'scripts' && tail === 'deployments?per_page=1') {
        const deployment = structuredClone(state.deployment);
        if (scenario === 'real-journal-post-upload-unselected-head-drift' && name === 'ledgetop-ops'
          && clientState.latest === candidateId && ++lateDriftHeads === 2)
          deployment.id = '77777777-7777-4777-8777-777777777777';
        return ok({ deployments: [deployment] });
      }
      if (family === 'scripts' && tail === 'versions?per_page=1') return ok({ items: [{ id: state.latest }] });
      if (family === 'scripts' && tail === 'settings') return ok(state.settings);
      if (family === 'scripts' && tail === 'schedules') return ok(state.schedules);
      const versionMatch = tail.match(/^versions\/([a-f0-9-]+)$/u);
      if (family === 'scripts' && versionMatch) {
        if (versionMatch[1] === candidateId) {
          candidateLegacyReadAttempts++;
          if (candidateVisibility404s > 0) {
            candidateVisibility404s--;
            return Response.json({ success: false, result: null, errors: [{ code: 100146, message: 'synthetic propagation' }] }, { status: 404 });
          }
          return ok(state.candidateVersion);
        }
        return ok(state.version);
      }
      if (family === 'workers' && /^versions\/[a-f0-9-]+\?include=modules$/u.test(tail)) return ok(state.modern);
      throw Error(`unexpected synthetic Cloudflare route: ${suffix}`);
    }
    const workerMatch = parsed.hostname.match(/^(ops-ui-verify-[a-f0-9]{24})\.synthetic-account\.workers\.dev$/u);
    if (workerMatch) {
      assert.match(init.headers.Authorization, /^Bearer [A-Za-z0-9_-]{43}$/u);
      assert.match(parsed.pathname, /^\/(?:index\.html|_ui\/client\/[a-f0-9]{40}\/(?:index\.html|release\.json))$/u);
      const archivedAsset = /^\/_ui\/client\/[a-f0-9]{40}\/index\.html$/u.test(parsed.pathname);
      if (parsed.pathname === priorReleaseProofPath) {
        return new Response(init.method === 'HEAD' ? null : priorReleaseProofBytes, { status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(priorReleaseProofBytes.length) } });
      }
      if (parsed.pathname === releaseProofPath) {
        const verifierSource = verifierSources.get(workerMatch[1]);
        assert.match(verifierSource, /Cloudflare-Workers-Version-Overrides/u);
        assert.ok(verifierSource.includes(JSON.stringify(`ledgetop-clients="${candidateId}"`)));
        if (scenario === 'backend-only-override-ignored' || verifierVersions.get(workerMatch[1]) !== candidateId)
          return new Response(null, { status: 404 });
        return new Response(init.method === 'HEAD' ? null : uploadedReleaseProof, { status: 200,
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(releaseProofBytes.length) } });
      }
      const bytes = archivedAsset ? Buffer.from('old')
        : verifierVersions.get(workerMatch[1]) === candidateId ? newAsset
          : scenario === 'old-index-mismatch' ? Buffer.from('bad') : Buffer.from('old');
      return new Response(init.method === 'HEAD' ? null : bytes, { status: 200,
        headers: { 'Content-Type': 'text/html', 'Content-Length': String(bytes.length) } });
    }
    throw Error('unexpected synthetic network destination');
  };
  try {
    const eventPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-actual-runtime-'));
    try {
      const eventPath = path.join(eventPathDir, 'event.json');
      fs.writeFileSync(eventPath, JSON.stringify({ workflow_run: { ...ciRun, run_attempt: ciRun.run_attempt } }), { flag: 'wx' });
      const env = { PRODUCTION_AUTO_RELEASE_ENABLED: 'true', PRODUCTION_AUTO_WORKER: 'ledgetop-clients',
        CLOUDFLARE_ACCOUNT_ID: NATIVE_STAFF_PRODUCTION_TARGET.accountId, CLOUDFLARE_API_TOKEN: 'c'.repeat(32), GITHUB_TOKEN: 'g'.repeat(32),
        GITHUB_RUN_ID: '789', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: eventPath };
      let syntheticRecipient = { synthetic: true };
      if (realJournal) {
        const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
        syntheticRecipient = { schemaVersion: 1,
          keyIdSha256: hash(pair.publicKey.export({ type: 'spki', format: 'der' })),
          publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }) };
        const previous = new ProductionAutoJournal({ token: env.GITHUB_TOKEN, workerName: 'ledgetop-clients',
          sourceCommit: heldSource, ciRunId: 600, ciRunAttempt: 1, workflowRunId: 700, workflowRunAttempt: 1,
          runtime: { profileSha256: '1'.repeat(64), moduleSha256: '2'.repeat(64), ledgerSha256: null },
          recipient: syntheticRecipient, responseDirectory: path.join(eventPathDir, 'prior-sealed'), fetchImpl });
        const baseReceipt = { schemaVersion: 1, sourceCommit: heldSource, workerName: 'ledgetop-clients',
          phase: 'prepare', writesAttempted: false };
        await previous.receipt({ ...baseReceipt, status: 'started', parentVersionId: clientState.parentId, controlsSHA256: '3'.repeat(64) });
        await previous.receipt({ ...baseReceipt, status: 'held', failureCode: 'release_prepare_failed', reconciliationCode: 'not_attempted' });
        heldOperation = structuredClone(previous.snapshot().operations[0]);
      }
      const journalFactory = options => realJournal ? (() => {
        concreteJournal = new ProductionAutoJournal({ ...options, responseDirectory: path.join(eventPathDir, 'sealed') });
        // Instrument only after the real consumer accepts and persists each input.
        return {
          receipt: async row => { await concreteJournal.receipt(row); publicReceipts.push(structuredClone(row)); },
          recordIntent: async row => { await concreteJournal.recordIntent(row); intents.push(structuredClone(row));
            if (scenario === 'real-journal-cas-latency') elapsed += 10_000;
            if (postCasCase && !afterCas) {
              afterCas = true;
              if (scenario === 'real-journal-post-cas-schema-drift') migrationDrift = true;
              if (scenario === 'real-journal-post-cas-control-drift')
                fixture.snapshots.client.settings.annotations['workers/message'] = 'ignored-api-annotation';
              if (scenario === 'real-journal-post-cas-control-drift')
                fixture.snapshots.client.settings.logpush = !fixture.snapshots.client.settings.logpush;
            } },
          persistResponse: async row => { await concreteJournal.persistResponse(row); privateResponses.push({ path: row.path,
            method: row.method, status: row.status, rawResponseBytes: row.rawResponse?.length ?? 0 }); },
        };
      })() : ({
        receipt: async row => { publicReceipts.push(structuredClone(row)); },
        recordIntent: async row => { intents.push(structuredClone(row)); },
        persistResponse: async row => { privateResponses.push({ path: row.path, method: row.method, status: row.status, rawResponseBytes: row.rawResponse?.length ?? 0 }); },
      });
      let migrationCalls = 0;
      const adapterFactory = options => createProductionAutoReleaseAdapter({ ...options, fetchImpl, journalFactory,
        migrationReader: async input => { assert.equal(input.token, env.CLOUDFLARE_API_TOKEN); assert.equal(input.sourceCommit, sourceCommit);
          if (helperDeleted && scenario === 'real-journal-post-cleanup-schema-error')
            throw Object.assign(Error('preservation_capture_or_metadata_stale'), { code: 'preservation_capture_or_metadata_stale' });
          migrationCalls++; const value = migrationFixture(sourceCommit);
          if (migrationDrift) value.databases[1].ledgerNamesSha256 = '5'.repeat(64);
          return value; },
        providerFactory: providerOptions => {
          const provider = new ProductionCloudflareProvider(providerOptions);
          if (scenario === 'activation-drift') {
            const activate = provider.activateCandidate.bind(provider);
            provider.activateCandidate = input => { activationMethodCalls++; migrationDrift = true; return activate(input); };
          }
          return provider;
        },
        recipientLoader: () => syntheticRecipient, sourceReader: () => {
          if (helperDeleted && scenario === 'real-journal-post-cleanup-type-error') throw TypeError('synthetic private source data');
          return afterCas && scenario === 'real-journal-post-cas-source-drift' ? 'd'.repeat(40) : sourceCommit; },
        buildRunner: () => {},
        ...(scenario === 'known-manual-version-no-bootstrap'
          ? { assetBootstrapReader: () => { throw Error('asset_bootstrap_successful_receipt_required'); } } : {}),
        buildArtifactsReader: () => { if (scenario === 'first-write-drift') migrationDrift = true; return artifact; } });
      const release = runProductionAutoRelease({ workerName: 'ledgetop-clients', env, fetchImpl,
        recipientLoader: () => syntheticRecipient, triggerReader: () => ({ sourceCommit, runId: ciRun.id, runAttempt: ciRun.run_attempt }),
        sourceReader: () => sourceCommit, runtimeFactory: adapterFactory });
      if (scenario === 'real-journal-post-upload-unselected-head-drift') {
        await assert.rejects(release, error => { assert.equal(error.holdPhase, 'candidate-readback'); return true; });
        assert.equal(intents.filter(row => row.phase === 'worker-version-upload').length, 1);
        assert.equal(intents.some(row => ['stage-zero-percent', 'activate-candidate'].includes(row.phase)), false);
        assert.equal(activationDispatches, 0);
        assert.equal(lateDriftHeads, 4, 'one failed capture and one held reconciliation; neither recaptures');
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (candidateMapCase || candidateResourceCase || candidateTagCase) {
        await assert.rejects(release, error => {
          assert.equal(error.holdPhase, 'candidate-readback');
          assert.equal(error.holdCause, candidateTagCase ? scenario.endsWith('unselected') ? 'runtime_candidate_state_refused' : 'production_auto_upload_tag_refused'
            : candidateResourceCase ? 'runtime_candidate_configuration_drift'
            : ['missing', 'duplicate', 'extra'].some(value => scenario.endsWith(value))
              ? 'runtime_candidate_module_readback_refused' : 'runtime_candidate_map_readback_refused');
          return true;
        });
        assert.equal(activationDispatches, 0);
        assert.equal(intents.some(row => ['stage-zero-percent', 'activate-candidate'].includes(row.phase)), false);
        assert.equal(intents.filter(row => row.phase === 'worker-version-upload').length, 1, 'no upload retry');
        assert.equal(activeVerifiers.size, 0);
        const document = concreteJournal.snapshot();
        assert.equal(document.operations.find(row => row.sourceCommit === sourceCommit).state, 'held');
        assert.deepEqual(document.operations.find(row => row.sourceCommit === heldSource), heldOperation);
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (postCleanupCase) {
        await assert.rejects(release, error => {
          assert.equal(error.holdPhase, 'prepare');
          assert.equal(error.holdStep, scenario.endsWith('schema-error') ? 'old_assets_schema' : 'old_assets_final_fence');
          assert.equal(error.holdCause, scenario.endsWith('schema-error') ? 'preservation_capture_or_metadata_stale' : 'unexpected_error');
          assert.equal(error.holdErrorType, scenario.endsWith('type-error') ? 'TypeError' : undefined);
          assert.equal(String(error).includes('synthetic private'), false);
          return true;
        });
        const operation = concreteJournal.snapshot().operations.find(row => row.sourceCommit === sourceCommit);
        assert.deepEqual(operation.intents.map(row => row.phase),
          ['temporary-verifier-create', 'temporary-verifier-enable', 'temporary-verifier-delete']);
        assert.equal(operation.responses.length, 3);
        assert.ok(operation.responses.every(row => row.providerAcknowledged === true && row.status === 200));
        assert.equal(activeVerifiers.size, 0);
        assert.equal(publicReceipts.at(-1).status, 'held');
        assert.equal(publicReceipts.some(row => row.status === 'prepared'), false);
        assert.equal(JSON.stringify(publicReceipts).includes('synthetic private'), false);
        assert.deepEqual(concreteJournal.snapshot().operations.find(row => row.sourceCommit === heldSource), heldOperation);
        assert.equal(calls.filter(row => row.url.startsWith(apiBase) && row.method !== 'GET').length, 3);
      } else if (postCasCase) {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(intents.length, 1, 'the original intent is durable exactly once');
        assert.equal(concreteJournal.snapshot().operations.find(row => row.sourceCommit === sourceCommit).intents.length, 1);
        assert.deepEqual(concreteJournal.snapshot().operations.find(row => row.sourceCommit === heldSource), heldOperation);
        assert.equal(calls.some(call => call.url.startsWith(apiBase) && call.method !== 'GET'), false,
          'post-CAS drift or an overlong fresh read refuses before the first provider mutation');
        assert.equal(activationDispatches, 0);
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (scenario === 'quota-insufficient-after-session') {
        await assert.rejects(release, /Automatic release held/);
        assert.ok(intents.some(row => row.phase === 'asset-session'));
        assert.equal(intents.some(row => row.phase === 'asset-bucket'), false,
          'insufficient live core quota is detected before payload resolution and bucket intent');
        assert.equal(calls.some(call => call.url.startsWith(apiBase) && call.url.includes('/workers/assets/upload?base64=true')), false);
        assert.equal(calls.some(call => call.url.endsWith('/versions?bindings_inherit=strict') || call.url.endsWith('/deployments')), false,
          'the candidate version, stage, and activation are never dispatched after failed admission');
        assert.equal(activationDispatches, 0);
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (scenario === 'quota-drop-after-verifier-created') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(candidateVerifierCreated, true);
        assert.ok(intents.some(row => row.phase === 'temporary-verifier-delete' && row.name === candidateVerifierName),
          'exact candidate helper DELETE intent remains durably receipted after quota hold');
        assert.ok(calls.some(call => call.method === 'DELETE' && call.url.endsWith(`/workers/scripts/${candidateVerifierName}`)),
          'the privately owned candidate verifier is deleted despite unavailable full-release quota');
        assert.ok(privateResponses.some(row => row.method === 'DELETE' && row.path.endsWith(`/workers/scripts/${candidateVerifierName}`)
          && row.status === 200), 'the owned cleanup acknowledgement is sealed');
        assert.equal(activationDispatches, 0);
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (scenario === 'ledger-tampered' || scenario === 'ledger-version-mismatch') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(publicReceipts.length, 0, 'invalid active ledger is refused before preparation receipt/claim');
        assert.equal(intents.length, 0, 'no provider mutation intent is emitted');
        assert.equal(calls.some(call => call.url.startsWith(apiBase) && call.method !== 'GET'), false,
          'the malformed or mismatched versioned ledger stops before provider writes');
        assert.equal(activationDispatches, 0);
      } else if (scenario === 'old-index-mismatch') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(intents.some(row => ['asset-session', 'asset-bucket', 'worker-version-upload', 'stage-zero-percent', 'activate-candidate'].includes(row.phase)), false,
          'old-index proof fails before asset upload, version creation, staging, or activation');
        assert.ok(intents.some(row => row.phase === 'temporary-verifier-create'));
        assert.ok(intents.some(row => row.phase === 'temporary-verifier-delete'));
        assert.ok(calls.some(call => call.method === 'DELETE' && call.url.includes('/ops-ui-verify-')));
        assert.equal(calls.some(call => call.url.includes('assets-upload-session') || call.url.endsWith('/deployments')
          || call.url.endsWith('/versions?bindings_inherit=strict')), false);
        assert.equal(activationDispatches, 0);
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (scenario === 'backend-only-override-ignored') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(activationDispatches, 0, 'the ignored candidate override cannot reach activation');
        assert.equal(clientState.ledger.assets.some(row => row.path === releaseProofPath), false,
          'the active predecessor namespace lacks the new source commit proof path');
        assert.equal(intents.some(row => row.phase === 'activate-candidate'), false);
        assert.ok(intents.some(row => row.phase === 'stage-zero-percent'), 'candidate routing is checked at zero percent first');
        assert.ok(calls.some(call => call.url.startsWith('https://ops-ui-verify-') && call.url.endsWith(releaseProofPath)),
          'the new source proof path is fetched through the private verifier');
        assert.equal(publicReceipts.at(-1).status, 'held');
      } else if (scenario === 'first-write-drift') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(intents.length, 0, 'no mutation intent is persisted');
        assert.equal(publicReceipts.length, 0, 'journal is not claimed before the migration fence passes');
        assert.equal(privateResponses.length, 0);
        assert.equal(calls.some(call => call.url.startsWith(apiBase) && call.method !== 'GET'), false,
          'the preflight migration drift stops before any Cloudflare write');
        assert.equal(activationMethodCalls, 0);
        assert.equal(activationDispatches, 0);
        assert.ok(migrationCalls >= 2, 'the ledger is rechecked after build and before first mutation preparation');
      } else if (scenario === 'known-manual-version-no-bootstrap') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(intents.length, 0, 'bootstrap refusal occurs before helper or upload mutation intents');
        assert.equal(publicReceipts.length, 0, 'bootstrap refusal occurs before journal claim');
        assert.equal(privateResponses.length, 0);
        assert.equal(calls.some(call => call.url.startsWith(apiBase) && call.method !== 'GET'), false,
          'known manual-static version cannot silently release against its passive incomplete ledger');
        assert.equal(calls.some(call => call.url.includes('/ops-ui-verify-')), false,
          'the verifier helper is not created until an exact successful active receipt is pinned');
        assert.equal(calls.some(call => call.url.includes('assets-upload-session') || call.url.endsWith('/deployments')
          || call.url.endsWith('/versions?bindings_inherit=strict')), false);
      } else if (scenario === 'activation-drift') {
        await assert.rejects(release, /Automatic release held/);
        assert.equal(activationMethodCalls, 1, 'the provider path reaches the activation intent boundary');
        assert.equal(activationDispatches, 0, 'migration drift is checked before activation HTTP dispatch');
        assert.equal(intents.some(row => row.phase === 'activate-candidate'), false, 'the activation intent is not journaled after drift');
        assert.ok(intents.some(row => row.phase === 'worker-version-upload'));
        assert.ok(intents.some(row => row.phase === 'stage-zero-percent'));
        assert.equal(publicReceipts.at(-1).status, 'held');
        assert.equal(publicReceipts.at(-1).writesAttempted, true);
        assert.equal(migrationCalls > 2, true, 'migration state is reread after earlier writes');
        assert.equal(activationDispatches, 0, 'there is no automatic activation retry');
      } else {
        const result = await release;
        assert.equal(result.verifiedActive, true);
        assert.ok(migrationCalls >= intents.length + 2, 'both migration ledgers are checked before provider mutations and during preparation');
        assert.equal(result.cutoverObservedAt, '2026-10-27T07:20:51.938465Z');
        assert.equal(result.earliestPermittedPruningAt, '2026-10-29T07:20:51.939Z');
        assert.equal(result.minimumRetentionHours, 48);
        assert.equal(result.automaticPruning, false);
        if (scenario === 'subsequent-release') {
          assert.equal(uploadedLedger.parentVersionId, '33333333-3333-4333-8333-333333333333',
            'the newly written ledger records the active P version as its predecessor');
        }
        assert(candidateLegacyReadAttempts >= 3, 'one transient candidate GET is retried and later captures remain complete');
        assert.equal(candidateVisibility404s, 0);
        assert.ok(intents.some(row => row.phase === 'temporary-verifier-create'));
        assert.ok(intents.some(row => row.phase === 'asset-session'));
        assert.ok(intents.some(row => row.phase === 'worker-version-upload'));
        assert.ok(intents.some(row => row.phase === 'stage-zero-percent'));
        assert.ok(intents.some(row => row.phase === 'activate-candidate'));
        assert.equal(activationDispatches, 1);
        assert.equal(publicReceipts.at(-1).status, 'verified');
        if (realJournal) {
          const document = concreteJournal.snapshot();
          assert.equal(document.operations.length, 2);
          assert.deepEqual(document.operations.find(row => row.sourceCommit === heldSource), heldOperation,
            'the held source remains byte-for-byte logically unchanged; the new source appends its own operation');
          const operation = document.operations.find(row => row.sourceCommit === sourceCommit);
          assert.equal(operation.state, 'verified-pending-artifact');
          assert.equal(operation.receipts.at(-1).status, 'verified');
          for (const phase of ['temporary-verifier-create', 'temporary-verifier-enable', 'temporary-verifier-delete'])
            assert.equal(operation.intents.filter(row => row.phase === phase).length, 3, `${phase}: old, staged and active verifiers`);
          const firstCreate = operation.intents.find(row => row.phase === 'temporary-verifier-create');
          assert.equal(Object.hasOwn(firstCreate.coordinatorFence, 'candidateVersionId'), false);
          assert.ok(operation.intents.filter(row => row.phase === 'temporary-verifier-enable')
            .every(row => row.workerName === 'ledgetop-clients'));
          for (const row of operation.intents.filter(row => ['stage-zero-percent', 'activate-candidate'].includes(row.phase)))
            assert.equal(row.coordinatorFence.candidateVersionId, candidateId);
          assert.ok(operation.intents.every(row => operation.responses.some(response => response.requestId === row.requestId
            && response.providerAcknowledged === true)));
          assert.equal(activeVerifiers.size, 0, 'all three exact-owned verifier workers are removed');
          assert.ok(journalHttp.requests.some(row => row.method === 'PATCH'), 'real journal updates use parent CAS');
        }
        if (scenario === 'backend-only') {
          assert.equal(uploadedLedger.sourceCommit, sourceCommit);
          assert.equal(uploadedLedger.parentVersionId, clientState.parentId);
          assert.equal(uploadedLedger.assets.find(row => row.path === '/index.html').sha256, hash(Buffer.from('old')),
            'the actual frontend entry bytes are identical to the active predecessor');
          assert.ok(uploadedLedger.assets.some(row => row.path === priorReleaseProofPath));
          assert.ok(uploadedLedger.assets.some(row => row.path === releaseProofPath));
          assert.deepEqual(uploadedReleaseProof, releaseProofBytes);
          assert.ok(calls.filter(call => call.url.startsWith('https://ops-ui-verify-') && call.url.endsWith(priorReleaseProofPath)).length >= 6,
            'the previous source proof is retained and byte-verified with every candidate capture');
          assert.ok(calls.filter(call => call.url.startsWith('https://ops-ui-verify-') && call.url.endsWith(releaseProofPath)).length >= 4,
            'HEAD and GET bytes are verified at zero-percent and active stages');
        }
      }
      if (['success', 'subsequent-release', 'backend-only', 'activation-drift'].includes(scenario)) {
        assert.ok(privateResponses.length > 0);
        assert.ok(privateResponses.some(row => row.path.endsWith('/assets-upload-session') && row.rawResponseBytes > 0));
        assert.equal(JSON.stringify([...intents, ...publicReceipts]).includes('synthetic.uploadsession.jwt'), false);
        assert.equal(JSON.stringify([...intents, ...publicReceipts]).includes(env.CLOUDFLARE_API_TOKEN), false);
        assert.ok(calls.some(call => call.url.includes('assets-upload-session') && call.headers.Authorization === `Bearer ${env.CLOUDFLARE_API_TOKEN}`));
        assert.ok(calls.some(call => call.method === 'POST' && call.url.endsWith('/assets-upload-session')));
        assert.ok(calls.some(call => call.method === 'POST' && call.url.endsWith('/deployments')));
        assert.ok(calls.some(call => call.method === 'PUT' && call.url.includes('/ops-ui-verify-')));
        assert.ok(calls.some(call => call.url.startsWith('https://ops-ui-verify-')));
      }
    } finally { fs.rmSync(eventPathDir, { recursive: true, force: true }); }
  } finally { fixture.restore(); }
});

test('frontend migration refusal and later ledger drift stop before provider construction', async () => {
  const savedAssetsSha256 = PROFILE.workers.operations.assetsSHA256;
  PROFILE.workers.operations.assetsSHA256 = 'f'.repeat(64); // explicit legacy-v3 lane for this historical classifier test
  const env = { CLOUDFLARE_ACCOUNT_ID: NATIVE_STAFF_PRODUCTION_TARGET.accountId, CLOUDFLARE_API_TOKEN: 'c'.repeat(32),
    GITHUB_TOKEN: 'g'.repeat(32), GITHUB_RUN_ID: '789', GITHUB_RUN_ATTEMPT: '1' };
  let providers = 0, journals = 0;
  const make = migrationReader => createProductionAutoReleaseAdapter({ workerName: 'ledgetop-clients', sourceCommit, env,
    triggerRun: { sourceCommit, runId, runAttempt: attempt }, migrationReader,
    providerFactory: () => { providers++; throw Error('provider must not be created'); },
    journalFactory: () => { journals++; throw Error('journal must not be created'); },
    ciFactory: () => ({ verify: async () => ({ sourceCommit, passed: true, runId, runAttempt: attempt }) }) }).adapter;
  try {
    await assert.rejects(make(async () => { throw Error('ledger missing'); }).ciGate(), /ledger missing/);
    await assert.rejects(make(async () => ({ ...migrationFixture(), sourceCommit: 'b'.repeat(40) })).ciGate());
    let checks = 0;
    const drift = make(async () => { const result = migrationFixture(); if (++checks > 1) result.databases[1].ledgerNamesSha256 = '5'.repeat(64); return result; });
    await drift.ciGate();
    await assert.rejects(drift.ciGate(), /runtime_migration_readiness_drift/);
    assert.equal(providers, 0); assert.equal(journals, 0);
  } finally { PROFILE.workers.operations.assetsSHA256 = savedAssetsSha256; }
});

test('pinned recipient validates while independent release and artifact policy gates still stop before requests', async () => {
  const recipient = loadPinnedProductionAutoRecipient();
  assert.equal(recipient.keyIdSha256, 'a7249feb83c26c1a00c800384b8fc036f421a34dc29e68226a14c40ee71327fa');
  const publicKey = createPublicKey(recipient.publicKeyPem);
  assert.equal(publicKey.asymmetricKeyDetails.modulusLength, 3072);
  assert.equal(createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex'), recipient.keyIdSha256);
  let requests = 0;
  const fetchImpl = async () => { requests++; throw Error('must not fetch'); };
  await assert.rejects(runProductionAutoRelease({ env: {}, fetchImpl }), /production_auto_release_disabled/);
  await assert.rejects(completeProductionAutoArtifact({ env: { PRODUCTION_AUTO_RELEASE_ENABLED: 'true', GITHUB_TOKEN: 'private-github-token' }, fetchImpl }),
    error => error.message === 'artifact_completion_disabled' && !error.message.includes('private-github-token'));
  assert.equal(requests, 0);
});

test('both release byte-verification passes run with the qualified bounded concurrency of 3', async () => {
  const { PRODUCTION_AUTO_ASSET_VERIFICATION_CONCURRENCY } = await import('./production-auto-runtime.mjs');
  assert.equal(PRODUCTION_AUTO_ASSET_VERIFICATION_CONCURRENCY, 3);
  const source = fs.readFileSync(new URL('./production-auto-runtime.mjs', import.meta.url), 'utf8');
  const calls = source.split('executeAssetVerification({').slice(1).map(rest => rest.slice(0, 200));
  assert.equal(calls.length, 2, 'the prior-asset and candidate-asset passes');
  for (const call of calls) assert.match(call, /concurrency: PRODUCTION_AUTO_ASSET_VERIFICATION_CONCURRENCY,/u);
});
