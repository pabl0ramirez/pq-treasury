import { resolvePaymentKeyHash } from "@meshsdk/core";
import {
  type Action,
  type Keychain,
  type PqState,
  recipient,
  recipientAddress,
  type TreasuryRecord,
  type TreasurySnapshot,
  treasuryScripts,
} from "pq-treasury-off-chain/pq";
import { useEffect, useMemo, useState } from "react";

import type { Session } from "./App";
import { addressLink, addressProblem, clientFor, NETWORK_ID, txLink, VALIDITY } from "./chain";
import { ada, duration, errorText, parseAda, short } from "./format";
import { activity, type Activity, backupOf, keychainFor, logActivity, recordId, treasuryTitle } from "./store";

type Tab = "pay" | "vault" | "emergency" | "close";

/** How many signatures a direct payment of `amount` needs now, or why it cannot be one. */
function payRule(st: PqState, amount: bigint, lower: number): { sigs: number } | { reason: string } {
  const p = st.policy;
  if (st.emergency) return { reason: "Direct payments are off while the emergency switch is raised." };
  const roll = BigInt(lower) >= st.periodStart + p.periodMs;
  const spent = (roll ? 0n : st.periodSpent) + amount;
  if (spent <= p.cap1) return { sigs: p.t1 };
  if (spent <= p.cap2) return { sigs: p.t2 };
  return { reason: `That would bring this period to ${ada(spent)}, over the ${ada(p.cap2)} limit. Queue it in the vault instead.` };
}

