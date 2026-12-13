// Sends the fourteen attacks to a preprod node and records what it says.
//
//   npx tsx scripts/attacks-preprod.ts
//
// The devnet test (src/pq/treasury.integration.test.ts) refuses each attack
// when the builder evaluates it, before anything is submitted. Here each one is
// evaluated locally (the failure is recorded), signed anyway, and SUBMITTED to a
// preprod node through Koios, so the refusal is the node's own: the transaction never reaches a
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
  mint,
  output,
  spend,
  withdrawal,
  type PartEntry,
  resolveNativeScriptHash,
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
  walletDatumToData,
  walletDepositRedeemer,
} from "@contracts-library/meshjs";

import { type Action, type PqSignature, type PqState, recipient, redeemerToData } from "../src/pq/codec.js";
import { Keychain, MemoryUsedKeys } from "../src/pq/keychain.js";
import {
  actionParts,
  type Bounds,
  closeParts,
  CANCEL_RESERVE,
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
  walletDatum,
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

async function land(
  step: string,
  parts: () => PartEntry[] | Promise<PartEntry[]>,
  payer: MeshWallet,
  alsoSignedBy?: MeshWallet,
): Promise<BuiltTx> {
  for (let attempt = 1; ; attempt++) {
    try {
      const built = await builder.build(await parts(), { payer });
      if (alsoSignedBy) await built.sign({ signers: [payer, alsoSignedBy], partial: false });
      else await built.sign();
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
          nodeReply: reply,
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
    // A member account that already holds enough in small coins pays itself.
    const own = have.reduce((sum, u) => sum + lovelace(u), 0n);
    const payer = own >= 1900n * ADA ? member.wallet : deployer.wallet;
    await land(
      "fund the member account",
      () => [
        output({ address: member.address, value: [{ unit: "lovelace", quantity: (10n * ADA).toString() }] }),
        output({ address: member.address, value: [{ unit: "lovelace", quantity: (1500n * ADA).toString() }] }),
        output({ address: member.address, value: [{ unit: "lovelace", quantity: (300n * ADA).toString() }] }),
      ],
      payer,
    );
  }
}

// 1. the wallet's Ed25519 floor: one member, threshold 1, in a Settings instance
//    sealed by a key made here, used once for the launch and never written
//    down, as the client does (second review, round four)
const seal = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: MeshWallet.brew(false) as string[] } });
await seal.init();
const dPkh = resolvePaymentKeyHash(await seal.getChangeAddress());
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
  seal,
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
await land("deposit 1200 ADA", async () => depositParts(s, (await walletUtxo())!, 1200n * ADA, refs), member.wallet);

// Attacks 1 and 2: deposits that would hurt the treasury. pq_treasury is the
// wallet's one depositor and approves only ADA, at least 10 at a time. The
// first is the junk-token lock found in the second review (12 December): a
// token of the sender's own policy, minted in the same transaction; about 80
// such policies would put every later spend over the per-transaction budget.
{
  const w = (await walletUtxo())!;
  const junk = { type: "sig" as const, keyHash: resolvePaymentKeyHash(member.address) };
  const unit = resolveNativeScriptHash(junk) + stringToHex("junk");
  const walletOut = (amount: { unit: string; quantity: string }[]) =>
    output({ label: "wallet", address: w.output.address, value: amount, datum: { type: "inline", data: walletDatumToData(walletDatum(s.pqHash, stateOf(w, s.pqHash))) } });
  const plus = (extra: bigint) =>
    w.output.amount.map((a) => (a.unit === "lovelace" ? { unit: a.unit, quantity: (BigInt(a.quantity) + extra).toString() } : a));
  await refused(
    "attack: deposit 10 ADA and a token of the sender's own (junk-token lock)",
    () => {
      const parts = depositParts(s, w, 10n * ADA, refs);
      parts[2] = walletOut([...plus(10n * ADA), { unit, quantity: "1" }]);
      return [...parts, mint.native({ script: junk, assets: { [stringToHex("junk")]: 1n } })];
    },
    member.wallet,
  );
  await refused(
    "attack: deposit 5 ADA (below the 10 ADA minimum)",
    () => {
      const parts = depositParts(s, w, 10n * ADA, refs);
      parts[2] = walletOut(plus(5n * ADA));
      return parts;
    },
    member.wallet,
  );
}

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

// attack 6. key reuse: signer 1's key 0 already signed the landed 40 ADA payment (its next_index is now 1).
// A second copy of signer 1's keychain, as on a device restored from the same backup, has no record of
// that and signs a new payment with key 0 again. The script must refuse a key below next_index.
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
  const w = (await walletUtxo())!;
  const st = stateOf(w, s.pqHash);
  if (st.nextIndex[1] < 1) throw new Error("signer 1 has not used key 0 yet, so this would not be a reuse");
  const restored = new Keychain(new Uint8Array(seeds[1]), new MemoryUsedKeys());
  const sigs = [restored.sign(s.pqHash, walletRefOf(w), action, 1, 0)];
  const b = bounds();
  const p = { w, st, b, sigs, newState: { ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 40n * ADA } };
  await refused("attack: pay 40 ADA reusing signer 1's spent key 0 (key reuse)", () => payParts(p, action, 40n * ADA), member.wallet);
}

