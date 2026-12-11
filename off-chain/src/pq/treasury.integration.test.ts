import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  MeshWallet,
  output,
  type PartEntry,
  resolvePaymentKeyHash,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
  type UTxO,
  validity,
  YaciProvider,
} from "@meshsdk/core";
import {
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  slotStart,
  walletConfigToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../contract.js";
import { resolveNetwork, waitForTx } from "../node.js";
import { chainTime } from "../settings.js";
import { type Action, type PqSignature, type PqState, recipient, redeemerToData } from "./codec.js";
import { Keychain, MemoryUsedKeys } from "./keychain.js";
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
  PQ_TREASURY_TITLE,
  prepareParts,
  referenceScriptParts,
  stateOf,
  type TreasuryDeployment,
  treasuryScripts,
  walletRefOf,
} from "./treasury.js";
import { bundledBlueprint } from "../blueprint.generated.js";

// The whole treasury on a local devnet (Yaci DevKit): create it, pay inside
// each tier, try the attacks the script exists to stop, queue and execute a
// vault payout, raise an emergency, and close it through the queue. Every
// refusal here is the deployed script failing when the builder evaluates the
// transaction against live chain state (Mesh's evaluator, before submission);
// the off-chain state mirror is bypassed for those cases, and a refusal for
// size or coin is reported as a test error instead.
// Gated like the generated integration test: it runs only with a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const hasPq = !!bundledBlueprint?.validators.some((v) => v.title === PQ_TREASURY_TITLE);
const canRun = indexerUrl !== "" && hasBundledBlueprint() && hasPq;

const ADA = 1_000_000n;
const lovelace = (u: UTxO) =>
  u.output.amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Row = { step: string; result: "landed" | "refused"; bytes?: number; fee?: string; mem?: string; steps?: string; why?: string };

