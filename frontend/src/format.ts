const LOVELACE = 1_000_000n;

/** "1,234.5 ADA" from lovelace. */
export function ada(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const v = neg ? -lovelace : lovelace;
  const whole = (v / LOVELACE).toLocaleString("en-US");
  const frac = (v % LOVELACE).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""} ADA`;
}

/** Lovelace from an ADA amount typed by a person; throws on anything else. */
export function parseAda(text: string): bigint {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error(`"${text}" is not an ADA amount`);
  const [w, f = ""] = t.split(".");
  return BigInt(w) * LOVELACE + BigInt(f.padEnd(6, "0"));
}

export function short(s: string, keep = 10): string {
  return s.length <= keep * 2 + 1 ? s : `${s.slice(0, keep)}…${s.slice(-6)}`;
}

/** "2 h 5 min", "45 s". */
export function duration(ms: number): string {
  if (ms <= 0) return "now";
  const s = Math.ceil(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const parts = [d && `${d} d`, h && `${h} h`, m && `${m} min`, !d && !h && r && `${r} s`].filter(Boolean);
  return parts.slice(0, 2).join(" ");
}

export function errorText(e: unknown): string {
  // The full error goes to the console for whoever is debugging; the page gets one line.
  console.error(e);
  const line = (m: string) => {
    const l = m.split("\n").find((x) => x.trim()) ?? m;
    return l.length > 400 ? l.slice(0, 400) + "…" : l;
  };
  if (e instanceof Error) {
    // A wrapped error keeps the useful part (the ledger's reason) in its cause.
    const parts = [e.message || e.name];
    for (let c = e.cause, n = 0; c && n < 4; c = c instanceof Error ? c.cause : undefined, n++) {
      parts.push(c instanceof Error ? c.message : typeof c === "string" ? c : JSON.stringify(c));
    }
    return line(parts.filter(Boolean).join(": "));
  }
  if (typeof e === "string") return line(e);
  // Some libraries throw plain objects or values that are not Errors.
  try {
    const props = e && typeof e === "object" ? Object.getOwnPropertyNames(e) : [];
    const shown = props.length ? JSON.stringify(e, props) : JSON.stringify(e);
    const kind = e && typeof e === "object" ? (e as object).constructor?.name : typeof e;
    return line(`${kind && kind !== "Object" ? kind + " " : ""}${shown && shown !== "{}" ? shown : String(e)}`);
  } catch {
    return line(String(e));
  }
}
