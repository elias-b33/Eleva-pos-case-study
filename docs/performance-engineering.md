# Performance and memory bounds

Loading everything into memory works fine on a dev database with 20 orders. Once we tested against a realistic multi-month database on a capped heap, things broke fast.

## Benchmark setup

- **Dataset:** 120 business days × 90 sales/day = **117,054 hash-chained journal entries** (**489 MB** SQLite file)
- **JVM heap cap:** `-Xmx192m` (chosen to reflect constrained Android POS memory budgets; measured on a test workstation, with handheld traffic profiled on emulator)

### Before vs. after

| Operation | Node before | Node after | Java `-Xmx192m` before | Java `-Xmx192m` after |
|---|---|---|---|---|
| Startup (anchored) | 3.4 s (full scan) | **0.35–0.47 s** | 5.4 s | **0.32–0.71 s** |
| Full bootstrap | 105.7 MB · 1.53 s | **2.4 MB · 36 ms** | OOM | **2.4 MB · 94 ms** |
| Single-day journal export | 9.9 s *(10.2 s stall)* | **0.51 s** *(23 ms)* | OOM | **0.24 s** *(24 ms)* |
| Journal listing | 192 MB · 3.3 s | **553 KB · 5 ms** | OOM | **6 ms** |
| Online backup | 6.1 s *(4.37 s stall)* | **5.1–5.6 s** *(7–31 ms)* | — | — |

*(Italic values are the longest concurrent health-check latency seen by another terminal during the operation.)*

### Handheld traffic during a busy evening (175 tabs)

| Payload | Size |
|---|---|
| Full `service` snapshot (uncompressed) | 2,012,089 B (~2.0 MB) |
| Scoped `lite` snapshot + gzip | **30,733 B (~30 KB)** |
| Incremental delta for 1 changed tab | **957 B** |

## What actually fixed it

1. **Anchored boot + background full scan.** Day-close advances a persisted journal checkpoint anchor. Boot only verifies entries after that anchor (dropping startup from 5.4 s to under a second), then runs a full constant-memory scan on an isolated read snapshot in the background.
2. **Scoped bootstraps and cursor pagination.** Hydrating 120 days at once pushed bootstrap responses past 100 MB and OOM'd the 192 MB JVM. Splitting hydration into `full`, `service`, and `lite` scopes and moving historical reports/journal views behind cursor pagination cut bootstrap to 2.4 MB.
3. **Sequenced SSE change hints.** Instead of telling every handheld to re-download the world on every tap, SSE pushes small sequenced hints listing only touched tab IDs. Clients fetch and patch just those tabs (~1 KB), falling back to a compressed `lite` snapshot only on a sequence gap. Each SSE stream gets its own bounded write queue so a stalled Wi-Fi client never blocks other terminals.
4. **Batched snapshot exports and worker backups.** Materializing huge JSON/XML exports in memory OOM'd Java and froze Node for 10 seconds. Locking a read snapshot, decoding rows in bounded batches, and running online backups on a dedicated worker connection brought concurrent request stalls down from multi-second freezes to ~25 ms.
