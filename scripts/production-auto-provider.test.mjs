import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProductionCloudflareProvider, newTemporaryVerifierName, readCandidateVersionWithVisibilityRetry,
  samePinnedRootAssetConfig, projectAcknowledgedProductionAutoUploadTagSettings } from "./production-auto-provider.mjs";
import { expectedOwnedUploadAnnotations } from './production-auto-upload-tag.mjs';
import { createAssetVerificationNonce } from "./production-auto-verify.mjs";
import { PROFILE } from "./production-deploy.mjs";

test('fixed automatic provider capture cannot re-enable unselected recaptures', async () => {
  const provider = new ProductionCloudflareProvider({ accountId: 'a'.repeat(32), token: 'x'.repeat(32),
    allowUnselectedRecapture: false, recordIntent: async () => {}, persistResponse: async () => {},
    fetchImpl: async () => { throw Error('no transport expected'); } });
  let heads = 0;
  provider.get = async suffix => {
    const id = '11111111-1111-4111-8111-111111111111';
    if (suffix.includes('/deployments?')) return { deployments: [{ id: ++heads === 2
      ? '22222222-2222-4222-8222-222222222222' : id, versions: [{ version_id: id, percentage: 100 }] }] };
    if (suffix.endsWith('/versions?per_page=1')) return { items: [{ id }] };
    return { id };
  };
  await assert.rejects(provider.capture({ selectedApp: 'client', allowUnselectedRecapture: true }), /changed during metadata capture/u);
  assert.equal(heads, 2);
});
import { assertProductionAutoPost0226PreservationReceiptFresh,
  loadPinnedProductionAutoPost0226PreservationPolicy,
  validateProductionAutoPost0226PreservationObservation } from "./production-auto-post0226-policy.mjs";
import { POST0226_STAFF_PRESERVATION_CONTRACT } from "./ordinary-frontend-authority-post0226.mjs";
import { ledgerBytes } from "./production-auto-assets.mjs";
import { verifyProductionAutoSourceMap, PRODUCTION_AUTO_SOURCE_MAP_MAX_BYTES } from './production-auto-source-map.mjs';

const accountId = "a".repeat(32), token = "synthetic-private-token-at-least20";
const parent = "00000000-0000-4000-8000-000000000001", candidate = "00000000-0000-4000-8000-000000000002";
const hash = value => createHash("sha256").update(value).digest("hex");
const ok = result => Response.json({ success: true, errors: [], result });
const assets = { base_path: "/", run_worker_first: ["/api/*"], not_found_handling: "single-page-application" };
const runtime = { compatibility_date: "2026-07-22", compatibility_flags: ["nodejs_compat"], usage_model: "standard", assets: { synthetic: true } };
const { base_path, ...uploadAssetsConfig } = assets;
const profile = { workers: { operations: { name: "ledgetop-ops", runtime, metadata: { usage_model: "standard", assets: { config: uploadAssetsConfig }, exports: { Existing: { type: "worker" } } } } } };
const preservationPolicy = loadPinnedProductionAutoPost0226PreservationPolicy();
const sourceCommit = "b".repeat(40);
test('candidate map proof accepts provider serialization and approved path normalization, not byte equality', () => {
  const original = { version: 3, sources: ['src/worker.ts'], sourcesContent: ['export default {};'], names: ['fetch'], mappings: 'AAAA' };
  const uploaded = Buffer.from(JSON.stringify(original));
  const returned = Buffer.from(JSON.stringify({ names: original.names, mappings: original.mappings,
    sourcesContent: original.sourcesContent, sources: ['../../src/worker.ts'], version: 3, file: 'index.js' }, null, 2));
  assert.notEqual(hash(uploaded), hash(returned), 'real provider map projection is not byte-preserving');
  assert.deepEqual(verifyProductionAutoSourceMap([{ name: 'index.js.map', content_type: 'application/source-map',
    content_base64: returned.toString('base64') }], original), { sourceMapSHA256: hash(returned) });
});
test('default frontend map proof rejects empty returned file for missing input file', () => {
  const original = { version: 3, sources: ['src/worker.ts'], sourcesContent: ['x'], names: [], mappings: '' };
  const returned = Buffer.from(JSON.stringify({ ...original, file: '' }));
  assert.throws(() => verifyProductionAutoSourceMap([{ name: 'index.js.map', content_type: 'application/source-map',
    content_base64: returned.toString('base64') }], original), /production_auto_source_map_readback_refused/);
});

test('candidate map proof accepts the provider dropping only the DevTools ignore list, with HTML-escaped JSON', () => {
  // Shape of release 43361574725: Vite emits x_google_ignoreList; the provider returns the map re-serialized
  // with <, > and & escaped and without that key. Everything else is identical.
  const original = { version: 3, file: 'index.js', sources: ['../../node_modules/lib/a.js', '../../src/worker.ts'],
    sourcesContent: ['export const a = 1 < 2 && 3 > 2;', 'export default {};'], names: ['fetch'], mappings: 'AAAA;AACA',
    x_google_ignoreList: [0] };
  const { x_google_ignoreList: _dropped, ...kept } = original;
  const escaped = JSON.stringify(kept).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll('&', '\\u0026');
  const returned = Buffer.from(escaped);
  assert.deepEqual(verifyProductionAutoSourceMap([{ name: 'index.js.map', content_type: 'application/source-map',
    content_base64: returned.toString('base64') }], original), { sourceMapSHA256: hash(returned) });
  const row = value => [{ name: 'index.js.map', content_type: 'application/source-map',
    content_base64: Buffer.from(JSON.stringify(value)).toString('base64') }];
  // Tampering is still refused even when the ignore list is absent, and a returned ignore list must match.
  for (const value of [{ ...kept, mappings: 'AAAB;AACA' }, { ...kept, names: [] }, { ...kept, sourcesContent: ['x', 'y'] },
    { ...kept, ignoreList: [0] }, { ...original, x_google_ignoreList: [1] }, { ...original, x_google_ignoreList: [] }])
    assert.throws(() => verifyProductionAutoSourceMap(row(value), original), /production_auto_source_map_readback_refused/);
  // A malformed genuine ignore list is never silently dropped.
  for (const list of [[2], [-1], [0.5], [1, 0], [0, 0], 'x'])
    assert.throws(() => verifyProductionAutoSourceMap(row(kept), { ...original, x_google_ignoreList: list }),
      /production_auto_source_map_readback_refused/);
});

