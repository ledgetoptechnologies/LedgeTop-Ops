import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/bench-server-import.mjs', import.meta.url));
const linuxOnly = { skip: process.platform !== 'linux' && 'fd paths come from /proc' };
// Records, in order, every fsync (by file path) and every page-cache drop request, and answers the drop without
// touching the host: BENCH_DROP=ok pretends it worked, BENCH_DROP=denied refuses it like an unprivileged run.
const PRELOAD = `
const fs = require('node:fs'), events = [];
const fsync = fs.fsyncSync, write = fs.writeFileSync;
fs.fsyncSync = (fd) => { let target = '?'; try { target = fs.readlinkSync('/proc/self/fd/' + fd); } catch {} events.push(['fsync', target]); return fsync(fd); };
fs.writeFileSync = (file, ...rest) => {
  if (file !== '/proc/sys/vm/drop_caches') return write(file, ...rest);
  events.push(['drop']);
  if (process.env.BENCH_DROP === 'denied') throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
};
process.on('exit', () => process.stderr.write('\\n__EVENTS__' + JSON.stringify(events) + '\\n'));
`;

function run(t, mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-cold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const preload = path.join(dir, 'preload.cjs'); fs.writeFileSync(preload, PRELOAD);
  const data = path.join(dir, 'data'); fs.mkdirSync(data);
  const result = spawnSync(process.execPath, ['--require', preload, script, '--count', '3', '--mb', '0.01', '--drop-caches', '--dir', data],
    { env: { ...process.env, BENCH_DROP: mode }, encoding: 'utf8', timeout: 60_000 });
  const events = JSON.parse(result.stderr.split('__EVENTS__').at(-1).split('\n')[0]);
  return { ...result, events, data };
}

test('a cold run syncs its own fixture photos before requesting the drop, and says dropped only after it worked', linuxOnly, t => {
  const { status, stdout, events, data } = run(t, 'ok');
  assert.equal(status, 0, stdout);
  const lines = stdout.trim().split('\n');
  assert.match(lines[0], /requesting a page cache drop before each timed run/);
  assert.doesNotMatch(lines[0], /dropped/, 'the banner never claims the drop before it happened');
  const firstDrop = events.findIndex(([kind]) => kind === 'drop');
  assert.ok(firstDrop > 0, 'a drop was requested');
  const synced = new Set(events.slice(0, firstDrop).filter(([kind]) => kind === 'fsync').map(([, target]) => path.basename(target)));
  for (const name of ['DJI_00000.JPG', 'DJI_00001.JPG', 'DJI_00002.JPG']) assert.ok(synced.has(name), `${name} was synced before the drop`);
  assert.match(lines.at(-1), /^after\s+page cache dropped, usable after/);
  assert.deepEqual(fs.readdirSync(data), [], 'scratch removed');
});

test('a denied cold run fails before timing with request wording only', linuxOnly, t => {
  const { status, stdout, events, data } = run(t, 'denied');
  assert.equal(status, 1);
  assert.match(stdout, /requesting a page cache drop/);
  assert.doesNotMatch(stdout, /dropped|usable after/, 'no timing and no claim of a drop');
  assert.equal(events.filter(([kind]) => kind === 'drop').length, 1, 'stopped at the first refused drop');
  assert.deepEqual(fs.readdirSync(data), [], 'scratch removed');
});
