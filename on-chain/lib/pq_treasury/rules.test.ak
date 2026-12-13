//// Tests for the treasury rules. Every refusal test is one change to a
//// scenario that passes, so a refusal can only come from the rule it names.
//// Signatures are real: the one-time keys are made and used here.

use aiken/builtin
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval
use cardano/address.{Address, Script}
use cardano/assets
use cardano/certificate.{Certificate, RegisterCredential, UnregisterCredential}
use cardano/transaction.{InlineDatum, Input, Output, OutputReference, Transaction}
use contracts_library/smart_wallet/types as wallet
use pq_treasury/merkle
use pq_treasury/rules
use pq_treasury/types.{
  Action, AdminClose, AdminUpdate, Cancel, Create, Deposit, Execute, Pay, Payout,
  Pending, Policy, PqRedeemer, PqSignature, PqState, Queue, RaiseEmergency,
}

// ## One-time keys, made the way the off-chain signer makes them

fn hash_n(n: Int, x: ByteArray) -> ByteArray {
  if n <= 0 {
    x
  } else {
    hash_n(n - 1, blake2b_256(x))
  }
}

fn key_seed(signer: Int, leaf: Int) -> ByteArray {
  builtin.integer_to_bytearray(True, 4, signer * 1024 + leaf)
}

fn secret(seed: ByteArray, i: Int) -> ByteArray {
  blake2b_256(builtin.append_bytearray(seed, builtin.integer_to_bytearray(True, 1, i)))
}

fn digits(msg: ByteArray) -> List<Int> {
  let ds =
    list.range(0, 31)
      |> list.flat_map(
          fn(i) {
            let b = builtin.index_bytearray(msg, i)
            [b / 16, b % 16]
          },
        )
  let checksum = 960 - list.foldl(ds, 0, fn(d, acc) { acc + d })
  list.concat(ds, [checksum / 256, checksum / 16 % 16, checksum % 16])
}