test('candidate map proof refuses absent, duplicate, malformed, unbounded or semantically changed maps', () => {
  const original = { version: 3, file: 'index.js', sources: ['src/worker.ts'], sourcesContent: ['export default {};'], names: ['fetch'], mappings: 'AAAA' };
  const row = value => ({ name: 'index.js.map', content_type: 'application/source-map',
    content_base64: Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64') });
  const good = row(original);
  const cases = [[], [good, good], [{ ...good, content_type: 'application/json' }],
    ...['', 'YQ', '!!!!', good.content_base64 + '\n', 'AB=='].map(content_base64 => [{ ...good, content_base64 }]),
    [{ ...good, content_base64: 'A'.repeat(4 * Math.ceil(PRODUCTION_AUTO_SOURCE_MAP_MAX_BYTES / 3) + 4) }],
    [row('{')], [row(null)],
    ...[{ ...original, mappings: 'AAAB' }, { ...original, sourcesContent: ['different source'] },
      { ...original, names: ['different'] }, { ...original, sources: ['src/different.ts'] },
      { ...original, sourceRoot: 'different' }, { ...original, file: 'different.js' }].map(value => [row(value)]),
  ];
  for (const modules of cases) assert.throws(() => verifyProductionAutoSourceMap(modules, original),
    /production_auto_source_map_readback_refused/);
});

test('provider permits only the exact source-map GET projection for production Worker versions', async () => {
  const requests = [];
  const state = setup(async (url, init) => { requests.push({ url, method: init.method }); return ok({}); });
  for (const name of ['ledgetop-ops', 'ledgetop-clients', 'ledgetop-ops-sync']) {
    await state.provider.get(`/workers/workers/${name}/versions/${candidate}?include=modules,sourcemaps`);
    await state.provider.get(`/workers/workers/${name}/versions/${parent}?include=modules`);
  }
  for (const query of ['sourcemaps', 'sourcemaps,modules', 'modules,sourcemaps,extra', 'modules%2Csourcemaps', 'modules,sourcemaps&extra=true'])
    await assert.rejects(state.provider.get(`/workers/workers/ledgetop-clients/versions/${candidate}?include=${query}`));
  await assert.rejects(state.provider.get(`/workers/workers/unreviewed/versions/${candidate}?include=modules,sourcemaps`));
  await assert.rejects(state.provider.get(`/workers/scripts/ledgetop-clients/versions/${candidate}?include=modules,sourcemaps`));
  assert.equal(requests.length, 6);
  assert.ok(requests.every(row => row.method === 'GET'));
  assert.equal(state.intents.length, 0); assert.equal(state.persisted.length, 0);
});
function preservationReceipt(now) {
  const baseline = preservationPolicy.baseline;
  const observedAt = new Date(now).toISOString();
  return validateProductionAutoPost0226PreservationObservation(preservationPolicy, { schemaVersion: 1,
    contract: POST0226_STAFF_PRESERVATION_CONTRACT, sourceCommit,
    accountId: preservationPolicy.accountId, databaseId: preservationPolicy.databaseId,
    observedAt, ...structuredClone(baseline), schemaSha256: baseline.loginSchemaSha256 },
  { sourceCommit, now });
}

test("root asset config comparison permits only Cloudflare's documented omitted html_handling default", () => {
  const captured = { html_handling: "auto-trailing-slash", not_found_handling: "single-page-application",
    run_worker_first: ["/api/*", "/health"], base_path: "/" };
  const upload = { not_found_handling: "single-page-application", run_worker_first: ["/api/*", "/health"] };
  assert.equal(samePinnedRootAssetConfig(captured, upload), true);
  assert.equal(samePinnedRootAssetConfig(captured, { ...upload, html_handling: "auto-trailing-slash" }), true);
  for (const changed of [
    { ...upload, html_handling: "drop-trailing-slash" },
    { ...upload, run_worker_first: ["/api/*"] },
    { ...upload, not_found_handling: "none" },
    { ...upload, static_routing: { user_worker: ["/api/*"] } },
    { ...upload, raw_run_worker_first: ["/api/*"] },
    { ...upload, serve_directly: true },
  ]) assert.equal(samePinnedRootAssetConfig(captured, changed), false, JSON.stringify(changed));
  assert.equal(samePinnedRootAssetConfig({ ...captured, html_handling: "none" }, upload), false);
});
function setup(fetchImpl = async () => ok({}), overrides = {}) {
  const intents = [], persisted = [];
  const temporary = new Map();
  const { verifierModuleTamper, ...providerOverrides } = overrides;
  const transport = async (url, init) => {
    const parsed = new URL(url);
    const scriptMatch = parsed.pathname.match(/\/workers\/scripts\/(ops-ui-verify-[a-f0-9]{24})(?:\/versions(?:\/([a-f0-9-]+))?)?$/u);
    const modernMatch = parsed.pathname.match(/\/workers\/workers\/(ops-ui-verify-[a-f0-9]{24})\/versions\/([a-f0-9-]+)$/u);
    if (init.method === "PUT" && scriptMatch?.[1] && !url.includes("/versions")) {
      const form = init.body, metadata = JSON.parse(form.get("metadata"));
      const bytes = Buffer.from(await form.get("index.js").arrayBuffer());
      temporary.set(scriptMatch[1], { bytes, bindings: metadata.bindings });
    }
    if (scriptMatch?.[1] && parsed.pathname.endsWith("/versions") && parsed.search === "?per_page=1") {
      const row = temporary.get(scriptMatch[1]); return row ? ok({ items: [{ id: candidate }] }) : Response.json({ success: false }, { status: 404 });
    }
    if (scriptMatch?.[1] && scriptMatch[2] && !parsed.search) {
      const row = temporary.get(scriptMatch[1]);
      return row ? ok({ id: candidate, resources: { bindings: row.bindings } }) : Response.json({ success: false }, { status: 404 });
    }
    if (modernMatch?.[1] && parsed.search === "?include=modules") {
      const row = temporary.get(modernMatch[1]);
      if (!row) return Response.json({ success: false }, { status: 404 });
      const bytes = verifierModuleTamper ? verifierModuleTamper(Buffer.from(row.bytes)) : row.bytes;
      return ok({ id: candidate, modules: [{ name: "index.js", content_base64: bytes.toString("base64") }] });
    }
    return fetchImpl(url, init);
  };
  const provider = new ProductionCloudflareProvider({ accountId, token, profile, fetchImpl: transport,
    recordIntent: async value => { intents.push(value); }, recordCleanupIntent: async value => { intents.push(value); },
    persistResponse: async value => { persisted.push(value); }, ...providerOverrides });
  return { provider, intents, persisted };
}
async function ownedVerifierFixture(assetFetch, overrides = {}) {
  const { verifierInitialSubdomain = { enabled: false, previews_enabled: true }, ...providerOverrides } = overrides;
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
  const entry = { path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" };
  let verifierSubdomain = structuredClone(verifierInitialSubdomain);
  const state = setup(async (url, init) => {
    if (url.includes(".workers.dev")) return assetFetch(url, init);
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (init.method === "DELETE") return ok({});
    if (url.endsWith("/subdomain") && init.method === "POST") {
      verifierSubdomain = { enabled: true, previews_enabled: false }; return ok(verifierSubdomain);
    }
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok(verifierSubdomain);
    return Response.json({ success: false }, { status: 404 });
  }, providerOverrides);
  await state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  return { ...state, nonce, name, entry };
}
function creation() {
  const js = Buffer.from("export default {fetch(){return new Response('ok')}};\n//# sourceMappingURL=index.js.map\n");
  const map = Buffer.from(JSON.stringify({ version: 3, file: "index.js", sources: ["original.ts"], sourcesContent: ["export default {}"], mappings: "" }));
  return { workerName: "ledgetop-ops", state: { settings: { annotations: {} }, latest: parent, deployment: { versions: [{ version_id: parent, percentage: 100 }] },
    version: { id: parent, resources: { script_runtime: structuredClone(runtime), bindings: [{ name: "CURRENT", type: "plain_text", text: "private-sentinel" }, { name: "OLD_SECRET", type: "secret_text" }, { name: "ASSETS", type: "assets" }] } },
    modern: { id: parent, assets: { config: structuredClone(assets) } } },
  modules: { js: { bytes: js, sha256: hash(js) }, sourceMap: { bytes: map, sha256: hash(map) } },
  ledger: { schemaVersion: 1, workerName: "ledgetop-ops", accountId, sourceCommit: "b".repeat(40), parentVersionId: parent,
    observedAt: "2026-10-23T00:00:00.000Z", minimumRetentionHours: 48, automaticPruning: false,
    assets: [{ path: "/index.html", size: 1, sha256: hash("x"), mime: "text/html", providerHash: hash("x").slice(0, 32) }] },
  assetCompletionToken: "synthetic.complete.jwt", annotations: { "workers/message": "Reviewed test", "workers/tag": "test-release" } };
}

test('only the actual acknowledged upload object projects its exact source tag; foreign baseline sends nothing', async () => {
  for (const baseline of [null, 'auto-aaaaaaaaaaaa']) {
    const input = creation(), expected = expectedOwnedUploadAnnotations(input.workerName, sourceCommit);
    input.annotations = { 'workers/tag': expected['workers/tag'], 'workers/message': expected['workers/message'] };
    if (baseline !== null) input.state.settings.annotations['workers/tag'] = baseline;
    const { provider } = setup(async () => ok({ id: candidate }));
    const ack = await provider.createInactiveVersion(input);
    const live = { ...structuredClone(input.state), latest: candidate,
      latestVersion: { id: candidate, annotations: { ...expected } }, settings: { annotations: { ...expected, other: 'retained' } } };
    const projected = projectAcknowledgedProductionAutoUploadTagSettings(ack, live, { workerName: input.workerName, sourceCommit });
    assert.equal(projected.annotations['workers/tag'], baseline === null ? undefined : baseline);
    assert.equal(projected.annotations.other, 'retained'); assert.equal(live.settings.annotations['workers/tag'], expected['workers/tag']);
    for (const forged of [{ ...ack }, structuredClone(ack)])
      assert.throws(() => projectAcknowledgedProductionAutoUploadTagSettings(forged, live, { workerName: input.workerName, sourceCommit }));
    assert.throws(() => projectAcknowledgedProductionAutoUploadTagSettings(ack, live,
      { workerName: input.workerName, sourceCommit: 'c'.repeat(40) }));
  }
  const input = creation(); input.state.settings.annotations['workers/tag'] = 'foreign-private-text';
  let calls = 0; const { provider, intents } = setup(async () => { calls++; return ok({ id: candidate }); });
  await assert.rejects(provider.createInactiveVersion(input), { message: 'production_auto_upload_tag_refused' });
  assert.equal(calls, 0); assert.equal(intents.length, 0);
});

test("inactive multipart preserves approved metadata and every binding, genuine map and unreferenced ledger", async () => {
  const input = creation(), before = structuredClone(input); let calls = 0;
  const { provider, intents, persisted } = setup(async (url, init) => {
    calls++; assert.equal(intents.length, 1); assert.match(url, /\/workers\/scripts\/ledgetop-ops\/versions\?bindings_inherit=strict$/u);
    assert.equal(init.redirect, "error"); assert.equal(init.method, "POST");
    const form = init.body; assert.deepEqual([...form.keys()], ["metadata", "index.js", "index.js.map", "__ops_release_ledger.json"]);
    const metadata = JSON.parse(form.get("metadata"));
    assert.deepEqual(metadata.bindings, [{ name: "CURRENT", type: "inherit" }, { name: "OLD_SECRET", type: "inherit" }, { name: "ASSETS", type: "assets" }]);
    assert.deepEqual(metadata.keep_bindings, []); assert.equal(metadata.keep_assets, undefined);
    assert.equal(metadata.assets.jwt, input.assetCompletionToken); assert.deepEqual(metadata.assets.config, uploadAssetsConfig);
    assert.deepEqual(intents[0].hashes, []); assert.equal(intents[0].phase, "worker-version-upload");
    assert.deepEqual(metadata.exports, profile.workers.operations.metadata.exports);
    assert(!JSON.stringify(metadata).includes("private-sentinel")); assert(!JSON.stringify(intents).includes(input.assetCompletionToken));
    assert.equal(form.get("index.js").type, "application/javascript+module");
    assert.equal(form.get("index.js.map").type, "application/source-map");
    assert.equal(form.get("__ops_release_ledger.json").type, "application/octet-stream");
    assert.deepEqual(Buffer.from(await form.get("index.js").arrayBuffer()), input.modules.js.bytes);
    assert.deepEqual(Buffer.from(await form.get("index.js.map").arrayBuffer()), input.modules.sourceMap.bytes);
    const ledgerPart = Buffer.from(await form.get("__ops_release_ledger.json").arrayBuffer());
    assert.deepEqual(ledgerPart, ledgerBytes(input.ledger), "the Data module keeps its canonical JSON bytes");
    assert.equal(JSON.parse(ledgerPart.toString("utf8")).minimumRetentionHours, 48);
    assert.equal(intents[0].modules["__ops_release_ledger.json"], hash(ledgerPart));
    return ok({ id: candidate });
  });
  assert.equal((await provider.createInactiveVersion(input)).id, candidate); assert.equal(calls, 1); assert.equal(persisted[0].status, 200);
  assert.deepEqual(structuredClone(input), before); assert(!JSON.stringify(provider).includes(token));
});

test("wrong inheritance head/runtime/map/hash/ledger and production target are refused before send", async () => {
  for (const mutate of [v => { v.workerName = "ledgetop-ops-staging"; }, v => { v.state.latest = candidate; },
    v => { v.state.version.resources.script_runtime.unknown = true; }, v => { v.modules.js.sha256 = "0".repeat(64); },
    v => { v.ledger.parentVersionId = candidate; }, v => { v.assetCompletionToken = "private malformed token"; },
    v => { v.state.version.resources.bindings.push({ name: "CURRENT", type: "secret_text" }); }]) {
    let calls = 0; const { provider } = setup(async () => { calls++; return ok({}); }); const input = creation(); mutate(input);
    await assert.rejects(provider.createInactiveVersion(input), /refused_or_uncertain/u); assert.equal(calls, 0);
  }
});

test('Ops Sync backend version upload inherits its exact bindings and carries no asset or ledger payload', async () => {
  const spec = PROFILE.workers['ops-sync'], js = Buffer.from('export default {fetch(){return new Response("sync")}};');
  const map = Buffer.from(JSON.stringify({ version: 3, file: 'index.js', sources: ['src/index.ts'],
    sourcesContent: ['export default {};'], mappings: '', names: [] }));
  const state = { settings: { annotations: {} }, latest: parent, deployment: { versions: [{ version_id: parent, percentage: 100 }] },
    version: { id: parent, resources: { script_runtime: structuredClone(spec.runtime),
      bindings: [...structuredClone(spec.bindings), ...spec.plainNames.map(name => ({ name, type: 'plain_text', text: 'synthetic' }))],
      script: { handlers: ['fetch'], named_handlers: [] } } },
    modern: { id: parent, assets: null } };
  let metadata, formKeys;
  const { provider, intents, persisted } = setup(async (url, init) => {
    assert.match(url, /\/workers\/scripts\/ledgetop-ops-sync\/versions\?bindings_inherit=strict$/u);
    assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'error');
    formKeys = [...init.body.keys()]; metadata = JSON.parse(init.body.get('metadata'));
    assert.deepEqual(Buffer.from(await init.body.get('index.js').arrayBuffer()), js);
    assert.deepEqual(Buffer.from(await init.body.get('index.js.map').arrayBuffer()), map);
    return ok({ id: candidate });
  }, { profile: PROFILE });
  const result = await provider.createInactiveBackendVersion({ workerName: 'ledgetop-ops-sync', state,
    modules: { js: { bytes: js, sha256: hash(js) }, sourceMap: { bytes: map, sha256: hash(map) } },
    annotations: { 'workers/message': 'synthetic sync release', 'workers/tag': 'sync-test' } });
  assert.equal(result.id, candidate);
  assert.deepEqual(formKeys, ['metadata', 'index.js', 'index.js.map']);
  assert.equal(metadata.assets, undefined); assert.equal(metadata.migrations, undefined); assert.deepEqual(metadata.keep_bindings, []);
  assert.deepEqual(metadata.bindings, state.version.resources.bindings.map(row => ({ name: row.name, type: 'inherit' })));
  assert.deepEqual(intents[0].modules, { 'index.js': hash(js), 'index.js.map': hash(map) });
  assert.equal(intents[0].phase, 'sync-version-upload'); assert.equal(persisted.length, 1);
  for (const mutate of [
    value => { value.version.resources.bindings.pop(); },
    value => { value.version.resources.bindings.at(-1).type = 'secret_text'; },
    value => { value.version.resources.bindings.push({ name: 'UNAPPROVED', type: 'plain_text', text: 'fixture' }); },
    value => { value.version.resources.bindings.push({ ...value.version.resources.bindings[0] }); },
  ]) {
    const bad = structuredClone(state); mutate(bad);
    const before = intents.length;
    await assert.rejects(provider.createInactiveBackendVersion({ workerName: 'ledgetop-ops-sync', state: bad,
      modules: { js: { bytes: js, sha256: hash(js) }, sourceMap: { bytes: map, sha256: hash(map) } },
      annotations: { 'workers/message': 'synthetic sync release', 'workers/tag': 'sync-test' } }));
    assert.equal(intents.length, before, 'binding drift refuses before a durable mutation or dispatch');
  }
});

test("stage and activate use only exact deployments JSON and durable intent, no settings or routes", async () => {
  const bodies = []; const { provider, intents } = setup(async (url, init) => {
    assert.equal(intents.length, bodies.length + 1); assert(url.endsWith("/workers/scripts/ledgetop-ops/deployments"));
    bodies.push(JSON.parse(init.body)); return ok({ id: candidate });
  });
  await provider.stageVersion({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "stage" });
  await provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "activate" });
  assert.deepEqual(bodies[0], { strategy: "percentage", versions: [{ version_id: parent, percentage: 100 }, { version_id: candidate, percentage: 0 }], annotations: { "workers/message": "stage" } });
  assert.deepEqual(bodies[1].versions, [{ version_id: candidate, percentage: 100 }]);
  assert.deepEqual(intents.map(({ parentVersionId, candidateVersionId }) => ({ parentVersionId, candidateVersionId })),
    [{ parentVersionId: parent, candidateVersionId: candidate }, { parentVersionId: parent, candidateVersionId: candidate }]);
});