(canRun ? describe : describe.skip)("pq-treasury on a Yaci devnet", () => {
  it("runs every tier, refuses the attacks, and closes through the queue", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const rows: Row[] = [];

    async function freshWallet(topups: string[]) {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      for (const t of topups) await provider.addressTopup(address, t);
      for (let i = 0; i < 90 && (await provider.fetchAddressUTxOs(address)).length < topups.length; i++) await sleep(1000);
      return { wallet, address, words };
    }

    const deployer = await freshWallet(["10", "2000"]);
    const member = await freshWallet(["10", "5000", "5000"]);
    const payee = await freshWallet([]);
    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: deployer.words },
      provider,
    );
    const builder = new TxBuilder({ network, provider });

    const record = (step: string, built: BuiltTx): void => {
      const ex = built.exUnits as unknown as { mem?: bigint | number; steps?: bigint | number } | undefined;
      rows.push({
        step,
        result: "landed",
        bytes: built.tx.length / 2,
        fee: String(built.fee),
        mem: ex?.mem !== undefined ? String(ex.mem) : undefined,
        steps: ex?.steps !== undefined ? String(ex.steps) : undefined,
      });
    };
    async function land(step: string, parts: PartEntry[], payer: MeshWallet): Promise<BuiltTx> {
      const built = await builder.build(parts, { payer });
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, undefined, 180_000);
      record(step, built);
      return built;
    }
    async function refused(step: string, parts: () => PartEntry[], payer: MeshWallet): Promise<void> {
      try {
        const built = await builder.build(parts(), { payer });
        await built.sign();
        await built.submit();
      } catch (e) {
        const why = String((e as Error).message ?? e);
        // Only the script failing counts; anything else is this test's mistake.
        if (!/script evaluation failed/.test(why)) throw new Error(`${step}: failed before the script ran: ${why}`);
        rows.push({ step, result: "refused", why: why.replace(/\s+/g, " ").slice(0, 200) });
        return;
      }
      throw new Error(`${step}: the chain ACCEPTED it`);
    }

    // -- the wallet's Ed25519 floor: one member, threshold 1, in a Settings instance
    const dUtxos = await provider.fetchAddressUTxOs(deployer.address);
    const sSeed = dUtxos.find((u) => lovelace(u) > 100n * ADA)!;
    const dPkh = resolvePaymentKeyHash(deployer.address);
    const memberPkh = resolvePaymentKeyHash(member.address);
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

    // -- the treasury: three signers, m = 2 (n - 1), allowance 100, operational 500
    const mUtxos = await provider.fetchAddressUTxOs(member.address);
    const seedUtxo = mUtxos.find((u) => lovelace(u) > 1000n * ADA)!;
    const d: TreasuryDeployment = {
      seed: walletRefOf(seedUtxo),
      settingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: stringToHex("treasury"),
      networkId: 0,
    };
    const s = treasuryScripts(d);
    const chains = new Map<number, Keychain>([0, 1, 2].map((i) => [i, new Keychain(randomBytes(32), new MemoryUsedKeys())]));
    const initial: PqState = {
      signers: [0, 1, 2].map((i) => chains.get(i)!.root),
      nextIndex: [0, 0, 0],
      policy: { t1: 1, cap1: 100n * ADA, t2: 2, cap2: 500n * ADA, periodMs: 86_400_000n, mVault: 2, delayMs: 5_000n },
      periodStart: BigInt(await chainTime(provider)),
      periodSpent: 0n,
      pending: null,
      emergency: false,
    };

    await land("prepare: register the script", prepareParts(s), deployer.wallet);
    const refTx = await land("publish reference scripts", referenceScriptParts(s, deployer.address), deployer.wallet);
    const refs = findReferenceScripts(s, (await provider.fetchAddressUTxOs(deployer.address)).filter((u) => u.input.txHash === refTx.txHash));
    expect(refs).toBeDefined();
    await land("create: approve, re-register, mint", createParts(d, s, seedUtxo, initial), member.wallet);
    const walletUtxo = async (): Promise<UTxO | undefined> =>
      (await provider.fetchAddressUTxOs(s.walletAddress)).find((u) => u.output.amount.some((a) => a.unit === s.walletUnit));
    await land("deposit 3000 ADA", depositParts(s, (await walletUtxo())!, 3000n * ADA), member.wallet);

    const bounds = async (): Promise<Bounds> => {
      const now = await chainTime(provider);
      return { lower: slotStart(builder, now - 20_000), upper: slotStart(builder, now + 40_000) };
    };
    const payeeTo = recipient(payee.address);

    /** Sign `action` with `ids`, build the next state with `next`, and the parts. */
    async function prepared(action: Action, ids: number[], next?: (st: PqState, sigs: PqSignature[], b: Bounds) => PqState) {
      const w = (await walletUtxo())!;
      const st = stateOf(w, s.pqHash);
      const b = await bounds();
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

    // a. allowance: 40 ADA with one signature
    {
      const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
      const p = await prepared(action, [1]);
      await land("pay 40 ADA, 1 signature", payParts(p, action, 40n * ADA), member.wallet);
    }

    // a2. the shared-output attack: a payout whose output is not tagged with the
    //     wallet input, so it could also satisfy another payout in the same
    //     transaction. Signature, state and amount are all valid; only the tag
    //     is missing.
    {
      const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
      const p = await prepared(action, [1], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 40n * ADA }));
      await refused(
        "pay 40 ADA, output not tagged (shared-output attack)",
        () => {
          const parts = payParts(p, action, 40n * ADA);
          parts[5] = output({ address: payee.address, value: [{ unit: "lovelace", quantity: (40n * ADA).toString() }] });
          return parts;
        },
        member.wallet,
      );
    }

    // b. the drain: a one-signature payout approval offered beside the wallet's Close
    {
      const action: Action = { action: "pay", recipient: payeeTo, amount: 40n * ADA };
      const p = await prepared(action, [2], (st) => st);
      await refused(
        "drain: 1-signature Pay approval beside Close",
        () => [
          validity({ from: p.b.lower, until: p.b.upper }),
          closeParts(s, d, p.w, redeemerToData(action, p.sigs), refs),
          output({ address: payee.address, value: p.w.output.amount.filter((a) => a.unit !== s.walletUnit) }),
        ],
        member.wallet,
      );
    }

    // c. over the allowance with one signature (the off-chain mirror is bypassed)
    {
      const action: Action = { action: "pay", recipient: payeeTo, amount: 150n * ADA };
      const p = await prepared(action, [0], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 150n * ADA }));
      await refused("pay 150 ADA, 1 signature (over allowance)", () => payParts(p, action, 150n * ADA), member.wallet);
    }

    // d. operational: 150 ADA with two signatures; both signers skip the key
    //    that signed a refused transaction above
    {
      const action: Action = { action: "pay", recipient: payeeTo, amount: 150n * ADA };
      const p = await prepared(action, [0, 2]);
      expect(p.sigs.map((g) => g.leaf)).toEqual([1, 1]);
      await land("pay 150 ADA, 2 signatures (keys skipped ahead)", payParts(p, action, 150n * ADA), member.wallet);
      expect(stateOf((await walletUtxo())!, s.pqHash).nextIndex).toEqual([2, 1, 2]);
    }

    // e-g. vault: queue 800 ADA, try to run it early, wait, run it
    let readyAt = 0n;
    {
      const action: Action = { action: "queue", kind: { kind: "payout", recipient: payeeTo, amount: 800n * ADA } };
      const p = await prepared(action, [0, 1]);
      readyAt = p.newState.pending!.readyAt;
      await land("queue 800 ADA (2 of 3)", actionParts({ s, walletUtxo: p.w, settingsUtxo, members: [memberPkh], action, signatures: p.sigs, newState: p.newState, bounds: p.b, ...refs }), member.wallet);
    }
    {
      const action: Action = { action: "execute" };
      const p = await prepared(action, [], (st) => ({ ...st, pending: null }));
      await refused("execute before the delay", () => payParts(p, action, 800n * ADA), member.wallet);
    }
    while (BigInt(await chainTime(provider)) < readyAt + 25_000n) await sleep(2000);
    {
      const action: Action = { action: "execute" };
      const p = await prepared(action, []);
      await land("execute 800 ADA after the delay", payParts(p, action, 800n * ADA), member.wallet);
    }

    // h-i. emergency: two signers turn payouts off
    {
      const action: Action = { action: "raiseEmergency" };
      const p = await prepared(action, [1, 2]);
      await land("raise emergency (2 of 3)", actionParts({ s, walletUtxo: p.w, settingsUtxo, members: [memberPkh], action, signatures: p.sigs, newState: p.newState, bounds: p.b, ...refs }), member.wallet);
    }
    {
      const action: Action = { action: "pay", recipient: payeeTo, amount: 10n * ADA };
      const p = await prepared(action, [0], (st, sigs) => ({ ...st, nextIndex: bump(st, sigs), periodSpent: st.periodSpent + 10n * ADA }));
      await refused("pay 10 ADA during the emergency", () => payParts(p, action, 10n * ADA), member.wallet);
    }

    // j-k. close through the queue: everything goes to the named recipient
    {
      const action: Action = { action: "queue", kind: { kind: "adminClose", recipient: payeeTo } };
      const p = await prepared(action, [0, 2]);
      readyAt = p.newState.pending!.readyAt;
      await land("queue close to the payee (2 of 3)", actionParts({ s, walletUtxo: p.w, settingsUtxo, members: [memberPkh], action, signatures: p.sigs, newState: p.newState, bounds: p.b, ...refs }), member.wallet);
    }
    while (BigInt(await chainTime(provider)) < readyAt + 25_000n) await sleep(2000);
    const before = (await provider.fetchAddressUTxOs(payee.address)).reduce((t, u) => t + lovelace(u), 0n);
    const closing = (await walletUtxo())!;
    await land("execute close", executeCloseParts(d, s, closing, payee.address, await bounds(), refs), member.wallet);
    expect(await walletUtxo()).toBeUndefined();
    const after = (await provider.fetchAddressUTxOs(payee.address)).reduce((t, u) => t + lovelace(u), 0n);
    expect(after - before).toBe(lovelace(closing));
    expect(after).toBe(40n * ADA + 150n * ADA + 800n * ADA + lovelace(closing));

    console.table(rows);
    mkdirSync("../devnet/results", { recursive: true });
    writeFileSync("../devnet/results/pq-treasury-e2e.json", JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
    expect(rows.filter((r) => r.result === "refused").map((r) => r.step)).toEqual([
      "pay 40 ADA, output not tagged (shared-output attack)",
      "drain: 1-signature Pay approval beside Close",
      "pay 150 ADA, 1 signature (over allowance)",
      "execute before the delay",
      "pay 10 ADA during the emergency",
    ]);
  }, 1_800_000);
});
