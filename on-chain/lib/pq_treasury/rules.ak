//// The rules of the quantum-safe treasury.
////
//// The script runs in two places. As a spender (withdraw-0) it must approve
//// every payout of the smart wallet. As the wallet's admin it must approve
//// closing the wallet or rewriting its datum. The wallet library accepts the
//// admin whenever this script runs in the transaction, whatever it was asked
//// to do, so every action here first checks which wallet redeemer it is paired
//// with: a payout approval can never stand in for a close or an update.

use aiken/builtin
use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash, blake2b_256}
use aiken/interval.{Finite}
use cardano/address.{Address, Script}
use cardano/assets.{Assets}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/smart_wallet/types as wallet
use pq_treasury/merkle
use pq_treasury/types.{
  Action, AdminClose, AdminUpdate, Cancel, Execute, Pay, Payout, Pending,
  Create, PqRedeemer, PqSignature, PqState, Queue, RaiseEmergency,
  SignedPayload,
  payload_tag, tree_size,
}
use vendor/winternitz/wots

// ## Locating the wallet

/// True if `output` is a smart wallet UTxO listing `own_hash` as a spender:
/// a script address, a token of that script's own policy (only the wallet's
/// one-shot mint can make one), and an inline wallet datum naming us.
pub fn lists_us(output: Output, own_hash: ScriptHash) -> Bool {
  when output.address.payment_credential is {
    Script(policy) ->
      when output.datum is {
        InlineDatum(raw) ->
          if raw is datum: wallet.WalletDatum {
            pairs.has_key(datum.spenders, own_hash) && !dict.is_empty(
              assets.tokens(output.value, policy),
            )
          } else {
            False
          }
        _ -> False
      }
    _ -> False
  }
}

/// The one wallet input this script answers for. A transaction that spends
/// two wallets naming this script is refused: an approval always belongs to
/// exactly one wallet.
pub fn wallet_input(inputs: List<Input>, own_hash: ScriptHash) -> Input {
  expect [input] = list.filter(inputs, fn(i) { lists_us(i.output, own_hash) })
  input
}

/// The one output that continues the wallet.
pub fn continuation(
  outputs: List<Output>,
  wallet_address: Address,
  own_hash: ScriptHash,
) -> Output {
  expect [output] =
    list.filter(
      outputs,
      fn(o) { o.address == wallet_address && lists_us(o, own_hash) },
    )
  output
}

/// This script's state, read from its entry in the wallet datum.
pub fn own_state(output: Output, own_hash: ScriptHash) -> PqState {
  expect InlineDatum(raw) = output.datum
  expect datum: wallet.WalletDatum = raw
  expect Some(data) = pairs.get_first(datum.spenders, own_hash)
  expect state: PqState = data
  state
}

/// How the wallet input itself is being spent.
fn wallet_redeemer(self: Transaction, input: Input) -> wallet.SpendRedeemer {
  expect Some(raw) =
    pairs.get_first(
      self.redeemers,
      transaction.Spend(input.output_reference),
    )
  expect redeemer: wallet.SpendRedeemer = raw
  redeemer
}

fn is_spend(redeemer: wallet.SpendRedeemer) -> Bool {
  when redeemer is {
    wallet.Spend -> True
    _ -> False
  }
}

// ## Signatures

/// The 32 bytes a one-time key signs.
pub fn message(
  own_hash: ScriptHash,
  wallet_ref: OutputReference,
  action: Action,
  signer: Int,
  leaf_index: Int,
) -> ByteArray {
  let payload =
    SignedPayload {
      tag: payload_tag,
      instance: own_hash,
      wallet_ref_tx: wallet_ref.transaction_id,
      wallet_ref_ix: wallet_ref.output_index,
      action,
      signer,
      leaf_index,
    }
  blake2b_256(cbor.serialise(payload))
}

