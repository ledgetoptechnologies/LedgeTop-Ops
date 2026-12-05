import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { S3Bucket, S3ObjectBody, signV4 } from "../src/r2-s3.ts";

test("SigV4 matches the AWS get-vanilla test vector", async () => {
  const headers = new Headers();
  const url = new URL("https://example.amazonaws.com/");
  await signV4("GET", url, headers, createHash("sha256").update("").digest("hex"),
    { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "service" },
    new Date(Date.UTC(2015, 7, 30, 12, 36, 0)));
  assert.equal(headers.get("authorization"),
    "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
});

/** Just enough S3 to exercise the adapter: objects, conditions, ranges, ListObjectsV2, multipart. */
function fakeS3() {
  const objects = new Map<string, { body: Uint8Array; etag: string; modified: Date; headers: Record<string, string> }>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array>; headers: Record<string, string> }>();
  const requests: Array<{ method: string; url: URL; headers: Headers }> = [];
  const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");
  const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const objHeaders = (o: any) => ({ etag: `"${o.etag}"`, "last-modified": o.modified.toUTCString(), "content-length": String(o.body.length), ...o.headers });
  const fetcher = (async (input: any, init: any) => {
    const url = new URL(String(input)); const method = init.method; const headers = new Headers(init.headers);
    requests.push({ method, url, headers });
    assert.match(headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request/);
    const [, bucket, ...rest] = url.pathname.split("/");
    assert.equal(bucket, "client-data");
    const key = rest.map(decodeURIComponent).join("/");
    const q = url.searchParams; const o = objects.get(key);
    const body = init.body ? new Uint8Array(init.body) : new Uint8Array();
    const failsCondition = () => {
      const match = headers.get("if-match"), none = headers.get("if-none-match");
      if (match && (!o || match !== `"${o.etag}"`)) return true;
      if (none === "*" && o) return true;
      if (none && none !== "*" && o && none === `"${o.etag}"`) return true;
      return false;
    };
    if (method === "GET" && !key) {
      const prefix = q.get("prefix") ?? "", delimiter = q.get("delimiter"), max = Number(q.get("max-keys"));
      const after = q.get("continuation-token") ?? "";
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
      const prefixes = new Set<string>(); const listed: string[] = [];
      for (const k of keys) {
        const cut = delimiter ? k.indexOf(delimiter, prefix.length) : -1;
        if (cut >= 0) prefixes.add(k.slice(0, cut + 1)); else listed.push(k);
      }
      const page = listed.slice(0, max), truncated = listed.length > max;
      return new Response(`<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${xmlEscape(page.at(-1)!)}</NextContinuationToken>` : ""}${page.map((k) => {
        const x = objects.get(k)!; return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${x.modified.toISOString()}</LastModified><ETag>&quot;${x.etag}&quot;</ETag><Size>${x.body.length}</Size></Contents>`;
      }).join("")}${[...prefixes].map((p) => `<CommonPrefixes><Prefix>${xmlEscape(p)}</Prefix></CommonPrefixes>`).join("")}</ListBucketResult>`);
    }
    if (method === "POST" && q.has("uploads")) {
      const id = `u${uploads.size + 1}`;
      uploads.set(id, { key, parts: new Map(), headers: Object.fromEntries([...headers].filter(([h]) => h.startsWith("x-amz-meta-") || h === "content-type")) });
      return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (q.has("uploadId")) {
      const up = uploads.get(q.get("uploadId")!);
      if (!up) return new Response("<Error><Code>NoSuchUpload</Code></Error>", { status: 404 });
      if (method === "PUT") { up.parts.set(Number(q.get("partNumber")), body); return new Response(null, { headers: { etag: `"${md5(body)}"` } }); }
      if (method === "DELETE") { uploads.delete(q.get("uploadId")!); return new Response(null, { status: 204 }); }
      const order = [...new TextDecoder().decode(body).matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"([^"]+)"/g)];
      if (order.some(([, n, e]) => md5(up.parts.get(Number(n)) ?? new Uint8Array()) !== e)) return new Response("<Error><Code>InvalidPart</Code></Error>");
      const joined = new Uint8Array(order.reduce((t, [, n]) => t + up.parts.get(Number(n))!.length, 0));
      let at = 0; for (const [, n] of order) { joined.set(up.parts.get(Number(n))!, at); at += up.parts.get(Number(n))!.length; }
      objects.set(up.key, { body: joined, etag: `${md5(joined)}-${order.length}`, modified: new Date(), headers: up.headers });
      uploads.delete(q.get("uploadId")!);
      return new Response("<CompleteMultipartUploadResult/>");
    }
    if (method === "PUT") {
      if (failsCondition()) return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
      const sum = headers.get("x-amz-checksum-sha256");
      if (sum && sum !== createHash("sha256").update(body).digest("base64")) return new Response("<Error><Code>BadDigest</Code></Error>", { status: 400 });
      const meta = Object.fromEntries([...headers].filter(([h]) => h.startsWith("x-amz-meta-") || ["content-type", "cache-control", "content-disposition"].includes(h)));
      if (sum) meta["x-amz-checksum-sha256"] = sum;
      objects.set(key, { body, etag: md5(body), modified: new Date(Math.floor(Date.now() / 1000) * 1000), headers: meta });
      return new Response(null, { headers: { etag: `"${md5(body)}"` } });
    }
    if (method === "DELETE") { objects.delete(key); return new Response(null, { status: 204 }); }
    if (!o) return new Response(method === "HEAD" ? null : "<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
    if (method === "HEAD") return new Response(null, { headers: objHeaders(o) });
    if (failsCondition()) return new Response(null, { status: 412 });
    const range = /bytes=(\d*)-(\d*)/.exec(headers.get("range") ?? "");
    if (range) {
      const start = range[1] === "" ? o.body.length - Number(range[2]) : Number(range[1]);
      const end = range[1] === "" || range[2] === "" ? o.body.length - 1 : Number(range[2]);
      return new Response(o.body.slice(start, end + 1), { status: 206, headers: { ...objHeaders(o), "content-length": String(end - start + 1), "content-range": `bytes ${start}-${end}/${o.body.length}` } });
    }
    return new Response(o.body as BodyInit, { headers: objHeaders(o) });
  }) as unknown as typeof fetch;
  return { fetcher, objects, uploads, requests };
}

const bucket = (fetcher: typeof fetch) =>
  new S3Bucket({ endpoint: "https://acct.r2.cloudflarestorage.com", bucket: "client-data", accessKeyId: "AK", secretAccessKey: "SK", fetch: fetcher });

test("put/head/get with metadata, checksum, ranges and conditional reads", async () => {
  const s3 = fakeS3(); const b = bucket(s3.fetcher);
  const sha = createHash("sha256").update("hello world").digest();
  const put = await b.put("jobs/a b/ü.txt", "hello world", { httpMetadata: { contentType: "text/plain" }, customMetadata: { source: "ops" }, sha256: sha.toString("hex") });
  assert.equal(put!.size, 11);
  assert.equal(put!.httpMetadata.contentType, "text/plain");
  assert.deepEqual(put!.customMetadata, { source: "ops" });
  assert.equal(put!.httpEtag, `"${put!.etag}"`);
  assert.deepEqual(new Uint8Array(put!.checksums.sha256), new Uint8Array(sha));
  assert.match(put!.version, /^s3:[0-9a-f]{32}:\d+$/, "synthesized version (see CUTOVER GATE in r2-s3.ts)");
  assert.equal(s3.requests[0].url.pathname, "/client-data/jobs/a%20b/%C3%BC.txt");

  const full = await b.get("jobs/a b/ü.txt") as S3ObjectBody;
  assert.equal(await full.text(), "hello world");
  assert.equal(full.version, put!.version, "version is stable between put and get");
  const ranged = await b.get("jobs/a b/ü.txt", { range: { offset: 6, length: 5 } }) as S3ObjectBody;
  assert.equal(await ranged.text(), "world");
  assert.deepEqual(ranged.range, { offset: 6, length: 5 });
  assert.equal(ranged.size, 11);
  assert.equal(await (await b.get("jobs/a b/ü.txt", { range: { suffix: 3 } }) as S3ObjectBody).text(), "rld");

  const matched = await b.get("jobs/a b/ü.txt", { onlyIf: { etagMatches: put!.etag } });
  assert.ok(matched instanceof S3ObjectBody);
  const unmatched = await b.get("jobs/a b/ü.txt", { onlyIf: { etagMatches: "0".repeat(32) } });
  assert.ok(unmatched && !(unmatched instanceof S3ObjectBody), "failed condition returns metadata without a body, as R2 does");
  assert.equal(await b.get("missing"), null);
  assert.equal(await b.head("missing"), null);
  const out = new Headers(); full.writeHttpMetadata(out);
  assert.equal(out.get("content-type"), "text/plain");
});

test("conditional put: If-None-Match * and If-Match return null when they fail", async () => {
  const s3 = fakeS3(); const b = bucket(s3.fetcher);
  assert.ok(await b.put("k", "one", { onlyIf: new Headers({ "If-None-Match": "*" }) }));
  assert.equal(await b.put("k", "two", { onlyIf: new Headers({ "If-None-Match": "*" }) }), null);
  const current = (await b.head("k"))!;
  assert.equal(await b.put("k", "three", { onlyIf: new Headers({ "If-Match": `"${"f".repeat(32)}"` }) }), null);
  assert.ok(await b.put("k", "three", { onlyIf: new Headers({ "If-Match": current.httpEtag }) }));
  await assert.rejects(b.put("k", "x", { sha256: "00".repeat(32) }), /BadDigest/);
  await assert.rejects(b.put("a/../b", "x"), /not addressable/);
});

test("list pages with cursor, delimiter and include; delete single and many", async () => {
  const s3 = fakeS3(); const b = bucket(s3.fetcher);
  for (const k of ["p/1", "p/2", "p/3", "p/sub/4", "q/5"]) await b.put(k, k, { customMetadata: { k } });
  const first = await b.list({ prefix: "p/", delimiter: "/", limit: 2 });
  assert.deepEqual(first.objects.map((o) => o.key), ["p/1", "p/2"]);
  assert.equal(first.truncated, true);
  assert.deepEqual(first.delimitedPrefixes, ["p/sub/"]);
  const second = await b.list({ prefix: "p/", delimiter: "/", limit: 2, cursor: first.cursor });
  assert.deepEqual(second.objects.map((o) => o.key), ["p/3"]);
  assert.equal(second.truncated, false);
  assert.equal(second.cursor, undefined);
  const withMeta = await b.list({ prefix: "q/", include: ["customMetadata"] });
  assert.deepEqual(withMeta.objects[0].customMetadata, { k: "q/5" });
  const listed = (await b.list({ prefix: "q/" })).objects[0], headed = (await b.head("q/5"))!;
  assert.equal(listed.version, headed.version, "list and head agree on the synthesized version");
  await b.delete("q/5"); await b.delete(["p/1", "p/2"]);
  assert.deepEqual([...s3.objects.keys()].sort(), ["p/3", "p/sub/4"]);
});

test("multipart: create, upload parts out of order, resume by id, complete; abort", async () => {
  const s3 = fakeS3(); const b = bucket(s3.fetcher);
  const upload = await b.createMultipartUpload("zips/big.zip", { httpMetadata: { contentType: "application/zip" }, customMetadata: { job: "j1" } });
  const p2 = await upload.uploadPart(2, new TextEncoder().encode("world"));
  const resumed = b.resumeMultipartUpload("zips/big.zip", upload.uploadId);
  const p1 = await resumed.uploadPart(1, "hello ");
  const done = await resumed.complete([p2, p1]);
  assert.equal(done.size, 11);
  assert.equal(done.customMetadata.job, "j1");
  assert.equal(await (await b.get("zips/big.zip") as S3ObjectBody).text(), "hello world");
  const bad = await b.createMultipartUpload("zips/bad.zip");
  await bad.uploadPart(1, "x");
  await assert.rejects(bad.complete([{ partNumber: 1, etag: "0".repeat(32) }]), /InvalidPart/);
  await bad.abort();
  assert.equal(s3.uploads.size, 0);
});

test("custom metadata keeps camelCase keys and non-ASCII values, for new and binding-written objects", async () => {
  const s3 = fakeS3(); const b = bucket(s3.fetcher);
  await b.put("a", "x", { customMetadata: { ltdsDropboxImportItem: "id:1", someNewKey: "v", fileName: "Überflug 北.jpg" } });
  const head = (await b.head("a"))!;
  assert.deepEqual(head.customMetadata, { ltdsDropboxImportItem: "id:1", someNewKey: "v", fileName: "Überflug 北.jpg" });
  // An object written by the R2 binding before cutover: lowercased names, no key-case header.
  s3.objects.set("legacy", { body: new Uint8Array(1), etag: "e", modified: new Date(), headers: { "x-amz-meta-thumbnailprovider": "truenas", "x-amz-meta-sourceetag": "abc", "x-amz-meta-other": "o" } });
  assert.deepEqual((await b.head("legacy"))!.customMetadata, { thumbnailProvider: "truenas", sourceEtag: "abc", other: "o" });
  await assert.rejects(b.put("bad", "x", { customMetadata: { "ltds-key-case": "x" } }), /Unsupported/);
});
