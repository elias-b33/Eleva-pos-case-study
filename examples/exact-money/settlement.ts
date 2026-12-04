// Multi-payment fractional split-settlement & partial-refund tracker.
// Handles paying by exact item quantities (including fractions like 1/3),
// paying by arbitrary partial amounts, reserving in-flight pending payments,
// and partial refunds without penny drift or over-refunding.

import {
  addRational,
  allocateByWeights,
  cmpRational,
  isZeroRational,
  mulRational,
  rational,
  roundHalfUp,
  subRational,
  type MinorUnits,
  type OrderLineInput,
  type PricedOrder,
  type Rational,
} from "./money.ts";

export type PaymentStatus = "pending" | "approved" | "declined" | "unknown";

export interface LineShare {
  readonly lineId: string;
  readonly quantity: Rational;
  readonly grossMinor: MinorUnits;
  readonly vatMinor: MinorUnits;
}

export interface PaymentRecord {
  readonly id: string;
  readonly status: PaymentStatus;
  readonly grossMinor: MinorUnits;
  readonly vatMinor: MinorUnits;
  readonly tipMinor: MinorUnits;
  readonly shares: readonly LineShare[];
}

export interface RefundRecord {
  readonly id: string;
  readonly paymentId: string;
  readonly grossMinor: MinorUnits;
  readonly vatMinor: MinorUnits;
  readonly shares: readonly LineShare[];
}

export interface LineRemaining {
  readonly lineId: string;
  readonly quantity: Rational;
  readonly grossMinor: MinorUnits;
  readonly vatMinor: MinorUnits;
}

export interface TabBalance {
  readonly remainingGrossMinor: MinorUnits;
  readonly remainingVatMinor: MinorUnits;
  readonly lines: readonly LineRemaining[];
  readonly settled: boolean;
}

const ZERO = rational(0n, 1n);

// Pending and unknown payments still reserve capacity so concurrent terminals
// cannot sell or pay the same item twice while a terminal response is in flight.
function reservesBalance(status: PaymentStatus): boolean {
  return status === "approved" || status === "pending" || status === "unknown";
}

export class SplitSettlement {
  readonly #order: PricedOrder;
  readonly #quantities = new Map<string, Rational>();
  readonly #payments = new Map<string, PaymentRecord>();
  readonly #refunds: RefundRecord[] = [];

  constructor(inputs: readonly OrderLineInput[], priced: PricedOrder) {
    if (inputs.length !== priced.lines.length) {
      throw new Error("Input lines and priced lines must match");
    }
    this.#order = priced;
    for (const input of inputs) {
      if (this.#quantities.has(input.id)) {
        throw new Error(`Duplicate line id: ${input.id}`);
      }
      this.#quantities.set(input.id, rational(input.quantity.numerator, input.quantity.denominator));
    }
  }

  get order(): PricedOrder {
    return this.#order;
  }

  payments(): readonly PaymentRecord[] {
    return [...this.#payments.values()];
  }

  refunds(): readonly RefundRecord[] {
    return [...this.#refunds];
  }

  balance(): TabBalance {
    const lines: LineRemaining[] = this.#order.lines.map((line) => {
      let remQty = this.#quantities.get(line.id)!;
      let remGross = line.grossMinor;
      let remVat = line.vatMinor;

      for (const p of this.#payments.values()) {
        if (!reservesBalance(p.status)) continue;
        const share = p.shares.find((s) => s.lineId === line.id);
        if (!share) continue;
        remQty = subRational(remQty, share.quantity);
        remGross -= share.grossMinor;
        remVat -= share.vatMinor;
      }

      return {
        lineId: line.id,
        quantity: remQty,
        grossMinor: remGross,
        vatMinor: remVat,
      };
    });

    const remainingGrossMinor = lines.reduce((acc, l) => acc + l.grossMinor, 0n);
    const remainingVatMinor = lines.reduce((acc, l) => acc + l.vatMinor, 0n);

    // A tab is only settled when all approved payments cover both gross AND quantities.
    const allApproved = [...this.#payments.values()].filter((p) => p.status === "approved");
    const approvedGross = allApproved.reduce((acc, p) => acc + p.grossMinor, 0n);
    const quantitiesSettled = this.#order.lines.every((line) => {
      let rem = this.#quantities.get(line.id)!;
      for (const p of allApproved) {
        const share = p.shares.find((s) => s.lineId === line.id);
        if (share) rem = subRational(rem, share.quantity);
      }
      return isZeroRational(rem);
    });

