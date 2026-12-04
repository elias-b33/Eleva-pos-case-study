import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Zero-dependency Java 17 twin of examples/exact-money/money.ts and the
 * SHA-256 ledger hashing in examples/sqlite-ledger/ledger.ts.
 *
 * Reads line-delimited test commands from stdin and writes canonical JSON /
 * SHA-256 digests to stdout so run-parity.ts can assert byte-for-byte parity
 * against the TypeScript implementation.
 */
public final class MoneyCore {
  private static final BigInteger ZERO = BigInteger.ZERO;
  private static final BigInteger ONE = BigInteger.ONE;
  private static final BigInteger TWO = BigInteger.TWO;
  private static final BigInteger TEN_THOUSAND = BigInteger.valueOf(10_000L);
  private static final String GENESIS_HASH = "0".repeat(64);

  record TaxRule(String effectiveFrom, String taxClass, String serviceMode, BigInteger rateBps) {}

  record LineInput(
      String id, BigInteger unitPriceMinor, BigInteger qtyNum, BigInteger qtyDen, String taxClass) {}

  record PricedLine(
      String id,
      BigInteger subtotalMinor,
      BigInteger discountMinor,
      BigInteger grossMinor,
      BigInteger vatMinor,
      BigInteger netMinor,
      BigInteger vatRateBps) {}

  record PricedOrder(
      List<PricedLine> lines,
      BigInteger subtotalMinor,
      BigInteger discountMinor,
      BigInteger grossMinor,
      BigInteger vatMinor,
      BigInteger netMinor) {}

  private static final List<TaxRule> TAX_RULES =
      List.of(
          new TaxRule("2020-01-01", "food", "dine_in", BigInteger.valueOf(1200)),
          new TaxRule("2020-01-01", "food", "takeaway", BigInteger.valueOf(1200)),
          new TaxRule("2026-04-01", "food", "dine_in", BigInteger.valueOf(600)),
          new TaxRule("2020-01-01", "alcohol", "dine_in", BigInteger.valueOf(2500)),
          new TaxRule("2020-01-01", "alcohol", "takeaway", BigInteger.valueOf(2500)));

  public static BigInteger roundHalfUp(BigInteger num, BigInteger den) {
    if (den.signum() <= 0) {
      throw new IllegalArgumentException("Denominator must be positive");
    }
    BigInteger twoDen = den.multiply(TWO);
    if (num.signum() >= 0) {
      return num.multiply(TWO).add(den).divide(twoDen);
    }
    BigInteger abs = num.negate();
    return abs.multiply(TWO).add(den).divide(twoDen).negate();
  }

  public static BigInteger[] allocateByWeights(BigInteger total, BigInteger[] weights) {
    int n = weights.length;
    if (n == 0) {
      if (total.signum() != 0) {
        throw new IllegalArgumentException("Cannot allocate non-zero total across empty weights");
      }
      return new BigInteger[0];
    }

    BigInteger weightSum = ZERO;
    for (BigInteger w : weights) {
      if (w.signum() < 0) throw new IllegalArgumentException("Negative weight");
      weightSum = weightSum.add(w);
    }
    if (weightSum.signum() == 0) {
      if (total.signum() != 0) {
        throw new IllegalArgumentException("Cannot allocate non-zero total when all weights are 0");
      }
      BigInteger[] zeros = new BigInteger[n];
      for (int i = 0; i < n; i++) zeros[i] = ZERO;
      return zeros;
    }

    boolean negative = total.signum() < 0;
    BigInteger absTotal = negative ? total.negate() : total;

    BigInteger[] shares = new BigInteger[n];
    record Rem(int index, BigInteger rem) {}
    List<Rem> remainders = new ArrayList<>(n);
    BigInteger sum = ZERO;

    for (int i = 0; i < n; i++) {
      BigInteger[] qr = absTotal.multiply(weights[i]).divideAndRemainder(weightSum);
      shares[i] = qr[0];
      remainders.add(new Rem(i, qr[1]));
      sum = sum.add(qr[0]);
    }

    remainders.sort(
        Comparator.comparing(Rem::rem, Comparator.reverseOrder()).thenComparingInt(Rem::index));

    BigInteger leftover = absTotal.subtract(sum);
    for (int i = 0; leftover.signum() > 0 && i < n; i++) {
      int idx = remainders.get(i).index();
      shares[idx] = shares[idx].add(ONE);
      leftover = leftover.subtract(ONE);
    }

    if (negative) {
      for (int i = 0; i < n; i++) shares[i] = shares[i].negate();
    }
    return shares;
  }

