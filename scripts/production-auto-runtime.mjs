/** Concrete runtime adapters for the retained-asset coordinator.
 * Nothing in this module is enabled by default. The GitHub entry point checks
 * the reviewed response recipient before looking at provider credentials. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isGitHubHeaderCredential } from './production-auto-token.mjs';
import { canonical, capture, deploymentSourceCommit, PROFILE, CANONICAL_INSTALLED_PROFILE_V4_SHA256,
  CANONICAL_INSTALLED_PROFILE_V5_SHA256, ORDINARY_FRONTEND_CANONICAL_V5_PREFLIGHT_MODE, readCanonicalInstalledProfileV5,
  ORDINARY_FRONTEND_CANONICAL_V4_PREFLIGHT_MODE, resourcesShape, scriptRuntimeShape, validateBuildEnvironment, validateInstallation, varsOf, buildModulePath,
  isHeldOpsSyncInactiveLatest, HELD_OPS_SYNC_INACTIVE_LATEST } from './production-deploy.mjs';
import { ProductionMainCI, isExactMainCiWorkflowPath } from './production-auto-ci.mjs';
import { ProductionCloudflareProvider, newTemporaryVerifierName, readCandidateVersionWithVisibilityRetry,
  projectAcknowledgedProductionAutoUploadTagSettings } from './production-auto-provider.mjs';
import { verifyProductionAutoSourceMap } from './production-auto-source-map.mjs';
import { addSourceReleaseProofAsset, collectFrontendAssets, ledgerBytes, validateAssetLedger } from './production-auto-assets.mjs';
import { ASSET_VERIFICATION_LIMITS, createAssetVerificationNonce, executeAssetVerification } from './production-auto-verify.mjs';
import { NATIVE_STAFF_PRODUCTION_TARGET } from './native-staff-cutover-readiness.mjs';
import { readProductionAutoStaffPreservation } from './production-auto-staff-preservation-reader.mjs';
import { loadPinnedProductionAutoPost0226PreservationPolicy,
  validateProductionAutoPost0226PreservationObservation,
  validateRepeatedProductionAutoPost0226PreservationReceipts,
  assertProductionAutoPost0226PreservationReceiptFresh } from './production-auto-post0226-policy.mjs';
import { validateProductionMigrationAdmission } from './production-auto-migration-readiness.mjs';
import { loadPinnedAppendOnlyMigrationProfile,
  readProductionMigrationReadiness as readProductionMigrationDiagnostics } from './production-auto-migration-classification.mjs';
import { createInstalledSchemaPreservationSession, isProductionInstalledSchemaPreservationAdmission } from './production-auto-migration-profile/installed-schema-preservation-v1/installed-schema-preservation.mjs';
import { createInstalledSchemaPreservationV2Session, isProductionInstalledSchemaPreservationV2Admission }
  from './production-auto-migration-profile/installed-schema-preservation-v2/installed-schema-preservation-v2.mjs';
import { ProductionAutoJournal, loadPinnedProductionAutoRecipient, readVerifiedProductionAutoPredecessor,
  readDeferredProductionAutoPredecessor, projectVerifiedProductionAutoPredecessorTagSettings } from './production-auto-journal.mjs';
import { readOwnedUploadTagBaseline, projectOwnedUploadTagSettings } from './production-auto-upload-tag.mjs';
import { verifyOwnedInactiveLiveState, ownedInactiveV5BaselineAllowed } from './production-auto-owned-inactive-v5.mjs';
import { parseProductionAutoPredecessorHandoff, validateLiveProductionAutoPredecessor,
  validateProductionAutoPredecessorProof, validateDeferredProductionAutoPredecessor } from './production-auto-predecessor.mjs';
import { coordinateProductionAutoRelease } from './production-auto-coordinate.mjs';
import { guardReadonlyDiagnosticRuntime } from './production-auto-readonly-guard.mjs';
import { isProviderUtcTimestamp } from './production-auto-time.mjs';
import { assetBootstrapVerificationEntries, completeAssetInventoryBootstrap, prepareAssetInventoryBootstrap,
  readPinnedAssetInventoryBootstrap } from './production-auto-asset-bootstrap.mjs';
import { createProductionAutoCloudflarePacer, PRODUCTION_AUTO_CF_FIXED_REQUEST_HEADROOM, PRODUCTION_AUTO_CF_FINALIZATION_HEADROOM_MS,
  PRODUCTION_AUTO_CF_REQUESTS_PER_ASSET_BUCKET } from './production-auto-cloudflare-pacer.mjs';
import { assertProductionAutoGitHubQuota } from './production-auto-github-quota.mjs';
import { readOwnedInactiveSelector, createOwnedInactiveCaptureWitness, ownedInactiveLatestForCapture,
  finalizeOwnedInactiveAdmission, ownedInactiveCoordinatorStateAllowed,
  verifyOwnedInactivePendingCapture } from './production-auto-owned-inactive-admission.mjs';
import { formatProductionAutoReleaseHold, markProductionAutoStartupFailure, trackProductionAutoStartupStage,
  trackProductionAutoStartupStageAsync } from './production-auto-startup-diagnostics.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INTENT_FENCE_MAX_AGE_MS = 30_000;
// Bounded parallel byte verification (#808, qualified at 3 in the retained executor): keeps a pass over the
// 384 MiB verifier bound well inside the 300 s window (serial measured ~1.15 MB/s on the 2026-11-13 Ops pass).
export const PRODUCTION_AUTO_ASSET_VERIFICATION_CONCURRENCY = 3;
const POST0226_RECEIPT_MAX_AGE_MS = 60_000;
const SHA = /^[a-f0-9]{64}$/u, UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const WORKERS = Object.freeze({ operations: { name: 'ledgetop-ops', origin: 'https://ops.ledgetop.app' },
  client: { name: 'ledgetop-clients', origin: 'https://portal.ledgetop.app' } });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const need = (ok, code) => { if (!ok) throw Error(code); };
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}
/** The installed profile every automatic lane releases against: canonical installed profile v5. The release
 * entry points pass it explicitly; the tracked v4 PROFILE stays accepted only for the unchanged v4 and legacy
 * paths (and their tests). */
