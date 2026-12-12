# PQ Treasury

A Cardano treasury whose payouts need one-time hash-based signatures, so a
quantum computer that breaks Ed25519 cannot empty it. Small payments go
through fast, large ones wait in a vault where the signers can cancel them,
and an emergency switch stops direct payments.

Built for the Cardano DevX hackathon (10 to 13 December 2026) by
**Matrix CR Studio**.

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
and the wallet's admin, which must approve closing it or rewriting its datum.
The wallet keeps its own Ed25519 member floor on payouts, so a payout needs
both.

| Tier | Signatures | Limit | Path |
|---|---|---|---|
| Allowance | `t1` | `cap1` per period | `Pay` |
| Operational | `t2` | `cap2` per period | `Pay` |
| Vault | `m_vault` | none, after a delay | `Queue`, wait, `Execute` |
| Emergency | `m_vault` | turns `Pay` off | `RaiseEmergency` |
| Admin | `m_vault` | close or rewrite the wallet, after a delay | `Queue`, wait, `Execute` |

Anything queued can be cancelled by `n - m_vault + 1` signers before it is
ready. Each signer holds a Merkle tree of 1024 one-time keys. The chain keeps
the next usable index per signer and refuses any key below it, so no key
signs twice. The full protocol, its invariants and its stated limits are in
[spec/pq_treasury.md](spec/pq_treasury.md).

## The five criteria, and where to check each

