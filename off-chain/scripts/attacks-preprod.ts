// Sends the five attacks to a preprod node and records what it says.
//
//   npx tsx scripts/attacks-preprod.ts
//
// The devnet test (src/pq/treasury.integration.test.ts) refuses each attack
// when the builder evaluates it. Here each one is built with evaluation turned
// off for the failing script, signed, and SUBMITTED to a preprod node through
// Koios, so the refusal is the node's own: the transaction never reaches a
// block. The honest steps around them land, and their hashes go in the record
// with explorer links.
//
// It makes a fresh treasury with throwaway signer keys (the demo treasury in
// deployments/preprod.json is not touched), and closes it at the end, paying
// what is left to account 1 of the same wallet.
//
// Pays from the wallet whose MNEMONIC is in off-chain/.env.local. Accounts of
// that wallet: 0 pays and owns the Settings instance, 2 is the Ed25519 member,
// 1 receives the payouts. Writes:
//   ../deployments/preprod-attacks.json          public: every step, tx hash, node reply
//   ../deployments/preprod-attacks-signers.json  SECRET, gitignored: the throwaway
//                                                 signer seeds, so a run that stops
//                                                 halfway can still be closed
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import {
  type Action as MeshAction,
  type BuiltTx,
  type IEvaluator,
  KoiosProvider,
  MeshWallet,
  output,
  type PartEntry,
  resolvePaymentKeyHash,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
  type UTxO,
  validity,
  cst,
} from "@meshsdk/core";
import {
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  slotStart,
  walletConfigToData,
} from "@contracts-library/meshjs";

import { type Action, type PqSignature, type PqState, recipient, redeemerToData } from "../src/pq/codec.js";
import { Keychain, MemoryUsedKeys } from "../src/pq/keychain.js";
import {
  actionParts,
  type Bounds,
  closeParts,
  collectSignatures,
  createParts,
  depositParts,
  executeCloseParts,
  findReferenceScripts,
  nextState,
  prepareParts,
  referenceScriptParts,
  stateOf,
  type TreasuryDeployment,
  treasuryScripts,
  walletRefOf,
} from "../src/pq/treasury.js";

const NETWORK = "preprod" as const;
const EXPLORER = "https://preprod.cardanoscan.io/transaction/";
const ADA = 1_000_000n;
const DELAY_MS = 180_000n;

const envFile = ".env.local";
const mnemonic = (process.env.MNEMONIC ?? (existsSync(envFile) ? readFileSync(envFile, "utf8").match(/^MNEMONIC=(.*)$/m)?.[1] : "") ?? "").trim();
if (!mnemonic) throw new Error("set MNEMONIC, or put it in off-chain/.env.local");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lovelace = (u: UTxO) =>
  u.output.amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2) + "\n";

/** Every message in an error and its causes, flattened to one string. */
function errorText(e: unknown): string {
  const out: string[] = [];
  for (let c: unknown = e, n = 0; c !== undefined && c !== null && n < 6; n++) {
    if (typeof c === "string") {
      out.push(c);
      break;
    }
    const o = c as { message?: unknown; data?: unknown; response?: { data?: unknown }; cause?: unknown };
    if (o.message !== undefined) out.push(String(o.message));
    if (o.data !== undefined) out.push(typeof o.data === "string" ? o.data : JSON.stringify(o.data));
    if (o.response?.data !== undefined) out.push(JSON.stringify(o.response.data));
    c = o.cause;
  }
  return out.join(" | ").replace(/\s+/g, " ");
}

/** A node reply that says a script failed, as opposed to a refusal for any other reason. */
const SCRIPT_FAILED = /ValidationTagMismatch|PlutusFailure|FailedUnexpectedly|ScriptFailure/;
/** Refusals that mean "try the same thing again shortly": indexer lag, node behind our lower bound. */
const TRANSIENT = /BadInputsUTxO|Unknown transaction input|OutsideValidityIntervalUTxO|TxCmdTxSubmitConnectionError|ECONNRESET|ETIMEDOUT|socket hang up|50[234]/;

