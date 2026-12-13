//// Double satisfaction across treasuries. Two treasuries execute queued 400
//// ADA payouts to the same vendor in one transaction. Before payout outputs
//// were tagged, one 400 ADA output to the vendor satisfied both validators and
//// the executor kept the other 400. Now each payout needs its own output,
//// tagged with its own wallet input.

use aiken/interval
use cardano/address.{Address}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use contracts_library/smart_wallet/types as wallet
use pq_treasury/rules
use pq_treasury/types.{Execute, Payout, Pending, Policy, PqRedeemer, PqState}

const ada: Int = 1_000_000

const own_a: ByteArray =
  #"b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1"

const own_b: ByteArray =
  #"b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

const wal_a: ByteArray =
  #"a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"

const wal_b: ByteArray =
  #"a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2"

const seed: OutputReference =
  OutputReference {
    transaction_id: #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    output_index: 3,
  }

const ref_a: OutputReference =
  OutputReference {
    transaction_id: #"c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
    output_index: 0,
  }

const ref_b: OutputReference =
  OutputReference {
    transaction_id: #"c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
    output_index: 0,
  }

fn vendor() -> Address {
  address.from_verification_key(
    #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  )
}

fn executor() -> Address {
  address.from_verification_key(
    #"ffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  )
}

fn st(pending: Option<Pending>) -> PqState {
  PqState {
    signers: [
      #"0000000000000000000000000000000000000000000000000000000000000000",
      #"1111111111111111111111111111111111111111111111111111111111111111",
      #"2222222222222222222222222222222222222222222222222222222222222222",
    ],
    next_index: [1, 1, 0],
    policy: Policy {
      t1: 1,
      cap1: 100 * ada,
      t2: 2,
      cap2: 500 * ada,
      period_ms: 86_400_000,
      m_vault: 2,
      delay_ms: 600_000,
    },
    period_start: 0,
    period_spent: 0,
    pending,
    emergency: False,
  }
}

fn wout(w: ByteArray, own: ByteArray, s: PqState, lovelace: Int) -> Output {
  let d: Data = s
  let v: Data = Void
  let wd: Data = wallet.WalletDatum { spenders: [Pair(own, d)], depositors: [Pair(own, v)] }
  Output {
    address: address.from_script(w),
    value: assets.from_lovelace(lovelace) |> assets.add(w, "w", 1),
    datum: InlineDatum(wd),
    reference_script: None,
  }
}

fn pay(a: Address, l: Int, tag: Option<OutputReference>) -> Output {
  let datum = when tag is {
    Some(r) -> InlineDatum(rules.payout_tag(r))
    None -> transaction.NoDatum
  }
  Output {
    address: a,
    value: assets.from_lovelace(l),
    datum,
    reference_script: None,
  }
}

fn the_tx(payouts: List<Output>) -> Transaction {
  let queued = Some(
    Pending {
      kind: Payout { recipient: vendor(), amount: 400 * ada },
      ready_at: 1_000,
    },
  )
  let sp: Data = wallet.Spend
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: ref_a,
        output: wout(wal_a, own_a, st(queued), 1000 * ada),
      },
      Input {
        output_reference: ref_b,
        output: wout(wal_b, own_b, st(queued), 1000 * ada),
      },
    ],
    outputs: [
      wout(wal_a, own_a, st(None), 600 * ada),
      wout(wal_b, own_b, st(None), 600 * ada),
      ..payouts
    ],
    redeemers: [
      Pair(transaction.Spend(ref_a), sp),
      Pair(transaction.Spend(ref_b), sp),
    ],
    validity_range: interval.between(2_000, 100_000),
  }
}

fn both(t: Transaction) -> Bool {
  let r = PqRedeemer { action: Execute, signatures: [] }
  rules.authorize(seed, own_a, r, t) && rules.authorize(seed, own_b, r, t)
}

/// Control: each payout has its own tagged output, and both treasuries approve.
test two_payouts_two_tagged_outputs() {
  both(
    the_tx(
      [
        pay(vendor(), 400 * ada, Some(ref_a)),
        pay(vendor(), 400 * ada, Some(ref_b)),
      ],
    ),
  )
}

/// One 400 ADA output shared by both payouts, the other 400 to the executor.
test one_output_for_two_payouts_refused() fail {
  both(
    the_tx(
      [pay(vendor(), 400 * ada, Some(ref_a)), pay(executor(), 400 * ada, None)],
    ),
  )
}

/// The same with no tag at all, the transaction the old rule accepted.
test untagged_shared_output_refused() fail {
  both(
    the_tx([pay(vendor(), 400 * ada, None), pay(executor(), 400 * ada, None)]),
  )
}
