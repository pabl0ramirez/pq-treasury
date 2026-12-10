/** A signer's root and key hashes, derived in a worker (seconds of work). */
export function deriveKeys(master: Uint8Array): Promise<{ root: string; keyHashes: string[] }> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./keygen.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (e) => {
      w.terminate();
      if (e.data.ok) resolve({ root: e.data.root, keyHashes: e.data.keyHashes });
      else reject(new Error(e.data.error));
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || "key generation failed"));
    };
    w.postMessage({ master: Array.from(master) });
  });
}