fn wots_sign(seed: ByteArray, msg: ByteArray) -> ByteArray {
  digits(msg)
    |> list.indexed_map(fn(i, d) { hash_n(d, secret(seed, i)) })
    |> list.foldr(#"", fn(part, acc) { builtin.append_bytearray(part, acc) })
}

fn key_hash(seed: ByteArray) -> ByteArray {
  list.range(0, 66)
    |> list.map(fn(i) { hash_n(15, secret(seed, i)) })
    |> list.foldr(#"", fn(part, acc) { builtin.append_bytearray(part, acc) })
    |> blake2b_256
}

// Each signer's tree: real keys at leaves 0 and 1, the rest stand-ins.

const kh_0_0: ByteArray = key_hash(key_seed(0, 0))

const kh_0_1: ByteArray = key_hash(key_seed(0, 1))

const kh_1_0: ByteArray = key_hash(key_seed(1, 0))

const kh_1_1: ByteArray = key_hash(key_seed(1, 1))

const kh_2_0: ByteArray = key_hash(key_seed(2, 0))

const kh_2_1: ByteArray = key_hash(key_seed(2, 1))

fn kh(signer: Int, leaf: Int) -> ByteArray {
  when (signer, leaf) is {
    (0, 0) -> kh_0_0
    (0, 1) -> kh_0_1
    (1, 0) -> kh_1_0
    (1, 1) -> kh_1_1
    (2, 0) -> kh_2_0
    _ -> kh_2_1
  }
}

fn upper_siblings() -> List<ByteArray> {
  list.range(1, 9) |> list.map(fn(k) { blake2b_256(builtin.integer_to_bytearray(True, 1, k)) })
}

fn proof(signer: Int, leaf: Int) -> List<ByteArray> {
  let other = merkle.leaf(kh(signer, 1 - leaf))
  [other, ..upper_siblings()]
}

fn root(signer: Int) -> ByteArray {
  merkle.root_from(kh(signer, 0), 0, proof(signer, 0))
}

// ## A treasury and its wallet

const own: ByteArray = #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const wallet_hash: ByteArray =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wref: OutputReference =
  OutputReference {
    transaction_id: #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    output_index: 0,
  }

const seed_ref: OutputReference =
  OutputReference {
    transaction_id: #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    output_index: 3,
  }

const ada: Int = 1_000_000

const start: Int = 1_000_000

const day: Int = 86_400_000

fn recipient() -> Address {
  address.from_verification_key(#"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee")
}

fn other_address() -> Address {
  address.from_verification_key(#"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff")
}

fn wallet_address() -> Address {
  address.from_script(wallet_hash)
}

fn policy() -> Policy {
  Policy {
    t1: 1,
    cap1: 100 * ada,
    t2: 2,
    cap2: 500 * ada,
    period_ms: day,
    m_vault: 2,
    delay_ms: 3_600_000,
  }
}

fn state() -> PqState {
  PqState {
    signers: [root(0), root(1), root(2)],
    next_index: [0, 0, 0],
    policy: policy(),
    period_start: start,
    period_spent: 0,
    pending: None,
    emergency: False,
  }
}

fn wallet_datum(s: PqState) -> Data {
  w_datum(s, [Pair(own, void())])
}

fn void() -> Data {
  let v: Data = Void
  v
}

fn w_datum(s: PqState, depositors: Pairs<ByteArray, Data>) -> Data {
  let d: Data = s
  let w: Data = wallet.WalletDatum { spenders: [Pair(own, d)], depositors }
  w
}

fn wallet_output(s: PqState, lovelace: Int) -> Output {
  Output {
    address: wallet_address(),
    value: assets.from_lovelace(lovelace) |> assets.add(wallet_hash, "w", 1),
    datum: InlineDatum(wallet_datum(s)),
    reference_script: None,
  }
}

/// A payout output as the treasury must make it: tagged with the wallet input
/// it is paid from.
fn tagged_from(ref: OutputReference, address: Address, lovelace: Int) -> Output {
  Output { ..pay_to(address, lovelace), datum: InlineDatum(rules.payout_tag(ref)) }
}

fn tagged(address: Address, lovelace: Int) -> Output {
  tagged_from(wref, address, lovelace)
}

fn pay_to(address: Address, lovelace: Int) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

fn tx(
  input: Output,
  outputs: List<Output>,
  wallet_redeemer: wallet.SpendRedeemer,
  lo: Int,
  hi: Int,
) -> Transaction {
  let r: Data = wallet_redeemer
  Transaction {
    ..transaction.placeholder,
    inputs: [Input { output_reference: wref, output: input }],
    outputs,
    redeemers: [Pair(transaction.Spend(wref), r)],
    validity_range: interval.between(lo, hi),
  }
}

fn sign_as(signer: Int, leaf: Int, action: Action) -> PqSignature {
  sign_for(wref, signer, leaf, action)
}

fn sign_for(ref: OutputReference, signer: Int, leaf: Int, action: Action) -> PqSignature {
  PqSignature {
    signer,
    leaf,
    key_hash: kh(signer, leaf),
    proof: proof(signer, leaf),
    signature: wots_sign(
      key_seed(signer, leaf),
      rules.message(own, ref, action, signer, leaf),
    ),
  }
}

// ## The one-time keys themselves

test merkle_proof_places_each_key() {
  and {
    merkle.member(root(0), kh(0, 0), 0, proof(0, 0)),
    merkle.member(root(0), kh(0, 1), 1, proof(0, 1)),
    !merkle.member(root(0), kh(0, 1), 0, proof(0, 1)),
    !merkle.member(root(1), kh(0, 0), 0, proof(0, 0)),
    !merkle.member(root(0), kh(0, 0), 0, list.drop(proof(0, 0), 1)),
  }
}

// ## Pay: the allowance and operational tiers

fn pay_case(
  amount: Int,
  signers: List<Int>,
  leaf: Int,
  s: PqState,
  expected: PqState,
  paid: Int,
  wallet_redeemer: wallet.SpendRedeemer,
  lo: Int,
) -> Bool {
  let action = Pay { recipient: recipient(), amount }
  let sigs = list.map(signers, fn(i) { sign_as(i, leaf, action) })
  let t =
    tx(
      wallet_output(s, 1000 * ada),
      [wallet_output(expected, 1000 * ada - paid), tagged(recipient(), amount)],
      wallet_redeemer,
      lo,
      lo + 600_000,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: sigs }, t)
}

fn after_pay(s: PqState, signers: List<Int>, spent: Int) -> PqState {
  PqState {
    ..s,
    next_index: list.indexed_map(
      s.next_index,
      fn(i, n) {
        if list.has(signers, i) {
          n + 1
        } else {
          n
        }
      },
    ),
    period_spent: spent,
  }
}

test pay_allowance_with_one_signature() {
  pay_case(40 * ada, [1], 0, state(), after_pay(state(), [1], 40 * ada), 40 * ada, wallet.Spend, start + 10)
}

test pay_over_allowance_with_one_signature_refused() fail {
  pay_case(150 * ada, [1], 0, state(), after_pay(state(), [1], 150 * ada), 150 * ada, wallet.Spend, start + 10)
}

test pay_operational_with_two_signatures() {
  pay_case(150 * ada, [0, 2], 0, state(), after_pay(state(), [0, 2], 150 * ada), 150 * ada, wallet.Spend, start + 10)
}

test pay_over_operational_cap_refused() fail {
  pay_case(600 * ada, [0, 2], 0, state(), after_pay(state(), [0, 2], 600 * ada), 600 * ada, wallet.Spend, start + 10)
}

/// The drain this script exists to stop: a one-signature payout approval
/// offered while the wallet is closed through its admin path.
test pay_paired_with_wallet_close_refused() fail {
  pay_case(40 * ada, [1], 0, state(), after_pay(state(), [1], 40 * ada), 40 * ada, wallet.Close, start + 10)
}

test pay_paired_with_wallet_update_refused() fail {
  pay_case(40 * ada, [1], 0, state(), after_pay(state(), [1], 40 * ada), 40 * ada, wallet.UpdatePermissions { out_ix: 0 }, start + 10)
}

test pay_that_does_not_advance_the_key_refused() fail {
  pay_case(40 * ada, [1], 0, state(), PqState { ..state(), period_spent: 40 * ada }, 40 * ada, wallet.Spend, start + 10)
}

/// Key 0 of signer 1 is spent (next_index is 1). Signing with it again is
/// refused, even with the state the script would otherwise write (moving
/// signer 1 to key 1, where it already is).
test pay_with_an_already_used_key_refused() fail {
  let used = PqState { ..state(), next_index: [0, 1, 0] }
  pay_case(40 * ada, [1], 0, used, PqState { ..used, period_spent: 40 * ada }, 40 * ada, wallet.Spend, start + 10)
}

/// A signer whose key 0 signed a transaction that never landed skips to key
/// 1; the state moves past it.
test pay_skipping_ahead_to_a_fresh_key() {
  pay_case(40 * ada, [1], 1, state(), PqState { ..after_pay(state(), [1], 40 * ada), next_index: [0, 2, 0] }, 40 * ada, wallet.Spend, start + 10)
}

test pay_skipping_ahead_that_does_not_move_past_the_key_refused() fail {
  pay_case(40 * ada, [1], 1, state(), after_pay(state(), [1], 40 * ada), 40 * ada, wallet.Spend, start + 10)
}

/// Signer 1 pays 40 ADA with key 0's material and proof, claiming `leaf`.
fn pay_with_key_zero_as(leaf: Int) -> Bool {
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let sig =
    PqSignature {
      signer: 1,
      leaf,
      key_hash: kh(1, 0),
      proof: proof(1, 0),
      signature: wots_sign(key_seed(1, 0), rules.message(own, wref, action, 1, leaf)),
    }
  let s = state()
  let expected = PqState { ..s, next_index: [0, leaf + 1, 0], period_spent: 40 * ada }
  let t =
    tx(
      wallet_output(s, 1000 * ada),
      [wallet_output(expected, 960 * ada), tagged(recipient(), 40 * ada)],
      wallet.Spend,
      start + 10,
      start + 10 + 600_000,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sig] }, t)
}

/// Control for the next test: the same hand-built signature at leaf 0 pays.
test pay_with_key_zero_built_by_hand() {
  pay_with_key_zero_as(0)
}

/// Key 0's proof also hashes to the root under index 1024 (a height-10 path
/// reads only the low 10 bits). Only the tree-size bound stops a signer
/// moving its index past the tree, which would lock it out for good.
test pay_with_a_leaf_past_the_tree_refused() fail {
  pay_with_key_zero_as(1024)
}

test pay_with_the_next_key_after_one_use() {
  let used = PqState { ..state(), next_index: [0, 1, 0] }
  pay_case(40 * ada, [1], 1, used, after_pay(used, [1], 40 * ada), 40 * ada, wallet.Spend, start + 10)
}

test pay_with_the_same_signer_twice_refused() fail {
  pay_case(150 * ada, [1, 1], 0, state(), after_pay(state(), [1], 150 * ada), 150 * ada, wallet.Spend, start + 10)
}

test pay_with_no_signature_refused() fail {
  pay_case(40 * ada, [], 0, state(), after_pay(state(), [], 40 * ada), 40 * ada, wallet.Spend, start + 10)
}

test pay_that_takes_more_than_signed_refused() fail {
  pay_case(40 * ada, [1], 0, state(), after_pay(state(), [1], 40 * ada), 41 * ada, wallet.Spend, start + 10)
}

test pay_in_emergency_refused() fail {
  let frozen = PqState { ..state(), emergency: True }
  pay_case(40 * ada, [1], 0, frozen, after_pay(frozen, [1], 40 * ada), 40 * ada, wallet.Spend, start + 10)
}

test allowance_used_up_within_the_period_refused() fail {
  let used = PqState { ..state(), period_spent: 80 * ada }
  pay_case(40 * ada, [1], 0, used, after_pay(used, [1], 120 * ada), 40 * ada, wallet.Spend, start + 10)
}

test allowance_resets_in_the_next_period() {
  let used = PqState { ..state(), period_spent: 80 * ada }
  let now = start + day
  pay_case(40 * ada, [1], 0, used, PqState { ..after_pay(used, [1], 40 * ada), period_start: now }, 40 * ada, wallet.Spend, now)
}

test pay_to_another_address_refused() fail {
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let t =
    tx(
      wallet_output(state(), 1000 * ada),
      [wallet_output(after_pay(state(), [1], 40 * ada), 960 * ada), tagged(other_address(), 40 * ada)],
      wallet.Spend,
      start + 10,
      start + 600_010,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(1, 0, action)] }, t)
}

