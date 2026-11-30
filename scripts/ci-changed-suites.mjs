// Picks which CI suites a main push must run, and prints them as GitHub step outputs (core, viewer, thumbnail, pickup).
// The diff base is the newest main commit whose whole CI run passed, not the previous commit: a cancelled or failed
// commit's changes are therefore always tested again. Suites are skipped only on an explicit 'false', and any error
// here prints all-true, so CI fails closed into running everything.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const SUITES = ['core', 'viewer', 'thumbnail', 'pickup'];
const ALL = Object.freeze(Object.fromEntries(SUITES.map(name => [name, true])));
// Shared code, lockfiles, tooling and this selector itself: everything runs.
const GLOBAL = /^(?:\.github\/|packages\/|scripts\/ci-changed-suites\.|package\.json$|package-lock\.json$|pnpm-lock\.yaml$|tsconfig\.base\.json$)/u;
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

async function greenBase(head) {
  const url = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=20`;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20_000), headers: {
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${process.env.GH_TOKEN}` } });
  if (response.status !== 200) throw Error('runs read failed');
  const runs = (await response.json()).workflow_runs;
  const run = runs.filter(r => r.conclusion === 'success' && r.head_branch === 'main' && r.event === 'push'
    && /^[a-f0-9]{40}$/u.test(r.head_sha) && r.head_sha !== head).sort((a, b) => b.run_number - a.run_number)[0];
  if (!run) throw Error('no green base');
  return run.head_sha;
}

async function main() {
  let result = { ...ALL }, base = 'none';
  try {
    const head = git('rev-parse', 'HEAD').trim();
    base = await greenBase(head);
    git('fetch', '--no-tags', '--depth=1', 'origin', base);
    const files = git('diff', '-z', '--name-only', '--no-renames', base, head).split('\0').filter(Boolean);
    const referenced = file => {
      const name = file.split('/').pop();
      try { return git('grep', '-l', '-F', '-e', name, '--', '.', `:(exclude)${file}`).trim() !== ''; }
      catch (error) { return error.status !== 1; } // git grep exits 1 for no match; anything else counts as referenced.
    };
    result = classify(files, referenced);
    console.error(`suite selection: base ${base}, ${files.length} changed files`);
  } catch {
    console.error(`suite selection failed (base ${base}); running every suite`);
  }
  for (const name of SUITES) console.log(`${name}=${result[name]}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
