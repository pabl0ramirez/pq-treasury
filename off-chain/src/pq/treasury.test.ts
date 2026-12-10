import { serializeData, type UTxO } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../contract.js";
import { type PqState, recipient, stateToData } from "./codec.js";
import { Keychain, MemoryUsedKeys } from "./keychain.js";
import {
  actionParts,
  collectSignatures,
  executeCloseParts,
  type TreasuryDeployment,
  treasuryScripts,
} from "./treasury.js";

// The builder's own refusals: each names what is wrong before any transaction
// is built. No devnet needed.

const ADA = 1_000_000n;
const alice = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const bob = "addr_test1qrlypdgcewmkghcrxmdyvvq940qn9st30q3lkmhu0m7kd58t2zvyc5dc8c6dqtuhx5n6gw73h4dsgml7kj23xeg406sqy98wc4";
const d: TreasuryDeployment = {
  seed: { txHash: "11".repeat(32), outputIndex: 0 },
  settingsPolicy: "22".repeat(28),
  settingsTokenName: "",
  walletTokenName: "74",
  networkId: 0,
};
const roots = ["aa", "bb", "cc"].map((b) => b.repeat(32));
const base: PqState = {
  signers: roots,
  nextIndex: [0, 0, 0],
  policy: { t1: 1, cap1: 100n * ADA, t2: 2, cap2: 500n * ADA, periodMs: 86_400_000n, mVault: 2, delayMs: 5_000n },
  periodStart: 0n,
  periodSpent: 0n,
  pending: null,
  emergency: false,
};
const bounds = { lower: 1_000_000, upper: 1_060_000 };

(hasBundledBlueprint() ? describe : describe.skip)("treasury builder refusals", () => {
  const s = treasuryScripts(d);
  const walletAt = (st: PqState, lovelace: bigint): UTxO => ({
    input: { txHash: "33".repeat(32), outputIndex: 0 },
    output: {
      address: s.walletAddress,
      amount: [
        { unit: "lovelace", quantity: lovelace.toString() },
        { unit: s.walletUnit, quantity: "1" },
      ],
      plutusData: serializeData(walletDatumToData({ spenders: [{ scriptHash: s.pqHash, data: stateToData(st) }], depositors: [] })),
    },
  });
  const settingsUtxo: UTxO = { input: { txHash: "44".repeat(32), outputIndex: 0 }, output: { address: alice, amount: [] } };
  const queued = (amount: bigint, to: string, readyAt = 2_000_000n): PqState => ({
    ...base,
    pending: { kind: { kind: "payout", recipient: recipient(to), amount }, readyAt },
  });
  const execute = (st: PqState, payout?: { address: string; lovelace: bigint }) =>
    actionParts({
      s, walletUtxo: walletAt(st, 1000n * ADA), settingsUtxo, members: [], action: { action: "execute" },
      signatures: [], newState: { ...st, pending: null }, bounds: { lower: 3_000_000, upper: 3_060_000 }, payout,
    });

  it("refuses a payout larger than the wallet holds", () => {
    expect(() =>
      actionParts({
        s, walletUtxo: walletAt(base, 50n * ADA), settingsUtxo, members: [], action: { action: "pay", recipient: recipient(bob), amount: 60n * ADA },
        signatures: [], newState: base, bounds, payout: { address: bob, lovelace: 60n * ADA },
      }),
    ).toThrow(/does not fit/);
  });

  it("builds the queued payout, and refuses another amount or recipient", () => {
    expect(execute(queued(800n * ADA, bob), { address: bob, lovelace: 800n * ADA }).length).toBeGreaterThan(0);
    expect(() => execute(queued(800n * ADA, bob), { address: bob, lovelace: 900n * ADA })).toThrow(/queued payout is/);
    expect(() => execute(queued(800n * ADA, bob), { address: alice, lovelace: 800n * ADA })).toThrow(/another recipient/);
    expect(() => execute(queued(800n * ADA, bob))).toThrow(/needs its recipient/);
  });

  it("refuses to run a queued close as a payout", () => {
    const closing: PqState = { ...base, pending: { kind: { kind: "adminClose", recipient: recipient(bob) }, readyAt: 2_000_000n } };
    expect(() => execute(closing)).toThrow(/its own parts/);
  });

  it("refuses a close that is not queued, not ready, or to someone else", () => {
    const closing = (readyAt: bigint): PqState => ({ ...base, pending: { kind: { kind: "adminClose", recipient: recipient(bob) }, readyAt } });
    const late = { lower: 3_000_000, upper: 3_060_000 };
    expect(() => executeCloseParts(d, s, walletAt(base, 10n * ADA), bob, late)).toThrow(/no close is queued/);
    expect(() => executeCloseParts(d, s, walletAt(closing(5_000_000n), 10n * ADA), bob, late)).toThrow(/not ready/);
    expect(() => executeCloseParts(d, s, walletAt(closing(2_000_000n), 10n * ADA), alice, late)).toThrow(/another recipient/);
    expect(executeCloseParts(d, s, walletAt(closing(2_000_000n), 10n * ADA), bob, late).length).toBeGreaterThan(0);
  });

  it("refuses a signer the treasury does not have", () => {
    const chains = new Map<number, Keychain>();
    expect(() => collectSignatures(chains, [3], s.pqHash, d.seed, { action: "cancel" }, base)).toThrow(/no keychain/);
    chains.set(3, {} as Keychain);
    expect(() => collectSignatures(chains, [3], s.pqHash, d.seed, { action: "cancel" }, base)).toThrow(/no signer 3/);
  });

  it("refuses a state with no valid next key for the signer", () => {
    const chain = new Keychain(new Uint8Array(32).fill(9), new MemoryUsedKeys());
    const st: PqState = { ...base, signers: [chain.root, roots[1], roots[2]], nextIndex: [-1, 0, 0] };
    expect(() => collectSignatures(new Map([[0, chain]]), [0], s.pqHash, d.seed, { action: "cancel" }, st)).toThrow(/no valid next key/);
  }, 60_000);
});
