import { describe, expect, it } from "vitest";

import { refusedAsEarly, submitterUnreachable, tokenNameHex } from "./client.js";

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
