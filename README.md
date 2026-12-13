# PQ Treasury

A Cardano treasury whose payouts need one-time hash-based signatures, so a
quantum computer that breaks Ed25519 cannot empty it. Small payments go
through fast, large ones wait in a vault where the signers can cancel them,
and an emergency switch stops direct payments.

Built for the Cardano DevX hackathon (10 to 13 December 2026) by
**Matrix CR Studio**.

A 57 second video is on [X](https://x.com/matrixcrstudio/status/2131799501169901964),
posted on 12 December, when the node had refused the first five attacks.

| Team member | Role |
|---|---|
| Pablo Ramirez | contracts, off-chain, app |

## Why

Every key that controls ADA today is an Ed25519 key. A treasury (a project's
grant fund, a DAO's reserve, a company's operating account) also needs rules
a single key cannot express, such as daily limits, more signers for larger
amounts, a delay before a big payout leaves, and a way to stop everything.
PQ Treasury adds those rules on top of IOG's smart wallet from the
[contracts-library](https://github.com/input-output-hk/contracts-library),
and every approval is a Winternitz one-time signature (w = 16, over
BLAKE2b-256) whose security rests on properties of the hash function, with no
number-theory assumption for Shor's algorithm to break.

## How it works

The treasury is a contracts-library smart wallet. Our validator,
`pq_treasury`, is both a spender script the wallet must run on every payout
and the wallet's admin, which must approve closing it, and its one depositor,
which accepts deposits of ADA only.
The wallet keeps its own Ed25519 member floor on every spend, so a payout
needs both.

| Tier | Signatures | Limit | Path |
|---|---|---|---|
| Allowance | `t1` | `cap1` per period | `Pay` |
| Operational | `t2` | `cap2` per period | `Pay` |
| Vault | `m_vault` | none, after a delay | `Queue`, wait, `Execute` |
| Emergency | `m_vault` | turns `Pay` off | `RaiseEmergency` |
| Admin | `m_vault` | close the wallet, after a delay | `Queue`, wait, `Execute` |
| Deposit | none | ADA only, at least 10 ADA | `Deposit` |

Anything queued can be cancelled by `n - m_vault + 1` signers before it is
ready. Each signer holds a Merkle tree of 1024 one-time keys, the last 24 of
them kept for cancelling, so a thief who uses up a signer's keys cannot stop
its owner from cancelling. The chain keeps the next usable index per signer
and refuses any key below it, so no key signs twice on chain. The full protocol, its invariants and its stated limits are in
[spec/pq_treasury.md](spec/pq_treasury.md).

## The five criteria, and where to check each

| Criterion | What PQ Treasury does | Where to check |
|---|---|---|
| Technical execution | One validator that is both a spender the smart wallet must run on every payout and the wallet's admin. Merkle trees of one-time keys with an on-chain index per signer, so no key signs twice. Every signed action spends against reference scripts to stay under the 16,384 byte transaction limit | [on-chain/validators/pq_treasury.ak](on-chain/validators/pq_treasury.ak), [on-chain/lib/pq_treasury/](on-chain/lib/pq_treasury/), [Measured](#measured) |
| Innovation | Every approval is a hash-based one-time signature, so a quantum computer that breaks Ed25519 cannot approve a payout or a close. Limits per period, a cancellable wait for large payouts and an emergency switch sit in the same contract | [spec/pq_treasury.md](spec/pq_treasury.md), [pitch](pitch/PQ_Treasury_pitch.pdf) |
| Completion | A live app on preprod, a demo treasury with its addresses and policy ids below, and a browser test that drives the app on preprod. `just build` and `just test` run the contracts, the off-chain library and the devnet end to end | [Live on preprod](#live-on-preprod), [Run it](#run-it) |
| Security | 138 Aiken checks (131 for the treasury, 7 for the generated gift card) and 65 off-chain tests (55 for the treasury, 10 generated; 3 of them need a devnet). Fourteen attacks sent to a preprod node and refused there, eleven of them also refused on a devnet (listed below and in [SECURITY.md](SECURITY.md)). Stated invariants and stated limits. A double satisfaction flaw we found in our own review, and the findings of a second review in eleven rounds on 12 and 13 December, among them a junk-token deposit and a close to a script address that could each lock the treasury for good, five ways for a thief holding stolen keys to keep the owners from cancelling its close, one of them open to anyone with no keys, and a rewrite path that could never run; each is fixed with a test or stated as a limit | [Attacks the contract refuses](#attacks-the-contract-refuses), [spec invariants](spec/pq_treasury.md#invariants) |
| Tools | Generated with cardano-init 0.6.0 (its first commit is this repository's first). The contracts-library smart wallet and Settings are used unchanged through `@contracts-library/meshjs` 0.2.0, and `pq_treasury` plugs in where the library expects a delegated spender | [What is new and what is reused](#what-is-new-and-what-is-reused), [Notes on the tools](#notes-on-cardano-init-and-the-contracts-library) |

How it would earn, who pays and the road to mainnet are in the
[pitch](pitch/PQ_Treasury_pitch.pdf), with a source for every figure in
[pitch/SOURCES.md](pitch/SOURCES.md). In short, the contract stays open
source and the product is the signer that generates, tracks and backs up the
one-time keys on each treasury's own machines.

## What is new and what is reused

| Reused, unchanged | Licence |
|---|---|
| IOG contracts-library smart wallet and Settings (Aiken v0.2.0, `@contracts-library/meshjs` 0.2.0) | Apache-2.0 |
| HarmonicLabs Winternitz signatures, on-chain verifier and off-chain signer, byte-identical copies at commit `dd4d03d` | Apache-2.0 |
| cardano-init 0.6.0 scaffold (Justfiles, devnet harness) | Apache-2.0 |
| MeshJS `@meshsdk/core` 2.0.1 | Apache-2.0 |

New for this hackathon, all of it judged
- the `pq_treasury` validator and its library (state rules, Merkle proofs, types) with their tests;
- the off-chain transaction builders, the one-time key signer and keychain, and `TreasuryClient`;
- the devnet end to end test with its attacks, and the browser test on preprod;
- the app in `frontend/`, the landing page and the pitch.

The gift card example cardano-init generates is still in the repository and
is not ours. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) has every
licence.

## Attacks the contract refuses

All fourteen were signed and submitted to a preprod node on 12 December by
[off-chain/scripts/attacks-preprod.ts](off-chain/scripts/attacks-preprod.ts), against the current contract, and the node
refused all fourteen. Eleven of them also run against the deployed scripts on a local devnet in
[off-chain/src/pq/treasury.integration.test.ts](off-chain/src/pq/treasury.integration.test.ts), where the builder's script
evaluation refuses them before anything is submitted. Every transaction, the node's replies and the contract line behind
each refusal are in [SECURITY.md](SECURITY.md).

| Attack | Why it fails |
|---|---|
| Deposit a token of the sender's own policy; about 80 such policies would put every spend over budget and lock the treasury | `pq_treasury` is the wallet's one depositor and accepts ADA only (found in a second review on 12 December, fixed) |
| Deposit 5 ADA | A deposit must add at least 10 ADA, which stays in the treasury |
| Pay 40 ADA to an output that is not tagged, so two payouts could share it | Every payout output must carry its wallet input's reference as an inline datum (also `on-chain/lib/pq_treasury/double_satisfaction.test.ak`) |
| Drain the wallet through Close with a one-signature payment approval | Close needs the vault quorum and the delay, and an approval binds to exactly one action |
| Pay 150 ADA with one signature | Over the allowance tier for one signature |
| Execute a queued payout before its delay | The queue holds it until the delay has passed |
| Pay 10 ADA while the emergency switch is raised | `Pay` is off during an emergency |
| Pay with a key that already signed, from a second copy of the signer's keys | The chain keeps each signer's next key index and refuses any key below it |
| Pay with a validity range opened two days back, to collect idle days' allowances | A payment's validity range may span at most 10 minutes (found in a second review on 12 December, fixed) |
| Queue a close to a script address, such as a treasury's wallet | A close output carries the payout tag as its datum, which a script could never spend, so recipients must be key addresses (found in a second review on 12 December, fixed) |
| With two signers' stolen secrets, queue a close using their last keys, so their owners have no key left to cancel it | The last 24 keys of every signer sign only a cancel (found in a second review on 12 December, fixed) |
| Deposit while a queued close waits, again and again, so the owners' cancel is always signed against a spent output | No deposit lands while an item waits, and a cancel's signatures name the queued item, not the wallet output (found in a second review on 12 December, fixed) |
| Pay tiny amounts while a queued close waits, for the same effect | No payment lands while an item waits (found in a second review on 12 December, fixed) |
| Raise the emergency switch while a queued close waits, for the same effect | No emergency is raised while an item waits (found in a second review on 12 December, fixed) |

## Notes on cardano-init and the contracts-library

What we met while building, for the teams that maintain them.

- cardano-init 0.6.0 pinned contracts-library-aiken v0.1.0 on chain and
  `@contracts-library/meshjs` 0.2.0 off chain, while `aiken.toml` asks for the
  two to be bumped together. Our first work commit bumps the Aiken side to
  v0.2.0.
- A one-time signature with its Merkle proof is about 2.5 KB. Inline, the
  wallet script, our script and one signature measured 17,112 bytes, over the
  ledger's 16,384. Publishing both as reference scripts at creation brought a
  one-signature payment to 3,652 bytes. A note on this in the library's docs
  would help anyone adding a heavy delegated spender.
- Koios's public API does not answer browsers directly, so the app forwards
  `/koios/<network>` through its host ([frontend/vercel.json](frontend/vercel.json)).
- On preprod, Koios relayed `OutsideValidityIntervalUTxO` for a transaction
  whose lower bound its node had not reached yet. The client now sends the
  same signed bytes again until that node catches up (`refusedAsEarly` in
  [off-chain/src/pq/client.ts](off-chain/src/pq/client.ts)).

## Live on preprod

**The app is at [pq-treasury.vercel.app](https://pq-treasury.vercel.app).**
Connect a CIP-30 wallet set to preprod (Lace, Eternl) with some test ADA
from the [faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

A demo treasury, created 2026-12-13 on the current contract with 300 tADA and three signers (Treasurer, Controller, Board member). Its policy is 1 signature up to 100 ADA per daily period, 2 signatures up to 500 ADA per daily period, and 2 signatures with a 10 minute delay for anything larger. Everything below is also in [deployments/preprod.json](deployments/preprod.json). Demo treasuries made on 11 and 12 December run contracts before the fixes in [SECURITY.md](SECURITY.md); their records are kept, and the app shows a treasury's own script.

| | |
|---|---|
| Treasury (smart wallet) address | [`addr_test1wzl06grd23eyfqvtrz48puy78nenrdjqj8jq5ugr3qersjg9g79xk`](https://preprod.cardanoscan.io/address/addr_test1wzl06grd23eyfqvtrz48puy78nenrdjqj8jq5ugr3qersjg9g79xk) |
| Smart wallet script hash, also the wallet NFT policy id | `befd206d547244818b18aa70f09e3cf331b64091e40a710388323849` |
| Wallet NFT | `befd206d547244818b18aa70f09e3cf331b64091e40a71038832384950512054726561737572792064656d6f` ("PQ Treasury demo") |
| `pq_treasury` script hash (spender, admin and depositor) | `b6d92727fd76ca24a4d30f2dd691b1f32b4da3dde50ab30b070bb9b6` |
| `pq_treasury` script address (holds the reference scripts) | `addr_test1wzmdjfe8l4mv5f9y6v8jm453k8ejkndrmhjs4vctqu9mndsjjrnu5` |
| Settings policy id | `7813aae39e42b56960dcc7fd3428d91c814877ea99c0c3c205754eef` |
| Reference scripts | `70d707d34ba2ff3b8a8070502e2490f2580948e2667991b23e9b639cb575cecb#0` (`pq_treasury`, 8,617 bytes) and `#1` (wallet, 5,936 bytes) |
| Creation transaction | [`25996eb03ce7516b7057e513a12b2a9b448a3870a43307d174e21fb451a703f6`](https://preprod.cardanoscan.io/transaction/25996eb03ce7516b7057e513a12b2a9b448a3870a43307d174e21fb451a703f6) |

The app runs against preprod. Connect a Cardano wallet (Lace, Eternl, any
CIP-30 wallet) set to preprod, create a treasury, and use it. The demo
treasury above was made with
[off-chain/scripts/deploy-preprod.ts](off-chain/scripts/deploy-preprod.ts).
`pq_treasury` and the wallet script are parameterised per treasury, so every
treasury has its own script hash, address and wallet token policy.

## Run it

Needs [just](https://github.com/casey/just), Node 22,
[Aiken](https://aiken-lang.org) 1.1 and, for the local devnet,
[Yaci DevKit](https://github.com/bloxbean/yaci-devkit).

```bash
just build      # compile the validators, bundle the blueprint, build the off-chain library
just test       # Aiken tests, off-chain unit tests, then every transaction on a local devnet
just frontend   # the app at http://127.0.0.1:5173, on preprod
```

`just test` starts a throwaway Yaci devnet and runs the treasury end to end
there, including eight attacks that script evaluation refuses before they are
submitted (a deposit carrying a token, a deposit under 10 ADA, draining through
a close plus a one-signature approval, a payout whose output is not tagged and
so could be shared with another payout, paying over the allowance, executing
before the delay, paying during an emergency, queueing a close to a script
address).

The compiled blueprint, [blueprint/plutus.json](blueprint/plutus.json), is
committed so the app builds where Aiken is not installed. `just build`
writes it again from the contracts, so a contract change shows up as a
change to that file.

To host the app, import this repository in Vercel with `frontend` as the
root directory. [frontend/vercel.json](frontend/vercel.json) builds the
off-chain library and then the app, and forwards `/koios/<network>` to
Koios, whose public API does not answer browsers directly.

The app needs no keys. Optional settings are in
[frontend/.env.example](frontend/.env.example) (network, a Blockfrost project
id instead of Koios, the explorer). The off-chain scripts read
[off-chain/.env.example](off-chain/.env.example).

The browser test drives the built app on preprod with an injected CIP-30
wallet and saves a screenshot of every step. It needs `MNEMONIC` of a preprod
wallet with about 300 tADA, in the environment or in `off-chain/.env.local`.

```bash
cd frontend
npm run build && npx vite preview --port 4173 &
node scripts/browser-e2e.mjs
```

## Repository

| Path | What |
|---|---|
| [on-chain/validators/pq_treasury.ak](on-chain/validators/pq_treasury.ak) | the validator |
| [on-chain/lib/pq_treasury/](on-chain/lib/pq_treasury/) | state rules, Merkle proofs, types and their tests |
| [off-chain/src/pq/](off-chain/src/pq/) | transaction builders, the one-time key signer, the `TreasuryClient` the app uses |
| [frontend/](frontend/) | the app (Vite, React, Mesh) |
| [devnet/](devnet/) | the local devnet and its integration test |
| [spec/pq_treasury.md](spec/pq_treasury.md) | protocol, invariants, limits |

## Measured

On the devnet, with reference scripts, a one-signature payment is 3,652 bytes
and a two-signature one 6,248 bytes, against the ledger's 16,384. Inline, the
two scripts and one signature do not fit (17,112 bytes, measured before the
payout tag), which is why every
signed action spends against reference scripts published at creation.

## Limits

- Testnet software, not audited. The app refuses mainnet.
- The demo app keeps each signer's secret in the browser's storage, and its
  backup file is not encrypted. A real deployment keeps each signer's secret
  on that signer's own device.
- Signers cannot be rotated in place, and a raised emergency switch stays
  raised. A rewrite of the rules could never run under the wallet library
  (found in a second review on 12 December), so it is now refused. To rotate
  or change limits, close the treasury through the vault and create a new one.
- Anyone can build a fake wallet that names this script. It could once
  leave the script's credential unregistered, which made every spend fail,
  the signers' cancel included (found in a second review on 12 December).
  The script now insists that the credential is registered again in the same
  transaction. A close leaves that deposit, about 2 ADA, locked.
- Anyone can interrupt signing with a deposit while nothing is queued, since
  a deposit moves the wallet output every signature but a cancel's names.
  Each one costs them 10 ADA, which stays in the treasury.
- Every action but a queued close also needs the wallet's Ed25519 key. If
  that key is lost, nothing can be paid or queued. The settings that hold that
  key are sealed at creation with a key that is then thrown away, so nobody
  can change or close them (found in a second review, round four).
- A thief holding the secrets of `m_vault` signers and the Ed25519 key cannot
  take more than the payment limits allow, but can freeze the treasury, for
  example by using up a stolen signer's keys with one payment. The vault
  needs at least two signers.
- Two devices restored from the same backup can sign with the same key. Only
  one such transaction can land, but sign from one device at a time.
- Limits are per period, not a sliding window, so up to twice a period's
  limit can leave within minutes across the end of one period.
- Payouts and a close go to key addresses only (a script address could never
  spend the tagged output), and a treasury has at most five signers, so every
  action fits in a transaction (found in a second review, round three).
- Anyone can pay into the script's reward account, and the ledger then
  accepts only a withdrawal of the whole balance. The client reads the balance
  before every action and, if it moved, sends the same signatures again
  (found in a second review, rounds nine and ten). CIP-159, planned for the
  next ledger era, would let anyone move that balance in every block, so the
  approval must change before a network adopts it.
- More are listed in the [spec](spec/pq_treasury.md#limits-stated).

## Credits

Winternitz signatures are HarmonicLabs' implementation, vendored unchanged.
The smart wallet and Settings are IOG's contracts-library. The project was
generated with cardano-init. Details and licences are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
