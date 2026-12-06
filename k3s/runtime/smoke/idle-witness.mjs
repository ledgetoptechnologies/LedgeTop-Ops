// Smoke witness for the keep-alive ordering: workerd must keep an idle connection open longer than cloudflared's
// keepAliveTimeout (4 s, check-origin-keepalive.py), so cloudflared always drops it first.
//
// One origin, one socket: send one keep-alive GET, require one complete successful response (status 200, framing by
// Content-Length or chunked, body read to its end), then time the idle socket with a monotonic clock from the moment
// the response is complete. Passes if the socket stays open MIN_IDLE_S or longer (closing later, or still open at
// HOLD_S). Fails on no response or an incomplete one within RESPONSE_S, a non-200, an early close or error, an idle
// close before MIN_IDLE_S, and any byte after the response (the socket was not idle). Both timers are cleared on
// every outcome. It shows workerd's idle close for this origin only; it does not exercise cloudflared's own
// connection reuse.
import net from "node:net";
import { performance } from "node:perf_hooks";

export const MIN_IDLE_S = 4.9; // workerd's close is 5 s; anything under 4.9 s leaves cloudflared's 4 s too little margin
export const HOLD_S = 6;
export const RESPONSE_S = 5;

// One header or trailer field line, "token: value" (RFC 9110 field syntax; no space before the colon, no obs-fold).
const FIELD = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([\x21-\x7e\x80-\xff](?:[ \t\x21-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff])?)?[ \t]*$/;
function field(line, what) {
  const m = FIELD.exec(line);
  if (!m) throw new Error(`malformed ${what} line: ${JSON.stringify(line.slice(0, 80))}`);
  return [m[1].toLowerCase(), m[2] ?? ""];
}

// The end of one complete HTTP/1.1 response in buf, or -1 if it is not complete yet. Throws on malformed framing.
export function responseEnd(buf) {
  const head = buf.indexOf("\r\n\r\n");
  if (head < 0) return -1;
  const lines = buf.subarray(0, head).toString("latin1").split("\r\n");
  const m = /^HTTP\/1\.1 (\d{3}) /.exec(lines[0] + " ");
  if (!m) throw new Error(`not an HTTP/1.1 status line: ${JSON.stringify(lines[0].slice(0, 80))}`);
  const h = {};
  for (const l of lines.slice(1)) {
    const [k, v] = field(l, "header");
    if (k in h && (k === "content-length" || k === "transfer-encoding")) throw new Error(`duplicate ${k}`);
    h[k] = v;
  }
  let at = head + 4;
  if ("transfer-encoding" in h) {
    if (h["transfer-encoding"].toLowerCase() !== "chunked") throw new Error(`unsupported Transfer-Encoding: ${h["transfer-encoding"]}`);
    if ("content-length" in h) throw new Error("both Content-Length and Transfer-Encoding");
    for (;;) {
      const eol = buf.indexOf("\r\n", at);
      if (eol < 0) return -1;
      const m = /^([0-9A-Fa-f]{1,8})(;[^\r\n]*)?$/.exec(buf.subarray(at, eol).toString("latin1"));
      if (!m) throw new Error("bad chunk size line");
      const size = parseInt(m[1], 16);
      if (size === 0) { // "0\r\n", then trailer fields ("name: value\r\n", each validated), then "\r\n"
        for (let t = eol + 2; ; ) {
          const e = buf.indexOf("\r\n", t);
          if (e < 0) return -1;
          if (e === t) return e + 2;
          field(buf.subarray(t, e).toString("latin1"), "trailer");
          t = e + 2;
        }
      }
      at = eol + 2 + size;
      if (at + 2 > buf.length) return -1;
      if (buf[at] !== 13 || buf[at + 1] !== 10) throw new Error("chunk data not followed by CRLF");
      at += 2;
    }
  }
  if (!("content-length" in h)) throw new Error("response has neither Content-Length nor chunked framing");
  if (!/^\d{1,15}$/.test(h["content-length"])) throw new Error(`bad Content-Length: ${JSON.stringify(h["content-length"].slice(0, 40))}`);
  const end = at + Number(h["content-length"]);
  return buf.length >= end ? end : -1;
}

export function idleWitness({ port, hostHeader, path = "/health", host = "127.0.0.1", minIdleS = MIN_IDLE_S, holdS = HOLD_S, responseS = RESPONSE_S }) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, host);
    let buf = Buffer.alloc(0), complete = 0, settled = false, idleTimer, responseTimer;
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(responseTimer); clearTimeout(idleTimer); s.destroy(); fn(); };
    responseTimer = setTimeout(() => finish(() => reject(new Error(`no complete response within ${responseS} s`))), responseS * 1000);
    s.on("connect", () => s.write(`GET ${path} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: keep-alive\r\n\r\n`));
    s.on("data", (d) => {
      if (complete) return finish(() => reject(new Error(`${d.length} bytes after the complete response: the socket was not idle`)));
      buf = Buffer.concat([buf, d]);
      let end;
      try { end = responseEnd(buf); } catch (e) { return finish(() => reject(e)); }
      if (end < 0) return;
      if (buf.length > end) return finish(() => reject(new Error(`${buf.length - end} bytes after the complete response: the socket was not idle`)));
      const status = Number(buf.subarray(9, 12).toString("latin1"));
      if (status !== 200) return finish(() => reject(new Error(`${path} returned ${status}, want 200`)));
      complete = performance.now();
      clearTimeout(responseTimer);
      idleTimer = setTimeout(() => finish(() => resolve(`complete 200, then still open after ${holdS} s idle (min ${minIdleS} s; one origin)`)), holdS * 1000);
    });
    s.on("close", () => {
      if (!complete) return finish(() => reject(new Error("connection closed before a complete response")));
      const idle = (performance.now() - complete) / 1000;
      finish(() => idle >= minIdleS ? resolve(`complete 200, then closed after ${idle.toFixed(2)} s idle (min ${minIdleS} s; one origin)`)
        : reject(new Error(`closed after ${idle.toFixed(2)} s idle, under ${minIdleS} s: cloudflared's 4 s keepAliveTimeout is no longer safely below it`)));
    });
    s.on("error", (e) => finish(() => reject(e)));
  });
}