    return {
      remainingGrossMinor,
      remainingVatMinor,
      lines,
      settled: approvedGross === this.#order.grossMinor && quantitiesSettled,
    };
  }

  // Reserve a payment by explicit item quantities (supports fractions like 1/3).
  startQuantityPayment(
    paymentId: string,
    selections: Readonly<Record<string, Rational>>,
    tipMinor: MinorUnits = 0n,
  ): PaymentRecord {
    this.#assertNewPayment(paymentId, tipMinor);
    const bal = this.balance();
    const shares: LineShare[] = [];

    for (const rem of bal.lines) {
      const requested = selections[rem.lineId];
      if (!requested) continue;
      const qty = rational(requested.numerator, requested.denominator);
      if (cmpRational(qty, ZERO) <= 0) {
        throw new RangeError(`Requested quantity for ${rem.lineId} must be positive`);
      }
      if (cmpRational(qty, rem.quantity) > 0) {
        throw new Error(`Requested quantity exceeds remaining balance on ${rem.lineId}`);
      }

      // If this takes the last remaining fraction of the line, consume the exact
      // remaining gross & VAT so rounding remainders never get stranded.
      const consumesAll = cmpRational(qty, rem.quantity) === 0;
      const ratio = mulRational(qty, rational(rem.quantity.denominator, rem.quantity.numerator));
      const gross = consumesAll
        ? rem.grossMinor
        : roundHalfUp(rem.grossMinor * ratio.numerator, ratio.denominator);
      const vat = consumesAll
        ? rem.vatMinor
        : roundHalfUp(rem.vatMinor * ratio.numerator, ratio.denominator);

      shares.push({ lineId: rem.lineId, quantity: qty, grossMinor: gross, vatMinor: vat });
    }

    if (shares.length === 0) {
      throw new Error("Payment must select at least one line");
    }

    const record: PaymentRecord = {
      id: paymentId,
      status: "pending",
      grossMinor: shares.reduce((acc, s) => acc + s.grossMinor, 0n),
      vatMinor: shares.reduce((acc, s) => acc + s.vatMinor, 0n),
      tipMinor,
      shares,
    };
    this.#payments.set(paymentId, record);
    return record;
  }

  // Reserve an arbitrary partial-amount payment, distributed proportionally across
  // remaining lines with exact VAT and fractional quantity tracking.
  startAmountPayment(
    paymentId: string,
    amountMinor: MinorUnits,
    tipMinor: MinorUnits = 0n,
  ): PaymentRecord {
    this.#assertNewPayment(paymentId, tipMinor);
    const bal = this.balance();
    if (amountMinor <= 0n || amountMinor > bal.remainingGrossMinor) {
      throw new RangeError("Payment amount must be within 1..remainingGrossMinor");
    }

    const active = bal.lines.filter((l) => l.grossMinor > 0n);
    const grossParts = allocateByWeights(
      amountMinor,
      active.map((l) => l.grossMinor),
    );

    const shares: LineShare[] = active
      .map((rem, idx) => {
        const gross = grossParts[idx]!;
        if (gross === 0n) return null;

        const takesAll = gross === rem.grossMinor;
        const vat = takesAll ? rem.vatMinor : roundHalfUp(rem.vatMinor * gross, rem.grossMinor);
        const qty = takesAll
          ? rem.quantity
          : mulRational(rem.quantity, rational(gross, rem.grossMinor));

        return { lineId: rem.lineId, quantity: qty, grossMinor: gross, vatMinor: vat };
      })
      .filter((s): s is LineShare => s !== null);

    const record: PaymentRecord = {
      id: paymentId,
      status: "pending",
      grossMinor: amountMinor,
      vatMinor: shares.reduce((acc, s) => acc + s.vatMinor, 0n),
      tipMinor,
      shares,
    };
    this.#payments.set(paymentId, record);
    return record;
  }

  settlePayment(paymentId: string, outcome: "approved" | "declined" | "unknown"): PaymentRecord {
    const existing = this.#payments.get(paymentId);
    if (!existing) throw new Error(`Unknown payment: ${paymentId}`);
    if (existing.status === "approved" || existing.status === "declined") {
      throw new Error(`Payment ${paymentId} is already finalized (${existing.status})`);
    }
    const updated: PaymentRecord = { ...existing, status: outcome };
    this.#payments.set(paymentId, updated);
    return updated;
  }

  // Refund an arbitrary amount against an approved payment (tips are never refunded).
  refundAmount(refundId: string, paymentId: string, amountMinor: MinorUnits): RefundRecord {
    const payment = this.#payments.get(paymentId);
    if (!payment || payment.status !== "approved") {
      throw new Error(`Refund requires an approved payment: ${paymentId}`);
    }
    if (this.#refunds.some((r) => r.id === refundId)) {
      throw new Error(`Duplicate refund id: ${refundId}`);
    }

    const remainingPerLine = payment.shares.map((orig) => {
      let remGross = orig.grossMinor;
      let remVat = orig.vatMinor;
      let remQty = orig.quantity;
      for (const r of this.#refunds) {
        if (r.paymentId !== paymentId) continue;
        const rs = r.shares.find((s) => s.lineId === orig.lineId);
        if (!rs) continue;
        remGross -= rs.grossMinor;
        remVat -= rs.vatMinor;
        remQty = subRational(remQty, rs.quantity);
      }
      return { lineId: orig.lineId, grossMinor: remGross, vatMinor: remVat, quantity: remQty };
    });

    const refundableGross = remainingPerLine.reduce((acc, l) => acc + l.grossMinor, 0n);
    if (amountMinor <= 0n || amountMinor > refundableGross) {
      throw new RangeError(`Refund amount ${amountMinor} exceeds refundable ${refundableGross}`);
    }

    const active = remainingPerLine.filter((l) => l.grossMinor > 0n);
    const grossParts = allocateByWeights(
      amountMinor,
      active.map((l) => l.grossMinor),
    );

    const shares: LineShare[] = active
      .map((rem, idx) => {
        const gross = grossParts[idx]!;
        if (gross === 0n) return null;
        const takesAll = gross === rem.grossMinor;
        const vat = takesAll ? rem.vatMinor : roundHalfUp(rem.vatMinor * gross, rem.grossMinor);
        const qty = takesAll
          ? rem.quantity
          : mulRational(rem.quantity, rational(gross, rem.grossMinor));
        return { lineId: rem.lineId, quantity: qty, grossMinor: gross, vatMinor: vat };
      })
      .filter((s): s is LineShare => s !== null);

    const refund: RefundRecord = {
      id: refundId,
      paymentId,
      grossMinor: amountMinor,
      vatMinor: shares.reduce((acc, s) => acc + s.vatMinor, 0n),
      shares,
    };
    this.#refunds.push(refund);
    return refund;
  }

  netSettledTotals(): { grossMinor: MinorUnits; vatMinor: MinorUnits; tipMinor: MinorUnits } {
    const approved = [...this.#payments.values()].filter((p) => p.status === "approved");
    const paidGross = approved.reduce((acc, p) => acc + p.grossMinor, 0n);
    const paidVat = approved.reduce((acc, p) => acc + p.vatMinor, 0n);
    const tipMinor = approved.reduce((acc, p) => acc + p.tipMinor, 0n);
    const refundedGross = this.#refunds.reduce((acc, r) => acc + r.grossMinor, 0n);
    const refundedVat = this.#refunds.reduce((acc, r) => acc + r.vatMinor, 0n);
    return {
      grossMinor: paidGross - refundedGross,
      vatMinor: paidVat - refundedVat,
      tipMinor,
    };
  }

  // Helper exposed for tests checking rational conservation across payment splits.
  approvedQuantityFor(lineId: string): Rational {
    let total = ZERO;
    for (const p of this.#payments.values()) {
      if (p.status !== "approved") continue;
      const share = p.shares.find((s) => s.lineId === lineId);
      if (share) total = addRational(total, share.quantity);
    }
    return total;
  }

  #assertNewPayment(paymentId: string, tipMinor: MinorUnits): void {
    if (this.#payments.has(paymentId)) {
      throw new Error(`Duplicate payment id: ${paymentId}`);
    }
    if (tipMinor < 0n) {
      throw new RangeError("Tip cannot be negative");
    }
  }
}