/// Every signature is by a distinct signer (ids strictly increasing), with a
/// key at or above that signer's `next_index`, proven in its tree, over this
/// action.
pub fn signatures_valid(
  state: PqState,
  signatures: List<PqSignature>,
  own_hash: ScriptHash,
  wallet_ref: OutputReference,
  action: Action,
  previous: Int,
) -> Bool {
  when signatures is {
    [] -> True
    [s, ..rest] -> {
      expect Some(root) = list.at(state.signers, s.signer)
      expect Some(unused_from) = list.at(state.next_index, s.signer)
      and {
        s.signer > previous,
        s.leaf >= unused_from,
        merkle.member(root, s.key_hash, s.leaf, s.proof),
        wots.verify(
          s.key_hash,
          message(own_hash, wallet_ref, action, s.signer, s.leaf),
          s.signature,
        ),
        signatures_valid(state, rest, own_hash, wallet_ref, action, s.signer),
      }
    }
  }
}

/// Each signer that signed moves past the key it used. A key is never used
/// twice, and no key below a used one can be used later.
pub fn bump(next_index: List<Int>, signatures: List<PqSignature>) -> List<Int> {
  list.indexed_map(
    next_index,
    fn(i, n) {
      when list.find(signatures, fn(s) { s.signer == i }) is {
        Some(s) -> s.leaf + 1
        None -> n
      }
    },
  )
}

// ## State

/// A state any treasury may be in.
pub fn state_valid(state: PqState) -> Bool {
  let n = list.length(state.signers)
  let p = state.policy
  and {
    n >= 2,
    list.all(state.signers, fn(root) { builtin.length_of_bytearray(root) == 32 }),
    list.length(state.next_index) == n,
    list.all(state.next_index, fn(i) { i >= 0 && i <= tree_size }),
    1 <= p.t1,
    p.t1 <= p.t2,
    p.t2 <= p.m_vault,
    // m < n: one lost signer never locks the vault.
    p.m_vault < n,
    0 <= p.cap1,
    p.cap1 <= p.cap2,
    p.period_ms > 0,
    p.delay_ms > 0,
    state.period_spent >= 0,
  }
}

/// The state a new treasury starts in.
pub fn initial_state_valid(state: PqState) -> Bool {
  and {
    state_valid(state),
    list.all(state.next_index, fn(i) { i == 0 }),
    state.period_spent == 0,
    state.pending == None,
    !state.emergency,
  }
}

/// Signatures that cancel a queued item: the smallest group that the
/// remaining signers could not outvote (n - m + 1). One rogue signer cannot
/// veto the others; a group large enough to block the vault anyway can.
pub fn cancel_threshold(state: PqState) -> Int {
  list.length(state.signers) - state.policy.m_vault + 1
}

// ## Time and value

fn lower(self: Transaction) -> Int {
  expect Finite(t) = self.validity_range.lower_bound.bound_type
  t
}

fn upper(self: Transaction) -> Int {
  expect Finite(t) = self.validity_range.upper_bound.bound_type
  t
}

/// The datum a payout or close output carries: the reference of the wallet
/// input it is paid from. The ledger never lets two inputs share a reference,
/// so two payouts this script approves in one transaction can never count the
/// same output (double satisfaction). Another script that does not check such
/// a tag could still count this output as its own; that puts its funds at
/// risk, not this wallet's.
pub fn payout_tag(wallet_ref: OutputReference) -> Data {
  let tag: Data = wallet_ref
  tag
}

/// The wallet paid exactly `amount` lovelace out, kept every other asset, and
/// an output to `recipient` tagged with this wallet input carries at least
/// `amount`.
pub fn paid_out(
  before: Assets,
  after: Assets,
  outputs: List<Output>,
  recipient: Address,
  amount: Int,
  wallet_ref: OutputReference,
) -> Bool {
  let tag = InlineDatum(payout_tag(wallet_ref))
  and {
    amount > 0,
    assets.lovelace_of(before) - assets.lovelace_of(after) == amount,
    assets.without_lovelace(before) == assets.without_lovelace(after),
    list.any(
      outputs,
      fn(o) {
        o.address == recipient && o.datum == tag && assets.lovelace_of(o.value) >= amount
      },
    ),
  }
}

