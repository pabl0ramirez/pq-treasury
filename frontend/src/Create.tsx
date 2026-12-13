import type { Policy, SetupProgress, TreasuryRecord } from "pq-treasury-off-chain/pq";
import { MAX_WINDOW_MS } from "pq-treasury-off-chain/pq";
import { useState } from "react";

import type { Session } from "./App";
import { clientFor, txLink } from "./chain";
import { ada, errorText, parseAda } from "./format";
import { deriveKeys } from "./keygen";
import { saveRecord, saveSigner } from "./store";

const STEPS: { step: SetupProgress["step"]; label: string }[] = [
  { step: "settings", label: "Member floor (your wallet's key) and a seed for the treasury" },
  { step: "prepare", label: "Register the treasury's approval script" },
  { step: "references", label: "Publish the scripts once, so later transactions stay small" },
  { step: "create", label: "Create the treasury and deposit" },
];

/** The same rules the contract's `state_valid` checks, in words. */
function check(n: number, t1: number, t2: number, m: number, cap1: bigint, cap2: bigint, periodH: number, delayMin: number): string | undefined {
  if (n < 2) return "A treasury needs at least two signers.";
  if (n > 5) return "Keep it to five signers or fewer: each signature adds about 2.5 KB to a transaction.";
  if (!(1 <= t1 && t1 <= t2)) return "The operational tier needs at least as many signatures as the allowance tier.";
  if (!(t2 <= m)) return "The vault needs at least as many signatures as the operational tier.";
  if (!(m < n)) return "The vault must need fewer signatures than there are signers, so a quorum can cancel.";
  if (m < 2) return "The vault needs at least two signatures, so one stolen key cannot queue a close.";
  if (cap1 > cap2) return "The operational cap must be at least the allowance cap.";
  if (!(periodH * 3_600_000 > MAX_WINDOW_MS)) return "The period must be longer than 10 minutes, the widest validity range a payment may carry.";
  if (!(delayMin > 0)) return "The vault delay must be positive.";
  return undefined;
}

