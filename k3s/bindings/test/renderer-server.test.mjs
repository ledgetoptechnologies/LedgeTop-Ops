// Runs thumbnail-renderer/server.mjs with a stub render script in place of
// the libvips/poppler one, to check auth, exact-size transfer, exit codes and cleanup.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const server = fileURLToPath(new URL("../thumbnail-renderer/server.mjs", import.meta.url));
const TOKEN = "t".repeat(40);

test("renderer server", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ltds-renderer-test-"));
  const root = join(dir, "work");
  const script = join(dir, "stub.mjs");
  // Stub: exits with the code given as the source file's text, else writes a fake WebP.
  await writeFile(script, `import { readFileSync, writeFileSync } from "node:fs";
const [kind, source, output] = process.argv.slice(2);
const text = readFileSync(source, "utf8");
if (/^\\d+$/.test(text)) process.exit(Number(text));
if (text === "env") { writeFileSync(output, Buffer.from("RIFF0000WEBP" + (process.env.RENDERER_TOKEN ? "LEAKED" : "clean"))); process.exit(0); }
writeFileSync(output, Buffer.from("RIFF0000WEBP" + kind));`);
  const port = 18000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, [server], { env: { ...process.env, PORT: String(port), RENDER_ROOT: root, RENDER_SCRIPT: script, RENDERER_TOKEN: TOKEN }, stdio: "ignore" });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/healthz`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

  const render = (body, size, kind = "image", token = TOKEN) => fetch(`${base}/render`, {
    method: "POST", body, headers: { authorization: `Bearer ${token}`, "x-ltds-kind": kind, "x-ltds-expected-size": String(size) } });

  assert.equal((await render("abc", 3, "image", "x".repeat(40))).status, 401);
  const ok = await render("abc", 3);
  assert.equal(ok.headers.get("content-type"), "image/webp");
  assert.equal(await ok.text(), "RIFF0000WEBPimage");
  assert.deepEqual(await (await render("21", 2)).json(), { ok: false, exitCode: 21 });
  assert.deepEqual(await (await render("abc", 4)).json(), { ok: false, errorCode: "source_transfer_failed" }, "short body");
  assert.deepEqual(await (await render("abcde", 4)).json(), { ok: false, errorCode: "source_transfer_failed" }, "long body");
  assert.equal((await render("abc", 3, "video")).status, 400);
  const parallel = await Promise.all([render("aaa", 3), render("bbb", 3, "pdf"), render("ccc", 3)]);
  assert.deepEqual(await Promise.all(parallel.map((r) => r.text())), ["RIFF0000WEBPimage", "RIFF0000WEBPpdf", "RIFF0000WEBPimage"]);
  assert.equal(await (await render("env", 3)).text(), "RIFF0000WEBPclean", "render child never sees the token");
  const burst = await Promise.all(Array.from({ length: 8 }, () => render("aaa", 3)));
  assert.ok(burst.some((r) => r.status === 503), "excess waiting requests are refused, not left to time out");
  await Promise.all(burst.map((r) => r.arrayBuffer()));
  // Cleanup runs just after each reply is sent.
  let left = await readdir(root);
  for (let i = 0; i < 20 && left.length; i++) { await new Promise((r) => setTimeout(r, 50)); left = await readdir(root); }
  assert.deepEqual(left, [], "every job's workspace is removed");
});
