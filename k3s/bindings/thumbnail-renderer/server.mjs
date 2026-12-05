// HTTP front for the existing renderer image, replacing the Cloudflare
// Container's exec() calls with the same steps: exact-size source write,
// `node render-thumbnail.mjs`, bounded output read, workspace cleanup.
// One render at a time per pod, like the Durable Object's serial #tail.
// No bearer token: the NetworkPolicy admits only Ops pods, and the pod has no
// egress, like the Container's enableInternet=false.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, open } from "node:fs/promises";
import { randomUUID } from "node:crypto";

const PORT = Number(process.env.PORT || 8080);
const ROOT = process.env.RENDER_ROOT || "/tmp/ltds-renderer";
const SCRIPT = process.env.RENDER_SCRIPT || "/app/render-thumbnail.mjs";
const TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS || 300_000); // env only for the tests
const KILL_GRACE_MS = 2_000;
const MAX_OUTPUT_BYTES = 128 * 1024; // CONTAINER_RENDER_MAX_OUTPUT_BYTES
const KINDS = new Set(["image", "pdf"]);


// Bounded wait: past MAX_WAITING the caller gets 503 and its queue retries elsewhere.
const MAX_WAITING = 4;
let tail = Promise.resolve();
let waiting = 0;
const serial = (task) => {
  waiting++;
  const run = tail.then(() => { waiting--; return task(); }, () => { waiting--; return task(); });
  tail = run.catch(() => {});
  return run;
};


async function writeExact(request, path, expectedSize) {
  const file = await open(path, "wx", 0o600);
  let received = 0;
  try {
    for await (const chunk of request) {
      received += chunk.length;
      if (received > expectedSize) throw Object.assign(new Error("too large"), { code: "invalid_input" });
      await file.write(chunk);
    }
  } finally { await file.close(); }
  if (received !== expectedSize) throw Object.assign(new Error("size mismatch"), { code: "invalid_input" });
}

// Whether any process of group `pgid` still runs. Zombies (state Z) have exited and only await
// PID 1's reaping, so they don't count: without that, a missing reaper would stall the queue forever.
async function groupAlive(pgid) {
  for (const id of await readdir("/proc").catch(() => [])) {
    const stat = await readFile(`/proc/${id}/stat`, "utf8").catch(() => "");
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (pgrp === String(pgid) && state !== "Z") return true;
  }
  return false;
}

function run(args) {
  return new Promise((resolve) => {
    // The child parses untrusted media: give it only the variables it needs.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, VIPS_CONCURRENCY: process.env.VIPS_CONCURRENCY, MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX };
    // detached: the child leads its own process group, so the vips/poppler/ffmpeg tools it starts can be
    // stopped with it. Killing only the Node child left them running past the timeout and the cleanup.
    const child = spawn(process.execPath, [SCRIPT, ...args], { detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore"], env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) });
    const group = (signal) => { try { process.kill(-child.pid, signal); return true; } catch { return false; } }; // false: group gone
    let timedOut = false, grace;
    const timer = setTimeout(() => { timedOut = true; group("SIGTERM"); grace = setTimeout(() => group("SIGKILL"), KILL_GRACE_MS); }, TIMEOUT_MS);
    child.on("exit", async (code) => {
      clearTimeout(timer); clearTimeout(grace);
      // Reply, release the queue and clean up only once no process of this render still runs.
      while (group("SIGKILL") && await groupAlive(child.pid)) await new Promise((r) => setTimeout(r, 20));
      resolve(timedOut ? 124 : code ?? 1);
    });
    child.on("error", () => { clearTimeout(timer); resolve(1); });
  });
}

async function render(request, response) {
  const kind = request.headers["x-ltds-kind"];
  const expectedSize = Number(request.headers["x-ltds-expected-size"]);
  if (!KINDS.has(kind) || !Number.isSafeInteger(expectedSize) || expectedSize <= 0) return reply(response, 400, { ok: false, errorCode: "invalid_input" });
  const dir = `${ROOT}/${randomUUID()}`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const source = `${dir}/source.bin`, output = `${dir}/thumbnail.webp`;
    try { await writeExact(request, source, expectedSize); }
    catch { return reply(response, 200, { ok: false, errorCode: "source_transfer_failed" }); }
    const exitCode = await run([kind, source, output, String(expectedSize)]);
    if (exitCode !== 0) return reply(response, 200, { ok: false, exitCode });
    if ((await stat(output)).size > MAX_OUTPUT_BYTES) return reply(response, 200, { ok: false, errorCode: "invalid_output" });
    const bytes = await readFile(output);
    response.writeHead(200, { "content-type": "image/webp", "content-length": bytes.length });
    response.end(bytes);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function reply(response, status, body) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

const server = createServer((request, response) => {
  if (request.method === "GET" && request.url === "/healthz") return reply(response, 200, { ok: true });
  if (request.method !== "POST" || request.url !== "/render") return reply(response, 404, { ok: false });
  if (waiting >= MAX_WAITING) { request.resume(); return reply(response, 503, { ok: false, errorCode: "busy" }); }
  serial(() => render(request, response)).catch(() => { if (!response.headersSent) reply(response, 500, { ok: false, errorCode: "render_failed" }); });
});
// Queued requests wait unread behind a render of up to 300 s; Node's default 300 s request timeout would cut them off.
server.requestTimeout = 0;
server.listen(PORT);