export function CreateTreasury({ session, onCreated, onCancel }: { session: Session; onCreated: (r: TreasuryRecord) => void; onCancel: () => void }) {
  const [name, setName] = useState("Treasury");
  const [signers, setSigners] = useState(["Treasurer", "Controller", "Board member"]);
  const [t1, setT1] = useState(1);
  const [cap1, setCap1] = useState("100");
  const [t2, setT2] = useState(2);
  const [cap2, setCap2] = useState("500");
  const [m, setM] = useState(2);
  const [periodH, setPeriodH] = useState(24);
  const [delayMin, setDelayMin] = useState(3);
  const [deposit, setDeposit] = useState("1000");
  const [busy, setBusy] = useState(false);
  const [keys, setKeys] = useState<string>();
  const [progress, setProgress] = useState<Record<string, SetupProgress>>({});
  const [error, setError] = useState<string>();

  const n = signers.length;
  let problem: string | undefined;
  let amounts: { cap1: bigint; cap2: bigint; deposit: bigint } | undefined;
  try {
    amounts = { cap1: parseAda(cap1), cap2: parseAda(cap2), deposit: parseAda(deposit) };
    problem = check(n, t1, t2, m, amounts.cap1, amounts.cap2, periodH, delayMin);
    if (!problem && amounts.deposit < 2_000_000n) problem = "Deposit at least 2 ADA.";
  } catch (e) {
    problem = errorText(e);
  }
  if (!problem && signers.some((s) => !s.trim())) problem = "Every signer needs a name.";
  if (!problem && name.trim().length > 32) problem = "Keep the name to 32 characters.";

  const counts = (from: number) => Array.from({ length: Math.max(0, n - from + 1) }, (_, i) => from + i);

  const run = async () => {
    if (problem || !amounts) return;
    setBusy(true);
    setError(undefined);
    setProgress({});
    try {
      // 1. One master secret per signer, keys derived off the page's thread.
      setKeys(`Deriving 1024 one-time keys for each of ${n} signers…`);
      const derived = await Promise.all(
        signers.map(async (who) => {
          const master = crypto.getRandomValues(new Uint8Array(32));
          const { root, keyHashes } = await deriveKeys(master);
          const hex = Array.from(master, (b) => b.toString(16).padStart(2, "0")).join("");
          // Stored before anything touches the chain, so a treasury never outlives its signers.
          saveSigner({ name: who.trim(), root, master: hex, keyHashes, highest: -1 });
          return root;
        }),
      );
      setKeys(`${n} signers ready. Your wallet will ask you to sign four transactions.`);

      // 2. Four transactions.
      const policy: Policy = {
        t1,
        cap1: amounts.cap1,
        t2,
        cap2: amounts.cap2,
        periodMs: BigInt(Math.round(periodH * 3_600_000)),
        mVault: m,
        delayMs: BigInt(Math.round(delayMin * 60_000)),
      };
      const record = await clientFor(session.wallet).create(
        { signerRoots: derived, signerNames: signers.map((s) => s.trim()), policy, depositLovelace: amounts.deposit, name: name.trim() },
        (p) => setProgress((prev) => ({ ...prev, [p.step]: p })),
      );
      saveRecord(record);
      onCreated(record);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="card wide">
      <h2>Create a treasury</h2>
      <fieldset disabled={busy}>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={32} />
        </label>

        <h3>Signers</h3>
        <p className="muted small">
          Each signer gets a secret that makes 1024 one-time keys. In this demo every signer's secret is kept in this browser;
          download a backup afterwards. In production each signer keeps theirs on their own device.
        </p>
        {signers.map((s, i) => (
          <div className="row" key={i}>
            <input value={s} onChange={(e) => setSigners(signers.map((x, j) => (j === i ? e.target.value : x)))} />
            {n > 2 && (
              <button className="quiet" onClick={() => setSigners(signers.filter((_, j) => j !== i))}>
                remove
              </button>
            )}
          </div>
        ))}
        {n < 5 && (
          <button className="quiet" onClick={() => setSigners([...signers, `Signer ${n + 1}`])}>
            add a signer
          </button>
        )}

        <h3>Spending tiers</h3>
        <div className="grid">
          <label>
            Allowance: signatures
            <select value={t1} onChange={(e) => setT1(Number(e.target.value))}>
              {counts(1).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <label>
            up to (ADA per period)
            <input value={cap1} onChange={(e) => setCap1(e.target.value)} inputMode="decimal" />
          </label>
          <label>
            Operational: signatures
            <select value={t2} onChange={(e) => setT2(Number(e.target.value))}>
              {counts(1).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <label>
            up to (ADA per period)
            <input value={cap2} onChange={(e) => setCap2(e.target.value)} inputMode="decimal" />
          </label>
          <label>
            Period (hours)
            <input type="number" min={1} value={periodH} onChange={(e) => setPeriodH(Number(e.target.value))} />
          </label>
          <label>
            Vault: signatures to queue
            <select value={m} onChange={(e) => setM(Number(e.target.value))}>
              {counts(1).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
          <label>
            Vault delay (minutes)
            <input type="number" min={1} value={delayMin} onChange={(e) => setDelayMin(Number(e.target.value))} />
          </label>
          <label>
            First deposit (ADA)
            <input value={deposit} onChange={(e) => setDeposit(e.target.value)} inputMode="decimal" />
          </label>
        </div>
        <p className="muted small">
          {n - m + 1} of {n} signers can cancel anything queued in the vault, and {m} can raise the emergency switch.
          {amounts && !problem && ` Setup costs a few ADA in fees and deposits on top of the ${ada(amounts.deposit)} deposit.`}
        </p>
      </fieldset>

      {problem && <p className="error">{problem}</p>}
      {keys && <p>{keys}</p>}
      {Object.keys(progress).length > 0 && (
        <ol className="steps">
          {STEPS.map(({ step, label }) => {
            const p = progress[step];
            return (
              <li key={step} className={p?.status ?? "waiting"}>
                {label}
                {p && (
                  <>
                    {" · "}
                    {p.status === "built" ? "sign in your wallet" : p.status === "submitted" ? "waiting for the chain" : "done"}
                    {p.status !== "built" && (
                      <>
                        {" · "}
                        <a href={txLink(p.txHash)} target="_blank" rel="noreferrer">
                          transaction
                        </a>
                      </>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {error && <p className="error">{error}</p>}

      <div className="row">
        <button className="primary" disabled={busy || !!problem} onClick={run}>
          {busy ? "Working…" : "Create"}
        </button>
        <button className="quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </main>
  );
}
