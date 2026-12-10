import "./polyfills";

import { Keychain, MemoryUsedKeys } from "pq-treasury-off-chain/pq";

// Derives a signer's 1024 one-time keys off the page's thread.
self.onmessage = (e: MessageEvent<{ master: number[] }>) => {
  try {
    const chain = new Keychain(new Uint8Array(e.data.master), new MemoryUsedKeys());
    self.postMessage({ ok: true, root: chain.root, keyHashes: chain.keyHashesHex() });
  } catch (err) {
    self.postMessage({ ok: false, error: String((err as Error)?.message ?? err) });
  }
};
