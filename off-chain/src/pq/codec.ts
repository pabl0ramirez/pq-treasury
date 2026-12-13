// The on-chain types of the pq_treasury script (on-chain/lib/pq_treasury/
// types.ak) as Mesh Data, and back. The field order and constructor indexes
// here ARE the encoding: they must match types.ak exactly. The parity vectors
// (scripts/pq-vectors.ts) prove they do.
import { blake2b_256 } from "@harmoniclabs/crypto";
import { type Data, deserializeDatum, mConStr0, mConStr1, mConStr2, mConStr3, serializeData } from "@meshsdk/core";
import { addressToData } from "@contracts-library/meshjs";

export type Hex = string;

export interface Policy {
  t1: number;
  cap1: bigint;
  t2: number;
  cap2: bigint;
  periodMs: bigint;
  mVault: number;
  delayMs: bigint;
}

/** A recipient is kept as its Plutus Data form; `address` is for display. */
export interface Recipient {
  address: string;
  data: Data;
}

export type PendingKind =
  | { kind: "payout"; recipient: Recipient; amount: bigint }
  | { kind: "adminClose"; recipient: Recipient }
  | { kind: "adminUpdate"; newDatumHash: Hex };

export interface Pending {
  kind: PendingKind;
  readyAt: bigint;
}

export interface PqState {
  signers: Hex[];
  nextIndex: number[];
  policy: Policy;
  periodStart: bigint;
  periodSpent: bigint;
  pending: Pending | null;
  emergency: boolean;
}

export type Action =
  | { action: "pay"; recipient: Recipient; amount: bigint }
  | { action: "queue"; kind: PendingKind }
  | { action: "execute" }
  | { action: "cancel" }
  | { action: "raiseEmergency" }
  | { action: "create" }
  | { action: "deposit" };

export interface PqSignature {
  signer: number;
  /** The key's position in the signer's tree, at or above its next_index. */
  leaf: number;
  keyHash: Hex;
  proof: Hex[];
  signature: Hex;
}

export const PAYLOAD_TAG_HEX = Buffer.from("PQ-TREASURY-v1", "utf8").toString("hex");
export const TREE_HEIGHT = 10;
export const TREE_SIZE = 1 << TREE_HEIGHT;

export function recipient(address: string): Recipient {
  return { address, data: addressToData(address) };
}

const bool = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));

export function policyToData(p: Policy): Data {
  return mConStr0([BigInt(p.t1), p.cap1, BigInt(p.t2), p.cap2, p.periodMs, BigInt(p.mVault), p.delayMs]);
}

export function pendingKindToData(k: PendingKind): Data {
  switch (k.kind) {
    case "payout":
      return mConStr0([k.recipient.data, k.amount]);
    case "adminClose":
      return mConStr1([k.recipient.data]);
    case "adminUpdate":
      return mConStr2([k.newDatumHash]);
  }
}

export function stateToData(s: PqState): Data {
  const pending = s.pending === null
    ? mConStr1([])
    : mConStr0([mConStr0([pendingKindToData(s.pending.kind), s.pending.readyAt])]);
  return mConStr0([
    s.signers,
    s.nextIndex.map(BigInt),
    policyToData(s.policy),
    s.periodStart,
    s.periodSpent,
    pending,
    bool(s.emergency),
  ]);
}

export function actionToData(a: Action): Data {
  switch (a.action) {
    case "pay":
      return mConStr0([a.recipient.data, a.amount]);
    case "queue":
      return mConStr1([pendingKindToData(a.kind)]);
    case "execute":
      return mConStr2([]);
    case "cancel":
      return mConStr3([]);
    case "raiseEmergency":
      return { alternative: 4, fields: [] };
    case "create":
      return { alternative: 5, fields: [] };
    case "deposit":
      return { alternative: 6, fields: [] };
  }
}

export function signatureToData(s: PqSignature): Data {
  return mConStr0([BigInt(s.signer), BigInt(s.leaf), s.keyHash, s.proof, s.signature]);
}

export function redeemerToData(action: Action, signatures: PqSignature[]): Data {
  return mConStr0([actionToData(action), signatures.map(signatureToData)]);
}

export interface WalletRef {
  txHash: Hex;
  outputIndex: number;
}

