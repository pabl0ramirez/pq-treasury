import { useState, type ReactNode } from "react";

import { txLink } from "./chain";

// The attacks the devnet test sends (devnet/results/pq-treasury-e2e.json).
const ATTACKS: { name: string; what: string; found?: boolean }[] = [
  { name: "Share one payout output", what: "A payout whose output carries no tag, so it could also count for a second payout to the same recipient and the submitter would keep one. Each payout output must now name the wallet input it is paid from.", found: true },
  { name: "Drain through a close", what: "A one-signature payout approval offered beside the wallet's close." },
  { name: "Pay over the allowance", what: "150 ADA with one signature, above the 100 ADA daily limit." },
  { name: "Run a vault payout early", what: "A queued 800 ADA payout executed before its wait is over." },
  { name: "Pay during an emergency", what: "A 10 ADA payment after the switch is raised." },
];

// Transactions the browser test sent through this app, built from the commit
// that added the payout tag, on 11 December 2026 (preprod). Each hash is a real transaction; the explorer link proves it.
const RUN: { what: string; detail: string; hash: string }[] = [
  { what: "Created", detail: "Three signers, 200 tADA. The last of four creation transactions", hash: "b3183867619c045590161b8498711b5f28c098e6fe5873230ba155ab9f14220d" },
  { what: "Paid 10 tADA", detail: "One signature, inside the daily allowance", hash: "d7679e2797963029caa8418f6a3a710dbe4788994f2c974e1e97b14a6076c6dc" },
  { what: "Queued 50 tADA", detail: "Two signatures, into the vault", hash: "94094dec6a28eac611d8c7f9f0fa41fe44d5a2478823f15f01db431b63fd3b8c" },
  { what: "Paid out the 50", detail: "After the delay, no new signer approval needed", hash: "49c48ea13efe593a1ac9ac39805798ae65718984fa0da103c8e0473a4e90002e" },
  { what: "Emergency switch raised", detail: "Two signatures, direct payments off", hash: "9eafd33fe9405be0151813742a7a45956a066bce2adf3b2e43e1252ab5dd7bf0" },
  { what: "Close queued", detail: "Two signatures, waits out the delay", hash: "8b1688e0616f3d24201d5dc0516236217085f2ff0519240d8ec75d17f8e130b2" },
  { what: "Closed", detail: "The remaining 140 tADA returned, the wallet token burned", hash: "1056b7a0a41f84b11e4106c5193c6d23903646661f3158ed54db4b2e7dfac827" },
];

const REPO = "https://github.com/pabl0ramirez/pq-treasury";

type Scene = "pay" | "large" | "cancel" | "emergency" | "stolen";

const SCENES: { id: Scene; label: string }[] = [
  { id: "pay", label: "Pay a bill" },
  { id: "large", label: "A large payout" },
  { id: "cancel", label: "Stop it" },
  { id: "emergency", label: "Emergency" },
  { id: "stolen", label: "A stolen key" },
];

function Step({ n, children, state }: { n: string; children: ReactNode; state?: "ok" | "wait" | "no" }) {
  return (
    <li className={`ex-step ${state ?? ""}`}>
      <span className="ex-n">{n}</span>
      <span>{children}</span>
    </li>
  );
}

