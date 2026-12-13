import { describe, expect, it } from "vitest";

import type { TxBuilder } from "@meshsdk/core";

import { hasBundledBlueprint } from "../contract.js";
import { refusedAsEarly, refusedForWithdrawal, submitterUnreachable, tokenNameHex, TreasuryClient, type TreasuryRecord, unseenAccount, withdrawalRetry } from "./client.js";

// The refusal text a preprod node gave through Koios's submittx, 2026-12-10,
// for a transaction whose lower bound was ahead of that node's slot.
const early =
  '{"contents":{"contents":{"contents":{"era":"ShelleyBasedEraConway","error":["ConwayUtxowFailure (UtxoFailure (OutsideValidityIntervalUTxO (ValidityInterval {invalidBefore = SJust (SlotNo 141251181), invalidHereafter = SJust (SlotNo 141251361)}) (SlotNo 141251129)))"],"kind":"ShelleyTxValidationError"}}}}';
const late = early.replace("(SlotNo 141251129)))", "(SlotNo 141251400)))");

describe("refusedAsEarly", () => {
  it("is true when the node has not reached the lower bound, through the error's causes", () => {
    const err = new Error("the ledger refused the transaction", { cause: { response: { data: early } } });
    expect(refusedAsEarly(err)).toBe(true);
    expect(refusedAsEarly(early)).toBe(true);
  });

  it("is false once the upper bound has passed: resending cannot help", () => {
    expect(refusedAsEarly(new Error("refused", { cause: late }))).toBe(false);
  });

  it("is false for any other refusal", () => {
    expect(refusedAsEarly(new Error("BadInputsUTxO"))).toBe(false);
    expect(refusedAsEarly(undefined)).toBe(false);
    expect(refusedAsEarly({})).toBe(false);
  });
});

describe("tokenNameHex", () => {
  const bytes = (hex: string) => Buffer.from(hex, "hex");

  it("keeps a short name as its UTF-8 bytes", () => {
    expect(bytes(tokenNameHex("PQ Treasury demo")).toString("utf8")).toBe("PQ Treasury demo");
  });

  it("cuts a long name to 32 bytes", () => {
    expect(bytes(tokenNameHex("x".repeat(40))).length).toBe(32);
  });

  it("never splits a character: 11 three-byte characters keep 10 (30 bytes)", () => {
    const hex = tokenNameHex("€".repeat(11));
    expect(bytes(hex).length).toBe(30);
    expect(bytes(hex).toString("utf8")).toBe("€".repeat(10));
  });

  it("refuses an empty name", () => {
    expect(() => tokenNameHex("")).toThrow();
  });
});

describe("submitterUnreachable", () => {
  it("is true for the connection error and false for ledger refusals", () => {
    const cause = '{"data":{"contents":{"contents":"Network.Socket.connect: <socket: 14>: does not exist (No such file or directory)","tag":"TxCmdTxSubmitConnectionError"},"tag":"TxSubmitFail"},"status":400}';
    expect(submitterUnreachable(new Error("the ledger refused the transaction", { cause }))).toBe(true);
    expect(submitterUnreachable(new Error("BadInputsUTxO"))).toBe(false);
    expect(submitterUnreachable(undefined)).toBe(false);
  });
});

describe("unseenAccount (second review, rounds nine and ten)", () => {
  it("reads only an HTTP 404 as an account never seen", () => {
    expect(unseenAccount({ status: 404, data: "Not Found" })).toBe(true);
    expect(unseenAccount(JSON.stringify({ data: { message: "not found" }, headers: {}, status: 404 }))).toBe(true);
    expect(unseenAccount(new Error(JSON.stringify({ data: "", headers: {}, status: 404 })))).toBe(true);
  });
  it("does not read a timeout, a server error or a stray 404 in the text as a balance of 0", () => {
    expect(unseenAccount(new Error("timeout of 30000ms exceeded"))).toBe(false);
    expect(unseenAccount({ status: 502, data: "Bad Gateway" })).toBe(false);
    expect(unseenAccount(JSON.stringify({ data: "rate limited", headers: { "content-length": "404" }, status: 429 }))).toBe(false);
    expect(unseenAccount(JSON.stringify({ data: "upstream server not found", headers: {}, status: 503 }))).toBe(false);
    expect(unseenAccount(new TypeError("Cannot read properties of undefined (reading 'delegated_pool')"))).toBe(false);
  });
});