/** The 32 bytes a one-time key signs: blake2b-256 of the payload's CBOR. */
export function message(instance: Hex, walletRef: WalletRef, action: Action, signer: number, leafIndex: number): Uint8Array {
  const payload = mConStr0([
    PAYLOAD_TAG_HEX,
    instance,
    walletRef.txHash,
    BigInt(walletRef.outputIndex),
    actionToData(action),
    BigInt(signer),
    BigInt(leafIndex),
  ]);
  return blake2b_256(Buffer.from(serializeData(payload, "Mesh"), "hex"));
}

export function dataHash(data: Data): Hex {
  return Buffer.from(blake2b_256(Buffer.from(serializeData(data, "Mesh"), "hex"))).toString("hex");
}

// ---------------------------------------------------------------- decoding

type Json = { constructor?: number | bigint | string; fields?: Json[]; bytes?: string; int?: number | bigint | string; list?: Json[]; map?: { k: Json; v: Json }[] };

const int = (j: Json): bigint => {
  if (j.int === undefined) throw new Error("expected an integer");
  return BigInt(j.int);
};
const bytes = (j: Json): Hex => {
  if (j.bytes === undefined) throw new Error("expected bytes");
  return j.bytes;
};
/** The constructor index, read as an own property: every object inherits a
 * `constructor` (Object), so a plain `j.constructor` is never undefined. */
const tag = (j: Json): number | undefined =>
  Object.hasOwn(j, "constructor") ? Number(j.constructor) : undefined;
const constr = (j: Json, n?: number): Json[] => {
  const c = tag(j);
  if (c === undefined || !Array.isArray(j.fields)) throw new Error("expected a constructor");
  if (n !== undefined && c !== n) throw new Error(`expected constructor ${n}, got ${c}`);
  return j.fields;
};
const list = (j: Json): Json[] => {
  if (!Array.isArray(j.list)) throw new Error("expected a list");
  return j.list;
};

/** Plutus JSON to Mesh Data, so a decoded recipient can be re-encoded exactly. */
function jsonToData(j: Json): Data {
  if (j.bytes !== undefined) return j.bytes;
  if (j.int !== undefined) return BigInt(j.int);
  if (j.list !== undefined) return j.list.map(jsonToData);
  if (j.map !== undefined) return new Map(j.map.map(({ k, v }) => [jsonToData(k), jsonToData(v)]));
  return { alternative: tag(j)!, fields: j.fields!.map(jsonToData) };
}

function kindFromJson(j: Json): PendingKind {
  const f = j.fields ?? [];
  switch (tag(j)) {
    case 0:
      return { kind: "payout", recipient: { address: "", data: jsonToData(f[0]) }, amount: int(f[1]) };
    case 1:
      return { kind: "adminClose", recipient: { address: "", data: jsonToData(f[0]) } };
    case 2:
      return { kind: "adminUpdate", newDatumHash: bytes(f[0]) };
    default:
      throw new Error("unknown pending kind");
  }
}

export function stateFromJson(j: Json): PqState {
  const [signers, nextIndex, policy, periodStart, periodSpent, pending, emergency] = constr(j, 0);
  const p = constr(policy, 0).map(int);
  let pend: Pending | null = null;
  if (tag(pending) === 0) {
    const [inner] = constr(pending, 0);
    const [kind, readyAt] = constr(inner, 0);
    pend = { kind: kindFromJson(kind), readyAt: int(readyAt) };
  }
  return {
    signers: list(signers).map(bytes),
    nextIndex: list(nextIndex).map((x) => Number(int(x))),
    policy: {
      t1: Number(p[0]), cap1: p[1], t2: Number(p[2]), cap2: p[3], periodMs: p[4], mVault: Number(p[5]), delayMs: p[6],
    },
    periodStart: int(periodStart),
    periodSpent: int(periodSpent),
    pending: pend,
    emergency: tag(emergency) === 1,
  };
}

/** This script's state, read from a wallet UTxO's inline datum (CBOR hex). */
export function stateFromWalletDatum(datumCbor: Hex, scriptHash: Hex): PqState {
  const j = deserializeDatum<Json>(datumCbor);
  const [spenders] = constr(j, 0);
  const entry = (spenders.map ?? []).find(({ k }) => k.bytes === scriptHash);
  if (!entry) throw new Error(`wallet datum does not list ${scriptHash}`);
  return stateFromJson(entry.v);
}