export const AUTO_PROFILE = deepFreeze(readCanonicalInstalledProfileV5());
export async function readProductionAutoSchemaAdmission({ session, previous, previousOptions, options,
  forceFresh = false, check }) {
  if (!forceFresh && previous && canonical(options) === canonical(previousOptions) && check(previous)) return previous;
  const observed = await session.observe(options);
  need(typeof check === 'function' && check(observed), 'runtime_schema_preservation_admission_refused');
  return observed;
}
export function validateDeploymentTransitionIntent({ intent, candidateVersionId, parentVersionId,
  baselineVersionId, coordinatorFence, candidateReadbackVerified }) {
  need(intent && ['stage-zero-percent','activate-candidate'].includes(intent.phase)
    && candidateReadbackVerified === true && UUID.test(candidateVersionId ?? '')
    && UUID.test(parentVersionId ?? '') && parentVersionId === baselineVersionId
    && intent.candidateVersionId === candidateVersionId && intent.parentVersionId === parentVersionId
    && coordinatorFence?.candidateVersionId === candidateVersionId
    && coordinatorFence?.parentVersionId === parentVersionId,
  'runtime_deployment_intent_invalid');
  const expectedCount = intent.phase === 'stage-zero-percent' ? 2 : 1, rows = intent.versions;
  need(Array.isArray(rows) && rows.length === expectedCount
    && rows.every(row => UUID.test(row.version_id) && Number.isInteger(row.percentage) && row.percentage >= 0 && row.percentage <= 100)
    && new Set(rows.map(row => row.version_id)).size === rows.length, 'runtime_deployment_intent_invalid');
  if (intent.phase === 'stage-zero-percent') {
    need(rows.some(row => row.version_id === parentVersionId && row.percentage === 100)
      && rows.some(row => row.version_id === candidateVersionId && row.percentage === 0), 'runtime_deployment_intent_invalid');
    return { activeVersionId: parentVersionId, latestVersionId: candidateVersionId,
      versions: rows.map(row => ({ versionId: row.version_id, percentage: row.percentage })) };
  }
  need(rows[0].version_id === candidateVersionId && rows[0].percentage === 100, 'runtime_deployment_intent_invalid');
  return { activeVersionId: candidateVersionId, latestVersionId: candidateVersionId,
    versions: rows.map(row => ({ versionId: row.version_id, percentage: row.percentage })) };
}
export function readProductionAutoTriggerRun(env = process.env) {
  trackProductionAutoStartupStage('trigger_env', () => need(env.GITHUB_EVENT_NAME === 'workflow_run'
    && typeof env.GITHUB_EVENT_PATH === 'string' && path.isAbsolute(env.GITHUB_EVENT_PATH), 'runtime_trigger_event_missing'));
  let stage = 'trigger_file';
  let checks = null;
  let fd;
  try {
    const st = fs.lstatSync(env.GITHUB_EVENT_PATH); need(st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && st.size > 0 && st.size <= 64 * 1024);
    fd = fs.openSync(env.GITHUB_EVENT_PATH, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const opened = fs.fstatSync(fd); need(opened.isFile() && opened.nlink === 1 && opened.ino === st.ino && opened.dev === st.dev && opened.size === st.size);
    const bytes = fs.readFileSync(fd); need(bytes.length === st.size && bytes.length <= 64 * 1024);
    stage = 'trigger_json';
    const event = JSON.parse(bytes.toString('utf8')), run = event?.workflow_run;
    stage = 'trigger_shape';
    checks = {
      name: run?.name === 'CI', path: isExactMainCiWorkflowPath(run?.path), event: run?.event === 'push',
      status: run?.status === 'completed', conclusion: run?.conclusion === 'success', branch: run?.head_branch === 'main',
      repo: run?.repository?.full_name === 'ledgetoptechnologies/LedgeTop-Ops',
      headRepo: run?.head_repository?.full_name === 'ledgetoptechnologies/LedgeTop-Ops',
      id: Number.isSafeInteger(run?.id) && run.id > 0,
      attempt: Number.isSafeInteger(run?.run_attempt) && run.run_attempt > 0,
      sha: /^[a-f0-9]{40}$/u.test(run?.head_sha ?? ''),
    };
    need(checks.name && checks.path && checks.event && checks.status && checks.conclusion && checks.branch
      && checks.repo && checks.headRepo && checks.id && checks.attempt && checks.sha, 'runtime_trigger_run_refused');
    return Object.freeze({ sourceCommit: run.head_sha, runId: run.id, runAttempt: run.run_attempt });
  } catch {
    const error = Error('runtime_trigger_event_invalid');
    markProductionAutoStartupFailure(error, stage, checks);
    throw error;
  }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
const activeVersion = state => {
  const rows = state?.deployment?.versions;
  need(Array.isArray(rows) && rows.length >= 1 && rows.length <= 2, 'runtime_deployment_shape_refused');
  const active = rows.filter(row => row?.percentage === 100);
  need(active.length === 1 && UUID.test(active[0].version_id), 'runtime_active_version_refused');
  return active[0].version_id;
};
function stableSettings(settings) {
  const copy = structuredClone(settings); copy.annotations ??= {};
  delete copy.annotations['workers/message']; delete copy.annotations['workers/triggered_by'];
  return copy;
}
function controlsProjection(snapshot, selectedApp) {
  return Object.fromEntries(Object.entries(snapshot).map(([app, state]) => [app, {
    settings: stableSettings(state.settings), schedules: state.schedules,
    resources: resourcesShape(state.version.resources), vars: varsOf(state),
    assetsConfig: app === 'ops-sync' ? null : state.modern.assets?.config,
    ...(app === selectedApp ? {} : { versionId: state.version.id, latestVersionId: state.latest,
      deploymentId: state.deployment.id, deploymentVersions: state.deployment.versions }),
  }]));
}
export function productionAutoControlsSHA256(snapshot, selectedApp) {
  return hash(Buffer.from(canonical(controlsProjection(snapshot, selectedApp))));
}
export function productionAutoInstalledPreflight(profile, app) {
  const digest = hash(Buffer.from(canonical(profile)));
  return digest === CANONICAL_INSTALLED_PROFILE_V4_SHA256
    ? { ordinaryFrontendPreflightMode: ORDINARY_FRONTEND_CANONICAL_V4_PREFLIGHT_MODE, ordinaryFrontendApp: app }
    : digest === CANONICAL_INSTALLED_PROFILE_V5_SHA256
      ? { ordinaryFrontendPreflightMode: ORDINARY_FRONTEND_CANONICAL_V5_PREFLIGHT_MODE, ordinaryFrontendApp: app } : {};
}
export function isProductionAutoCanonicalV4Profile(profile) {
  return hash(Buffer.from(canonical(profile))) === CANONICAL_INSTALLED_PROFILE_V4_SHA256;
}
/** True only for the exact AUTO_PROFILE object, whose digest is canonical v5. */
export function isProductionAutoProfile(profile) {
  return profile === AUTO_PROFILE && hash(Buffer.from(canonical(profile))) === CANONICAL_INSTALLED_PROFILE_V5_SHA256;
}
/** v5 Ops and Client lanes keep the strict all-Workers latest check (no selectedApp). The only addition is the
 * one pinned held Sync state: when, and only when, the captured Sync state equals those pins exactly, its held
 * latest id becomes an explicit Sync allowLatest. v4 and legacy lanes get nothing. */
export function productionAutoHeldSyncAllowance(laneProfile, snapshot, pins = HELD_OPS_SYNC_INACTIVE_LATEST) {
  return isProductionAutoProfile(laneProfile) && isHeldOpsSyncInactiveLatest('ops-sync', snapshot?.['ops-sync'], pins)
    ? { 'ops-sync': pins.latestVersionId } : {};
}
function validatedCapture(snapshot, workerName, baselineAssetsConfig, baselineAssets, candidateVersionId, expectedDeploymentVersions,
  ownedInactiveWitness = null, ownedInactiveIdentity = null, laneProfile = PROFILE, ownedInactiveV5Latest = null) {
  const app = workerName === 'ledgetop-ops' ? 'operations' : 'client';
  const profile = structuredClone(laneProfile);
  const preservationPreflight = productionAutoInstalledPreflight(laneProfile, app);
  const exactCanonicalV4 = Object.keys(preservationPreflight).length > 0; // v4 or v5 (canonical installed profile)
  // The normal profile pins the currently served asset association. Candidate
  // upload intentionally replaces that association; the fixed asset config,
  // every other protected control, and actual served bytes remain pinned.
  const allowLatest = { ...productionAutoHeldSyncAllowance(laneProfile, snapshot), ...(candidateVersionId ? { [app]: candidateVersionId }
    : ownedInactiveWitness ? { [app]: ownedInactiveLatestForCapture(ownedInactiveWitness, ownedInactiveIdentity) }
      : ownedInactiveV5Latest ? { [app]: ownedInactiveV5Latest } : {}) };
  if (baselineAssetsConfig === undefined) validateInstallation(snapshot, { profile, allowLatest, ...preservationPreflight,
    expectedDeploymentVersions: expectedDeploymentVersions ? { [app]: expectedDeploymentVersions } : {} });
  else {
    const candidateAssetsSHA256 = hash(Buffer.from(canonical(snapshot[app].modern.assets ?? null)));
    if (!exactCanonicalV4) profile.workers[app].assetsSHA256 = candidateAssetsSHA256;
    validateInstallation(snapshot, { profile, allowLatest, ...preservationPreflight,
      ...(exactCanonicalV4 ? { assetAssociationOverrides: { [app]: { baselineAssets } } } : {}),
      expectedDeploymentVersions: expectedDeploymentVersions ? { [app]: expectedDeploymentVersions } : {} });
    need(canonical(snapshot[app].modern.assets?.config) === canonical(baselineAssetsConfig), 'runtime_asset_config_drift');
  }
  return snapshot;
}
function git(args, cwd = ROOT) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, shell: false, timeout: 10_000, maxBuffer: 1024 * 1024 });
  need(!result.error && result.status === 0, 'runtime_git_source_refused'); return result.stdout.trim();
}
export function runBuild(app) {
  validateBuildEnvironment();
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build', '--prefix', `apps/${app}`], {
    cwd: ROOT, env: productionAutoBuildEnvironment(process.env), encoding: 'utf8', windowsHide: true, shell: false, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024,
  });
  need(!result.error && result.status === 0, 'runtime_build_failed');
}
export function productionAutoBuildEnvironment(source = process.env) {
  const result = { ...source };
  for (const key of ['GITHUB_TOKEN','CLOUDFLARE_API_TOKEN','CLOUDFLARE_ACCOUNT_ID','NATIVE_STAFF_CUTOVER_REVIEW_JSON',
    'GITHUB_OUTPUT','GITHUB_EVENT_PATH','ACTIONS_RUNTIME_TOKEN','ACTIONS_ID_TOKEN_REQUEST_TOKEN','ACTIONS_ID_TOKEN_REQUEST_URL']) delete result[key];
  return result;
}
export function productionAutoBuildProfileSHA256() { return hash(fs.readFileSync(path.join(ROOT, 'scripts/production-deploy-profile.json'))); }
function ensureAssetsIgnore(directory) {
  const file = path.join(directory, '.assetsignore'), expected = 'wrangler.json\n.dev.vars\n';
  try { need(fs.readFileSync(file, 'utf8').replaceAll('\r\n', '\n') === expected, 'runtime_assets_ignore_drift'); }
  catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    fs.writeFileSync(file, expected, { flag: 'wx', mode: 0o600 });
  }
}
function assetVerifierEntries(ledger) {
  return ledger.assets.map(row => ({ path: row.path, size: row.size, sha256: row.sha256, contentType: row.mime }));
}
export function parseProductionAutoLedger(snapshot, app, workerName, accountId) {
  const state = snapshot?.[app];
  const activeId = activeVersion(state);
  need(activeId === state.version?.id && state.modern?.id === activeId, 'runtime_active_ledger_version_mismatch');
  const module = state.modern.modules?.find(row => row.name === '__ops_release_ledger.json');
  need(module && typeof module.content_base64 === 'string' && module.content_base64.length <= 12 * 1024 * 1024, 'runtime_active_ledger_missing');
  const bytes = Buffer.from(module.content_base64, 'base64'); need(bytes.length <= 8 * 1024 * 1024 && bytes.toString('base64') === module.content_base64);
  let ledger; try { ledger = JSON.parse(bytes.toString('utf8')); } catch { need(false, 'runtime_active_ledger_invalid'); }
  need(Buffer.from(ledgerBytes(ledger)).equals(bytes), 'runtime_active_ledger_noncanonical');
  return validateAssetLedger(ledger, { workerName, accountId });
}

