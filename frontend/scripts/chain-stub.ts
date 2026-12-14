// Stands in for src/chain.ts when the landing page is rendered at build time
// (scripts/prerender.mjs). Landing only needs txLink; the real chain.ts loads
// Mesh and wallet code that cannot run outside a browser. Same network check
// and same link as chain.ts.
const NETWORK = import.meta.env.VITE_NETWORK ?? "preprod";
if (NETWORK !== "preprod" && NETWORK !== "preview") {
  throw new Error(`VITE_NETWORK must be preprod or preview, not ${NETWORK}: this build is not for mainnet`);
}
const explorer = (import.meta.env.VITE_EXPLORER ?? `https://${NETWORK}.cardanoscan.io`).replace(/\/$/, "");
export const txLink = (hash: string) => `${explorer}/transaction/${hash}`;