test("expired preservation receipt holds the durable mutation intent before provider dispatch", async () => {
  let now = Date.now(), calls = 0;
  const receipt = preservationReceipt(now), events = [];
  const state = setup(async () => { calls++; events.push("dispatch"); return ok({ id: candidate }); }, {
    recordIntent: async value => { events.push("journal-intent"); },
    beforeDispatch: async () => {
      events.push("final-fence");
      now += 60_001; // model slow CI/control-state fences after the coordinator read
      assertProductionAutoPost0226PreservationReceiptFresh(preservationPolicy, receipt, { sourceCommit, now });
    },
  });
  await assert.rejects(state.provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent,
    candidateVersionId: candidate, message: "expired preservation receipt" }));
  assert.deepEqual(events, ["journal-intent", "final-fence"]);
  assert.equal(calls, 0);
  assert.equal(state.persisted.length, 1);
  assert.equal(state.persisted[0].incomplete, true);
  assert.equal(state.persisted[0].status, null);
});

test("fresh preservation receipt permits dispatch after durable intent and final fence", async () => {
  const now = Date.now(), receipt = preservationReceipt(now), events = [];
  const state = setup(async () => { events.push("dispatch"); return ok({ id: candidate }); }, {
    recordIntent: async () => { events.push("journal-intent"); },
    beforeDispatch: async () => {
      events.push("final-fence");
      assertProductionAutoPost0226PreservationReceiptFresh(preservationPolicy, receipt, { sourceCommit, now });
    },
  });
  await state.provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent,
    candidateVersionId: candidate, message: "fresh preservation receipt" });
  assert.deepEqual(events, ["journal-intent", "final-fence", "dispatch"]);
  assert.equal(events.filter(event => event === "journal-intent").length, 1);
  assert.equal(state.persisted.length, 1);
  assert.equal(state.persisted[0].incomplete, undefined);
});

