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
  MeshWallet,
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
  MAX_SIGNERS,
  nextState,
  prepareParts,
  referenceScriptParts,
  rewardAddressOf,
  type ScriptRefs,
  stateOf,
  stateProblem,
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
  /**
   * The Settings instance holding the Ed25519 member floor. `authKeyHash` is
   * its propose and apply key; when `sealed`, that key was thrown away at
   * creation, so the floor can never be changed or closed.
   */
  settings: { seed: OutRef; authKeyHash: string; applyDelay: number; sealed?: boolean };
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
  /** Attempts, and the wait between them, when the ledger refuses an action's
   *  withdrawal because the reward balance moved (same signatures each time). */
  withdrawalRetries?: number;
  withdrawalRetryMs?: number;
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
    const p = (this.o.builder as unknown as {
      provider?: {
        fetchUTxOs(h: string, i?: number): Promise<UTxO[]>;
        fetchAddressUTxOs(a: string): Promise<UTxO[]>;
        fetchAccountInfo?(a: string): Promise<{ rewards: string }>;
      };
    }).provider;
    if (!p) throw new Error("the builder has no provider");
    return p;
  }

  private async land(
    parts: PartEntry[],
    opts: { canSelect?: (u: OutRef) => boolean; alsoSignedBy?: MeshWallet } = {},
    onBuilt?: (b: BuiltTx) => void,
    onSubmitted?: (b: BuiltTx) => void,
  ): Promise<BuiltTx> {
    const allowed = opts.canSelect;
    const built = await this.o.builder.build(parts, {
      payer: this.wallet(),
      canSelect: (u: OutRef) => !recentlySpent.has(refKey(u)) && (allowed ? allowed(u) : true),
    });
    onBuilt?.(built);
    if (opts.alsoSignedBy) {
      type Signers = NonNullable<Parameters<BuiltTx["sign"]>[0]>["signers"];
      await built.sign({ signers: [this.wallet(), opts.alsoSignedBy] as unknown as Signers, partial: false });
    } else {
      await built.sign();
    }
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
    if (signerRoots.length > MAX_SIGNERS) throw new Error(`at most ${MAX_SIGNERS} signers: six signatures do not fit in one transaction`);
    // Every rule of the script's state_valid, before anything irreversible:
    // the sealed Settings and the reference outputs cannot be undone
    // (second review, round five).
    const problem = stateProblem({
      signers: signerRoots,
      nextIndex: signerRoots.map(() => 0),
      policy,
      periodStart: 0n,
      periodSpent: 0n,
      pending: null,
      emergency: false,
    });
    if (problem) throw new Error(`this policy would be refused: ${problem}`);
    const address = await this.wallet().getChangeAddress();
    const member = resolvePaymentKeyHash(address);
    const report = (step: SetupProgress["step"]) => ({
      built: (b: BuiltTx) => progress?.({ step, txHash: b.txHash, status: "built" }),
      submitted: (b: BuiltTx) => progress?.({ step, txHash: b.txHash, status: "submitted" }),
      included: (b: BuiltTx) => progress?.({ step, txHash: b.txHash, status: "included" }),
    });

    // 1. Settings: the member floor, plus a seed UTxO for the treasury.
    //    The Settings instance is sealed. Its propose and apply key is a fresh
    //    key made here, used once to sign the launch, and never kept, so nobody
    //    can change or close the floor afterwards, the member included. (Second
    //    review, round four: with the member key as the apply key, a thief who
    //    held it could close Settings at once and the treasury would freeze.)
    const seal = new MeshWallet({
      networkId: this.o.networkId as 0 | 1,
      key: { type: "mnemonic", words: MeshWallet.brew(false) as string[] },
    });
    await seal.init();
    const sealHash = resolvePaymentKeyHash(await seal.getChangeAddress());
    const own = await this.provider.fetchAddressUTxOs(address);
    const settingsSeed = own
      .filter((u) => !u.output.scriptRef && u.output.amount.every((a) => a.unit === "lovelace"))
      .sort((a, b) => (lovelace(b) > lovelace(a) ? 1 : lovelace(b) < lovelace(a) ? -1 : 0))[0];
    if (!settingsSeed) throw new Error("the wallet holds no plain ADA output to start from");
    const sScript = settingsScript({
      seedUtxo: settingsSeed.input,
      proposeAuth: { kind: "key", hash: sealHash },
      applyAuth: { kind: "key", hash: sealHash },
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
          applyAuth: { kind: "key", hash: sealHash },
          networkId: this.o.networkId,
        }),
        output({ label: "treasury-seed", address, value: { lovelace: SEED_LOVELACE } }),
      ],
      { alsoSignedBy: seal },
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
    const rewards = await this.rewardsOf(s, d.networkId);
    const t4 = await this.land(createParts(d, s, seedUtxo, initial, args.depositLovelace, rewards), {}, r.built, r.submitted);
    r.included(t4);

    return {
      version: 1,
      network: this.o.network,
      treasury: d,
      settings: { seed: settingsSeed.input, authKeyHash: sealHash, applyDelay: 0, sealed: true },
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

  /**
   * The script's withdrawable reward balance, which every approval withdraws
   * whole (treasury.rewardsWithdrawal, ninth review). A provider that cannot
   * say is an error, not 0: a guessed 0 is refused by the ledger, and the
   * signatures built for it would be keys spent for nothing. An account the
   * provider has never seen is the one case read as 0, since nothing can
   * have been paid into it. That case is any HTTP 404, so a provider pointed
   * at the wrong path also reads as 0; the ledger then refuses the withdrawal
   * and the retries in `act` run out (eleventh review).
   */
  async rewards(rec: TreasuryRecord): Promise<bigint> {
    return this.rewardsOf(this.scripts(rec), rec.treasury.networkId);
  }

  private async rewardsOf(s: TreasuryScripts, networkId: 0 | 1): Promise<bigint> {
    const p = this.provider;
    if (!p.fetchAccountInfo) throw new Error("the provider cannot report the script's reward balance");
    const address = rewardAddressOf(s, networkId);
    let info: { rewards: string } | undefined;
    try {
      info = await p.fetchAccountInfo(address);
    } catch (e) {
      if (!unseenAccount(e)) throw e;
      return 0n;
    }
    if (typeof info?.rewards !== "string" && typeof info?.rewards !== "number")
      throw new Error("the provider reported the script's account without a reward balance");
    const r = BigInt(info.rewards);
    if (r < 0n) throw new Error(`the provider reports a negative reward balance (${r})`);
    return r;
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
    // The treasury's own checks run before any one-time key is marked used: a
    // key spent on a transaction that cannot land is lost. What only the full
    // build finds (min-UTxO, the member's fee and collateral) or only the node
    // can refuse (a balance that moved, a wallet output spent meanwhile) still
    // costs the keys, the node's refusals once the retries below run out.
    const payer = resolvePaymentKeyHash(await this.wallet().getChangeAddress());
    if (payer !== rec.member) throw new Error(`this treasury's member key is ${rec.member}; connect the wallet that created it`);
    if (action.action === "pay" && payoutAddress !== undefined && serializeData(recipient(payoutAddress).data, "Mesh") !== serializeData(action.recipient.data, "Mesh")) {
      throw new Error("the payout address is not the payment's recipient");
    }
    const snap = await this.snapshot(rec);
    if (!snap) throw new Error("the treasury is not on chain (closed?)");
    const s = this.scripts(rec);
    let b = await this.bounds();
    let payout: { address: string; lovelace: bigint } | undefined;
    if (action.action === "pay") {
      if (!payoutAddress) throw new Error("a payment needs the recipient's address");
      payout = { address: payoutAddress, lovelace: action.amount };
    } else if (action.action === "execute" && snap.state.pending?.kind.kind === "payout") {
      const k = snap.state.pending.kind;
      payout = { address: recipientAddress(k.recipient.data, rec.treasury.networkId), lovelace: k.amount };
    }
    const settingsUtxo = await this.settingsUtxo(rec);
    const refs = await this.refs(rec);
    let rewards = await this.rewards(rec);
    const build = (signatures: PqSignature[], newState: PqState, bounds: Bounds) =>
      actionParts({
        s,
        walletUtxo: snap.walletUtxo,
        settingsUtxo,
        members: [rec.member],
        action,
        signatures,
        newState,
        bounds,
        payout,
        rewards,
        ...refs,
      });
    // Dry run with stand-in signatures (signer and key index only), every
    // fetch done first and the transaction's parts (actionParts, not the
    // full build) made, so a payout the wallet cannot cover is refused here
    // and marks no key used. collectSignatures then checks every signer before any signs
    // (eleventh review).
    const standIn = signerIds.map((signer) => ({ signer, leaf: snap.state.nextIndex[signer] ?? 0, keyHash: "", proof: [], signature: "" }));
    build(standIn, nextState(snap.state, action, standIn, b), b);
    const sigs: PqSignature[] = signerIds.length
      ? collectSignatures(keychains, signerIds, s.pqHash, walletRefOf(snap.walletUtxo), action, snap.state)
      : [];
    let newState = nextState(snap.state, action, sigs, b);
    // If the reward balance moves between the read and the block (an epoch
    // boundary, or a provider still showing the old figure), the ledger refuses
    // the withdrawal before any script runs. The signatures do not cover the
    // amount, so the same ones are sent again with the balance read afresh: a
    // retry costs no one-time key (tenth review). A failed re-read counts as
    // an attempt rather than ending the loop (eleventh review). Past the last
    // attempt the keys these signatures used stay spent: the next call signs
    // with new ones (SECURITY.md, "Round eleven").
    return withdrawalRetry(
      this.o.withdrawalRetries ?? 5,
      this.o.withdrawalRetryMs ?? 30_000,
      () => this.land(build(sigs, newState, b)),
      async () => {
        rewards = await this.rewards(rec);
        b = await this.bounds();
        newState = nextState(snap.state, action, sigs, b);
      },
    );
  }

  /** Run a queued close: everything goes to the address it was queued for. */
  async executeClose(rec: TreasuryRecord): Promise<BuiltTx> {
    const snap = await this.snapshot(rec);
    if (!snap) throw new Error("the treasury is not on chain (closed?)");
    const k = snap.state.pending?.kind;
    if (k?.kind !== "adminClose") throw new Error("no close is queued");
    const to = recipientAddress(k.recipient.data, rec.treasury.networkId);
    const rewards = await this.rewards(rec);
    return this.land(executeCloseParts(rec.treasury, this.scripts(rec), snap.walletUtxo, to, await this.bounds(), await this.refs(rec), rewards));
  }

  /** The recipient a payment or close to `address` is encoded as. */
  static recipient = recipient;
}

