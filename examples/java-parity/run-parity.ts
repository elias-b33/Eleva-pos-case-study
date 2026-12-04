// Compiles MoneyCore.java (--release 17) and feeds 500 seeded multi-line orders
// plus 100 chained Unicode ledger records to both TypeScript and Java 17,
// asserting byte-for-byte identical canonical JSON and SHA-256 digests.

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  priceOrder,
  rational,
  type OrderLineInput,
  type PricedOrder,
  type TaxRule,
} from "../exact-money/money.ts";
import { canonicalJson, GENESIS_HASH, hashLedgerEntry } from "../sqlite-ledger/ledger.ts";

const TAX_RULES: readonly TaxRule[] = [
  { effectiveFrom: "2020-01-01", taxClass: "food", serviceMode: "dine_in", rateBps: 1200n },
  { effectiveFrom: "2020-01-01", taxClass: "food", serviceMode: "takeaway", rateBps: 1200n },
  { effectiveFrom: "2026-04-01", taxClass: "food", serviceMode: "dine_in", rateBps: 600n },
  { effectiveFrom: "2020-01-01", taxClass: "alcohol", serviceMode: "dine_in", rateBps: 2500n },
  { effectiveFrom: "2020-01-01", taxClass: "alcohol", serviceMode: "takeaway", rateBps: 2500n },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface JavaToolchain {
  readonly javac: string;
  readonly java: string;
}

function javacMajorVersion(javacPath: string): number | null {
  try {
    const out = execFileSync(javacPath, ["-version"], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
    const m = out.match(/javac\s+(\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export function findJdk17Plus(): JavaToolchain | null {
  const isWin = process.platform === "win32";
  const javacName = isWin ? "javac.exe" : "javac";
  const javaName = isWin ? "java.exe" : "java";

  if (process.env.JAVA_HOME) {
    const javac = join(process.env.JAVA_HOME, "bin", javacName);
    const java = join(process.env.JAVA_HOME, "bin", javaName);
    const major = existsSync(javac) ? javacMajorVersion(javac) : null;
    if (major !== null && major >= 17 && existsSync(java)) {
      return { javac, java };
    }
  }

  const major = javacMajorVersion(javacName);
  if (major !== null && major >= 17) {
    return { javac: javacName, java: javaName };
  }

  return null;
}

function serializePricedOrder(o: PricedOrder): string {
  return canonicalJson({
    subtotalMinor: o.subtotalMinor.toString(),
    discountMinor: o.discountMinor.toString(),
    grossMinor: o.grossMinor.toString(),
    vatMinor: o.vatMinor.toString(),
    netMinor: o.netMinor.toString(),
    lines: o.lines.map((l) => ({
      id: l.id,
      subtotalMinor: l.subtotalMinor.toString(),
      discountMinor: l.discountMinor.toString(),
      grossMinor: l.grossMinor.toString(),
      vatMinor: l.vatMinor.toString(),
      netMinor: l.netMinor.toString(),
      vatRateBps: l.vatRateBps.toString(),
    })),
  });
}

export interface ParitySummary {
  readonly ordersChecked: number;
  readonly chainHashesChecked: number;
}

export function runParitySuite(orderCount = 500, chainCount = 100): ParitySummary {
  const jdk = findJdk17Plus();
  if (!jdk) {
    throw new Error("JDK 17+ not found. Set JAVA_HOME or install OpenJDK 17+ to run Java parity.");
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const javaSrc = join(here, "MoneyCore.java");
  const buildDir = mkdtempSync(join(tmpdir(), "eleva-java-parity-"));

  try {
    execFileSync(jdk.javac, ["--release", "17", "-d", buildDir, javaSrc], {
      stdio: "pipe",
      encoding: "utf8",
    });

    const stdinLines: string[] = [];
    const expectedOutputs: string[] = [];
    const fracs: readonly [bigint, bigint][] = [
      [1n, 1n],
      [2n, 1n],
      [3n, 1n],
      [1n, 3n],
      [2n, 3n],
      [1n, 4n],
      [3n, 4n],
      [1n, 6n],
    ];

    for (let seed = 1; seed <= orderCount; seed++) {
      const rng = mulberry32(seed * 7919);
      const date = rng() < 0.5 ? "2026-03-15" : "2026-04-15";
      const mode: "dine_in" | "takeaway" = rng() < 0.7 ? "dine_in" : "takeaway";
      const discountBps = BigInt(Math.floor(rng() * 3001));
      const lineCount = 1 + Math.floor(rng() * 7);

      const inputs: OrderLineInput[] = [];
      const encodedLines: string[] = [];

      for (let i = 0; i < lineCount; i++) {
        const id = `item-${i}`;
        const price = BigInt(Math.floor(rng() * 60_000));
        const [num, den] = fracs[Math.floor(rng() * fracs.length)]!;
        const taxClass = rng() < 0.65 ? "food" : "alcohol";
        inputs.push({ id, unitPriceMinor: price, quantity: rational(num, den), taxClass });
        encodedLines.push(`${id}:${price}:${num}/${den}:${taxClass}`);
      }

      const tsPriced = priceOrder(inputs, discountBps, mode, date, TAX_RULES);
      expectedOutputs.push(serializePricedOrder(tsPriced));
      stdinLines.push(["ORDER", date, mode, discountBps.toString(), ...encodedLines].join("\t"));
    }

    // Chained SHA-256 ledger hashing parity across Swedish Unicode & JSON edge cases.
    stdinLines.push("CHAIN_RESET");
    const sampleItems = [
      "Vitlöksbröd",
      "Räkor & Dill",
      "Husets \"röda\" glas",
      "Espresso \\ Dubbel",
      "Ångkokt torsk",
    ];
    let prevHash = GENESIS_HASH;
    for (let seq = 1; seq <= chainCount; seq++) {
      const ts = `2026-11-10T18:${String(Math.floor(seq / 60)).padStart(2, "0")}:${String(seq % 60).padStart(2, "0")}Z`;
      const kind = seq % 5 === 0 ? "tab.close" : "tab.add_item";
      const ref = `tab-${Math.ceil(seq / 5)}`;
      const data = canonicalJson({
        item: sampleItems[seq % sampleItems.length],
        minor: seq * 1375,
        seq,
      });
      const expectedHash = hashLedgerEntry({ seq, ts, kind, ref, data, prevHash });
      prevHash = expectedHash;
      expectedOutputs.push(expectedHash);
      stdinLines.push(["CHAIN_STEP", String(seq), ts, kind, ref, data].join("\t"));
    }

    const rawStdout = execFileSync(
      jdk.java,
      ["-Dfile.encoding=UTF-8", "-cp", buildDir, "MoneyCore"],
      {
        input: `${stdinLines.join("\n")}\n`,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
    );

    const actualOutputs = rawStdout.replace(/\r\n/g, "\n").trimEnd().split("\n");
    if (actualOutputs.length !== expectedOutputs.length) {
      throw new Error(
        `Output count mismatch: TS produced ${expectedOutputs.length}, Java produced ${actualOutputs.length}`,
      );
    }

    for (let i = 0; i < expectedOutputs.length; i++) {
      if (actualOutputs[i] !== expectedOutputs[i]) {
        throw new Error(
          `Byte mismatch at case #${i + 1}:\n  TS:   ${expectedOutputs[i]}\n  Java: ${actualOutputs[i]}`,
        );
      }
    }

    return { ordersChecked: orderCount, chainHashesChecked: chainCount };
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

// Allow running directly: `node examples/java-parity/run-parity.ts`
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const summary = runParitySuite();
  console.log(
    `TS <-> Java 17 parity OK: ${summary.ordersChecked} orders + ${summary.chainHashesChecked} chained SHA-256 entries matched byte-for-byte.`,
  );
}
