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
  deserializeAddress,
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
  serializeRewardAddress,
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
  walletDepositRedeemer,
  walletMintParts,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "../blueprint.generated.js";
import {
  type Action,
  dataHash,
  type PendingKind,
  pendingKindToData,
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

/**
 * Mirrors `max_window_ms` in rules.ak: the widest validity range a payment may
 * carry, so a payment cannot be dated back into an idle period to collect its
 * allowance. A treasury's period must also be longer than this.
 */
export const MAX_WINDOW_MS = 600_000;

/** The most signers a treasury may have (rules.max_signers): six signatures
 *  with their proofs do not fit in one transaction. */
export const MAX_SIGNERS = 5;

/**
 * The last keys of every signer's tree sign only `cancel` (the script's
 * `cancel_reserve`). A thief who holds a signer's secret can use up that
 * signer's ordinary keys, but the owner can still cancel what the thief queued.
 */
export const CANCEL_RESERVE = 24;

/**
 * The output reference a signature names, as the script's `signed_over`: the
 * wallet output for every action but `cancel`, which names the queued item
 * (its hash, with index 0), so moving the wallet output cannot make a
 * cancel's signatures stale (second review, round five).
 */
export function signedRef(walletRef: WalletRef, action: Action, state: PqState): WalletRef {
  if (action.action !== "cancel" || !state.pending) return walletRef;
  return { txHash: dataHash(mConStr0([pendingKindToData(state.pending.kind), state.pending.readyAt])), outputIndex: 0 };
}

/** Why the script's `state_valid` would refuse this state, or undefined. */
export function stateProblem(st: PqState): string | undefined {
  const n = st.signers.length;
  const p = st.policy;
  if (n < 2 || n > MAX_SIGNERS) return `a treasury has 2 to ${MAX_SIGNERS} signers`;
  if (!st.signers.every((r) => /^[0-9a-f]{64}$/.test(r))) return "a signer root is not 32 bytes of hex";
  if (new Set(st.signers).size !== n) return "two signers have the same root";
  if (st.nextIndex.length !== n || !st.nextIndex.every((i) => Number.isInteger(i) && i >= 0 && i <= TREE_SIZE))
    return "one next key index per signer, within the tree";
  if (!(1 <= p.t1 && p.t1 <= p.t2 && p.t2 <= p.mVault)) return "the thresholds must rise: 1 <= t1 <= t2 <= m_vault";
  if (!(p.mVault < n)) return "the vault must need fewer signatures than there are signers";
  if (p.mVault < 2) return "the vault needs at least two signatures";
  if (!(0n <= p.cap1 && p.cap1 <= p.cap2)) return "the caps must rise: 0 <= cap1 <= cap2";
  if (!(p.periodMs > BigInt(MAX_WINDOW_MS))) return `a period must be longer than ${MAX_WINDOW_MS / 60_000} minutes`;
  if (!(p.delayMs > 0n)) return "the vault delay must be positive";
  if (st.periodSpent < 0n) return "period_spent is negative";
  return undefined;
}

/** The first key index this action may not use. */
export function leafLimit(action: Action): number {
  return action.action === "cancel" ? TREE_SIZE : TREE_SIZE - CANCEL_RESERVE;
}

/** Whether `address` pays to a key (rules.key_address). A payout or close
 *  output carries the payout tag as its datum, so a script address, such as
 *  another treasury's wallet, would get an output it can never spend. */
export function isKeyAddress(address: string): boolean {
  const a = deserializeAddress(address);
  return a.pubKeyHash !== "" && a.scriptHash === "";
}

function needKeyRecipient(address: string | undefined): void {
  // A recipient decoded from the chain carries no address text; the script
  // checked it when it was queued.
  if (address && !isKeyAddress(address))
    throw new Error("the recipient must be a key address: a script address could never spend the tagged output");
}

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
  const limit = leafLimit(action);
  for (const g of signers)
    if (g.leaf >= limit)
      throw new Error(`signer ${g.signer}'s key ${g.leaf} is kept for cancelling; rotate this signer`);
  switch (action.action) {
    case "pay": {
      if (state.emergency) throw new Error("an emergency is raised: payouts are off");
      if (state.pending) throw new Error("no payment while an item is queued: cancel it first, or let it run");
      if (k < p.t1) throw new Error(`a payout needs ${p.t1} signature(s), got ${k}`);
      if (action.amount <= 0n) throw new Error("the amount must be positive");
      needKeyRecipient(action.recipient.address);
      if (bounds.upper - bounds.lower > MAX_WINDOW_MS)
        throw new Error(`a payment's validity range may span at most ${MAX_WINDOW_MS / 1000} s`);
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
      if (action.kind.kind === "adminUpdate")
        throw new Error("a rewrite is never queued: the wallet would refuse it; close the treasury and create a new one");
      needKeyRecipient(action.kind.recipient.address);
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
      if (state.pending) throw new Error("no emergency while an item is queued: cancel it first, or let it run");
      if (k < p.mVault) throw new Error(`raising an emergency needs ${p.mVault} signatures, got ${k}`);
      return { ...state, nextIndex: bumped(state, signers), emergency: true };
    }
    case "create":
      throw new Error("create has no next state");
    case "deposit":
      if (k !== 0) throw new Error("a deposit carries no signature");
      if (state.pending) throw new Error("no deposit while an item is queued: the signers may need to cancel it");
      return state;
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
  // Every signer is checked, and its key chosen, before any of them signs: a
  // refusal for a later signer must not cost an earlier one a key (eleventh
  // review).
  const plan = ids.map((id) => {
    const chain = keychains.get(id);
    if (!chain) throw new Error(`no keychain for signer ${id}`);
    if (!Number.isInteger(id) || id < 0 || id >= state.signers.length) throw new Error(`no signer ${id} in this treasury`);
    if (chain.root !== state.signers[id]) throw new Error(`signer ${id}'s keychain does not match the treasury's root`);
    const from = state.nextIndex[id];
    if (!Number.isInteger(from) || from < 0) throw new Error(`the treasury state has no valid next key for signer ${id}`);
    const leaf = chain.nextKey(from);
    if (leaf >= leafLimit(action))
      throw new Error(
        action.action === "cancel"
          ? `signer ${id} has used all ${TREE_SIZE} keys; rotate it`
          : `signer ${id} has used every key open to this action (the last ${CANCEL_RESERVE} only cancel); rotate it`,
      );
    return { id, chain, leaf };
  });
  const ref = signedRef(walletRef, action, state);
  return plan.map(({ id, chain, leaf }) => chain.sign(instance, ref, action, id, leaf));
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

/**
 * The wallet datum: pq_treasury is the one spender, carrying the state, and
 * the one depositor (rules.only_depositor), so every deposit runs its
 * `Deposit` check: ADA only, at least MIN_DEPOSIT_LOVELACE.
 */
export function walletDatum(pqHash: string, state: PqState) {
  return {
    spenders: [{ scriptHash: pqHash, data: stateToData(state) }],
    depositors: [{ scriptHash: pqHash, data: mConStr0([]) }],
  };
}

function datumWith(pqHash: string, state: PqState): Data {
  return walletDatumToData(walletDatum(pqHash, state));
}

/**
 * The smallest deposit pq_treasury approves (rules.min_deposit_lovelace). A
 * deposit moves the wallet output, which every signature names, so this is
 * what each interruption costs whoever sends it; it goes into the treasury.
 */
export const MIN_DEPOSIT_LOVELACE = 10_000_000n;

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
 * references. Creation fits inline; a deposit runs both scripts, so it takes
 * the references too (`depositParts(..., refs)`). Whoever
 * controls `address` can spend them (the client puts them at pq_treasury's own
 * address, where nothing can, so they stay); actions fall back to inline scripts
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
  /** The script's reward balance, withdrawn whole (see `rewardsWithdrawal`). */
  rewards = 0n,
): PartEntry[] {
  const datum = walletDatum(s.pqHash, initial);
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
  // The library's approval withdraws 0; it is rebuilt to withdraw the balance.
  const approval = rewardsWithdrawal(s.pq, redeemerToData({ action: "create" }, []), rewards);
  return [approval, [deregisterWithdrawalScript(s.pq)], parts[1], parts[2], parts[3], walletOut];
}

/**
 * Add `lovelace` to the wallet. pq_treasury runs as the wallet's depositor
 * (`Deposit`, no signature) and refuses anything but ADA, and less than
 * MIN_DEPOSIT_LOVELACE.
 */
export function depositParts(s: TreasuryScripts, walletUtxo: UTxO, lovelace: bigint, refs?: ScriptRefs, rewards = 0n): PartEntry[] {
  if (lovelace < MIN_DEPOSIT_LOVELACE)
    throw new Error(`a deposit must be at least ${MIN_DEPOSIT_LOVELACE / 1_000_000n} ADA`);
  const state = stateOf(walletUtxo, s.pqHash);
  if (state.pending) throw new Error("no deposit while an item is queued: the signers may need to cancel it");
  return [
    rewardsWithdrawal(refs?.pqScript ?? s.pq, redeemerToData({ action: "deposit" }, []), rewards),
    spend.plutus({
      utxo: walletUtxo,
      script: refs?.walletScript ?? s.wallet,
      redeemer: { data: (tx) => walletDepositRedeemer(tx.output("wallet")) },
    }),
    output({
      label: "wallet",
      address: walletUtxo.output.address,
      value: withLovelace(walletUtxo.output.amount, lovelaceOf(walletUtxo.output.amount) + lovelace),
      datum: { type: "inline", data: datumWith(s.pqHash, state) },
    }),
  ];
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
  /** The script's reward balance, withdrawn whole (see `rewardsWithdrawal`). */
  rewards?: bigint;
}

/**
 * The script's reward address: the account its withdraw-0 approvals draw on.
 */
export function rewardAddressOf(s: TreasuryScripts, networkId: 0 | 1): string {
  return serializeRewardAddress(s.pqHash, true, networkId);
}

/**
 * The approval that runs pq_treasury: a withdrawal from its reward account.
 * The ledger takes only the whole balance, so a withdrawal of 0 is refused
 * (before any script runs) once anything lands in the account, and anyone can
 * put something there: a stake pool may name it as its reward account, and
 * the pool's deposit is paid into it when the pool retires. Every action
 * therefore withdraws the balance the provider reports; the script does not
 * read the amount, and the coin goes to whoever builds the transaction
 * (ninth review). Without this a thief could make every cancel fail until
 * its queued item is ready.
 */
export function rewardsWithdrawal(script: ScriptSource | PlutusScript, redeemer: Data, rewards: bigint): PartEntry {
  if (rewards < 0n) throw new Error("a reward balance cannot be negative");
  return withdrawal.plutus({ script, redeemer: { data: redeemer }, amount: rewards });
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
    rewardsWithdrawal(p.pqScript ?? p.s.pq, redeemerToData(p.action, p.signatures), p.rewards ?? 0n),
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
 * the approval, the unregistration of pq_treasury and its registration again
 * (the script refuses to leave its credential unregistered, second review,
 * round seven; the new deposit, about 2 ADA, stays locked), the wallet spend
 * and the burn. Mirrors the library's walletCloseParts but takes reference scripts,
 * since the approval may carry signatures. The caller adds the outputs.
 */
export function closeParts(s: TreasuryScripts, d: TreasuryDeployment, walletUtxo: UTxO, redeemer: Data, refs?: ScriptRefs, rewards = 0n): PartEntry[] {
  const pq = refs?.pqScript ?? s.pq;
  const wallet = refs?.walletScript ?? s.wallet;
  return [
    rewardsWithdrawal(pq, redeemer, rewards),
    certificate.stakeDeregistration({
      stake: { type: "SCRIPT", value: s.pqHash },
      witness: { plutus: pq, redeemer: { data: mConStr0([]) } },
    }),
    certificate.stakeRegistration({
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
  rewards = 0n,
): PartEntry[] {
  const pending = stateOf(walletUtxo, s.pqHash).pending;
  if (pending?.kind.kind !== "adminClose") throw new Error("no close is queued");
  if (BigInt(bounds.lower) < pending.readyAt) throw new Error("the queued close is not ready yet");
  if (dataHash(pending.kind.recipient.data) !== dataHash(recipientData(recipient).data))
    throw new Error("the queued close names another recipient");
  const kept = walletUtxo.output.amount.filter((a) => a.unit !== s.walletUnit);
  return [
    validity({ from: bounds.lower, until: bounds.upper }),
    closeParts(s, d, walletUtxo, redeemerToData({ action: "execute" }, []), refs, rewards),
    output({ address: recipient, value: kept, datum: { type: "inline", data: payoutTag(walletUtxo) } }),
  ];
}

export type { PendingKind };
