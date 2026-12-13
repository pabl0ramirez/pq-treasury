import { BlockfrostProvider, BrowserWallet, KoiosProvider, TxBuilder } from "@meshsdk/core";
import { isKeyAddress, recipient, TreasuryClient } from "pq-treasury-off-chain/pq";

// Which chain this app talks to. Testnets only: the contracts are not audited.
export const NETWORK = (import.meta.env.VITE_NETWORK ?? "preprod") as "preprod" | "preview";
if (NETWORK !== "preprod" && NETWORK !== "preview") {
  throw new Error(`VITE_NETWORK must be preprod or preview, not ${NETWORK}: this build is not for mainnet`);
}
export const NETWORK_ID = 0 as const;

const blockfrostKey = (import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "").trim();

// Koios's public API (no key) sends browsers no CORS allow-origin header, so
// the app reaches it through its own origin: /koios/<network> is forwarded to
// https://<network>.koios.rest by the Vite server (dev and preview) and by the
// host's rewrite (vercel.json). VITE_KOIOS_URL overrides it.
const koiosUrl = (import.meta.env.VITE_KOIOS_URL ?? `${globalThis.location?.origin ?? ""}/koios/${NETWORK}/api/v1`).replace(/\/$/, "");
function koios(): KoiosProvider {
  // The network-name form sends no Authorization header (the URL form sends
  // "Bearer undefined", which Koios refuses); only its base URL changes.
  const k = new KoiosProvider(NETWORK);
  (k as unknown as { _axiosInstance: { defaults: { baseURL: string } } })._axiosInstance.defaults.baseURL = koiosUrl;
  return k;
}

/** Blockfrost when a project id is set at build time, else Koios's public API (no key). */
export const provider = blockfrostKey ? new BlockfrostProvider(blockfrostKey) : koios();
export const providerName = blockfrostKey ? "Blockfrost" : "Koios";
export const builder = new TxBuilder({ network: NETWORK, provider });

const explorer = (import.meta.env.VITE_EXPLORER ?? `https://${NETWORK}.cardanoscan.io`).replace(/\/$/, "");
export const txLink = (hash: string) => `${explorer}/transaction/${hash}`;
export const addressLink = (address: string) => `${explorer}/address/${address}`;

export interface InstalledWallet {
  id: string;
  name: string;
  icon: string;
}

export function installedWallets(): InstalledWallet[] {
  try {
    return BrowserWallet.getInstalledWallets().map((w) => ({ id: w.id, name: w.name, icon: w.icon }));
  } catch {
    return [];
  }
}

export async function connect(id: string): Promise<BrowserWallet> {
  const w = await BrowserWallet.enable(id);
  const net = await w.getNetworkId();
  if (net !== NETWORK_ID) throw new Error(`the wallet is on mainnet; switch it to ${NETWORK}`);
  // CIP-30 gives preprod and preview the same network id, so look one of the
  // wallet's coins up on this app's chain. An empty wallet cannot pay anyway.
  const utxos = await w.getUtxos();
  if (utxos.length) {
    const seen = await provider.fetchUTxOs(utxos[0].input.txHash, utxos[0].input.outputIndex);
    if (!seen.length) throw new Error(`the wallet's coins are not on ${NETWORK}; switch the wallet to ${NETWORK}`);
  }
  return w;
}

/** Why `text` cannot receive a payment here, or undefined when it can. */
export function addressProblem(text: string): string | undefined {
  const a = text.trim().toLowerCase();
  if (!a.startsWith("addr_test1")) return `That is not a ${NETWORK} address (addr_test1…).`;
  try {
    recipient(a);
  } catch {
    return "That address is mistyped (its checksum does not match).";
  }
  // A payout output carries the treasury's tag as its datum, so a script
  // address (another treasury's wallet, say) could never spend it.
  if (!isKeyAddress(a)) return "Pay a key address, not a script address: a script could never spend this payment.";
  return undefined;
}

/** How far a transaction's validity interval reaches back and ahead of now. */
// A queued item's delay counts from the upper bound, so a short "ahead" keeps
// the wait close to the delay the treasury set.
export const VALIDITY = { back: 60_000, ahead: 120_000 } as const;

/** A client that pays with `wallet`; without one it only reads. */
export function clientFor(wallet?: BrowserWallet): TreasuryClient {
  return new TreasuryClient({
    builder,
    payer: wallet,
    network: NETWORK,
    networkId: NETWORK_ID,
    window: VALIDITY,
    inclusionTimeoutMs: 600_000,
  });
}
