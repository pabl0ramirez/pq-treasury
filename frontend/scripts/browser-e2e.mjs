// The app, driven end to end in a real browser on preprod.
//
// A CIP-30 wallet is injected into the page (window.cardano.pqtest). Its
// calls go to a Mesh wallet in this process, built from MNEMONIC (read from
// off-chain/.env.local), so the app runs the same code path as with Lace or
// Eternl: Mesh's BrowserWallet, the wallet's own signing, Koios for chain
// data. It creates a treasury, pays, queues and runs a vault payout, raises
// the emergency switch, and closes the treasury, saving a screenshot at each
// step.
//
//   npm run build && npx vite preview --port 4173 &
//   CHROME=/usr/bin/google-chrome node scripts/browser-e2e.mjs
//
// Needs: playwright-core (dev dependency), a local Chrome, and a test wallet
// with about 300 preprod ADA.
import { existsSync, mkdirSync, readFileSync } from "node:fs";

import { KoiosProvider, MeshWallet, serializeData } from "@meshsdk/core";
import { chromium } from "playwright-core";

const APP = process.env.APP_URL ?? "http://127.0.0.1:4173/";
const OUT = process.env.OUT_DIR ?? "e2e-shots";
const envFile = "../off-chain/.env.local";
const mnemonic = (process.env.MNEMONIC ?? (existsSync(envFile) ? readFileSync(envFile, "utf8").match(/^MNEMONIC=(.*)$/m)?.[1] : "") ?? "").trim();
if (!mnemonic) throw new Error("set MNEMONIC, or put it in off-chain/.env.local");

const provider = new KoiosProvider("preprod");
const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words: mnemonic.split(/\s+/) } });
await wallet.init();
const address = await wallet.getChangeAddress();
console.log("test wallet", address);

// CIP-30, answered by the Mesh wallet.
const cip30 = {
  getNetworkId: () => wallet.getNetworkId(),
  getUtxos: () => wallet.getUtxosHex(),
  getCollateral: () => wallet.getCollateralHex(),
  // A lovelace-only Value is a CBOR unsigned integer.
  getBalance: async () => serializeData(BigInt((await wallet.getBalance()).find((a) => a.unit === "lovelace")?.quantity ?? "0"), "Mesh"),
  getUsedAddresses: () => wallet.getUsedAddressesHex(),
  getUnusedAddresses: () => wallet.getUnusedAddressesHex(),
  getChangeAddress: () => wallet.getChangeAddressHex(),
  getRewardAddresses: () => wallet.getRewardAddressesHex(),
  getExtensions: async () => [],
  signTx: (tx, partial) => wallet.signTx(tx, partial, false),
  signData: (addr, payload) => wallet.signData(payload, addr),
  submitTx: (tx) => wallet.submitTx(tx),
};

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? "/usr/bin/google-chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
// E2E_DEBUG=1 prints each wallet call by name (never its arguments) and the
// page's console warnings and errors.
const debug = !!process.env.E2E_DEBUG;
if (debug)
  page.on("response", async (r) => {
    if (r.status() < 400) return;
    const body = await r.text().catch(() => "");
    console.log(`\n  [http ${r.status()}] ${r.request().method()} ${r.url().slice(0, 200)} ${body.slice(0, 3000)}`);
  });
if (debug) page.on("console", (m) => ["error", "warning"].includes(m.type()) && console.log(`\n  [page ${m.type()}] ${m.text().slice(0, 3000)}`));
await page.exposeFunction("__cip30", async (method, args) => {
  const t = Date.now();
  try {
    return await cip30[method](...args);
  } catch (e) {
    if (debug) console.log(`\n  [wallet] ${method} failed: ${String(e?.message ?? e).slice(0, 300)}`);
    throw e;
  } finally {
    if (debug) console.log(`\n  [wallet] ${method} ${Date.now() - t} ms`);
  }
});
await page.addInitScript(() => {
  const call = (m) => (...a) => window.__cip30(m, a);
  const api = Object.fromEntries(
    ["getNetworkId", "getUtxos", "getCollateral", "getBalance", "getUsedAddresses", "getUnusedAddresses", "getChangeAddress", "getRewardAddresses", "getExtensions", "signTx", "signData", "submitTx"].map((m) => [m, call(m)]),
  );
  api.experimental = { getCollateral: call("getCollateral") };
  window.cardano = {
    pqtest: {
      name: "Test wallet",
      icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ccircle cx='8' cy='8' r='7' fill='%231f5fbf'/%3E%3C/svg%3E",
      apiVersion: "1",
      supportedExtensions: [],
      enable: async () => api,
      isEnabled: async () => true,
    },
  };
});

