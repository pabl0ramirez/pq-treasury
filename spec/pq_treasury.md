# Quantum-safe treasury

## Overview

A team keeps its treasury in a smart wallet from the
[contracts-library](https://github.com/input-output-hk/contracts-library)
(v0.2.0, beta). The `pq_treasury` script plugs into that wallet in two places.

- As a **spender script**, it must approve every payout.
- As the wallet's **admin**, it must approve closing the wallet or rewriting
  its datum.

Its approvals are signed with **one-time hash-based signatures** (Winternitz,
w = 16, over blake2b-256). Their security rests on the preimage and
second-preimage resistance of blake2b-256, with no number-theory assumption
for Shor's algorithm to break. A quantum computer that breaks Ed25519 gains no
shortcut against them; Grover's search leaves about 128 bits of security.

The wallet keeps its own **Ed25519 member floor** on every payout (the
`threshold` of `members` in its Settings). A payout therefore needs both the
classical floor and the quantum-safe tier. Closing goes through the admin path
only, which is this script. This script is also the wallet's one depositor, so
every deposit runs it.

How much a payout needs depends on its size and on time.

| Tier        | Signatures  | Limit                       | Path                         |
|-------------|-------------|-----------------------------|------------------------------|
| Allowance   | `t1`        | `cap1` per period           | `Pay`                        |
| Operational | `t2`        | `cap2` per period           | `Pay`                        |
| Vault       | `m_vault`   | none                        | `Queue`, wait, `Execute`     |
| Emergency   | `m_vault`   | turns `Pay` off             | `RaiseEmergency`             |
| Admin       | `m_vault`   | close the wallet            | `Queue`, wait, `Execute`     |
| Deposit     | none        | ADA only, at least 10 ADA   | `Deposit`                    |

`m_vault` is below the number of signers `n` (the default is `n - 1`), so one
lost signer never locks the treasury.

## Actors

| Actor    | Role                                                                                     |
|----------|------------------------------------------------------------------------------------------|
| Signer   | Holds one tree of 1024 one-time keys and signs actions with the next unused key.          |
| Member   | Holds an Ed25519 key counted by the wallet's own floor on payouts.                        |
| Submitter| Builds and pays for a transaction. Anyone can submit `Execute` once its delay has passed. |

## Assets

- **Wallet token.** The smart wallet's one-shot NFT. Its policy is the wallet
  script's hash, so only the wallet's own creation can mint it.
- **Treasury funds.** Lovelace and any native assets held in the wallet UTxO.

## Validator `pq_treasury`

### Parameter

`seed: OutputReference` is the output the wallet's creation spends. It gives
each treasury its own script hash, and the creation it approves can happen
only once.

The script takes no wallet parameter, because the wallet's admin is this
script and the wallet's hash depends on its admin. Instead the script finds its
wallet in the transaction. The wallet is the only input that

1. sits at a script address,
2. holds a token of that script's own policy, and
3. carries an inline wallet datum whose `spenders` map lists this script.

A transaction with two such inputs is refused, so an approval always belongs
to exactly one wallet.

### State

The state is this script's entry in the wallet datum's `spenders` map, so it
moves forward in the same transaction that moves the money.

| Field          | Meaning                                                                   |
|----------------|---------------------------------------------------------------------------|
| `signers`      | One Merkle root per signer, each committing to 1024 one-time keys.         |
| `next_index`   | For each signer, the index of its next unused key.                        |
| `policy`       | `t1 cap1 t2 cap2 period_ms m_vault delay_ms`, as in the tier table.       |
| `period_start` | Start of the current spending period, in milliseconds.                    |
| `period_spent` | Lovelace paid by `Pay` in the current period.                             |
| `pending`      | At most one queued vault item and the time it becomes ready.              |
| `emergency`    | Once raised, `Pay` is refused.                                             |

A valid state has `n >= 2` signers, 32-byte roots that are all different,
`1 <= t1 <= t2 <= m_vault < n` with `m_vault >= 2`, `0 <= cap1 <= cap2`, `period_ms` longer than
`max_window_ms` (10 minutes) and a positive `delay_ms`.

### Signatures

Each signature names its signer, the key's position in the signer's tree, the
hash of the one-time public key, a Merkle proof of 10 siblings and the
2144-byte Winternitz signature. The script checks that

- signers appear in strictly increasing order, so no signer counts twice,
- the key's position is at or above that signer's `next_index`, and the key
  sits there in that signer's tree,
- for every action but `Cancel`, the key's position is below 1000, since the
  last 24 keys (`cancel_reserve`) are kept for cancelling, and
- the signature is valid over the payload below.

In the new state each signer that signed moves to the position after the key
it used. A key never signs twice on chain, and no key below a used one can be
used later. A signer may skip ahead. That wastes keys but lets a signer whose
signature never landed move on to a fresh key instead of signing a second
message with the same one.

The payload is `blake2b_256(cbor(SignedPayload))` over

    tag            "PQ-TREASURY-v1"
    instance       this script's hash
    wallet_ref     transaction id and index of the wallet input being spent,
                   or for Cancel the queued item (signed_over below)
    action         the redeemer's action
    signer         the signer's position
    leaf_index     the key's position in the signer's tree

The wallet input fixes the exact state signed over, so a signature fits one
treasury, one state and one action. A cancel is the exception. Its
`wallet_ref` is `blake2b_256(cbor(pending))` with index 0 (`signed_over`), so
it names the queued item rather than the wallet output, and a deposit or
payment that moves the output cannot make it stale before it lands (found in
the second review, round five). It still signs once, since its key must sit at
or above the signer's `next_index`.

Merkle leaves are `blake2b_256(0x00 ++ key_hash)` and inner nodes are
`blake2b_256(0x01 ++ left ++ right)`.

### Redeemer

`PqRedeemer { action, signatures }`, where `action` is one of the following.

**`Pay { recipient, amount }`**

- The wallet input is spent with the wallet's `Spend` redeemer.
- `emergency` is not raised.
- Nothing is queued. A payment would move the wallet output while the
  signers who did not queue an item may be cancelling it (found in the second
  review, round six).
- At least `t1` valid signatures. With `t2` or more the period limit is `cap2`,
  otherwise `cap1`.
- The validity range spans at most `max_window_ms` (10 minutes). The ledger
  only checks that a lower bound is not in the future, so without this a
  submitter could date a payment back into an idle period and collect its
  allowance.
- If the validity range's lower bound is at least `period_start + period_ms`, a
  new period starts there and `period_spent` becomes `amount`. Otherwise
  `amount` is added to `period_spent`. The result must not exceed the limit.
- The wallet loses exactly `amount` lovelace and no other asset, and an output
  to `recipient` holds at least `amount` and carries the payout tag, which is the
  wallet input's output reference as its inline datum.
- The new state is the old one with the signers moved on and the period
  updated.

**`Queue { kind }`**

- The wallet input is spent with `Spend`, with at least `m_vault` signatures.
- Nothing is pending. A queued `Payout` has a positive amount.
- The wallet's value is unchanged.
- The new state holds `kind` as pending, ready at the validity range's upper
  bound plus `delay_ms`.

`kind` is `Payout { recipient, amount }` or `AdminClose { recipient }`. The
type also has `AdminUpdate { new_datum_hash }`, a rewrite of the wallet datum,
and `Queue` refuses it. The wallet library keeps a listed spender's data
unchanged across an update (`withdrawals_kept_unchanged`), and a rewrite has
to change this script's state, so the wallet could never accept one. To rotate
signers or change limits, close the treasury and create a new one.

**`Execute`**

Needs no signature, because it was approved when queued and the delay is the
window to cancel it. It carries none, the validity range's lower bound is at
least the item's ready time, and then

- a `Payout` runs as `Pay` does (exact outflow, output to the recipient),
  spent with `Spend`, and clears the pending item.
- `AdminClose` requires the wallet's `Close` redeemer and one output to
  `recipient`, carrying the payout tag, holding all the wallet's lovelace and
  every asset except the burned wallet token.
- `AdminUpdate` is refused, should one ever be pending.

**`Cancel`**

Spent with `Spend`, something pending, at least `n - m_vault + 1` signatures,
and value unchanged. The pending item is cleared. That count is the smallest
group the remaining signers could not outvote. One rogue signer cannot veto
the others, and a group large enough to block the vault anyway can.

**`RaiseEmergency`**

Spent with `Spend`, not already raised, at least `m_vault` signatures, and
value unchanged. Nothing lowers it. Queued payouts and a queued close still run.

**`Create`**

The wallet library asks the admin to approve the wallet's creation, and the
admin is this script. `Create` carries no signature and approves only the
transaction that spends `seed`, spends no wallet naming this script, and makes
exactly one wallet naming it, in a valid initial state (every `next_index` 0,
nothing spent, nothing pending, no emergency), with this script as the wallet's
one depositor. The seed can be spent once, so this approval can be given once.

**`Deposit`**

The wallet runs every depositor on a deposit, and this script is its one
depositor. `Deposit` carries no signature and requires the wallet input spent
with the wallet's `Deposit { out_ix }` redeemer, nothing queued, the output at `out_ix` at the
wallet address, with the same assets except lovelace, at least
`min_deposit_lovelace` (10 ADA) more lovelace, and the depositors unchanged.
Without a depositor the library accepts any deposit, and tokens of an
attacker's own policy would make every later spend run out of budget (found in
the second review, round two). The minimum makes each deposit, which moves the
wallet output that signatures name, cost its sender 10 ADA, kept by the
treasury.