function Example() {
  const [scene, setScene] = useState<Scene>("pay");
  return (
    <div className="example">
      <div className="ex-switch" role="tablist" aria-label="Example scenes">
        {SCENES.map((s) => (
          <button key={s.id} role="tab" aria-selected={scene === s.id} className={scene === s.id ? "on" : ""} onClick={() => setScene(s.id)}>
            {s.label}
          </button>
        ))}
      </div>
      <div className="ex-card">
        <div className="ex-head">
          <span className="chip">Example</span>
          <span>Riverside Builders Fund · 3 signers</span>
          <span className="spacer" />
          <span className="faint">Nothing here is sent to Cardano</span>
        </div>
        <div className="ex-body">
          <div className="ex-policy">
            <div className="ex-balance">
              <span className="faint">In the treasury</span>
              <b>{scene === "pay" ? "11,940" : "12,000"} ADA</b>
            </div>
            <table>
              <tbody>
                <tr><td>1 signature</td><td>up to 100 ADA a day</td></tr>
                <tr><td>2 signatures</td><td>up to 500 ADA a day</td></tr>
                <tr><td>2 signatures</td><td>anything larger, after a 10 minute wait</td></tr>
                <tr><td>2 signatures</td><td>cancel a waiting payout</td></tr>
              </tbody>
            </table>
            <p className="faint small">Signers are the Treasurer, the Controller and a Board member. The amounts are the treasury's own policy, set when it is created.</p>
          </div>
          <div className="ex-story">
            {scene === "pay" && (
              <>
                <h4>The Treasurer pays a 60 ADA invoice.</h4>
                <ol>
                  <Step n="1">Enters the supplier's address and 60 ADA.</Step>
                  <Step n="2">Signs once with a one-time key.</Step>
                  <Step n="3" state="ok">Paid as soon as the transaction lands. 40 ADA of today's allowance is left.</Step>
                </ol>
              </>
            )}
            {scene === "large" && (
              <>
                <h4>A 2,000 ADA grant is approved.</h4>
                <ol>
                  <Step n="1">The Treasurer and the Controller each sign.</Step>
                  <Step n="2" state="wait">The payout waits in the vault for 10 minutes. Everyone can see it on chain.</Step>
                  <Step n="3" state="ok">After the wait the Treasurer sends it. No new signer approval is needed.</Step>
                </ol>
              </>
            )}
            {scene === "cancel" && (
              <>
                <h4>The grant address was wrong.</h4>
                <ol>
                  <Step n="1" state="wait">2,000 ADA is waiting in the vault, 6 minutes to go.</Step>
                  <Step n="2">The Controller and the Board member sign a cancel.</Step>
                  <Step n="3" state="ok">The payout is gone. The 2,000 ADA never left the treasury.</Step>
                </ol>
              </>
            )}
            {scene === "emergency" && (
              <>
                <h4>Something looks wrong.</h4>
                <ol>
                  <Step n="1">Two signers raise the emergency switch.</Step>
                  <Step n="2" state="no">Direct payments are refused, whatever the amount.</Step>
                  <Step n="3" state="wait">Anything that must still go out takes the vault, with its wait and its cancel.</Step>
                </ol>
              </>
            )}
            {scene === "stolen" && (
              <>
                <h4>A thief has the Treasurer's laptop.</h4>
                <ol>
                  <Step n="1">They hold the wallet key and the Treasurer's one-time keys.</Step>
                  <Step n="2" state="no">They try to send 12,000 ADA. The contract refuses it, over the allowance.</Step>
                  <Step n="3" state="wait">The most they can take is 100 ADA today, on chain for everyone to see. The other two raise the emergency switch.</Step>
                </ol>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export function Landing({ app }: { app: ReactNode }) {
  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: "smooth" });
  return (
    <div className="landing">
      <section className="hero-x">
        <div className="wrap">
          <div className="pills">
            <span className="pill"><i className="dot" />Live on Cardano preprod</span>
            <span className="pill">Built on IOG's contracts-library</span>
            <span className="pill">Open source</span>
          </div>
          <h1>One stolen key can't empty your treasury.</h1>
          <p className="lede">
            Small payments go out the same day. Large ones wait where the other signers can stop them. Every signer's approval is a
            hash-based one-time signature, so breaking Ed25519, the signature behind every Cardano key today, is not enough
            to move the money.
          </p>
          <div className="cta">
            <button className="solid" onClick={() => go("app")}>Open the app</button>
            <button className="ghost" onClick={() => go("receipts")}>See it on chain</button>
          </div>
          <p className="fine">
            When the vault needs two or more signers, as in the example. <b>Testnet only. The contracts are not audited.</b>
          </p>
          <Example />
        </div>
      </section>

      <section className="band light">
        <div className="wrap">
          <p className="eyebrow">What a thief needs</p>
          <h2>Every payout needs two kinds of key.</h2>
          <p className="sub">
            The treasury's wallet key, and one-time signatures from its signers. The policy decides how many signatures and
            how much. Here is what each loss costs with the example's policy, and one setting to avoid.
          </p>
          <div className="loss">
            <div className="row-h"><span>They have</span><span>They can move</span></div>
            <div><span>The wallet key alone</span><b className="good">Nothing</b></div>
            <div><span>One signer's keys alone</span><b className="good">Nothing</b></div>
            <div><span>A quantum computer that breaks every Ed25519 key</span><b className="good">Nothing. The one-time signatures rest on the hash function, not on Ed25519</b></div>
            <div><span>The wallet key and one signer</span><b className="warn">Up to 100 ADA a day, until the switch is raised</b></div>
            <div><span>A vault threshold of 1, and one signer's keys</span><b className="bad">A close of the whole treasury that the others cannot cancel. Choose 2 or more</b></div>
            <div><span>The wallet key and two signers</span><b className="bad">What the policy allows two signers. Choose the thresholds for the keys you could lose together</b></div>
          </div>
        </div>
      </section>

      <section className="band" id="receipts">
        <div className="wrap two">
          <div>
            <p className="eyebrow">Seen on preprod</p>
            <h2>Every step is a real transaction.</h2>
            <p className="sub">
              On 11 December 2026 our browser test drove this app, with the payout tag in place, using a test wallet. It
              created a treasury, used every tier, raised the emergency switch and closed it. Click any step to open it in the explorer.
            </p>
            <p className="sub">
              A demo treasury holding 300 tADA, made on 11 December, is listed in the{" "}
              <a href={`${REPO}#live-on-preprod`} target="_blank" rel="noreferrer">README</a>.
            </p>
          </div>
          <ol className="timeline">
            {RUN.map((r) => (
              <li key={r.hash}>
                <a href={txLink(r.hash)} target="_blank" rel="noreferrer">
                  <span className="t-what">{r.what}</span>
                  <span className="t-detail">{r.detail}</span>
                  <code>{r.hash.slice(0, 10)}…{r.hash.slice(-6)}</code>
                </a>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section className="band light" id="attacks">
        <div className="wrap">
          <p className="eyebrow">Tried and refused</p>
          <h2>Five attacks, sent as real transactions.</h2>
          <p className="sub">
            Our devnet test builds each one with valid keys and sends it. The contract refuses all five. We found the
            first in our own review on 11 December 2026 and fixed it the same day.
          </p>
          <div className="attacks">
            {ATTACKS.map((a) => (
              <div className="attack" key={a.name}>
                <div className="attack-head">
                  <span className="attack-name">{a.name}</span>
                  {a.found && <span className="attack-found">found and fixed</span>}
                </div>
                <p>{a.what}</p>
                <code>script evaluation failed</code>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="band light">
        <div className="wrap">
          <p className="eyebrow">Who it is for</p>
          <h2>Built for everyone around the money.</h2>
          <p className="sub">
            Cardano's treasury now pays projects that hold the money for months. Here the limits on that
            money are in the contract, so the daily cap, the wait before a large payout and the chance to
            cancel it bind whoever asks, and anyone can check them on chain.
          </p>
          <div className="cols">
            <div>
              <h3>Treasurers</h3>
              <p>Pay the everyday bills alone, inside a daily limit, without waking the board.</p>
            </div>
            <div>
              <h3>Signers</h3>
              <p>Approve large payouts from a browser, and cancel any you did not expect while they wait.</p>
            </div>
            <div>
              <h3>The community</h3>
              <p>A grant fund or a DAO reserve. Every payout, every wait and every cancel is public on chain.</p>
            </div>
          </div>
        </div>
      </section>

      <section className="band">
        <div className="wrap two">
          <div>
            <p className="eyebrow">Under the hood</p>
            <h2>Why a quantum computer does not help.</h2>
            <p className="sub">
              Shor's algorithm breaks Ed25519. It does not break hash functions. Each approval here is a Winternitz one-time
              signature over BLAKE2b-256, checked by the contract itself.
            </p>
          </div>
          <ul className="facts">
            <li><b>1,024</b><span>one-time keys per signer, behind one Merkle root</span></li>
            <li><b>Never twice</b><span>the chain keeps each signer's next key and refuses any below it</span></li>
            <li><b>3,619 bytes</b><span>a one-signature payment on our devnet, with reference scripts, against the ledger's 16,384</span></li>
            <li><b>Two scripts</b><span>IOG's smart wallet holds the funds, our validator approves every payout and close</span></li>
          </ul>
        </div>
      </section>

      <section className="band light">
        <div className="wrap">
          <p className="eyebrow">What it protects, and where it stops</p>
          <h2>Stated plainly.</h2>
          <ul className="limits">
            <li>Testnet software. It has not been audited, and the app refuses mainnet.</li>
            <li>This demo keeps each signer's keys in the browser, and its backup file is not encrypted. A real deployment keeps each signer's keys on that signer's own device.</li>
            <li>Signers who together meet a threshold can do what that threshold allows. The protection is in choosing thresholds and limits well.</li>
            <li>Each signer has 1,024 one-time keys. Rotating them is in the contract and the library, not yet in the app.</li>
            <li>A signed transaction fits five signatures at most, so keep the vault threshold at four or fewer.</li>
          </ul>
          <p className="sub">
            The full protocol and its invariants are in the{" "}
            <a href={`${REPO}/blob/main/spec/pq_treasury.md`} target="_blank" rel="noreferrer">specification</a>.
          </p>
        </div>
      </section>

      <section className="band app-band" id="app">
        <div className="wrap">
          <p className="eyebrow">Try it</p>
          <h2>Make a treasury on preprod.</h2>
          <p className="sub">
            Connect Lace or Eternl set to preprod, with test ADA from the{" "}
            <a href="https://docs.cardano.org/cardano-testnets/tools/faucet" target="_blank" rel="noreferrer">faucet</a>.
            Creating one takes four transactions and about a minute.
          </p>
          {app}
        </div>
      </section>

      <footer className="foot">
        <div className="wrap">
          <span>PQ Treasury · Matrix CR Studio · Cardano DevX hackathon 2026</span>
          <span className="spacer" />
          <a href={REPO} target="_blank" rel="noreferrer">Source code</a>
          <a href={`${REPO}/blob/main/spec/pq_treasury.md`} target="_blank" rel="noreferrer">Specification</a>
        </div>
      </footer>
    </div>
  );
}
