import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseProductionAutoPredecessorHandoff, validateProductionAutoPredecessorProof,
  validateDeferredProductionAutoPredecessor } from './production-auto-predecessor.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const sourceCommit = 'a'.repeat(40);
const triggerRun = { sourceCommit, runId: 101, runAttempt: 2 };
const env = { PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'success', PRODUCTION_AUTO_PREDECESSOR_SOURCE_SHA: sourceCommit,
  PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: hash(`ledgetop-clients\n${sourceCommit}`), GITHUB_RUN_ID: '789', GITHUB_RUN_ATTEMPT: '1' };

test('Ops predecessor handoff requires exact successful source and safe workflow identities', () => {
  const expected = parseProductionAutoPredecessorHandoff(env, { workerName: 'ledgetop-ops', sourceCommit, triggerRun });
  assert.deepEqual(expected, { workerName: 'ledgetop-clients', releaseKind: 'retained-assets', sourceCommit,
    releaseId: env.PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID, ciRunId: 101, ciRunAttempt: 2, workflowRunId: 789, workflowRunAttempt: 1 });
  for (const mutate of [
    value => { value.PRODUCTION_AUTO_PREDECESSOR_COMPLETION = 'failure'; },
    value => { value.PRODUCTION_AUTO_PREDECESSOR_SOURCE_SHA = 'b'.repeat(40); },
    value => { value.PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID = 'f'.repeat(64); },
    value => { delete value.PRODUCTION_AUTO_PREDECESSOR_COMPLETION; },
    value => { value.GITHUB_RUN_ID = '9007199254740992'; },
    value => { value.GITHUB_RUN_ATTEMPT = '1e0'; },
    value => { value.PRODUCTION_AUTO_PREDECESSOR_EXTRA = 'unexpected'; },
  ]) {
    const invalid = structuredClone(env); mutate(invalid);
    assert.throws(() => parseProductionAutoPredecessorHandoff(invalid, { workerName: 'ledgetop-ops', sourceCommit, triggerRun }));
  }
  assert.throws(() => parseProductionAutoPredecessorHandoff(env, { workerName: 'ledgetop-ops-sync',
    sourceCommit, triggerRun: { ...triggerRun, sourceCommit: 'b'.repeat(40) } }));
});

test('Sync predecessor proof rechecks journal, artifact and CI binding fields after the read', () => {
  const expected = parseProductionAutoPredecessorHandoff({ ...env,
    PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: hash(`ledgetop-ops\n${sourceCommit}`) },
  { workerName: 'ledgetop-ops-sync', sourceCommit, triggerRun });
  const proof = { workerName: 'ledgetop-ops', releaseKind: 'retained-assets', sourceCommit,
    releaseId: expected.releaseId, ci: { runId: 101, runAttempt: 2 }, workflow: { runId: 789, runAttempt: 1 },
    runtime: { profileSha256: '1'.repeat(64), moduleSha256: '2'.repeat(64), ledgerSha256: '3'.repeat(64) },
    artifact: { artifactId: 12, digestSha256: '4'.repeat(64), name: `production-auto-${expected.releaseId}`,
      runId: 789, runAttempt: 1, uploadStepConclusion: 'success', releaseStepConclusion: 'success' },
    startedReceipt: { status: 'started', phase: 'prepare', writesAttempted: false,
      parentVersionId: '33333333-3333-4333-8333-333333333333', controlsSHA256: '5'.repeat(64) },
    finalReceipt: { status: 'verified', verifiedActive: true,
      moduleSHA256: '2'.repeat(64), ledgerSHA256: '3'.repeat(64),
      minimumRetentionHours: 48, automaticPruning: false, allHistoricalAssetsCarried: true,
      parentVersionId: '33333333-3333-4333-8333-333333333333',
      candidateVersionId: '11111111-1111-4111-8111-111111111111', deploymentId: '22222222-2222-4222-8222-222222222222' } };
  assert.equal(validateProductionAutoPredecessorProof(proof, expected), proof);
  // A predecessor that pruned retired assets reports it honestly and is still a valid proof.
  const pruned = structuredClone(proof); Object.assign(pruned.finalReceipt, { allHistoricalAssetsCarried: false, prunedAssets: 3 });
  assert.equal(validateProductionAutoPredecessorProof(pruned, expected), pruned);
  for (const mutate of [
    value => { value.artifact = null; },
    value => { value.ci.runAttempt += 1; },
    value => { value.artifact.digestSha256 = 'not-a-digest'; },
    value => { value.finalReceipt.ledgerSHA256 = '6'.repeat(64); },
    value => { value.finalReceipt.candidateVersionId = 'not-a-version'; },
    // Pruning must be reported consistently: not carried needs a positive count, carried needs none.
    value => { value.finalReceipt.allHistoricalAssetsCarried = false; },
    value => { value.finalReceipt.prunedAssets = 3; },
    value => { value.finalReceipt.allHistoricalAssetsCarried = 'false'; value.finalReceipt.prunedAssets = 3; },
  ]) {
    const invalid = structuredClone(proof); mutate(invalid);
    assert.throws(() => validateProductionAutoPredecessorProof(invalid, expected));
  }
});