test("intent refusal sends nothing; provider errors and malformed bodies persist privately, never retry or echo", async () => {
  let calls = 0;
  const blocked = setup(async () => { calls++; return ok({}); }, { recordIntent: async () => { throw Error(token); } }).provider;
  await assert.rejects(blocked.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "x" }), error => !error.message.includes(token)); assert.equal(calls, 0);
  for (const response of [Response.json({ success: false, errors: [{ code: 10021, message: token }] }, { status: 400 }), new Response(token, { status: 200 }), new Response(null, { status: 302, headers: { Location: "https://evil.test" } })]) {
    const state = setup(async (_url, init) => { calls++; assert.equal(init.redirect, "error"); return response; }); const before = calls;
    await assert.rejects(state.provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "x" }), error => !error.message.includes(token));
    assert.equal(calls, before + 1); assert.equal(state.persisted.length, 1);
  }
});

test("metadata GET supports capture suffixes but refuses arbitrary paths and bounded response violations", async () => {
  const calls = []; const state = setup(async (url, init) => { calls.push(url); assert.equal(init.method, "GET"); return ok({ deployments: [] }); });
  const { provider } = state;
  await provider.readDeployment("ledgetop-ops");
  await provider.get(`/workers/workers/ledgetop-clients/versions/${parent}?include=modules`);
  for (const path of ["/zones", "/workers/scripts/arbitrary/settings", "/workers/scripts/ledgetop-ops/../secrets", "/workers/scripts/ledgetop-ops/settings?token=secret"]) await assert.rejects(provider.get(path));
  assert.equal(calls.length, 2); assert.equal(state.persisted.length, 0, "read-only configuration bodies stay out of the mutation journal");
  const oversized = setup(async () => new Response("x", { headers: { "Content-Length": String(33 * 1024 * 1024) } }));
  await assert.rejects(oversized.provider.readDeployment("ledgetop-ops")); assert.equal(oversized.persisted.length, 0);
});

test("temporary verifier creation, exact service readback, temporary-only enable, fetch and delete404", async () => {
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName(), events = []; let metadata;
  const entry = { path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" };
  const state = setup(async (url, init) => {
    events.push({ url, method: init.method });
    if (url.includes(".workers.dev")) { assert.equal(init.headers.Authorization, "Bearer " + nonce.bearer); assert.equal(init.headers["Accept-Encoding"], "identity"); return new Response("x"); }
    if (init.method === "PUT") { metadata = JSON.parse(init.body.get("metadata")); return ok({ id: candidate }); }
    if (url.endsWith("/settings")) return ok({ bindings: metadata.bindings });
    if (url.endsWith("/subdomain") && init.method === "POST") { assert.deepEqual(JSON.parse(init.body), { enabled: true, previews_enabled: false }); return ok({ enabled: true, previews_enabled: false }); }
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    if (init.method === "DELETE") return ok({});
    return Response.json({ success: false }, { status: 404 });
  });
  const result = await state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry], nonceHash: nonce.nonceHash, versionId: parent });
  assert.equal(result.origin, `https://${name}.synthetic.workers.dev`);
  assert.deepEqual(metadata.bindings, [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }]);
  const enableIntent = state.intents.find(intent => intent.phase === "temporary-verifier-enable");
  assert.equal(enableIntent.workerName, "ledgetop-ops", "enable intent is attributed to the validated owned worker binding");
  assert.equal(enableIntent.name, name);
  assert.equal(await (await state.provider.fetchVerifierAsset({ name, path: entry.path, bearer: nonce.bearer })).text(), "x");
  await assert.rejects(state.provider.fetchVerifierAsset({ name, path: "/api/session", bearer: nonce.bearer }));
  await state.provider.removeVerifier(name); assert.equal(await state.provider.verifierAbsent(name), true);
  await assert.rejects(state.provider.removeVerifier(name)); assert.equal(events.filter(e => e.method === "DELETE").length, 1);
  await assert.rejects(state.provider.removeVerifier("ledgetop-ops"));
});

test("exact owned verifier cleanup bypasses stale production age only after readback and durable intent", async () => {
  let now = 0; const dispatch = [], cleanup = [];
  const state = await ownedVerifierFixture(async () => new Response("x"), {
    beforeDispatch: async value => { dispatch.push(value); if (now > 60_000) throw Error("stale production receipt"); },
    recordCleanupIntent: async value => { cleanup.push(value); },
  });
  assert.equal(dispatch.length, 2, "create and enable retain their normal dispatch fences");
  now = 60_001;
  await state.provider.removeVerifier(state.name);
  assert.equal(cleanup.length, 1);
  assert.match(cleanup[0].sourceSHA256, /^[a-f0-9]{64}$/u);
  assert.deepEqual({ method: cleanup[0].method, path: cleanup[0].path, phase: cleanup[0].phase,
    name: cleanup[0].name, workerName: cleanup[0].workerName,
    automaticRetry: cleanup[0].automaticRetry }, { method: "DELETE", path: `/workers/scripts/${state.name}`,
    phase: "temporary-verifier-delete", name: state.name, workerName: "ledgetop-ops", automaticRetry: false });
  assert.equal(dispatch.length, 2, "cleanup skips the expired production receipt fence only");
  await assert.rejects(state.provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent,
    candidateVersionId: candidate, message: "x" }), /no_retry/u);
  assert.equal(dispatch.length, 3, "application mutations still run the stale dispatch gate");
});

test("temporary verifier cleanup refuses a changed latest module before writing cleanup intent", async () => {
  let tamper = false; const cleanup = [];
  const state = await ownedVerifierFixture(async () => new Response("x"), {
    verifierModuleTamper: bytes => tamper ? Buffer.from("different module") : bytes,
    recordCleanupIntent: async value => { cleanup.push(value); },
  });
  tamper = true;
  await assert.rejects(state.provider.removeVerifier(state.name), /no_retry/u);
  assert.equal(cleanup.length, 0);
  assert.equal(state.intents.some(value => value.phase === "temporary-verifier-delete"), false);
});

test("owned verifier retries only unmarked platform HTML visibility responses and keeps request identity", async () => {
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
  const entry = { path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" };
  const responses = [
    ...[404, 500, 502, 503, 504].map(status => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("temporary platform html")); },
      cancel() { canceledBodies++; },
    }), { status, headers: { "Content-Type": "text/html; charset=utf-8" } })),
    new Response("x", { headers: { "Content-Type": "application/javascript" } }),
  ];
  const calls = [], pauses = []; let canceledBodies = 0;
  const state = setup(async (url, init) => {
    if (!url.includes(".workers.dev")) {
      if (init.method === "PUT") return ok({ id: candidate });
      if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
      if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
      if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
      if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
      return Response.json({ success: false }, { status: 404 });
    }
    calls.push({ url, init });
    return responses.shift();
  }, { verifierPause: async ms => { pauses.push(ms); } });
  await state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  const mutationIntentsBeforeReads = state.intents.filter(row => row.method !== "GET").length;
  const response = await state.provider.fetchVerifierAsset({ name, path: entry.path, method: "HEAD", bearer: nonce.bearer });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 6);
  assert.equal(pauses.length, 5);
  assert.equal(canceledBodies, 5, "each retry response body is canceled before the next request");
  for (const { url, init } of calls) {
    assert.equal(url, `https://${name}.synthetic.workers.dev${entry.path}`);
    assert.equal(init.method, "HEAD"); assert.equal(init.redirect, "error"); assert.equal(init.cache, "no-store");
    assert.equal(init.headers.Authorization, `Bearer ${nonce.bearer}`);
    assert.equal(init.headers["Accept-Encoding"], "identity");
  }
  assert.equal(state.intents.filter(row => row.method !== "GET").length, mutationIntentsBeforeReads,
    "visibility retries use only the owned verifier GET/HEAD endpoint and add no provider mutation intents");
});