/// On close, one output to `recipient`, tagged with the wallet input, holds
/// all the wallet's lovelace and every asset except the wallet's own token,
/// which is burned.
fn closed_to(
  wallet_output: Output,
  outputs: List<Output>,
  recipient: Address,
  wallet_ref: OutputReference,
) -> Bool {
  expect Script(policy) = wallet_output.address.payment_credential
  let tag = InlineDatum(payout_tag(wallet_ref))
  let kept =
    assets.flatten(wallet_output.value)
      |> list.filter(fn(a) { a.1st != assets.ada_policy_id && a.1st != policy })
  list.any(
    outputs,
    fn(o) {
      o.address == recipient && o.datum == tag && assets.lovelace_of(o.value) >= assets.lovelace_of(
        wallet_output.value,
      ) && list.all(
        kept,
        fn(a) { assets.quantity_of(o.value, a.1st, a.2nd) >= a.3rd },
      )
    },
  )
}

/// A rewrite never moves a kept signer back to a key it may already have
/// used, wherever that signer's root sits in the new list.
fn no_rollback(old: PqState, new: PqState) -> Bool {
  let old_pairs = list.zip(old.signers, old.next_index)
  list.all(
    list.zip(new.signers, new.next_index),
    fn(entry) {
      let (root, new_i) = entry
      list.all(
        old_pairs,
        fn(o) {
          let (old_root, old_i) = o
          old_root != root || new_i >= old_i
        },
      )
    },
  )
}

// ## The withdraw-0 approval

pub fn authorize(
  seed: OutputReference,
  own_hash: ScriptHash,
  redeemer: PqRedeemer,
  self: Transaction,
) -> Bool {
  when redeemer.action is {
    Create -> and {
        redeemer.signatures == [],
        creating(seed, own_hash, self),
      }
    _ -> authorize_existing(own_hash, redeemer, self)
  }
}

/// The transaction that creates the wallet: the seed is spent, no wallet
/// naming this script is spent, and exactly one output is a new wallet naming
/// it, in a valid initial state.
pub fn creating(seed: OutputReference, own_hash: ScriptHash, self: Transaction) -> Bool {
  expect [o] = list.filter(self.outputs, fn(o) { lists_us(o, own_hash) })
  and {
    list.any(self.inputs, fn(i) { i.output_reference == seed }),
    !list.any(self.inputs, fn(i) { lists_us(i.output, own_hash) }),
    initial_state_valid(own_state(o, own_hash)),
  }
}

