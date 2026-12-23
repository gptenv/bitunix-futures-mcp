import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertMinTradeVolume, PrecisionError, roundDecimal } from "../src/trading/precision.js";

describe("precision rounding", () => {
  it("rounds quantity down to base precision", () => {
    assert.equal(roundDecimal("1.239", 2, "down"), "1.23");
    assert.equal(roundDecimal(0.1099, 2, "down"), "0.1");
  });

  it("rounds price to nearest quote precision", () => {
    assert.equal(roundDecimal("140.126", 2, "nearest"), "140.13");
    assert.equal(roundDecimal("140.124", 2, "nearest"), "140.12");
  });

  it("rejects quantities below minTradeVolume", () => {
    assert.throws(() => assertMinTradeVolume("0.05", "0.1"), PrecisionError);
    assert.doesNotThrow(() => assertMinTradeVolume("0.1", "0.1"));
  });
});
