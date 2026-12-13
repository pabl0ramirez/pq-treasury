//// Types for the quantum-safe treasury spender script.
////
//// The state lives in the smart wallet datum, as this script's own entry in
//// the `spenders` map, so every payout moves it forward in the same
//// transaction that moves the money.

use aiken/crypto.{Hash, Blake2b_256}
use cardano/address.{Address}

/// The rules a treasury runs under. Fixed at creation; changed only by a
/// queued and delayed `AdminUpdate`.
pub type Policy {
  /// Signatures that release up to `cap1` per period (the allowance tier).
  t1: Int,
  /// Upper bound of spending per period for payouts with `t1` signatures.
  cap1: Int,
  /// Signatures that release up to `cap2` per period (the operational tier).
  t2: Int,
  /// Upper bound of spending per period for payouts with `t2` signatures.
  cap2: Int,
  /// Length of a spending period, in milliseconds.
  period_ms: Int,
  /// Signatures that queue a vault action or raise an emergency. Below the
  /// number of signers, so one lost signer cannot lock the treasury.
  m_vault: Int,
  /// Time a queued vault action waits before it can run, in milliseconds.
  delay_ms: Int,
}

/// What a queued vault item does when it runs.
pub type PendingKind {
  /// Pay `amount` lovelace to `recipient`, with no period limit.
  Payout { recipient: Address, amount: Int }
  /// Close the wallet: its token is burned and everything else it holds
  /// goes to `recipient`, in one output.
  AdminClose { recipient: Address }
  /// Rewrite the wallet datum to the one whose hash is `new_datum_hash`.
  /// Kept so the encoding of the other kinds does not move, but `Queue`
  /// refuses it: the wallet library requires a spender that stays listed to
  /// keep its `Data` unchanged, and a rewrite must change this script's
  /// state, so the wallet could never accept one. Signers are rotated and
  /// limits changed by closing the treasury and creating a new one.
  AdminUpdate { new_datum_hash: Hash<Blake2b_256, Data> }
}

pub type Pending {
  kind: PendingKind,
  /// Earliest time, in milliseconds, at which the item can run.
  ready_at: Int,
}

pub type PqState {
  /// One Merkle root per signer. Each root commits to 1024 one-time keys.
  signers: List<ByteArray>,
  /// For each signer, the index of the next unused one-time key.
  next_index: List<Int>,
  policy: Policy,
  /// Start of the current spending period, in milliseconds.
  period_start: Int,
  /// Lovelace paid out by `Pay` in the current period.
  period_spent: Int,
  /// At most one queued vault item.
  pending: Option<Pending>,
  /// Once raised, `Pay` is refused for good; only the vault path remains.
  emergency: Bool,
}

/// A signature by one signer with one of its unused one-time keys.
pub type PqSignature {
  /// Position of the signer in `signers`.
  signer: Int,
  /// Position of the key in the signer's tree: at or above the signer's
  /// `next_index`. Skipping ahead wastes keys but never reuses one, so a
  /// signer whose signature never landed moves on to a fresh key.
  leaf: Int,
  /// Hash of the one-time public key (the Merkle leaf before tagging).
  key_hash: ByteArray,
  /// Sibling hashes from the leaf up to the root, `tree_height` of them.
  proof: List<ByteArray>,
  /// Winternitz signature, 2144 bytes.
  signature: ByteArray,
}

pub type Action {
  /// A payout inside the allowance or operational tier.
  Pay { recipient: Address, amount: Int }
  /// Queue a vault item.
  Queue { kind: PendingKind }
  /// Run the queued item once its delay has passed. Needs no signature: it
  /// was approved when queued, and the delay is the window to cancel it.
  Execute
  /// Drop the queued item.
  Cancel
  /// Turn off `Pay` for good. Queued payouts and a queued close still run.
  RaiseEmergency
  /// Approve, as the wallet's admin, the one transaction that creates the
  /// wallet. Needs no signature: it is possible only while the wallet's seed
  /// is being spent, which happens once.
  Create
  /// Approve, as the wallet's only depositor, a deposit that adds at least
  /// `min_deposit_lovelace` and nothing but lovelace. Needs no signature.
  /// Without it anyone could deposit tokens of their own until every later
  /// spend runs out of budget, which would lock the treasury.
  Deposit
}

pub type PqRedeemer {
  action: Action,
  signatures: List<PqSignature>,
}

/// What every one-time key signs: the blake2b-256 hash of its CBOR.
pub type SignedPayload {
  tag: ByteArray,
  /// Hash of this script, so a signature for one treasury never fits another.
  instance: ByteArray,
  /// The wallet output being spent, so a signature fits exactly one state;
  /// for `Cancel`, the queued item instead (see `rules.signed_over`).
  wallet_ref_tx: ByteArray,
  wallet_ref_ix: Int,
  action: Action,
  signer: Int,
  leaf_index: Int,
}

pub const payload_tag: ByteArray = "PQ-TREASURY-v1"

/// Each signer's tree has 2^10 = 1024 one-time keys.
pub const tree_height: Int = 10

pub const tree_size: Int = 1024
