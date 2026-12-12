# Security

PQ Treasury is hackathon code on the Cardano preprod test network. It has not
been audited. Do not hold real funds with it.

This page lists what the contract refuses, the test that proves each refusal,
the line of the contract that does the refusing, and what we know it does not
protect against.

## Where the rules live

| File | What it holds |
|---|---|
| [on-chain/validators/pq_treasury.ak](on-chain/validators/pq_treasury.ak) | The validator. It hands every check to the rules library |
| [on-chain/lib/pq_treasury/rules.ak](on-chain/lib/pq_treasury/rules.ak) | Every rule for pay, queue, execute, cancel, emergency, close, update, create |
| [spec/pq_treasury.md](spec/pq_treasury.md) | The specification, its [invariants](spec/pq_treasury.md#invariants) and its [stated limits](spec/pq_treasury.md#limits-stated) |

## The five attacks, sent as real transactions

Each attack is a transaction a dishonest signer or submitter could build. It
is sent twice, once to a local devnet and once to a preprod node.

- On the devnet, [off-chain/src/pq/treasury.integration.test.ts](off-chain/src/pq/treasury.integration.test.ts)
  fails unless the script refuses it.
- On preprod, [off-chain/scripts/attacks-preprod.ts](off-chain/scripts/attacks-preprod.ts)
  builds each attack with script evaluation switched off, signs it, and submits
  it to a preprod node. The node's reply is recorded in
  [deployments/preprod-attacks.json](deployments/preprod-attacks.json) along with
  the honest transactions around each attack, which land and link to the explorer.

| # | Attack | Refused by | Aiken test |
|---|---|---|---|
| 1 | Pay 40 ADA to an output with no tag, so two payouts in one transaction could count the same output (found in our own review on 11 December) | [`paid_out`](on-chain/lib/pq_treasury/rules.ak#L257) requires the recipient's output to carry the wallet input's reference as its inline datum | `pay_with_untagged_output_refused`, and the three tests in [double_satisfaction.test.ak](on-chain/lib/pq_treasury/double_satisfaction.test.ak) |
| 2 | Drain the wallet through Close, using a payment approval signed by one signer | A payment needs the wallet to carry on, so [`continuation`](on-chain/lib/pq_treasury/rules.ak#L375) expects exactly one continuing wallet output, which a close leaves none of, and [`is_spend(wallet_spend)`](on-chain/lib/pq_treasury/rules.ak#L377) ties the approval to a plain spend. On preprod the script stopped at the first of these two | `pay_paired_with_wallet_close_refused` |
| 3 | Pay 150 ADA with one signature when one signature allows 100 a day | [`spent <= cap`](on-chain/lib/pq_treasury/rules.ak#L381), with the cap picked by the number of signatures | `pay_over_allowance_with_one_signature_refused` |
| 4 | Execute a queued 800 ADA payout before its delay has passed | [`lower(self) >= ready_at`](on-chain/lib/pq_treasury/rules.ak#L417) | `execute_before_the_delay_refused` |
| 5 | Pay 10 ADA while the emergency switch is raised | [`!state.emergency`](on-chain/lib/pq_treasury/rules.ak#L378) | `pay_in_emergency_refused` |

### The preprod run, 2026-12-12

Run with `npx tsx scripts/attacks-preprod.ts` from `off-chain/`, on a fresh treasury with throwaway signer keys,
closed at the end. Every refused row is the preprod node's own reply,
`ConwayUtxowFailure (UtxoFailure (UtxosFailure (ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure ...`,
from this treasury's `pq_treasury` script (hash `6f356972a7f9aef2e3c7f9d1b3ef459b3ea50690dcf8cbcd722cb209`). The full replies
are in [deployments/preprod-attacks.json](deployments/preprod-attacks.json). The hash in a refused row is the hash of the signed transaction the node turned away. It never reached a block, so it has
no explorer page. The node's reply names the script that failed, not the line; the line in the table above comes from the
devnet test and the Aiken tests for the same attack.

| Step | Result | Transaction |
|---|---|---|
| fund the member account | landed | [`a7de6665dc6092aa…`](https://preprod.cardanoscan.io/transaction/a7de6665dc6092aaddc98e9b3692fa9878f32a16793beec179214b2cc5185e5e) |
| Settings, member floor 1 of 1 | landed | [`f1e3867c96944f07…`](https://preprod.cardanoscan.io/transaction/f1e3867c96944f077b6499194fc8ded423f44d2ce9fdf2cb51e264658b394abd) |
| Prepare, register the script | landed | [`11d0de726f642623…`](https://preprod.cardanoscan.io/transaction/11d0de726f6426230066d1dcd1ab9eb8f4086adf3f7469075b73bb1c11a5bceb) |
| publish reference scripts | landed | [`f37862366924c77a…`](https://preprod.cardanoscan.io/transaction/f37862366924c77ad0ab5fcea271d20bf78b2225cb71becd8ea48dc0e0bc16b7) |
| Create, approve, re-register, mint | landed | [`a89283677f6fa941…`](https://preprod.cardanoscan.io/transaction/a89283677f6fa941568559673f86d463e457d64e848ee92337ae1244804c30c4) |
| deposit 1200 ADA | landed | [`b37e93982be7758d…`](https://preprod.cardanoscan.io/transaction/b37e93982be7758d243bdccdcdd9a08928d1fb83f2cf542849d2aaf9b1103d78) |
| pay 40 ADA, 1 signature | landed | [`bfedb289437d4754…`](https://preprod.cardanoscan.io/transaction/bfedb289437d475437955fed56b7235cf3bc663a6164c67e08e107e58598e5e1) |
| **Attack.** pay 40 ADA to an output that is not tagged (shared-output attack) | refused by the node, `PlutusFailure` | `582ef63eb4071c13…`, never on chain |
| **Attack.** drain the wallet through Close with a 1-signature payment approval | refused by the node, `PlutusFailure` | `37e6581ad03271f3…`, never on chain |
| **Attack.** pay 150 ADA with 1 signature (over the allowance) | refused by the node, `PlutusFailure` | `29c6103d946f789d…`, never on chain |
| pay 150 ADA, 2 signatures | landed | [`205e783b808ca82b…`](https://preprod.cardanoscan.io/transaction/205e783b808ca82b5720b37d152eb87b8a460d95d1294743f9d98bbc6b822cd6) |
| queue 800 ADA (2 of 3) | landed | [`7f55631724015691…`](https://preprod.cardanoscan.io/transaction/7f55631724015691a452e7ab066756004a8a738f509359109aecac5144f98287) |
| **Attack.** execute the queued 800 ADA before its delay | refused by the node, `PlutusFailure` | `93812d9d3c251fcd…`, never on chain |
| execute 800 ADA after the delay | landed | [`84ca45ae4cfd1957…`](https://preprod.cardanoscan.io/transaction/84ca45ae4cfd1957b5ed40ec404a56501e46a9f34e3d41543bb473f7d798fcce) |
| raise the emergency switch (2 of 3) | landed | [`0c2322315dba7e47…`](https://preprod.cardanoscan.io/transaction/0c2322315dba7e47c0727398c18c23d158acfd368cf02e7bcd147bac70375683) |
| **Attack.** pay 10 ADA while the emergency switch is raised | refused by the node, `PlutusFailure` | `5dea406205370314…`, never on chain |
| queue close to the payee (2 of 3) | landed | [`dfe5d8626ebce6c6…`](https://preprod.cardanoscan.io/transaction/dfe5d8626ebce6c655b8c04bed56d43f1da16cf6310f7a615ae98d5ec9097b36) |
| execute close | landed | [`8f21f3dc43c67664…`](https://preprod.cardanoscan.io/transaction/8f21f3dc43c676649a335237cfbb858fc1a7ab773e4804ff8d39c84790eec732) |

## Other refusals covered by tests

`aiken check` in `on-chain/` runs 93 checks. The refusals they cover include these.

- **One-time keys.** A payment that reuses a key, does not move the signer's
  key index forward, or uses a key past the signer's tree is refused
  (`pay_with_an_already_used_key_refused`, `pay_that_does_not_advance_the_key_refused`,
  `pay_with_a_leaf_past_the_tree_refused`).
- **Signatures.** No signature, the same signer twice, or a signature made for
  another payout or another wallet output is refused
  (`pay_with_no_signature_refused`, `pay_with_the_same_signer_twice_refused`,
  `signature_for_another_payout_refused`, `a_signature_for_another_wallet_output_fails`).
- **Amounts.** Paying more than was signed, over the two-signature cap, or past
  the period's allowance is refused (`pay_that_takes_more_than_signed_refused`,
  `pay_over_operational_cap_refused`, `allowance_used_up_within_the_period_refused`).
- **Queue and close.** A queue with fewer signatures than the vault needs, a
  shorter delay, a second item while one waits, a close that pays someone else
  or keeps part of the funds, and a close approval reused for an update are all
  refused.
- **Signature scheme.** Winternitz test vectors shared with the off-chain code
  reject a flipped signature byte and another message (`wots_vectors.test.ak`),
  and the off-chain encoder matches the chain byte for byte (`offchain_parity.test.ak`).

## What it does not protect against

These are stated in full in the [specification's limits](spec/pq_treasury.md#limits-stated).

- **Close and rewrite are not hybrid.** Payouts need both the wallet's Ed25519
  keys and the one-time signatures. Close and rewrite rely on the one-time
  signatures alone.
- **Key supply.** Each signer has 1024 one-time keys and must be rotated
  before they run out, with a queued rewrite of the rules (`AdminUpdate`).
- **The emergency switch.** Raising it turns direct payments off. Only a
  queued rewrite (`AdminUpdate`) lowers it, and the app has no button for
  that yet. Large payouts and a close still run through the vault.
- **Size.** A signature with its proof is about 2.5 KB, so a transaction holds
  five at most, and the vault threshold should stay at four or fewer.
- **Script addresses as recipients.** A payout output carries the payout tag
  as its datum, so a script that needs its own datum cannot be paid directly.
- **Unaudited.** The scripts have only been reviewed by the team.

## Reporting a problem

This is testnet code with no real funds. Open an issue on this repository, or
if you would rather not post it publicly, say so in an issue and we will
arrange another channel.
