// Runs thumbnail-renderer/server.mjs with a stub render script in place of
// the libvips/poppler one, to check exact-size transfer, exit codes, queueing and cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../thumbnail-renderer/server.mjs", import.meta.url));

test("renderer server", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ltds-renderer-test-"));
  const root = join(dir, "work");
  const script = join(dir, "stub.mjs");
  // Stub: exits with the code given as the source file's text, else writes a fake WebP.
  await writeFile(script, `import { readFileSync, writeFileSync } from "node:fs";
const [kind, source, output] = process.argv.slice(2);
const text = readFileSync(source, "utf8");
if (/^\\d+$/.test(text)) process.exit(Number(text));
if (text === "env") { writeFileSync(output, Buffer.from("RIFF0000WEBP" + (process.env.LTDS_SECRET_PROBE ? "LEAKED" : "clean"))); process.exit(0); }
writeFileSync(output, Buffer.from("RIFF0000WEBP" + kind));`);
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [server], { env: { ...process.env, PORT: String(port), RENDER_ROOT: root, RENDER_SCRIPT: script, LTDS_SECRET_PROBE: "x" }, stdio: "ignore" });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/healthz`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  const render = (body, size, kind = "image") => fetch(`${base}/render`, {
    method: "POST", body, headers: { "x-ltds-kind": kind, "x-ltds-expected-size": String(size) } });

  const ok = await render("abc", 3);
  assert.equal(ok.headers.get("content-type"), "image/webp");
  assert.equal(await ok.text(), "RIFF0000WEBPimage");
  assert.deepEqual(await (await render("21", 2)).json(), { ok: false, exitCode: 21 });
  assert.deepEqual(await (await render("abc", 4)).json(), { ok: false, errorCode: "source_transfer_failed" }, "short body");
  assert.deepEqual(await (await render("abcde", 4)).json(), { ok: false, errorCode: "source_transfer_failed" }, "long body");
  assert.equal((await render("abc", 3, "video")).status, 400);
  const parallel = await Promise.all([render("aaa", 3), render("bbb", 3, "pdf"), render("ccc", 3)]);
  assert.deepEqual(await Promise.all(parallel.map((r) => r.text())), ["RIFF0000WEBPimage", "RIFF0000WEBPpdf", "RIFF0000WEBPimage"]);
  assert.equal(await (await render("env", 3)).text(), "RIFF0000WEBPclean", "render child gets no inherited environment");
  const burst = await Promise.all(Array.from({ length: 8 }, () => render("aaa", 3)));
  assert.ok(burst.some((r) => r.status === 503), "excess waiting requests are refused, not left to time out");
  await Promise.all(burst.map((r) => r.arrayBuffer()));
  // Cleanup runs just after each reply is sent.
  let left = await readdir(root);
  for (let i = 0; i < 20 && left.length; i++) { await new Promise((r) => setTimeout(r, 50)); left = await readdir(root); }
  assert.deepEqual(left, [], "every job's workspace is removed");
});

// Hermes's renderer-eff22 HOLD: a timeout must stop the render's whole process tree, not only the Node
// child, before the reply, the queue and cleanup move on. Process groups are POSIX: run in Linux.
test("a timed-out render leaves no descendant running", { skip: process.platform === "win32" && "needs POSIX process groups" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ltds-renderer-tree-"));
  const script = join(dir, "tree.mjs");
  const marker = join(dir, "late-marker");
  // Child starts a grandchild (stand-in for vips/ffmpeg) that writes a marker at 1200 ms, then hangs.
  await writeFile(script, `import { spawn } from "node:child_process";
spawn(process.execPath, ["-e", "setTimeout(() => require('fs').writeFileSync(process.env.TMPDIR + '/late-marker', 'x'), 1200)"], { stdio: "ignore" });
setInterval(() => {}, 1000);`);
  const port = 19000 + Math.floor(Math.random() * 1000);
  const serverPath = process.env.RENDERER_SERVER || server; // the OLD/NEW comparison swaps in another server.mjs
  const child = spawn(process.execPath, [serverPath], { env: { ...process.env, PORT: String(port), RENDER_ROOT: join(dir, "work"), RENDER_SCRIPT: script, RENDER_TIMEOUT_MS: "500", TMPDIR: dir }, stdio: "ignore" });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/healthz`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const res = await fetch(`${base}/render`, { method: "POST", body: "abc", headers: { "x-ltds-kind": "image", "x-ltds-expected-size": "3" } });
  assert.deepEqual(await res.json(), { ok: false, exitCode: 124 });
  assert.equal(existsSync(marker), false, "marker absent when the timeout reply arrives");
  await new Promise((r) => setTimeout(r, 1800));
  assert.equal(existsSync(marker), false, "no descendant of the timed-out render wrote after the timeout completed");
});