### Why every action checks the wallet redeemer

The wallet accepts its admin whenever this script runs in the transaction,
whatever the script was asked to approve. Without the check, a one-signature
`Pay` approval could sit beside the wallet's `Close` redeemer and release the
whole treasury. Each action therefore names the wallet redeemer it accepts.

### Publish

The ledger checks a transaction's withdrawals before its certificates. A
credential registered in a transaction cannot be withdrawn from in that same
transaction, so a treasury is made in two steps.

- **Prepare** registers the credential while nothing names this script, no
  input or output is a wallet listing it and the seed is not spent. This
  changes nothing except who paid the deposit.
- **Create** withdraws the reward balance (the `Create` approval), then unregisters and
  registers the credential again. The wallet requires its spenders to be
  registered in the creating transaction, and this is how it sees that.
  Unregistering here needs this script's own withdrawal and a registration of
  it later in the same transaction; registering here needs the creation rule
  above.

After creation, **Unregister** only when the wallet input is spent through
`Close` or `UpdatePermissions`, this script's own withdrawal runs in the same
transaction, and among the certificates touching this script's credential the
first is an unregistration and the last a registration (`re_registered`, found
in the second review, round eight), so the credential always ends registered. A
wallet anyone can build that names this script reaches this path too, and an
unregistered credential would make every spend fail, the signers' cancel
included (found in the second review, rounds one and seven). Every other certificate, delegation included, is refused,
so the script's reward account never earns rewards. It can still be paid
into. A stake pool may name it as its reward account, and the pool's deposit
is paid into it when the pool retires. The ledger makes a withdrawal take the
whole balance, so the script never reads the amount, and the client reads the
balance and withdraws all of it in every action (second review, round nine).
Before that fix the client always withdrew 0, and a thief could make every
cancel fail until its queued item was ready. Funds paid there go to whoever
builds the next transaction.

