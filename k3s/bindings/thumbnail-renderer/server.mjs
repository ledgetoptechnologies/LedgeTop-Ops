// HTTP front for the existing renderer image, replacing the Cloudflare
// Container's exec() calls with the same steps: exact-size source write,
// `node render-thumbnail.mjs`, bounded output read, workspace cleanup.
// One render at a time per pod, like the Durable Object's serial #tail.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, stat, open } from "node:fs/promises";
import { randomUUID, timingSafeEqual } from "node:crypto";

const PORT = Number(process.env.PORT || 8080);
const ROOT = process.env.RENDER_ROOT || "/tmp/ltds-renderer";
const SCRIPT = process.env.RENDER_SCRIPT || "/app/render-thumbnail.mjs";
const TOKEN = process.env.RENDERER_TOKEN || "";
const TIMEOUT_MS = 300_000;
const MAX_OUTPUT_BYTES = 128 * 1024; // CONTAINER_RENDER_MAX_OUTPUT_BYTES
const KINDS = new Set(["image", "pdf"]);

if (TOKEN.length < 32) { console.error("RENDERER_TOKEN must be set (32+ chars)"); process.exit(1); }

let tail = Promise.resolve();
const serial = (task) => { const run = tail.then(task, task); tail = run.catch(() => {}); return run; };

function authorized(header) {
  const expected = Buffer.from(`Bearer ${TOKEN}`);
  const given = Buffer.from(header || "");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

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

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { stdio: ["ignore", "ignore", "ignore"] });
    const timer = setTimeout(() => child.kill("SIGKILL"), TIMEOUT_MS);
    child.on("exit", (code, signal) => { clearTimeout(timer); resolve(signal === "SIGKILL" ? 124 : code ?? 1); });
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

createServer((request, response) => {
  if (request.method === "GET" && request.url === "/healthz") return reply(response, 200, { ok: true });
  if (request.method !== "POST" || request.url !== "/render") return reply(response, 404, { ok: false });
  if (!authorized(request.headers.authorization)) { request.resume(); return reply(response, 401, { ok: false }); }
  serial(() => render(request, response)).catch(() => { if (!response.headersSent) reply(response, 500, { ok: false, errorCode: "render_failed" }); });
}).listen(PORT);