/// A payout output must carry the wallet input's tag, so it cannot also be
/// counted by another payout in the same transaction.
fn tag_case(out: Output) -> Bool {
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let t =
    tx(
      wallet_output(state(), 1000 * ada),
      [wallet_output(after_pay(state(), [1], 40 * ada), 960 * ada), out],
      wallet.Spend,
      start + 10,
      start + 600_010,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(1, 0, action)] }, t)
}

test pay_with_untagged_output_refused() fail {
  tag_case(pay_to(recipient(), 40 * ada))
}

test pay_with_output_tagged_for_another_wallet_refused() fail {
  tag_case(tagged_from(OutputReference { ..wref, output_index: 7 }, recipient(), 40 * ada))
}

test signature_for_another_payout_refused() fail {
  let signed = Pay { recipient: recipient(), amount: 10 * ada }
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let t =
    tx(
      wallet_output(state(), 1000 * ada),
      [wallet_output(after_pay(state(), [1], 40 * ada), 960 * ada), tagged(recipient(), 40 * ada)],
      wallet.Spend,
      start + 10,
      start + 600_010,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(1, 0, signed)] }, t)
}

const decoy_hash: ByteArray =
  #"abababababababababababababababababababababababababababab"

fn decoy_output(st: PqState, lovelace: Int) -> Output {
  Output {
    address: address.from_script(decoy_hash),
    value: assets.from_lovelace(lovelace) |> assets.add(decoy_hash, "w", 1),
    datum: InlineDatum(wallet_datum(st)),
    reference_script: None,
  }
}

/// One rogue signer holds the one-signature allowance. They build a wallet of
/// their own that names this script, put it first, sign a small payout for
/// it, and close the real wallet in the same transaction. The approval must
/// not reach the real wallet: two wallets naming this script are refused.
fn decoy_case(with_real_wallet: Bool) -> Bool {
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let decoy_ref = OutputReference { ..wref, output_index: 1 }
  let decoy = Input { output_reference: decoy_ref, output: decoy_output(state(), 100 * ada) }
  let real = Input { output_reference: wref, output: wallet_output(state(), 1000 * ada) }
  let spend: Data = wallet.Spend
  let close: Data = wallet.Close
  let t =
    Transaction {
      ..transaction.placeholder,
      inputs: if with_real_wallet {
        [decoy, real]
      } else {
        [decoy]
      },
      outputs: [
        decoy_output(after_pay(state(), [1], 40 * ada), 60 * ada),
        tagged_from(decoy_ref, recipient(), 1040 * ada),
      ],
      redeemers: [
        Pair(transaction.Spend(wref), close),
        Pair(transaction.Spend(decoy_ref), spend),
      ],
      validity_range: interval.between(start + 10, start + 600_010),
    }
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_for(decoy_ref, 1, 0, action)] }, t)
}