test('a Client deferral stands in only for Operations, and only for the exact custody and Client state it recorded', () => {
  const deferredEnv = { ...env, PRODUCTION_AUTO_PREDECESSOR_COMPLETION: 'client-deferred' };
  const expected = parseProductionAutoPredecessorHandoff(deferredEnv, { workerName: 'ledgetop-ops', sourceCommit, triggerRun });
  assert.equal(expected.deferred, true);
  // Sync never accepts a deferral, and a deferral still names this source's Client release id.
  assert.throws(() => parseProductionAutoPredecessorHandoff({ ...deferredEnv,
    PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: hash(`ledgetop-ops\n${sourceCommit}`) }, { workerName: 'ledgetop-ops-sync', sourceCommit, triggerRun }));
  assert.throws(() => parseProductionAutoPredecessorHandoff({ ...deferredEnv, PRODUCTION_AUTO_PREDECESSOR_RELEASE_ID: 'f'.repeat(64) },
    { workerName: 'ledgetop-ops', sourceCommit, triggerRun }));
  const OLD = 'e'.repeat(40), PARENT = '11111111-1111-4111-8111-111111111111', CANDIDATE = '22222222-2222-4222-8222-222222222222';
  const STAGE = '44444444-4444-4444-8444-444444444444', CLIENT = '55555555-5555-4555-8555-555555555555';
  const CLIENT_DEPLOYMENT = '66666666-6666-4666-8666-666666666666';
  const custody = { workerName: 'ledgetop-ops', newSourceCommit: sourceCommit, oldReleaseId: hash(`ledgetop-ops\n${OLD}`),
    oldSourceCommit: OLD, oldWorkflowRunId: 77, journalHead: 'f'.repeat(40), operationSHA256: '6'.repeat(64),
    parentVersionId: PARENT, candidateVersionId: CANDIDATE, stagedDeploymentId: STAGE, controlsSHA256: '5'.repeat(64) };
  const record = () => ({ releaseId: expected.releaseId, sourceCommit, ci: { runId: 101, runAttempt: 2 }, workflow: { runId: 789, runAttempt: 1 },
    deferral: { heldWorkerName: 'ledgetop-ops', heldReleaseId: custody.oldReleaseId, heldSourceCommit: OLD, heldWorkflowRunId: 77,
      heldJournalHead: custody.journalHead, heldOperationSHA256: custody.operationSHA256, parentVersionId: PARENT,
      candidateVersionId: CANDIDATE, stagedDeploymentId: STAGE, controlsSHA256: custody.controlsSHA256,
      clientVersionId: CLIENT, clientDeploymentId: CLIENT_DEPLOYMENT } });
  const snapshot = () => ({ client: { version: { id: CLIENT }, modern: { id: CLIENT }, latest: CLIENT,
    deployment: { id: CLIENT_DEPLOYMENT, versions: [{ version_id: CLIENT, percentage: 100 }] } } });
  const check = (changes = {}) => validateDeferredProductionAutoPredecessor({ record: record(), expected, custody: { ...custody },
    snapshot: snapshot(), ...changes });
  assert.equal(check(), true);
  const proof = { message: 'runtime_predecessor_proof_invalid' }, drift = { message: 'runtime_predecessor_live_state_drift' };
  for (const key of Object.keys(record().deferral).filter(key => !key.startsWith('client') && key !== 'heldWorkerName')) {
    const changed = record(); changed.deferral[key] = typeof changed.deferral[key] === 'number' ? 78 : `${changed.deferral[key]}0`;
    assert.throws(() => check({ record: changed }), proof, key);
  }
  for (const [why, changes] of Object.entries({
    'an ordinary handoff': { expected: { ...expected, deferred: undefined } },
    'another workflow attempt': { record: { ...record(), workflow: { runId: 789, runAttempt: 2 } } },
    'another CI run': { record: { ...record(), ci: { runId: 102, runAttempt: 2 } } },
    'no custody of its own': { custody: null },
    'a parent-only custody': { custody: { ...custody, stagedDeploymentId: null } },
    'a custody for another source': { custody: { ...custody, newSourceCommit: 'b'.repeat(40) } },
    'a Client custody': { custody: { ...custody, workerName: 'ledgetop-clients' } },
  })) assert.throws(() => check(changes), proof, why);
  for (const [why, mutate] of Object.entries({
    'Client released since': s => { s.client.version.id = s.client.modern.id = s.client.latest = PARENT;
      s.client.deployment.versions[0].version_id = PARENT; },
    'Client uploaded since': s => { s.client.latest = PARENT; },
    'Client redeployed': s => { s.client.deployment.id = STAGE; },
    'Client split': s => { s.client.deployment.versions = [{ version_id: CLIENT, percentage: 90 }, { version_id: PARENT, percentage: 10 }]; },
  })) { const changed = snapshot(); mutate(changed); assert.throws(() => check({ snapshot: changed }), drift, why); }
});