let n = 0;
const shot = async (name) => page.screenshot({ path: `${OUT}/${String(++n).padStart(2, "0")}-${name}.png`, fullPage: true });
const step = async (name, f) => {
  const t = Date.now();
  process.stdout.write(`${name} … `);
  try {
    await f();
  } catch (e) {
    console.log("FAILED");
    await shot(`failed-${name.replace(/\W+/g, "-").toLowerCase()}`).catch(() => {});
    throw e;
  }
  console.log(`${Math.round((Date.now() - t) / 1000)} s`);
  await shot(name.replace(/\W+/g, "-").toLowerCase());
};
const noError = async () => {
  const e = await page.locator(".error").allTextContents();
  if (e.length) throw new Error(`the app shows an error: ${e.join(" | ")}`);
};
const waitActivity = async (count) => page.waitForFunction((c) => document.querySelectorAll(".list li").length >= c, count, { timeout: 600_000 });
const waitReady = async () => page.getByText("Ready. Anyone can run it now.").waitFor({ timeout: 600_000 });
const tab = (name) => page.locator(".tabs button").getByText(name, { exact: true }).click();

await page.goto(APP, { waitUntil: "load" });
await step("home", async () => page.getByText("Connect Test wallet").waitFor());
await step("connect", async () => {
  await page.getByText("Connect Test wallet").click();
  await page.locator(".wallet").waitFor();
});
await step("create treasury", async () => {
  await page.getByText("Create a treasury").click();
  await page.locator("label", { hasText: "Vault delay" }).locator("input").fill("1");
  await page.locator("label", { hasText: "First deposit" }).locator("input").fill("200");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.locator(".treasury .big").waitFor({ timeout: 900_000 });
  await noError();
});
await step("pay 10 ADA with one signature", async () => {
  await tab("Pay");
  await page.getByPlaceholder("40").fill("10");
  await page.getByPlaceholder("addr_test1…").fill(address);
  await page.locator("button.primary", { hasText: /^Pay$/ }).click();
  await waitActivity(1);
  await noError();
});
await step("queue a 50 ADA vault payout", async () => {
  await tab("Large payout");
  const form = page.locator(".card").filter({ has: page.getByRole("button", { name: "Queue a payout" }) });
  await form.locator("label", { hasText: "Amount" }).locator("input").fill("50");
  await form.getByPlaceholder("addr_test1…").fill(address);
  await form.getByRole("button", { name: "Queue a payout" }).click();
  await page.getByText("Queued in the vault").waitFor({ timeout: 600_000 });
  await noError();
});
await step("run the payout after the delay", async () => {
  await waitReady();
  await page.getByRole("button", { name: "Run it" }).click();
  await waitActivity(3);
  await noError();
});
await step("raise the emergency switch", async () => {
  await tab("Emergency");
  await page.getByRole("button", { name: "Raise the emergency switch" }).click();
  await page.getByText("Emergency: direct payments off").waitFor({ timeout: 600_000 });
  await noError();
});
await step("payments refused in an emergency", async () => {
  await tab("Pay");
  await page.getByPlaceholder("40").fill("5");
  await page.getByText("Direct payments are off while the emergency switch is raised.").waitFor();
});
await step("queue the close", async () => {
  await page.getByPlaceholder("40").fill("");
  await tab("Close");
  const form = page.locator(".card").filter({ has: page.getByRole("button", { name: "Queue a close" }) });
  await form.getByPlaceholder("addr_test1…").fill(address);
  await form.getByRole("button", { name: "Queue a close" }).click();
  await page.getByText("Close the treasury").waitFor({ timeout: 600_000 });
  await noError();
});
await step("run the close after the delay", async () => {
  await waitReady();
  await page.getByRole("button", { name: "Run it" }).click();
  await page.getByText("This treasury is not on chain any more").waitFor({ timeout: 600_000 });
});

console.log(errors.length ? `page errors: ${errors.join(" | ")}` : "no page errors");
await browser.close();