test("HEAD 200 followed by GET 404 and GET 200 retries only the exact owned verifier asset", async () => {
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
  const entry = { path: `/_ui/operations/${hash("x").slice(0, 40)}/index.html`, size: 1, sha256: hash("x"), contentType: "text/html" };
  const responses = [
    new Response(null, { status: 200, headers: { "Content-Type": "text/html" } }),
    new Response("platform not ready", { status: 404, headers: { "Content-Type": "text/html" } }),
    new Response("x", { status: 200, headers: { "Content-Type": "text/html" } }),
  ];
  const calls = [], pauses = [];
  const state = setup(async (url, init) => {
    if (url.includes(".workers.dev")) { calls.push({ url, method: init.method }); return responses.shift(); }
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    return Response.json({ success: false }, { status: 404 });
  }, { verifierPause: async ms => { pauses.push(ms); } });
  await state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  assert.equal((await state.provider.fetchVerifierAsset({ name, path: entry.path, method: "HEAD", bearer: nonce.bearer })).status, 200);
  assert.equal((await state.provider.fetchVerifierAsset({ name, path: entry.path, method: "GET", bearer: nonce.bearer })).status, 200);
  assert.deepEqual(calls.map(row => row.method), ["HEAD", "GET", "GET"]);
  assert(calls.every(row => row.url === `https://${name}.synthetic.workers.dev${entry.path}`));
  assert.equal(pauses.length, 1);
});

test("verifier readiness never retries marked or non-HTML GET 404s, marked application failures, or unlisted statuses", async () => {
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
  const entry = { path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" };
  const cases = [
    ["GET", 404, { "Content-Type": "text/html", "X-Ops-Static-Check": "missing" }],
    ["GET", 404, { "Content-Type": "application/json" }],
    ["HEAD", 502, { "Content-Type": "text/html", "X-Ops-Static-Check": "upstream" }],
    ["GET", 503, { "Content-Type": "text/html", "X-Ops-Upstream-Status": "503" }],
    ["HEAD", 502, { "Content-Type": "application/json" }],
    ["HEAD", 501, { "Content-Type": "text/html" }],
    ["GET", 502, { "Content-Type": "text/html", "X-Ops-Static-Check": "upstream-status", "X-Ops-Upstream-Status": "403" }],
    ["GET", 502, { "Content-Type": "text/html", "X-Ops-Static-Check": "upstream-mime", "X-Ops-Upstream-Status": "200" }],
    ["GET", 502, { "Content-Type": "text/html", "X-Ops-Static-Check": "upstream-length", "X-Ops-Upstream-Status": "200" }],
    ["GET", 502, { "Content-Type": "text/html" , "X-Ops-Upstream-Status": "503" }],
    ["GET", 503, { "Content-Type": "text/html", "X-Ops-Static-Check": "upstream-exception" }],
  ];
  let assetCalls = 0;
  const state = setup(async (url, init) => {
    if (url.includes(".workers.dev")) { assetCalls++; return new Response("case", { status: cases[assetCalls - 1]?.[1], headers: cases[assetCalls - 1]?.[2] }); }
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    return Response.json({ success: false }, { status: 404 });
  }, { verifierPause: async () => assert.fail("ineligible verifier response must not retry") });
  await state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  for (const [method, status] of cases) {
    const response = await state.provider.fetchVerifierAsset({ name, path: entry.path, method, bearer: nonce.bearer });
    assert.equal(response.status, status);
  }
  assert.equal(assetCalls, cases.length);
});

test("owned verifier reads retry transport failures within their bound; provider mutations never retry", async () => {
  let mutationCalls = 0;
  const mutation = setup(async () => { mutationCalls++; return new Response("platform", { status: 503, headers: { "Content-Type": "text/html" } }); });
  await assert.rejects(mutation.provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent,
    candidateVersionId: candidate, message: "x" }), /no_retry/u);
  assert.equal(mutationCalls, 1); assert.equal(mutation.intents.length, 1);
  let transportCalls = 0;
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
  const entry = { path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" };
  const transport = setup(async (url, init) => {
    if (url.includes(".workers.dev")) { transportCalls++; throw Error("transport failure"); }
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    return Response.json({ success: false }, { status: 404 });
  });
  await transport.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  const { productionAutoOriginalFailureDetails } = await import("./production-auto-startup-diagnostics.mjs");
  const transportError = await transport.provider.fetchVerifierAsset({ name, path: entry.path, bearer: nonce.bearer }).catch(caught => caught);
  assert.match(transportError.message, /no_retry/u);
  assert.equal(transportCalls, 8, "a verifier read's transport failure retries only up to its fixed attempt bound");
  assert.equal(productionAutoOriginalFailureDetails(transportError).provider, "GET:verifier_asset:none");
  let hungCalls = 0;
  const hung = setup(async (url, init) => {
    if (url.includes(".workers.dev")) { hungCalls++; return new Promise(() => {}); }
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    return Response.json({ success: false }, { status: 404 });
  });
  await hung.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  const controller = new AbortController();
  const read = hung.provider.fetchVerifierAsset({ name, path: entry.path, bearer: nonce.bearer, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(read, /no_retry/u);
  assert.equal(hungCalls, 1, "caller cancellation stops readiness even when an injected fetch ignores AbortSignal");
});

test("owned verifier retry-body cancellation is covered by the readiness deadline", { timeout: 20_000 }, async () => {
  let calls = 0, cancellationStarted = false, requestSignal;
  const state = await ownedVerifierFixture(async (_url, init) => {
    calls++;
    requestSignal = init.signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("platform html")); },
      cancel() { cancellationStarted = true; return new Promise(() => {}); },
    }), { status: 404, headers: { "Content-Type": "text/html" } });
  });
  await assert.rejects(state.provider.fetchVerifierAsset({ name: state.name, path: state.entry.path,
    method: "GET", bearer: state.nonce.bearer }), /no_retry/u);
  assert.equal(cancellationStarted, true, "retry response disposal was attempted");
  assert.equal(calls, 1, "a stalled cancellation cannot extend readiness or start another read");
  assert.equal(requestSignal.aborted, true, "deadline abort also releases the underlying response transport");
});

test("caller abort stops while discarding a retry response body", async () => {
  let calls = 0, cancellationStarted, requestSignal;
  const state = await ownedVerifierFixture(async (_url, init) => {
    calls++;
    requestSignal = init.signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("platform html")); },
      cancel() { cancellationStarted(); return new Promise(() => {}); },
    }), { status: 404, headers: { "Content-Type": "text/html" } });
  });
  const controller = new AbortController();
  const cancellation = new Promise(resolve => { cancellationStarted = resolve; });
  const read = state.provider.fetchVerifierAsset({ name: state.name, path: state.entry.path,
    method: "GET", bearer: state.nonce.bearer, signal: controller.signal });
  await cancellation;
  controller.abort();
  await assert.rejects(read, /no_retry/u);
  assert.equal(calls, 1, "caller abort during disposal cannot start another read");
  assert.equal(requestSignal.aborted, true, "caller abort also releases the underlying response transport");
});

test("existing or mismatched temporary Worker is never enabled, and ambiguous creation can be cleaned once", async () => {
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName(), args = { name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [{ path: "/assets/x.js", size: 1, sha256: hash("x"), contentType: "application/javascript" }], nonceHash: nonce.nonceHash, versionId: parent };
  let calls = 0; const exists = setup(async () => { calls++; return ok({}); }).provider;
  await assert.rejects(exists.createVerifier(args)); assert.equal(calls, 1); await assert.rejects(exists.removeVerifier(name));
  const methods = []; const state = setup(async (url, init) => {
    methods.push(init.method);
    if (init.method === "PUT") throw Error(token);
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: false, previews_enabled: false });
    if (init.method === "DELETE") return ok({});
    return Response.json({ success: false }, { status: 404 });
  });
  await assert.rejects(state.provider.createVerifier(args)); await state.provider.removeVerifier(name); assert.equal(await state.provider.verifierAbsent(name), true);
  assert.deepEqual(methods, ["GET", "PUT", "GET", "GET", "GET", "DELETE", "GET"]);
});

