// Integer minor-unit (öre) arithmetic, Hamilton largest-remainder allocation,
// reduced rational quantities, and date-effective VAT lookup.

export type MinorUnits = bigint;

export interface Rational {
  readonly numerator: bigint;
  readonly denominator: bigint;
}

export interface TaxRule {
  readonly effectiveFrom: string; // YYYY-MM-DD
  readonly taxClass: string;
  readonly serviceMode: "dine_in" | "takeaway";
  readonly rateBps: bigint; // 1200n = 12.00%
}

export interface OrderLineInput {
  readonly id: string;
  readonly unitPriceMinor: MinorUnits;
  readonly quantity: Rational;
  readonly taxClass: string;
}

export interface PricedLine {
  readonly id: string;
  readonly subtotalMinor: MinorUnits;
  readonly discountMinor: MinorUnits;
  readonly grossMinor: MinorUnits;
  readonly vatMinor: MinorUnits;
  readonly netMinor: MinorUnits;
  readonly vatRateBps: bigint;
}

export interface PricedOrder {
  readonly lines: readonly PricedLine[];
  readonly subtotalMinor: MinorUnits;
  readonly discountMinor: MinorUnits;
  readonly grossMinor: MinorUnits;
  readonly vatMinor: MinorUnits;
  readonly netMinor: MinorUnits;
}

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const r = x % y;
    x = y;
    y = r;
  }
  return x === 0n ? 1n : x;
}

export function rational(numerator: bigint, denominator = 1n): Rational {
  if (denominator === 0n) {
    throw new RangeError("Denominator cannot be zero");
  }
  const sign = denominator < 0n ? -1n : 1n;
  const n = numerator * sign;
  const d = denominator * sign;
  const g = gcd(n, d);
  return { numerator: n / g, denominator: d / g };
}

export function addRational(a: Rational, b: Rational): Rational {
  return rational(
    a.numerator * b.denominator + b.numerator * a.denominator,
    a.denominator * b.denominator,
  );
}

export function subRational(a: Rational, b: Rational): Rational {
  return rational(
    a.numerator * b.denominator - b.numerator * a.denominator,
    a.denominator * b.denominator,
  );
}

export function mulRational(a: Rational, b: Rational): Rational {
  return rational(a.numerator * b.numerator, a.denominator * b.denominator);
}

export function cmpRational(a: Rational, b: Rational): -1 | 0 | 1 {
  const lhs = a.numerator * b.denominator;
  const rhs = b.numerator * a.denominator;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

export function isZeroRational(q: Rational): boolean {
  return q.numerator === 0n;
}

export function formatRational(q: Rational): string {
  const r = rational(q.numerator, q.denominator);
  return r.denominator === 1n ? r.numerator.toString() : `${r.numerator}/${r.denominator}`;
}

// Half-away-from-zero rounding on exact BigInt ratios.
export function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new RangeError("Denominator must be positive");
  }
  if (numerator >= 0n) {
    return (numerator * 2n + denominator) / (denominator * 2n);
  }
  const abs = -numerator;
  return -((abs * 2n + denominator) / (denominator * 2n));
}

// Largest-remainder allocation with index tie-breaking so TS and Java always agree.
export function allocateByWeights(total: MinorUnits, weights: readonly bigint[]): MinorUnits[] {
  if (weights.length === 0) {
    if (total !== 0n) throw new RangeError("Cannot allocate non-zero total across empty weights");
    return [];
  }

  let weightSum = 0n;
  for (const w of weights) {
    if (w < 0n) throw new RangeError("Weights must be non-negative");
    weightSum += w;
  }

  if (weightSum === 0n) {
    if (total !== 0n) throw new RangeError("Cannot allocate non-zero total when all weights are 0");
    return weights.map(() => 0n);
  }

  const sign = total < 0n ? -1n : 1n;
  const absTotal = total < 0n ? -total : total;

  const shares: bigint[] = [];
  const remainders: { index: number; rem: bigint }[] = [];
  let sum = 0n;

  for (let i = 0; i < weights.length; i++) {
    const scaled = absTotal * weights[i]!;
    const floor = scaled / weightSum;
    shares.push(floor);
    remainders.push({ index: i, rem: scaled % weightSum });
    sum += floor;
  }

  remainders.sort((a, b) => {
    if (a.rem !== b.rem) return a.rem > b.rem ? -1 : 1;
    return a.index - b.index;
  });

  let leftover = absTotal - sum;
  for (let i = 0; leftover > 0n && i < remainders.length; i++) {
    const idx = remainders[i]!.index;
    shares[idx] = shares[idx]! + 1n;
    leftover -= 1n;
  }

  return shares.map((s) => s * sign);
}

export function resolveVatBps(
  rules: readonly TaxRule[],
  taxClass: string,
  serviceMode: "dine_in" | "takeaway",
  businessDate: string,
): bigint {
  let active: TaxRule | undefined;
  for (const r of rules) {
    if (r.taxClass !== taxClass || r.serviceMode !== serviceMode) continue;
    if (r.effectiveFrom > businessDate) continue;
    if (!active || r.effectiveFrom > active.effectiveFrom) {
      active = r;
    }
  }
  if (!active) {
    throw new Error(`No VAT rule for ${taxClass}/${serviceMode} on ${businessDate}`);
  }
  return active.rateBps;
}

export function extractInclusiveVat(grossMinor: MinorUnits, vatRateBps: bigint): MinorUnits {
  if (vatRateBps < 0n) throw new RangeError("VAT rate cannot be negative");
  if (vatRateBps === 0n || grossMinor === 0n) return 0n;
  return roundHalfUp(grossMinor * vatRateBps, 10_000n + vatRateBps);
}

export function priceOrder(
  lines: readonly OrderLineInput[],
  orderDiscountBps: bigint,
  serviceMode: "dine_in" | "takeaway",
  businessDate: string,
  taxRules: readonly TaxRule[],
): PricedOrder {
  if (orderDiscountBps < 0n || orderDiscountBps > 10_000n) {
    throw new RangeError("Discount bps must be in 0..10000");
  }

  const subtotals = lines.map((line) => {
    const q = rational(line.quantity.numerator, line.quantity.denominator);
    if (line.unitPriceMinor < 0n || q.numerator < 0n) {
      throw new RangeError("Negative price or quantity");
    }
    return roundHalfUp(line.unitPriceMinor * q.numerator, q.denominator);
  });

  const subtotalMinor = subtotals.reduce((acc, v) => acc + v, 0n);
  const discountMinor = roundHalfUp(subtotalMinor * orderDiscountBps, 10_000n);
  const lineDiscounts = allocateByWeights(discountMinor, subtotals);

  const pricedLines: PricedLine[] = lines.map((line, i) => {
    const sub = subtotals[i]!;
    const disc = lineDiscounts[i]!;
    const gross = sub - disc;
    const vatRateBps = resolveVatBps(taxRules, line.taxClass, serviceMode, businessDate);
    const vat = extractInclusiveVat(gross, vatRateBps);
    return {
      id: line.id,
      subtotalMinor: sub,
      discountMinor: disc,
      grossMinor: gross,
      vatMinor: vat,
      netMinor: gross - vat,
      vatRateBps,
    };
  });

  const grossMinor = pricedLines.reduce((acc, l) => acc + l.grossMinor, 0n);
  const vatMinor = pricedLines.reduce((acc, l) => acc + l.vatMinor, 0n);

  return {
    lines: pricedLines,
    subtotalMinor,
    discountMinor,
    grossMinor,
    vatMinor,
    netMinor: grossMinor - vatMinor,
  };
}
