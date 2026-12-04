import assert from "node:assert/strict";
import test from "node:test";
import {
  addRational,
  allocateByWeights,
  cmpRational,
  extractInclusiveVat,
  priceOrder,
  rational,
  resolveVatBps,
  roundHalfUp,
  subRational,
  type OrderLineInput,
  type TaxRule,
} from "./money.ts";
import { SplitSettlement } from "./settlement.ts";

const TAX_RULES: readonly TaxRule[] = [
  { effectiveFrom: "2020-01-01", taxClass: "food", serviceMode: "dine_in", rateBps: 1200n },
  { effectiveFrom: "2020-01-01", taxClass: "food", serviceMode: "takeaway", rateBps: 1200n },
  { effectiveFrom: "2026-04-01", taxClass: "food", serviceMode: "dine_in", rateBps: 600n },
  { effectiveFrom: "2020-01-01", taxClass: "alcohol", serviceMode: "dine_in", rateBps: 2500n },
];

// Deterministic PRNG (Mulberry32) for reproducible fuzz tests.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("rational 1/3 + 1/3 + 1/3 closes cleanly to 1", () => {
  const third = rational(1n, 3n);
  const whole = addRational(addRational(third, third), third);
  assert.equal(cmpRational(whole, rational(1n, 1n)), 0);
  assert.equal(cmpRational(subRational(whole, third), rational(2n, 3n)), 0);
});

test("Hamilton largest-remainder preserves exact total and deterministic tie breaks", () => {
  assert.deepEqual(allocateByWeights(100n, [1n, 1n, 1n]), [34n, 33n, 33n]);
  assert.equal(extractInclusiveVat(11_200n, 1200n), 1_200n);
  assert.equal(roundHalfUp(5n, 2n), 3n);
  assert.equal(resolveVatBps(TAX_RULES, "food", "dine_in", "2026-03-31"), 1200n);
  assert.equal(resolveVatBps(TAX_RULES, "food", "dine_in", "2026-04-01"), 600n);
});

test("fractional 3-way split on a shared bottle + items settles to exact 0 remaining öre", () => {
  const inputs: OrderLineInput[] = [
    { id: "bottle", unitPriceMinor: 50_000n, quantity: rational(1n), taxClass: "alcohol" },
    { id: "pasta", unitPriceMinor: 18_500n, quantity: rational(2n), taxClass: "food" },
    { id: "bread", unitPriceMinor: 7_900n, quantity: rational(1n), taxClass: "food" },
  ];
  const order = priceOrder(inputs, 1_000n, "dine_in", "2026-03-15", TAX_RULES);
  const tab = new SplitSettlement(inputs, order);

  const p1 = tab.startQuantityPayment("p1", { bottle: rational(1n, 3n), pasta: rational(1n) }, 2_000n);
  tab.settlePayment("p1", "approved");

  // Pending payment reserves the second 1/3 so a concurrent attempt cannot oversell it.
  const p2 = tab.startQuantityPayment("p2", { bottle: rational(1n, 3n), pasta: rational(1n) });
  assert.throws(
    () => tab.startQuantityPayment("p-oversell", { bottle: rational(2n, 3n) }),
    /exceeds remaining/i,
  );
  tab.settlePayment("p2", "approved");

  // Declined payment releases its reservation cleanly.
  tab.startQuantityPayment("p-declined", { bottle: rational(1n, 3n), bread: rational(1n) });
  tab.settlePayment("p-declined", "declined");
  assert.equal(tab.balance().settled, false);

  const p3 = tab.startQuantityPayment("p3", { bottle: rational(1n, 3n), bread: rational(1n) });
  tab.settlePayment("p3", "approved");

  const finalBal = tab.balance();
  assert.equal(finalBal.settled, true);
  assert.equal(finalBal.remainingGrossMinor, 0n);
  assert.equal(finalBal.remainingVatMinor, 0n);
  assert.equal(p1.grossMinor + p2.grossMinor + p3.grossMinor, order.grossMinor);
  assert.equal(p1.vatMinor + p2.vatMinor + p3.vatMinor, order.vatMinor);
  assert.equal(cmpRational(tab.approvedQuantityFor("bottle"), rational(1n)), 0);
});

