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
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{Assets}
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/smart_wallet/types as wallet
use pq_treasury/merkle
use pq_treasury/types.{
  Action, AdminClose, AdminUpdate, Cancel, Create, Deposit, Execute, Pay,
  Payout, Pending, PqRedeemer, PqSignature, PqState, Queue, RaiseEmergency,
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

/// The output reference a signature names. Every action names the wallet
/// output it spends, except `Cancel`, which names the queued item instead (its
/// hash, as a reference with index 0). A deposit or a payment that moves the
/// wallet output then cannot make a cancel's signatures stale, so whoever
/// queued an item cannot keep its cancel from landing by moving the output
/// until the delay ends (second review, round five). A cancel signature still
/// signs once: its key must be at or above the signer's `next_index`.
pub fn signed_over(
  wallet_ref: OutputReference,
  action: Action,
  pending: Option<Pending>,
) -> OutputReference {
  when (action, pending) is {
    (Cancel, Some(p)) ->
      OutputReference {
        transaction_id: blake2b_256(cbor.serialise(p)),
        output_index: 0,
      }
    _ -> wallet_ref
  }
}

/// The last keys of every tree sign only `Cancel`. Anyone holding a signer's
/// secret could otherwise sign with that signer's last key, moving its
/// `next_index` to the end of the tree, so the signer's owner could never sign
/// again, not even to cancel what the thief queued. Every other action must use
/// a key below the reserve, so a thief who burns the reserve with a cancel can
/// no longer queue anything.
pub const cancel_reserve: Int = 24

pub fn leaf_allowed(action: Action, leaf: Int) -> Bool {
  when action is {
    Cancel -> True
    _ -> leaf < tree_size - cancel_reserve
  }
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
        leaf_allowed(action, s.leaf),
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
    // At most five signers, so every action fits in a transaction: a
    // signature with its proof is about 2.6 KB, six of them are over the
    // 16,384-byte limit, and a cancel needs n - m_vault + 1 of them.
    n <= max_signers,
    list.all(state.signers, fn(root) { builtin.length_of_bytearray(root) == 32 }),
    // Each tree once: a tree listed twice would count as two signers and let
    // one one-time key sign twice.
    list.length(list.unique(state.signers)) == n,
    list.length(state.next_index) == n,
    list.all(state.next_index, fn(i) { i >= 0 && i <= tree_size }),
    1 <= p.t1,
    p.t1 <= p.t2,
    p.t2 <= p.m_vault,
    // m < n: one lost signer never locks the vault.
    p.m_vault < n,
    // At least two to queue, so one stolen signer cannot queue a close that
    // only all n signers could cancel (second review, round five).
    p.m_vault >= 2,
    0 <= p.cap1,
    p.cap1 <= p.cap2,
    // A period longer than the widest validity range, so a payment can never
    // be dated back into a period that has not really begun.
    p.period_ms > max_window_ms,
    p.delay_ms > 0,
    state.period_spent >= 0,
  }
}

/// The most signers a treasury may have (see `state_valid`).
pub const max_signers: Int = 5

/// A recipient must be a key address. A payout or close output carries the
/// payout tag as its datum, so a script address (another treasury's wallet,
/// say) would receive an output it can never spend.
pub fn key_address(a: Address) -> Bool {
  when a.payment_credential is {
    VerificationKey(_) -> True
    _ -> False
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

/// The widest validity range a payment may carry. The ledger only checks that
/// the lower bound is not in the future, so without this a submitter could
/// date a payment back to any later period boundary and collect the allowance
/// of every idle period at once.
pub const max_window_ms: Int = 600_000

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
    only_depositor(o, own_hash),
  }
}

/// This script is the wallet's one depositor, so every deposit runs `Deposit`.
/// With no depositor the library accepts any deposit, tokens included.
pub fn only_depositor(output: Output, own_hash: ScriptHash) -> Bool {
  expect InlineDatum(raw) = output.datum
  expect datum: wallet.WalletDatum = raw
  when datum.depositors is {
    [Pair(h, _)] -> h == own_hash
    _ -> False
  }
}

