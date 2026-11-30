import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => mode === "website-workspace-check" ? {
  // Exercise the Client consumer's production resolution without publishing a
  // staff component asset or mounting it in the tenant app.
  plugins: [react()],
  resolve: { preserveSymlinks: true },
  build: { write: false, lib: { entry: fileURLToPath(new URL("./src/client/WebsiteWorkspace.tsx", import.meta.url)),
    formats: ["es"], fileName: "website-workspace" } },
} : {
  plugins: [react(), cloudflare()],
  resolve: { preserveSymlinks: true },
  build: { sourcemap: true },
});