| Criterion | What PQ Treasury does | Where to check |
|---|---|---|
| Technical execution | One validator that is both a spender the smart wallet must run on every payout and the wallet's admin. Merkle trees of one-time keys with an on-chain index per signer, so no key signs twice. Every signed action spends against reference scripts to stay under the 16,384 byte transaction limit | [on-chain/validators/pq_treasury.ak](on-chain/validators/pq_treasury.ak), [on-chain/lib/pq_treasury/](on-chain/lib/pq_treasury/), [Measured](#measured) |
| Innovation | Every approval is a hash-based one-time signature, so a quantum computer that breaks Ed25519 cannot approve a payout, a close or a rewrite. Limits per period, a cancellable wait for large payouts and an emergency switch sit in the same contract | [spec/pq_treasury.md](spec/pq_treasury.md), [pitch](pitch/PQ_Treasury_pitch.pdf) |
| Completion | A live app on preprod, a demo treasury with its addresses and policy ids below, and a browser test that drives the app on preprod. `just build` and `just test` run the contracts, the off-chain library and the devnet end to end | [Live on preprod](#live-on-preprod), [Run it](#run-it) |
| Security | 93 Aiken checks and 34 off-chain tests, five attacks the scripts refuse on a devnet and, sent straight to a preprod node, on preprod (listed below and in [SECURITY.md](SECURITY.md)), stated invariants and stated limits, and a double satisfaction flaw we found in our own review and closed with a test | [Attacks the contract refuses](#attacks-the-contract-refuses), [spec invariants](spec/pq_treasury.md#invariants) |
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

Each runs against the deployed scripts on a local devnet in
[off-chain/src/pq/treasury.integration.test.ts](off-chain/src/pq/treasury.integration.test.ts),
and the test fails unless the ledger refuses it. The same five were sent to a preprod node on
12 December by [off-chain/scripts/attacks-preprod.ts](off-chain/scripts/attacks-preprod.ts), and the node refused all five.
Every transaction, the node's replies and the contract line behind each refusal are in [SECURITY.md](SECURITY.md).

| Attack | Why it fails |
|---|---|
| Drain the wallet through Close with a one-signature payment approval | Close needs the vault quorum and the delay, and an approval binds to exactly one action |
| Pay 40 ADA to an output that is not tagged, so two payouts could share it | Every payout output must carry its wallet input's reference as an inline datum (also `on-chain/lib/pq_treasury/double_satisfaction.test.ak`) |
| Pay 150 ADA with one signature | Over the allowance tier for one signature |
| Execute a queued payout before its delay | The queue holds it until the delay has passed |
| Pay 10 ADA while the emergency switch is raised | `Pay` is off during an emergency |

## Notes on cardano-init and the contracts-library

What we met while building, for the teams that maintain them.

- cardano-init 0.6.0 pinned contracts-library-aiken v0.1.0 on chain and
  `@contracts-library/meshjs` 0.2.0 off chain, while `aiken.toml` asks for the
  two to be bumped together. Our first work commit bumps the Aiken side to
  v0.2.0.
- A one-time signature with its Merkle proof is about 2.5 KB. Inline, the
  wallet script, our script and one signature measured 17,112 bytes, over the
  ledger's 16,384. Publishing both as reference scripts at creation brought a
  one-signature payment to 3,619 bytes. A note on this in the library's docs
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

A demo treasury, created 2026-12-11 with 300 tADA and three signers (Treasurer, Controller, Board member). Its policy is 1 signature up to 100 ADA a day, 2 signatures up to 500 ADA a day, and 2 signatures with a 10 minute delay for anything larger. Everything below is also in [deployments/preprod.json](deployments/preprod.json).

| | |
|---|---|
| Treasury (smart wallet) address | [`addr_test1wzj36w2tysgnvpa8dtjnstwszkkkzs9jesfmy93myh77hgge99zzp`](https://preprod.cardanoscan.io/address/addr_test1wzj36w2tysgnvpa8dtjnstwszkkkzs9jesfmy93myh77hgge99zzp) |
| Smart wallet script hash, also the wallet NFT policy id | `a51d394b24113607a76ae5382dd015ad6140b2cc13b2163b25fdeba1` |
| Wallet NFT | `a51d394b24113607a76ae5382dd015ad6140b2cc13b2163b25fdeba150512054726561737572792064656d6f` ("PQ Treasury demo") |
| `pq_treasury` script hash (spender and admin) | `acf510edc92a9576296c50c83e7229967ee4b7eeb93198e214395eb3` |
| `pq_treasury` script address (holds the reference scripts) | `addr_test1wzk02y8dey4f2a3fd3gvs0nj9xt8ae9ha6unrx8zzsu4avcesg8d8` |
| Settings policy id | `2cb741b985d2000c2891dcdfe142d66e8eb556b9cdb43b16b269a09d` |
| Reference scripts | `69e9fcc19f1e1169ab8bea6b659d426e85fc46cd0b454f73ca3b218cb8b9cf63#0` (`pq_treasury`, 7,870 bytes) and `#1` (wallet, 5,936 bytes) |
| Creation transaction | [`c924166f83804bc4da5b134e9f78ef5056a702b382f0cd4d14c300eb0d144022`](https://preprod.cardanoscan.io/transaction/c924166f83804bc4da5b134e9f78ef5056a702b382f0cd4d14c300eb0d144022) |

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
there, including five attacks the scripts refuse (draining through a close
plus a one-signature approval, a payout whose output is not tagged and so
could be shared with another payout, paying over the allowance, executing
before the delay, paying during an emergency).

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

On the devnet, with reference scripts, a one-signature payment is 3,619 bytes
and a two-signature one 6,215 bytes, against the ledger's 16,384. Inline, the
two scripts and one signature do not fit (17,112 bytes, measured before the
payout tag), which is why every
signed action spends against reference scripts published at creation.

## Limits

- Testnet software, not audited. The app refuses mainnet.
- The demo app keeps each signer's secret in the browser's storage, and its
  backup file is not encrypted. A real deployment keeps each signer's secret
  on that signer's own device.
- Key rotation (`AdminUpdate`) is in the contract and the off-chain library,
  not yet in the app.
- More are listed in the [spec](spec/pq_treasury.md#limits-stated).

## Credits

Winternitz signatures are HarmonicLabs' implementation, vendored unchanged.
The smart wallet and Settings are IOG's contracts-library. The project was
generated with cardano-init. Details and licences are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
