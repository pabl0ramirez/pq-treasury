import { serializeData, type UTxO } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "../contract.js";
import { actionToData, type PqState, recipient } from "./codec.js";
import { Keychain, MemoryUsedKeys } from "./keychain.js";
import {
  actionParts,
  collectSignatures,
  depositParts,
  executeCloseParts,
  CANCEL_RESERVE,
  closeParts,
  rewardAddressOf,
  rewardsWithdrawal,
  isKeyAddress,
  MAX_WINDOW_MS,
  MIN_DEPOSIT_LOVELACE,
  nextState,
  signedRef,
  stateProblem,
  type TreasuryDeployment,
  treasuryScripts,
  walletDatum,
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
      plutusData: serializeData(walletDatumToData(walletDatum(s.pqHash, st))),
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

  it("checks every signer before any signs, so a refused later signer costs no key (second review, round eleven)", () => {
    const chain = new Keychain(new Uint8Array(32).fill(7), new MemoryUsedKeys());
    const st: PqState = { ...base, signers: [chain.root, roots[1], roots[2]], nextIndex: [0, 0, 0] };
    expect(() => collectSignatures(new Map([[0, chain]]), [0, 1], s.pqHash, d.seed, { action: "cancel" }, st)).toThrow(/no keychain for signer 1/);
    expect(chain.nextKey(0)).toBe(0);
    const wrong = new Keychain(new Uint8Array(32).fill(8), new MemoryUsedKeys());
    expect(() => collectSignatures(new Map([[0, chain], [1, wrong]]), [0, 1], s.pqHash, d.seed, { action: "cancel" }, st)).toThrow(/does not match/);
    expect(chain.nextKey(0)).toBe(0);
    expect(collectSignatures(new Map([[0, chain]]), [0], s.pqHash, d.seed, { action: "cancel" }, st)[0].leaf).toBe(0);
    expect(chain.nextKey(0)).toBe(1);
  }, 120_000);
});

// Mirrors the on-chain rule found by the 12 December red team: a payment's
// validity range may span at most MAX_WINDOW_MS, so it cannot be dated back
// into an idle period to collect that period's allowance.
(hasBundledBlueprint() ? describe : describe.skip)("deposits", () => {
  const s = treasuryScripts(d);
  const walletUtxo: UTxO = {
    input: { txHash: "33".repeat(32), outputIndex: 0 },
    output: {
      address: s.walletAddress,
      amount: [{ unit: "lovelace", quantity: (100n * ADA).toString() }, { unit: s.walletUnit, quantity: "1" }],
      plutusData: serializeData(walletDatumToData(walletDatum(s.pqHash, base))),
    },
  };
  it("names pq_treasury as the wallet's one depositor", () => {
    const w = walletDatum(s.pqHash, base);
    expect(w.depositors.map((x) => x.scriptHash)).toEqual([s.pqHash]);
    // In the datum's CBOR: once as the spender, once as the depositor.
    expect(serializeData(walletDatumToData(w)).split(s.pqHash).length - 1).toBe(2);
  });
  it("encodes Deposit as the seventh action, after Create", () => {
    expect(actionToData({ action: "deposit" })).toEqual({ alternative: 6, fields: [] });
  });
  it("refuses a deposit below the minimum the script approves", () => {
    expect(() => depositParts(s, walletUtxo, MIN_DEPOSIT_LOVELACE - 1n)).toThrow(/at least 10 ADA/);
    expect(depositParts(s, walletUtxo, MIN_DEPOSIT_LOVELACE).length).toBe(3);
  });
  it("never queues a rewrite, and a deposit carries no signature", () => {
    const kind = { kind: "adminUpdate" as const, newDatumHash: "44".repeat(32) };
    const sigs = [{ signer: 0 }, { signer: 1 }] as never;
    expect(() => nextState(base, { action: "queue", kind }, sigs, bounds)).toThrow(/never queued/);
    expect(() => nextState(base, { action: "deposit" }, sigs, bounds)).toThrow(/no signature/);
    expect(nextState(base, { action: "deposit" }, [], bounds)).toEqual(base);
  });
});

