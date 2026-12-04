import assert from "node:assert/strict";
import test from "node:test";
import { findJdk17Plus, runParitySuite } from "./run-parity.ts";

test("Java 17 MoneyCore matches TypeScript byte-for-byte across 500 orders and 100 chained hashes", (t) => {
  if (!findJdk17Plus()) {
    t.skip("JDK 17+ not installed locally (enforced in GitHub Actions CI)");
    return;
  }
  const summary = runParitySuite(500, 100);
  assert.equal(summary.ordersChecked, 500);
  assert.equal(summary.chainHashesChecked, 100);
});