/// Control: the decoy alone is a valid payout from the decoy wallet, so the
/// refusal below comes from the real wallet's presence and nothing else.
test decoy_alone_is_its_own_wallet() {
  decoy_case(False)
}

test decoy_beside_the_real_wallet_refused() fail {
  decoy_case(True)
}

// ## The vault: queue, wait, execute, cancel

fn queued(kind) -> PqState {
  PqState { ..state(), pending: Some(Pending { kind, ready_at: start + 600_010 + policy().delay_ms }) }
}

fn queue_case(kind, signers: List<Int>, s: PqState, expected: PqState) -> Bool {
  let action = Queue { kind }
  let t =
    tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010)
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: list.map(signers, fn(i) { sign_as(i, 0, action) }) }, t)
}

fn big_payout() {
  Payout { recipient: recipient(), amount: 800 * ada }
}

test queue_with_m_signatures() {
  queue_case(big_payout(), [0, 1], state(), PqState { ..queued(big_payout()), next_index: [1, 1, 0] })
}

test queue_with_fewer_than_m_refused() fail {
  queue_case(big_payout(), [0], state(), PqState { ..queued(big_payout()), next_index: [1, 0, 0] })
}

test queue_with_a_shorter_delay_refused() fail {
  let early = PqState { ..state(), pending: Some(Pending { kind: big_payout(), ready_at: start + 600_010 }), next_index: [1, 1, 0] }
  queue_case(big_payout(), [0, 1], state(), early)
}

test queue_while_another_waits_refused() fail {
  let busy = queued(big_payout())
  queue_case(big_payout(), [0, 1], busy, PqState { ..busy, next_index: [1, 1, 0] })
}

fn execute_payout(s: PqState, paid: Int, lo: Int, sigs: List<PqSignature>) -> Bool {
  let t =
    tx(
      wallet_output(s, 1000 * ada),
      [wallet_output(PqState { ..s, pending: None }, 1000 * ada - paid), tagged(recipient(), 800 * ada)],
      wallet.Spend,
      lo,
      lo + 600_000,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action: Execute, signatures: sigs }, t)
}

const ready: Int = start + 600_010 + 3_600_000

test execute_after_the_delay() {
  execute_payout(queued(big_payout()), 800 * ada, ready, [])
}

test execute_before_the_delay_refused() fail {
  execute_payout(queued(big_payout()), 800 * ada, ready - 1, [])
}

test execute_paying_more_than_queued_refused() fail {
  execute_payout(queued(big_payout()), 900 * ada, ready, [])
}

test execute_with_nothing_queued_refused() fail {
  execute_payout(state(), 800 * ada, ready, [])
}

test execute_carrying_signatures_refused() fail {
  execute_payout(queued(big_payout()), 800 * ada, ready, [sign_as(0, 0, Execute)])
}

/// A cancel's signatures name the queued item, not the wallet output.
fn cancel_ref(s: PqState) -> OutputReference {
  rules.signed_over(wref, Cancel, s.pending)
}

fn cancel_case(signers: List<Int>) -> Bool {
  cancel_signed_over(signers, cancel_ref(queued(big_payout())))
}

fn cancel_signed_over(signers: List<Int>, ref: OutputReference) -> Bool {
  let s = queued(big_payout())
  let expected =
    PqState {
      ..s,
      pending: None,
      next_index: list.indexed_map(s.next_index, fn(i, n) { if list.has(signers, i) { n + 1 } else { n } }),
    }
  let t = tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010)
  rules.authorize(seed_ref, own, PqRedeemer { action: Cancel, signatures: list.map(signers, fn(i) { sign_for(ref, i, 0, Cancel) }) }, t)
}

/// n = 3, m = 2: cancelling takes n - m + 1 = 2, so one rogue signer cannot
/// veto the vault.
test cancel_with_two_signatures() {
  cancel_case([1, 2])
}

test cancel_by_one_signer_refused() fail {
  cancel_case([2])
}

/// Anyone can pay into this script's reward account (a retiring pool names it,
/// say), and the ledger then takes only the whole balance. The script never
/// reads the amount, so the rightful cancel lands withdrawing all of it; the
/// client reads the balance before signing (second review, round nine).
test cancel_withdrawing_a_reward_balance() {
  let s = queued(big_payout())
  let expected = PqState { ..s, pending: None, next_index: [0, 1, 1] }
  let t =
    Transaction {
      ..tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010),
      withdrawals: [Pair(Script(own), 500 * ada)],
    }
  rules.authorize(seed_ref, own, PqRedeemer { action: Cancel, signatures: [sign_for(cancel_ref(s), 1, 0, Cancel), sign_for(cancel_ref(s), 2, 0, Cancel)] }, t)
}

// ## Emergency

fn emergency_case(signers: List<Int>) -> Bool {
  let expected =
    PqState {
      ..state(),
      emergency: True,
      next_index: list.indexed_map([0, 0, 0], fn(i, n) { if list.has(signers, i) { n + 1 } else { n } }),
    }
  let t = tx(wallet_output(state(), 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010)
  rules.authorize(seed_ref, own, PqRedeemer { action: RaiseEmergency, signatures: list.map(signers, fn(i) { sign_as(i, 0, RaiseEmergency) }) }, t)
}

test emergency_with_m_signatures() {
  emergency_case([0, 2])
}

test emergency_by_one_signer_refused() fail {
  emergency_case([0])
}

// ## Admin: close and update, only through the queue

fn close_case(close_to: Address, recipient_lovelace: Int, wallet_redeemer: wallet.SpendRedeemer) -> Bool {
  let s = queued(AdminClose { recipient: recipient() })
  let t = tx(wallet_output(s, 1000 * ada), [tagged(close_to, recipient_lovelace)], wallet_redeemer, ready, ready + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action: Execute, signatures: [] }, t)
}

test close_after_the_delay_pays_the_named_recipient() {
  close_case(recipient(), 1000 * ada, wallet.Close)
}

