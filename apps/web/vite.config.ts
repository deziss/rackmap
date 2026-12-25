import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { TanStackRouterVite } from "@tanstack/router-plugin/vite";
import path from "node:path";

export default defineConfig({
  plugins: [
    TanStackRouterVite({
      routesDirectory: "./src/routes",
      generatedRouteTree: "./src/routeTree.gen.ts",
    }),
    react(),
    tailwindcss(),
  ],
  build: {
    rolldownOptions: {
      output: {
        // The shipped CSP has no 'unsafe-inline' in `script-src`, so `new Function`
        // is refused. Zod probes for eval support with `Function("")` in a
        // try/catch; parsing is unaffected (it falls back to its non-JIT parser),
        // but the swallowed throw is still reported as a `securitypolicyviolation`
        // on every page load. `jitless` is Zod's own switch for no-eval
        // environments and skips the probe.
        //
        // It has to be a banner rather than code in `main.tsx`: ES imports are
        // hoisted, so a route module's module-scope `z.object({...})` parses
        // before any statement in the entry body runs, which is what triggers the
        // probe. Banners are emitted at the top of each chunk file, so the config
        // is always in place first. Being part of a same-origin .js file, the
        // banner is CSP-legal, unlike the inline <script> Zod's docs suggest.
        // `??=` keeps it idempotent where a chunk repeats it.
        banner: `globalThis.__zod_globalConfig ??= {}; globalThis.__zod_globalConfig.jitless = true;`,
      },
    },
  },
  resolve: {
    alias: { "@": path.resolve(import.meta.dirname, "./src") },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:3001", changeOrigin: true, ws: true },
      "/health": { target: "http://localhost:3001", changeOrigin: true },
    },
  },
});