## Transactions

| Transaction | Inputs                       | Outputs                                    | Withdrawals / certificates |
|-------------|------------------------------|--------------------------------------------|----------------------------|
| Prepare     | funding                      | change                                     | register `pq_treasury`     |
| References  | funding                      | `pq_treasury` and the wallet script, each as a reference script | none |
| Create      | seed, funding                | wallet with initial state                  | withdrawal, unregister, register, mint wallet token |
| Deposit     | wallet, funding              | wallet continuation with more ADA          | withdrawal by `pq_treasury` |
| Pay         | wallet, fee input            | wallet continuation, payout to recipient   | withdrawal by `pq_treasury` |
| Queue       | wallet, fee input            | wallet continuation                        | withdrawal by `pq_treasury` |
| Execute     | wallet, fee input            | continuation and payout, or close output   | withdrawal by `pq_treasury` |
| Close       | wallet, fee input            | everything to the queued recipient         | withdrawal, unregister, register |

## Invariants

1. No payout leaves the wallet without one-time signatures (`t1` or more for
   `Pay`, `m_vault` when a vault payout is queued) and the wallet's Ed25519
   floor.
2. Within a period, `Pay` never releases more than `cap2` in total, and never
   more than `cap1` without `t2` signatures.
3. Anything larger and any close waits `delay_ms` after `m_vault`
   signers approve it, and `n - m_vault + 1` signers can cancel it in that
   time. With at most five signers, a cancel always fits in a transaction.
   The last 24 keys of every signer (`cancel_reserve`) sign only a cancel, so
   a thief who uses up a signer's other keys still leaves its owner keys to
   cancel with (found in the second review, round four).
   A cancel's signatures name the queued item, and no deposit or payment
   lands while an item waits, so moving the wallet output cannot keep a
   cancel out (found in the second review, rounds five and six).