test close_with_untagged_output_refused() fail {
  let s = queued(AdminClose { recipient: recipient() })
  let t = tx(wallet_output(s, 1000 * ada), [pay_to(recipient(), 1000 * ada)], wallet.Close, ready, ready + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action: Execute, signatures: [] }, t)
}

test close_paying_someone_else_refused() fail {
  close_case(other_address(), 1000 * ada, wallet.Close)
}

test close_keeping_part_of_the_funds_refused() fail {
  close_case(recipient(), 999 * ada, wallet.Close)
}

test close_approval_used_for_an_update_refused() fail {
  close_case(recipient(), 1000 * ada, wallet.UpdatePermissions { out_ix: 0 })
}

// ## Rewrites are never queued
//
// The wallet library keeps a listed spender's `Data` byte for byte across an
// update (checks.withdrawals_kept_unchanged), and a rewrite has to change this
// script's state, so no rewrite could ever run. Queue refuses one, and Execute
// refuses a queued one should it exist. Rotation is close and create again.

test queue_a_rewrite_refused() fail {
  let kind = AdminUpdate { new_datum_hash: blake2b_256("anything") }
  let s = state()
  let out = wallet_output(PqState { ..s, next_index: [1, 1, 0], pending: Some(Pending { kind, ready_at: start + 600_000 + 3_600_000 }) }, 1000 * ada)
  let t = tx(wallet_output(s, 1000 * ada), [out], wallet.Spend, start, start + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action: Queue { kind }, signatures: [sign_as(0, 0, Queue { kind }), sign_as(1, 0, Queue { kind })] }, t)
}

test execute_a_queued_rewrite_refused() fail {
  let raw = wallet_datum(state())
  let s = queued(AdminUpdate { new_datum_hash: blake2b_256(builtin.serialise_data(raw)) })
  let out = Output { ..wallet_output(state(), 1000 * ada), datum: InlineDatum(raw) }
  let t = tx(wallet_output(s, 1000 * ada), [out], wallet.UpdatePermissions { out_ix: 0 }, ready, ready + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action: Execute, signatures: [] }, t)
}

// ## Deposits: this script is the wallet's only depositor
//
// Found in the second review of 12 December 2026: with no depositor the
// library accepts any deposit, and tokens of an attacker's own policy make
// every later spend run out of budget (about 80 policies on preprod's 17.5M
// memory limit), which locks the treasury for good.

fn deposit_case(out: Output, wallet_redeemer: wallet.SpendRedeemer, sigs: List<PqSignature>) -> Bool {
  let t = tx(wallet_output(state(), 1000 * ada), [out], wallet_redeemer, start, start + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action: Deposit, signatures: sigs }, t)
}

test deposit_of_ada() {
  deposit_case(wallet_output(state(), 1010 * ada), wallet.Deposit { out_ix: 0 }, [])
}

test deposit_below_the_minimum_refused() fail {
  deposit_case(wallet_output(state(), 1010 * ada - 1), wallet.Deposit { out_ix: 0 }, [])
}

test deposit_adding_a_token_refused() fail {
  let out = wallet_output(state(), 1010 * ada)
  deposit_case(Output { ..out, value: assets.add(out.value, #"0123456789abcdef0123456789abcdef0123456789abcdef01234567", "junk", 1) }, wallet.Deposit { out_ix: 0 }, [])
}

test deposit_changing_the_depositor_data_refused() fail {
  let out = wallet_output(state(), 1010 * ada)
  deposit_case(Output { ..out, datum: InlineDatum(w_datum(state(), [Pair(own, void()), Pair(wallet_hash, void())])) }, wallet.Deposit { out_ix: 0 }, [])
}

test deposit_to_another_address_refused() fail {
  let out = wallet_output(state(), 1010 * ada)
  deposit_case(Output { ..out, address: other_address() }, wallet.Deposit { out_ix: 0 }, [])
}

test deposit_approval_used_for_a_spend_refused() fail {
  deposit_case(wallet_output(state(), 1010 * ada), wallet.Spend, [])
}

test deposit_approval_used_for_a_close_refused() fail {
  deposit_case(wallet_output(state(), 1010 * ada), wallet.Close, [])
}

test deposit_carrying_signatures_refused() fail {
  deposit_case(wallet_output(state(), 1010 * ada), wallet.Deposit { out_ix: 0 }, [sign_as(0, 0, Deposit)])
}

// ## Registering the script's credential

fn creation_tx(spend_seed: Bool, s: PqState) -> Transaction {
  let inputs =
    if spend_seed {
      [Input { output_reference: seed_ref, output: pay_to(other_address(), 10 * ada) }]
    } else {
      []
    }
  Transaction { ..transaction.placeholder, inputs, outputs: [wallet_output(s, 10 * ada)] }
}

fn create_case(t: Transaction, sigs: List<PqSignature>) -> Bool {
  rules.authorize(seed_ref, own, PqRedeemer { action: Create, signatures: sigs }, t)
}

test create_approves_the_wallets_creation() {
  create_case(creation_tx(True, state()), [])
}

test create_without_the_seed_refused() fail {
  create_case(creation_tx(False, state()), [])
}

test create_with_a_state_not_fresh_refused() fail {
  create_case(creation_tx(True, PqState { ..state(), period_spent: 1 }), [])
}

test create_beside_an_existing_wallet_refused() fail {
  let t = creation_tx(True, state())
  create_case(Transaction { ..t, inputs: [Input { output_reference: wref, output: wallet_output(state(), 10 * ada) }, ..t.inputs] }, [])
}

test create_without_this_script_as_depositor_refused() fail {
  let t = creation_tx(True, state())
  let o = Output { ..wallet_output(state(), 10 * ada), datum: InlineDatum(w_datum(state(), [])) }
  create_case(Transaction { ..t, outputs: [o] }, [])
}

test create_with_a_second_depositor_refused() fail {
  let t = creation_tx(True, state())
  let o = Output { ..wallet_output(state(), 10 * ada), datum: InlineDatum(w_datum(state(), [Pair(own, void()), Pair(wallet_hash, void())])) }
  create_case(Transaction { ..t, outputs: [o] }, [])
}

test create_carrying_signatures_refused() fail {
  create_case(creation_tx(True, state()), [sign_as(0, 0, Create)])
}

/// Prepare: the credential is registered before the wallet exists.
test register_to_prepare() {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, Transaction { ..transaction.placeholder, outputs: [pay_to(other_address(), 10 * ada)] })
}

test register_to_prepare_beside_a_wallet_refused() fail {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, Transaction { ..transaction.placeholder, outputs: [wallet_output(state(), 10 * ada)] })
}

fn creation_with_certs(register_again: Bool) -> Transaction {
  let t = creation_tx(True, state())
  let unregister = UnregisterCredential { credential: Script(own), refund: Never }
  let register = RegisterCredential { credential: Script(own), deposit: Never }
  Transaction {
    ..t,
    withdrawals: [Pair(Script(own), 0)],
    certificates: if register_again {
      [unregister, register]
    } else {
      [unregister]
    },
  }
}

test unregister_during_creation_beside_approval() {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, creation_with_certs(True))
}

