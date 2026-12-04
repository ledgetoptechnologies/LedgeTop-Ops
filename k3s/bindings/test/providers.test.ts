import test from "node:test";
import assert from "node:assert/strict";
import { EmailServiceRestSender, EmailSendError } from "../src/send-email.ts";
import { streamBinding } from "../src/stream.ts";
import { thumbnailRendererNamespace } from "../src/thumbnail-renderer.ts";

const fakeFetch = (handler: (url: string, init: any) => Response | Promise<Response>) =>
  (async (url: any, init: any) => handler(String(url), init)) as unknown as typeof fetch;

test("send_email: Ops' structured message maps to the Email Sending REST body", async () => {
  let seen: any;
  const sender = new EmailServiceRestSender({ accountId: "acct", apiToken: "tok", allowedSenders: ["delivery@ledgetopdroneservices.com"],
    fetch: fakeFetch((url, init) => { seen = { url, init }; return Response.json({ success: true, errors: [], result: { message_id: "m-1" } }); }) });
  // Exactly the object apps/operations/src/worker/mailer.ts builds.
  const result = await sender.send({ to: "a@example.com", from: { email: "delivery@ledgetopdroneservices.com", name: "Ledge Top" }, subject: "Hi", text: "t", html: "<p>t</p>" });
  assert.equal(result.messageId, "m-1");
  assert.equal(seen.url, "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send");
  assert.equal(seen.init.headers.Authorization, "Bearer tok");
  assert.deepEqual(JSON.parse(seen.init.body), { from: { address: "delivery@ledgetopdroneservices.com", name: "Ledge Top" }, to: ["a@example.com"], subject: "Hi", text: "t", html: "<p>t</p>" });
});

test("send_email: rejection, provider error and unknown sender all throw (mailer marks delivery uncertain)", async () => {
  const make = (r: () => Response) => new EmailServiceRestSender({ accountId: "a", apiToken: "t", allowedSenders: ["d@x.com"], fetch: fakeFetch(r) });
  const msg = { to: "a@b.com", from: { email: "d@x.com" }, subject: "s", text: "t" };
  await assert.rejects(make(() => Response.json({ success: false, errors: [{ code: 10205 }] }, { status: 400 })).send(msg),
    (e: any) => e instanceof EmailSendError && e.code === 10205 && e.status === 400);
  await assert.rejects(make(() => new Response("bad gateway", { status: 502 })).send(msg), EmailSendError);
  await assert.rejects(make(() => Response.json({ success: true })).send({ ...msg, from: { email: "other@x.com" } }), /not allowed/);
  await assert.rejects(make(() => Response.json({ success: true })).send({ raw: "x" } as any), /structured/);
});

test("Stream: video(uid).generateToken() mints through the REST API", async () => {
  let url = "";
  const stream = streamBinding({ accountId: "acct", apiToken: "tok", fetch: fakeFetch((u) => { url = u; return Response.json({ success: true, result: { token: "signed" } }); }) });
  assert.equal(await stream.video("uid/1").generateToken(), "signed");
  assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/acct/stream/uid%2F1/token");
  const broken = streamBinding({ accountId: "a", apiToken: "t", fetch: fakeFetch(() => new Response("no", { status: 403 })) });
  await assert.rejects(broken.video("x").generateToken(), /HTTP 403/);
});

test("thumbnail renderer namespace: same call shape, result and error codes as the Container", async () => {
  const webp = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 69, 66, 80]);
  const checks = {
    validateRequest: (r: any) => { if (r.kind !== "image" && r.kind !== "pdf") throw Object.assign(new Error("kind"), { code: "invalid_request" }); },
    validWebp: (b: Uint8Array) => b.length === webp.length,
  };
  const replies: Array<() => Response> = [
    () => new Response(webp, { headers: { "content-type": "image/webp" } }),
    () => Response.json({ ok: false, exitCode: 21 }),
    () => Response.json({ ok: false, exitCode: 124 }),
    () => Response.json({ ok: false, errorCode: "source_transfer_failed" }),
    () => new Response(new Uint8Array(3), { headers: { "content-type": "image/webp" } }),
  ];
  let seen: any;
  const ns = thumbnailRendererNamespace({ url: "http://thumbnail-renderer.ltds-ops", token: "tok", checks,
    fetch: fakeFetch((url, init) => { seen = { url, init }; return replies.shift()!(); }) });
  const stub = ns.get(ns.idFromName("ltds-thumbnails-2"));
  const src = () => new Blob([new Uint8Array(5)]).stream();
  const ok: any = await stub.renderThumbnail(src(), { kind: "image", expectedSize: 5 });
  assert.equal(ok.ok, true); assert.deepEqual(new Uint8Array(ok.bytes), webp);
  assert.equal(seen.url, "http://thumbnail-renderer.ltds-ops/render");
  assert.equal(seen.init.headers["x-ltds-expected-size"], "5");
  assert.deepEqual(await stub.renderThumbnail(src(), { kind: "image", expectedSize: 5 }), { ok: false, errorCode: "pixel_limit_exceeded", message: "Private thumbnail renderer rejected the source" });
  assert.deepEqual(await stub.renderThumbnail(src(), { kind: "pdf", expectedSize: 5 }), { ok: false, errorCode: "render_timeout", message: "Private thumbnail rendering timed out" });
  assert.equal(((await stub.renderThumbnail(src(), { kind: "image", expectedSize: 5 })) as any).message, "Container source transfer failed");
  assert.equal(((await stub.renderThumbnail(src(), { kind: "image", expectedSize: 5 })) as any).errorCode, "invalid_output");
  await assert.rejects(stub.renderThumbnail(src(), { kind: "video", expectedSize: 5 }), /kind/);
});
