import { defineConfig } from "vitest/config";

// With a devnet set (INDEXER_URL), test files run one at a time: the devnet
// integration tests fund fresh wallets from the same Yaci faucet, and
// concurrent top-ups fail ("Topup failed"). Without a devnet they skip, and
// the unit tests keep running in parallel.
export default defineConfig({
  test: {
    fileParallelism: !(process.env.INDEXER_URL ?? "").trim(),
  },
});