test unregister_during_creation_without_registering_again_refused() fail {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, creation_with_certs(False))
}

test unregister_during_creation_without_approval_refused() fail {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, Transaction { ..creation_with_certs(True), withdrawals: [] })
}

test register_when_the_wallet_is_created() {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, creation_tx(True, state()))
}

test register_without_the_seed_refused() fail {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, creation_tx(False, state()))
}

test register_with_a_used_key_refused() fail {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, creation_tx(True, PqState { ..state(), next_index: [0, 1, 0] }))
}

test register_with_m_equal_to_n_refused() fail {
  let s = PqState { ..state(), policy: Policy { ..policy(), m_vault: 3 } }
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, creation_tx(True, s))
}

fn unregister_tx(wallet_redeemer: wallet.SpendRedeemer, with_approval: Bool) -> Transaction {
  close_certs_tx(
    wallet_redeemer,
    with_approval,
    [
      UnregisterCredential { credential: Script(own), refund: Never },
      RegisterCredential { credential: Script(own), deposit: Never },
    ],
  )
}

fn close_certs_tx(wallet_redeemer: wallet.SpendRedeemer, with_approval: Bool, certificates: List<Certificate>) -> Transaction {
  let base = tx(wallet_output(state(), 10 * ada), [], wallet_redeemer, ready, ready + 1)
  Transaction {
    ..base,
    certificates,
    withdrawals: if with_approval {
      [Pair(Script(own), 0)]
    } else {
      []
    },
  }
}

test unregister_beside_an_approved_close() {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, unregister_tx(wallet.Close, True))
}

test unregister_without_approval_refused() fail {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, unregister_tx(wallet.Close, False))
}

test unregister_during_a_payout_refused() fail {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, unregister_tx(wallet.Spend, True))
}

// ## Found by an independent red team on 12 December 2026
//
// F1. The ledger only checks that a lower bound is not in the future. Ten days
// after the last payment, one signer dates a payment back to the first idle
// day: the upper bound must still be in the real future, so the range spans
// the idle days and is refused. Before the fix the same signer could repeat
// this once per idle day and collect ten allowances in minutes.

fn idle_pay_case(lo: Int, hi: Int) -> Bool {
  let action = Pay { recipient: recipient(), amount: 100 * ada }
  let s0 = state()
  let s1 = PqState { ..after_pay(s0, [1], 100 * ada), period_start: lo }
  let t =
    tx(
      wallet_output(s0, 1000 * ada),
      [wallet_output(s1, 900 * ada), tagged(recipient(), 100 * ada)],
      wallet.Spend,
      lo,
      hi,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(1, 0, action)] }, t)
}

/// Control: dated at the real time, the idle treasury pays one allowance.
test pay_after_idle_days_at_the_real_time() {
  idle_pay_case(start + 10 * day, start + 10 * day + rules.max_window_ms)
}

test pay_dated_back_into_an_idle_period_refused() fail {
  idle_pay_case(start + day, start + 10 * day + 1)
}

test pay_with_a_window_one_ms_too_wide_refused() fail {
  idle_pay_case(start + 10 * day, start + 10 * day + rules.max_window_ms + 1)
}

test period_no_longer_than_the_window_is_invalid() {
  !rules.state_valid(PqState { ..state(), policy: Policy { ..policy(), period_ms: rules.max_window_ms } })
}

// F2 is a stated limit, not fixed here: see SECURITY.md.

// F5. One tree listed twice would count as two signers, so one one-time key
// could sign twice. A state that lists a root twice is invalid, so neither a
// new treasury nor a rewrite can create one.
test duplicate_root_is_invalid() {
  !rules.state_valid(PqState { ..state(), signers: [root(0), root(0), root(2)] })
}

test duplicate_root_cannot_be_created() fail {
  rules.publish_ok(
    seed_ref,
    RegisterCredential { credential: Script(own), deposit: Never },
    creation_tx(True, PqState { ..state(), signers: [root(0), root(0), root(2)] }),
  )
}

// ## Found in the second review, round three (12 December 2026)
//
// A payout or close output carries the payout tag as its datum, so a script
// address, such as another treasury's wallet, would get an output it can never
// spend. Recipients must be key addresses. And a treasury of six or more
// signers could hold a policy whose cancel or queue needs more signatures than
// fit in one transaction.

