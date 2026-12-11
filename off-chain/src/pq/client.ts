// One treasury, end to end, for any front end: set it up, read it, and run
// every action. It takes a TxBuilder (with its provider) and the wallet that
// pays, so the same code runs against a local devnet with a mnemonic wallet
// and in a browser with a CIP-30 wallet. It has no Node-only dependencies.
//
// The connected wallet plays two parts. It pays fees, and its payment key is
// the smart wallet's Ed25519 member floor (one member, threshold one), so it
// co-signs every payout. The quantum-safe approval comes from the one-time
// signatures of the treasury's signers, whose keychains the caller holds.
import {
  type BuiltTx,
  deserializeDatum,
  type Data,
  output,
  type PartEntry,
  resolvePaymentKeyHash,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  serializeAddressObj,
  serializeData,
  stringToHex,
  type TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  slotStart,
  walletConfigToData,
} from "@contracts-library/meshjs";

import { type Action, type Policy, type PqSignature, type PqState, recipient } from "./codec.js";
import type { Keychain } from "./keychain.js";
import {
  actionParts,
  type Bounds,
  collectSignatures,
  createParts,
  executeCloseParts,
  findReferenceScripts,
  nextState,
  prepareParts,
  referenceScriptParts,
  type ScriptRefs,
  stateOf,
  type TreasuryDeployment,
  type TreasuryScripts,
  treasuryScripts,
  walletRefOf,
} from "./treasury.js";

type OutRef = { txHash: string; outputIndex: number };

/** The wallet that pays: what TxBuilder takes as `payer`, and its address. */
export type PayingWallet = Parameters<TxBuilder["build"]>[1] extends infer O
  ? O extends { payer?: infer P }
    ? NonNullable<P> & { getChangeAddress(): Promise<string> }
    : never
  : never;

/** Everything needed to find a treasury again. JSON-safe; keep it with the signers' secrets. */
export interface TreasuryRecord {
  version: 1;
  network: string;
  treasury: TreasuryDeployment;
  /** The Settings instance holding the Ed25519 member floor. */
  settings: { seed: OutRef; authKeyHash: string; applyDelay: number };
  /** Where the two reference scripts live (an address nothing can spend from). */
  references: { pq: OutRef; wallet: OutRef };
  signerNames: string[];
  /** The member key hash: the wallet that created the treasury. */
  member: string;
  createdTx: string;
}

export interface TreasurySnapshot {
  walletUtxo: UTxO;
  state: PqState;
  lovelace: bigint;
  /** When the snapshot was read, POSIX ms, by the client's clock (the `now` option, default the local clock). */
  now: number;
}

export interface SetupProgress {
  step: "settings" | "prepare" | "references" | "create";
  txHash: string;
  /** "built" before the wallet signs, "submitted", then "included". */
  status: "built" | "submitted" | "included";
}

export interface ClientOptions {
  builder: TxBuilder;
  /** The wallet that pays and signs. Without one the client only reads. */
  payer?: PayingWallet;
  network: string;
  networkId: 0 | 1;
  /** Chain time in POSIX ms. Defaults to the local clock. */
  now?: () => Promise<number>;
  /** Validity window around `now`, in ms. Defaults to 60 s back, 300 s ahead. */
  window?: { back: number; ahead: number };
  /** How long to wait for a transaction to be included, in ms. */
  inclusionTimeoutMs?: number;
  /**
   * Wait until `tx` is on chain. Defaults to polling the provider for its
   * outputs, which every provider answers (Mesh's awaitInclusion needs a
   * provider that reports whether scripts passed, and Yaci does not).
   */
  awaitTx?: (tx: BuiltTx) => Promise<void>;
}

/** A recipient address back from its on-chain encoding. */
export function recipientAddress(data: Data, networkId: 0 | 1): string {
  return serializeAddressObj(deserializeDatum(serializeData(data, "Mesh")), networkId);
}

/** Coin the setup sets aside as the treasury's seed UTxO. */
const SEED_LOVELACE = 5_000_000n;

