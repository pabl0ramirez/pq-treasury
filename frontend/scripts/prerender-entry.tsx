// Build-time render of the landing page, so search engines, AI crawlers and
// link previews read the same text a visitor sees. The browser app replaces
// this markup when it starts (createRoot in src/main.tsx), so nothing here
// runs in the browser.
import { renderToStaticMarkup } from "react-dom/server";

import { Landing } from "../src/Landing";

const NETWORK = import.meta.env.VITE_NETWORK ?? "preprod";

export function render(): string {
  return renderToStaticMarkup(
    <>
      <div className="top-wrap">
        <header className="top on-dark">
          <a className="brand" href="/" style={{ textDecoration: "none" }}>
            <span className="mark" aria-hidden="true" />
            PQ Treasury
          </a>
          <span className="badge">{NETWORK} testnet</span>
        </header>
      </div>
      <Landing app={<p className="muted">The app loads here. It needs JavaScript and a Cardano wallet set to {NETWORK}.</p>} />
    </>,
  );
}
