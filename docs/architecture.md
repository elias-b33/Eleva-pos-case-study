# Architecture notes

High-level design of Eleva POS. Internal routes, database table/trigger names, security thresholds, and vendor integrations are omitted since the production software is commercial and closed-source.

## Topology

The primary register is an Android POS unit that runs both the main counter UI and an embedded Java 17 HTTP/SQLite server. Waiter handhelds and kitchen/bar screens run the same native Android app in role-specific layouts and talk to the primary register over local TLS with certificate pinning.

```mermaid
flowchart TB
    subgraph LAN["Local restaurant network (TLS + cert pinning)"]
        subgraph Primary["Primary Register (Android POS)"]
            UI["Counter UI (Native Android)"]
            Core["Embedded Java 17 Server\n(zero external deps)"]
            DB[("Bundled SQLite\nWAL · synchronous=FULL")]
            UI <--> Core
            Core <--> DB
        end

        Handheld["Waiter Handhelds"]
        KDS["Kitchen & Bar Screens"]
        Printers["Network ESC/POS Printers"]
        Ext["Payment Terminal & Fiscal Unit\n(pluggable adapters)"]

        Handheld <-->|"HTTPS + SSE hints"| Core
        KDS <-->|"HTTPS + SSE hints"| Core
        Core --> Printers
        Core <--> Ext
    end

    subgraph Cloud["Cloud admin plane (async)"]
        Sync["Journal-cursor sync worker"]
        Portal["Admin Portal\n(React · Vite · PostgreSQL / RLS)"]
        DB -.->|"Read snapshot"| Sync
        Sync --> Portal
    end
```

Main tradeoffs behind this layout:
- Running the server on the primary Android unit removes both a separate back-office PC and any hard dependency on restaurant internet during service.
- Keeping the Java core free of third-party runtime libraries keeps the APK small and heap usage predictable on modest POS hardware.
- Using native Android Views instead of WebView keeps touch input responsive and avoids browser memory overhead on handhelds.
- Putting payment terminals, fiscal units, and ESC/POS printers behind explicit adapter interfaces means hardware models can change without rewriting domain logic.

## Money and split bills

Floating-point numbers are never used for currency. All amounts are integer öre (`BigInt` in TypeScript, `BigInteger` / `long` in Java).

- Order-level discounts are distributed across lines with Hamilton largest-remainder allocation and deterministic index tie-breaking so line sums always match the order total.
- Shared items (e.g. three guests splitting a bottle of wine) are tracked as reduced rational fractions (`1/3`) rather than rounded decimals. A tab only closes when both gross amount and item quantities hit zero.
- VAT rules are resolved by tax class, service mode (`dine_in` / `takeaway`), and business date so scheduled tax changes apply cleanly without altering historical receipts.
- Tips are stored separately from sale totals (never included in sale refunds), and cash refunds reserve pending/unknown payouts so concurrent refunds cannot overdraw the drawer.

See [`examples/exact-money/`](../examples/exact-money/) for a standalone implementation of the pricing, fractional split-settlement, and partial-refund logic with 500-seed conservation tests.

## Append-only journal and SQLite guards

Economic events are chained with SHA-256 hashes from genesis. Application logic alone is not enough when data lives in a local SQLite file, so the database enforces immutability too:

- Triggers block `UPDATE` and `DELETE` on journal entries, committed receipts, closed business days, register identities, and approved payments.
- Because default SQLite connections run with `recursive_triggers = OFF`, an `INSERT OR REPLACE` deletes a conflicting row without firing `BEFORE DELETE`. Explicit `BEFORE INSERT` triggers block replacing protected rows regardless of how another tool opens the database.
- Startup checks from a persisted checkpoint anchor and kicks off a full `O(1)`-memory chain and snapshot cross-check in the background. Any detected mismatch trips a fail-closed latch that rejects further financial writes and exports.

See [`examples/sqlite-ledger/`](../examples/sqlite-ledger/) for a real `node:sqlite` implementation demonstrating WAL mode, `BEGIN IMMEDIATE`, checkpoint verification, and raw-SQL tamper tests.

## Retries over unreliable Wi-Fi

Waiter handhelds regularly lose signal walking between indoor tables and patios. Every mutating command uses a client-generated idempotency key plus optimistic versioning on the target tab:

```mermaid
sequenceDiagram
    participant H as Handheld
    participant S as Primary Server
    participant P as Payment / Fiscal Adapter

    H->>S: Command (idempotency key + expected version)
    Note over S: Single SQLite transaction:<br/>check ledger, check version, save pending attempt
    S->>P: External terminal / fiscal call
    P-->>S: Approved
    Note over S: Commit result + append journal entry
    S--xH: Wi-Fi drop (response lost)

    H->>S: Retry (same key + identical payload)
    Note over S: Key + payload hash match -> replay saved response
    S-->>H: Original approved result
```

If a key is reused with a different payload, the server rejects it as a conflict. If two waiters edit the same tab concurrently, the stale version fails fast instead of overwriting items. External terminal/fiscal/print calls persist a `pending` state before I/O so an unexpected crash recovers them explicitly as `unknown` for reconciliation rather than guessing.

## Cloud admin separation

The admin portal runs on React, Vite, and PostgreSQL with Row-Level Security and MFA-enforced policies. The sync worker reads from an isolated SQLite snapshot and tracks replication by journal sequence/hash cursor instead of wall-clock time, so clock adjustments cannot stall sync and database divergence is detected immediately. Portal migrations and RLS rules are also tested locally against embedded PostgreSQL (`PGlite`) and Playwright in CI.