/// The smallest deposit this script approves. A deposit moves the wallet
/// output, and a signature fits one wallet output, so a stream of deposits
/// could keep signed actions from landing; at this size each one costs its
/// sender 10 ADA, paid into the treasury.
pub const min_deposit_lovelace: Int = 10_000_000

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
      signed_over(w.output_reference, redeemer.action, state.pending),
      redeemer.action,
      -1,
    )
  let bumped = bump(state.next_index, sigs)

  when redeemer.action is {
    Pay { recipient, amount } -> {
      // No payment while an item waits: payments would move the wallet output
      // and race the cancel of whoever did not queue it (second review, round
      // six). Cancel it first, or let it run.
      expect None = state.pending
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
        key_address(recipient),
        k >= policy.t1,
        signed,
        upper(self) - now <= max_window_ms,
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
          Payout { recipient, amount } -> amount > 0 && key_address(recipient)
          AdminClose { recipient } -> key_address(recipient)
          // The wallet never accepts a rewrite that changes this script's
          // state (see `AdminUpdate`), so it is never queued.
          AdminUpdate { .. } -> False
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
        // Never queued (see `Queue`); a queued rewrite could not run anyway.
        AdminUpdate { .. } -> False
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

    Deposit -> {
      expect [] = sigs
      // No deposit while an item waits: the signers cancelling it should not
      // have to race outside transactions (second review, round five).
      expect None = state.pending
      when wallet_spend is {
        wallet.Deposit { out_ix } -> {
          expect Some(c) = list.at(self.outputs, out_ix)
          expect InlineDatum(raw_in) = w.output.datum
          expect InlineDatum(raw_out) = c.datum
          expect before: wallet.WalletDatum = raw_in
          expect after: wallet.WalletDatum = raw_out
          and {
            c.address == w.output.address,
            assets.without_lovelace(c.value) == assets.without_lovelace(
              w.output.value,
            ),
            assets.lovelace_of(c.value) - assets.lovelace_of(w.output.value) >= min_deposit_lovelace,
            after.depositors == before.depositors,
          }
        }
        _ -> False
      }
    }

    RaiseEmergency -> {
      let c = continuation(self.outputs, w.output.address, own_hash)
      and {
        is_spend(wallet_spend),
        // Not while an item waits: only its cancel, or running it, moves the
        // wallet output then (second review, round seven).
        state.pending == None,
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
// it. "Create" withdraws the reward balance (this script approves the wallet's creation as its
// admin), then unregisters and registers the credential again, which is how
// the wallet sees its spender published in the creating transaction.

/// Among the certificates that touch this script's credential, the first is
/// an unregistration and the last a registration, so the credential ends the
/// transaction registered. Checking only that some registration follows the
/// first unregistration let `[unregister, register, unregister]` through
/// (second review, round eight).
pub fn re_registered(certificates: List<Certificate>, own_hash: ScriptHash) -> Bool {
  let ours =
    list.filter_map(
      certificates,
      fn(c) {
        when c is {
          UnregisterCredential { credential: Script(h), .. } ->
            if h == own_hash {
              Some(False)
            } else {
              None
            }
          RegisterCredential { credential: Script(h), .. } ->
            if h == own_hash {
              Some(True)
            } else {
              None
            }
          _ -> None
        }
      },
    )
  when ours is {
    [False, ..] -> list.last(ours) == Some(True)
    _ -> False
  }
}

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
        // nothing but who paid the deposit. Or the second half of an
        // unregister-and-register in one transaction (see below).
        re_registered(self.certificates, own_hash) || (
          !list.any(self.outputs, names_us) && !list.any(
            self.inputs,
            fn(i) { names_us(i.output) },
          )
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
        approved && re_registered(self.certificates, own_hash) && creating(
          seed,
          own_hash,
          self,
        )
      } else {
        let w = wallet_input(self.inputs, own_hash)
        let admin_path =
          when wallet_redeemer(self, w) is {
            wallet.Close -> True
            wallet.UpdatePermissions { .. } -> True
            _ -> False
          }
        // Registered again in the same transaction, always. A wallet anyone
        // can build that names this script reaches this path too, and an
        // unregistered credential would make every spend fail, the signers'
        // cancel included, until someone paid to register it again (second
        // review, rounds one and seven). The deposit of the closing wallet's
        // registration stays locked, about 2 ADA.
        admin_path && approved && re_registered(self.certificates, own_hash)
      }
    }
    _ -> False
  }
}
