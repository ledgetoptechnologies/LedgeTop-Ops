/**
 * `THUMBNAIL_RENDERER` Durable Object namespace replacement. Ops calls
 * `env.THUMBNAIL_RENDERER.get(env.THUMBNAIL_RENDERER.idFromName(shard)).renderThumbnail(stream, { kind, expectedSize })`.
 * Here every shard goes to the in-cluster renderer Service
 * (thumbnail-renderer/server.mjs); each pod renders one source at a time, as
 * each Container did. The request and output checks are passed in from
 * apps/operations thumbnail-renderer-contract.ts so they stay identical.
 */
export interface RendererChecks {
  validateRequest(request: { kind: string; expectedSize: number }): void;
  validWebp(bytes: Uint8Array): boolean;
}

type Result = { ok: true; bytes: ArrayBuffer; contentType: "image/webp" } | { ok: false; errorCode: string; message: string };

// Same exit-code mapping as ThumbnailRendererContainer.
const CODE_BY_EXIT: Record<number, string> = {
  20: "invalid_input", 21: "pixel_limit_exceeded", 22: "encrypted_pdf", 23: "output_too_large", 24: "unsupported_format",
  25: "pdf_page_limit", 26: "metadata_not_stripped", 27: "resource_exhausted", 124: "render_timeout",
};
const fail = (errorCode: string, message: string): Result => ({ ok: false, errorCode, message });

/**
 * `url` is the in-cluster Service, e.g. http://thumbnail-renderer.ltops-staging.svc. No credential:
 * NetworkPolicy scopes callers. `fetch` is required and must be an internal binding to that Service
 * (in stream B's workerd config, an external service like ltds-ratelimit): the Workers' global fetch is
 * public-only, so it can never reach the renderer.
 */
export function thumbnailRendererNamespace(options: { url: string; checks: RendererChecks; fetch: typeof fetch }) {
  if (typeof options.fetch !== "function") throw new Error("thumbnail renderer needs an internal fetch binding");
  const fetcher = options.fetch;
  const stub = {
    async renderThumbnail(input: ReadableStream<Uint8Array>, request: { kind: string; expectedSize: number }): Promise<Result> {
      options.checks.validateRequest(request); // throws ThumbnailRendererError, as the Container did
      let response: Response;
      try {
        response = await fetcher(new URL("/render", options.url), {
          method: "POST",
          headers: { "x-ltds-kind": request.kind, "x-ltds-expected-size": String(request.expectedSize) },
          body: input,
          duplex: "half",
        } as RequestInit);
      } catch {
        return fail("render_failed", "Container thumbnail rendering failed");
      }
      if (response.headers.get("content-type") === "image/webp") {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (!options.checks.validWebp(bytes)) return fail("invalid_output", "Container returned an invalid WebP thumbnail");
        return { ok: true, bytes: bytes.slice().buffer, contentType: "image/webp" };
      }
      const body: any = await response.json().catch(() => null);
      if (typeof body?.exitCode === "number") {
        const code = CODE_BY_EXIT[body.exitCode] ?? "render_failed";
        return fail(code, code === "render_timeout" ? "Private thumbnail rendering timed out" : "Private thumbnail renderer rejected the source");
      }
      if (body?.errorCode === "source_transfer_failed") return fail("render_failed", "Container source transfer failed");
      if (body?.errorCode === "invalid_output") return fail("invalid_output", "Container renderer output exceeded its safe limit");
      return fail("render_failed", "Container thumbnail rendering failed");
    },
  };
  return {
    idFromName: (name: string) => ({ name, toString: () => name }),
    get: (_id: unknown) => stub,
  };
}
