import { serializeData } from "@meshsdk/core";
import { walletDatumToData } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import { type PqState, stateFromWalletDatum, stateToData } from "./codec.js";
import { Keychain, keySeed, MemoryUsedKeys } from "./keychain.js";
import { rootFrom } from "./merkle.js";

const master = new Uint8Array(32).fill(7);
const instance = "ab".repeat(28);
const walletRef = { txHash: "cd".repeat(32), outputIndex: 0 };
const action = { action: "cancel" } as const;

describe("keychain", () => {
  let used: MemoryUsedKeys;
  let chain: Keychain;
  beforeAll(() => {
    used = new MemoryUsedKeys();
    chain = new Keychain(master, used);
  }, 60_000);

  it("proves each signature's key under its own root", () => {
    const sig = chain.sign(instance, walletRef, action, 0, 3);
    const root = rootFrom(Buffer.from(sig.keyHash, "hex"), 3, sig.proof.map((p) => Buffer.from(p, "hex")));
    expect(Buffer.from(root).toString("hex")).toBe(chain.root);
    expect(used.highest()).toBe(3);
  });

  it("refuses to sign again with a key at or below the highest used", () => {
    expect(() => chain.sign(instance, walletRef, action, 0, 3)).toThrow(/may already have signed/);
    expect(() => chain.sign(instance, walletRef, action, 0, 1)).toThrow(/may already have signed/);
    expect(used.highest()).toBe(3);
  });

  it("refuses an index outside the tree", () => {
    expect(() => chain.sign(instance, walletRef, action, 0, 1024)).toThrow(/outside the tree/);
  });

  it("restores from its cached key hashes to the same root, and signs the same", () => {
    const restored = new Keychain(master, new MemoryUsedKeys(), 1024, chain.keyHashesHex());
    expect(restored.root).toBe(chain.root);
    const a = restored.sign(instance, walletRef, action, 0, 9);
    const b = chain.sign(instance, walletRef, action, 0, 9);
    expect(a).toEqual(b);
  });

  it("refuses a key cache from another master or of the wrong size", () => {
    const hashes = chain.keyHashesHex();
    expect(() => new Keychain(new Uint8Array(32).fill(8), new MemoryUsedKeys(), 1024, hashes)).toThrow(/does not belong/);
    expect(() => new Keychain(master, new MemoryUsedKeys(), 1024, hashes.slice(1))).toThrow(/holds 1023 keys/);
    const swapped = [...hashes];
    swapped[512] = hashes[511];
    expect(() => new Keychain(master, new MemoryUsedKeys(), 1024, swapped)).toThrow(/key 512/);
  });

  it("derives different keys for different indexes and masters", () => {
    const a = Buffer.from(keySeed(master, 0)).toString("hex");
    expect(Buffer.from(keySeed(master, 1)).toString("hex")).not.toBe(a);
    expect(Buffer.from(keySeed(new Uint8Array(32).fill(8), 0)).toString("hex")).not.toBe(a);
    expect(() => keySeed(new Uint8Array(31), 0)).toThrow(/32 bytes/);
  });
});

describe("state codec", () => {
  const state: PqState = {
    signers: ["11".repeat(32), "22".repeat(32), "33".repeat(32)],
    nextIndex: [4, 0, 9],
    policy: { t1: 1, cap1: 10n, t2: 2, cap2: 20n, periodMs: 1000n, mVault: 2, delayMs: 50n },
    periodStart: 123n,
    periodSpent: 7n,
    pending: { kind: { kind: "adminUpdate", newDatumHash: "44".repeat(32) }, readyAt: 999n },
    emergency: true,
  };
  const datum = (scriptHash: string) =>
    serializeData(walletDatumToData({ spenders: [{ scriptHash, data: stateToData(state) }], depositors: [] }), "Mesh");

  it("reads back the state it wrote from a wallet datum", () => {
    expect(stateFromWalletDatum(datum(instance), instance)).toEqual(state);
  });

  it("refuses a wallet datum that does not list this script", () => {
    expect(() => stateFromWalletDatum(datum("ef".repeat(28)), instance)).toThrow(/does not list/);
  });
});
