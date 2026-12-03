import test from 'node:test';
import assert from 'node:assert/strict';
import { classify, comparisonProvesAncestor, main, selectSuites } from './ci-changed-suites.mjs';

const none = { core: false, viewer: false, thumbnail: false, pickup: false };
const all = { core: true, viewer: true, thumbnail: true, pickup: true };

test('shared code, lockfiles, workflows and the selector itself run everything', () => {
  for (const file of ['.github/workflows/ci.yml', 'packages/shared/src/x.ts', 'package-lock.json', 'pnpm-lock.yaml',
    'package.json', 'tsconfig.base.json', 'scripts/ci-changed-suites.mjs'])
    assert.deepEqual(classify(['apps/viewer/src/a.js', file]), all, file);
});

test('bad input fails closed to everything', () => {
  assert.deepEqual(classify(null), all);
  assert.deepEqual(classify(['']), all);
  assert.deepEqual(classify([42]), all);
});

test('a Viewer-only change skips the Client/Operations/Sync suites unless it touches a file they import', () => {
  assert.deepEqual(classify(['apps/viewer/src/app.js', 'apps/viewer/test/a.test.mjs']), { ...none, viewer: true });
  for (const file of ['apps/viewer/server/directClientGrantContract.js', 'apps/viewer/server/serviceAuth.js', 'apps/viewer/package.json'])
    assert.deepEqual(classify([file]), { ...none, viewer: true, core: true }, file);
});

test('app and script changes run the core suites; renderer and pickup only for their own paths', () => {
  assert.deepEqual(classify(['apps/operations/src/worker/index.ts']), { ...none, core: true });
  assert.deepEqual(classify(['apps/client/src/a.ts', 'scripts/foo.mjs']), { ...none, core: true });
  assert.deepEqual(classify(['apps/thumbnail-renderer/src/a.ts']), { ...none, core: true, thumbnail: true });
  assert.deepEqual(classify(['scripts/truenas/incoming-pickup-worker.sh']), { ...none, core: true, pickup: true });
});

test('notes skip CI only when nothing else names them', () => {
  assert.deepEqual(classify(['README.md', 'staging-integration-status.md'], () => false), none);
  assert.deepEqual(classify(['README.md'], () => true), { ...none, core: true });
  assert.deepEqual(classify(['README.md']), { ...none, core: true }, 'default assumes referenced');
  assert.deepEqual(classify(['docs/notes/a.md', 'docs/x.json.example'], () => false), { ...none, core: true }, 'tests scan docs/');
  assert.deepEqual(classify(['apps/operations/docs/a.md'], () => false), { ...none, core: true }, 'app-local notes are app files');
});

test('every tracked npm or pnpm lockfile, nested ones included, runs everything', () => {
  for (const file of ['apps/client/package-lock.json', 'apps/logs/package-lock.json', 'apps/operations-mcp/package-lock.json',
    'apps/operations/package-lock.json', 'apps/ops-sync/package-lock.json', 'apps/viewer/package-lock.json',
    'apps/viewer/npm-shrinkwrap.json', 'apps/client/pnpm-lock.yaml'])
    assert.deepEqual(classify([file]), all, file);
});

test('the green base counts only when GitHub proves it is an ancestor of the pushed commit', async () => {
  const base = 'b'.repeat(40), head = 'c'.repeat(40);
  assert.equal(comparisonProvesAncestor({ status: 'ahead', behind_by: 0, merge_base_commit: { sha: base } }, base), true);
  for (const body of [{ status: 'diverged', behind_by: 2, merge_base_commit: { sha: 'd'.repeat(40) } },
    { status: 'behind', behind_by: 1, merge_base_commit: { sha: head } }, { status: 'identical', behind_by: 0, merge_base_commit: { sha: base } },
    { status: 'ahead', behind_by: 0, merge_base_commit: { sha: 'd'.repeat(40) } }, { status: 'ahead' }, null, 'ahead'])
    assert.equal(comparisonProvesAncestor(body, base), false, JSON.stringify(body));
  const wiring = (isAncestor) => ({ resolveHead: () => head, greenBase: async () => base, isAncestor, changedFiles: () => ['apps/viewer/src/a.js'], referenced: () => true });
  assert.deepEqual(await selectSuites(wiring(async () => true)), { ...none, viewer: true });
  assert.deepEqual(await selectSuites(wiring(async () => false)), all, 'not an ancestor: every suite');
  assert.deepEqual(await selectSuites(wiring(async () => { throw Error('compare failed'); })), all, 'unprovable: every suite');
  assert.deepEqual(await selectSuites({ ...wiring(async () => true), greenBase: async () => { throw Error('no green base'); } }), all);
});

test('a failing HEAD read still prints every suite as true', async () => {
  const lines = [];
  await main({ resolveHead: () => { throw Error('rev-parse failed'); }, greenBase: async () => 'b'.repeat(40),
    isAncestor: async () => true, changedFiles: () => [], referenced: () => true, log: () => {} }, line => lines.push(line));
  assert.deepEqual(lines, ['core=true', 'viewer=true', 'thumbnail=true', 'pickup=true']);
});