  public static BigInteger resolveVatBps(String taxClass, String serviceMode, String businessDate) {
    TaxRule active = null;
    for (TaxRule r : TAX_RULES) {
      if (!r.taxClass().equals(taxClass) || !r.serviceMode().equals(serviceMode)) continue;
      if (r.effectiveFrom().compareTo(businessDate) > 0) continue;
      if (active == null || r.effectiveFrom().compareTo(active.effectiveFrom()) > 0) {
        active = r;
      }
    }
    if (active == null) {
      throw new IllegalArgumentException("No VAT rule for " + taxClass + "/" + serviceMode);
    }
    return active.rateBps();
  }

  public static BigInteger extractInclusiveVat(BigInteger grossMinor, BigInteger vatRateBps) {
    if (vatRateBps.signum() == 0 || grossMinor.signum() == 0) return ZERO;
    return roundHalfUp(grossMinor.multiply(vatRateBps), TEN_THOUSAND.add(vatRateBps));
  }

  public static PricedOrder priceOrder(
      List<LineInput> inputs,
      BigInteger discountBps,
      String serviceMode,
      String businessDate) {
    int n = inputs.size();
    BigInteger[] subtotals = new BigInteger[n];
    BigInteger subtotalSum = ZERO;

    for (int i = 0; i < n; i++) {
      LineInput in = inputs.get(i);
      BigInteger g = in.qtyNum().abs().gcd(in.qtyDen().abs());
      BigInteger rNum = in.qtyNum().divide(g);
      BigInteger rDen = in.qtyDen().divide(g);
      BigInteger sub = roundHalfUp(in.unitPriceMinor().multiply(rNum), rDen);
      subtotals[i] = sub;
      subtotalSum = subtotalSum.add(sub);
    }

    BigInteger discountSum = roundHalfUp(subtotalSum.multiply(discountBps), TEN_THOUSAND);
    BigInteger[] discounts = allocateByWeights(discountSum, subtotals);

    List<PricedLine> lines = new ArrayList<>(n);
    BigInteger grossSum = ZERO;
    BigInteger vatSum = ZERO;

    for (int i = 0; i < n; i++) {
      LineInput in = inputs.get(i);
      BigInteger sub = subtotals[i];
      BigInteger disc = discounts[i];
      BigInteger gross = sub.subtract(disc);
      BigInteger vatBps = resolveVatBps(in.taxClass(), serviceMode, businessDate);
      BigInteger vat = extractInclusiveVat(gross, vatBps);
      BigInteger net = gross.subtract(vat);
      lines.add(new PricedLine(in.id(), sub, disc, gross, vat, net, vatBps));
      grossSum = grossSum.add(gross);
      vatSum = vatSum.add(vat);
    }

    return new PricedOrder(lines, subtotalSum, discountSum, grossSum, vatSum, grossSum.subtract(vatSum));
  }

