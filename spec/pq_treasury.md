# Quantum-safe treasury

## Overview

A team keeps its treasury in a smart wallet from the
[contracts-library](https://github.com/input-output-hk/contracts-library)
(v0.2.0, beta). The `pq_treasury` script plugs into that wallet in two places.

- As a **spender script**, it must approve every payout.
- As the wallet's **admin**, it must approve closing the wallet or rewriting
  its datum.

Its approvals are signed with **one-time hash-based signatures** (Winternitz,
w = 16, over blake2b-256). Their security rests on the hash function alone, so
a quantum computer that can break Ed25519 gains nothing against them.

The wallet keeps its own **Ed25519 member floor** on every payout (the
`threshold` of `members` in its Settings). A payout therefore needs both the
classical floor and the quantum-safe tier. Closing and rewriting go through the
admin path only, which is this script.

How much a payout needs depends on its size and on time.

| Tier        | Signatures  | Limit                       | Path                         |
|-------------|-------------|-----------------------------|------------------------------|
| Allowance   | `t1`        | `cap1` per period           | `Pay`                        |
| Operational | `t2`        | `cap2` per period           | `Pay`                        |
| Vault       | `m_vault`   | none                        | `Queue`, wait, `Execute`     |
| Emergency   | `m_vault`   | turns `Pay` off             | `RaiseEmergency`             |
| Admin       | `m_vault`   | close or rewrite the wallet | `Queue`, wait, `Execute`     |

`m_vault` is below the number of signers `n` (the default is `n - 1`), so one
lost signer never locks the treasury.

## Actors

| Actor    | Role                                                                                     |
|----------|------------------------------------------------------------------------------------------|
| Signer   | Holds one tree of 1024 one-time keys and signs actions with the next unused key.          |
| Member   | Holds an Ed25519 key counted by the wallet's own floor on payouts.                        |
| Submitter| Builds and pays for a transaction. Anyone can submit `Execute` once its delay has passed. |

## Assets

- **Wallet token**: the smart wallet's one-shot NFT. Its policy is the wallet
  script's hash, so only the wallet's own creation can mint it.
- **Treasury funds**: lovelace and any native assets held in the wallet UTxO.

## Validator `pq_treasury`

### Parameter

`seed: OutputReference` is the output the wallet's creation spends. It gives
each treasury its own script hash, and the script's credential can be
registered only in that transaction.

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

A valid state has `n >= 2` signers, 32-byte roots, `1 <= t1 <= t2 <= m_vault < n`,
`0 <= cap1 <= cap2`, and positive `period_ms` and `delay_ms`.

### Signatures

Each signature names its signer, the hash of the one-time public key, a Merkle
proof of 10 siblings and the 2144-byte Winternitz signature. The script checks
that

- signers appear in strictly increasing order, so no signer counts twice,
- the key sits at that signer's `next_index` in that signer's tree, and
- the signature is valid over the payload below.

Every signer that signs moves to its next key in the new state. A key never
signs twice.

The payload is `blake2b_256(cbor(SignedPayload))` over

    tag            "PQ-TREASURY-v1"
    instance       this script's hash
    wallet_ref     transaction id and index of the wallet input being spent
    action         the redeemer's action
    signer         the signer's position
    leaf_index     the key's position in the signer's tree

The wallet input fixes the exact state signed over, so a signature fits one
treasury, one state and one action.

Merkle leaves are `blake2b_256(0x00 ++ key_hash)` and inner nodes are
`blake2b_256(0x01 ++ left ++ right)`.

### Redeemer

`PqRedeemer { action, signatures }`, where `action` is one of the following.

**`Pay { recipient, amount }`**

- The wallet input is spent with the wallet's `Spend` redeemer.
- `emergency` is not raised.
- At least `t1` valid signatures. With `t2` or more the period limit is `cap2`,
  otherwise `cap1`.
- If the validity range's lower bound is at least `period_start + period_ms`, a
  new period starts there and `period_spent` becomes `amount`. Otherwise
  `amount` is added to `period_spent`. The result must not exceed the limit.
- The wallet loses exactly `amount` lovelace and no other asset, and an output
  to `recipient` holds at least `amount`.
- The new state is the old one with the signers moved on and the period
  updated.

**`Queue { kind }`**

- The wallet input is spent with `Spend`, with at least `m_vault` signatures.
- Nothing is pending. A queued `Payout` has a positive amount.
- The wallet's value is unchanged.
- The new state holds `kind` as pending, ready at the validity range's upper
  bound plus `delay_ms`.

`kind` is one of `Payout { recipient, amount }`, `AdminClose { recipient }` or
`AdminUpdate { new_datum_hash }`.

**`Execute`**

Needs no signature, because it was approved when queued and the delay is the
window to cancel it. It carries none, the validity range's lower bound is at
least the item's ready time, and then

- a `Payout` runs as `Pay` does (exact outflow, output to the recipient),
  spent with `Spend`, and clears the pending item.
- `AdminClose` requires the wallet's `Close` redeemer and one output to
  `recipient` holding all the wallet's lovelace and every asset except the
  burned wallet token.
- `AdminUpdate` requires the wallet's `UpdatePermissions { out_ix }` redeemer.
  The output at `out_ix` stays at the wallet address with the same value, and
  its datum hashes to `new_datum_hash`. If that datum keeps this script, its
  state must be valid, with nothing pending, and no signer whose root is kept
  may move back to an earlier key.

**`Cancel`**

Spent with `Spend`, something pending, at least `n - m_vault + 1` signatures,
and value unchanged. The pending item is cleared. That count is the smallest
group the remaining signers could not outvote. One rogue signer cannot veto
the others, and a group large enough to block the vault anyway can.

**`RaiseEmergency`**

Spent with `Spend`, not already raised, at least `m_vault` signatures, and
value unchanged. Only an `AdminUpdate` can lower it.

### Why every action checks the wallet redeemer

The wallet accepts its admin whenever this script runs in the transaction,
whatever the script was asked to approve. Without the check, a one-signature
`Pay` approval could sit beside the wallet's `Close` redeemer and release the
whole treasury. Each action therefore names the wallet redeemer it accepts.

### Publish

- **Register** only when the `seed` is spent in the same transaction and
  exactly one output is a wallet listing this script, with a valid initial
  state (every `next_index` 0, nothing spent, nothing pending, no emergency).
- **Unregister** only when the wallet input is spent through `Close` or
  `UpdatePermissions` and this script's own withdrawal runs in the same
  transaction.

## Transactions

| Transaction | Inputs                       | Outputs                                    | Withdrawals / certificates |
|-------------|------------------------------|--------------------------------------------|----------------------------|
| Create      | seed, funding                | wallet with initial state                  | register `pq_treasury`     |
| Pay         | wallet, fee input            | wallet continuation, payout to recipient   | withdraw-0 `pq_treasury`   |
| Queue       | wallet, fee input            | wallet continuation                        | withdraw-0 `pq_treasury`   |
| Execute     | wallet, fee input            | continuation and payout, or close output   | withdraw-0 `pq_treasury`   |
| Close       | wallet, fee input            | everything to the queued recipient         | withdraw-0, unregister     |

## Invariants

1. No payout leaves the wallet without one-time signatures (`t1` or more for
   `Pay`, `m_vault` when a vault payout is queued) and the wallet's Ed25519
   floor.
2. Within a period, `Pay` never releases more than `cap2` in total, and never
   more than `cap1` without `t2` signatures.
3. Anything larger, any close and any rewrite waits `delay_ms` after `m_vault`
   signers approve it, and `n - m_vault + 1` signers can cancel it in that time.
4. A one-time key signs at most once on chain.
5. An approval applies to exactly one wallet, one state and one action.

## Limits, stated

- **Hybrid on payouts.** The wallet library requires its Ed25519 floor on
  every payout. Against an attacker who breaks Ed25519, payouts are still held
  by the one-time signatures. Close and rewrite rely on the one-time
  signatures alone.
- **Transaction size.** A signature with its proof is about 2.5 KB. The
  maximum transaction size bounds how many signatures one action can carry, so
  `m_vault` should stay small (four or fewer).
- **Key supply.** Each signer has 1024 keys. A signer who runs out is rotated
  with an `AdminUpdate`.
- **Signer software.** Signers must never sign twice with one key. The
  off-chain signer keeps a local record of used keys, and the chain refuses
  reuse once a signature has landed. A key signed for a transaction that never
  landed must still be treated as used.
- **Not audited.** This is testnet software written for a hackathon.
