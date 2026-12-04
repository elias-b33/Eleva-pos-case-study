# Dual-runtime conformance (TypeScript ↔ Java 17)

The server started as a TypeScript/Node codebase (`Fastify` + `better-sqlite3`), then had to move onto Android POS hardware as a zero-dependency Java 17 server (`kassa-core`).

Rewriting fiscal and accounting logic in a second language is easy to get 99% right and painfully hard to get 100% right. Small differences in JSON key ordering, number formatting, lone UTF-16 surrogates, rounding tie-breaks, or daylight-saving transitions quietly break hash chains or reports.

## How we kept both runtimes byte-identical

```mermaid
flowchart LR
    TS["TypeScript Reference Server"] -->|"Deterministic clock"| Goldens[("757 Compressed Golden Fixtures\n(.json.gz HTTP + SQLite dumps)")]
    Java["Embedded Java 17 Server"] -->|"Live HTTP + SQLite"| Harness["Conformance Harness"]
    Goldens --> Harness
    Harness --> Diff{"Byte-identical\ntranscript & DB check"}
    Harness --> XSD{"Offline fiscal\nXML / XSD check"}
```

Key pieces that actually caught bugs:

1. **Deterministic clocks and full state dumps.** Both runtimes take an injected clock during conformance runs. The harness fires real HTTP requests against the Java server, normalizes generated IDs/timestamps, and diffs both the HTTP transcript and a full SQLite dump (schema, rows in insertion order, counters, command ledger, and every journal hash) against recorded baselines from the Node reference server.
2. **Matching V8 JSON behavior in pure Java.** Because canonical payloads feed directly into SHA-256 digests, the Java core includes a small custom JSON serializer matching V8 key ordering and ECMAScript number formatting instead of pulling in a heavy third-party mapper.
3. **UTF-16 surrogate checks.** Rejecting lone surrogates up front avoids SQLite silently rewriting them into `U+FFFD` replacement characters, which otherwise breaks downstream digest checks.
4. **Seeded differential fuzzing across DST changes.** Beyond hand-written scenarios, seeded scripts generate hundreds of randomized tab, discount, fractional-split, tip, refund, and multi-day open/close sequences, including five-day runs spanning both spring and autumn DST shifts and primary-device handovers.
5. **Offline XSD validation.** Journal XML exports from conformance runs are validated offline with Python (`lxml`, no network, no external entities, `DOCTYPE` rejected) against official fiscal schemas.

## Live example in this repo

[`examples/java-parity/`](../examples/java-parity/) contains a standalone zero-dependency Java 17 implementation (`MoneyCore.java`) paired with `run-parity.ts`, which compiles with `--release 17` and verifies 500 seeded multi-line orders and 100 chained Unicode SHA-256 ledger entries byte-for-byte against TypeScript on every CI run.

## Private repo test footprint

| Area | Files |
|---|---|
| TypeScript / TSX codebase | 616 files (296 TypeScript test files) |
| Java 17 / Android codebase | 587 files (379 Java unit & instrumented test files) |
| Golden conformance fixtures | 757 `.json.gz` transcripts |
| CI | GitHub Actions on `ubuntu-latest` + `windows-latest`, Android Gradle lint/unit builds, Playwright portal tests |