  // Matches JS JSON.stringify string escaping so canonical hashes match V8 byte-for-byte.
  public static String jsonString(String s) {
    StringBuilder sb = new StringBuilder(s.length() + 2);
    sb.append('"');
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '"' -> sb.append("\\\"");
        case '\\' -> sb.append("\\\\");
        case '\b' -> sb.append("\\b");
        case '\f' -> sb.append("\\f");
        case '\n' -> sb.append("\\n");
        case '\r' -> sb.append("\\r");
        case '\t' -> sb.append("\\t");
        default -> {
          if (c < 0x20) {
            sb.append(String.format("\\u%04x", (int) c));
          } else {
            sb.append(c);
          }
        }
      }
    }
    sb.append('"');
    return sb.toString();
  }

  public static String sha256Hex(String text) {
    try {
      MessageDigest md = MessageDigest.getInstance("SHA-256");
      byte[] digest = md.digest(text.getBytes(StandardCharsets.UTF_8));
      StringBuilder hex = new StringBuilder(64);
      for (byte b : digest) {
        hex.append(String.format("%02x", b & 0xff));
      }
      return hex.toString();
    } catch (Exception e) {
      throw new RuntimeException(e);
    }
  }

  // Key order matches canonicalJson({ seq, ts, kind, ref, data, prevHash }):
  // alphabetical -> data, kind, prevHash, ref, seq, ts.
  public static String hashLedgerEntry(
      long seq, String ts, String kind, String ref, String data, String prevHash) {
    String canonical =
        "{\"data\":"
            + jsonString(data)
            + ",\"kind\":"
            + jsonString(kind)
            + ",\"prevHash\":"
            + jsonString(prevHash)
            + ",\"ref\":"
            + jsonString(ref)
            + ",\"seq\":"
            + seq
            + ",\"ts\":"
            + jsonString(ts)
            + "}";
    return sha256Hex(canonical);
  }

  private static String formatOrderJson(PricedOrder o) {
    StringBuilder sb = new StringBuilder();
    sb.append("{\"discountMinor\":\"").append(o.discountMinor()).append('"');
    sb.append(",\"grossMinor\":\"").append(o.grossMinor()).append('"');
    sb.append(",\"lines\":[");
    for (int i = 0; i < o.lines().size(); i++) {
      if (i > 0) sb.append(',');
      PricedLine l = o.lines().get(i);
      sb.append("{\"discountMinor\":\"").append(l.discountMinor()).append('"');
      sb.append(",\"grossMinor\":\"").append(l.grossMinor()).append('"');
      sb.append(",\"id\":").append(jsonString(l.id()));
      sb.append(",\"netMinor\":\"").append(l.netMinor()).append('"');
      sb.append(",\"subtotalMinor\":\"").append(l.subtotalMinor()).append('"');
      sb.append(",\"vatMinor\":\"").append(l.vatMinor()).append('"');
      sb.append(",\"vatRateBps\":\"").append(l.vatRateBps()).append("\"}");
    }
    sb.append("],\"netMinor\":\"").append(o.netMinor()).append('"');
    sb.append(",\"subtotalMinor\":\"").append(o.subtotalMinor()).append('"');
    sb.append(",\"vatMinor\":\"").append(o.vatMinor()).append("\"}");
    return sb.toString();
  }

  public static void main(String[] args) throws Exception {
    BufferedReader br =
        new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    StringBuilder out = new StringBuilder();
    String prevHash = GENESIS_HASH;
    String line;

    while ((line = br.readLine()) != null) {
      if (line.isEmpty()) continue;
      String[] parts = line.split("\t", -1);
      String cmd = parts[0];

      if ("ORDER".equals(cmd)) {
        String date = parts[1];
        String mode = parts[2];
        BigInteger discountBps = new BigInteger(parts[3]);
        List<LineInput> inputs = new ArrayList<>();
        for (int i = 4; i < parts.length; i++) {
          if (parts[i].isEmpty()) continue;
          String[] f = parts[i].split(":", -1);
          String[] q = f[2].split("/", -1);
          inputs.add(
              new LineInput(
                  f[0],
                  new BigInteger(f[1]),
                  new BigInteger(q[0]),
                  new BigInteger(q[1]),
                  f[3]));
        }
        PricedOrder priced = priceOrder(inputs, discountBps, mode, date);
        out.append(formatOrderJson(priced)).append('\n');
      } else if ("CHAIN_RESET".equals(cmd)) {
        prevHash = GENESIS_HASH;
      } else if ("CHAIN_STEP".equals(cmd)) {
        long seq = Long.parseLong(parts[1]);
        String ts = parts[2];
        String kind = parts[3];
        String ref = parts[4];
        String data = parts[5];
        String hash = hashLedgerEntry(seq, ts, kind, ref, data, prevHash);
        prevHash = hash;
        out.append(hash).append('\n');
      } else {
        throw new IllegalArgumentException("Unknown command: " + cmd);
      }
    }

    System.out.print(out);
  }
}
