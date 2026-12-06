// Controls for idle-witness.mjs against local fake origins, on a shortened clock (min idle 0.5 s, hold 0.8 s,
// response 0.5 s): it must pass only a complete 200 followed by a long enough idle, and fail every other shape.
//   node --test k3s/runtime/smoke/idle-witness.test.mjs
import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { idleWitness, responseEnd } from "./idle-witness.mjs";

const T = { minIdleS: 0.5, holdS: 0.8, responseS: 0.5 };
const ok200 = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok";
async function origin(onRequest) {
  const timers = [];
  const srv = net.createServer((c) => {
    c.on("error", () => {});
    c.once("data", () => onRequest(c, (fn, ms) => timers.push(setTimeout(fn, ms))));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  return { port: srv.address().port, close: () => { timers.forEach(clearTimeout); srv.close(); } };
}
async function witness(onRequest) {
  const o = await origin(onRequest);
  try { return await idleWitness({ port: o.port, hostHeader: "h.test", ...T }); } finally { o.close(); }
}

test("complete 200, kept open past the hold: passes", async () => {
  assert.match(await witness((c) => c.write(ok200)), /still open after 0.8 s/);
});
test("complete chunked 200, closed after 0.6 s idle: passes", async () => {
  assert.match(await witness((c, later) => { c.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n0\r\n\r\n"); later(() => c.end(), 600); }), /closed after 0\.[6-9]\d s/);
});
test("no response at all: fails", async () => {
  await assert.rejects(witness(() => {}), /no complete response within 0.5 s/);
});
test("partial response (body short of Content-Length), left open: fails", async () => {
  await assert.rejects(witness((c) => c.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc")), /no complete response/);
});
test("headers only, then the origin closes: fails", async () => {
  await assert.rejects(witness((c) => c.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n")), /closed before a complete response/);
});
test("early close with nothing sent: fails", async () => {
  await assert.rejects(witness((c) => c.end()), /closed before a complete response/);
});
test("complete 503: fails", async () => {
  await assert.rejects(witness((c) => c.write("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")), /returned 503, want 200/);
});
test("complete 200 but idle close after 0.1 s (short idle): fails", async () => {
  await assert.rejects(witness((c, later) => { c.write(ok200); later(() => c.end(), 100); }), /closed after 0\.\d+ s idle, under 0.5 s/);
});
test("no framing (neither Content-Length nor chunked): fails", async () => {
  await assert.rejects(witness((c) => c.write("HTTP/1.1 200 OK\r\n\r\nok")), /neither Content-Length nor chunked/);
});
// Malformed framing must refuse, never certify a complete 200 (Hermes probe B901-79e764-main-idle-framing).
for (const [name, res, why] of [
  ["Content-Length: -1, no body", "HTTP/1.1 200 OK\r\nContent-Length: -1\r\n\r\n", /bad Content-Length/],
  ["Content-Length: 2x", "HTTP/1.1 200 OK\r\nContent-Length: 2x\r\n\r\nok", /bad Content-Length/],
  ["empty Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: \r\n\r\n", /bad Content-Length/],
  ["duplicate Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 0\r\n\r\nok", /duplicate content-length/],
  ["chunk terminator 0garbage", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0garbage\r\n\r\n", /bad chunk size line/],
  ["chunk size -1", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n-1\r\n\r\n", /bad chunk size line/],
  ["chunk data without CRLF", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nokXX0\r\n\r\n", /not followed by CRLF/],
  ["Transfer-Encoding: notchunked", "HTTP/1.1 200 OK\r\nTransfer-Encoding: notchunked\r\nContent-Length: 2\r\n\r\nok", /unsupported Transfer-Encoding/],
  ["Content-Length with chunked", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 2\r\n\r\n0\r\n\r\n", /both Content-Length/],
  ["header line without colon", "HTTP/1.1 200 OK\r\nContent-Length 2\r\n\r\nok", /malformed header line/],
  ["space before the colon", "HTTP/1.1 200 OK\r\nContent-Length : 2\r\n\r\nok", /malformed header line/],
  ["malformed trailer (not a field)", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n0\r\nnot-a-header\r\n\r\n", /malformed trailer line/],
]) test(`malformed framing (${name}), left open: fails`, async () => { await assert.rejects(witness((c) => c.write(res)), why); });

test("extra bytes in the same write as the response: fails (not idle)", async () => {
  await assert.rejects(witness((c) => c.write(ok200 + "X")), /1 bytes after the complete response/);
});
test("bytes after the response, 0.2 s later, then left open: fails (not idle)", async () => {
  await assert.rejects(witness((c, later) => { c.write(ok200); later(() => c.write("junk"), 200); }), /4 bytes after the complete response/);
});

test("responseEnd: incomplete chunked is not complete; complete chunked ends after the last CRLF", () => {
  const head = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n";
  assert.equal(responseEnd(Buffer.from(head)), -1);
  assert.equal(responseEnd(Buffer.from(head + "0\r\n")), -1);
  assert.equal(responseEnd(Buffer.from(head + "0\r\n\r\n")), (head + "0\r\n\r\n").length);
  assert.equal(responseEnd(Buffer.from(head + "0\r\nX-T: 1\r\n\r\n")), (head + "0\r\nX-T: 1\r\n\r\n").length);
});