/**
 * Send `send` up to `attempts` times. Only a refusal of the withdrawal amount
 * (`refusedForWithdrawal`) is retried: after `waitMs` the caller's state is
 * read again by `reread`, and a failed re-read counts as an attempt rather
 * than ending the loop. Any other refusal is thrown at once; after the last
 * attempt the last error is thrown (tenth and eleventh reviews).
 */
export async function withdrawalRetry<T>(attempts: number, waitMs: number, send: () => Promise<T>, reread: () => Promise<void>): Promise<T> {
  let last: unknown;
  const n = Number.isFinite(attempts) ? Math.min(Math.max(1, Math.floor(attempts)), 100) : 1;
  for (let attempt = 1; attempt <= n; attempt++) {
    if (attempt > 1) {
      await new Promise((res) => setTimeout(res, waitMs));
      try {
        await reread();
      } catch (e) {
        last = e;
        continue;
      }
    }
    try {
      return await send();
    } catch (e) {
      if (!refusedForWithdrawal(e)) throw e;
      last = e;
    }
  }
  throw last;
}

/**
 * The HTTP status in a provider's error, if it carries one. Mesh's providers
 * throw `JSON.stringify({data, headers, status})` for an HTTP error.
 */
function httpStatus(e: unknown): number | undefined {
  const fromObject = (o: unknown) => {
    const s = (o as { status?: unknown } | null)?.status;
    return typeof s === "number" ? s : undefined;
  };
  const direct = typeof e === "object" ? fromObject(e) : undefined;
  if (direct !== undefined) return direct;
  const text = typeof e === "string" ? e : e instanceof Error ? e.message : undefined;
  if (text === undefined) return undefined;
  try {
    return fromObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * Whether a provider's error means it has never seen the account: an HTTP 404
 * read from the error's own status, never from text that merely contains
 * "404" (tenth review). Anything else, an outage or a 5xx included, is not a
 * balance of 0.
 */
export function unseenAccount(e: unknown): boolean {
  return httpStatus(e) === 404;
}

/**
 * True when the ledger refused a transaction because its withdrawal is not the
 * reward account's whole balance (the balance moved after it was read). The
 * same signatures fit a rebuilt transaction: they commit to neither the
 * withdrawal amount nor the validity range.
 */
export function refusedForWithdrawal(e: unknown): boolean {
  return /WithdrawalsNotInRewards|IncorrectWithdrawal/.test(errorTexts(e));
}

function lovelace(u: UTxO): bigint {
  return u.output.amount.filter((a) => a.unit === "lovelace").reduce((t, a) => t + BigInt(a.quantity), 0n);
}