describe("recipients are key addresses (second review, round three)", () => {
  const script = "addr_test1wqppq4fye96fpwfe27u6p6m546v26vx44ppmjkch75mxtxs3aemeh";
  it("tells a key address from a script address", () => {
    expect(isKeyAddress(alice)).toBe(true);
    expect(isKeyAddress(bob)).toBe(true);
    expect(isKeyAddress(script)).toBe(false);
  });
  it("refuses to pay, queue a payout or queue a close to a script address", () => {
    const noSig = { ...base, policy: { ...base.policy, t1: 0, mVault: 0 } };
    expect(() => nextState(noSig, { action: "pay", recipient: recipient(script), amount: 10n * ADA }, [], bounds)).toThrow(/key address/);
    expect(() => nextState(noSig, { action: "queue", kind: { kind: "payout", recipient: recipient(script), amount: 800n * ADA } }, [], bounds)).toThrow(/key address/);
    expect(() => nextState(noSig, { action: "queue", kind: { kind: "adminClose", recipient: recipient(script) } }, [], bounds)).toThrow(/key address/);
    expect(nextState(noSig, { action: "queue", kind: { kind: "adminClose", recipient: recipient(alice) } }, [], bounds).pending?.kind.kind).toBe("adminClose");
  });
});

describe("the last keys only cancel (second review, round four)", () => {
  const ref = { txHash: "11".repeat(32), outputIndex: 0 };
  const firstReserved = 1024 - CANCEL_RESERVE;
  const queue = { action: "queue" as const, kind: { kind: "payout" as const, recipient: recipient(alice), amount: 800n * ADA } };
  const stand = (leaf: number) => [{ signer: 0, leaf, keyHash: "", proof: [], signature: "" }];
  it("refuses a reserved key for anything but a cancel, in the state check", () => {
    const one = { ...base, policy: { ...base.policy, mVault: 1 } };
    expect(nextState(one, queue, stand(firstReserved - 1), bounds).nextIndex[0]).toBe(firstReserved);
    expect(() => nextState(one, queue, stand(firstReserved), bounds)).toThrow(/kept for cancelling/);
    expect(() => nextState(one, { action: "pay", recipient: recipient(alice), amount: ADA }, stand(1023), bounds)).toThrow(/kept for cancelling/);
    const pending = { ...base, pending: { kind: queue.kind, readyAt: 2_000_000n } };
    expect(nextState(pending, { action: "cancel" }, [...stand(1023), { ...stand(0)[0], signer: 1 }], bounds).nextIndex[0]).toBe(1024);
  });
  it("signs a queue below the reserve, refuses one in it, and cancels with a reserved key", () => {
    const chain = new Keychain(new Uint8Array(32).fill(7), new MemoryUsedKeys());
    const st = (from: number): PqState => ({ ...base, signers: [chain.root, roots[1], roots[2]], nextIndex: [from, 0, 0] });
    const chains = new Map([[0, chain]]);
    expect(collectSignatures(chains, [0], "ab".repeat(28), ref, queue, st(firstReserved - 1))[0].leaf).toBe(firstReserved - 1);
    expect(() => collectSignatures(chains, [0], "ab".repeat(28), ref, queue, st(firstReserved))).toThrow(/last 24 only cancel/);
    expect(collectSignatures(chains, [0], "ab".repeat(28), ref, { action: "cancel" }, st(firstReserved))[0].leaf).toBe(firstReserved);
  });
});

describe("cancels name the queued item (second review, round five)", () => {
  const ref = { txHash: "11".repeat(32), outputIndex: 0 };
  const moved = { txHash: "99".repeat(32), outputIndex: 1 };
  const waiting = { ...base, pending: { kind: { kind: "adminClose" as const, recipient: recipient(bob) }, readyAt: 2_000_000n } };
  it("signs a cancel over the queued item, whatever the wallet output, and everything else over the output", () => {
    const c = signedRef(ref, { action: "cancel" }, waiting);
    expect(c).toEqual(signedRef(moved, { action: "cancel" }, waiting));
    expect(c.txHash).not.toBe(ref.txHash);
    const other = { ...waiting, pending: { ...waiting.pending, readyAt: 2_000_001n } };
    expect(signedRef(ref, { action: "cancel" }, other)).not.toEqual(c);
    expect(signedRef(ref, { action: "raiseEmergency" }, waiting)).toEqual(ref);
  });
  it("refuses to raise the emergency while an item waits", () => {
    expect(() => nextState(waiting, { action: "raiseEmergency" }, [], bounds)).toThrow(/no emergency while an item is queued/);
  });
  it("refuses a payment while an item waits", () => {
    const one = { ...waiting, policy: { ...waiting.policy, t1: 0 } };
    expect(() => nextState(one, { action: "pay", recipient: recipient(alice), amount: ADA }, [], bounds)).toThrow(/no payment while an item is queued/);
  });
  it("refuses a deposit while an item waits", () => {
    expect(() => nextState(waiting, { action: "deposit" }, [], bounds)).toThrow(/no deposit while an item is queued/);
    expect(nextState(base, { action: "deposit" }, [], bounds)).toEqual(base);
  });
  it("checks every state rule before anything is created, a vault of one among them", () => {
    expect(stateProblem(base)).toBeUndefined();
    expect(stateProblem({ ...base, policy: { ...base.policy, t2: 1, mVault: 1 } })).toMatch(/at least two/);
    expect(stateProblem({ ...base, policy: { ...base.policy, periodMs: 600_000n } })).toMatch(/period/);
    expect(stateProblem({ ...base, signers: [roots[0], roots[0], roots[2]] })).toMatch(/same root/);
  });
});

