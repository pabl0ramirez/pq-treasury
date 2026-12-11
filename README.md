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