export function TreasuryView({ record, session, onChanged }: { record: TreasuryRecord; session?: Session; onChanged: () => void }) {
  const id = recordId(record);
  const [snap, setSnap] = useState<TreasurySnapshot | null>();
  const [now, setNow] = useState(Date.now());
  const [log, setLog] = useState<Activity[]>(() => activity(id));
  const [tab, setTab] = useState<Tab>("pay");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [readError, setReadError] = useState<string>();

  const scripts = useMemo(() => treasuryScripts(record.treasury), [record]);
  const roots = snap?.state.signers ?? [];
  const local = useMemo(() => {
    const m = new Map<number, Keychain>();
    roots.forEach((r, i) => {
      try {
        const k = keychainFor(r);
        if (k) m.set(i, k);
      } catch {
        // a damaged stored signer is shown as not on this device
      }
    });
    return m;
  }, [roots.join()]);

  const load = async () => {
    try {
      // Reading needs no wallet: any client can read.
      const s = await clientFor().snapshot(record);
      setSnap(s ?? null);
      setReadError(undefined);
    } catch (e) {
      setReadError(`Could not read the chain: ${errorText(e)}`);
    }
  };
  useEffect(() => {
    void load();
    const a = setInterval(load, 20_000);
    const b = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(a);
      clearInterval(b);
    };
  }, [id]);

  const run = async (what: string, f: () => Promise<{ txHash: string }>) => {
    setBusy(what);
    setError(undefined);
    try {
      const tx = await f();
      logActivity(id, { at: Date.now(), what, txHash: tx.txHash });
      setLog(activity(id));
      await load();
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(undefined);
    }
  };

  const client = session ? clientFor(session.wallet) : undefined;
  // One signing at a time across every tab of this app: a one-time key must
  // never be picked by two signings at once.
  const act = (what: string, action: Action, ids: number[], payTo?: string) =>
    run(what, async () => {
      let tx: { txHash: string } | undefined;
      if (!client) throw new Error("connect a wallet first");
      if (!navigator.locks) throw new Error("this browser cannot keep two tabs from signing at once; use a current Chrome, Firefox or Safari");
      await navigator.locks.request("pq-treasury-signing", async () => {
        tx = await client.act(record, action, ids, local, payTo);
      });
      return tx!;
    });

  const onDevice = record.signerNames.filter((_, i) => local.has(i));
  const download = () => {
    const blob = new Blob([backupOf(record, roots).json], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `pq-treasury-${id.slice(0, 8)}-backup.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const title = treasuryTitle(record);
  if (snap === undefined)
    return (
      <main className="card">
        Reading {title} from the chain…{readError && <p className="muted small">{readError} (retrying every 20 s)</p>}
      </main>
    );
  if (snap === null)
    return (
      <main className="card">
        <h2>{title}</h2>
        <p>This treasury is not on chain any more: it was closed, or its creation has not landed yet.</p>
        <Log log={log} />
      </main>
    );

  const st = snap.state;
  const p = st.policy;
  const lower = now - VALIDITY.back;
  const rolled = BigInt(lower) >= st.periodStart + p.periodMs;
  const spent = rolled ? 0n : st.periodSpent;
  const resets = rolled ? "now" : duration(Number(st.periodStart + p.periodMs) - now);
  const pend = st.pending;
  // The chain checks the transaction's lower bound (the start of its slot,
  // `lower` rounded down), not the clock, so that is what must pass readyAt.
  const readyIn = pend ? Number(pend.readyAt) - lower + 1000 : 0;
  const n = st.signers.length;
  const cancelNeeds = n - p.mVault + 1;
  const isMember = !!session && record.member === paymentKeyHash(session.address);

  return (
    <main className="treasury">
      <section className="card">
        <div className="row spread">
          <h2>{title}</h2>
          <span className={st.emergency ? "badge red" : "badge green"}>{st.emergency ? "Emergency: direct payments off" : "Normal"}</span>
        </div>
        <p className="big">{ada(snap.lovelace)}</p>
        <p className="muted small">
          <a href={addressLink(scripts.walletAddress)} target="_blank" rel="noreferrer">
            {short(scripts.walletAddress, 14)}
          </a>{" "}
          · smart wallet NFT {short(scripts.walletUnit, 8)}
        </p>
        {!session && <p className="muted">Connect the wallet that created this treasury to act on it.</p>}
        {session && !isMember && (
          <p className="error">The connected wallet is not this treasury's member key; payouts need the wallet that created it.</p>
        )}
      </section>

      <section className="card">
        <h3>This period</h3>
        <Bar label={`Allowance (${p.t1} signature${p.t1 > 1 ? "s" : ""})`} used={spent} cap={p.cap1} />
        <Bar label={`Operational (${p.t2} signatures)`} used={spent} cap={p.cap2} />
        <p className="muted small">
          Period of {duration(Number(p.periodMs))}, resets in {resets}. Above {ada(p.cap2)}: the vault, {p.mVault} signatures and a{" "}
          {duration(Number(p.delayMs))} wait.
        </p>
      </section>

      {pend && (
        <section className="card highlight">
          <h3>Queued in the vault</h3>
          <p>
            {pend.kind.kind === "payout" && (
              <>
                Pay <b>{ada(pend.kind.amount)}</b> to {short(recipientAddress(pend.kind.recipient.data, NETWORK_ID), 12)}
              </>
            )}
            {pend.kind.kind === "adminClose" && (
              <>
                <b>Close the treasury</b>, everything to {short(recipientAddress(pend.kind.recipient.data, NETWORK_ID), 12)}
              </>
            )}
            {pend.kind.kind === "adminUpdate" && <b>Rewrite the treasury's rules</b>}
          </p>
          <p>{readyIn > 0 ? `Ready in ${duration(readyIn)}. Until then ${cancelNeeds} signers can cancel it.` : "Ready. Anyone can run it now."}</p>
          <div className="row">
            <button
              className="primary"
              disabled={!client || readyIn > 0 || !!busy || pend.kind.kind === "adminUpdate"}
              onClick={() =>
                pend.kind.kind === "adminClose"
                  ? run("Closed the treasury", () => need(client).executeClose(record))
                  : run("Ran the queued payout", () => need(client).act(record, { action: "execute" }, [], local))
              }
            >
              Run it
            </button>
            <SignAndGo
              label="Cancel it"
              needs={cancelNeeds}
              names={record.signerNames}
              local={local}
              disabled={!client || !!busy}
              onGo={(ids) => act("Cancelled the queued item", { action: "cancel" }, ids)}
            />
          </div>
        </section>
      )}

      <section className="card">
        <div className="tabs">
          {(["pay", "vault", "emergency", "close"] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? "tab on" : "tab"} onClick={() => setTab(t)}>
              {{ pay: "Pay", vault: "Large payout", emergency: "Emergency", close: "Close" }[t]}
            </button>
          ))}
        </div>
        {tab === "pay" && (
          <PayForm
            st={st}
            lower={lower}
            names={record.signerNames}
            local={local}
            disabled={!client || !!busy}
            onPay={(amount, to, ids) => act(`Paid ${ada(amount)} to ${short(to, 8)}`, { action: "pay", recipient: recipient(to), amount }, ids, to)}
          />
        )}
        {tab === "vault" && (
          <AmountTo
            what="Queue a payout"
            hint={`Waits about ${duration(Number(p.delayMs) + VALIDITY.ahead)} after it is queued (the ${duration(Number(p.delayMs))} delay counts from the end of the queueing transaction's validity window), and ${cancelNeeds} signers can cancel it in that time.`}
            needs={p.mVault}
            withAmount
            names={record.signerNames}
            local={local}
            disabled={!client || !!busy || !!pend}
            busyNote={pend ? "Something is already queued." : undefined}
            onGo={(amount, to, ids) =>
              act(`Queued ${ada(amount!)} to ${short(to, 8)}`, { action: "queue", kind: { kind: "payout", recipient: recipient(to), amount: amount! } }, ids)
            }
          />
        )}
        {tab === "emergency" && (
          <div>
            <p>
              Raising the emergency switch stops every direct payment. Large payouts and a close can still be queued and run, and
              the vault delay still applies to them.
            </p>
            {st.emergency ? (
              <p className="muted">The switch is raised.</p>
            ) : (
              <SignAndGo
                label="Raise the emergency switch"
                needs={p.mVault}
                names={record.signerNames}
                local={local}
                disabled={!client || !!busy}
                onGo={(ids) => act("Raised the emergency switch", { action: "raiseEmergency" }, ids)}
              />
            )}
          </div>
        )}
        {tab === "close" && (
          <AmountTo
            what="Queue a close"
            hint={`Sends everything in the treasury to this address after ${duration(Number(p.delayMs))}. ${cancelNeeds} signers can cancel it.`}
            needs={p.mVault}
            names={record.signerNames}
            local={local}
            disabled={!client || !!busy || !!pend}
            busyNote={pend ? "Something is already queued." : undefined}
            onGo={(_, to, ids) => act(`Queued a close to ${short(to, 8)}`, { action: "queue", kind: { kind: "adminClose", recipient: recipient(to) } }, ids)}
          />
        )}
        {busy && <p className="muted">{busy}: sign in your wallet, then wait for the chain…</p>}
        {error && <p className="error">{error}</p>}
        {readError && <p className="muted small">{readError} (retrying every 20 s)</p>}
      </section>

      <section className="card">
        <h3>Signers</h3>
        <table>
          <tbody>
            {record.signerNames.map((nm, i) => (
              <tr key={i}>
                <td>{nm}</td>
                <td className="muted small">{short(st.signers[i], 8)}</td>
                <td>{st.nextIndex[i]} of 1024 keys used</td>
                <td>{local.has(i) ? <span className="badge">on this device</span> : <span className="muted small">elsewhere</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row">
          <button onClick={download}>
            Download backup ({onDevice.length} of {record.signerNames.length} signers)
          </button>
          <span className="muted small">
            It holds the secrets of the signers on this device. Keep it like a seed phrase. Restore only the latest one, and sign from one browser only.
          </span>
        </div>
      </section>

      <Log log={log} />
    </main>
  );
}

function need<T>(client: T | undefined): T {
  if (!client) throw new Error("connect a wallet first");
  return client;
}

function paymentKeyHash(address: string): string | undefined {
  try {
    return resolvePaymentKeyHash(address);
  } catch {
    return undefined;
  }
}

function Bar({ label, used, cap }: { label: string; used: bigint; cap: bigint }) {
  const pct = cap > 0n ? Math.min(100, Number((used * 100n) / cap)) : 100;
  return (
    <div className="bar">
      <div className="row spread small">
        <span>{label}</span>
        <span>
          {ada(used)} of {ada(cap)}
        </span>
      </div>
      <div className="track">
        <div className="fill" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function SignerPicker({ names, local, needs, chosen, setChosen }: { names: string[]; local: Map<number, Keychain>; needs: number; chosen: number[]; setChosen: (c: number[]) => void }) {
  return (
    <div className="signers">
      <span className="small">
        Signed by ({needs} needed):
      </span>
      {names.map((nm, i) => (
        <label key={i} className={local.has(i) ? "" : "muted"} title={local.has(i) ? "" : "This signer's secret is not on this device"}>
          <input
            type="checkbox"
            disabled={!local.has(i)}
            checked={chosen.includes(i)}
            onChange={(e) => setChosen(e.target.checked ? [...chosen, i].sort((a, b) => a - b) : chosen.filter((x) => x !== i))}
          />
          {nm}
        </label>
      ))}
    </div>
  );
}

const firstLocal = (local: Map<number, Keychain>, k: number) => [...local.keys()].sort((a, b) => a - b).slice(0, k);

function SignAndGo({ label, needs, names, local, disabled, onGo }: { label: string; needs: number; names: string[]; local: Map<number, Keychain>; disabled: boolean; onGo: (ids: number[]) => void }) {
  const [chosen, setChosen] = useState<number[]>(() => firstLocal(local, needs));
  return (
    <div>
      <SignerPicker names={names} local={local} needs={needs} chosen={chosen} setChosen={setChosen} />
      <button className="primary" disabled={disabled || chosen.length < needs} onClick={() => onGo(chosen)}>
        {label}
      </button>
    </div>
  );
}

function PayForm({ st, lower, names, local, disabled, onPay }: { st: PqState; lower: number; names: string[]; local: Map<number, Keychain>; disabled: boolean; onPay: (amount: bigint, to: string, ids: number[]) => void }) {
  const [amountText, setAmountText] = useState("");
  const [to, setTo] = useState("");
  let amount: bigint | undefined;
  let problem: string | undefined;
  try {
    if (amountText) amount = parseAda(amountText);
  } catch (e) {
    problem = errorText(e);
  }
  const rule = amount !== undefined && amount > 0n ? payRule(st, amount, lower) : undefined;
  const needs = rule && "sigs" in rule ? rule.sigs : st.policy.t1;
  const [chosen, setChosen] = useState<number[]>(() => firstLocal(local, st.policy.t1));
  useEffect(() => setChosen(firstLocal(local, needs)), [needs, local]);
  if (!problem && rule && "reason" in rule) problem = rule.reason;
  if (!problem && to) problem = addressProblem(to);
  return (
    <div>
      <div className="grid">
        <label>
          Amount (ADA)
          <input value={amountText} onChange={(e) => setAmountText(e.target.value)} inputMode="decimal" placeholder="40" />
        </label>
        <label>
          To
          <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="addr_test1…" />
        </label>
      </div>
      {rule && "sigs" in rule && <p className="muted small">This payment needs {rule.sigs} signature{rule.sigs > 1 ? "s" : ""}.</p>}
      <SignerPicker names={names} local={local} needs={needs} chosen={chosen} setChosen={setChosen} />
      {problem && <p className="error">{problem}</p>}
      <button className="primary" disabled={disabled || !!problem || !amount || !to || chosen.length < needs} onClick={() => onPay(amount!, to.trim().toLowerCase(), chosen)}>
        Pay
      </button>
    </div>
  );
}

function AmountTo({ what, hint, needs, withAmount, names, local, disabled, busyNote, onGo }: { what: string; hint: string; needs: number; withAmount?: boolean; names: string[]; local: Map<number, Keychain>; disabled: boolean; busyNote?: string; onGo: (amount: bigint | undefined, to: string, ids: number[]) => void }) {
  const [amountText, setAmountText] = useState("");
  const [to, setTo] = useState("");
  const [chosen, setChosen] = useState<number[]>(() => firstLocal(local, needs));
  let amount: bigint | undefined;
  let problem: string | undefined;
  try {
    if (withAmount && amountText) amount = parseAda(amountText);
  } catch (e) {
    problem = errorText(e);
  }
  if (!problem && to) problem = addressProblem(to);
  return (
    <div>
      <p className="muted small">{hint}</p>
      <div className="grid">
        {withAmount && (
          <label>
            Amount (ADA)
            <input value={amountText} onChange={(e) => setAmountText(e.target.value)} inputMode="decimal" />
          </label>
        )}
        <label>
          To
          <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="addr_test1…" />
        </label>
      </div>
      <SignerPicker names={names} local={local} needs={needs} chosen={chosen} setChosen={setChosen} />
      {busyNote && <p className="muted">{busyNote}</p>}
      {problem && <p className="error">{problem}</p>}
      <button className="primary" disabled={disabled || !!problem || !to || (withAmount && !amount) || chosen.length < needs} onClick={() => onGo(amount, to.trim().toLowerCase(), chosen)}>
        {what}
      </button>
    </div>
  );
}

function Log({ log }: { log: Activity[] }) {
  if (!log.length) return null;
  return (
    <section className="card">
      <h3>Activity in this browser</h3>
      <ul className="list">
        {log.map((a) => (
          <li key={a.txHash}>
            <span className="muted small">{new Date(a.at).toLocaleString()}</span> {a.what} ·{" "}
            <a href={txLink(a.txHash)} target="_blank" rel="noreferrer">
              {short(a.txHash, 6)}
            </a>
          </li>
        ))}
      </ul>
    </section>
  );
}
