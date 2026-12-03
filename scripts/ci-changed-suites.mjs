// Picks which CI suites a main push must run, and prints them as GitHub step outputs (core, viewer, thumbnail, pickup).
// The diff base is the newest main commit whose whole CI run passed, not the previous commit: a cancelled or failed
// commit's changes are therefore always tested again. That base counts only when GitHub's compare proves it is an ancestor of
// the pushed commit (a force-push or rewritten main would otherwise hide changes). Suites are skipped only on an explicit 'false', and any error
// here prints all-true, so CI fails closed into running everything.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SUITES = ['core', 'viewer', 'thumbnail', 'pickup'];
const ALL = Object.freeze(Object.fromEntries(SUITES.map(name => [name, true])));
// Shared code, lockfiles, tooling and this selector itself: everything runs.
// Any lockfile at any depth: a nested app lock can change what several suites install.
const GLOBAL = /^(?:\.github\/|packages\/|scripts\/ci-changed-suites\.|package\.json$|tsconfig\.base\.json$)|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml)$/u;
// Viewer files the Operations suite loads (joined sharing contract tests require server modules and their siblings).
const VIEWER_USED_BY_CORE = /^apps\/viewer\/(?:server\/|package\.json$|package-lock\.json$)/u;
// Only root notes: tests scan docs/ as a folder, so docs/ changes always run core.
const NOTE = /^[^/]+\.md$/u;

/** files: changed paths. referenced(path): whether any other tracked file names this note, so a test may read it. */
export function classify(files, referenced = () => true) {
  if (!Array.isArray(files)) return { ...ALL };
  const out = Object.fromEntries(SUITES.map(name => [name, false]));
  for (const file of files) {
    if (typeof file !== 'string' || !file || GLOBAL.test(file)) return { ...ALL };
    if (file.startsWith('apps/viewer/')) {
      out.viewer = true;
      if (VIEWER_USED_BY_CORE.test(file)) out.core = true;
    } else if (NOTE.test(file)) {
      if (referenced(file)) out.core = true;
    } else {
      // Anything else may feed the coupled Client/Operations/Sync suites and the source invariants.
      out.core = true;
      if (file.startsWith('apps/thumbnail-renderer/')) out.thumbnail = true;
      if (file.startsWith('scripts/truenas/')) out.pickup = true;
    }
  }
  return out;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

/** GitHub compare body for base...head: base is proven an ancestor only when head is strictly ahead of it. */
export function comparisonProvesAncestor(body, base) {
  return Boolean(body && typeof body === 'object' && body.status === 'ahead' && body.behind_by === 0 && body.merge_base_commit?.sha === base);
}

/** Every step is injected for tests. Any failure, or a base not proven to be an ancestor of head, selects every suite. */
export async function selectSuites({ resolveHead, greenBase, isAncestor, changedFiles, referenced, log = () => {} }) {
  let base = 'none';
  try {
    const head = await resolveHead();
    base = await greenBase(head);
    if (await isAncestor(base, head) !== true) throw Error('base not proven ancestor');
    const files = await changedFiles(base, head);
    log(`suite selection: base ${base}, ${files.length} changed files`);
    return classify(files, referenced);
  } catch {
    log(`suite selection failed (base ${base}); running every suite`);
    return { ...ALL };
  }
}

async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}${path}`, { redirect: 'error', signal: AbortSignal.timeout(20_000), headers: {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${process.env.GH_TOKEN}` } });
  if (response.status !== 200) throw Error('GitHub read failed');
  return response.json();
}

async function greenBase(head) {
  const runs = (await github('/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=20')).workflow_runs;
  const run = runs.filter(r => r.conclusion === 'success' && r.head_branch === 'main' && r.event === 'push'
    && /^[a-f0-9]{40}$/u.test(r.head_sha) && r.head_sha !== head).sort((a, b) => b.run_number - a.run_number)[0];
  if (!run) throw Error('no green base');
  return run.head_sha;
}

/** Prints one name=true|false line per suite. Every step, HEAD included, runs inside selectSuites' fallback. */
export async function main(steps = {}, write = line => console.log(line)) {
  const result = await selectSuites({
    resolveHead: () => git('rev-parse', 'HEAD').trim(),
    greenBase,
    isAncestor: async (base, head) => comparisonProvesAncestor(await github(`/compare/${base}...${head}?per_page=1`), base),
    changedFiles: (base, head) => {
      git('fetch', '--no-tags', '--depth=1', 'origin', base);
      return git('diff', '-z', '--name-only', '--no-renames', base, head).split('\0').filter(Boolean);
    },
    referenced: file => {
      const name = file.split('/').pop();
      try { return git('grep', '-l', '-F', '-e', name, '--', '.', `:(exclude)${file}`).trim() !== ''; }
      catch (error) { return error.status !== 1; } // git grep exits 1 for no match; anything else counts as referenced.
    },
    log: message => console.error(message),
    ...steps,
  });
  for (const name of SUITES) write(`${name}=${result[name]}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
