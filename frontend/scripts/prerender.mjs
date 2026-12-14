// Renders the landing page to HTML after `vite build` and puts it inside
// <div id="root"> of dist/index.html. Without this the page is an empty shell
// to anything that does not run JavaScript. Fails the build if the render is
// missing or the headline, the testnet notice or the limits section is not in
// it, so a broken render never ships blank or without its warnings.
import { readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "vite";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const outDir = here("../dist-prerender");

await build({
  configFile: false,
  logLevel: "warn",
  root: here(".."),
  esbuild: { jsx: "automatic" },
  resolve: { alias: [{ find: /^\.\/chain$/, replacement: here("./chain-stub.ts") }] },
  build: { ssr: here("./prerender-entry.tsx"), outDir, emptyOutDir: true, target: "node18", rollupOptions: { output: { format: "es", entryFileNames: "entry.mjs" } } },
});

try {
  const { render } = await import(pathToFileURL(`${outDir}/entry.mjs`).href);
  const markup = render();
  const page = here("../dist/index.html");
  const html = await readFile(page, "utf8");
  const slot = '<div id="root"></div>';
  if (html.split(slot).length !== 2) throw new Error(`dist/index.html must hold exactly one ${slot}`);
  for (const must of ["One stolen key can", "Testnet only. The contracts are not audited.", "Stated plainly."]) {
    if (!markup.includes(must)) throw new Error(`prerender: "${must}" is missing from the render`);
  }
  await writeFile(page, html.replace(slot, `<div id="root">${markup}</div>`));
  console.log(`prerender: ${markup.length} bytes of landing HTML written into dist/index.html`);
} finally {
  await rm(outDir, { recursive: true, force: true });
}