describe("payment validity window", () => {
  const pay = { action: "pay" as const, recipient: recipient(alice), amount: 40n * ADA };
  it("accepts a range of exactly the widest window", () => {
    expect(() => nextState(base, pay, [], { lower: 1_000_000, upper: 1_000_000 + MAX_WINDOW_MS })).toThrow(/signature/);
    const st = nextState({ ...base, policy: { ...base.policy, t1: 0 } }, pay, [], { lower: 1_000_000, upper: 1_000_000 + MAX_WINDOW_MS });
    expect(st.periodSpent).toBe(40n * ADA);
  });
  it("refuses a range one ms wider, and one opened two days back", () => {
    const noSig = { ...base, policy: { ...base.policy, t1: 0 } };
    expect(() => nextState(noSig, pay, [], { lower: 1_000_000, upper: 1_000_001 + MAX_WINDOW_MS })).toThrow(/at most/);
    const now = 10 * 86_400_000;
    expect(() => nextState(noSig, pay, [], { lower: now - 2 * 86_400_000, upper: now + 300_000 })).toThrow(/at most/);
  });
});


// Ninth review: the ledger takes a reward account's whole balance or nothing,
// and anyone can pay into the script's account (a retiring pool's deposit), so
// every approval withdraws the balance the provider reports, never a fixed 0.
(hasBundledBlueprint() ? describe : describe.skip)("approvals withdraw the whole reward balance (second review, round nine)", () => {
  const s = treasuryScripts(d);
  const walletAt = (st: PqState, lovelace: bigint): UTxO => ({
    input: { txHash: "33".repeat(32), outputIndex: 0 },
    output: {
      address: s.walletAddress,
      amount: [
        { unit: "lovelace", quantity: lovelace.toString() },
        { unit: s.walletUnit, quantity: "1" },
      ],
      plutusData: serializeData(walletDatumToData(walletDatum(s.pqHash, st))),
    },
  });
  const settingsUtxo: UTxO = { input: { txHash: "44".repeat(32), outputIndex: 0 }, output: { address: alice, amount: [] } };
  const withdrawn = (parts: unknown): string[] =>
    [parts]
      .flat(Infinity as 1)
      .filter((p): p is { kind: string; amount: string } => (p as { kind?: string })?.kind === "withdrawal")
      .map((p) => String(p.amount));
  const queuedClose: PqState = { ...base, pending: { kind: { kind: "adminClose", recipient: recipient(bob) }, readyAt: 2_000_000n } };
  const pool = 500n * ADA;

  it("a cancel withdraws the balance, and 0 only when there is none", () => {
    const cancel = (rewards?: bigint) =>
      actionParts({
        s, walletUtxo: walletAt(queuedClose, 100n * ADA), settingsUtxo, members: [], action: { action: "cancel" },
        signatures: [], newState: { ...queuedClose, pending: null }, bounds, rewards,
      });
    expect(withdrawn(cancel(pool))).toEqual([pool.toString()]);
    expect(withdrawn(cancel())).toEqual(["0"]);
  });

  it("deposits, closes and their execution withdraw it too", () => {
    expect(withdrawn(depositParts(s, walletAt(base, 10n * ADA), MIN_DEPOSIT_LOVELACE, undefined, pool))).toEqual([pool.toString()]);
    expect(withdrawn(closeParts(s, d, walletAt(base, 10n * ADA), recipient(bob).data, undefined, pool))).toEqual([pool.toString()]);
    const late = { lower: 3_000_000, upper: 3_060_000 };
    expect(withdrawn(executeCloseParts(d, s, walletAt(queuedClose, 10n * ADA), bob, late, undefined, pool))).toEqual([pool.toString()]);
  });

  it("refuses a negative balance and names the script's own reward address", () => {
    expect(() => rewardsWithdrawal(s.pq, recipient(bob).data, -1n)).toThrow(/negative/);
    expect(rewardAddressOf(s, 0)).toMatch(/^stake_test1/);
    expect(rewardAddressOf(s, 1)).toMatch(/^stake1/);
  });
});