fn authorize_existing(
  own_hash: ScriptHash,
  redeemer: PqRedeemer,
  self: Transaction,
) -> Bool {
  let w = wallet_input(self.inputs, own_hash)
  let state = own_state(w.output, own_hash)
  let policy = state.policy
  let wallet_spend = wallet_redeemer(self, w)
  let sigs = redeemer.signatures
  let k = list.length(sigs)
  let signed =
    signatures_valid(
      state,
      sigs,
      own_hash,
      w.output_reference,
      redeemer.action,
      -1,
    )
  let bumped = bump(state.next_index, sigs)

  when redeemer.action is {
    Pay { recipient, amount } -> {
      let now = lower(self)
      let (start, spent) =
        if now >= state.period_start + policy.period_ms {
          (now, amount)
        } else {
          (state.period_start, state.period_spent + amount)
        }
      let cap =
        if k >= policy.t2 {
          policy.cap2
        } else {
          policy.cap1
        }
      let c = continuation(self.outputs, w.output.address, own_hash)
      and {
        is_spend(wallet_spend),
        !state.emergency,
        k >= policy.t1,
        signed,
        spent <= cap,
        paid_out(w.output.value, c.value, self.outputs, recipient, amount, w.output_reference),
        own_state(c, own_hash) == PqState {
          ..state,
          next_index: bumped,
          period_start: start,
          period_spent: spent,
        },
      }
    }

    Queue { kind } -> {
      let c = continuation(self.outputs, w.output.address, own_hash)
      let kind_ok =
        when kind is {
          Payout { amount, .. } -> amount > 0
          _ -> True
        }
      and {
        is_spend(wallet_spend),
        k >= policy.m_vault,
        signed,
        state.pending == None,
        kind_ok,
        c.value == w.output.value,
        own_state(c, own_hash) == PqState {
          ..state,
          next_index: bumped,
          pending: Some(Pending { kind, ready_at: upper(self) + policy.delay_ms }),
        },
      }
    }

    Execute -> {
      expect Some(Pending { kind, ready_at }) = state.pending
      expect [] = sigs
      expect lower(self) >= ready_at
      when kind is {
        Payout { recipient, amount } -> {
          let c = continuation(self.outputs, w.output.address, own_hash)
          and {
            is_spend(wallet_spend),
            paid_out(w.output.value, c.value, self.outputs, recipient, amount, w.output_reference),
            own_state(c, own_hash) == PqState { ..state, pending: None },
          }
        }
        AdminClose { recipient } ->
          when wallet_spend is {
            wallet.Close -> closed_to(w.output, self.outputs, recipient, w.output_reference)
            _ -> False
          }
        AdminUpdate { new_datum_hash } ->
          when wallet_spend is {
            wallet.UpdatePermissions { out_ix } -> {
              expect Some(o) = list.at(self.outputs, out_ix)
              expect InlineDatum(raw) = o.datum
              expect datum: wallet.WalletDatum = raw
              // This script stays the wallet's admin whatever the datum says,
              // and it finds its wallet through the datum, so a rewrite must
              // keep it listed. To leave, close the wallet instead.
              expect Some(data) = pairs.get_first(datum.spenders, own_hash)
              expect new_state: PqState = data
              let kept_state_ok =
                and {
                  state_valid(new_state),
                  new_state.pending == None,
                  no_rollback(state, new_state),
                }
              and {
                blake2b_256(cbor.serialise(raw)) == new_datum_hash,
                o.address == w.output.address,
                o.value == w.output.value,
                kept_state_ok,
              }
            }
            _ -> False
          }
      }
    }

    Cancel -> {
      let c = continuation(self.outputs, w.output.address, own_hash)
      and {
        is_spend(wallet_spend),
        state.pending != None,
        k >= cancel_threshold(state),
        signed,
        c.value == w.output.value,
        own_state(c, own_hash) == PqState {
          ..state,
          next_index: bumped,
          pending: None,
        },
      }
    }

    Create -> False

    RaiseEmergency -> {
      let c = continuation(self.outputs, w.output.address, own_hash)
      and {
        is_spend(wallet_spend),
        !state.emergency,
        k >= policy.m_vault,
        signed,
        c.value == w.output.value,
        own_state(c, own_hash) == PqState {
          ..state,
          next_index: bumped,
          emergency: True,
        },
      }
    }
  }
}

// ## Registration of the script's credential
//
// The ledger checks withdrawals before certificates, so a credential cannot be
// registered and withdrawn from in one transaction. A treasury is therefore
// made in two steps. "Prepare" registers the credential while nothing names
// it. "Create" withdraws 0 (this script approves the wallet's creation as its
// admin), then unregisters and registers the credential again, which is how
// the wallet sees its spender published in the creating transaction.

pub fn publish_ok(
  seed: OutputReference,
  certificate: Certificate,
  self: Transaction,
) -> Bool {
  when certificate is {
    RegisterCredential { credential: Script(own_hash), .. } -> {
      let names_us = fn(o: Output) { lists_us(o, own_hash) }
      let seed_spent =
        list.any(self.inputs, fn(i) { i.output_reference == seed })
      if seed_spent {
        creating(seed, own_hash, self)
      } else {
        // Prepare: nothing names this script yet, so registering it changes
        // nothing but who paid the deposit.
        !list.any(self.outputs, names_us) && !list.any(
          self.inputs,
          fn(i) { names_us(i.output) },
        )
      }
    }
    UnregisterCredential { credential: Script(own_hash), .. } -> {
      let approved = pairs.has_key(self.withdrawals, Script(own_hash))
      let seed_spent =
        list.any(self.inputs, fn(i) { i.output_reference == seed })
      if seed_spent {
        // Create: unregistered only to be registered again in this
        // transaction, beside this script's own approval of the creation.
        let registered_again =
          list.any(
            self.certificates,
            fn(c) {
              when c is {
                RegisterCredential { credential: Script(h), .. } -> h == own_hash
                _ -> False
              }
            },
          )
        approved && registered_again && creating(seed, own_hash, self)
      } else {
        let w = wallet_input(self.inputs, own_hash)
        let admin_path =
          when wallet_redeemer(self, w) is {
            wallet.Close -> True
            wallet.UpdatePermissions { .. } -> True
            _ -> False
          }
        admin_path && approved
      }
    }
    _ -> False
  }
}