fn script_recipient() -> Address {
  address.from_script(#"1234567890abcdef1234567890abcdef1234567890abcdef12345678")
}

test pay_to_a_script_address_refused() fail {
  let action = Pay { recipient: script_recipient(), amount: 40 * ada }
  let s = state()
  let expected = PqState { ..s, next_index: [1, 0, 0], period_spent: 40 * ada }
  let t =
    tx(
      wallet_output(s, 1000 * ada),
      [wallet_output(expected, 960 * ada), tagged(script_recipient(), 40 * ada)],
      wallet.Spend,
      start + 10,
      start + 600_000,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(0, 0, action)] }, t)
}

test pay_to_a_key_address_control() {
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let s = state()
  let expected = PqState { ..s, next_index: [1, 0, 0], period_spent: 40 * ada }
  let t =
    tx(
      wallet_output(s, 1000 * ada),
      [wallet_output(expected, 960 * ada), tagged(recipient(), 40 * ada)],
      wallet.Spend,
      start + 10,
      start + 600_000,
    )
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(0, 0, action)] }, t)
}

test queue_payout_to_a_script_address_refused() fail {
  let kind = Payout { recipient: script_recipient(), amount: 800 * ada }
  queue_case(kind, [0, 1], state(), PqState { ..queued(kind), next_index: [1, 1, 0] })
}

test queue_close_to_a_script_address_refused() fail {
  let kind = AdminClose { recipient: script_recipient() }
  queue_case(kind, [0, 1], state(), PqState { ..queued(kind), next_index: [1, 1, 0] })
}

test queue_close_to_a_key_address_control() {
  let kind = AdminClose { recipient: recipient() }
  queue_case(kind, [0, 1], state(), PqState { ..queued(kind), next_index: [1, 1, 0] })
}

fn n_signers(n: Int) -> PqState {
  let roots = list.range(1, n) |> list.map(fn(i) { blake2b_256(builtin.integer_to_bytearray(True, 1, i)) })
  PqState { ..state(), signers: roots, next_index: list.map(roots, fn(_) { 0 }) }
}

test five_signers_is_valid() {
  rules.state_valid(n_signers(5))
}

test six_signers_is_invalid() {
  !rules.state_valid(n_signers(6))
}

// ## Found in the second review, round four (12 December 2026)
//
// A thief holding a signer's secret could sign with that signer's last key and
// move its next index to the end of the tree, so the owner could never sign
// again, not even to cancel what the thief queued. The last `cancel_reserve`
// keys of every tree now sign only Cancel.

fn lone_proof() -> List<ByteArray> {
  [blake2b_256("lone"), ..upper_siblings()]
}

/// A tree whose only real key sits at `leaf`.
fn root_at(signer: Int, leaf: Int) -> ByteArray {
  merkle.root_from(key_hash(key_seed(signer, leaf)), leaf, lone_proof())
}

fn sign_at(signer: Int, leaf: Int, action: Action) -> PqSignature {
  sign_at_ref(wref, signer, leaf, action)
}

fn sign_at_ref(ref: OutputReference, signer: Int, leaf: Int, action: Action) -> PqSignature {
  PqSignature {
    signer,
    leaf,
    key_hash: key_hash(key_seed(signer, leaf)),
    proof: lone_proof(),
    signature: wots_sign(key_seed(signer, leaf), rules.message(own, ref, action, signer, leaf)),
  }
}

fn queue_at(leaf: Int) -> Bool {
  let kind = big_payout()
  let action = Queue { kind }
  let s = PqState { ..state(), signers: [root_at(0, leaf), root_at(1, leaf), root(2)] }
  let expected =
    PqState { ..s, next_index: [leaf + 1, leaf + 1, 0], pending: Some(Pending { kind, ready_at: start + 600_010 + policy().delay_ms }) }
  let t = tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010)
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_at(0, leaf, action), sign_at(1, leaf, action)] }, t)
}

test queue_with_the_last_key_below_the_reserve() {
  queue_at(999)
}

test queue_with_a_reserved_key_refused() fail {
  queue_at(1000)
}

test queue_with_the_last_key_of_the_tree_refused() fail {
  queue_at(1023)
}

test pay_with_a_reserved_key_refused() fail {
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let s = PqState { ..state(), signers: [root_at(0, 1000), root(1), root(2)] }
  let expected = PqState { ..s, next_index: [1001, 0, 0], period_spent: 40 * ada }
  let t =
    tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 960 * ada), tagged(recipient(), 40 * ada)], wallet.Spend, start + 10, start + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_at(0, 1000, action)] }, t)
}

/// After a thief queued with both stolen signers' last unreserved keys, the
/// owner of one of them cancels with a reserved key, beside the honest signer.
test cancel_with_a_reserved_key_after_a_thief_queued() {
  let s =
    PqState { ..queued(big_payout()), signers: [root(0), root_at(1, 1023), root(2)], next_index: [1000, 1000, 0] }
  let expected = PqState { ..s, pending: None, next_index: [1000, 1024, 1] }
  let t = tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_000)
  let ref = rules.signed_over(wref, Cancel, s.pending)
  rules.authorize(seed_ref, own, PqRedeemer { action: Cancel, signatures: [sign_at_ref(ref, 1, 1023, Cancel), sign_for(ref, 2, 0, Cancel)] }, t)
}

// ## Found in the second review, round five (12 December 2026)
//
// A thief who queued a close could keep the cancel from landing by moving the
// wallet output (a deposit, or a small payment with stolen signers) faster than
// the signers could sign against it, until the delay ended. A cancel's
// signatures now name the queued item, and no deposit lands while one waits.

const wref_moved: OutputReference =
  OutputReference {
    transaction_id: #"9999999999999999999999999999999999999999999999999999999999999999",
    output_index: 0,
  }