4. A one-time key signs at most once on chain.
5. An approval applies to exactly one wallet, one state and one action.
6. Every payout and close is paid to an output of its own. The output carries
   the wallet input's reference as its inline datum, and no two inputs share a
   reference, so one output never satisfies two payouts in the same
   transaction (double satisfaction), whatever other scripts run beside it.
7. A deposit adds only lovelace, at least 10 ADA, so no one outside the
   signers can add the tokens that would put spends over budget.

## Limits, stated

- **Hybrid on every spend.** Pay, Queue, Cancel, RaiseEmergency and running
  a queued payout are wallet spends, and the wallet library requires its
  Ed25519 floor on every spend, so each needs that floor and, except the
  queued payout whose signatures were given when it was queued, the one-time
  signatures. Against an attacker who breaks Ed25519, the one-time signatures
  still hold. Running a queued close goes through the wallet's `Close`, which
  needs only this script's approval.
- **The Ed25519 floor is needed to act.** Because every action but a queued
  close is a wallet spend, losing the wallet's Ed25519 member keys means nothing new can
  be paid or queued, and the funds stay in the wallet. The Settings instance
  that holds the floor is sealed at creation. Its propose and apply key is
  made by the client, signs the launch and is thrown away, so the floor can be
  neither changed nor closed. Before this (found in the second review, round
  four) the member key controlled it with no delay, and whoever held that key
  could close it and freeze the treasury.
- **Stolen signer secrets.** A thief holding the secrets of `m_vault` signers
  and the member key can pay within the payment limits, and can freeze the
  treasury, for example by cancelling its own queued item with those
  signers' reserved keys, which leaves them no key at all, or by using up a
  stolen signer's ordinary keys with one payment signed with key 999. It cannot
  run a queued close or payout past the cancel of the rightful holders, as
  long as their client withdraws the script's reward balance and the ledger
  does not allow direct deposits to reward accounts (see the reward account
  and direct deposits below; second review, rounds nine and ten).
- **A wallet anyone can build.** This script cannot tell its own wallet from
  a wallet an attacker builds that names it, because the wallet's script hash
  is derived from this script's hash. Such a wallet can run its own close with
  this script's approval, but it can no longer leave this script's credential
  unregistered (found in the second review, round one, fixed in round seven),
  so it affects only the attacker's own funds. A real close leaves the new
  registration deposit, about 2 ADA, locked.
- **Transaction size.** A signature with its proof is about 2.5 KB, and the
  ledger allows 16,384 bytes per transaction. Inline, the two scripts and one
  signature do not fit (a one-signature payment measured 17,112 bytes before the
  payout tag was added), so every signed action spends against the reference
  scripts. With them, a one-signature payment measured 3,652 bytes and a
  two-signature one 6,248 on the devnet. That leaves room for five signatures at most, so `m_vault`
  should stay small (four or fewer). The reference outputs sit at this
  script's own address, where nothing can spend them, so their minimum coin
  (about 60 tADA per treasury) is locked for good. A treasury has at most
  five signers (`max_signers`), so no action needs more than five signatures.
- **Period start at creation.** Creation checks every rule of the initial
  state except `period_start`, which is whatever the creator sets (the client
  sets the creation time). It only shifts when the first period ends.
- **Key supply, no rotation in place.** Each signer has 1024 keys, 1000 for
  any action and the last 24 for cancelling only. A signer at index 1000 can
  only cancel, and at index 1024 can no longer sign. No rewrite of the rules can run (see `Queue`),
  so signers are not rotated in place. When keys run low, the signers create a
  new treasury, queue a close of the old one to a key address, and deposit
  from there into the new one. A close cannot pay a treasury directly (see
  "Key-address recipients"). That needs `m_vault` signers with keys left, so it
  should start well before any runs out.
- **Interrupted signing.** A deposit moves the wallet output, and each
  signature but a cancel's names one wallet output, so a signature prepared
  before a deposit lands no longer fits. Anyone can deposit while nothing is
  queued, so anyone can interrupt signing, at 10 ADA a time, kept by the
  treasury.
- **Credential registered first.** The script's hash is public once the seed
  is chosen. Anyone can register its credential before Prepare, and Prepare
  then fails. No funds are at risk; the creator starts again with a new seed.
