// Creates a demo treasury on preprod and records where everything lives.
//
//   npx tsx scripts/deploy-preprod.ts [name] [depositAda]
//
// Pays from the wallet whose MNEMONIC is in off-chain/.env.local (or the
// environment), reads the chain through Koios's public API (no key), and
// writes two files:
//   ../deployments/preprod.json         public: addresses, script hashes,
//                                        policy ids and transaction hashes;
//   ../deployments/preprod-signers.json SECRET and gitignored: the demo
//                                        signers' secrets, as a backup the app
//                                        imports ("Import a backup").
// The signers' secrets are made here, for a demo on a testnet. A real
// treasury's signers make their own, each on their own machine.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { KoiosProvider, MeshWallet, resolvePlutusScriptAddress, TxBuilder } from "@meshsdk/core";

import { Keychain, TreasuryClient, treasuryScripts, type Policy } from "../src/pq/index.js";

const NETWORK = "preprod" as const;
const envFile = ".env.local";
const mnemonic = (process.env.MNEMONIC ?? (existsSync(envFile) ? readFileSync(envFile, "utf8").match(/^MNEMONIC=(.*)$/m)?.[1] : "") ?? "").trim();
if (!mnemonic) throw new Error("set MNEMONIC, or put it in off-chain/.env.local");

const name = process.argv[2] ?? "Demo treasury";
const depositAda = BigInt(process.argv[3] ?? "300");
const ada = 1_000_000n;
const policy: Policy = { t1: 1, cap1: 100n * ada, t2: 2, cap2: 500n * ada, periodMs: 86_400_000n, mVault: 2, delayMs: 600_000n };
const signerNames = ["Treasurer", "Controller", "Board member"];

const provider = new KoiosProvider(NETWORK);
const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
await wallet.init();
const builder = new TxBuilder({ network: NETWORK, provider });
const client = new TreasuryClient({ builder, payer: wallet, network: NETWORK, networkId: 0, inclusionTimeoutMs: 600_000 });

mkdirSync("../deployments", { recursive: true });
const secretsFile = "../deployments/preprod-signers.json";
const signers = signerNames.map((n) => {
  const master = randomBytes(32);
  const k = new Keychain(new Uint8Array(master), { highest: () => -1, record: () => {} });
  return { name: n, root: k.root, master: master.toString("hex"), keyHashes: k.keyHashesHex(), highest: -1 };
});
const backup = (record: unknown) =>
  JSON.stringify({ kind: "pq-treasury-backup", version: 1, network: NETWORK, record, signers }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n";
// Saved before any transaction, so a failure later never loses a key whose
// root is on chain; rewritten with the record once the treasury exists.
writeFileSync(secretsFile, backup(null), { mode: 0o600 });

const record = await client.create(
  { signerRoots: signers.map((s) => s.root), signerNames, policy, depositLovelace: depositAda * ada, name },
  (p) => console.log(`${p.step}: ${p.status} ${p.txHash}`),
);

const s = treasuryScripts(record.treasury);
const out = {
  network: NETWORK,
  createdAt: new Date().toISOString(),
  name,
  treasury: {
    walletAddress: s.walletAddress,
    walletScriptHash: s.walletHash,
    walletNftPolicyId: s.walletHash,
    walletNftUnit: s.walletUnit,
    pqTreasuryScriptHash: s.pqHash,
    pqTreasuryScriptAddress: resolvePlutusScriptAddress(s.pq, 0),
    pqTreasuryScriptSizeBytes: s.pq.code.length / 2,
    walletScriptSizeBytes: s.wallet.code.length / 2,
  },
  settings: {
    policyId: record.treasury.settingsPolicy,
    tokenName: record.treasury.settingsTokenName,
    seed: record.settings.seed,
  },
  references: record.references,
  policy: Object.fromEntries(Object.entries(policy).map(([k, v]) => [k, v.toString()])),
  signers: signers.map((x) => ({ name: x.name, root: x.root })),
  member: record.member,
  record,
};
writeFileSync(secretsFile, backup(record), { mode: 0o600 });
writeFileSync("../deployments/preprod.json", JSON.stringify(out, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(`treasury ${s.walletAddress}\nrecord ../deployments/preprod.json\nsigner secrets ${secretsFile} (gitignored)`);
