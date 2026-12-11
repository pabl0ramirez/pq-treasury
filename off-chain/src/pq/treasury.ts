// Transactions of the quantum-safe treasury, as Mesh TxBuilder parts.
//
// The treasury is a contracts-library smart wallet whose only spender and
// whose admin is the `pq_treasury` script. This module derives both scripts
// from a deployment record, mirrors the on-chain state rules (so a builder
// writes exactly the state the script will compute), gathers one-time
// signatures from signers' keychains, and returns the parts of each
// transaction. It has no Node-only dependencies.
import {
  applyParamsToScript,
  type Asset,
  certificate,
  type Data,
  guard,
  mConStr0,
  mint,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveScriptHash,
  spend,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";
import {
  deregisterWithdrawalScript,
  registerWithdrawalScript,
  smartWalletScript,
  smartWalletScriptAddress,
  walletBurnRedeemer,
  walletCloseRedeemer,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "../blueprint.generated.js";
import {
  type Action,
  dataHash,
  type PendingKind,
  type PqSignature,
  type PqState,
  recipient as recipientData,
  redeemerToData,
  stateFromWalletDatum,
  stateToData,
  TREE_SIZE,
  type WalletRef,
} from "./codec.js";
import type { Keychain } from "./keychain.js";

export const PQ_TREASURY_TITLE = "pq_treasury.pq_treasury.withdraw";

/** Everything needed to re-derive a treasury's two scripts. Safe to publish. */
export interface TreasuryDeployment {
  /** The output the wallet's creation spends; also the pq_treasury parameter. */
  seed: WalletRef;
  /** Settings instance holding the wallet's Ed25519 member floor. */
  settingsPolicy: string;
  settingsTokenName: string;
  /** Hex asset name of the wallet's token. */
  walletTokenName: string;
  networkId: 0 | 1;
}

export interface TreasuryScripts {
  pq: PlutusScript;
  pqHash: string;
  wallet: PlutusScript;
  walletHash: string;
  walletAddress: string;
  walletUnit: string;
}

export function pqTreasuryCode(): string {
  const v = bundledBlueprint?.validators.find((x) => x.title === PQ_TREASURY_TITLE);
  if (!v) throw new Error(`the bundled blueprint has no ${PQ_TREASURY_TITLE}; run the on-chain build`);
  return v.compiledCode;
}

export function treasuryScripts(d: TreasuryDeployment): TreasuryScripts {
  const pq: PlutusScript = {
    code: applyParamsToScript(pqTreasuryCode(), [mConStr0([d.seed.txHash, BigInt(d.seed.outputIndex)])], "Mesh"),
    version: "V3",
  };
  const pqHash = resolveScriptHash(pq.code, pq.version);
  const wallet = smartWalletScript({
    seedUtxo: d.seed,
    settingsPolicy: d.settingsPolicy,
    settingsTokenName: d.settingsTokenName,
    walletTokenName: d.walletTokenName,
    admin: { kind: "script", hash: pqHash },
  });
  const walletHash = resolveScriptHash(wallet.code, wallet.version);
  return {
    pq,
    pqHash,
    wallet,
    walletHash,
    walletAddress: smartWalletScriptAddress(wallet, d.networkId),
    walletUnit: walletHash + d.walletTokenName,
  };
}

// ---------------------------------------------------------------- state rules
// These mirror on-chain/lib/pq_treasury/rules.ak. The script recomputes every
// one of them; a mismatch here makes the transaction fail, never pass.

export interface Bounds {
  /** POSIX ms of the lower validity bound, at a slot start. */
  lower: number;
  /** POSIX ms of the upper validity bound, at a slot start. */
  upper: number;
}

function bumped(state: PqState, signatures: PqSignature[]): number[] {
  return state.nextIndex.map((n, i) => {
    const s = signatures.find((g) => g.signer === i);
    return s ? s.leaf + 1 : n;
  });
}

export function cancelThreshold(state: PqState): number {
  return state.signers.length - state.policy.mVault + 1;
}

/** The state after `action` with these signatures; throws why the script would refuse. */
export function nextState(state: PqState, action: Action, signers: PqSignature[], bounds: Bounds): PqState {
  const p = state.policy;
  const k = signers.length;
  switch (action.action) {
    case "pay": {
      if (state.emergency) throw new Error("an emergency is raised: payouts are off");
      if (k < p.t1) throw new Error(`a payout needs ${p.t1} signature(s), got ${k}`);
      if (action.amount <= 0n) throw new Error("the amount must be positive");
      const roll = BigInt(bounds.lower) >= state.periodStart + p.periodMs;
      const start = roll ? BigInt(bounds.lower) : state.periodStart;
      const spent = roll ? action.amount : state.periodSpent + action.amount;
      const cap = k >= p.t2 ? p.cap2 : p.cap1;
      if (spent > cap) throw new Error(`this period would reach ${spent} lovelace, over the ${k}-signature limit of ${cap}`);
      return { ...state, nextIndex: bumped(state, signers), periodStart: start, periodSpent: spent };
    }
    case "queue": {
      if (k < p.mVault) throw new Error(`queueing needs ${p.mVault} signatures, got ${k}`);
      if (state.pending) throw new Error("another item is already queued");
      return {
        ...state,
        nextIndex: bumped(state, signers),
        pending: { kind: action.kind, readyAt: BigInt(bounds.upper) + p.delayMs },
      };
    }
    case "execute": {
      if (k !== 0) throw new Error("execute carries no signature");
      if (!state.pending) throw new Error("nothing is queued");
      if (BigInt(bounds.lower) < state.pending.readyAt) throw new Error("the queued item is not ready yet");
      return { ...state, pending: null };
    }
    case "cancel": {
      if (!state.pending) throw new Error("nothing is queued");
      if (k < cancelThreshold(state)) throw new Error(`cancelling needs ${cancelThreshold(state)} signatures, got ${k}`);
      return { ...state, nextIndex: bumped(state, signers), pending: null };
    }
    case "raiseEmergency": {
      if (state.emergency) throw new Error("the emergency is already raised");
      if (k < p.mVault) throw new Error(`raising an emergency needs ${p.mVault} signatures, got ${k}`);
      return { ...state, nextIndex: bumped(state, signers), emergency: true };
    }
    case "create":
      throw new Error("create has no next state");
  }
}

// ---------------------------------------------------------------- signatures

/**
 * One signature from each listed signer, in the order the script requires
 * (strictly increasing ids), each with that signer's next usable key: the
 * chain's next index, or past any key the signer's own record shows it used
 * in a transaction that never landed.
 */
export function collectSignatures(
  keychains: Map<number, Keychain>,
  signers: number[],
  instance: string,
  walletRef: WalletRef,
  action: Action,
  state: PqState,
): PqSignature[] {
  const ids = [...signers].sort((a, b) => a - b);
  for (let i = 1; i < ids.length; i++) if (ids[i] === ids[i - 1]) throw new Error(`signer ${ids[i]} is listed twice`);
  return ids.map((id) => {
    const chain = keychains.get(id);
    if (!chain) throw new Error(`no keychain for signer ${id}`);
    if (!Number.isInteger(id) || id < 0 || id >= state.signers.length) throw new Error(`no signer ${id} in this treasury`);
    if (chain.root !== state.signers[id]) throw new Error(`signer ${id}'s keychain does not match the treasury's root`);
    const from = state.nextIndex[id];
    if (!Number.isInteger(from) || from < 0) throw new Error(`the treasury state has no valid next key for signer ${id}`);
    const leaf = chain.nextKey(from);
    if (leaf >= TREE_SIZE) throw new Error(`signer ${id} has used all ${TREE_SIZE} keys; rotate it`);
    return chain.sign(instance, walletRef, action, id, leaf);
  });
}

// ---------------------------------------------------------------- reading

export function walletRefOf(utxo: UTxO): WalletRef {
  return { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex };
}

export function stateOf(utxo: UTxO, pqHash: string): PqState {
  const datum = utxo.output.plutusData;
  if (!datum) throw new Error("the wallet output has no inline datum");
  return stateFromWalletDatum(datum, pqHash);
}

function lovelaceOf(amount: Asset[]): bigint {
  return amount.filter((a) => a.unit === "lovelace").reduce((s, a) => s + BigInt(a.quantity), 0n);
}

function withLovelace(amount: Asset[], lovelace: bigint): Asset[] {
  const rest = amount.filter((a) => a.unit !== "lovelace");
  return [{ unit: "lovelace", quantity: lovelace.toString() }, ...rest];
}

function datumWith(pqHash: string, state: PqState): Data {
  return walletDatumToData({ spenders: [{ scriptHash: pqHash, data: stateToData(state) }], depositors: [] });
}

/** Where a script runs from: inline, or a reference UTxO that holds it. */
export type ScriptSource = PlutusScript | { reference: UTxO; scriptHash: string; version: "V3" };

// ---------------------------------------------------------------- parts

/**
 * Step 1: register pq_treasury's credential while nothing names it yet. The
 * certificate carries the script witness; the publish handler ignores its
 * redeemer.
 */
export function prepareParts(s: TreasuryScripts): PartEntry[] {
  return [registerWithdrawalScript(s.pq)];
}

/**
 * Publish both scripts as reference scripts at `address` (each output holds
 * the minimum coin Mesh computes). Sent inline, pq_treasury (about 7.6 KB),
 * the wallet script (about 5.8 KB) and one signature with its proof exceed
 * the 16,384-byte transaction limit (a one-signature payment measured 17,112
 * bytes on the devnet), so every signed action spends against these
 * references. Creation and deposits carry no signature and fit inline. Whoever
 * controls `address` can spend them; actions then fall back to inline scripts
 * until they are published again.
 */
export function referenceScriptParts(s: TreasuryScripts, address: string): PartEntry[] {
  return [
    output({ label: "ref-pq", address, value: {}, scriptRef: s.pq }),
    output({ label: "ref-wallet", address, value: {}, scriptRef: s.wallet }),
  ];
}

/** The reference-script sources for `s` among `utxos`, if both are there. */
export function findReferenceScripts(
  s: TreasuryScripts,
  utxos: UTxO[],
): ScriptRefs | undefined {
  const pq = utxos.find((u) => u.output.scriptHash === s.pqHash && u.output.scriptRef);
  const wallet = utxos.find((u) => u.output.scriptHash === s.walletHash && u.output.scriptRef);
  if (!pq || !wallet) return undefined;
  return {
    pqScript: { reference: pq, scriptHash: s.pqHash, version: "V3" },
    walletScript: { reference: wallet, scriptHash: s.walletHash, version: "V3" },
  };
}

/**
 * Step 2: create the wallet. pq_treasury approves as admin (`Create`), its
 * credential is unregistered and registered again (the wallet requires its
 * spenders published in the creating transaction, and the ledger checks the
 * approval's withdrawal before any certificate), and the wallet token is minted.
 */

export function createParts(
  d: TreasuryDeployment,
  s: TreasuryScripts,
  seedUtxo: UTxO,
  initial: PqState,
  /** Coin for the new wallet UTxO. Omitted, Mesh puts in the ledger minimum
   *  for the real datum (the library's fixed 1.5 ADA is below it once the
   *  datum carries the signer roots and the policy). */
  lovelace?: bigint,
): PartEntry[] {
  const datum = { spenders: [{ scriptHash: s.pqHash, data: stateToData(initial) }], depositors: [] };
  const parts = walletMintParts({
    script: s.wallet,
    walletTokenName: d.walletTokenName,
    seedUtxo,
    datum,
    admin: { kind: "script", hash: s.pqHash },
    authorizer: { scriptCbor: s.pq.code, redeemer: redeemerToData({ action: "create" }, []) },
    registerScripts: [s.pq],
    networkId: d.networkId,
  });
  if (parts.length !== 5) throw new Error(`walletMintParts returned ${parts.length} parts, expected 5`);
  // [admin approval, registrations, mint, seed, wallet output]. The unregister
  // goes between the approval and the registration, and the wallet output is
  // rebuilt with the same label, address, token and datum but more coin.
  const walletOut = output({
    label: "wallet",
    address: s.walletAddress,
    value: lovelace === undefined ? { [s.walletUnit]: 1n } : { lovelace, [s.walletUnit]: 1n },
    datum: { type: "inline", data: walletDatumToData(datum) },
  });
  return [parts[0], [deregisterWithdrawalScript(s.pq)], parts[1], parts[2], parts[3], walletOut];
}

export function depositParts(s: TreasuryScripts, walletUtxo: UTxO, lovelace: bigint): PartEntry[] {
  const state = stateOf(walletUtxo, s.pqHash);
  return walletDepositParts({
    script: s.wallet,
    walletUtxo,
    datum: { spenders: [{ scriptHash: s.pqHash, data: stateToData(state) }], depositors: [] },
    deposit: [{ unit: "lovelace", quantity: lovelace.toString() }],
  });
}

export interface ActionInput {
  s: TreasuryScripts;
  walletUtxo: UTxO;
  settingsUtxo: UTxO;
  /** Ed25519 member key hashes meeting the wallet's floor. */
  members: string[];
  action: Action;
  signatures: PqSignature[];
  newState: PqState;
  bounds: Bounds;
  /** For a payout: who receives what. */
  payout?: { address: string; lovelace: bigint };
  pqScript?: ScriptSource;
  walletScript?: ScriptSource;
}

/**
 * The inline datum a payout or close output carries: the reference of the
 * wallet input it is paid from (rules.payout_tag). The script refuses a payout
 * whose output lacks it, so two payouts in one transaction can never be
 * satisfied by one output.
 */
export function payoutTag(walletUtxo: UTxO): Data {
  return mConStr0([walletUtxo.input.txHash, BigInt(walletUtxo.input.outputIndex)]);
}

/** A spend of the wallet that pq_treasury approves as its spender. */
export function actionParts(p: ActionInput): PartEntry[] {
  const before = p.walletUtxo.output.amount;
  if (p.action.action === "execute") {
    // The payout is the queued one: the caller names the address (the datum
    // holds only its encoding), and both must match what was queued.
    const pending = stateOf(p.walletUtxo, p.s.pqHash).pending;
    if (pending?.kind.kind === "payout") {
      if (!p.payout) throw new Error("executing a queued payout needs its recipient address");
      if (p.payout.lovelace !== pending.kind.amount) throw new Error(`the queued payout is ${pending.kind.amount} lovelace, not ${p.payout.lovelace}`);
      if (dataHash(recipientData(p.payout.address).data) !== dataHash(pending.kind.recipient.data))
        throw new Error("the queued payout names another recipient");
    } else if (pending) {
      throw new Error(`the queued item is a ${pending.kind.kind}; build it with its own parts`);
    }
  }
  if (p.payout && (p.payout.lovelace <= 0n || p.payout.lovelace > lovelaceOf(before)))
    throw new Error(`a payout of ${p.payout.lovelace} lovelace does not fit the wallet's ${lovelaceOf(before)}`);
  const after = p.payout ? withLovelace(before, lovelaceOf(before) - p.payout.lovelace) : before;
  return [
    p.members.map((keyHash) => guard.pubKey({ keyHash })),
    withdrawal.plutus({
      script: p.pqScript ?? p.s.pq,
      redeemer: { data: redeemerToData(p.action, p.signatures) },
      amount: 0n,
    }),
    validity({ from: p.bounds.lower, until: p.bounds.upper }),
    spend.plutus({
      utxo: p.walletUtxo,
      script: p.walletScript ?? p.s.wallet,
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: p.settingsUtxo }),
    p.payout
      ? output({
          address: p.payout.address,
          value: [{ unit: "lovelace", quantity: p.payout.lovelace.toString() }],
          datum: { type: "inline", data: payoutTag(p.walletUtxo) },
        })
      : [],
    output({
      label: "wallet",
      address: p.walletUtxo.output.address,
      value: after,
      datum: { type: "inline", data: datumWith(p.s.pqHash, p.newState) },
    }),
  ];
}

/** Reference scripts for an action; absent means inline. */
export interface ScriptRefs {
  pqScript: ScriptSource;
  walletScript: ScriptSource;
}

/**
 * The wallet's Close with pq_treasury approving as admin under `redeemer`:
 * the approval, the unregistration of pq_treasury, the wallet spend and the
 * burn. Mirrors the library's walletCloseParts but takes reference scripts,
 * since the approval may carry signatures. The caller adds the outputs.
 */
export function closeParts(s: TreasuryScripts, d: TreasuryDeployment, walletUtxo: UTxO, redeemer: Data, refs?: ScriptRefs): PartEntry[] {
  const pq = refs?.pqScript ?? s.pq;
  const wallet = refs?.walletScript ?? s.wallet;
  return [
    withdrawal.plutus({ script: pq, redeemer: { data: redeemer }, amount: 0n }),
    certificate.stakeDeregistration({
      stake: { type: "SCRIPT", value: s.pqHash },
      witness: { plutus: pq, redeemer: { data: mConStr0([]) } },
    }),
    spend.plutus({ utxo: walletUtxo, script: wallet, redeemer: { data: walletCloseRedeemer() } }),
    mint.plutus({ script: wallet, redeemer: { data: walletBurnRedeemer() }, assets: { [d.walletTokenName]: -1n } }),
  ];
}

/** Run a queued close: everything but the wallet token goes to `recipient`. */
export function executeCloseParts(
  d: TreasuryDeployment,
  s: TreasuryScripts,
  walletUtxo: UTxO,
  recipient: string,
  bounds: Bounds,
  refs?: ScriptRefs,
): PartEntry[] {
  const pending = stateOf(walletUtxo, s.pqHash).pending;
  if (pending?.kind.kind !== "adminClose") throw new Error("no close is queued");
  if (BigInt(bounds.lower) < pending.readyAt) throw new Error("the queued close is not ready yet");
  if (dataHash(pending.kind.recipient.data) !== dataHash(recipientData(recipient).data))
    throw new Error("the queued close names another recipient");
  const kept = walletUtxo.output.amount.filter((a) => a.unit !== s.walletUnit);
  return [
    validity({ from: bounds.lower, until: bounds.upper }),
    closeParts(s, d, walletUtxo, redeemerToData({ action: "execute" }, []), refs),
    output({ address: recipient, value: kept, datum: { type: "inline", data: payoutTag(walletUtxo) } }),
  ];
}

export type { PendingKind };
