# Sources for the pitch

Every figure in `PQ_Treasury_pitch.pdf`, where it comes from, and when we read it.

| Slide | Figure | Source | Read |
|---|---|---|---|
| 2 | Empowa, 143,710 ADA moved from its treasury wallet between 26 Nov 2025 and 10 Jun 2026, "carried out by someone holding keys created at the project's founding in 2022" | Empowa, [Community update, unauthorised transfers](https://www.empowa.io/news/community-update-unauthorised-transfers/), 7 Sep 2026; reported by [The Crypto Basic](https://thecryptobasic.com/2026/09/10/cardano-defi-platform-empowa-reports-unauthorized-ada-and-night-transfers-from-its-treasury-wallets/), 10 Sep 2026 | 11 Dec 2026 |
| 3 | 1.44 billion ADA in the Cardano treasury (1,444,573,004 ADA at epoch 673) | Koios mainnet API, `/api/v1/totals`, `treasury` field | 11 Dec 2026 |
| 3 | 201.67M ADA, 26.1M USDCx and 4.8M USDM administered by the 2026 Treasury Reserve Smart Contract | [Intersect weekly update #132](https://www.intersectmbo.org/news/intersect-weekly-update-132-oct-9-2026), 9 Oct 2026 | 11 Dec 2026 |
| 3 | "Multisig & treasury" 43.8 out of 100 | alwaystrue hackathon kickoff deck, slide 5, 10 Dec 2026, citing AlphaGrowth's DeFi audit | 10 Dec 2026 |
| 5 | Seven preprod transactions | Sent by `frontend/scripts/browser-e2e.mjs` against pq-treasury.vercel.app; each is linked on the site and checked on preprod through Koios `tx_info` | 11 Dec 2026 |
| 5 | 138 Aiken checks (131 for the treasury, 7 for the generated gift card), 65 off-chain tests (55 for the treasury, 10 generated; 3 of them need a devnet), 3,652 bytes | `aiken check` in `on-chain/`, `just test-off-chain`, and the devnet measurement in the README | 12 Dec 2026 |
| 7 | Fourteen attack transactions refused by a preprod node with `PlutusFailure`, each reply naming our script (hash `91f3fc83fcad3d3e74a021306de1a600bad212306ccd7540c5110983`), 15 honest transactions landed, a cancel among them | Sent by `off-chain/scripts/attacks-preprod.ts`; each row, tx hash and the node's reply in `deployments/preprod-attacks.json` and SECURITY.md; landed ones checked and refused ones found absent through Koios `tx_status` | 12 Dec 2026 |
| 8 | Sundae treasury contracts have multisig permissions, pause and resume per milestone, milestone vesting; we found no per-period limit or payout delay; permissions check signatures as native scripts do (Ed25519 key hashes) and can add custom script conditions | [SundaeSwap-finance/treasury-contracts](https://github.com/SundaeSwap-finance/treasury-contracts), README and `offchain/src/metadata/spec.md` | 11 Dec 2026 |
| 10, 11 | Prices, running costs and break-even | Our proposal and our assumptions, not quotes | 11 Dec 2026 |

On 12 Dec 2026 we removed a count of 39 treasury withdrawals submitted by Intersect in 2025. The page we cited gives no count, and we did not find one elsewhere.

Not used, because sources disagree, is the size of the 2026 treasury Net Change Limit (350M ADA in one source, 500M ADA in another).
