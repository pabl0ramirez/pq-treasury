# Sources for the pitch

Every figure in `PQ_Treasury_pitch.pdf`, where it comes from, and when we read it.

| Slide | Figure | Source | Read |
|---|---|---|---|
| 2 | Empowa, 143,710 ADA moved from its treasury wallet between 26 Nov 2025 and 10 Jun 2026, "carried out by someone holding keys created at the project's founding in 2022" | Empowa, [Community update, unauthorised transfers](https://www.empowa.io/news/community-update-unauthorised-transfers/), 7 Sep 2026; reported by [The Crypto Basic](https://thecryptobasic.com/2026/09/10/cardano-defi-platform-empowa-reports-unauthorized-ada-and-night-transfers-from-its-treasury-wallets/), 10 Sep 2026 | 11 Dec 2026 |
| 3 | 1.44 billion ADA in the Cardano treasury (1,444,573,004 ADA at epoch 673) | Koios mainnet API, `/api/v1/totals`, `treasury` field | 11 Dec 2026 |
| 3 | 201.67M ADA, 26.1M USDCx and 4.8M USDM administered by the 2026 Treasury Reserve Smart Contract | [Intersect weekly update #132](https://www.intersectmbo.org/news/intersect-weekly-update-132-oct-9-2026), 9 Oct 2026 | 11 Dec 2026 |
| 3 | 39 treasury withdrawal actions submitted by Intersect in 2025 | [Intersect knowledge base, 2025 treasury withdrawal smart contracts](https://docs.intersectmbo.org/intersect-knowledge-base/archive/funding-administration-archive/intersect-administration-services/2025-treasury-withdrawal-smart-contracts) | 11 Dec 2026 |
| 3 | "Multisig & treasury" 43.8 out of 100 | alwaystrue hackathon kickoff deck, slide 5, 10 Dec 2026, citing AlphaGrowth's DeFi audit | 10 Dec 2026 |
| 5 | Seven preprod transactions | Sent by `frontend/scripts/browser-e2e.mjs` against pq-treasury.vercel.app; each is linked on the site and checked on preprod through Koios `tx_info` | 11 Dec 2026 |
| 5 | 93 Aiken checks, 34 off-chain tests, five refused attacks, 3,619 bytes | `just test` (devnet results in `devnet/results/pq-treasury-e2e.json` when run) and the measurement in the README | 11 Dec 2026 |
| 7 | Five attack transactions refused by a preprod node with `PlutusFailure` from our script (hash 6f356972…), 13 honest transactions landed | Sent by `off-chain/scripts/attacks-preprod.ts`; each row, tx hash and the node's reply in `deployments/preprod-attacks.json` and SECURITY.md; landed ones checked and refused ones found absent through Koios `tx_status` | 12 Dec 2026 |
| 8 | Sundae treasury contracts have multisig permissions, pause and resume, milestone vesting; we found no per-period limit or payout delay; signature scheme not stated | [SundaeSwap-finance/treasury-contracts](https://github.com/SundaeSwap-finance/treasury-contracts), README and `offchain/src/metadata/spec.md` | 11 Dec 2026 |
| 10, 11 | Prices, running costs and break-even | Our proposal and our assumptions, not quotes | 11 Dec 2026 |

Not used, because sources disagree, is the size of the 2026 treasury Net Change Limit (350M ADA in one source, 500M ADA in another).