const RED_TAGS: MeshAction["tag"][] = ["SPEND", "MINT", "CERT", "REWARD", "VOTE", "PROPOSE"];

/**
 * Evaluates locally; when a script fails, records why and hands every redeemer
 * an equal share of the transaction's maximum budget instead of throwing, so
 * the transaction can still be built and sent to a node.
 */
class LetItFail implements IEvaluator {
  readonly acceptsKnownUtxos = true;
  localReason = "";
  constructor(
    private readonly inner: IEvaluator,
    private readonly max: { mem: number; steps: number },
  ) {}
  configure(c: Parameters<NonNullable<IEvaluator["configure"]>>[0]): void {
    this.inner.configure?.(c);
  }
  async evaluateTx(tx: string, utxos?: UTxO[], txs?: string[]): Promise<Omit<MeshAction, "data">[]> {
    try {
      return await this.inner.evaluateTx(tx, utxos, txs);
    } catch (e) {
      this.localReason = errorText(e);
      const rs = cst.deserializeTx(tx).witnessSet().redeemers()?.values() ?? [];
      const n = Math.max(1, rs.length);
      return rs.map((r) => ({
        tag: RED_TAGS[Number(r.tag())],
        index: Number(r.index()),
        budget: { mem: Math.floor((this.max.mem * 0.95) / n), steps: Math.floor((this.max.steps * 0.95) / n) },
      }));
    }
  }
}

type Row = {
  step: string;
  result: "landed" | "refused by the node";
  tx: string;
  link?: string;
  nodeReply?: string;
  localReason?: string;
};

const provider = new KoiosProvider(NETWORK);
const words = mnemonic.split(/\s+/);
async function account(accountIndex: number) {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, accountIndex, key: { type: "mnemonic", words } });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress() };
}
const deployer = await account(0);
const payee = await account(1);
const member = await account(2);

const builder = new TxBuilder({ network: NETWORK, provider });
const params = await provider.fetchProtocolParameters();
const letItFail = new LetItFail(new cst.OfflineEvaluatorScalus(provider, NETWORK), {
  mem: Number(params.maxTxExMem),
  steps: Number(params.maxTxExSteps),
});
const attackBuilder = new TxBuilder({ network: NETWORK, provider, evaluator: letItFail });

const rows: Row[] = [];
const started = new Date().toISOString();
mkdirSync("../deployments", { recursive: true });
const save = (extra: Record<string, unknown> = {}) =>
  writeFileSync(
    "../deployments/preprod-attacks.json",
    json({ network: NETWORK, started, updated: new Date().toISOString(), script: "off-chain/scripts/attacks-preprod.ts", ...extra, rows }),
  );

async function seenOnChain(txHash: string): Promise<void> {
  const deadline = Date.now() + 600_000;
  while (Date.now() < deadline) {
    try {
      if ((await provider.fetchUTxOs(txHash)).length > 0) {
        await sleep(20_000); // let the indexer drop the coins this one spent
        return;
      }
    } catch {
      // not indexed yet
    }
    await sleep(4000);
  }
  throw new Error(`tx ${txHash} was not seen on chain in time`);
}

async function land(step: string, parts: () => PartEntry[] | Promise<PartEntry[]>, payer: MeshWallet): Promise<BuiltTx> {
  for (let attempt = 1; ; attempt++) {
    try {
      const built = await builder.build(await parts(), { payer });
      await built.sign();
      await built.submit();
      console.log(`landed?   ${step}  ${built.txHash}`);
      await seenOnChain(built.txHash);
      rows.push({ step, result: "landed", tx: built.txHash, link: EXPLORER + built.txHash });
      save();
      console.log(`landed    ${step}`);
      return built;
    } catch (e) {
      const why = errorText(e);
      if (attempt < 6 && TRANSIENT.test(why)) {
        console.log(`retrying  ${step}: ${why.slice(0, 160)}`);
        await sleep(20_000);
        continue;
      }
      throw new Error(`${step}: ${why}`);
    }
  }
}

