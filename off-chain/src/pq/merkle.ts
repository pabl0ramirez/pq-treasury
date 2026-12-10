// Merkle commitment of a signer's one-time keys; mirrors on-chain/lib/
// pq_treasury/merkle.ak. leaf = H(0x00 ++ key_hash), node = H(0x01 ++ l ++ r).
import { blake2b_256 } from "@harmoniclabs/crypto";

const H = (b: Uint8Array): Uint8Array => blake2b_256(b);

export function leaf(keyHash: Uint8Array): Uint8Array {
  const b = new Uint8Array(33);
  b[0] = 0;
  b.set(keyHash, 1);
  return H(b);
}

export function node(left: Uint8Array, right: Uint8Array): Uint8Array {
  const b = new Uint8Array(65);
  b[0] = 1;
  b.set(left, 1);
  b.set(right, 33);
  return H(b);
}

/** All levels of the tree, leaves first; `levels[height][0]` is the root. */
export function buildTree(keyHashes: Uint8Array[]): Uint8Array[][] {
  const n = keyHashes.length;
  if (n === 0 || (n & (n - 1)) !== 0) throw new RangeError("the number of keys must be a power of two");
  const levels: Uint8Array[][] = [keyHashes.map(leaf)];
  while (levels[levels.length - 1].length > 1) {
    const below = levels[levels.length - 1];
    const above: Uint8Array[] = [];
    for (let i = 0; i < below.length; i += 2) above.push(node(below[i], below[i + 1]));
    levels.push(above);
  }
  return levels;
}

export function proofOf(levels: Uint8Array[][], index: number): Uint8Array[] {
  const proof: Uint8Array[] = [];
  let i = index;
  for (let level = 0; level < levels.length - 1; level++) {
    proof.push(levels[level][i ^ 1]);
    i >>= 1;
  }
  return proof;
}

export function rootFrom(keyHash: Uint8Array, index: number, proof: Uint8Array[]): Uint8Array {
  let current = leaf(keyHash);
  let i = index;
  for (const sibling of proof) {
    current = i % 2 === 0 ? node(current, sibling) : node(sibling, current);
    i >>= 1;
  }
  return current;
}
