# Third-party code

Code in this repository that was not written for the hackathon. It is identified here as the rules require,
and it is not part of what we ask to be judged.

| Path | Origin | Licence | Changes |
|---|---|---|---|
| `on-chain/lib/vendor/winternitz/wots.ak` | [HarmonicLabs/winternitz-vault](https://github.com/HarmonicLabs/winternitz-vault) `onchain/aiken/lib/winternitz/wots.ak`, commit `dd4d03d` | Apache-2.0 (copy beside the file) | none, byte-identical |
| `off-chain/src/vendor/winternitz/wots.ts` | the same repository, `offchain/src/wots.ts`, commit `dd4d03d` | Apache-2.0 (copy beside the file) | none, byte-identical |
| Everything generated in the first commit (`faa5c93`) | [cardano-init](https://github.com/input-output-hk/cardano-init) 0.6.0 | Apache-2.0 | see later commits |
| `input-output-hk/contracts-library-aiken`, `@contracts-library/meshjs` | [ContractsLibrary](https://github.com/input-output-hk/contracts-library) | Apache-2.0 | used as dependencies, unmodified |

Winternitz one-time signatures (WOTS), w = 16, over blake2b-256, are HarmonicLabs' implementation. Our work
builds on it. It is not ours.