// Coins spent by transactions this process landed, kept for a while: a public
// indexer can list a spent coin for some seconds after the block that spent
// it, and a transaction built on it is refused. Coin selection skips these.
const SPENT_MEMORY_MS = 10 * 60_000;
const recentlySpent = new Map<string, number>();
const refKey = (u: OutRef) => `${u.txHash}#${u.outputIndex}`;
function rememberSpent(inputs: readonly OutRef[]): void {
  const now = Date.now();
  for (const [k, at] of recentlySpent) if (now - at > SPENT_MEMORY_MS) recentlySpent.delete(k);
  for (const u of inputs) recentlySpent.set(refKey(u), now);
}

/** A name as a token name: its UTF-8 bytes, cut to the ledger's 32 on a character boundary. */
export function tokenNameHex(name: string): string {
  let out = "";
  for (const ch of name) {
    const next = out + stringToHex(ch);
    if (next.length > 64) break;
    out = next;
  }
  if (!out) throw new Error("the treasury needs a name");
  return out;
}

/** Every message and serialised field in an error and its causes, for matching. */
function errorTexts(e: unknown): string {
  const out: string[] = [];
  for (let c: unknown = e, n = 0; c !== undefined && c !== null && n < 6; n++) {
    if (typeof c === "string") out.push(c);
    else {
      try {
        // Errors keep message and stack out of JSON; spell their own fields out.
        out.push(
          JSON.stringify(c, (_, v) =>
            v instanceof Error ? Object.fromEntries(Object.getOwnPropertyNames(v).map((k) => [k, (v as unknown as Record<string, unknown>)[k]])) : v,
          ),
        );
      } catch {
        out.push(String(c));
      }
    }
    c = typeof c === "object" ? (c as { cause?: unknown }).cause : undefined;
  }
  return out.join(" ");
}

/**
 * True when the error carries cardano-node's Conway refusal
 * `OutsideValidityIntervalUTxO` with a lower bound (`invalidBefore`) above the
 * node's current slot: its node has not reached the transaction's lower bound
 * yet, and the same signed bytes become valid once it catches up. This is the
 * text Koios relays; a refusal in any other form is not recognised, and is
 * then reported rather than retried.
 */
export function refusedAsEarly(e: unknown): boolean {
  const m = /OutsideValidityIntervalUTxO \(ValidityInterval \{invalidBefore = SJust \(SlotNo (\d+)\)[^}]*\}\) \(SlotNo (\d+)\)/.exec(errorTexts(e));
  return !!m && BigInt(m[2]) < BigInt(m[1]);
}

/**
 * True when the submit API reports that it could not reach its node (Koios
 * answers "TxCmdTxSubmitConnectionError"). Sending the same signed bytes again
 * is safe either way: one transaction can land at most once, whether or not an
 * earlier attempt reached the node.
 */
export function submitterUnreachable(e: unknown): boolean {
  return /TxCmdTxSubmitConnectionError/.test(errorTexts(e));
}

export class TreasuryClient {
  private readonly now: () => Promise<number>;
  private readonly window: { back: number; ahead: number };

  constructor(private readonly o: ClientOptions) {
    this.now = o.now ?? (async () => Date.now());
    this.window = o.window ?? { back: 60_000, ahead: 300_000 };
  }

  private get provider() {
    const p = (this.o.builder as unknown as { provider?: { fetchUTxOs(h: string, i?: number): Promise<UTxO[]>; fetchAddressUTxOs(a: string): Promise<UTxO[]> } }).provider;
    if (!p) throw new Error("the builder has no provider");
    return p;
  }

  private async land(
    parts: PartEntry[],
    opts: { canSelect?: (u: OutRef) => boolean } = {},
    onBuilt?: (b: BuiltTx) => void,
    onSubmitted?: (b: BuiltTx) => void,
  ): Promise<BuiltTx> {
    const allowed = opts.canSelect;
    const built = await this.o.builder.build(parts, {
      payer: this.wallet(),
      canSelect: (u: OutRef) => !recentlySpent.has(refKey(u)) && (allowed ? allowed(u) : true),
    });
    onBuilt?.(built);
    await built.sign();
    await this.submitPatiently(built);
    rememberSpent(built.inputs);
    onSubmitted?.(built);
    await (this.o.awaitTx ?? ((b: BuiltTx) => this.pollOutputs(b)))(built);
    return built;
  }

