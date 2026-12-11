import type { BrowserWallet } from "@meshsdk/core";
import type { TreasuryRecord } from "pq-treasury-off-chain/pq";
import { useEffect, useState } from "react";

import { addressLink, connect, installedWallets, NETWORK, provider, providerName, type InstalledWallet } from "./chain";
import { CreateTreasury } from "./Create";
import { ada, errorText, short } from "./format";
import { Landing } from "./Landing";
import { forgetRecord, listRecords, recordId, restoreBackup, treasuryTitle } from "./store";
import { TreasuryView } from "./Treasury";

export interface Session {
  wallet: BrowserWallet;
  name: string;
  address: string;
}

export function App() {
  const [wallets] = useState<InstalledWallet[]>(installedWallets);
  const [session, setSession] = useState<Session>();
  const [balance, setBalance] = useState<bigint>();
  const [records, setRecords] = useState<TreasuryRecord[]>(listRecords);
  const [open, setOpen] = useState<string | "new">();
  const [error, setError] = useState<string>();

  const refreshBalance = async (s = session) => {
    if (!s) return;
    try {
      const us = await provider.fetchAddressUTxOs(s.address);
      setBalance(us.flatMap((u) => u.output.amount).filter((a) => a.unit === "lovelace").reduce((t, a) => t + BigInt(a.quantity), 0n));
    } catch {
      setBalance(undefined);
    }
  };
  useEffect(() => {
    void refreshBalance();
  }, [session]);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [open]);

  const onConnect = async (id: string) => {
    setError(undefined);
    try {
      const wallet = await connect(id);
      const address = await wallet.getChangeAddress();
      setSession({ wallet, name: wallets.find((w) => w.id === id)?.name ?? id, address });
    } catch (e) {
      setError(errorText(e));
    }
  };

  const onImport = async (file: File) => {
    setError(undefined);
    try {
      const r = restoreBackup(await file.text());
      setRecords(listRecords());
      setOpen(recordId(r));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const current = records.find((r) => recordId(r) === open);
  const home = !current && !(open === "new" && session);

  const header = (
      <header className={home ? "top on-dark" : "top"}>
        <button className="brand" onClick={() => setOpen(undefined)}>
          <span className="mark" aria-hidden="true" />
          PQ Treasury
        </button>
        <span className="badge">{NETWORK} testnet</span>
        <span className="spacer" />
        {session ? (
          <span className="wallet">
            <a href={addressLink(session.address)} target="_blank" rel="noreferrer">
              {session.name} · {short(session.address, 8)}
            </a>
            {balance !== undefined && <span className="muted"> · {ada(balance)}</span>}
          </span>
        ) : wallets.length ? (
          <span className="connect">
            {wallets.map((w) => (
              <button key={w.id} onClick={() => onConnect(w.id)}>
                <img src={w.icon} alt="" width={16} height={16} /> Connect {w.name}
              </button>
            ))}
          </span>
        ) : (
          <span className="muted">No Cardano wallet found in this browser (Lace, Eternl, …)</span>
        )}
      </header>
  );

  const errorBox = error && <p className="error">{error}</p>;

  if (home) {
    return (
      <>
        <div className="top-wrap">{header}</div>
        {errorBox && <div className="wrap">{errorBox}</div>}
        <Landing app={treasuriesCard()} />
      </>
    );
  }

  return (
    <div className="page">
      {header}
      {errorBox}

      {open === "new" && session ? (
        <CreateTreasury
          session={session}
          onCreated={(r) => {
            setRecords(listRecords());
            setOpen(recordId(r));
            void refreshBalance();
          }}
          onCancel={() => setOpen(undefined)}
        />
      ) : current ? (
        <TreasuryView key={recordId(current)} record={current} session={session} onChanged={() => void refreshBalance()} />
      ) : null}
    </div>
  );

  function treasuriesCard() {
    return (
      <section className="card">
        <h2>Your treasuries</h2>
        {records.length === 0 && <p className="muted">None in this browser yet.</p>}
        <ul className="list">
          {records.map((r) => (
            <li key={recordId(r)}>
              <button className="link" onClick={() => setOpen(recordId(r))}>
                {treasuryTitle(r)} · {r.signerNames.length} signers · created{" "}
                {short(r.createdTx, 6)}
              </button>
              <button
                className="quiet"
                onClick={() => {
                  if (confirm("Forget this treasury in this browser? Its signers' secrets stay stored; keep a backup.")) {
                    forgetRecord(recordId(r));
                    setRecords(listRecords());
                  }
                }}
              >
                forget
              </button>
            </li>
          ))}
        </ul>
        <div className="row">
          <button className="primary" disabled={!session} onClick={() => setOpen("new")} title={session ? "" : "Connect a wallet first"}>
            Create a treasury
          </button>
          <label className="button">
            Import a backup
            <input type="file" accept="application/json" hidden onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void onImport(f);
              }}
            />
          </label>
        </div>
        {!session && <p className="muted">Connect a {NETWORK} wallet at the top of the page to create one.</p>}
        <p className="muted small">Chain data from {providerName}.</p>
      </section>
    );
  }
}