- **A period can end early.** A period starts at the lower bound of the
  payment that opens it, which may be up to 10 minutes before the real time,
  so one period can end up to 10 minutes early, which gains at most one allowance, once.
- **Key-address recipients (found in the second review, round three).** A
  payout or close output carries the payout tag as its datum, so a script
  address, another treasury's wallet included, would receive an output it can
  never spend. `Pay` and `Queue` refuse a recipient that is not a key address.
- **Per period, not a sliding window.** A period starts at the payment that
  opens it. Spending `cap1` just before a period ends and again just after
  takes twice `cap1` within minutes. Invariant 2 holds within a period, not
  within every 24 hours.
- **The reward account.** Anyone can make this script's reward balance
  non-zero (a stake pool that names the account as its reward account pays
  its deposit there when it retires), and the ledger then requires a
  withdrawal to take it all. The script accepts any amount. The client reads
  the balance from its chain provider and withdraws all of it in every action,
  before any key is used, and fails rather than guess when the provider
  cannot report it. Under the current ledger (Conway, protocol 11 on preprod
  and preview, 13 December 2026) the balance changes only at an epoch
  boundary. When the ledger refuses an action only because the balance moved
  after it was read, the client sends the same signatures again with the
  balance read afresh, so a retry uses up no key (second review, round ten).
- **Direct deposits to reward accounts.** CIP-159, planned for the next ledger
  era, lets anyone pay into a reward account in any block, with no witness. A
  thief could then change this script's balance every block, and a cancel
  built on a read one block old would never match it. The script's approval
  is a Plutus V3 withdrawal, which must still take the whole balance. Before a
  network runs that era, the approval has to move to a form that may withdraw
  less (a later script version, or a sub-transaction). Until then, run a
  treasury only on a network that has not adopted it. Until round nine of the
  second review the client always withdrew 0, which let a thief block the
  rightful cancel. We have not yet run this on a node with a non-zero balance.
- **Coins, not amounts.** A payout fixes how much leaves the wallet and that
  the recipient receives at least that much. Lovelace is fungible, so it does
  not fix which coins reach the recipient. Non-ADA assets cannot leave the
  wallet through `Pay`.
- **Tagged payout outputs.** A payout or close output carries the payout tag
  as its inline datum. A key address ignores it. A script address that needs a
  datum of its own cannot be paid directly; pay a key address and forward.
- **Found in our own review.** Until 11 December 2026 a payout only needed
  some output to the recipient holding the amount. Two payouts to the same
  recipient in one transaction, from two treasuries, or one beside any other
  payment to that recipient, could count the same output, and the submitter
  kept the difference. The tag closes it. The case is a test in
  `on-chain/lib/pq_treasury/double_satisfaction.test.ak` and an attack the
  devnet test sends.
- **Close burns through the wallet.** The wallet library's close check
  requires its token to be burned. This script checks where the rest goes.
- **Queue timing.** A queued item's ready time is the transaction's upper
  validity bound plus `delay_ms`. The submitter picks that bound, so it can
  delay an item but never speed one up, and the ledger refuses bounds beyond
  its time horizon.
- **Signer software.** Signers must never sign twice with one key. The
  off-chain signer records a key as used before it signs, signs next with the
  first key past both its record and the chain's `next_index`, and the chain
  refuses any key below `next_index`. A key that signed for a transaction that
  never landed stays used, and the signer skips past it. The record lives in
  the browser, so two devices restored from the same backup, or a browser
  whose storage was cleared after a signature that never landed, can sign
  again with the same key. The chain lets only one such transaction land, but
  a key that signed two messages is weaker. Sign from one device at a time.
- **Found in the second review, 12 December 2026, and fixed.** A payment
  could be dated back to a period boundary in the past, so after idle days one
  signer could collect each idle day's allowance at once; the validity range
  is now limited to 10 minutes (`pay_dated_back_into_an_idle_period_refused`).
  A state could list one signer's root twice, so one key counted as two
  signers and could sign twice; roots must now differ
  (`duplicate_root_is_invalid`, `duplicate_root_cannot_be_created`). In its
  second round, the wallet had no depositor, so anyone could add tokens until
  every spend ran out of budget; this script is now the one depositor and
  accepts ADA only (`deposit_adding_a_token_refused`). And a rewrite of the
  rules could never run, though we had said signers were rotated that way; it
  is now refused when queued (`queue_a_rewrite_refused`).
- **Not audited.** This is testnet software written for a hackathon.