export function createProductionAutoReleaseAdapter({ workerName, sourceCommit, env = process.env, triggerRun = readProductionAutoTriggerRun(env), fetchImpl = fetch,
  profile = PROFILE, providerFactory = options => new ProductionCloudflareProvider(options), ciFactory = options => new ProductionMainCI(options),
  journalFactory = options => new ProductionAutoJournal(options), recipientLoader = loadPinnedProductionAutoRecipient,
  preservationReader = readProductionAutoStaffPreservation, sourceReader = deploymentSourceCommit, buildRunner = runBuild,
  buildArtifactsReader, migrationReader = readProductionMigrationDiagnostics,
  schemaPreservationSessionFactory,
  schemaPreservationAdmissionCheck,
  assetBootstrapReader = readPinnedAssetInventoryBootstrap, predecessorReader = readVerifiedProductionAutoPredecessor,
  deferredPredecessorReader = readDeferredProductionAutoPredecessor,
  cloudflarePacerFactory = fetchImpl === globalThis.fetch ? createProductionAutoCloudflarePacer : null, readonlyRefusals = null } = {}) {
  need(Object.values(WORKERS).some(row => row.name === workerName) && /^[a-f0-9]{40}$/u.test(sourceCommit ?? '')
    && typeof fetchImpl === 'function' && (profile === PROFILE || isProductionAutoProfile(profile)), 'runtime_target_or_profile_refused');
  const app = workerName === 'ledgetop-ops' ? 'operations' : 'client', target = WORKERS[app];
  const accountId = NATIVE_STAFF_PRODUCTION_TARGET.accountId;
  const ownedInactiveEnabled = readOwnedInactiveSelector(env, workerName, { diagnostic: readonlyRefusals !== null });
  const ownedInactiveIdentity = ownedInactiveEnabled ? Object.freeze({ accountId, workerName, sourceCommit,
    ciRunId: triggerRun.runId, ciRunAttempt: triggerRun.runAttempt,
    workflowRunId: Number(env.GITHUB_RUN_ID), workflowRunAttempt: Number(env.GITHUB_RUN_ATTEMPT) }) : null;
  let ownedInactiveWitness = null, ownedInactiveAdmission = null, ownedCustodyJournal = null;
  // v5: journal-derived custody of this Worker's own inactive latest version from a held run (see
  // production-auto-owned-inactive-v5.mjs), and the live-state allowance proven at the baseline capture.
  let ownedInactiveV5Custody = null, ownedInactiveV5Allowance = null, ownedInactiveV5Checked = false;
  const cloudflarePacer = cloudflarePacerFactory
    ? cloudflarePacerFactory({ fetchImpl, accountId, ...(readonlyRefusals ? { readonlyRefusals } : {}) }) : null;
  // A read-only diagnostic adapter exists only with the native paced transport composed with the canonical guard;
  // every request below goes through apiFetch (GitHub via githubFetch, Cloudflare and D1 via the pacer).
  need(readonlyRefusals === null || (Array.isArray(readonlyRefusals) && fetchImpl === globalThis.fetch
    && cloudflarePacer?.readonly === true), 'runtime_diagnostic_transport_refused');
  const apiFetch = cloudflarePacer?.fetchImpl ?? fetchImpl;
  const credentialsValid = env.CLOUDFLARE_ACCOUNT_ID === accountId && /^[A-Za-z0-9_-]{20,1024}$/u.test(env.CLOUDFLARE_API_TOKEN ?? '')
    && isGitHubHeaderCredential(env.GITHUB_TOKEN)
    && /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ID ?? '') && /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ATTEMPT ?? '');
  if (!credentialsValid) {
    const checks = {
      accountIdMatches: env.CLOUDFLARE_ACCOUNT_ID === accountId,
      cloudflareTokenShape: /^[A-Za-z0-9_-]{20,1024}$/u.test(env.CLOUDFLARE_API_TOKEN ?? ''),
      githubTokenShape: isGitHubHeaderCredential(env.GITHUB_TOKEN),
      workflowRunId: /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ID ?? ''),
      workflowAttempt: /^[1-9][0-9]*$/u.test(env.GITHUB_RUN_ATTEMPT ?? ''),
    };
    const error = Error('runtime_credentials_or_run_identity_missing');
    markProductionAutoStartupFailure(error, 'adapter', checks);
    throw error;
  }
  // Count this process's authenticated core requests so each live rate-limit
  // observation reserves only the still-future calls in the derived plan.
  const githubCoreCalls = { count: 0 };
  const githubFetch = async (input, init) => {
    let url;
    try { url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url); } catch {}
    if (url?.origin === 'https://api.github.com' && url.pathname !== '/rate_limit') githubCoreCalls.count++;
    return apiFetch(input, init);
  };
  const assertGitHubQuota = bucketCount => assertProductionAutoGitHubQuota({ workerName,
    bucketCount: Number.isSafeInteger(bucketCount) ? bucketCount : 0, callsMade: githubCoreCalls.count,
    ...(ownedInactiveEnabled || ownedInactiveV5Custody ? { ownedInactiveSupersession: true } : {}),
    token: env.GITHUB_TOKEN, fetchImpl: apiFetch });
  const mainCI = ciFactory({ token: env.GITHUB_TOKEN, fetchImpl: githubFetch });
  need(triggerRun.sourceCommit === sourceCommit, 'runtime_trigger_source_mismatch');
  const predecessorHandoff = workerName === 'ledgetop-ops'
    ? parseProductionAutoPredecessorHandoff(env, { workerName, sourceCommit, triggerRun }) : null;
  need(typeof predecessorReader === 'function' && typeof deferredPredecessorReader === 'function', 'runtime_predecessor_reader_invalid');
  const token = env.CLOUDFLARE_API_TOKEN;
  const post0226Policy = workerName === 'ledgetop-ops' ? loadPinnedProductionAutoPost0226PreservationPolicy() : null;
  const preservationReceipts = [];
  let migrationPins, schemaPreservationSession, latestSchemaAdmission, latestSchemaAdmissionOptions;
  const usesV4SchemaPreservation = isProductionAutoCanonicalV4Profile(profile);
  const usesV5SchemaPreservation = isProductionAutoProfile(profile);
  const schemaSessionFactory = schemaPreservationSessionFactory
    ?? (usesV5SchemaPreservation ? createInstalledSchemaPreservationV2Session : createInstalledSchemaPreservationSession);
  const schemaAdmissionCheck = schemaPreservationAdmissionCheck
    ?? (usesV5SchemaPreservation ? isProductionInstalledSchemaPreservationV2Admission : isProductionInstalledSchemaPreservationAdmission);
  // Owned-inactive supersession is v4-era (OWNED_INACTIVE_CLIENT_POLICY pins a v4 Client state). Under the v5
  // AUTO_PROFILE it is refused here: PRODUCTION_AUTO_OWNED_INACTIVE_SUPERSESSION_ENABLED must stay false.
  need(!ownedInactiveEnabled || usesV4SchemaPreservation, 'runtime_owned_inactive_profile_refused');
  const currentLatestAllowance = () => candidateVersionId ? { [app]: candidateVersionId }
    : ownedInactiveWitness ? { [app]: ownedInactiveLatestForCapture(ownedInactiveWitness, ownedInactiveIdentity) }
      : ownedInactiveV5Custody ? { [app]: ownedInactiveV5Custody.candidateVersionId } : {};
  const checkMigrations = async ({ forceFresh = false } = {}) => {
    if (usesV4SchemaPreservation || usesV5SchemaPreservation) {
      if (!schemaPreservationSession) schemaPreservationSession = await schemaSessionFactory({
        sourceCommit, ...(usesV5SchemaPreservation ? { canonicalV5Profile: profile } : { canonicalV4Profile: profile }),
        selectedApp: app, token,
        allowAssetAssociationRotation: app === 'operations' || app === 'client', allowUnselectedRecapture: false, fetchImpl: apiFetch,
        ...(ownedInactiveWitness || ownedInactiveV5Custody ? { baselineAllowLatest: currentLatestAllowance() } : {}),
        // A held run's own verified zero-percent stage is the starting deployment: capture it with its exact weights.
        ...(ownedInactiveV5Custody?.stagedDeploymentId && verifiedDeploymentVersions
          ? { baselineExpectedDeploymentVersions: { [app]: verifiedDeploymentVersions } } : {}),
      });
      const expectedWeights = pendingTransition ? (pendingTransition.versions.length === 2 ? pendingTransition.versions : null)
        : verifiedDeploymentVersions;
      const admissionOptions = {
        allowLatest: currentLatestAllowance(),
        expectedDeploymentVersions: expectedWeights ? { [app]: expectedWeights } : {},
      };
      latestSchemaAdmission = await readProductionAutoSchemaAdmission({ session: schemaPreservationSession,
        previous: latestSchemaAdmission, previousOptions: latestSchemaAdmissionOptions, options: admissionOptions,
        forceFresh, check: schemaAdmissionCheck });
      latestSchemaAdmissionOptions = admissionOptions;
      return latestSchemaAdmission;
    }
    const observed = validateProductionMigrationAdmission(await migrationReader({ sourceCommit, root: ROOT, env, token, fetchImpl: apiFetch,
      appendOnlyProfile: loadPinnedAppendOnlyMigrationProfile() }), { sourceCommit });
    const { observedAt: _observedAt, ...pins } = observed;
    need(migrationPins === undefined || canonical(pins) === canonical(migrationPins), 'runtime_migration_readiness_drift');
    migrationPins = pins;
    return observed;
  };
  let provider, journal, build, baselineCapture, expectedCapture, previousLedger, assetBootstrap, candidateVersionId, verifiedCI;
  let acknowledgedCandidateUpload = null;
  let durableRuntime = null, candidateReadbackVerified = false;
  let predecessorOwnState, predecessorProof, deferredPredecessor;
  let pendingCoordinatorFence = null, pendingTransition = null, verifiedDeploymentVersions = null;
  let preflightLease = null, dispatchLease = null, verifiedCIStartedMono = null;
  let postBuildStaffRefreshUsed = false;
  let quotaBucketCount;
  const ownedVerifierSourceHashes = new Map();
  const leaseFresh = lease => lease && Number.isFinite(lease.startedMono)
    && performance.now() >= lease.startedMono && performance.now() - lease.startedMono <= INTENT_FENCE_MAX_AGE_MS;
  const makePreflightLease = (observed, startedMono) => {
    need(verifiedCI?.passed === true && verifiedCI.sourceCommit === sourceCommit
      && verifiedCI.runId === triggerRun.runId && verifiedCI.runAttempt === triggerRun.runAttempt
      && Number.isFinite(verifiedCIStartedMono) && performance.now() - verifiedCIStartedMono <= INTENT_FENCE_MAX_AGE_MS,
    'runtime_intent_preflight_ci_stale');
    preflightLease = { sourceCommit, mainCommit: sourceCommit, runId: verifiedCI.runId, runAttempt: verifiedCI.runAttempt,
      observed, startedMono: Math.min(startedMono, verifiedCIStartedMono), coordinatorIntent: null };
    return preflightLease;
  };
  const currentCapture = async () => {
    const expectedWeights = pendingTransition ? (pendingTransition.versions.length === 2 ? pendingTransition.versions : null)
      : verifiedDeploymentVersions;
    const expectedDeploymentVersions = expectedWeights ? { [app]: expectedWeights } : {};
    const raw = await capture(provider, { selectedApp: app, expectedDeploymentVersions, allowUnselectedRecapture: false });
    const checked = validatedCapture(raw, workerName, baselineCapture?.[app]?.modern.assets?.config,
      baselineCapture?.[app]?.modern.assets,
      candidateVersionId, expectedWeights, ownedInactiveWitness, ownedInactiveIdentity, profile,
      ownedInactiveV5Custody?.candidateVersionId ?? null);
    if (ownedInactiveWitness && !candidateVersionId)
      verifyOwnedInactivePendingCapture(ownedInactiveAdmission ?? ownedInactiveWitness, ownedInactiveIdentity,
        checked, productionAutoControlsSHA256(checked, app));
    const activeVersionId = activeVersion(checked[app]);
    const latestVersionId = checked[app].latest;
    const deployment = checked[app].deployment;
    need(UUID.test(deployment.id ?? '') && isProviderUtcTimestamp(deployment.created_on),
    'runtime_deployment_timestamp_missing');
    const comparison = candidateVersionId ? { ...checked, [app]: { ...checked[app],
      settings: projectAcknowledgedProductionAutoUploadTagSettings(acknowledgedCandidateUpload, checked[app], { workerName, sourceCommit }) } } : checked;
    return { raw: checked, value: { activeVersionId, latestVersionId, controlsSHA256: productionAutoControlsSHA256(comparison, app),
      deploymentId: deployment.id, deployedAt: deployment.created_on,
      versions: deployment.versions.map(row => ({ versionId: row.version_id, percentage: row.percentage })) } };
  };
  const assertSchemaPreservationFresh = () => {
    if (usesV4SchemaPreservation || usesV5SchemaPreservation) need(schemaAdmissionCheck(latestSchemaAdmission),
      'runtime_schema_preservation_admission_stale');
  };
  const beforeDispatch = async info => {
    const permit = cloudflarePacer ? await cloudflarePacer.reserve({
      path: `/client/v4/accounts/${accountId}${info?.path ?? ''}`, method: info?.method ?? 'POST', signal: info?.signal }) : undefined;
    try {
      await assertGitHubQuota(Number.isSafeInteger(quotaBucketCount) ? quotaBucketCount : 0);
      // This late GET consumes the original lease age; never refresh its clock.
      if (ownedInactiveAdmission) await journal.assertOwnedInactiveHead();
      need(dispatchLease && !dispatchLease.consumed && info && info.requestId === dispatchLease.requestId
        && (info.workerName === workerName || (info.workerName === undefined
          && info.phase === 'temporary-verifier-enable' && ownedVerifierSourceHashes.has(info.name)))
        && info.phase === dispatchLease.phase && info.path === dispatchLease.path
        && canonical(info.hashes ?? []) === canonical(dispatchLease.hashes)
        && (info.method === undefined ? dispatchLease.method === 'POST' : info.method === dispatchLease.method)
        && leaseFresh(dispatchLease), 'runtime_mutation_dispatch_lease_invalid');
      if (post0226Policy) {
        assertProductionAutoPost0226PreservationReceiptFresh(post0226Policy,
          preservationReceipts.at(-1), { sourceCommit });
      }
      assertSchemaPreservationFresh();
      need(sourceReader(ROOT, env) === sourceCommit && verifiedCI?.sourceCommit === sourceCommit
        && verifiedCI.runId === dispatchLease.runId && verifiedCI.runAttempt === dispatchLease.runAttempt
        && verifiedCI.passed === true, 'runtime_mutation_dispatch_source_stale');
      dispatchLease.consumed = true;
      dispatchLease = null;
      return permit;
    } catch (error) {
      if (permit) cloudflarePacer.cancel(permit);
      throw error;
    }
  };
  const verifyPredecessor = async snapshot => {
    if (!predecessorHandoff) return;
    if (predecessorHandoff.deferred) {
      // Client deferred to this lane's own held candidate: this job must hold that same custody (read before any
      // capture), and Client must still be exactly as the deferral saw it. Its own v5 checks then prove the rest.
      need(ownedInactiveV5Custody, 'runtime_predecessor_proof_invalid');
      deferredPredecessor ??= await deferredPredecessorReader({ token: env.GITHUB_TOKEN, sourceCommit,
        releaseId: predecessorHandoff.releaseId, ciRunId: predecessorHandoff.ciRunId, ciRunAttempt: predecessorHandoff.ciRunAttempt,
        workflowRunId: predecessorHandoff.workflowRunId, workflowRunAttempt: predecessorHandoff.workflowRunAttempt, fetchImpl: githubFetch });
      validateDeferredProductionAutoPredecessor({ record: deferredPredecessor, expected: predecessorHandoff,
        custody: ownedInactiveV5Custody, snapshot });
      return;
    }
    predecessorProof ??= validateProductionAutoPredecessorProof(await predecessorReader({ token: env.GITHUB_TOKEN,
      ...predecessorHandoff, fetchImpl: githubFetch }), predecessorHandoff);
    const proof = predecessorProof;
    need(proof.runtime.profileSha256 === productionAutoBuildProfileSHA256(), 'runtime_predecessor_profile_drift');
    const ledger = parseProductionAutoLedger(snapshot, app === 'operations' ? 'client' : 'operations',
      predecessorHandoff.workerName, accountId);
    need(ledger.sourceCommit === sourceCommit && proof.finalReceipt.parentVersionId === ledger.parentVersionId
      && proof.finalReceipt.ledgerSHA256 === hash(Buffer.from(ledgerBytes(ledger))),
      'runtime_predecessor_ledger_drift');
    if (predecessorOwnState === undefined) predecessorOwnState = structuredClone(snapshot[app]);
    // This release may advance its own version. Keep that state pinned to the
    // pre-mutation capture while hashing the predecessor's cross-worker controls.
    const predecessorApp = app === 'operations' ? 'client' : 'operations';
    const controlsSnapshot = { ...snapshot, [app]: predecessorOwnState,
      [predecessorApp]: { ...snapshot[predecessorApp],
        settings: projectVerifiedProductionAutoPredecessorTagSettings({ proof, snapshot, app: predecessorApp }) } };
    validateLiveProductionAutoPredecessor({ proof, snapshot, app: app === 'operations' ? 'client' : 'operations',
      controlsSHA256: productionAutoControlsSHA256(controlsSnapshot, app === 'operations' ? 'client' : 'operations'),
      expectedControlsSHA256: proof.startedReceipt.controlsSHA256 });
  };
  // stepPrefix names the fixed diagnostic sub-steps a failure is marked with: 'old_assets' (final old-asset fence)
  // or 'mutation_fence' (the post-intent revalidation before a dispatch).
  const assertFence = async ({ forceFreshSchema = false, stepPrefix = null } = {}) => {
    const step = (name, action) => stepPrefix ? trackProductionAutoStartupStageAsync(`${stepPrefix}_${name}`, action) : action();
    await step('schema', () => checkMigrations({ forceFresh: forceFreshSchema }));
    const fenceStartedMono = performance.now();
    verifiedCIStartedMono = performance.now();
    verifiedCI = await step('ci', () => mainCI.verify(sourceCommit));
    need(sourceReader(ROOT, env) === sourceCommit && verifiedCI.passed === true,
      'runtime_source_or_main_drift');
    need(verifiedCI.runId === triggerRun.runId && verifiedCI.runAttempt === triggerRun.runAttempt, 'runtime_trigger_ci_run_superseded');
    const captureStartedMono = performance.now();
    const observed = await step('capture', () => currentCapture());
    await step('predecessor', () => verifyPredecessor(observed.raw));
    if (expectedCapture) need(JSON.stringify(observed.value) === JSON.stringify(expectedCapture), 'runtime_capture_fence_drift');
    makePreflightLease(observed, Math.min(fenceStartedMono, captureStartedMono));
    return observed;
  };
  const createJournalBeforeOldAssetRead = async baseline => {
    await checkMigrations();
    need(!journal, 'runtime_preparation_journal_already_claimed');
    need(build, 'runtime_preparation_build_missing');
    need(previousLedger, 'runtime_preparation_ledger_missing');
    need(durableRuntime === null, 'runtime_preparation_already_started');
    need(baseline?.activeVersionId, 'runtime_preparation_parent_missing');
    if (post0226Policy) {
      const prior = preservationReceipts.at(-1), timestamp = Date.parse(prior?.observedAt), now = Date.now();
      need(Number.isFinite(timestamp) && timestamp <= now, 'runtime_post0226_preparation_receipt_invalid');
      if (now - timestamp > POST0226_RECEIPT_MAX_AGE_MS) {
        need(!postBuildStaffRefreshUsed, 'runtime_post0226_preparation_refresh_reused');
        postBuildStaffRefreshUsed = true;
        const observation = await preservationReader({ sourceCommit, env, token, fetchImpl: apiFetch });
        const refreshed = validateProductionAutoPost0226PreservationObservation(post0226Policy, observation, { sourceCommit });
        preservationReceipts.push(refreshed);
        if (preservationReceipts.length > 1) validateRepeatedProductionAutoPost0226PreservationReceipts(post0226Policy,
          preservationReceipts, { sourceCommit });
      }
      assertProductionAutoPost0226PreservationReceiptFresh(post0226Policy,
        preservationReceipts.at(-1), { sourceCommit });
    }
    // Reading old bytes uses a short lived verifier Worker (create, enable,
    // delete). Claim the release before its first write. The exact candidate
    // ledger is not knowable until those bytes have been checked, so bind that
    // one digest exactly once when the coordinator records `prepared`.
    durableRuntime = { profileSha256: productionAutoBuildProfileSHA256(), moduleSha256: build.moduleSHA256, ledgerSha256: null };
    const releaseId = hash(`${workerName}\n${sourceCommit}`);
    const root = path.join(ROOT, '.backups', 'production-auto-release', workerName, sourceCommit);
    need(verifiedCI && verifiedCI.sourceCommit === sourceCommit && Number.isSafeInteger(verifiedCI.runId)
      && Number.isSafeInteger(verifiedCI.runAttempt), 'runtime_verified_ci_identity_missing');
    if (ownedInactiveAdmission) {
      need(ownedCustodyJournal, 'runtime_owned_inactive_journal_missing');
      journal = ownedCustodyJournal;
      journal.prepareOwnedInactiveRuntime({ runtime: durableRuntime, admission: ownedInactiveAdmission });
      ensureProvider(); provider.bindOwnedInactiveAdmission(ownedInactiveAdmission, ownedInactiveIdentity);
    } else journal = journalFactory({ token: env.GITHUB_TOKEN, workerName, sourceCommit, ciRunId: verifiedCI.runId,
      ciRunAttempt: verifiedCI.runAttempt, workflowRunId: Number(env.GITHUB_RUN_ID), workflowRunAttempt: Number(env.GITHUB_RUN_ATTEMPT),
      runtime: durableRuntime, recipient: recipientLoader(),
      responseDirectory: root, fetchImpl: githubFetch });
    await journal.receipt({ schemaVersion: 1, sourceCommit, workerName, status: 'started', phase: 'prepare',
      parentVersionId: baseline.activeVersionId, controlsSHA256: expectedCapture.controlsSHA256, writesAttempted: false,
      ownedUploadTagBaseline: readOwnedUploadTagBaseline(baselineCapture[app]) });
    return releaseId;
  };
  const persistIntent = async intent => {
    need(journal && durableRuntime && intent && (intent.sourceCommit === undefined || intent.sourceCommit === sourceCommit)
      && (intent.workerName === undefined || intent.workerName === workerName),
      'runtime_mutation_fence_missing');
    // Operations on the predecessor-backed lane bind the coordinator's exact
    // current-capture/CI lease. Client and verifier mutations keep the legacy
    // final runtime fence because they do not participate in that sequence.
    if (!predecessorHandoff || intent.phase === 'temporary-verifier-enable') await assertFence();
    const sourceFence = pendingCoordinatorFence?.phase === intent.phase ? pendingCoordinatorFence : {
      sourceCommit, workerName, phase: intent.phase, hashes: [], parentVersionId: baselineCapture?.[app]?.version?.id,
      ...(candidateVersionId ? { candidateVersionId } : {}),
    };
    need(UUID.test(sourceFence.parentVersionId ?? ''), 'runtime_mutation_parent_missing');
    const lease = preflightLease;
    need(leaseFresh(lease) && lease.sourceCommit === sourceCommit && lease.mainCommit === sourceCommit
      && lease.runId === verifiedCI?.runId && lease.runAttempt === verifiedCI?.runAttempt
      && lease.runId === triggerRun.runId && lease.runAttempt === triggerRun.runAttempt
      && lease.observed && JSON.stringify(lease.observed.value) === JSON.stringify(expectedCapture),
    'runtime_mutation_preflight_lease_stale');
    if (!['temporary-verifier-create','temporary-verifier-enable'].includes(intent.phase)) {
      if (predecessorHandoff) {
        const providerPhase = ({ 'stage-zero': 'stage-zero-percent', activate: 'activate-candidate' })[sourceFence.phase]
          ?? sourceFence.phase;
        const requestedCoordinatorIntent = { sourceCommit: sourceFence.sourceCommit, workerName: sourceFence.workerName,
          phase: providerPhase, hashes: sourceFence.hashes, parentVersionId: sourceFence.parentVersionId,
          ...(sourceFence.candidateVersionId ? { candidateVersionId: sourceFence.candidateVersionId } : {}) };
        need(lease.coordinatorIntent && canonical(lease.coordinatorIntent) === canonical(requestedCoordinatorIntent),
          'runtime_mutation_preflight_intent_mismatch');
      }
    } else if (intent.phase === 'temporary-verifier-create') {
      need(/^ops-ui-verify-[a-f0-9]{24}$/u.test(intent.name ?? '') && intent.workerName === workerName
        && intent.path === `/workers/scripts/${intent.name}` && intent.method === 'PUT' && SHA.test(intent.sourceSHA256 ?? ''),
      'runtime_temporary_verifier_create_intent_invalid');
      ownedVerifierSourceHashes.set(intent.name, intent.sourceSHA256);
    } else if (intent.phase === 'temporary-verifier-enable') {
      need(/^ops-ui-verify-[a-f0-9]{24}$/u.test(intent.name ?? '')
        && intent.path === `/workers/scripts/${intent.name}/subdomain` && intent.method === 'POST'
        && ownedVerifierSourceHashes.has(intent.name), 'runtime_temporary_verifier_enable_intent_invalid');
    }
    const providerPhase = ({ 'stage-zero': 'stage-zero-percent', activate: 'activate-candidate' })[sourceFence.phase]
      ?? sourceFence.phase;
    need(intent.phase === providerPhase && canonical(intent.hashes ?? []) === canonical(sourceFence.hashes ?? [])
      && (intent.parentVersionId === undefined || intent.parentVersionId === sourceFence.parentVersionId)
      && (intent.candidateVersionId === undefined || intent.candidateVersionId === sourceFence.candidateVersionId),
    'runtime_mutation_request_intent_mismatch');
    const fenceCapture = lease.observed;
    const fence = { sourceCommit, workerName, phase: sourceFence.phase, hashes: sourceFence.hashes,
      parentVersionId: sourceFence.parentVersionId, ...(sourceFence.candidateVersionId
        ? { candidateVersionId: sourceFence.candidateVersionId } : {}) };
    need(JSON.stringify(fenceCapture.value) === JSON.stringify(expectedCapture), 'runtime_mutation_expected_state_drift');
    await journal.recordIntent({ ...intent, sourceCommit, coordinatorFence: fence });
    if (post0226Policy) {
      // Preparation helpers precede the coordinator's ordinary staff fence.
      // Preserve the original baseline with a new read, never a new timestamp
      // on an earlier receipt. The bounded sequence includes these B+10 reads.
      const observation = await preservationReader({ sourceCommit, env, token, fetchImpl: apiFetch });
      preservationReceipts.push(validateProductionAutoPost0226PreservationObservation(post0226Policy,
        observation, { sourceCommit }));
      validateRepeatedProductionAutoPost0226PreservationReceipts(post0226Policy, preservationReceipts, { sourceCommit });
    }
    // Git CAS can outlive the pre-intent lease. Re-read the actual schema,
    // exact triggering CI run and provider capture after persistence, before
    // arming any expected transition or reserving a mutation permit. This is
    // evidence renewal, never a timestamp extension or a second write attempt.
    const freshCapture = await assertFence({ forceFreshSchema: true, stepPrefix: 'mutation_fence' });
    const freshLease = preflightLease;
    need(leaseFresh(freshLease) && freshLease.sourceCommit === lease.sourceCommit
      && freshLease.mainCommit === lease.mainCommit && freshLease.runId === lease.runId
      && freshLease.runAttempt === lease.runAttempt
      && canonical(freshCapture.value) === canonical(fenceCapture.value),
    'runtime_mutation_preflight_lease_stale');
    dispatchLease = { requestId: intent.requestId, method: intent.method ?? 'POST', path: intent.path, phase: intent.phase,
      hashes: intent.hashes ?? [], workerName: intent.workerName ?? workerName, sourceCommit,
      runId: freshLease.runId, runAttempt: freshLease.runAttempt, startedMono: freshLease.startedMono, consumed: false };
    preflightLease = null; pendingCoordinatorFence = null;
    // Arm a narrowly-derived expected deployment transition only after the
    // mutation intent is durable, but before the provider dispatches its POST.
    // Arming earlier would make the pre-dispatch fence expect a write that has
    // not happened yet; arming later would leave the readback uncorrelated.
    if (intent.phase === 'stage-zero-percent' || intent.phase === 'activate-candidate')
      pendingTransition = validateDeploymentTransitionIntent({ intent, candidateVersionId,
        parentVersionId: baselineCapture?.[app]?.version?.id, baselineVersionId: baselineCapture?.[app]?.version?.id,
        coordinatorFence: fence, candidateReadbackVerified });
  };
  const ensureProvider = () => {
    if (provider) return;
    provider = providerFactory({ accountId, token, fetchImpl: apiFetch, allowUnselectedRecapture: false,
      recordIntent: persistIntent,
      recordCleanupIntent: async value => {
        need(journal && durableRuntime && value && Object.keys(value).sort().join(',')
          === 'automaticRetry,method,name,path,phase,requestId,sourceSHA256,workerName'
          && UUID.test(value.requestId ?? '') && value.method === 'DELETE'
          && value.phase === 'temporary-verifier-delete' && value.workerName === workerName
          && /^ops-ui-verify-[a-f0-9]{24}$/u.test(value.name ?? '')
          && value.path === `/workers/scripts/${value.name}` && value.automaticRetry === false
          && SHA.test(value.sourceSHA256 ?? '') && ownedVerifierSourceHashes.get(value.name) === value.sourceSHA256,
        'runtime_temporary_verifier_cleanup_intent_invalid');
        await journal.recordIntent({ ...value, sourceCommit });
        if (ownedInactiveAdmission) await journal.assertOwnedInactiveHead();
        if (cloudflarePacer) return cloudflarePacer.reserve({
          path: `/client/v4/accounts/${accountId}${value.path}`, method: value.method });
      },
      persistResponse: value => { need(journal, 'runtime_journal_not_claimed'); return journal.persistResponse(value); },
      beforeDispatch, profile });
  };
  /** v5 only, before any schema or capture read: if this Worker's newest version is not the one version deployed
   * at 100%, read the journal-derived custody of that version. Without custody the normal strict latest check
   * refuses later, unchanged. The read is GET-only (Cloudflare heads, then the journal and the held run). */
  const readOwnedInactiveV5Custody = async () => {
    ownedInactiveV5Checked = true;
    ensureProvider();
    const pre = `/workers/scripts/${workerName}`;
    const deployments = (await provider.get(`${pre}/deployments?per_page=1`))?.deployments;
    const versions = (await provider.get(`${pre}/versions?per_page=1`))?.items;
    const deployed = Array.isArray(deployments) && deployments.length >= 1 ? deployments[0]?.versions : null;
    const latest = Array.isArray(versions) && versions.length >= 1 ? versions[0]?.id : null;
    // Either the parent alone at 100% with a newer inactive latest, or a [parent 100, latest 0] stage.
    const parentOnly = Array.isArray(deployed) && deployed.length === 1 && deployed[0]?.percentage === 100
      && deployed[0].version_id !== latest;
    const stagedLatest = Array.isArray(deployed) && deployed.length === 2
      && deployed.some(row => row?.percentage === 100 && row.version_id !== latest)
      && deployed.some(row => row?.percentage === 0 && row.version_id === latest);
    if (!UUID.test(latest ?? '') || !(parentOnly || stagedLatest)) return;
    const reader = journalFactory({ token: env.GITHUB_TOKEN, workerName, sourceCommit,
      ciRunId: triggerRun.runId, ciRunAttempt: triggerRun.runAttempt,
      workflowRunId: Number(env.GITHUB_RUN_ID), workflowRunAttempt: Number(env.GITHUB_RUN_ATTEMPT),
      recipient: recipientLoader(), responseDirectory: path.join(ROOT, '.backups', 'production-auto-release', workerName, sourceCommit),
      fetchImpl: githubFetch });
    ownedInactiveV5Custody = await reader.readOwnedInactiveV5Custody({ latestVersionId: latest });
    need(stagedLatest === (ownedInactiveV5Custody.stagedDeploymentId !== null), 'owned_inactive_v5_custody_refused');
    // Until this run's own transition, every capture expects exactly that held stage's weights.
    if (stagedLatest) verifiedDeploymentVersions = [{ versionId: ownedInactiveV5Custody.parentVersionId, percentage: 100 },
      { versionId: ownedInactiveV5Custody.candidateVersionId, percentage: 0 }];
  };
  const journalFor = name => journalFactory({ token: env.GITHUB_TOKEN, workerName: name, sourceCommit,
    ciRunId: triggerRun.runId, ciRunAttempt: triggerRun.runAttempt,
    workflowRunId: Number(env.GITHUB_RUN_ID), workflowRunAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    recipient: recipientLoader(), responseDirectory: path.join(ROOT, '.backups', 'production-auto-release', name, sourceCommit),
    fetchImpl: githubFetch });
  /** Client, v5 only, read-only: when Operations serves its parent at 100% with its own held candidate at 0%
   * (docs/production-auto-held-candidate-recovery.md), prove that custody and return the exact deferral record.
   * Returns null when Operations shows no such stage, so the ordinary release runs unchanged. Any failed check throws.
   * GETs only (Cloudflare, the Ops journal, the held run, main CI). */
  const proveHeldOperationsDeferral = async () => {
    if (workerName !== 'ledgetop-clients' || !usesV5SchemaPreservation || ownedInactiveEnabled) return null;
    ensureProvider();
    const pre = '/workers/scripts/ledgetop-ops';
    const deployed = (await provider.get(`${pre}/deployments?per_page=1`))?.deployments?.[0]?.versions;
    const latest = (await provider.get(`${pre}/versions?per_page=1`))?.items?.[0]?.id;
    if (!(UUID.test(latest ?? '') && Array.isArray(deployed) && deployed.length === 2
      && deployed.some(row => row?.percentage === 100 && row.version_id !== latest)
      && deployed.some(row => row?.percentage === 0 && row.version_id === latest))) return null;
    need(sourceReader(ROOT, env) === sourceCommit, 'runtime_source_or_main_drift');
    const ci = await mainCI.verify(sourceCommit);
    need(ci?.passed === true && ci.sourceCommit === sourceCommit && ci.runId === triggerRun.runId
      && ci.runAttempt === triggerRun.runAttempt, 'runtime_trigger_ci_run_superseded');
    const custody = await journalFor('ledgetop-ops').readOwnedInactiveV5Custody({ latestVersionId: latest });
    need(custody?.workerName === 'ledgetop-ops' && custody.stagedDeploymentId !== null, 'owned_inactive_v5_custody_refused');
    const rows = [{ versionId: custody.parentVersionId, percentage: 100 }, { versionId: custody.candidateVersionId, percentage: 0 }];
    const snapshot = await capture(provider, { expectedDeploymentVersions: { operations: rows }, allowUnselectedRecapture: false });
    // The strict all-Workers check: Client and Sync exactly as for an ordinary Client release; the only addition is
    // the held Operations candidate, so a held Client or a held Sync (other than its pinned state) still refuses.
    validateInstallation(snapshot, { profile: structuredClone(profile), ...productionAutoInstalledPreflight(profile, 'client'),
      allowLatest: { ...productionAutoHeldSyncAllowance(profile, snapshot), operations: custody.candidateVersionId },
      expectedDeploymentVersions: { operations: rows } });
    const projected = { ...snapshot, operations: { ...snapshot.operations, settings: projectOwnedUploadTagSettings(snapshot.operations,
      { workerName: 'ledgetop-ops', sourceCommit: custody.oldSourceCommit, candidateVersionId: custody.candidateVersionId },
      custody.ownedUploadTagBaseline) } };
    verifyOwnedInactiveLiveState(custody, { snapshot, projectedControlsSHA256: productionAutoControlsSHA256(projected, 'operations') });
    return Object.freeze({ heldWorkerName: 'ledgetop-ops',
      heldReleaseId: custody.oldReleaseId, heldSourceCommit: custody.oldSourceCommit, heldWorkflowRunId: custody.oldWorkflowRunId,
      heldJournalHead: custody.journalHead, heldOperationSHA256: custody.operationSHA256,
      parentVersionId: custody.parentVersionId, candidateVersionId: custody.candidateVersionId,
      stagedDeploymentId: custody.stagedDeploymentId, controlsSHA256: custody.controlsSHA256,
      clientVersionId: snapshot.client.version.id, clientDeploymentId: snapshot.client.deployment.id });
  };
  /** The proof above, then its one write: the audited Client journal record. Null means release normally. */
  const deferToHeldOperations = async () => {
    const deferral = await proveHeldOperationsDeferral();
    if (!deferral) return null;
    const record = await journalFor('ledgetop-clients').recordClientDeferral({ ...deferral });
    need(record?.releaseId === hash(`${workerName}\n${sourceCommit}`), 'runtime_deferral_record_refused');
    return Object.freeze({ status: 'deferred', deferredTo: 'ledgetop-ops', releaseId: record.releaseId,
      heldReleaseId: deferral.heldReleaseId, candidateVersionId: deferral.candidateVersionId });
  };
  const adapter = {
    ...(ownedInactiveEnabled ? { ownedInactiveInitialStateAllowed: ({ ci, baseline }) =>
      ownedInactiveCoordinatorStateAllowed(ownedInactiveAdmission, { accountId, workerName, sourceCommit, ci, baseline }) }
      : usesV5SchemaPreservation ? { ownedInactiveInitialStateAllowed: ({ ci, baseline }) => ci?.passed === true
        && ci.sourceCommit === sourceCommit && ci.runId === triggerRun.runId && ci.runAttempt === triggerRun.runAttempt
        && ownedInactiveV5BaselineAllowed(ownedInactiveV5Allowance, { workerName, sourceCommit, baseline }) } : {}),
    sourceFence: async () => {
      preflightLease = null;
      if (ownedInactiveEnabled && !ownedInactiveWitness) {
        need(sourceReader(ROOT, env) === sourceCommit, 'runtime_source_or_main_drift');
        const earlyCI = await mainCI.verify(sourceCommit);
        need(earlyCI.passed === true && earlyCI.sourceCommit === sourceCommit
          && earlyCI.runId === triggerRun.runId && earlyCI.runAttempt === triggerRun.runAttempt,
        'runtime_trigger_ci_run_superseded');
        ownedCustodyJournal = journalFactory({ token: env.GITHUB_TOKEN, workerName, sourceCommit,
          ciRunId: triggerRun.runId, ciRunAttempt: triggerRun.runAttempt,
          workflowRunId: ownedInactiveIdentity.workflowRunId, workflowRunAttempt: ownedInactiveIdentity.workflowRunAttempt,
          recipient: recipientLoader(), responseDirectory: path.join(ROOT, '.backups', 'production-auto-release', workerName, sourceCommit),
          fetchImpl: githubFetch });
        const custody = await ownedCustodyJournal.readPinnedOwnedInactiveCustody();
        ownedInactiveWitness = createOwnedInactiveCaptureWitness({ custody, identity: ownedInactiveIdentity, ci: earlyCI });
      }
      if (usesV5SchemaPreservation && !ownedInactiveEnabled && !ownedInactiveV5Checked) await readOwnedInactiveV5Custody();
      await checkMigrations();
      const sourceStartedMono = performance.now();
      const source = sourceReader(ROOT, env), mainCommit = await mainCI.mainCommit();
      if (predecessorHandoff) {
        ensureProvider();
        const captureStartedMono = performance.now();
        const observed = await currentCapture(); await verifyPredecessor(observed.raw);
        preflightLease = { sourceCommit: source, mainCommit, observed,
          startedMono: Math.min(sourceStartedMono, captureStartedMono), coordinatorIntent: null };
      }
      return { sourceCommit: source, mainCommit, clean: true };
    },
    ciGate: async () => {
      const ciStartedMono = performance.now();
      await checkMigrations();
      verifiedCI = await mainCI.verify(sourceCommit);
      verifiedCIStartedMono = ciStartedMono;
      need(verifiedCI.sourceCommit === sourceCommit && verifiedCI.passed === true
        && verifiedCI.runId === triggerRun.runId && verifiedCI.runAttempt === triggerRun.runAttempt,
      'runtime_trigger_ci_run_superseded');
      if (predecessorHandoff) {
        ensureProvider();
        if (!preflightLease || preflightLease.sourceCommit !== sourceCommit || preflightLease.mainCommit !== sourceCommit
          || !preflightLease.observed || performance.now() < preflightLease.startedMono
          || performance.now() - preflightLease.startedMono > INTENT_FENCE_MAX_AGE_MS) {
          const sourceCheckedMono = performance.now();
          need(sourceReader(ROOT, env) === sourceCommit, 'runtime_source_or_main_drift');
          const captureStartedMono = performance.now();
          const observed = await currentCapture(); await verifyPredecessor(observed.raw);
          preflightLease = { sourceCommit, mainCommit: sourceCommit, observed,
            startedMono: Math.min(sourceCheckedMono, ciStartedMono, captureStartedMono), coordinatorIntent: null };
        }
        preflightLease.runId = verifiedCI.runId; preflightLease.runAttempt = verifiedCI.runAttempt;
      }
      return verifiedCI;
    },
    capture: async () => {
      ensureProvider();
      let observed;
      if (preflightLease?.observed && preflightLease.sourceCommit === sourceCommit
        && preflightLease.runId === verifiedCI?.runId && preflightLease.runAttempt === verifiedCI?.runAttempt
        && leaseFresh({ startedMono: Math.min(preflightLease.startedMono, verifiedCIStartedMono) })) {
        observed = preflightLease.observed;
      } else {
        need(sourceReader(ROOT, env) === sourceCommit && verifiedCI?.sourceCommit === sourceCommit
          && verifiedCI.passed === true, 'runtime_capture_source_ci_stale');
        const captureStartedMono = performance.now();
        observed = await currentCapture(); await verifyPredecessor(observed.raw);
        preflightLease = { sourceCommit, mainCommit: sourceCommit, observed,
          startedMono: Math.min(captureStartedMono, verifiedCIStartedMono),
          runId: verifiedCI?.runId, runAttempt: verifiedCI?.runAttempt, coordinatorIntent: null };
      }
      if (!baselineCapture) {
        if (ownedInactiveWitness) ownedInactiveAdmission = finalizeOwnedInactiveAdmission({ witness: ownedInactiveWitness,
          identity: ownedInactiveIdentity, ci: verifiedCI, snapshot: observed.raw, baseline: observed.value });
        if (ownedInactiveV5Custody) {
          const custody = ownedInactiveV5Custody;
          const projected = { ...observed.raw, [app]: { ...observed.raw[app], settings: projectOwnedUploadTagSettings(observed.raw[app],
            { workerName, sourceCommit: custody.oldSourceCommit, candidateVersionId: custody.candidateVersionId },
            custody.ownedUploadTagBaseline) } };
          ownedInactiveV5Allowance = verifyOwnedInactiveLiveState(custody, { snapshot: observed.raw,
            projectedControlsSHA256: productionAutoControlsSHA256(projected, app) });
          ensureProvider(); provider.bindOwnedInactiveV5Allowance(ownedInactiveV5Allowance);
        }
        baselineCapture = observed.raw; expectedCapture = observed.value;
      }
      else if (pendingTransition) {
        const transition = pendingTransition; pendingTransition = null;
        need(observed.value.controlsSHA256 === expectedCapture.controlsSHA256
          && observed.value.activeVersionId === transition.activeVersionId && observed.value.latestVersionId === transition.latestVersionId
          && JSON.stringify(observed.value.versions) === JSON.stringify(transition.versions), 'runtime_transition_readback_refused');
        expectedCapture = observed.value;
        verifiedDeploymentVersions = transition.versions.length === 1 ? null : transition.versions;
      } else need(JSON.stringify(observed.value) === JSON.stringify(expectedCapture), 'runtime_unexpected_capture_change');
      return observed.value;
    },
    build: async () => {
      verifiedCI = await mainCI.verify(sourceCommit);
      need(sourceReader(ROOT, env) === sourceCommit && verifiedCI.passed === true
        && verifiedCI.runId === triggerRun.runId && verifiedCI.runAttempt === triggerRun.runAttempt, 'runtime_build_source_fence_refused');
      buildRunner(app);
      let moduleBytes, sourceMapBytes, sourceMap, assets;
      if (buildArtifactsReader) {
        const artifact = buildArtifactsReader({ app, sourceCommit });
        need(artifact && Buffer.isBuffer(artifact.moduleBytes) && Buffer.isBuffer(artifact.sourceMapBytes)
          && artifact.assets && Array.isArray(artifact.assets.entries) && artifact.assets.payloads instanceof Map,
        'runtime_build_artifact_fixture_invalid');
        moduleBytes = Buffer.from(artifact.moduleBytes); sourceMapBytes = Buffer.from(artifact.sourceMapBytes);
        sourceMap = artifact.sourceMap; assets = { entries: structuredClone(artifact.assets.entries), payloads: new Map(artifact.assets.payloads) };
      } else {
        const modulePath = buildModulePath(app, ROOT); moduleBytes = fs.readFileSync(modulePath); sourceMapBytes = fs.readFileSync(`${modulePath}.map`);
        try { sourceMap = JSON.parse(sourceMapBytes.toString('utf8')); } catch { need(false, 'runtime_build_map_invalid'); }
        const assetDir = path.join(ROOT, 'apps', app, 'dist', 'client'); ensureAssetsIgnore(assetDir);
        assets = collectFrontendAssets(assetDir);
      }
      need(sourceMap?.version === 3 && Array.isArray(sourceMap.sources) && Array.isArray(sourceMap.sourcesContent)
        && sourceMap.sources.length === sourceMap.sourcesContent.length && typeof sourceMap.mappings === 'string', 'runtime_build_map_invalid');
      assets = addSourceReleaseProofAsset({ application: app, sourceCommit,
        parentVersionId: baselineCapture[app].version.id, current: assets });
      build = { sourceCommit, moduleSHA256: hash(moduleBytes), moduleBytes, sourceMapBytes, sourceMap, assets };
      return { sourceCommit, moduleSHA256: build.moduleSHA256, assets };
    },
    readLedger: async () => {
      ensureProvider();
      const snapshot = (await currentCapture()).raw;
      previousLedger = parseProductionAutoLedger(snapshot, app, workerName, accountId);
      assetBootstrap = assetBootstrapReader({ app, workerName, accountId,
        activeVersionId: activeVersion(snapshot[app]) });
      if (assetBootstrap) {
        const prepared = prepareAssetInventoryBootstrap({ bootstrap: assetBootstrap, previous: previousLedger,
          activeVersionId: activeVersion(snapshot[app]), workerName, accountId });
        const total = prepared.rows.reduce((sum, row) => sum + row.size, 0);
        need(prepared.rows.length <= ASSET_VERIFICATION_LIMITS.files
          && prepared.rows.every(row => row.size <= ASSET_VERIFICATION_LIMITS.fileBytes)
          && total <= ASSET_VERIFICATION_LIMITS.totalBytes, 'runtime_bootstrap_inventory_exceeds_verifier_bounds');
      }
      return previousLedger;
    },
    readOldAssets: async ({ ledger }) => {
      need(previousLedger && JSON.stringify(previousLedger) === JSON.stringify(ledger), 'runtime_old_ledger_changed');
      await createJournalBeforeOldAssetRead(expectedCapture);
      await assertFence();
      const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
      const verificationLedger = assetBootstrap
        ? prepareAssetInventoryBootstrap({ bootstrap: assetBootstrap, previous: ledger,
          activeVersionId: baselineCapture[app].version.id, workerName, accountId }) : null;
      const verificationEntries = verificationLedger
        ? assetBootstrapVerificationEntries(ledger, verificationLedger)
        : assetVerifierEntries(ledger);
      const result = await executeAssetVerification({ entries: verificationEntries, timeoutMs: 300_000,
        concurrency: PRODUCTION_AUTO_ASSET_VERIFICATION_CONCURRENCY,
        create: async () => {
          const proof = await provider.createVerifier({ name, workerName, origin: target.origin, entries: verificationEntries,
            nonceHash: nonce.nonceHash, versionId: baselineCapture[app].version.id });
          ownedVerifierSourceHashes.set(name, proof.sourceSHA256);
          return proof;
        },
        fetchAsset: ({ path: assetPath }, { method, signal }) => provider.fetchVerifierAsset({ name, path: assetPath, method, bearer: nonce.bearer, signal }),
        remove: () => provider.removeVerifier(name), readAbsent: () => provider.verifierAbsent(name) });
      ownedVerifierSourceHashes.delete(name);
      await trackProductionAutoStartupStageAsync('old_assets_final_fence', () => assertFence({ stepPrefix: 'old_assets' }));
      if (assetBootstrap) previousLedger = await trackProductionAutoStartupStageAsync('old_assets_complete_inventory',
        () => completeAssetInventoryBootstrap({ bootstrap: assetBootstrap,
          previous: ledger, verifiedAssets: result.assets, activeVersionId: baselineCapture[app].version.id, workerName, accountId }));
      return result.assets;
    },
    completeInventory: async ({ previous, verifiedAssets, baseline }) => {
      if (!assetBootstrap) return previous;
      return completeAssetInventoryBootstrap({ bootstrap: assetBootstrap, previous, verifiedAssets,
        activeVersionId: baseline.activeVersionId, workerName, accountId });
    },
    upload: async ({ baseline, ledger, manifest, payloads, recordIntent }) => {
      // Bucket cardinality comes only from the provider session response. Until
      // then reserve the fixed remainder; the uploader re-admits the exact B
      // before it resolves or sends any asset bytes.
      await assertGitHubQuota(0);
      ensureProvider(); const tokenResponse = await provider.uploadAssets({ workerName, manifest,
        admitAssetBuckets: async ({ bucketCount }) => {
          quotaBucketCount = bucketCount;
          await assertGitHubQuota(bucketCount);
          if (!cloudflarePacer) return;
          const projected = bucketCount * PRODUCTION_AUTO_CF_REQUESTS_PER_ASSET_BUCKET
            + PRODUCTION_AUTO_CF_FIXED_REQUEST_HEADROOM;
          cloudflarePacer.assertProjectedBudget(projected, { reservedMs: PRODUCTION_AUTO_CF_FINALIZATION_HEADROOM_MS });
        },
        resolvePayload: async providerHash => {
          const row = ledger.assets.find(entry => entry.providerHash === providerHash), bytes = row && payloads.get(row.path);
          need(row && Buffer.isBuffer(bytes) && hash(bytes) === row.sha256, 'runtime_asset_payload_missing');
          return { bytes, sha256: row.sha256, mime: row.mime };
        }, recordIntent });
      need(Number.isSafeInteger(quotaBucketCount), 'runtime_github_quota_bucket_partition_missing');
      await assertGitHubQuota(quotaBucketCount);
      // The coordinator requires one pre-write fence for the version-upload
      // transition. The provider records the request-bound journal intent
      // immediately afterward, directly before dispatching its POST.
      await recordIntent({ phase: 'worker-version-upload', hashes: [] });
      const candidate = await provider.createInactiveVersion({ workerName, state: baselineCapture[app], modules: {
        js: { bytes: build.moduleBytes, sha256: build.moduleSHA256 }, sourceMap: { bytes: build.sourceMapBytes, sha256: hash(build.sourceMapBytes) },
      }, ledger, assetCompletionToken: tokenResponse.completionToken,
      annotations: { 'workers/message': `Retained assets release ${sourceCommit.slice(0, 12)}`, 'workers/tag': `auto-${sourceCommit.slice(0, 12)}` } });
      candidateVersionId = candidate.id;
      acknowledgedCandidateUpload = candidate;
      return { candidateVersionId: candidate.id, moduleSHA256: build.moduleSHA256 };
    },
    candidateReadback: async ({ versionId, moduleSHA256, ledgerSHA256, ledger, baseline }) => {
      const before = baselineCapture;
      const candidate = await readCandidateVersionWithVisibilityRetry(provider, workerName, versionId);
        const modern = await provider.get(`/workers/workers/${workerName}/versions/${versionId}?include=modules,sourcemaps`);
        need(Array.isArray(modern.modules) && modern.modules.length === 3
          && new Set(modern.modules.map(row => row?.name)).size === 3
          && modern.modules.every(row => ['index.js', 'index.js.map', '__ops_release_ledger.json'].includes(row?.name)),
        'runtime_candidate_module_readback_refused');
      const main = modern.modules?.find(row => row.name === 'index.js');
      const ledgerModule = modern.modules?.find(row => row.name === '__ops_release_ledger.json');
      need(main && hash(Buffer.from(main.content_base64, 'base64')) === moduleSHA256 && ledgerModule
        && hash(Buffer.from(ledgerModule.content_base64, 'base64')) === ledgerSHA256
        && Buffer.from(ledgerModule.content_base64, 'base64').equals(ledgerBytes(ledger)), 'runtime_candidate_module_readback_refused');
        try { verifyProductionAutoSourceMap(modern.modules, build.sourceMap); }
        catch { need(false, 'runtime_candidate_map_readback_refused'); }
        need(candidate.resources?.script?.last_deployed_from === 'api'
          && typeof candidate.resources.script.etag === 'string' && candidate.resources.script.etag.length > 0,
        'runtime_candidate_configuration_drift');
        // Keep the full resources envelope: omit only the two fields expected
        // to change for this verified API upload, not arbitrary resource keys.
        const resourceProofs = [candidate.resources, before[app].version.resources].map(value => {
          const copy = structuredClone(value);
          delete copy.script.etag; delete copy.script.last_deployed_from;
          copy.script_runtime = scriptRuntimeShape(copy.script_runtime);
          return copy;
        });
        need(canonical(resourceProofs[0]) === canonical(resourceProofs[1])
          && canonical(modern.assets?.config) === canonical(before[app].modern.assets?.config), 'runtime_candidate_configuration_drift');
      const observed = await currentCapture();
      need(observed.value.controlsSHA256 === baseline.controlsSHA256 && observed.value.activeVersionId === baseline.activeVersionId
        && observed.value.latestVersionId === versionId, 'runtime_candidate_state_refused');
      // Candidate creation intentionally changes only the latest-version head;
      // bind the subsequent coordinator fence to this verified parent100 /
      // candidate-latest state before zero-percent staging.
      expectedCapture = observed.value;
      candidateReadbackVerified = true;
      return { verified: true, candidateVersionId: versionId, moduleSHA256, ledgerSHA256, controlsSHA256: observed.value.controlsSHA256 };
    },
    stageZero: async ({ versions, candidateVersionId, parentVersionId }) => {
      const result = await provider.stageVersion({ workerName, parentVersionId, candidateVersionId,
        message: `Retained assets release ${sourceCommit.slice(0, 12)} at 0 percent` });
      return result;
    },
    activate: async ({ candidateVersionId }) => {
      return provider.activateCandidate({ workerName, parentVersionId: baselineCapture[app].version.id, candidateVersionId,
        message: `Retained assets release ${sourceCommit.slice(0, 12)} active` });
    },
    readDeployment: async () => {
      const observed = await trackProductionAutoStartupStageAsync('deployment_capture', () => currentCapture());
      if (pendingTransition) {
        const transition = pendingTransition; pendingTransition = null;
        need(observed.value.controlsSHA256 === expectedCapture.controlsSHA256
          && observed.value.activeVersionId === transition.activeVersionId && observed.value.latestVersionId === transition.latestVersionId
          && JSON.stringify(observed.value.versions) === JSON.stringify(transition.versions), 'runtime_deployment_readback_refused');
        expectedCapture = observed.value;
        verifiedDeploymentVersions = transition.versions.length === 1 ? null : transition.versions;
      } else need(expectedCapture && JSON.stringify(observed.value) === JSON.stringify(expectedCapture), 'runtime_deployment_unexpected_drift');
      return observed.value;
    },
    verifyAssets: async ({ versionId, ledger, ledgerSHA256, stage, routingDeploymentId }) => {
      need(previousLedger && ledger && SHA.test(ledgerSHA256) && ['zero-percent','active'].includes(stage)
        && expectedCapture?.deploymentId === routingDeploymentId && expectedCapture.latestVersionId === versionId,
      'runtime_asset_proof_phase_refused');
      const previous = new Map(previousLedger.assets.map(row => [row.path, row.sha256]));
      const distinct = ledger.assets.some(row => previous.get(row.path) !== row.sha256);
      need(distinct, 'runtime_candidate_asset_route_not_distinguishable');
      const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName(), entries = assetVerifierEntries(ledger);
      const before = await assertFence();
      const result = await executeAssetVerification({ entries, timeoutMs: 300_000, concurrency: PRODUCTION_AUTO_ASSET_VERIFICATION_CONCURRENCY,
        create: async () => {
          const proof = await provider.createVerifier({ name, workerName, origin: target.origin, entries, nonceHash: nonce.nonceHash, versionId });
          ownedVerifierSourceHashes.set(name, proof.sourceSHA256);
          return proof;
        },
        fetchAsset: ({ path: assetPath }, { method, signal }) => provider.fetchVerifierAsset({ name, path: assetPath, method, bearer: nonce.bearer, signal }),
        remove: () => provider.removeVerifier(name), readAbsent: () => provider.verifierAbsent(name) });
      ownedVerifierSourceHashes.delete(name);
      const after = await assertFence();
      need(JSON.stringify(before.value) === JSON.stringify(after.value) && result.assets.size === ledger.assets.length,
        'runtime_asset_proof_capture_drift');
      for (const row of ledger.assets) { const bytes = result.assets.get(row.path); need(bytes && bytes.length === row.size && hash(bytes) === row.sha256, 'runtime_asset_byte_proof_refused'); }
      return { verified: true, versionRoutingVerified: true, routingDeploymentId, versionId, ledgerSHA256,
        files: ledger.assets.length, bytes: ledger.assets.reduce((sum, row) => sum + row.size, 0) };
    },
    recordIntent: async value => {
      const lease = preflightLease;
      need(leaseFresh(lease) && lease.sourceCommit === sourceCommit && lease.mainCommit === sourceCommit
        && lease.runId === verifiedCI?.runId && lease.runAttempt === verifiedCI?.runAttempt
        && lease.observed && expectedCapture && JSON.stringify(lease.observed.value) === JSON.stringify(expectedCapture),
      'runtime_coordinator_fence_refused');
      pendingCoordinatorFence = structuredClone(value);
      lease.coordinatorIntent = { sourceCommit: value.sourceCommit, workerName: value.workerName,
        phase: ({ 'stage-zero': 'stage-zero-percent', activate: 'activate-candidate' })[value.phase] ?? value.phase,
        hashes: [...value.hashes], parentVersionId: value.parentVersionId,
        ...(value.candidateVersionId ? { candidateVersionId: value.candidateVersionId } : {}) };
    },
    receipt: async value => {
      if (journal) {
        if (value.status === 'prepared' && durableRuntime?.ledgerSha256 === null) {
          need(SHA.test(value.ledgerSHA256 ?? ''), 'runtime_prepared_ledger_missing');
          durableRuntime = { ...durableRuntime, ledgerSha256: value.ledgerSHA256 };
        }
        return journal.receipt(value);
      }
    },
    ...(workerName === 'ledgetop-ops' ? { post0226Preservation: async ({ sourceCommit: expectedSource }) => {
      need(expectedSource === sourceCommit, 'runtime_post0226_source_mismatch');
      const observation = await preservationReader({ sourceCommit, env, token, fetchImpl: apiFetch });
      const receipt = validateProductionAutoPost0226PreservationObservation(post0226Policy, observation, { sourceCommit });
      preservationReceipts.push(receipt);
      if (preservationReceipts.length > 1) validateRepeatedProductionAutoPost0226PreservationReceipts(post0226Policy,
        preservationReceipts, { sourceCommit });
      return receipt;
    } } : {}),
  };
  return Object.freeze({ adapter, proveHeldOperationsDeferral, deferToHeldOperations, readonlyTransport: readonlyRefusals !== null && cloudflarePacer?.readonly === true,
    getJournal: () => journal, getReleaseId: () => hash(`${workerName}\n${sourceCommit}`),
    close: () => schemaPreservationSession?.close() });
}