async function refused(step: string, parts: () => PartEntry[], payer: MeshWallet): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    letItFail.localReason = "";
    let built: BuiltTx;
    try {
      built = await attackBuilder.build(parts(), { payer });
      await built.sign();
    } catch (e) {
      const why = errorText(e);
      if (attempt < 6 && TRANSIENT.test(why)) {
        await sleep(20_000);
        continue;
      }
      throw new Error(`${step}: could not build the attack: ${why}`);
    }
    if (!letItFail.localReason) throw new Error(`${step}: every script passed locally, so this is not an attack on the script`);
    try {
      await built.submit();
    } catch (e) {
      const reply = errorText(e);
      if (SCRIPT_FAILED.test(reply)) {
        rows.push({
          step,
          result: "refused by the node",
          tx: built.txHash,
          nodeReply: reply.slice(0, 1500),
          localReason: letItFail.localReason.slice(0, 600),
        });
        save();
        console.log(`REFUSED   ${step}  (${built.txHash}, never on chain)`);
        return;
      }
      if (attempt < 6 && TRANSIENT.test(reply)) {
        console.log(`retrying  ${step}: ${reply.slice(0, 160)}`);
        await sleep(20_000);
        continue;
      }
      throw new Error(`${step}: refused, but not by a script: ${reply}`);
    }
    throw new Error(`${step}: the node ACCEPTED it (${built.txHash})`);
  }
}

// 0. the member account gets three coins of its own, so the seed coin below
//    is never spent by the deployer's transactions
{
  const have = await provider.fetchAddressUTxOs(member.address);
  if (!have.some((u) => lovelace(u) > 1000n * ADA)) {
    await land(
      "fund the member account",
      () => [
        output({ address: member.address, value: [{ unit: "lovelace", quantity: (10n * ADA).toString() }] }),
        output({ address: member.address, value: [{ unit: "lovelace", quantity: (1500n * ADA).toString() }] }),
        output({ address: member.address, value: [{ unit: "lovelace", quantity: (300n * ADA).toString() }] }),
      ],
      deployer.wallet,
    );
  }
}

// 1. the wallet's Ed25519 floor: one member, threshold 1, in a Settings instance
const dPkh = resolvePaymentKeyHash(deployer.address);
const memberPkh = resolvePaymentKeyHash(member.address);
const sSeed = (await provider.fetchAddressUTxOs(deployer.address)).find((u) => lovelace(u) > 100n * ADA && u.output.amount.length === 1)!;
const sScript = settingsScript({
  seedUtxo: sSeed.input,
  proposeAuth: { kind: "key", hash: dPkh },
  applyAuth: { kind: "key", hash: dPkh },
  applyDelay: 0,
  settingsTokenName: SETTINGS_TOKEN_NAME,
});
const settingsPolicy = resolveScriptHash(sScript.code, sScript.version);
await land(
  "settings: member floor 1 of 1",
  () =>
    launchParts({
      script: sScript,
      seedUtxo: sSeed,
      datum: { current: walletConfigToData({ members: [memberPkh], threshold: 1 }), next: null, nextApply: null },
      applyAuth: { kind: "key", hash: dPkh },
      networkId: 0,
    }),
  deployer.wallet,
);
const settingsUtxo = (await provider.fetchAddressUTxOs(settingsScriptAddress(sScript, 0))).find((u) =>
  u.output.amount.some((a) => a.unit === settingsPolicy + SETTINGS_TOKEN_NAME),
)!;