// attack 7. backdating: a payment whose validity range opens two days back. The ledger accepts any lower
// bound in the past, so before the fix a signer could date payments back into idle periods and collect each
// period's allowance at once. Two signatures and 10 ADA keep it inside every other rule: the only reason to
// refuse it is the range wider than max_window_ms.
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 10n * ADA };
  const w = (await walletUtxo())!;
  const st = stateOf(w, s.pqHash);
  const now = Date.now();
  const b: Bounds = { lower: slotStart(builder, now - 2 * 86_400_000), upper: slotStart(builder, now + 300_000) };
  const sigs = collectSignatures(chains, [0, 2], s.pqHash, walletRefOf(w), action, st);
  const p = { w, st, b, sigs, newState: { ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 10n * ADA } };
  await refused("attack: pay 10 ADA, 2 signatures, validity range opened two days back (backdating)", () => payParts(p, action, 10n * ADA), member.wallet);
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

// c2. cancel: queue 300 ADA, then two signers cancel it before its delay
{
  const action: Action = { action: "queue", kind: { kind: "payout", recipient: payeeTo, amount: 300n * ADA } };
  const p = await prepared(action, [1, 2]);
  await land("queue 300 ADA (2 of 3)", () => plainParts(p, action), member.wallet);
}
// Attack 12: a deposit while an item waits. A thief who queued a close could
// keep moving the wallet output with deposits until the delay ran out, so a
// cancel signed against the old output never landed. Found in the second
// review, round five. Deposits now wait until nothing is queued.
{
  // The client refuses this before building, so the parts are written out here
  // for the chain to judge.
  const w = (await walletUtxo())!;
  const more = w.output.amount.map((a) => (a.unit === "lovelace" ? { unit: a.unit, quantity: (BigInt(a.quantity) + 10n * ADA).toString() } : a));
  await refused(
    "attack: deposit 10 ADA while a queued payout waits (to keep its cancel from landing)",
    () => [
      withdrawal.plutus({ script: refs.pqScript, redeemer: { data: redeemerToData({ action: "deposit" }, []) }, amount: 0n }),
      spend.plutus({ utxo: w, script: refs.walletScript, redeemer: { data: (tx) => walletDepositRedeemer(tx.output("wallet")) } }),
      output({ label: "wallet", address: w.output.address, value: more, datum: { type: "inline", data: walletDatumToData(walletDatum(s.pqHash, stateOf(w, s.pqHash))) } }),
    ],
    member.wallet,
  );
}
// Attack 13: a payment while an item waits. With deposits closed, a thief
// holding stolen signers could still move the wallet output with tiny
// payments and race the cancel. Found in the second review, round six.
{
  const action: Action = { action: "pay", recipient: payeeTo, amount: 10n * ADA };
  const p = await prepared(action, [0], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 10n * ADA }));
  await refused("attack: pay 10 ADA while a queued payout waits (to keep its cancel from landing)", () => payParts(p, action, 10n * ADA), member.wallet);
}
// Attack 14: raise the emergency while an item waits. It moved the wallet
// output and, signed with a stolen signer's higher key, made that signer's
// cancel signature stale. Found in the second review, round seven.
{
  const action: Action = { action: "raiseEmergency" };
  const p = await prepared(action, [0, 2], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), emergency: true }));
  await refused("attack: raise the emergency while a queued payout waits (to keep its cancel from landing)", () => plainParts(p, action), member.wallet);
}
{
  const action: Action = { action: "cancel" };
  const p = await prepared(action, [0, 1]);
  await land("cancel the queued 300 ADA (2 of 3)", () => plainParts(p, action), member.wallet);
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

// Attack 10: queue a close to a script address (a treasury wallet, as one
// might to move to a new treasury). The close output carries the payout tag as
// its datum, so a script could never spend it: everything would be locked.
// Found in the second review, round three. Two valid signatures.
{
  const action: Action = { action: "queue", kind: { kind: "adminClose", recipient: recipient(s.walletAddress) } };
  const p = await prepared(action, [0, 2], (st, sigs, b) => ({
    ...st,
    nextIndex: bump(st, sigs),
    pending: { kind: action.kind, readyAt: BigInt(b.upper) + st.policy.delayMs },
  }));
  await refused("attack: queue a close to a script address (2 of 3)", () => plainParts(p, action), member.wallet);
}

// Attack 11: use up a signer's keys. A thief holding the secrets of signers 0
// and 2 (and the member key) queues a close to an address of its own with key
// 1000 of each, the first of the 24 kept for cancelling. Before the fix this
// set both next indexes near the end of the tree, so the owners could not sign
// the cancel. Found in the second review, round four.
{
  const action: Action = { action: "queue", kind: { kind: "adminClose", recipient: recipient(member.address) } };
  const w = (await walletUtxo())!;
  const st = stateOf(w, s.pqHash);
  const leaf = 1024 - CANCEL_RESERVE;
  const sigs = [0, 2].map((i) => new Keychain(new Uint8Array(seeds[i]), new MemoryUsedKeys()).sign(s.pqHash, walletRefOf(w), action, i, leaf));
  const b = bounds();
  const p = { w, st, b, sigs, newState: { ...st, nextIndex: bump(st, sigs), pending: { kind: action.kind, readyAt: BigInt(b.upper) + st.policy.delayMs } } };
  await refused("attack: queue a close with each signer's first reserved key (use up their keys)", () => plainParts(p, action), member.wallet);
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
if (refusedSteps !== 14) process.exit(1);
