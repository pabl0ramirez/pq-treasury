// A signer's one-time keys. The signer software holds one 32-byte master
// secret; every key is derived from it, so the secret is all there is to back
// up. Nothing here leaves the signer's machine except public key hashes,
// Merkle proofs and signatures.
//
// A Winternitz key must sign ONCE. Two signatures by one key let anyone forge
// a third. The keychain therefore records a key as used BEFORE it returns a
// signature, through `UsedKeys`, and never signs with a key at or below the
// highest index it has recorded, whatever the chain says.
import { blake2b_256 } from "@harmoniclabs/crypto";

import { keyPairFromSeed, sign } from "../vendor/winternitz/wots.js";
import { type Action, message, type PqSignature, TREE_HEIGHT, TREE_SIZE, type WalletRef } from "./codec.js";
import { buildTree, proofOf } from "./merkle.js";

const hex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
const fromHex = (h: string): Uint8Array => {
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("a cached key hash is not 32 bytes of hex");
  return new Uint8Array(Buffer.from(h, "hex"));
};
const DOMAIN = new TextEncoder().encode("PQ-TREASURY-key-v1");

/** The seed of key `index`: H(domain ++ master ++ index as 4 bytes). */
export function keySeed(master: Uint8Array, index: number): Uint8Array {
  if (master.length !== 32) throw new RangeError("the master secret must be 32 bytes");
  const b = new Uint8Array(DOMAIN.length + 32 + 4);
  b.set(DOMAIN, 0);
  b.set(master, DOMAIN.length);
  new DataView(b.buffer).setUint32(DOMAIN.length + 32, index, false);
  return blake2b_256(b);
}

/** Where the signer records the highest key index it has ever signed with. */
export interface UsedKeys {
  /** -1 when no key was ever used. */
  highest(): number;
  /** Must be durable before it returns: a crash after it must not lose it. */
  record(index: number): void;
}

export class MemoryUsedKeys implements UsedKeys {
  private h = -1;
  highest(): number {
    return this.h;
  }
  record(index: number): void {
    if (index <= this.h) throw new Error(`key ${index} is not above the highest used key ${this.h}`);
    this.h = index;
  }
}

export class Keychain {
  readonly keyHashes: Uint8Array[];
  private readonly levels: Uint8Array[][];

  /**
   * Derive all 1024 keys from `master` (seconds of work), or take them from
   * `cachedKeyHashes`, a copy of an earlier `keyHashes` kept beside the master
   * secret. The cache is checked against `master` at five keys, which refuses
   * a cache from another master. Any other change to the cache changes the
   * Merkle root; `collectSignatures` refuses a keychain whose root is not the
   * treasury's, and the script refuses a proof that does not reach that root,
   * so a damaged cache cannot sign anything that lands.
   */
  constructor(
    private readonly master: Uint8Array,
    private readonly used: UsedKeys,
    size: number = TREE_SIZE,
    cachedKeyHashes?: readonly string[],
  ) {
    if (size !== TREE_SIZE) throw new RangeError(`the on-chain tree holds ${TREE_SIZE} keys`);
    if (cachedKeyHashes) {
      if (cachedKeyHashes.length !== size) throw new Error(`the key cache holds ${cachedKeyHashes.length} keys, not ${size}`);
      this.keyHashes = cachedKeyHashes.map(fromHex);
      for (const i of [0, size - 1, 257, 512, 769]) {
        if (hex(keyPairFromSeed(keySeed(master, i)).publicKeyHash) !== cachedKeyHashes[i]) {
          throw new Error(`the key cache does not belong to this master secret (key ${i})`);
        }
      }
    } else {
      this.keyHashes = Array.from({ length: size }, (_, i) => keyPairFromSeed(keySeed(master, i)).publicKeyHash);
    }
    this.levels = buildTree(this.keyHashes);
  }

  /** The key hashes as hex, to cache beside the master secret. */
  keyHashesHex(): string[] {
    return this.keyHashes.map(hex);
  }

  /** The Merkle root the treasury's state holds for this signer. */
  get root(): string {
    return hex(this.levels[TREE_HEIGHT][0]);
  }

  /** The key to sign with next: the first one past both the chain's next_index and every key this signer has used. */
  nextKey(chainNextIndex: number): number {
    return Math.max(chainNextIndex, this.used.highest() + 1);
  }

  /**
   * Sign `action` for the wallet output `walletRef` of treasury `instance`, as
   * signer number `signer`, with key `leafIndex` (see `nextKey`). Refuses a
   * key at or below one already used, even if its transaction never landed.
   */
  sign(instance: string, walletRef: WalletRef, action: Action, signer: number, leafIndex: number): PqSignature {
    if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= TREE_SIZE) {
      throw new RangeError(`key index ${leafIndex} is outside the tree`);
    }
    if (leafIndex <= this.used.highest()) {
      throw new Error(
        `key ${leafIndex} may already have signed (highest used is ${this.used.highest()}); ` +
          "rotate this signer instead of signing again",
      );
    }
    this.used.record(leafIndex);
    const kp = keyPairFromSeed(keySeed(this.master, leafIndex));
    const msg = message(instance, walletRef, action, signer, leafIndex);
    return {
      signer,
      leaf: leafIndex,
      keyHash: hex(kp.publicKeyHash),
      proof: proofOf(this.levels, leafIndex).map(hex),
      signature: hex(sign(kp.secretKey, msg)),
    };
  }
}
