// THUMBNAIL_RENDERER (Durable Object + Container on Cloudflare) -> stream C's adapter (PR #900), which posts
// each render to the in-cluster renderer Service. The request and output checks are the Ops app's own
// thumbnail-renderer-contract.ts, compiled in at build time, so they stay identical.
import { thumbnailRendererNamespace } from "ltds-internal:c-thumbnail-renderer";
import { validateContainerThumbnailRequest, validWebp } from "ltds-internal:thumbnail-renderer-contract";

export default function makeThumbnailRenderer(env) {
  // The host is ignored: the `renderer` service binding routes to the external ltds-thumbnail-renderer service.
  return thumbnailRendererNamespace({ url: "http://thumbnail-renderer", checks: { validateRequest: validateContainerThumbnailRequest, validWebp },
    fetch: (url, init) => env.renderer.fetch(url, init) });
}