test("uncooperative transport expires with one intent and one private uncertainty receipt, no retry", async () => {
  let calls = 0; const state = setup(async () => { calls++; return new Promise(() => {}); }, { timeoutMs: 5 });
  await assert.rejects(state.provider.activateCandidate({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "x" }), /no_retry/u);
  assert.equal(calls, 1); assert.equal(state.intents.length, 1); assert.equal(state.persisted.length, 1); assert.equal(state.persisted[0].incomplete, true);
});

test("direct asset upload delegates the real protocol and privately persists completion responses", async () => {
  const state = setup(async (url, init) => {
    assert(url.endsWith("/workers/scripts/ledgetop-ops/assets-upload-session"));
    assert.equal(state.intents.length, 1); assert.equal(init.method, "POST");
    return ok({ jwt: "synthetic.complete.jwt", buckets: [] });
  });
  const result = await state.provider.uploadAssets({ workerName: "ledgetop-ops",
    manifest: { "/index.html": { hash: "b".repeat(32), size: 1 } }, recordIntent: async () => {}, resolvePayload: async () => { throw Error("must not resolve reused assets"); } });
  assert.equal(result.completionToken, "synthetic.complete.jwt"); assert.equal(state.persisted.length, 1);
  assert.equal(state.persisted[0].requestId, state.intents[0].requestId);
  assert.equal(state.persisted[0].path, state.intents[0].path);
  assert(!JSON.stringify(state.intents).includes("synthetic.complete.jwt"));
});

test("asset upload requires both the coordinator fence and durable provider intent before POST", async () => {
  const events = []; let calls = 0;
  const state = setup(async () => { calls++; events.push("post"); return ok({ jwt: "synthetic.complete.jwt", buckets: [] }); },
    { recordIntent: async () => { events.push("durable"); } });
  const options = { workerName: "ledgetop-ops", manifest: { "/index.html": { hash: "b".repeat(32), size: 1 } },
    resolvePayload: async () => { throw Error(); }, recordIntent: async value => { assert.equal(value.phase, "asset-session"); events.push("fence"); } };
  await state.provider.uploadAssets(options); assert.deepEqual(events, ["fence", "durable", "post"]);
  const before = calls;
  await assert.rejects(state.provider.uploadAssets({ ...options, recordIntent: async () => { throw Error("private-sentinel"); } }));
  assert.equal(calls, before);
  assert.throws(() => state.provider.uploadAssets({ ...options, recordIntent: undefined }));
});

test("asset session and bucket run the final dispatch fence after their durable intents", async () => {
  const events = [], assetHash = "b".repeat(32), bytes = Buffer.from("x"), contentHash = hash(bytes);
  const state = setup(async (_url, init) => {
    events.push("dispatch");
    if (init.body instanceof FormData) return Response.json({ success: true, errors: [], result: { jwt: "synthetic.complete.jwt" } }, { status: 201 });
    return ok({ jwt: "synthetic.upload.jwt", buckets: [[assetHash]] });
  }, {
    recordIntent: async value => { events.push(`journal-${value.phase}`); },
    beforeDispatch: async value => { events.push(`dispatch-fence-${value.phase}`); },
  });
  await state.provider.uploadAssets({ workerName: "ledgetop-ops",
    manifest: { "/index.html": { hash: assetHash, size: bytes.length } },
    resolvePayload: async () => ({ bytes, sha256: contentHash, mime: "text/html" }),
    recordIntent: async value => { events.push(`coordinator-${value.phase}`); },
  });
  assert.deepEqual(events, [
    "coordinator-asset-session", "journal-asset-session", "dispatch-fence-asset-session", "dispatch",
    "coordinator-asset-bucket", "journal-asset-bucket", "dispatch-fence-asset-bucket", "dispatch",
  ]);
});

test("committed production metadata root omission accepts only the documented HTML default and exact routing controls", async () => {
  const spec = PROFILE.workers.operations;
  assert.equal(Object.hasOwn(spec.metadata.assets.config, "base_path"), false);
  const input = creation(); input.state.version.resources.script_runtime = structuredClone(spec.runtime);
  input.state.modern.assets.config = { ...structuredClone(spec.metadata.assets.config), base_path: "/",
    html_handling: "auto-trailing-slash" };
  let calls = 0;
  const state = setup(async (_url, init) => { calls++; const metadata = JSON.parse(init.body.get("metadata"));
    assert.deepEqual(metadata.assets.config, spec.metadata.assets.config); return ok({ id: candidate }); }, { profile: PROFILE });
  await state.provider.createInactiveVersion(input); assert.equal(calls, 1);
  for (const bad of [undefined, "/other", "", "html", "routing", "raw-routing", "serve-directly"]) {
    const changed = structuredClone(input); changed.modules = input.modules;
    if (bad === undefined) delete changed.state.modern.assets.config.base_path;
    else if (bad === "/other" || bad === "") changed.state.modern.assets.config.base_path = bad;
    else if (bad === "html") changed.state.modern.assets.config.html_handling = "none";
    else if (bad === "routing") changed.state.modern.assets.config.run_worker_first = ["/health"];
    else if (bad === "raw-routing") changed.state.modern.assets.config.raw_run_worker_first = ["/api/*"];
    else changed.state.modern.assets.config.serve_directly = true;
    await assert.rejects(state.provider.createInactiveVersion(changed));
  }
  const extra = structuredClone(input); extra.modules = input.modules; extra.state.modern.assets.config.unreviewed = true;
  await assert.rejects(state.provider.createInactiveVersion(extra)); assert.equal(calls, 1);
});

test("candidate legacy metadata waits only for exact 404/100146 and remains a bounded GET", async () => {
  const calls = [], pauses = []; let now = 0;
  const state = setup(async (url, init) => {
    calls.push({ url, init });
    if (calls.length === 1) return Response.json({ success: false, result: null, errors: [{ code: 100146, message: "synthetic transient" }] }, { status: 404 });
    return ok({ id: candidate, resources: { synthetic: true } });
  });
  const result = await readCandidateVersionWithVisibilityRetry(state.provider, "ledgetop-ops", candidate, {
    pause: async ms => { pauses.push(ms); now += ms; }, now: () => now,
  });
  assert.equal(result.id, candidate);
  assert.equal(calls.length, 2);
  assert.deepEqual(pauses, [250]);
  assert(calls.every(({ url, init }) => url.endsWith(`/workers/scripts/ledgetop-ops/versions/${candidate}`)
    && init.method === "GET" && init.redirect === "error"));
  assert.equal(state.intents.length, 0, "readiness retries cannot create write intents");

  for (const bad of [
    { status: 404, body: { success: false, result: null, errors: [{ code: 100147 }] } },
    { status: 404, body: { success: false, result: null, errors: [{ code: 100146 }, { code: 100146 }] } },
    { status: 404, body: { success: false, result: {}, errors: [{ code: 100146 }] } },
    { status: 500, body: { success: false, result: null, errors: [{ code: 100146 }] } },
  ]) {
    let reads = 0;
    const refused = setup(async () => { reads++; return Response.json(bad.body, { status: bad.status }); });
    await assert.rejects(readCandidateVersionWithVisibilityRetry(refused.provider, "ledgetop-ops", candidate,
      { pause: async () => assert.fail("unexpected retry") }));
    assert.equal(reads, 1);
  }
});

test("candidate visibility exhaustion is eight exact GETs with bounded backoff and no write", async () => {
  let reads = 0, now = 0; const pauses = [];
  const provider = { async getCandidateVersion() {
    reads++;
    throw Object.assign(new Error("synthetic exact transient"), { code: "candidate_version_not_visible" });
  } };
  await assert.rejects(readCandidateVersionWithVisibilityRetry(provider, "ledgetop-ops-sync", candidate, {
    pause: async ms => { pauses.push(ms); now += ms; }, now: () => now,
  }), /unresolved/u);
  assert.equal(reads, 8);
  assert.deepEqual(pauses, [250, 500, 1000, 2000, 3000, 3000, 3000]);
});

test("slow candidate GET is stopped by the absolute deadline and receives an abort signal", async () => {
  let reads = 0, attemptSignal;
  const provider = { async getCandidateVersion(_workerName, _versionId, { signal }) {
    reads++; attemptSignal = signal;
    return new Promise(() => {});
  } };
  await assert.rejects(readCandidateVersionWithVisibilityRetry(provider, "ledgetop-ops", candidate, { timeoutMs: 5 }), /read_failed/u);
  assert.equal(reads, 1, "a slow GET is never retried as if it were the transient 404");
  assert.equal(attemptSignal.aborted, true, "the per-attempt abort reaches the in-flight metadata reader");
});

