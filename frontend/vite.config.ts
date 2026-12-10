import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import wasm from "vite-plugin-wasm";

// Mesh needs Buffer and a few Node globals in the browser, and loads WASM.
// The off-chain package is linked from ../off-chain; dedupe makes it and the
// app share one copy of Mesh and the contracts library.

// Koios's public API sends browsers no CORS allow-origin header, so the app
// calls /koios/<network> on its own origin and this server forwards it to
// https://<network>.koios.rest (see chain.ts).
const koios: Record<string, ProxyOptions> = Object.fromEntries(
  ["preprod", "preview"].map((network) => [
    `/koios/${network}`,
    {
      target: `https://${network}.koios.rest`,
      changeOrigin: true,
      rewrite: (p: string) => p.slice(`/koios/${network}`.length),
      configure: (proxy) => proxy.on("proxyReq", (req) => req.removeHeader("authorization")),
    } satisfies ProxyOptions,
  ]),
);

export default defineConfig({
  plugins: [react(), wasm(), nodePolyfills({ include: ["buffer", "process", "stream", "util", "crypto", "events"], globals: { Buffer: true, process: true, global: true } })],
  resolve: {
    // The polyfill shims are injected into the linked ../off-chain files too;
    // resolve them from here, where the plugin is installed.
    alias: Object.fromEntries(
      ["buffer", "process", "global"].map((n) => [
        `vite-plugin-node-polyfills/shims/${n}`,
        fileURLToPath(new URL(`./node_modules/vite-plugin-node-polyfills/shims/${n}`, import.meta.url)),
      ]),
    ),
    dedupe: ["@meshsdk/core", "@meshsdk/common", "@meshsdk/core-cst", "@meshsdk/transaction", "@meshsdk/wallet", "@meshsdk/provider", "@contracts-library/meshjs", "@harmoniclabs/crypto"],
  },
  worker: { format: "es", plugins: () => [wasm(), nodePolyfills({ include: ["buffer"], globals: { Buffer: true } })] },
  // Some CommonJS dependencies (the CBOR library under Mesh) require each other
  // in a cycle; strictRequires keeps Node's evaluation order in the bundle.
  build: { target: "es2022", chunkSizeWarningLimit: 8000, commonjsOptions: { strictRequires: true, transformMixedEsModules: true } },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
  server: { port: 5173, host: "127.0.0.1", proxy: koios },
  preview: { proxy: koios },
});
