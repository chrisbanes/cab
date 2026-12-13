import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [tailwindcss()],
  root: fileURLToPath(new URL(".", import.meta.url)),
  base: "/",
  publicDir: "public",
  build: {
    // Next to the compiled server: dist/assistant/server/cli.js serves ../public; tsc owns dist/assistant/web.
    outDir: "../../dist/assistant/public",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2023",
    assetsDir: "assets",
    rolldownOptions: {
      // React Server Component "use client" directives are irrelevant to this client-only bundle.
      checks: { moduleLevelDirective: false },
    },
  },
});