describe("refusedForWithdrawal (second review, round ten)", () => {
  it("is true for the ledger's refusal of a withdrawal that is not the whole balance", () => {
    expect(refusedForWithdrawal(new Error('{"error":["ConwayCertsFailure (WithdrawalsNotInRewardsCERTS (fromList [(RewardAccount Testnet (ScriptHashObj x),Coin 0)]))"]}'))).toBe(true);
  });
  it("is false for other refusals, which a resend cannot cure", () => {
    expect(refusedForWithdrawal(new Error("ConwayUtxowFailure (UtxoFailure (ValueNotConservedUTxO ...))"))).toBe(false);
  });
});

describe("withdrawalRetry (second review, rounds ten and eleven)", () => {
  const refused = () => new Error('{"error":["ConwayCertsFailure (WithdrawalsNotInRewardsCERTS (fromList []))"]}');

  it("sends the same signed body again after a refused withdrawal, with the state read afresh", async () => {
    const sigs = ["sig-a", "sig-b"];
    let rewards = 0n;
    const sent: { sigs: string[]; rewards: bigint }[] = [];
    const out = await withdrawalRetry(
      5,
      0,
      async () => {
        sent.push({ sigs, rewards });
        if (sent.length < 3) throw refused();
        return "landed";
      },
      async () => {
        rewards += 500n;
      },
    );
    expect(out).toBe("landed");
    expect(sent.map((x) => x.rewards)).toEqual([0n, 500n, 1000n]);
    expect(sent.every((x) => x.sigs === sigs)).toBe(true);
  });

  it("sends once when the attempt count is zero, negative or not a number", async () => {
    for (const attempts of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      let n = 0;
      await expect(
        withdrawalRetry(attempts, 0, async () => {
          n++;
          throw refused();
        }, async () => {}),
      ).rejects.toThrow(/WithdrawalsNotInRewards/);
      expect(n).toBe(1);
    }
  });

  it("throws any other refusal at once", async () => {
    let n = 0;
    await expect(
      withdrawalRetry(5, 0, async () => {
        n++;
        throw new Error("BadInputsUTxO");
      }, async () => {}),
    ).rejects.toThrow(/BadInputsUTxO/);
    expect(n).toBe(1);
  });

  it("counts a failed re-read as an attempt and gives up after the last", async () => {
    let sends = 0;
    let reads = 0;
    await expect(
      withdrawalRetry(3, 0, async () => {
        sends++;
        throw refused();
      }, async () => {
        reads++;
        if (reads === 1) throw new Error("provider down");
      }),
    ).rejects.toThrow(/WithdrawalsNotInRewards/);
    expect(reads).toBe(2);
    expect(sends).toBe(2);
  });
});

(hasBundledBlueprint() ? describe : describe.skip)("TreasuryClient.rewards (second review, round nine)", () => {
  const rec = {
    treasury: {
      seed: { txHash: "11".repeat(32), outputIndex: 0 },
      settingsPolicy: "22".repeat(28),
      settingsTokenName: "",
      walletTokenName: "74",
      networkId: 0,
    },
  } as unknown as TreasuryRecord;
  const client = (fetchAccountInfo?: (a: string) => Promise<{ rewards: string }>) =>
    new TreasuryClient({
      builder: { provider: { fetchUTxOs: async () => [], fetchAddressUTxOs: async () => [], fetchAccountInfo } } as unknown as TxBuilder,
      network: "preprod",
      networkId: 0,
    });

  it("returns the balance the provider reports for the script's reward address", async () => {
    let asked = "";
    const c = client(async (a) => ((asked = a), { rewards: "500000000" }));
    expect(await c.rewards(rec)).toBe(500_000_000n);
    expect(asked).toMatch(/^stake_test1/);
  });
  it("reads an account the provider has never seen as 0", async () => {
    expect(await client(async () => Promise.reject({ status: 404 })).rewards(rec)).toBe(0n);
  });
  it("fails, rather than guessing 0, when the answer has no balance field", async () => {
    await expect(client(async () => ({}) as { rewards: string }).rewards(rec)).rejects.toThrow(/without a reward balance/);
  });
  it("fails, rather than guessing 0, when the provider cannot say", async () => {
    await expect(client(async () => Promise.reject(new Error("socket hang up"))).rewards(rec)).rejects.toThrow(/socket hang up/);
    await expect(client(undefined).rewards(rec)).rejects.toThrow(/cannot report/);
  });
});
