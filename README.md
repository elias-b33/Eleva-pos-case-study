# Eleva POS

[![CI](https://github.com/elias-b33/Eleva-pos-case-study/actions/workflows/ci.yml/badge.svg)](https://github.com/elias-b33/Eleva-pos-case-study/actions/workflows/ci.yml)

Eleva POS is a commercial restaurant point-of-sale and fiscal journal system built for Swedish cash-register rules. The production repo is private; this repo holds architecture notes, measured benchmarks, screenshots from local training mode, and standalone TypeScript + Java 17 implementations of the core patterns.

## Why it is built this way

Restaurants cannot stop taking orders or sending kitchen tickets when internet drops. Instead of a cloud-first web app, the primary register (an Android POS unit) runs an embedded Java 17 server with zero external runtime dependencies on top of bundled SQLite. Waiter handhelds and kitchen/bar screens are native Android apps talking to the primary register over local TLS with SSE updates. A separate React/Vite + PostgreSQL admin portal syncs asynchronously in the background so cloud issues never touch the checkout path.

```mermaid
flowchart LR
    H["Handheld Waiter Devices\n(Native Android)"]
    K["Kitchen & Bar Screens\n(Native Android)"]

    subgraph Primary["Primary Register (Android POS)"]
        UI["Counter UI (Native Android)"]
        Srv["Embedded Java 17 Server\n(zero runtime deps)"]
        DB[("Bundled SQLite\nWAL + immutability triggers")]
        UI <--> Srv
        Srv <--> DB
    end

    HW["Payment Terminal · Fiscal Unit · ESC/POS Printers"]
    Portal["Admin Portal\n(React · Vite · PostgreSQL / RLS)"]

    H <-->|"Local TLS + SSE deltas"| Srv
    K <-->|"Local TLS + SSE deltas"| Srv
    Srv <--> HW
    DB -.->|"Read-only snapshot sync"| Portal
```

## UI snapshots

Native Android Views (no WebView), dark theme for low-glare service. All captures are from local training mode with sample menu data.

| Counter ordering | Floor plan |
|---|---|
| ![Counter ordering](assets/pos-counter-order.png) | ![Table map](assets/pos-table-map.png) |

| Open tabs & keypad | Handheld menu | Split payment | Payment approved |
|---|---|---|---|
| ![Open tabs](assets/pos-home-tabs.png) | ![Handheld menu](assets/handheld-menu.png) | ![Split payment](assets/handheld-split-payment.png) | ![Payment approved](assets/handheld-payment-approved.png) |

## What actually matters in the codebase

In the private repo (616 TypeScript/TSX files, 587 Java files, 675 test files, 757 golden fixtures), most of the hard engineering work comes down to four problems:

1. **Money and split bills without rounding drift.** All amounts are stored as integer öre (`BigInt` / `BigInteger`). Order-level discounts use Hamilton largest-remainder allocation so parts always sum back to the total. Shared items (like splitting one bottle three ways) stay as reduced fractions (`1/3`, `2/3`) rather than rounded decimals, so tabs never get stuck with a leftover 1 öre balance.
2. **An append-only journal SQLite itself protects.** Every economic event is SHA-256 hash-chained. On top of application checks, SQLite triggers block `UPDATE`, `DELETE`, and `INSERT OR REPLACE` (which silently bypasses `BEFORE DELETE` on connections where `recursive_triggers` is off). Startup verifies from a persisted checkpoint anchor and runs a full chain check in the background; any mismatch trips a fail-closed latch on writes.
3. **Keeping TypeScript and Java 17 byte-identical.** The server started in Node/TypeScript and was ported to pure Java 17 for the Android primary register. To prevent silent divergence in JSON key order, rounding, or DST edges, a conformance harness replays recorded HTTP + SQLite transcripts (757 `.json.gz` fixtures) and seeded multi-day fuzz runs against Java.
4. **Running on constrained POS hardware.** Testing against a 489 MB database (120 business days, 117,054 journal entries) with Java capped at `-Xmx192m` immediately exposed OOM crashes and 10-second stalls. Fixing that took anchored boot checks, scoped bootstraps, batched snapshot exports, and sequenced SSE delta hints for handhelds:

| Operation (489 MB DB, 117k entries) | Java `-Xmx192m` before | Java `-Xmx192m` after |
|---|---|---|
| Startup (anchored) | 5.4 s | **0.32–0.71 s** |
| Full bootstrap payload | OOM | **2.4 MB · 94 ms** |
| Single-day journal export | OOM | **0.24 s** |
| Paginated journal read | OOM | **6 ms** |
| Handheld refresh (175 tabs) | 2.01 MB | **30.7 KB** (`957 B` single-tab delta) |

More detail in the write-ups:
- [docs/architecture.md](docs/architecture.md)
- [docs/dual-runtime-conformance.md](docs/dual-runtime-conformance.md)
- [docs/performance-engineering.md](docs/performance-engineering.md)

## Runnable code in this repo

Everything under [`examples/`](examples/) is written fresh for this repo with zero npm packages and zero Java dependencies (keeping production schemas, routes, and vendor adapters private):

- [`examples/exact-money/`](examples/exact-money/) — `BigInt` integer money, reduced rational splits, date-versioned VAT, multi-payment reservation & partial-refund state machine (`settlement.ts`), plus a 500-seed conservation fuzz test.
- [`examples/sqlite-ledger/`](examples/sqlite-ledger/) — Real SQLite (`node:sqlite`, WAL mode, `BEGIN IMMEDIATE` transactions) combining payload-fingerprinted idempotency, optimistic version checks, hash-chained ledger rows, checkpoint verification, and tests that fire raw `UPDATE` / `DELETE` / `INSERT OR REPLACE` attacks on a separate connection with `recursive_triggers = OFF`.
- [`examples/java-parity/`](examples/java-parity/) — Pure Java 17 twin (`MoneyCore.java`) plus a parity runner that compiles with `--release 17` and checks 500 seeded multi-line orders and 100 chained Unicode SHA-256 hashes for exact byte-for-byte agreement with TypeScript.

### Run locally

Requires Node.js 22.18+ / 24 (no `npm install` needed). If JDK 17+ is on `PATH` or `JAVA_HOME`, the Java parity suite runs automatically too:

```bash
npm test
npm run test:parity
```

## Stack

- **Embedded POS server:** Java 17 (zero runtime deps), custom HTTP/SSE engine, bundled SQLite (WAL)
- **POS clients:** Native Android (Java 17 Views), local TLS with certificate pinning, SSE + polling fallback
- **Reference server & tooling:** TypeScript 5, Node 24, Fastify 5, `better-sqlite3`, Zod, Vitest
- **Admin portal:** React 19, Vite, PostgreSQL / Supabase (RLS + MFA), PGlite, Playwright
- **Verification:** Cross-language conformance harness, differential fuzzing, Python (`lxml`) offline XSD checks, GitHub Actions

## Contact

Built by **Elias Bredberg**. Happy to walk through the private codebase live during technical interviews.
