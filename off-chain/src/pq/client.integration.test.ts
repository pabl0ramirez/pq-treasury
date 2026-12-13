import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, resolvePlutusScriptAddress, TxBuilder, type UTxO, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bundledBlueprint } from "../blueprint.generated.js";
import { hasBundledBlueprint } from "../contract.js";
import { resolveNetwork } from "../node.js";
import { chainTime } from "../settings.js";
import { recipient } from "./codec.js";
import { recipientAddress, TreasuryClient, type SetupProgress } from "./client.js";
import { Keychain, MemoryUsedKeys } from "./keychain.js";
import { PQ_TREASURY_TITLE } from "./treasury.js";

// The front end's client, driven as the browser drives it but with a mnemonic
// wallet: four-step setup, a payment, a queued payout executed to the address
// decoded from the datum, and a queued close. Runs only with a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}
const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const hasPq = !!bundledBlueprint?.validators.some((v) => v.title === PQ_TREASURY_TITLE);
const canRun = indexerUrl !== "" && hasBundledBlueprint() && hasPq;

const ADA = 1_000_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lovelace = (us: UTxO[]) =>
  us.flatMap((u) => u.output.amount).filter((a) => a.unit === "lovelace").reduce((t, a) => t + BigInt(a.quantity), 0n);

(canRun ? describe : describe.skip)("treasury client on a Yaci devnet", () => {
  it("sets up a treasury, pays, executes a queued payout, and closes", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const brew = () => {
      const b = MeshWallet.brew();
      return Array.isArray(b) ? b : String(b).split(" ");
    };
    const words = brew();
    const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    await provider.addressTopup(address, "5000");
    for (let i = 0; i < 90 && (await provider.fetchAddressUTxOs(address)).length === 0; i++) await sleep(1000);

    const payee = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words: brew() } });
    await payee.init();
    const payeeAddress = await payee.getChangeAddress();

    const network = await resolveNetwork(
      { network: "preview", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: words },
      provider,
    );
    const builder = new TxBuilder({ network, provider });
    const client = new TreasuryClient({
      builder,
      payer: wallet,
      network: "devnet",
      networkId: 0,
      now: () => chainTime(provider),
      window: { back: 20_000, ahead: 40_000 },
      inclusionTimeoutMs: 180_000,
    });

    const chains = new Map<number, Keychain>([0, 1, 2].map((i) => [i, new Keychain(randomBytes(32), new MemoryUsedKeys())]));
    const steps: SetupProgress[] = [];
    const rec = await client.create(
      {
        signerRoots: [0, 1, 2].map((i) => chains.get(i)!.root),
        signerNames: ["Treasurer", "Controller", "Board"],
        policy: { t1: 1, cap1: 100n * ADA, t2: 2, cap2: 500n * ADA, periodMs: 86_400_000n, mVault: 2, delayMs: 5_000n },
        depositLovelace: 2000n * ADA,
      },
      (p) => steps.push(p),
    );
    expect(steps.filter((p) => p.status === "included").map((p) => p.step)).toEqual(["settings", "prepare", "references", "create"]);
    // The reference scripts sit at pq_treasury's own address.
    const refHome = resolvePlutusScriptAddress(client.scripts(rec).pq, 0);
    const refUtxos = await provider.fetchAddressUTxOs(refHome);
    expect(refUtxos.length).toBe(2);
    expect(JSON.parse(JSON.stringify(rec))).toEqual(rec);

    let snap = (await client.snapshot(rec))!;
    expect(snap.lovelace).toBe(2000n * ADA);
    expect(recipientAddress(recipient(payeeAddress).data, 0)).toBe(payeeAddress);

    // A payment the client can refuse is refused before any key is used (second review, round eleven).
    await expect(client.act(rec, { action: "pay", recipient: recipient(payeeAddress), amount: 60n * ADA }, [2], chains)).rejects.toThrow(/recipient's address/);
    await expect(client.act(rec, { action: "pay", recipient: recipient(payeeAddress), amount: 60n * ADA }, [0, 2], new Map([[0, chains.get(0)!]]), payeeAddress)).rejects.toThrow(/no keychain for signer 2/);
    expect(chains.get(0)!.nextKey(0)).toBe(0);
    expect(chains.get(2)!.nextKey(0)).toBe(0);
    await client.act(rec, { action: "pay", recipient: recipient(payeeAddress), amount: 60n * ADA }, [2], chains, payeeAddress);
    expect(chains.get(2)!.nextKey(0)).toBe(1);
    await client.act(rec, { action: "queue", kind: { kind: "payout", recipient: recipient(payeeAddress), amount: 700n * ADA } }, [0, 1], chains);
    snap = (await client.snapshot(rec))!;
    const readyAt = snap.state.pending!.readyAt;
    while (BigInt(await chainTime(provider)) < readyAt + 25_000n) await sleep(2000);
    await client.act(rec, { action: "execute" }, [], chains);
    expect(lovelace(await provider.fetchAddressUTxOs(payeeAddress))).toBe(760n * ADA);

    await client.act(rec, { action: "queue", kind: { kind: "adminClose", recipient: recipient(payeeAddress) } }, [1, 2], chains);
    snap = (await client.snapshot(rec))!;
    while (BigInt(await chainTime(provider)) < snap.state.pending!.readyAt + 25_000n) await sleep(2000);
    const left = snap.lovelace;
    await client.executeClose(rec);
    expect(await client.snapshot(rec)).toBeUndefined();
    expect(lovelace(await provider.fetchAddressUTxOs(payeeAddress))).toBe(760n * ADA + left);
  }, 1_800_000);
});