  /**
   * Submits, and sends the same signed bytes again while the only refusal is
   * that the node is behind the transaction's lower bound, or that the submit
   * API could not reach its node. Resending the same transaction cannot make a
   * second one land.
   */
  private async submitPatiently(built: BuiltTx): Promise<void> {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await built.submit();
        return;
      } catch (e) {
        if (!(refusedAsEarly(e) || submitterUnreachable(e)) || Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 10_000));
      }
    }
  }

  private async pollOutputs(built: BuiltTx): Promise<void> {
    const deadline = Date.now() + (this.o.inclusionTimeoutMs ?? 300_000);
    for (;;) {
      try {
        if ((await this.provider.fetchUTxOs(built.txHash)).length > 0) return;
      } catch {
        // not indexed yet
      }
      if (Date.now() > deadline) throw new Error(`transaction ${built.txHash} was not seen on chain in time`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  private wallet(): PayingWallet {
    if (!this.o.payer) throw new Error("connect a wallet first: this client only reads");
    return this.o.payer;
  }

  async bounds(): Promise<Bounds> {
    const now = await this.now();
    return {
      lower: slotStart(this.o.builder, now - this.window.back),
      upper: slotStart(this.o.builder, now + this.window.ahead),
    };
  }

  // ------------------------------------------------------------------ setup

  /**
   * Create a treasury in four transactions, each signed by the paying wallet:
   * the Settings instance holding the member floor (and a seed UTxO set aside),
   * the registration of pq_treasury, its reference scripts, and the treasury
   * itself holding `depositLovelace`.
   */
  async create(
    args: { signerRoots: string[]; signerNames: string[]; policy: Policy; depositLovelace: bigint; name?: string },
    progress?: (p: SetupProgress) => void,
  ): Promise<TreasuryRecord> {
    const { signerRoots, signerNames, policy } = args;
    if (signerRoots.length !== signerNames.length) throw new Error("one name per signer");
    if (!signerRoots.every((r) => /^[0-9a-f]{64}$/.test(r))) throw new Error("a signer root is not 32 bytes of hex");
    if (new Set(signerRoots).size !== signerRoots.length) throw new Error("two signers have the same root");
    const address = await this.wallet().getChangeAddress();
    const member = resolvePaymentKeyHash(address);
    const report = (step: SetupProgress["step"]) => ({
      built: (b: BuiltTx) => progress?.({ step, txHash: b.txHash, status: "built" }),
      submitted: (b: BuiltTx) => progress?.({ step, txHash: b.txHash, status: "submitted" }),
      included: (b: BuiltTx) => progress?.({ step, txHash: b.txHash, status: "included" }),
    });

    // 1. Settings: the member floor, plus a seed UTxO for the treasury.
    const own = await this.provider.fetchAddressUTxOs(address);
    const settingsSeed = own
      .filter((u) => !u.output.scriptRef && u.output.amount.every((a) => a.unit === "lovelace"))
      .sort((a, b) => (lovelace(b) > lovelace(a) ? 1 : lovelace(b) < lovelace(a) ? -1 : 0))[0];
    if (!settingsSeed) throw new Error("the wallet holds no plain ADA output to start from");
    const sScript = settingsScript({
      seedUtxo: settingsSeed.input,
      proposeAuth: { kind: "key", hash: member },
      applyAuth: { kind: "key", hash: member },
      applyDelay: 0,
      settingsTokenName: SETTINGS_TOKEN_NAME,
    });
    const settingsPolicy = resolveScriptHash(sScript.code, sScript.version);
    let r = report("settings");
    const t1 = await this.land(
      [
        launchParts({
          script: sScript,
          seedUtxo: settingsSeed,
          datum: { current: walletConfigToData({ members: [member], threshold: 1 }), next: null, nextApply: null },
          applyAuth: { kind: "key", hash: member },
          networkId: this.o.networkId,
        }),
        output({ label: "treasury-seed", address, value: { lovelace: SEED_LOVELACE } }),
      ],
      {},
      r.built,
      r.submitted,
    );
    r.included(t1);
    const seedOut = t1.outputs.find((o) => o.label === "treasury-seed");
    if (!seedOut) throw new Error("the settings transaction has no seed output");
    const seed: OutRef = { txHash: t1.txHash, outputIndex: seedOut.outputIndex };
    // The builder's coin selection must leave the seed for step 4.
    const notSeed = (u: OutRef) => !(u.txHash === seed.txHash && u.outputIndex === seed.outputIndex);

    const d: TreasuryDeployment = {
      seed,
      settingsPolicy,
      settingsTokenName: SETTINGS_TOKEN_NAME,
      walletTokenName: tokenNameHex(args.name ?? "treasury"),
      networkId: this.o.networkId,
    };
    const s = treasuryScripts(d);

    // 2. Register pq_treasury while nothing names it yet.
    r = report("prepare");
    const t2 = await this.land(prepareParts(s), { canSelect: notSeed }, r.built, r.submitted);
    r.included(t2);

    // 3. Reference scripts, at pq_treasury's own address: an output there has
    //    no datum and the script refuses every spend, so nobody can take them.
    r = report("references");
    const refAddress = resolvePlutusScriptAddress(s.pq, this.o.networkId);
    const t3 = await this.land(referenceScriptParts(s, refAddress), { canSelect: notSeed }, r.built, r.submitted);
    r.included(t3);
    const refOut = (label: string) => {
      const o = t3.outputs.find((x) => x.label === label);
      if (!o) throw new Error(`the references transaction has no ${label} output`);
      return { txHash: t3.txHash, outputIndex: o.outputIndex };
    };

    // 4. The treasury: approve, re-register, mint, and fund it.
    const initial: PqState = {
      signers: signerRoots,
      nextIndex: signerRoots.map(() => 0),
      policy,
      periodStart: BigInt(await this.now()),
      periodSpent: 0n,
      pending: null,
      emergency: false,
    };
    const seedUtxo = (await this.provider.fetchUTxOs(seed.txHash, seed.outputIndex))[0];
    if (!seedUtxo) throw new Error("the seed output is not visible yet");
    r = report("create");
    const t4 = await this.land(createParts(d, s, seedUtxo, initial, args.depositLovelace), {}, r.built, r.submitted);
    r.included(t4);

    return {
      version: 1,
      network: this.o.network,
      treasury: d,
      settings: { seed: settingsSeed.input, authKeyHash: member, applyDelay: 0 },
      references: { pq: refOut("ref-pq"), wallet: refOut("ref-wallet") },
      signerNames,
      member,
      createdTx: t4.txHash,
    };
  }

  // ------------------------------------------------------------------ reading

  scripts(rec: TreasuryRecord): TreasuryScripts {
    return treasuryScripts(rec.treasury);
  }

  async snapshot(rec: TreasuryRecord): Promise<TreasurySnapshot | undefined> {
    const s = this.scripts(rec);
    const w = (await this.provider.fetchAddressUTxOs(s.walletAddress)).find((u) =>
      u.output.amount.some((a) => a.unit === s.walletUnit),
    );
    if (!w) return undefined;
    return { walletUtxo: w, state: stateOf(w, s.pqHash), lovelace: lovelace(w), now: await this.now() };
  }

  private async refs(rec: TreasuryRecord): Promise<ScriptRefs> {
    const s = this.scripts(rec);
    const utxos = [
      ...(await this.provider.fetchUTxOs(rec.references.pq.txHash, rec.references.pq.outputIndex)),
      ...(await this.provider.fetchUTxOs(rec.references.wallet.txHash, rec.references.wallet.outputIndex)),
    ];
    const refs = findReferenceScripts(s, utxos);
    if (!refs) throw new Error("the reference scripts are not where the record says");
    return refs;
  }

  private async settingsUtxo(rec: TreasuryRecord): Promise<UTxO> {
    const sScript = settingsScript({
      seedUtxo: rec.settings.seed,
      proposeAuth: { kind: "key", hash: rec.settings.authKeyHash },
      applyAuth: { kind: "key", hash: rec.settings.authKeyHash },
      applyDelay: rec.settings.applyDelay,
      settingsTokenName: rec.treasury.settingsTokenName,
    });
    const unit = rec.treasury.settingsPolicy + rec.treasury.settingsTokenName;
    const u = (await this.provider.fetchAddressUTxOs(settingsScriptAddress(sScript, rec.treasury.networkId))).find((x) =>
      x.output.amount.some((a) => a.unit === unit),
    );
    if (!u) throw new Error("the Settings instance is not on chain");
    return u;
  }

  // ------------------------------------------------------------------ actions

  /**
   * Run `action` signed by `signerIds`. Pay sends `amount` to the named
   * recipient; Execute pays a queued payout to the address it was queued for.
   * Returns the landed transaction.
   */
  async act(rec: TreasuryRecord, action: Action, signerIds: number[], keychains: Map<number, Keychain>, payoutAddress?: string): Promise<BuiltTx> {
    // Everything that would make the transaction fail is checked before any
    // one-time key is marked used: a key spent on a transaction that cannot
    // land is lost.
    const payer = resolvePaymentKeyHash(await this.wallet().getChangeAddress());
    if (payer !== rec.member) throw new Error(`this treasury's member key is ${rec.member}; connect the wallet that created it`);
    if (action.action === "pay" && payoutAddress !== undefined && serializeData(recipient(payoutAddress).data, "Mesh") !== serializeData(action.recipient.data, "Mesh")) {
      throw new Error("the payout address is not the payment's recipient");
    }
    const snap = await this.snapshot(rec);
    if (!snap) throw new Error("the treasury is not on chain (closed?)");
    const s = this.scripts(rec);
    const b = await this.bounds();
    const sigs: PqSignature[] = signerIds.length
      ? collectSignatures(keychains, signerIds, s.pqHash, walletRefOf(snap.walletUtxo), action, snap.state)
      : [];
    const newState = nextState(snap.state, action, sigs, b);
    let payout: { address: string; lovelace: bigint } | undefined;
    if (action.action === "pay") {
      if (!payoutAddress) throw new Error("a payment needs the recipient's address");
      payout = { address: payoutAddress, lovelace: action.amount };
    } else if (action.action === "execute" && snap.state.pending?.kind.kind === "payout") {
      const k = snap.state.pending.kind;
      payout = { address: recipientAddress(k.recipient.data, rec.treasury.networkId), lovelace: k.amount };
    }
    const parts = actionParts({
      s,
      walletUtxo: snap.walletUtxo,
      settingsUtxo: await this.settingsUtxo(rec),
      members: [rec.member],
      action,
      signatures: sigs,
      newState,
      bounds: b,
      payout,
      ...(await this.refs(rec)),
    });
    return this.land(parts);
  }

  /** Run a queued close: everything goes to the address it was queued for. */
  async executeClose(rec: TreasuryRecord): Promise<BuiltTx> {
    const snap = await this.snapshot(rec);
    if (!snap) throw new Error("the treasury is not on chain (closed?)");
    const k = snap.state.pending?.kind;
    if (k?.kind !== "adminClose") throw new Error("no close is queued");
    const to = recipientAddress(k.recipient.data, rec.treasury.networkId);
    return this.land(executeCloseParts(rec.treasury, this.scripts(rec), snap.walletUtxo, to, await this.bounds(), await this.refs(rec)));
  }

  /** The recipient a payment or close to `address` is encoded as. */
  static recipient = recipient;
}

function lovelace(u: UTxO): bigint {
  return u.output.amount.filter((a) => a.unit === "lovelace").reduce((t, a) => t + BigInt(a.quantity), 0n);
}