test("candidate GET deadline abort propagates through the provider transport without a write", async () => {
  let transportAborted = false, transportCalls = 0;
  const state = setup((_url, init) => new Promise((_, reject) => {
    transportCalls++;
    init.signal.addEventListener("abort", () => {
      transportAborted = init.signal.aborted;
      reject(Object.assign(new Error("synthetic transport abort"), { name: "AbortError" }));
    }, { once: true });
  }), { timeoutMs: 1000 });
  await assert.rejects(readCandidateVersionWithVisibilityRetry(state.provider, "ledgetop-ops", candidate, { timeoutMs: 5 }), /read_failed/u);
  assert.equal(transportCalls, 1);
  assert.equal(transportAborted, true, "outer visibility deadline abort reaches the actual fetch signal");
  assert.equal(state.intents.length, 0, "candidate visibility reads cannot create mutation intents");
  assert.equal(state.persisted.length, 0, "GET cancellation stores no response or credential material");
});

test("a pre-dispatch gate refusal on the verifier enable keeps its registered hold code; nothing is sent; others stay generic", async () => {
  for (const [why, thrown, expected] of [
    ["registered lease code", Error("runtime_mutation_dispatch_lease_invalid"), /^runtime_mutation_dispatch_lease_invalid$/u],
    ["registered quota code", Error("production_auto_github_quota_insufficient"), /^production_auto_github_quota_insufficient$/u],
    ["unregistered message", Error("private-sentinel https://x"), /^production_provider_refused_or_uncertain_no_retry$/u],
    ["getter message", Object.defineProperty(new Error(), "message", { get() { throw Error("getter ran"); } }), /^production_provider_refused_or_uncertain_no_retry$/u],
  ]) {
    let dispatches = 0; const posts = [];
    const state = setup(async (url, init) => {
      if (init.method === "POST") posts.push(url);
      if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
      if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
      if (url.endsWith("/subdomain")) return ok({ enabled: false, previews_enabled: true });
      if (init.method === "PUT") return ok({ id: candidate });
      return Response.json({ success: false }, { status: 404 });
    }, { beforeDispatch: async () => { dispatches++; if (dispatches === 2) throw thrown; } });
    const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
    await assert.rejects(state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app",
      entries: [{ path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" }], nonceHash: nonce.nonceHash, versionId: parent }),
      error => expected.test(error.message), why);
    assert.equal(dispatches, 2, `${why}: create dispatched, enable gated`);
    assert.deepEqual(posts, [], `${why}: the enable POST was never sent`);
    const enable = state.persisted.at(-1);
    assert.equal(enable.status, null); assert.equal(enable.incomplete, true);
  }
});

test("a registered refusal while recording a mutation intent keeps its code; unknown and getter messages stay generic; nothing is dispatched", async () => {
  for (const [why, thrown, expected] of [
    ["registered post-journal source refusal", Error("runtime_mutation_dispatch_source_stale"), /^runtime_mutation_dispatch_source_stale$/u],
    ["registered schema refusal", Error("runtime_schema_preservation_admission_stale"), /^runtime_schema_preservation_admission_stale$/u],
    ["unregistered message", Error("private-sentinel https://x"), /^production_provider_refused_or_uncertain_no_retry$/u],
    ["getter message", Object.defineProperty(new Error(), "message", { get() { throw Error("getter ran"); } }), /^production_provider_refused_or_uncertain_no_retry$/u],
  ]) {
    const sent = [];
    let dispatches = 0;
    const state = setup(async (url, init) => { sent.push(`${init.method ?? "GET"}`); return Response.json({ success: false }, { status: 404 }); },
      { recordIntent: async () => { throw thrown; }, beforeDispatch: async () => { dispatches++; } });
    await assert.rejects(state.provider.createVerifier({ name: newTemporaryVerifierName(), workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app",
      entries: [{ path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" }],
      nonceHash: createAssetVerificationNonce().nonceHash, versionId: parent }), error => expected.test(error.message), why);
    assert.equal(dispatches, 0, `${why}: no dispatch gate reached`);
    assert.ok(!sent.includes("PUT"), `${why}: the create PUT was never sent`);
  }
});

test("a provider refusal keeps only its method, fixed endpoint name, status and timeout for the hold line", async () => {
  const { productionAutoOriginalFailureDetails, trackProductionAutoStartupStageAsync } = await import("./production-auto-startup-diagnostics.mjs");
  // A failed GET: endpoint name and status number only.
  const unavailable = setup(async () => Response.json({ success: false, errors: [{ code: 10013, message: token }] }, { status: 503 }), { verifierPause: async () => {} });
  let error = await unavailable.provider.readDeployment("ledgetop-clients").catch(caught => caught);
  assert.equal(error.message, "production_provider_refused_or_uncertain_no_retry");
  assert.equal(productionAutoOriginalFailureDetails(error).provider, "GET:deployments:503");
  // A failed deployment POST after its intent.
  const refused = setup(async () => Response.json({ success: false, errors: [{ code: 10000, message: token }] }, { status: 403 }));
  error = await refused.provider.stageVersion({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "s" }).catch(caught => caught);
  assert.equal(productionAutoOriginalFailureDetails(error).provider, "POST:deployments:403");
  // A transport failure: no status, the exact built-in class, never its text.
  const transport = setup(async () => { throw new TypeError(`fetch failed ${token}`); }, { verifierPause: async () => {} });
  error = await transport.provider.readDeployment("ledgetop-ops").catch(caught => caught);
  assert.deepEqual({ ...productionAutoOriginalFailureDetails(error) }, { errorType: "TypeError", provider: "GET:deployments:none" });
  // A refusal raised while recording the intent (the post-intent fence) keeps the fence's step and read marks.
  const fenced = setup(async () => ok({ id: candidate }), { recordIntent: () => trackProductionAutoStartupStageAsync("mutation_fence_capture",
    () => unavailable.provider.readDeployment("ledgetop-clients")) });
  error = await fenced.provider.stageVersion({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "s" }).catch(caught => caught);
  assert.equal(error.message, "production_provider_refused_or_uncertain_no_retry");
  assert.deepEqual({ ...productionAutoOriginalFailureDetails(error) },
    { step: "mutation_fence_capture", errorType: "Error", provider: "GET:deployments:503" });
  for (const value of Object.values(productionAutoOriginalFailureDetails(error))) assert.ok(!value.includes(token));
});

test("fixed endpoint names cover every capture and mutation path and nothing else", async () => {
  const { productionAutoProviderEndpoint } = await import("./production-auto-startup-diagnostics.mjs");
  for (const [suffix, name] of [
    ["/workers/scripts/ledgetop-ops/deployments?per_page=1", "deployments"], ["/workers/scripts/ledgetop-ops/deployments", "deployments"],
    ["/workers/scripts/ledgetop-ops/versions?per_page=1", "versions_list"],
    ["/workers/scripts/ledgetop-ops/versions?bindings_inherit=strict", "version_upload"],
    [`/workers/scripts/ledgetop-ops/versions/${parent}`, "version"],
    [`/workers/workers/ledgetop-ops/versions/${parent}?include=modules,sourcemaps`, "version_modules"],
    ["/workers/scripts/ledgetop-ops/settings", "settings"], ["/workers/scripts/ledgetop-ops/schedules", "schedules"],
    ["/workers/scripts/ops-ui-verify-0123456789abcdef01234567/subdomain", "script_subdomain"], ["/workers/subdomain", "account_subdomain"],
    ["/workers/scripts/ledgetop-clients/assets-upload-session", "asset_session"], ["/workers/assets/upload?base64=true", "asset_upload"],
    ["/workers/scripts/ops-ui-verify-0123456789abcdef01234567", "script"],
    ["/workers/scripts/ledgetop-ops/settings?token=secret", "other"], ["/zones", "other"], [null, "other"],
  ]) assert.equal(productionAutoProviderEndpoint(suffix), name, String(suffix));
});

test("v5 owned-inactive allowance binds once before any write and covers exactly one superseding upload", async () => {
  const { mintOwnedInactiveV5Allowance } = await import("./test-fixtures/owned-inactive-v5-fixture.mjs");
  const superseded = "00000000-0000-4000-8000-000000000003", next = "00000000-0000-4000-8000-000000000004";
  const mint = () => mintOwnedInactiveV5Allowance({ workerName: "ledgetop-ops", parentVersionId: parent,
    supersededVersionId: superseded, newSourceCommit: sourceCommit });
  const supersedingInput = () => { const input = creation(); input.state.latest = superseded; return input; };
  // Refused after a write has started.
  const started = setup(async () => ok({ id: candidate }));
  await started.provider.stageVersion({ workerName: "ledgetop-ops", parentVersionId: parent, candidateVersionId: candidate, message: "s" });
  assert.throws(() => started.provider.bindOwnedInactiveV5Allowance(mint()), /refused_or_uncertain/u);
  // Refused for a copy, and refused a second time.
  const twice = setup(async () => ok({ id: next }));
  assert.throws(() => twice.provider.bindOwnedInactiveV5Allowance(structuredClone(mint())), /refused_or_uncertain/u);
  twice.provider.bindOwnedInactiveV5Allowance(mint());
  assert.throws(() => twice.provider.bindOwnedInactiveV5Allowance(mint()), /refused_or_uncertain/u);
  // Without an allowance the superseding upload is refused before send.
  let calls = 0; const none = setup(async () => { calls++; return ok({ id: next }); });
  await assert.rejects(none.provider.createInactiveVersion(supersedingInput()), /refused_or_uncertain/u); assert.equal(calls, 0);
  // With it: one upload; a second upload over the same superseded latest is refused before send.
  calls = 0; const once = setup(async () => { calls++; return ok({ id: next }); });
  once.provider.bindOwnedInactiveV5Allowance(mint());
  assert.equal((await once.provider.createInactiveVersion(supersedingInput())).id, next); assert.equal(calls, 1);
  await assert.rejects(once.provider.createInactiveVersion(supersedingInput()), /refused_or_uncertain/u); assert.equal(calls, 1);
  // An upload acknowledged with the superseded id is refused.
  const echo = setup(async () => ok({ id: superseded }));
  echo.provider.bindOwnedInactiveV5Allowance(mint());
  await assert.rejects(echo.provider.createInactiveVersion(supersedingInput()), /refused_or_uncertain/u);
  // An allowance for another superseded version does not cover this latest.
  calls = 0; const other = setup(async () => { calls++; return ok({ id: next }); });
  other.provider.bindOwnedInactiveV5Allowance(mintOwnedInactiveV5Allowance({ workerName: "ledgetop-ops", parentVersionId: parent,
    supersededVersionId: "00000000-0000-4000-8000-000000000005", newSourceCommit: sourceCommit }));
  await assert.rejects(other.provider.createInactiveVersion(supersedingInput()), /refused_or_uncertain/u); assert.equal(calls, 0);
});

test("a staged v5 allowance lets the superseding upload start from exactly that held run's [parent 100, superseded 0] stage", async () => {
  const { mintOwnedInactiveV5Allowance, STAGED_DEPLOYMENT_ID } = await import("./test-fixtures/owned-inactive-v5-fixture.mjs");
  const superseded = "00000000-0000-4000-8000-000000000003", next = "00000000-0000-4000-8000-000000000004";
  const stagedInput = () => { const input = creation(); input.state.latest = superseded;
    input.state.deployment = { id: STAGED_DEPLOYMENT_ID, versions: [{ version_id: parent, percentage: 100 }, { version_id: superseded, percentage: 0 }] };
    return input; };
  const mint = staged => mintOwnedInactiveV5Allowance({ workerName: "ledgetop-ops", parentVersionId: parent, supersededVersionId: superseded,
    newSourceCommit: sourceCommit, staged });
  let calls = 0; const ok1 = setup(async () => { calls++; return ok({ id: next }); });
  ok1.provider.bindOwnedInactiveV5Allowance(mint(true));
  assert.equal((await ok1.provider.createInactiveVersion(stagedInput())).id, next); assert.equal(calls, 1);
  // A parent-only allowance does not cover the staged start; nothing covers another deployment id.
  calls = 0; const wrongKind = setup(async () => { calls++; return ok({ id: next }); });
  wrongKind.provider.bindOwnedInactiveV5Allowance(mint(false));
  await assert.rejects(wrongKind.provider.createInactiveVersion(stagedInput()), /refused_or_uncertain/u); assert.equal(calls, 0);
  const moved = setup(async () => { calls++; return ok({ id: next }); });
  moved.provider.bindOwnedInactiveV5Allowance(mint(true));
  const input = stagedInput(); input.state.deployment.id = "00000000-0000-4000-8000-000000000999";
  await assert.rejects(moved.provider.createInactiveVersion(input), /refused_or_uncertain/u); assert.equal(calls, 0);
});
test("metadata GETs retry transient provider failures with bounded backoff; other refusals and writes do not", async () => {
  const path = "/workers/scripts/ledgetop-ops/schedules";
  // The pre-write fence capture reads deployments through the same get().
  { let calls = 0; const { provider } = setup(async () => (++calls < 2 ? Response.json({ success: false }, { status: 500 }) : ok({ deployments: [] })),
      { verifierPause: async () => {} });
    assert.deepEqual(await provider.readDeployment("ledgetop-clients"), { deployments: [] }); assert.equal(calls, 2); }
  for (const fault of [() => Response.json({ success: false }, { status: 500 }), () => { throw new TypeError("network"); }]) {
    let calls = 0; const pauses = [];
    const { provider } = setup(async () => (++calls < 3 ? fault() : ok({ schedules: [] })), { verifierPause: async ms => { pauses.push(ms); } });
    assert.deepEqual(await provider.get(path), { schedules: [] });
    assert.equal(calls, 3); assert.deepEqual(pauses, [1000, 3000]);
  }
  let calls = 0; const pauses = [];
  const always = setup(async () => { calls++; return Response.json({ success: false }, { status: 503 }); }, { verifierPause: async ms => { pauses.push(ms); } });
  await assert.rejects(always.provider.get(path), /production_provider_refused_or_uncertain_no_retry/u);
  assert.equal(calls, 4); assert.deepEqual(pauses, [1000, 3000, 9000]);
  for (const status of [400, 403, 404]) {
    let n = 0;
    const { provider } = setup(async () => { n++; return Response.json({ success: false }, { status }); }, { verifierPause: async () => assert.fail("no retry") });
    await assert.rejects(provider.get(path)); assert.equal(n, 1, String(status));
  }
});

test("verifier-marked upstream 404/5xx and upstream exceptions retry once each within the bound, then return the 200", async () => {
  const nonce = createAssetVerificationNonce(), name = newTemporaryVerifierName();
  const entry = { path: "/assets/test.js", size: 1, sha256: hash("x"), contentType: "application/javascript" };
  const marked = (upstream, stage = "upstream-status") => new Response(null, { status: 502,
    headers: { "Cache-Control": "no-store", "X-Ops-Static-Check": stage, ...(upstream ? { "X-Ops-Upstream-Status": upstream } : {}) } });
  const responses = [marked("503"), marked("404"), marked(null, "upstream-exception"), marked("500"),
    new Response("x", { status: 200, headers: { "Content-Type": "application/javascript" } })];
  let calls = 0, transportFailed = false;
  const pauses = [];
  const state = setup(async (url, init) => {
    if (url.includes(".workers.dev")) {
      calls++;
      if (!transportFailed) { transportFailed = true; throw TypeError("fetch failed"); }
      return responses.shift();
    }
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    return Response.json({ success: false }, { status: 404 });
  }, { verifierPause: async ms => { pauses.push(ms); } });
  await state.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  const response = await state.provider.fetchVerifierAsset({ name, path: entry.path, method: "GET", bearer: nonce.bearer });
  assert.equal(response.status, 200); assert.equal(await response.text(), "x");
  assert.equal(calls, 6); assert.deepEqual(pauses, [250, 500, 1000, 2000, 3000]);
  // A marked upstream 5xx that never clears is still refused at the bound, with only its fixed status mark.
  const stuck = setup(async (url, init) => {
    if (url.includes(".workers.dev")) return marked("503");
    if (init.method === "PUT") return ok({ id: candidate });
    if (url.endsWith("/settings")) return ok({ bindings: [{ name: "SOURCE_ASSETS", type: "service", service: "ledgetop-ops", environment: "production" }] });
    if (url.endsWith("/subdomain") && init.method === "POST") return ok({ enabled: true, previews_enabled: false });
    if (url.endsWith("/workers/subdomain")) return ok({ subdomain: "synthetic" });
    if (url.endsWith("/subdomain")) return ok({ enabled: true, previews_enabled: false });
    return Response.json({ success: false }, { status: 404 });
  }, { verifierPause: async () => {} });
  await stuck.provider.createVerifier({ name, workerName: "ledgetop-ops", origin: "https://ops.ledgetop.app", entries: [entry],
    nonceHash: nonce.nonceHash, versionId: parent });
  const { productionAutoOriginalFailureDetails } = await import("./production-auto-startup-diagnostics.mjs");
  const error = await stuck.provider.fetchVerifierAsset({ name, path: entry.path, method: "HEAD", bearer: nonce.bearer }).catch(caught => caught);
  assert.match(error.message, /no_retry/u);
  assert.equal(productionAutoOriginalFailureDetails(error).provider, "HEAD:verifier_asset:502");
});
