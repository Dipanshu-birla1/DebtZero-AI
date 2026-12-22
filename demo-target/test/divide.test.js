import test from "node:test";
import assert from "node:assert/strict";
import { divide } from "../src/divide.js";

test("returns the correct quotient", () => {
  assert.equal(divide(12, 3), 4);
});

test("rejects division by zero", () => {
  assert.throws(() => divide(12, 0), RangeError);
});

test("rejects non-finite operands", () => {
  assert.throws(() => divide(Number.NaN, 2), TypeError);
});