/** The two runtime modes. 'release' is the default and the only one the CLI below ever uses. */
export const PRODUCTION_AUTO_RUNTIME_MODES = Object.freeze(['release', 'readonly_diagnostic']);
export const PRODUCTION_AUTO_DIAGNOSTIC_WORKER = 'ledgetop-clients';

function emitOwnedInactiveCompletionOutput(journal, env) {
  let proof;
  try { proof = journal?.ownedInactiveCompletionProof?.(); } catch { return; }
  if (!proof) return;
  need(Reflect.ownKeys(proof).sort().join(',') === 'admissionSHA256,expectedJournalHead'
    && /^[a-f0-9]{40}$/u.test(proof.expectedJournalHead ?? '') && SHA.test(proof.admissionSHA256 ?? ''),
  'runtime_owned_inactive_output_refused');
  if (!env.GITHUB_OUTPUT) return;
  need(path.isAbsolute(env.GITHUB_OUTPUT), 'runtime_owned_inactive_output_refused');
  const fd = fs.openSync(env.GITHUB_OUTPUT, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd); need(stat.isFile() && stat.nlink === 1, 'runtime_owned_inactive_output_refused');
    fs.writeFileSync(fd, `owned_inactive_supersession=true\nowned_inactive_journal_head=${proof.expectedJournalHead}\nowned_inactive_admission_sha256=${proof.admissionSHA256}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/** The Client job's deferral handoff: the workflow's next job reads these two outputs only. */
function emitDeferralOutput(deferral, env) {
  need(deferral?.status === 'deferred' && deferral.deferredTo === 'ledgetop-ops' && SHA.test(deferral.releaseId ?? ''),
    'runtime_deferral_record_refused');
  if (!env.GITHUB_OUTPUT) return;
  need(path.isAbsolute(env.GITHUB_OUTPUT), 'runtime_deferral_record_refused');
  const fd = fs.openSync(env.GITHUB_OUTPUT, fs.constants.O_WRONLY | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = fs.fstatSync(fd); need(stat.isFile() && stat.nlink === 1, 'runtime_deferral_record_refused');
    fs.writeFileSync(fd, `deferred_to=${deferral.deferredTo}\ndeferred_release_id=${deferral.releaseId}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

/**
 * mode 'release': gated by PRODUCTION_AUTO_RELEASE_ENABLED === 'true', exactly as before; a diagnostic sink is refused.
 * mode 'readonly_diagnostic': its own gate (PRODUCTION_AUTO_DIAGNOSTIC_ENABLED === 'true' AND the global release
 * exactly OFF, PRODUCTION_AUTO_RELEASE_ENABLED === 'false'; Client lane only). It never reads or substitutes the
 * release gate. Every other fence (trigger, source, clean checkout, CI, coordinator) is the same code. The runtime
 * itself wraps the network transport before any adapter factory sees it and wraps the adapter the factory returns,
 * with the read-only guard (production-auto-readonly-guard.mjs), so no caller can run this mode without them.
 * In this mode the caller may not inject a transport, adapter factory, recipient, trigger or source reader: only the
 * built-in defaults run (authentic workflow_run file, real git source fence). `diagnostic` is a data-only sink
 * ({ counts, refused }) the guard records into.
 */
export async function runProductionAutoRelease({ mode = 'release', diagnostic = null, workerName = process.env.PRODUCTION_AUTO_WORKER, env = process.env,
  fetchImpl = fetch, recipientLoader = loadPinnedProductionAutoRecipient, triggerReader = readProductionAutoTriggerRun,
  sourceReader = deploymentSourceCommit, runtimeFactory = createProductionAutoReleaseAdapter } = {}) {
  // The reviewed source pin supplies encryption only. Independent policy,
  // identity, CI, migration, authority, and profile checks still gate release.
  // Any non-release mode is fully gated, including the injection refusal, before ANY caller-supplied callback
  // (recipient loader, readers, factory, transport) is invoked. Release mode keeps its original order.
  const readonly = mode !== 'release';
  if (readonly) trackProductionAutoStartupStage('gate', () => {
    need(mode === 'readonly_diagnostic' && isDiagnosticSink(diagnostic), 'runtime_mode_refused');
    need(env.PRODUCTION_AUTO_DIAGNOSTIC_ENABLED === 'true' && env.PRODUCTION_AUTO_RELEASE_ENABLED === 'false'
      && workerName === PRODUCTION_AUTO_DIAGNOSTIC_WORKER, 'production_auto_diagnostic_refused');
    need(fetchImpl === globalThis.fetch && runtimeFactory === createProductionAutoReleaseAdapter && recipientLoader === loadPinnedProductionAutoRecipient
      && triggerReader === readProductionAutoTriggerRun && sourceReader === deploymentSourceCommit, 'runtime_diagnostic_injection_refused');
  });
  const recipient = trackProductionAutoStartupStage('recipient', () => recipientLoader());
  if (!readonly) trackProductionAutoStartupStage('gate', () => {
    need(diagnostic === null, 'runtime_mode_refused');
    need(env.PRODUCTION_AUTO_RELEASE_ENABLED === 'true', 'production_auto_release_disabled');
  });
  const ownedInactiveEnabled = readOwnedInactiveSelector(env, workerName, { diagnostic: readonly });
  const wiring = readonly ? guardReadonlyDiagnosticRuntime({ fetchImpl, runtimeFactory, sink: diagnostic })
    : { runtimeFactory: options => runtimeFactory({ ...options, fetchImpl }) };
  const triggerRun = trackProductionAutoStartupStage('trigger_shape', () => triggerReader(env));
  const sourceCommit = trackProductionAutoStartupStage('source', () => sourceReader(ROOT, env));
  trackProductionAutoStartupStage('source', () => need(triggerRun.sourceCommit === sourceCommit, 'runtime_trigger_source_mismatch'));
  // The reviewed production factory always releases against AUTO_PROFILE; an injected (test) factory keeps its own.
  const laneProfile = runtimeFactory === createProductionAutoReleaseAdapter ? { profile: AUTO_PROFILE } : {};
  const runtime = trackProductionAutoStartupStage('adapter', () => wiring.runtimeFactory({ workerName, sourceCommit, triggerRun, env, ...laneProfile, recipientLoader: () => recipient }));
  const adapter = runtime.adapter;
  return trackProductionAutoStartupStageAsync('coordination', async () => {
    try {
      const deferral = readonly ? null : await runtime.deferToHeldOperations?.();
      if (deferral) { emitDeferralOutput(deferral, env); return deferral; }
      return await coordinateProductionAutoRelease({ accountId: NATIVE_STAFF_PRODUCTION_TARGET.accountId,
        workerName, sourceCommit, adapter });
    } finally {
      try { if (ownedInactiveEnabled && !readonly) emitOwnedInactiveCompletionOutput(runtime.getJournal?.(), env); }
      finally { runtime.close?.(); }
    }
  });
}
function isDiagnosticSink(sink) {
  const counts = sink?.counts;
  return Boolean(sink && typeof sink === 'object' && Array.isArray(sink.refused) && counts && typeof counts === 'object'
    && counts.blocked && typeof counts.blocked === 'object' && Number.isSafeInteger(counts.receiptsSkipped)
    && Array.isArray(counts.entered) && Array.isArray(counts.completed));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const result = await runProductionAutoRelease(); console.log(JSON.stringify({ status: 'verified', ...result })); }
  catch (error) {
    console.error(formatProductionAutoReleaseHold(error));
    process.exitCode = 1;
  }
}