test("partial refunds conserve VAT and reject over-refunding (tips stay excluded)", () => {
  const inputs: OrderLineInput[] = [
    { id: "dish", unitPriceMinor: 24_900n, quantity: rational(2n), taxClass: "food" },
    { id: "wine", unitPriceMinor: 11_500n, quantity: rational(1n), taxClass: "alcohol" },
  ];
  const order = priceOrder(inputs, 500n, "dine_in", "2026-03-15", TAX_RULES);
  const tab = new SplitSettlement(inputs, order);

  tab.startAmountPayment("p1", order.grossMinor, 5_000n);
  tab.settlePayment("p1", "approved");

  const r1 = tab.refundAmount("r1", "p1", 10_000n);
  const r2 = tab.refundAmount("r2", "p1", order.grossMinor - 10_000n);

  // Full sale refunded -> 0 net gross and 0 net VAT, tip tracked separately.
  const totals = tab.netSettledTotals();
  assert.equal(totals.grossMinor, 0n);
  assert.equal(totals.vatMinor, 0n);
  assert.equal(totals.tipMinor, 5_000n);
  assert.equal(r1.vatMinor + r2.vatMinor, order.vatMinor);

  assert.throws(() => tab.refundAmount("r3", "p1", 1n), /exceeds refundable/i);
});

test("500-seed property fuzz: random multi-payment splits & partial refunds conserve every öre", () => {
  for (let seed = 1; seed <= 500; seed++) {
    const rng = mulberry32(seed);
    const lineCount = 1 + Math.floor(rng() * 6);
    const inputs: OrderLineInput[] = [];

    for (let i = 0; i < lineCount; i++) {
      const price = BigInt(100 + Math.floor(rng() * 45_000));
      const qty = BigInt(1 + Math.floor(rng() * 4));
      const taxClass = rng() < 0.7 ? "food" : "alcohol";
      inputs.push({ id: `l${i}`, unitPriceMinor: price, quantity: rational(qty), taxClass });
    }

    const discountBps = BigInt(Math.floor(rng() * 2500));
    const date = rng() < 0.5 ? "2026-03-20" : "2026-04-10";
    const order = priceOrder(inputs, discountBps, "dine_in", date, TAX_RULES);
    assert.equal(order.subtotalMinor - order.discountMinor, order.grossMinor);
    assert.equal(order.netMinor + order.vatMinor, order.grossMinor);

    const tab = new SplitSettlement(inputs, order);
    let payIdx = 0;

    // Split payment in 1..5 arbitrary chunks until settled, injecting occasional declines.
    while (tab.balance().remainingGrossMinor > 0n) {
      const rem = tab.balance().remainingGrossMinor;
      const chunk =
        rem <= 50n || payIdx >= 4
          ? rem
          : BigInt(1 + Math.floor(rng() * Number(rem - 1n)));
      const id = `pay-${seed}-${payIdx++}`;
      tab.startAmountPayment(id, chunk);
      const outcome = rng() < 0.15 ? "declined" : "approved";
      tab.settlePayment(id, outcome);
    }

    const endBal = tab.balance();
    assert.equal(endBal.settled, true);
    assert.equal(endBal.remainingGrossMinor, 0n);
    assert.equal(endBal.remainingVatMinor, 0n);

    const beforeRefund = tab.netSettledTotals();
    assert.equal(beforeRefund.grossMinor, order.grossMinor);
    assert.equal(beforeRefund.vatMinor, order.vatMinor);

    // Refund random portions of approved payments, then refund the remainder and verify zero.
    const approved = tab.payments().filter((p) => p.status === "approved");
    let refIdx = 0;
    for (const p of approved) {
      let left = p.grossMinor;
      while (left > 0n) {
        const part =
          left <= 25n || rng() < 0.5
            ? left
            : BigInt(1 + Math.floor(rng() * Number(left - 1n)));
        tab.refundAmount(`ref-${seed}-${refIdx++}`, p.id, part);
        left -= part;
      }
    }

    const afterRefund = tab.netSettledTotals();
    assert.equal(afterRefund.grossMinor, 0n);
    assert.equal(afterRefund.vatMinor, 0n);
  }
});