// 2. the treasury: three throwaway signers, m = 2, allowance 100, operational 500
const seedUtxo = (await provider.fetchAddressUTxOs(member.address)).find((u) => lovelace(u) > 1000n * ADA)!;
const d: TreasuryDeployment = {
  seed: walletRefOf(seedUtxo),
  settingsPolicy,
  settingsTokenName: SETTINGS_TOKEN_NAME,
  walletTokenName: stringToHex("attack run"),
  networkId: 0,
};
const s = treasuryScripts(d);
const seeds = [0, 1, 2].map(() => randomBytes(32));
writeFileSync(
  "../deployments/preprod-attacks-signers.json",
  json({ kind: "pq-treasury-attack-run", network: NETWORK, deployment: d, seeds: seeds.map((x) => x.toString("hex")) }),
  { mode: 0o600 },
);
const chains = new Map<number, Keychain>([0, 1, 2].map((i) => [i, new Keychain(new Uint8Array(seeds[i]), new MemoryUsedKeys())]));
const initial: PqState = {
  signers: [0, 1, 2].map((i) => chains.get(i)!.root),
  nextIndex: [0, 0, 0],
  policy: { t1: 1, cap1: 100n * ADA, t2: 2, cap2: 500n * ADA, periodMs: 86_400_000n, mVault: 2, delayMs: DELAY_MS },
  periodStart: BigInt(Date.now() - 60_000),
  periodSpent: 0n,
  pending: null,
  emergency: false,
};
save({ walletAddress: s.walletAddress });

await land("prepare: register the script", () => prepareParts(s), deployer.wallet);
const refTx = await land("publish reference scripts", () => referenceScriptParts(s, deployer.address), deployer.wallet);
const refs = findReferenceScripts(s, (await provider.fetchAddressUTxOs(deployer.address)).filter((u) => u.input.txHash === refTx.txHash));
if (!refs) throw new Error("reference scripts not found");
await land("create: approve, re-register, mint", () => createParts(d, s, seedUtxo, initial), member.wallet);
const walletUtxo = async (): Promise<UTxO | undefined> =>
  (await provider.fetchAddressUTxOs(s.walletAddress)).find((u) => u.output.amount.some((a) => a.unit === s.walletUnit));
await land("deposit 1200 ADA", async () => depositParts(s, (await walletUtxo())!, 1200n * ADA), member.wallet);

const bounds = (): Bounds => {
  const now = Date.now();
  return { lower: slotStart(builder, now - 60_000), upper: slotStart(builder, now + 300_000) };
};
const payeeTo = recipient(payee.address);

async function prepared(action: Action, ids: number[], next?: (st: PqState, sigs: PqSignature[], b: Bounds) => PqState) {
  const w = (await walletUtxo())!;
  const st = stateOf(w, s.pqHash);
  const b = bounds();
  const sigs = collectSignatures(chains, ids, s.pqHash, walletRefOf(w), action, st);
  const newState = next ? next(st, sigs, b) : nextState(st, action, sigs, b);
  return { w, st, b, sigs, newState };
}
const bump = (st: PqState, sigs: PqSignature[]) =>
  st.nextIndex.map((n, i) => {
    const g = sigs.find((x) => x.signer === i);
    return g ? g.leaf + 1 : n;
  });
const payParts = (p: Awaited<ReturnType<typeof prepared>>, action: Action, amount: bigint) =>
  actionParts({
    s, walletUtxo: p.w, settingsUtxo, members: [memberPkh], action, signatures: p.sigs, newState: p.newState, bounds: p.b, ...refs,
    payout: { address: payee.address, lovelace: amount },
  });
const plainParts = (p: Awaited<ReturnType<typeof prepared>>, action: Action) =>
  actionParts({ s, walletUtxo: p.w, settingsUtxo, members: [memberPkh], action, signatures: p.sigs, newState: p.newState, bounds: p.b, ...refs });

// a. allowance: 40 ADA with one signature
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
  const p = await prepared(action, [1]);
  await land("pay 40 ADA, 1 signature", () => payParts(p, action, 40n * ADA), member.wallet);
}