/// The wallet output has moved since the signers signed: a cancel over the
/// queued item still lands.
test cancel_after_the_wallet_output_moved() {
  let s = queued(big_payout())
  let expected = PqState { ..s, pending: None, next_index: [0, 1, 1] }
  let input = wallet_output(s, 1000 * ada)
  let t =
    Transaction {
      ..tx(input, [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010),
      inputs: [Input { output_reference: wref_moved, output: input }],
      redeemers: [Pair(transaction.Spend(wref_moved), { let r: Data = wallet.Spend
          r })],
    }
  rules.authorize(seed_ref, own, PqRedeemer { action: Cancel, signatures: [sign_for(cancel_ref(s), 1, 0, Cancel), sign_for(cancel_ref(s), 2, 0, Cancel)] }, t)
}

test cancel_signed_over_the_wallet_output_refused() fail {
  cancel_signed_over([1, 2], wref)
}

test cancel_signed_over_another_item_refused() fail {
  cancel_signed_over([1, 2], rules.signed_over(wref, Cancel, Some(Pending { kind: big_payout(), ready_at: 1 })))
}

test deposit_while_an_item_waits_refused() fail {
  let s = queued(big_payout())
  let t = tx(wallet_output(s, 1000 * ada), [wallet_output(s, 1010 * ada)], wallet.Deposit { out_ix: 0 }, start, start + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action: Deposit, signatures: [] }, t)
}

test a_vault_threshold_of_one_is_invalid() {
  let s = state()
  !rules.state_valid(PqState { ..s, policy: Policy { ..s.policy, t1: 1, t2: 1, m_vault: 1 } })
}

// ## Found in the second review, round six (12 December 2026)
//
// Round five stopped deposits while an item waits, but a thief holding
// m_vault signer secrets and the member key could still move the wallet
// output with one-lovelace payments, racing the cancel the same way. No
// payment lands while an item waits.

test pay_while_an_item_waits_refused() fail {
  let s = queued(big_payout())
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let expected = PqState { ..s, next_index: [1, 0, 0], period_spent: 40 * ada }
  let t =
    tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 960 * ada), tagged(recipient(), 40 * ada)], wallet.Spend, start + 10, start + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(0, 0, action)] }, t)
}

/// Control: the same payment with nothing queued lands.
test pay_with_nothing_queued_control() {
  let s = state()
  let action = Pay { recipient: recipient(), amount: 40 * ada }
  let expected = PqState { ..s, next_index: [1, 0, 0], period_spent: 40 * ada }
  let t =
    tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 960 * ada), tagged(recipient(), 40 * ada)], wallet.Spend, start + 10, start + 600_000)
  rules.authorize(seed_ref, own, PqRedeemer { action, signatures: [sign_as(0, 0, action)] }, t)
}

// ## Found in the second review, round seven (12 December 2026)
//
// Anyone could build a wallet naming this script with a close already queued,
// run it, and leave this script's credential unregistered, so every spend,
// the signers' cancel included, failed until someone paid to register it
// again. A thief who had queued a close could then run it past the cancel.
// Outside creation the credential is always registered again in the same
// transaction. And no emergency may be raised while an item waits, so only
// its cancel, or running it, moves the wallet output then.

test unregister_beside_a_close_without_registering_again_refused() fail {
  rules.publish_ok(seed_ref, UnregisterCredential { credential: Script(own), refund: Never }, close_certs_tx(wallet.Close, True, [UnregisterCredential { credential: Script(own), refund: Never }]))
}

test register_again_beside_a_close() {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, unregister_tx(wallet.Close, True))
}

test register_before_the_unregister_refused() fail {
  rules.publish_ok(
    seed_ref,
    UnregisterCredential { credential: Script(own), refund: Never },
    close_certs_tx(wallet.Close, True, [RegisterCredential { credential: Script(own), deposit: Never }, UnregisterCredential { credential: Script(own), refund: Never }]),
  )
}

test register_beside_a_wallet_without_unregistering_refused() fail {
  rules.publish_ok(seed_ref, RegisterCredential { credential: Script(own), deposit: Never }, close_certs_tx(wallet.Close, True, [RegisterCredential { credential: Script(own), deposit: Never }]))
}

test emergency_while_an_item_waits_refused() fail {
  let s = queued(big_payout())
  let expected = PqState { ..s, emergency: True, next_index: [1, 0, 1] }
  let t = tx(wallet_output(s, 1000 * ada), [wallet_output(expected, 1000 * ada)], wallet.Spend, start + 10, start + 600_010)
  rules.authorize(seed_ref, own, PqRedeemer { action: RaiseEmergency, signatures: [sign_as(0, 0, RaiseEmergency), sign_as(2, 0, RaiseEmergency)] }, t)
}

// ## Found in the second review, round eight (12 December 2026)
//
// Round seven's check asked only that some registration follow the first
// unregistration, so [unregister, register, unregister] left the credential
// unregistered. Now the first certificate touching it must unregister and the
// last must register.

fn unreg() -> Certificate {
  UnregisterCredential { credential: Script(own), refund: Never }
}

fn reg() -> Certificate {
  RegisterCredential { credential: Script(own), deposit: Never }
}

test unregister_register_unregister_refused() fail {
  rules.publish_ok(seed_ref, unreg(), close_certs_tx(wallet.Close, True, [unreg(), reg(), unreg()]))
}

test register_inside_unregister_register_unregister_refused() fail {
  rules.publish_ok(seed_ref, reg(), close_certs_tx(wallet.Close, True, [unreg(), reg(), unreg()]))
}

test a_longer_chain_that_ends_registered() {
  rules.re_registered([unreg(), reg(), unreg(), reg()], own)
}

test a_longer_chain_that_ends_unregistered_refused() {
  !rules.re_registered([unreg(), reg(), unreg(), reg(), unreg()], own)
}

test other_scripts_certificates_do_not_count() {
  let other = RegisterCredential { credential: Script(#"00000000000000000000000000000000000000000000000000000000"), deposit: Never }
  and {
    rules.re_registered([unreg(), other, reg()], own),
    !rules.re_registered([unreg(), other], own),
  }
}
