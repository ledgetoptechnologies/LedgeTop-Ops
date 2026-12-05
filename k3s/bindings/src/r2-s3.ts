/**
 * R2Bucket binding shape over the S3-compatible API (phase 1: still R2,
 * endpoint https://<account>.r2.cloudflarestorage.com; phase 2: the NAS).
 * Covers what Ops and Client call: head, get (range, onlyIf), put (metadata,
 * onlyIf, sha256/md5), delete, list (prefix, delimiter, cursor, include),
 * multipart create/resume/uploadPart/complete/abort.
 *
 * CUTOVER GATE, `object.version`: the binding returns an R2 version id that
 * Ops stores in D1 and compares later (r2-crud.ts and others). S3 GET/HEAD
 * return x-amz-version-id only if the provider sends it. Otherwise version is
 * synthesized as "s3:<etag>:<last-modified seconds>", which will NOT equal stored
 * binding versions. Confirm on staging before any cutover.
 */

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const sha256 = async (data: string | Uint8Array | ArrayBuffer) =>
  crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : (data as BufferSource));
async function hmac(key: string | ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Sorted, RFC 3986-encoded query; request() sends exactly this string so it matches the signature. */
export const canonicalQuery = (entries: Array<[string, string]>) =>
  entries.map(([k, v]) => [rfc3986(k), rfc3986(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join("&");

export interface SigV4Credentials { accessKeyId: string; secretAccessKey: string; region: string; service: string }

/** AWS Signature V4 for a request whose URL path is already encoded. Mutates `headers`. */
export async function signV4(method: string, url: URL, headers: Headers, payloadHash: string, creds: SigV4Credentials, date: Date): Promise<void> {
  const amzDate = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  headers.set("x-amz-date", amzDate);
  headers.set("host", url.host);
  const names = [...headers.keys()].map((h) => h.toLowerCase()).sort();
  const canonicalHeaders = names.map((h) => `${h}:${headers.get(h)!.trim().replace(/\s+/g, " ")}\n`).join("");
  const query = canonicalQuery([...url.searchParams]);
  const signedHeaders = names.join(";");
  const canonical = [method, url.pathname, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${day}/${creds.region}/${creds.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(await sha256(canonical))].join("\n");
  let key: ArrayBuffer = await hmac(`AWS4${creds.secretAccessKey}`, day);
  for (const part of [creds.region, creds.service, "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, toSign));
  headers.set("authorization", `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`);
  headers.delete("host"); // fetch sets Host itself; it is still covered by the signature
}

// --- minimal XML reading for ListObjectsV2 / multipart responses --------------
const unxml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
const tag = (xml: string, name: string) => { const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml); return m ? unxml(m[1]) : undefined; };
const blocks = (xml: string, name: string) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map((m) => m[1]);
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * S3 metadata names are case-insensitive and come back lowercased, but the
 * Workers read camelCase keys (customMetadata.ltdsDropboxImportItem, ...).
 * Objects written here carry their exact key names in x-amz-meta-ltds-key-case;
 * objects written earlier by the binding are restored from the keys the
 * Workers use today (grep of apps/operations and apps/client, 2026-12-04).
 * Non-ASCII values are RFC 2047 encoded, since HTTP headers cannot carry them raw.
 * Gate: confirm how R2's S3 API returns binding-written metadata on staging.
 */
export const KNOWN_METADATA_KEYS = [
  "attachmentId", "browserUploadSession", "ltdsCrudOperationId", "ltdsCrudSourceEtag", "ltdsDropboxImportItem",
  "ltdsMoveSourceEtag", "ltdsMoveSourceKey", "ltdsMoveTargetKey", "ltdsMovedSourceEtag", "ltdsMovedSourceProviderVersion",
  "rendererProfile", "replacementRecoveryId", "replacementRecoveryRestore", "retentionDays", "sourceEtag", "thumbnailProvider",
];
const KEY_CASE_HEADER = "x-amz-meta-ltds-key-case";
const utf8b64 = (s: string) => btoa(String.fromCharCode(...enc.encode(s)));
const encodeMetaValue = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${utf8b64(v)}?=`);
const decodeMetaValue = (v: string) => {
  const m = /^=\?UTF-8\?B\?([A-Za-z0-9+/=]*)\?=$/i.exec(v);
  return m ? new TextDecoder().decode(Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0))) : v;
};

function readCustomMetadata(headers: Headers): Record<string, string> {
  const names = new Map(KNOWN_METADATA_KEYS.map((k) => [k.toLowerCase(), k]));
  for (const k of (headers.get(KEY_CASE_HEADER) ?? "").split(",").filter(Boolean).map(decodeURIComponent)) names.set(k.toLowerCase(), k);
  const out: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (!name.startsWith("x-amz-meta-") || name === KEY_CASE_HEADER) continue;
    const lower = name.slice(11);
    out[names.get(lower) ?? lower] = decodeMetaValue(value);
  }
  return out;
}

function writeCustomMetadata(meta: Record<string, string>, headers: Headers): void {
  const keys = Object.keys(meta);
  for (const k of keys) {
    if (k.toLowerCase() === "ltds-key-case" || !/^[A-Za-z0-9_-]+$/.test(k)) throw new Error(`Unsupported custom metadata key: ${k}`);
    headers.set(`x-amz-meta-${k}`, encodeMetaValue(String(meta[k])));
  }
  if (keys.some((k) => k !== k.toLowerCase())) headers.set(KEY_CASE_HEADER, keys.map(encodeURIComponent).join(","));
}

const HTTP_METADATA: Array<[string, string]> = [
  ["contentType", "content-type"], ["contentLanguage", "content-language"], ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"], ["cacheControl", "cache-control"], ["cacheExpiry", "expires"],
];

export class S3Object {
  key: string; version: string; size: number; etag: string; httpEtag: string; uploaded: Date;
  httpMetadata: Record<string, any>; customMetadata: Record<string, string>; checksums: Record<string, ArrayBuffer>;
  storageClass = "Standard"; range?: { offset: number; length: number };

  constructor(key: string, headers: Headers, size?: number) {
    this.key = key;
    this.httpEtag = headers.get("etag") ?? '""';
    this.etag = this.httpEtag.replace(/^W\//, "").replace(/^"|"$/g, "");
    const modified = headers.get("last-modified");
    this.uploaded = modified ? new Date(modified) : new Date();
    this.version = headers.get("x-amz-version-id") ?? `s3:${this.etag}:${Math.floor(this.uploaded.getTime() / 1000)}`;
    const contentRange = /bytes (\d+)-(\d+)\/(\d+)/.exec(headers.get("content-range") ?? "");
    this.size = contentRange ? Number(contentRange[3]) : size ?? Number(headers.get("content-length") ?? 0);
    if (contentRange) this.range = { offset: Number(contentRange[1]), length: Number(contentRange[2]) - Number(contentRange[1]) + 1 };
    this.httpMetadata = {};
    for (const [field, header] of HTTP_METADATA) {
      const value = headers.get(header);
      if (value !== null) this.httpMetadata[field] = field === "cacheExpiry" ? new Date(value) : value;
    }
    this.customMetadata = readCustomMetadata(headers);
    this.checksums = {};
    const sum = headers.get("x-amz-checksum-sha256");
    if (sum) this.checksums.sha256 = Uint8Array.from(atob(sum), (c) => c.charCodeAt(0)).buffer;
  }

  writeHttpMetadata(headers: Headers): void {
    for (const [field, header] of HTTP_METADATA) {
      const value = this.httpMetadata[field];
      if (value !== undefined) headers.set(header, value instanceof Date ? value.toUTCString() : value);
    }
  }
}

export class S3ObjectBody extends S3Object {
  response: Response;
  constructor(key: string, response: Response) { super(key, response.headers); this.response = response; }
  get body() { return this.response.body!; }
  get bodyUsed() { return this.response.bodyUsed; }
  arrayBuffer() { return this.response.arrayBuffer(); }
  text() { return this.response.text(); }
  json<T>() { return this.response.json() as Promise<T>; }
  blob() { return this.response.blob(); }
}

type Conditional = Headers | { etagMatches?: string; etagDoesNotMatch?: string; uploadedBefore?: Date; uploadedAfter?: Date };
type Range = Headers | { offset: number; length?: number } | { offset?: number; length: number } | { suffix: number };

function conditionHeaders(onlyIf: Conditional | undefined, headers: Headers) {
  if (!onlyIf) return;
  if (onlyIf instanceof Headers) { for (const [k, v] of onlyIf) headers.set(k, v); return; }
  const quote = (etag: string) => (etag === "*" || etag.startsWith('"') ? etag : `"${etag}"`);
  if (onlyIf.etagMatches) headers.set("if-match", quote(onlyIf.etagMatches));
  if (onlyIf.etagDoesNotMatch) headers.set("if-none-match", quote(onlyIf.etagDoesNotMatch));
  if (onlyIf.uploadedBefore) headers.set("if-unmodified-since", onlyIf.uploadedBefore.toUTCString());
  if (onlyIf.uploadedAfter) headers.set("if-modified-since", onlyIf.uploadedAfter.toUTCString());
}

function rangeHeader(range: Range | undefined): string | null {
  if (!range) return null;
  if (range instanceof Headers) return range.get("range");
  if ("suffix" in range) return `bytes=-${range.suffix}`;
  const offset = range.offset ?? 0;
  return range.length === undefined ? `bytes=${offset}-` : `bytes=${offset}-${offset + range.length - 1}`;
}

async function bodyBytes(value: unknown): Promise<Uint8Array> {
  if (value === null || value === undefined) return new Uint8Array();
  if (typeof value === "string") return enc.encode(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  // shortcut: streams and blobs are buffered because S3 needs a known length; switch to aws-chunked if object sizes outgrow pod memory.
  return new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
}

const toBuffer = async (value: string | ArrayBuffer | ArrayBufferView): Promise<ArrayBuffer> =>
  typeof value === "string" ? Uint8Array.from(value.match(/../g)!.map((h) => parseInt(h, 16))).buffer
    : value instanceof ArrayBuffer ? value : (value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer);

/** Records file events for writes made through this adapter (see object-events.ts). */
export interface ObjectEventSink {
  put(bucket: string, key: string, etag: string, size: number, uploaded: Date, action?: string): Promise<unknown>;
  delete(bucket: string, key: string, action?: string): Promise<unknown>;
}

export class S3Bucket {
  endpoint: URL; bucket: string; creds: SigV4Credentials; fetcher: typeof fetch; events?: ObjectEventSink;
  constructor(options: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region?: string; fetch?: typeof fetch; events?: ObjectEventSink }) {
    this.events = options.events;
    this.endpoint = new URL(options.endpoint);
    this.bucket = options.bucket;
    this.creds = { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey, region: options.region ?? "auto", service: "s3" };
    this.fetcher = options.fetch ?? fetch;
  }

  async request(method: string, key: string | null, init: { query?: Record<string, string>; headers?: Headers; body?: Uint8Array } = {}): Promise<Response> {
    // WHATWG URL parsing (used by fetch) collapses "." and ".." segments even when percent-encoded.
    const segment = (s: string) => { if (s === "." || s === "..") throw new Error("R2/S3 keys with . or .. path segments are not addressable over HTTP"); return rfc3986(s); };
    const path = `/${rfc3986(this.bucket)}${key === null ? "" : `/${key.split("/").map(segment).join("/")}`}`;
    const url = new URL(path, this.endpoint);
    url.search = canonicalQuery(Object.entries(init.query ?? {}));
    const headers = init.headers ?? new Headers();
    const payloadHash = init.body ? hex(await sha256(init.body)) : hex(await sha256(""));
    headers.set("x-amz-content-sha256", payloadHash);
    await signV4(method, url, headers, payloadHash, this.creds, new Date());
    return this.fetcher(url, { method, headers, body: init.body && method !== "GET" && method !== "HEAD" ? (init.body as BodyInit) : undefined });
  }

  /** The storage write already succeeded; a lost event is recovered by the bucket scanner, so never fail the caller. */
  async emit(record: () => Promise<unknown>): Promise<void> {
    if (!this.events) return;
    try { await record(); } catch {
      console.error(JSON.stringify({ event: "k3s.r2.file_event_deferred", bucket: this.bucket }));
    }
  }

  async fail(response: Response, what: string): Promise<never> {
    const code = tag(await response.text().catch(() => ""), "Code");
    throw new Error(`R2/S3 ${what} failed: HTTP ${response.status}${code ? ` ${code}` : ""}`);
  }

  async head(key: string): Promise<S3Object | null> {
    const response = await this.request("HEAD", key);
    if (response.status === 404) return null;
    if (!response.ok) return this.fail(response, "head");
    return new S3Object(key, response.headers);
  }

  /** null when missing; metadata without a body when onlyIf fails (as R2 does). */
  async get(key: string, options: { onlyIf?: Conditional; range?: Range } = {}): Promise<S3ObjectBody | S3Object | null> {
    const headers = new Headers();
    conditionHeaders(options.onlyIf, headers);
    const range = rangeHeader(options.range);
    if (range) headers.set("range", range);
    const response = await this.request("GET", key, { headers });
    if (response.status === 404) return null;
    if (response.status === 412 || response.status === 304) { await response.body?.cancel(); return this.head(key); }
    if (!response.ok) return this.fail(response, "get");
    return new S3ObjectBody(key, response);
  }

  /** Returns null when onlyIf fails, as R2 does. */
  async put(key: string, value: unknown, options: {
    httpMetadata?: Record<string, any> | Headers; customMetadata?: Record<string, string>; onlyIf?: Conditional;
    sha256?: string | ArrayBuffer | ArrayBufferView; md5?: string | ArrayBuffer | ArrayBufferView;
  } = {}): Promise<S3Object | null> {
    const body = await bodyBytes(value);
    const headers = this.metadataHeaders(options);
    conditionHeaders(options.onlyIf, headers);
    if (options.sha256) headers.set("x-amz-checksum-sha256", b64(await toBuffer(options.sha256)));
    if (options.md5) headers.set("content-md5", b64(await toBuffer(options.md5)));
    const response = await this.request("PUT", key, { headers, body });
    if (response.status === 412) return null;
    if (!response.ok) return this.fail(response, "put");
    const head = await this.head(key);
    // A newer concurrent write can win the race to HEAD; report what we wrote.
    const written = head && head.httpEtag === response.headers.get("etag") ? head : new S3Object(key, response.headers, body.byteLength);
    await this.emit(() => this.events!.put(this.bucket, key, written.etag, written.size, written.uploaded, "PutObject"));
    return written;
  }

  metadataHeaders(options: { httpMetadata?: Record<string, any> | Headers; customMetadata?: Record<string, string> }): Headers {
    const headers = new Headers();
    const meta = options.httpMetadata;
    if (meta instanceof Headers) { for (const [, header] of HTTP_METADATA) { const v = meta.get(header); if (v !== null) headers.set(header, v); } }
    else if (meta) for (const [field, header] of HTTP_METADATA) {
      const v = meta[field];
      if (v !== undefined) headers.set(header, v instanceof Date ? v.toUTCString() : String(v));
    }
    writeCustomMetadata(options.customMetadata ?? {}, headers);
    return headers;
  }

  async delete(keys: string | string[]): Promise<void> {
    // shortcut: one DELETE per key instead of DeleteObjects; fine for Ops batch sizes, batch it if deletes get large.
    for (const key of Array.isArray(keys) ? keys : [keys]) {
      const response = await this.request("DELETE", key);
      if (!response.ok && response.status !== 404) await this.fail(response, "delete");
      await this.emit(() => this.events!.delete(this.bucket, key, "DeleteObject"));
    }
  }

  async list(options: { prefix?: string; cursor?: string; delimiter?: string; limit?: number; startAfter?: string; include?: string[] } = {}) {
    const query: Record<string, string> = { "list-type": "2", "max-keys": String(options.limit ?? 1000) };
    if (options.prefix) query.prefix = options.prefix;
    if (options.cursor) query["continuation-token"] = options.cursor;
    if (options.delimiter) query.delimiter = options.delimiter;
    if (options.startAfter) query["start-after"] = options.startAfter;
    const response = await this.request("GET", null, { query });
    if (!response.ok) return this.fail(response, "list");
    const xml = await response.text();
    const truncated = tag(xml, "IsTruncated") === "true";
    const objects: S3Object[] = [];
    for (const block of blocks(xml, "Contents")) {
      const key = tag(block, "Key")!;
      if (options.include?.length) { const full = await this.head(key); if (full) { objects.push(full); continue; } }
      objects.push(new S3Object(key, new Headers({ etag: tag(block, "ETag") ?? '""', "last-modified": new Date(tag(block, "LastModified")!).toUTCString() }), Number(tag(block, "Size"))));
    }
    return {
      objects, truncated,
      ...(truncated ? { cursor: tag(xml, "NextContinuationToken") } : {}),
      delimitedPrefixes: blocks(xml, "CommonPrefixes").map((b) => tag(b, "Prefix")!),
    };
  }

  async createMultipartUpload(key: string, options: { httpMetadata?: Record<string, any> | Headers; customMetadata?: Record<string, string> } = {}) {
    const response = await this.request("POST", key, { query: { uploads: "" }, headers: this.metadataHeaders(options) });
    if (!response.ok) return this.fail(response, "createMultipartUpload");
    return this.resumeMultipartUpload(key, tag(await response.text(), "UploadId")!);
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    const bucket = this;
    return {
      key, uploadId,
      async uploadPart(partNumber: number, value: unknown) {
        const response = await bucket.request("PUT", key, { query: { partNumber: String(partNumber), uploadId }, body: await bodyBytes(value) });
        if (!response.ok) return bucket.fail(response, "uploadPart");
        return { partNumber, etag: (response.headers.get("etag") ?? "").replace(/^"|"$/g, "") };
      },
      async abort() {
        const response = await bucket.request("DELETE", key, { query: { uploadId } });
        if (!response.ok && response.status !== 404) await bucket.fail(response, "abortMultipartUpload");
      },
      async complete(parts: Array<{ partNumber: number; etag: string }>) {
        const xml = `<CompleteMultipartUpload>${[...parts].sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>"${escapeXml(p.etag)}"</ETag></Part>`).join("")}</CompleteMultipartUpload>`;
        const response = await bucket.request("POST", key, { query: { uploadId }, body: enc.encode(xml) });
        const text = await response.text();
        // S3 can answer 200 with an <Error> body for a failed completion.
        if (!response.ok || /<Error>/.test(text)) throw new Error(`R2/S3 completeMultipartUpload failed: HTTP ${response.status} ${tag(text, "Code") ?? ""}`.trim());
        const object = await bucket.head(key);
        if (!object) throw new Error("R2/S3 completeMultipartUpload: object missing after completion");
        await bucket.emit(() => bucket.events!.put(bucket.bucket, key, object.etag, object.size, object.uploaded, "CompleteMultipartUpload"));
        return object;
      },
    };
  }
}
