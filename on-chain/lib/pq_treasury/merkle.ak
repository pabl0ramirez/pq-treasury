//// Merkle commitment of a signer's one-time keys.
////
//// leaf = blake2b_256(0x00 ++ key_hash), node = blake2b_256(0x01 ++ left ++ right).
//// The tags keep a leaf from ever being read as an inner node.

use aiken/builtin
use aiken/crypto.{blake2b_256}
use pq_treasury/types.{tree_height, tree_size}

pub fn leaf(key_hash: ByteArray) -> ByteArray {
  blake2b_256(builtin.cons_bytearray(0, key_hash))
}

pub fn node(left: ByteArray, right: ByteArray) -> ByteArray {
  blake2b_256(builtin.cons_bytearray(1, builtin.append_bytearray(left, right)))
}

/// The root reached from `key_hash` at position `index`, climbing `proof`.
/// Bit k of `index` says whether the node at level k is a right child.
pub fn root_from(key_hash: ByteArray, index: Int, proof: List<ByteArray>) -> ByteArray {
  climb(leaf(key_hash), index, proof)
}

fn climb(current: ByteArray, index: Int, proof: List<ByteArray>) -> ByteArray {
  when proof is {
    [] -> current
    [sibling, ..rest] ->
      if index % 2 == 0 {
        climb(node(current, sibling), index / 2, rest)
      } else {
        climb(node(sibling, current), index / 2, rest)
      }
  }
}

/// True if `key_hash` sits at `index` in a signer's tree whose root is
/// `root`. Every tree has the same shape (`tree_height` levels, `tree_size`
/// keys), so the proof must have exactly `tree_height` siblings of 32 bytes
/// and the index must be inside the tree.
pub fn member(
  root: ByteArray,
  key_hash: ByteArray,
  index: Int,
  proof: List<ByteArray>,
) -> Bool {
  and {
    index >= 0,
    index < tree_size,
    builtin.length_of_bytearray(key_hash) == 32,
    proof_ok(proof, tree_height),
    root_from(key_hash, index, proof) == root,
  }
}

fn proof_ok(proof: List<ByteArray>, remaining: Int) -> Bool {
  when proof is {
    [] -> remaining == 0
    [s, ..rest] ->
      builtin.length_of_bytearray(s) == 32 && proof_ok(rest, remaining - 1)
  }
}