// attack 1. the shared-output attack: the payout output is not tagged with the wallet input
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
  const p = await prepared(action, [1], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 40n * ADA }));
  await refused(
    "attack: pay 40 ADA to an output that is not tagged (shared-output attack)",
    () => {
      const parts = payParts(p, action, 40n * ADA);
      parts[5] = output({ address: payee.address, value: [{ unit: "lovelace", quantity: (40n * ADA).toString() }] });
      return parts;
    },
    member.wallet,
  );
}

// attack 2. the drain: a one-signature payment approval offered beside the wallet's Close
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
  const p = await prepared(action, [2], (st) => st);
  await refused(
    "attack: drain the wallet through Close with a 1-signature payment approval",
    () => [
      validity({ from: p.b.lower, until: p.b.upper }),
      closeParts(s, d, p.w, redeemerToData(action, p.sigs), refs),
      output({ address: payee.address, value: p.w.output.amount.filter((a) => a.unit !== s.walletUnit) }),
    ],
    member.wallet,
  );
}

// attack 3. over the allowance with one signature
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 150n * ADA };
  const p = await prepared(action, [0], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 150n * ADA }));
  await refused("attack: pay 150 ADA with 1 signature (over the allowance)", () => payParts(p, action, 150n * ADA), member.wallet);
}

// b. operational: 150 ADA with two signatures; both skip the keys that signed refused attacks
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 150n * ADA };
  const p = await prepared(action, [0, 2]);
  await land("pay 150 ADA, 2 signatures", () => payParts(p, action, 150n * ADA), member.wallet);
}

// c. vault: queue 800 ADA; attack 4 runs it early
let readyAt = 0n;
{
  const action: Action = { action: "queue", kind: { kind: "payout", recipient: payeeTo, amount: 800n * ADA } };
  const p = await prepared(action, [0, 1]);
  readyAt = p.newState.pending!.readyAt;
  await land("queue 800 ADA (2 of 3)", () => plainParts(p, action), member.wallet);
}
{
  const action: Action = { action: "execute" };
  const p = await prepared(action, [], (st) => ({ ...st, pending: null }));
  await refused("attack: execute the queued 800 ADA before its delay", () => payParts(p, action, 800n * ADA), member.wallet);
}
while (BigInt(Date.now()) < readyAt + 90_000n) await sleep(5000);
{
  const action: Action = { action: "execute" };
  const p = await prepared(action, []);
  await land("execute 800 ADA after the delay", () => payParts(p, action, 800n * ADA), member.wallet);
}

// d. emergency; attack 5 pays during it
{
  const action: Action = { action: "raiseEmergency" };
  const p = await prepared(action, [1, 2]);
  await land("raise the emergency switch (2 of 3)", () => plainParts(p, action), member.wallet);
}
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 10n * ADA };
  const p = await prepared(action, [0], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 10n * ADA }));
  await refused("attack: pay 10 ADA while the emergency switch is raised", () => payParts(p, action, 10n * ADA), member.wallet);
}

// e. close through the queue, everything to the payee account
{
  const action: Action = { action: "queue", kind: { kind: "adminClose", recipient: payeeTo } };
  const p = await prepared(action, [0, 2]);
  readyAt = p.newState.pending!.readyAt;
  await land("queue close to the payee (2 of 3)", () => plainParts(p, action), member.wallet);
}
while (BigInt(Date.now()) < readyAt + 90_000n) await sleep(5000);
await land("execute close", async () => executeCloseParts(d, s, (await walletUtxo())!, payee.address, bounds(), refs), member.wallet);

save({ walletAddress: s.walletAddress, finished: new Date().toISOString() });
const refusedSteps = rows.filter((r) => r.result === "refused by the node").length;
console.log(`\n${rows.length} steps, ${refusedSteps} refused by the node. Written to deployments/preprod-attacks.json`);
if (refusedSteps !== 5) process.exit(1);
