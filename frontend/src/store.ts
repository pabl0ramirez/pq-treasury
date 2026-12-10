import { Keychain, type TreasuryRecord, type UsedKeys } from "pq-treasury-off-chain/pq";

import { NETWORK } from "./chain";

// Everything this browser keeps, in localStorage, per network:
//   - treasury records (public: where to find each treasury);
//   - signer secrets for the signers who sign on this device (SECRET: a
//     32-byte master per signer, its cached public key hashes, and the
//     highest key it has used);
//   - an activity log per treasury.
// A backup file holds a record and its signers' secrets, to move them to
// another browser, and is not encrypted. This is a testnet demo. A real
// deployment keeps each master in signer software or a hardware device on
// the signer's own machine; this app does not offer that yet.

const P = `pqt:${NETWORK}:`;

export interface SignerSecret {
  name: string;
  root: string;
  master: string;
  keyHashes: string[];
  /** Highest key index used; -1 before the first signature. */
  highest: number;
}

export interface Activity {
  at: number;
  what: string;
  txHash: string;
}

const read = <T>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(P + key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const write = (key: string, value: unknown) => localStorage.setItem(P + key, JSON.stringify(value));

// ------------------------------------------------------------------ records

export const recordId = (r: TreasuryRecord) => r.createdTx;

export function listRecords(): TreasuryRecord[] {
  return read<TreasuryRecord[]>("records", []);
}

export function saveRecord(r: TreasuryRecord): void {
  const all = listRecords().filter((x) => recordId(x) !== recordId(r));
  write("records", [r, ...all]);
}

/** The treasury's name, from its wallet token name; the hex itself if that is not text. */
export function treasuryTitle(r: TreasuryRecord): string {
  const hex = r.treasury.walletTokenName;
  if (typeof hex !== "string" || !/^([0-9a-f]{2}){1,32}$/.test(hex)) return "an unnamed treasury";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))));
    return /^[^\u0000-\u001f\u007f]+$/.test(text) ? text : hex;
  } catch {
    return hex;
  }
}

export function forgetRecord(id: string): void {
  write("records", listRecords().filter((x) => recordId(x) !== id));
}

// ------------------------------------------------------------------ signers

export function loadSigner(root: string): SignerSecret | undefined {
  return read<SignerSecret | undefined>(`signer:${root}`, undefined);
}

export function saveSigner(s: SignerSecret): void {
  const prev = loadSigner(s.root);
  // Never move the used-key mark backwards, whatever the caller holds.
  write(`signer:${s.root}`, { ...s, highest: Math.max(s.highest, prev?.highest ?? -1) });
}

/** The used-key mark, read and written through localStorage on every call. */
class StoredUsedKeys implements UsedKeys {
  constructor(private readonly root: string) {}
  highest(): number {
    return loadSigner(this.root)?.highest ?? -1;
  }
  record(index: number): void {
    const s = loadSigner(this.root);
    if (!s) throw new Error("this signer's secret is no longer stored here");
    if (index <= s.highest) throw new Error(`key ${index} is not above the highest used key ${s.highest}`);
    write(`signer:${this.root}`, { ...s, highest: index });
    if (loadSigner(this.root)?.highest !== index) throw new Error("could not record the key as used");
  }
}

const chains = new Map<string, Keychain>();

/** The keychain of a signer stored on this device, or undefined. */
export function keychainFor(root: string): Keychain | undefined {
  const cached = chains.get(root);
  if (cached) return cached;
  const s = loadSigner(root);
  if (!s) return undefined;
  if (!/^[0-9a-f]{64}$/.test(s.master)) throw new Error(`the stored secret of ${s.name} is damaged`);
  const master = Uint8Array.from(s.master.match(/../g)!.map((h) => parseInt(h, 16)));
  const chain = new Keychain(master, new StoredUsedKeys(root), 1024, s.keyHashes);
  if (chain.root !== root) throw new Error("a stored signer does not match its root");
  chains.set(root, chain);
  return chain;
}

// ------------------------------------------------------------------ activity

export function activity(id: string): Activity[] {
  return read<Activity[]>(`activity:${id}`, []);
}

export function logActivity(id: string, a: Activity): void {
  write(`activity:${id}`, [a, ...activity(id)].slice(0, 100));
}

// ------------------------------------------------------------------ backup

interface Backup {
  kind: "pq-treasury-backup";
  version: 1;
  network: string;
  record: TreasuryRecord;
  signers: SignerSecret[];
}

/**
 * A backup of a treasury and the secrets of those of its signers that are on
 * this device (`signers` names them). Restore only the latest backup: a
 * signer restored from an older one, into a browser that lost its storage,
 * could sign again with a key it used after that backup was made.
 */
export function backupOf(r: TreasuryRecord, roots: string[]): { json: string; signers: string[] } {
  const secrets = roots.map(loadSigner).filter((s): s is SignerSecret => !!s);
  const b: Backup = { kind: "pq-treasury-backup", version: 1, network: NETWORK, record: r, signers: secrets };
  return { json: JSON.stringify(b, null, 2), signers: secrets.map((s) => s.name) };
}

const hex64 = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** Restore a backup; returns the record. Used-key marks only ever move up. */
export function restoreBackup(text: string): TreasuryRecord {
  let b: Backup;
  try {
    b = JSON.parse(text) as Backup;
  } catch {
    throw new Error("this is not a pq-treasury backup");
  }
  if (b?.kind !== "pq-treasury-backup" || b.version !== 1) throw new Error("this is not a pq-treasury backup");
  if (b.network !== NETWORK) throw new Error(`this backup is for ${b.network}, and this app is on ${NETWORK}`);
  const r = b.record;
  if (
    !r ||
    r.network !== NETWORK ||
    !hex64(r.createdTx) ||
    !Array.isArray(r.signerNames) ||
    !r.signerNames.every((n) => typeof n === "string") ||
    typeof r.treasury?.walletTokenName !== "string" ||
    !Array.isArray(b.signers)
  ) {
    throw new Error("the backup's treasury record is damaged");
  }
  // Check every signer, down to rebuilding its keychain, before storing any.
  for (const s of b.signers) {
    if (
      typeof s?.name !== "string" ||
      !hex64(s.root) ||
      !hex64(s.master) ||
      !Array.isArray(s.keyHashes) ||
      s.keyHashes.length !== 1024 ||
      !s.keyHashes.every((h) => /^[0-9a-f]{64}$/.test(h)) ||
      !Number.isInteger(s.highest)
    ) {
      throw new Error(`the backup's signer ${s?.name} is damaged`);
    }
    const master = Uint8Array.from(s.master.match(/../g)!.map((h) => parseInt(h, 16)));
    let root: string;
    try {
      root = new Keychain(master, { highest: () => s.highest, record: () => {} }, 1024, s.keyHashes).root;
    } catch {
      throw new Error(`the backup's signer ${s.name} is damaged`);
    }
    if (root !== s.root) throw new Error(`the backup's signer ${s.name} does not match its root`);
  }
  for (const s of b.signers) {
    saveSigner({ name: s.name, root: s.root, master: s.master, keyHashes: s.keyHashes, highest: s.highest });
    chains.delete(s.root);
  }
  saveRecord(b.record);
  return b.record;
}
