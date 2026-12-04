// SQLite-backed append-only hash-chained ledger with atomic idempotent writes,
// optimistic concurrency, and database-level immutability triggers.
// Uses Node 24's built-in node:sqlite (zero external dependencies).

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const GENESIS_HASH = "0".repeat(64);

export class KeyConflictError extends Error {
  constructor(key: string) {
    super(`Idempotency key "${key}" already used with a different payload`);
    this.name = "KeyConflictError";
  }
}

export class StaleVersionError extends Error {
  constructor(tabId: string, expected: number, actual: number) {
    super(`Tab "${tabId}" version conflict: expected ${expected}, actual ${actual}`);
    this.name = "StaleVersionError";
  }
}

export class LedgerIntegrityError extends Error {
  constructor(reason: string) {
    super(`Ledger integrity failure: ${reason}`);
    this.name = "LedgerIntegrityError";
  }
}

export interface TabRow {
  readonly id: string;
  readonly version: number;
  readonly status: "open" | "closed";
  readonly totalMinor: number;
  readonly items: readonly string[];
}

export interface LedgerEntry {
  readonly seq: number;
  readonly ts: string;
  readonly kind: string;
  readonly ref: string;
  readonly data: string;
  readonly prevHash: string;
  readonly entryHash: string;
}

export interface Checkpoint {
  readonly seq: number;
  readonly entryHash: string;
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly checked: number;
  readonly tailHash: string;
  readonly reason?: string;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(",")}}`;
}

export function hashLedgerEntry(entry: {
  seq: number;
  ts: string;
  kind: string;
  ref: string;
  data: string;
  prevHash: string;
}): string {
  const preimage = canonicalJson({
    seq: entry.seq,
    ts: entry.ts,
    kind: entry.kind,
    ref: entry.ref,
    data: entry.data,
    prevHash: entry.prevHash,
  });
  return createHash("sha256").update(preimage, "utf8").digest("hex");
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS demo_tabs (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open', 'closed')),
  total_minor INTEGER NOT NULL,
  items_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS demo_ledger (
  seq INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  data TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS demo_idempotency (
  idempotency_key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS demo_checkpoints (
  name TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  entry_hash TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS demo_ledger_no_update
BEFORE UPDATE ON demo_ledger
BEGIN
  SELECT RAISE(ABORT, 'demo_ledger rows are immutable');
END;

CREATE TRIGGER IF NOT EXISTS demo_ledger_no_delete
BEFORE DELETE ON demo_ledger
BEGIN
  SELECT RAISE(ABORT, 'demo_ledger rows cannot be deleted');
END;

-- Standard SQLite connections default to recursive_triggers = OFF, which allows
-- INSERT OR REPLACE to delete an existing row without firing BEFORE DELETE.
-- A BEFORE INSERT guard blocks replacement regardless of connection pragmas.
CREATE TRIGGER IF NOT EXISTS demo_ledger_no_replace
BEFORE INSERT ON demo_ledger
WHEN EXISTS (SELECT 1 FROM demo_ledger WHERE seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'demo_ledger rows cannot be replaced');
END;

CREATE TRIGGER IF NOT EXISTS demo_closed_tab_no_update
BEFORE UPDATE ON demo_tabs
WHEN OLD.status = 'closed'
BEGIN
  SELECT RAISE(ABORT, 'closed tabs are immutable');
END;

CREATE TRIGGER IF NOT EXISTS demo_closed_tab_no_delete
BEFORE DELETE ON demo_tabs
WHEN OLD.status = 'closed'
BEGIN
  SELECT RAISE(ABORT, 'closed tabs cannot be deleted');
END;

CREATE TRIGGER IF NOT EXISTS demo_closed_tab_no_replace
BEFORE INSERT ON demo_tabs
WHEN EXISTS (SELECT 1 FROM demo_tabs WHERE id = NEW.id AND status = 'closed')
BEGIN
  SELECT RAISE(ABORT, 'closed tabs cannot be replaced');
END;
`;

export class SqliteLedgerStore {
  readonly #db: DatabaseSync;
  #txDepth = 0;
  #integrityBlockedReason: string | null = null;

  constructor(filename = ":memory:") {
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA synchronous = FULL;");
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#db.exec("PRAGMA recursive_triggers = ON;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA_SQL);
  }

  close(): void {
    this.#db.close();
  }

  journalMode(): string {
    const row = this.#db.prepare("PRAGMA journal_mode;").get() as { journal_mode: string };
    return row.journal_mode;
  }

  // Expose raw handle only for tamper-simulation tests in this demo.
  rawDatabase(): DatabaseSync {
    return this.#db;
  }

  // Run fn inside BEGIN IMMEDIATE (or a nested SAVEPOINT) so concurrent writers
  // serialize cleanly without mid-transaction SQLITE_BUSY upgrades.
  atomic<T>(fn: () => T): T {
    const depth = this.#txDepth;
    const sp = `sp_${depth}`;
    if (depth === 0) {
      this.#db.exec("BEGIN IMMEDIATE;");
    } else {
      this.#db.exec(`SAVEPOINT ${sp};`);
    }
    this.#txDepth = depth + 1;
    try {
      const result = fn();
      if (depth === 0) {
        this.#db.exec("COMMIT;");
      } else {
        this.#db.exec(`RELEASE SAVEPOINT ${sp};`);
      }
      return result;
    } catch (err) {
      if (depth === 0) {
        this.#db.exec("ROLLBACK;");
      } else {
        this.#db.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
      }
      throw err;
    } finally {
      this.#txDepth = depth;
    }
  }

  getTab(id: string): TabRow | null {
    const row = this.#db
      .prepare("SELECT id, version, status, total_minor, items_json FROM demo_tabs WHERE id = ?")
      .get(id) as
      | { id: string; version: number; status: "open" | "closed"; total_minor: number; items_json: string }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      version: row.version,
      status: row.status,
      totalMinor: row.total_minor,
      items: JSON.parse(row.items_json) as string[],
    };
  }

  openTab(input: { idempotencyKey: string; tabId: string; ts: string }): {
    replayed: boolean;
    tab: TabRow;
  } {
    this.#assertHealthy();
    return this.#runIdempotent(input.idempotencyKey, "tab.open", input, () => {
      const tab: TabRow = { id: input.tabId, version: 1, status: "open", totalMinor: 0, items: [] };
      this.#db
        .prepare(
          "INSERT INTO demo_tabs (id, version, status, total_minor, items_json) VALUES (?, ?, ?, ?, ?)",
        )
        .run(tab.id, tab.version, tab.status, tab.totalMinor, JSON.stringify(tab.items));
      this.#appendLedger(input.ts, "tab.open", tab.id, { tabId: tab.id });
      return tab;
    });
  }

  addItem(input: {
    idempotencyKey: string;
    tabId: string;
    expectedVersion: number;
    item: string;
    priceMinor: number;
    ts: string;
  }): { replayed: boolean; tab: TabRow } {
    this.#assertHealthy();
    return this.#runIdempotent(input.idempotencyKey, "tab.add_item", input, () => {
      const current = this.getTab(input.tabId);
      if (!current) throw new Error(`Tab "${input.tabId}" not found`);
      if (current.status !== "open") throw new Error(`Tab "${input.tabId}" is closed`);
      if (current.version !== input.expectedVersion) {
        throw new StaleVersionError(input.tabId, input.expectedVersion, current.version);
      }

      const next: TabRow = {
        id: current.id,
        version: current.version + 1,
        status: "open",
        totalMinor: current.totalMinor + input.priceMinor,
        items: [...current.items, input.item],
      };

      // Always UPDATE explicitly instead of INSERT OR REPLACE.
      this.#db
        .prepare("UPDATE demo_tabs SET version = ?, total_minor = ?, items_json = ? WHERE id = ?")
        .run(next.version, next.totalMinor, JSON.stringify(next.items), next.id);

      this.#appendLedger(input.ts, "tab.add_item", next.id, {
        item: input.item,
        priceMinor: input.priceMinor,
        version: next.version,
      });
      return next;
    });
  }

  closeTab(input: {
    idempotencyKey: string;
    tabId: string;
    expectedVersion: number;
    ts: string;
  }): { replayed: boolean; tab: TabRow } {
    this.#assertHealthy();
    return this.#runIdempotent(input.idempotencyKey, "tab.close", input, () => {
      const current = this.getTab(input.tabId);
      if (!current) throw new Error(`Tab "${input.tabId}" not found`);
      if (current.status !== "open") throw new Error(`Tab "${input.tabId}" is already closed`);
      if (current.version !== input.expectedVersion) {
        throw new StaleVersionError(input.tabId, input.expectedVersion, current.version);
      }

      const next: TabRow = { ...current, version: current.version + 1, status: "closed" };
      this.#db
        .prepare("UPDATE demo_tabs SET version = ?, status = 'closed' WHERE id = ?")
        .run(next.version, next.id);

      this.#appendLedger(input.ts, "tab.close", next.id, {
        totalMinor: next.totalMinor,
        items: next.items,
        version: next.version,
      });
      return next;
    });
  }

  checkpoint(): Checkpoint | null {
    const row = this.#db
      .prepare("SELECT seq, entry_hash FROM demo_checkpoints WHERE name = 'ledger'")
      .get() as { seq: number; entry_hash: string } | undefined;
    return row ? { seq: row.seq, entryHash: row.entry_hash } : null;
  }

  // Verify entries since the current checkpoint and move the checkpoint forward.
  advanceCheckpoint(): Checkpoint | null {
    return this.atomic(() => {
      const current = this.checkpoint();
      const report = this.verifyChain(current);
      if (!report.ok) {
        this.#integrityBlockedReason = report.reason ?? "unknown chain error";
        throw new LedgerIntegrityError(this.#integrityBlockedReason);
      }
      const tail = this.#db
        .prepare("SELECT seq, entry_hash FROM demo_ledger ORDER BY seq DESC LIMIT 1")
        .get() as { seq: number; entry_hash: string } | undefined;
      if (!tail) return null;

      this.#db
        .prepare(
          `INSERT INTO demo_checkpoints (name, seq, entry_hash) VALUES ('ledger', ?, ?)
           ON CONFLICT(name) DO UPDATE SET seq = excluded.seq, entry_hash = excluded.entry_hash`,
        )
        .run(tail.seq, tail.entry_hash);

      return { seq: tail.seq, entryHash: tail.entry_hash };
    });
  }

  // Stream through ledger rows with constant memory via StatementSync.iterate().
  verifyChain(anchor: Checkpoint | null = null): VerifyReport {
    let expectedSeq = 1;
    let expectedPrev = GENESIS_HASH;

    if (anchor) {
      const anchorRow = this.#db
        .prepare("SELECT entry_hash FROM demo_ledger WHERE seq = ?")
        .get(anchor.seq) as { entry_hash: string } | undefined;
      if (!anchorRow || anchorRow.entry_hash !== anchor.entryHash) {
        const reason = `Checkpoint mismatch at seq ${anchor.seq}`;
        this.#integrityBlockedReason = reason;
        return { ok: false, checked: 0, tailHash: expectedPrev, reason };
      }
      expectedSeq = anchor.seq + 1;
      expectedPrev = anchor.entryHash;
    }

    const stmt = this.#db.prepare(
      "SELECT seq, ts, kind, ref, data, prev_hash, entry_hash FROM demo_ledger WHERE seq >= ? ORDER BY seq ASC",
    );

    let checked = 0;
    for (const raw of stmt.iterate(expectedSeq)) {
      const row = raw as {
        seq: number;
        ts: string;
        kind: string;
        ref: string;
        data: string;
        prev_hash: string;
        entry_hash: string;
      };

      if (row.seq !== expectedSeq) {
        const reason = `Sequence gap: expected ${expectedSeq}, found ${row.seq}`;
        this.#integrityBlockedReason = reason;
        return { ok: false, checked, tailHash: expectedPrev, reason };
      }
      if (row.prev_hash !== expectedPrev) {
        const reason = `Broken chain link at seq ${row.seq}`;
        this.#integrityBlockedReason = reason;
        return { ok: false, checked, tailHash: expectedPrev, reason };
      }

      const recomputed = hashLedgerEntry({
        seq: row.seq,
        ts: row.ts,
        kind: row.kind,
        ref: row.ref,
        data: row.data,
        prevHash: row.prev_hash,
      });

      if (recomputed !== row.entry_hash) {
        const reason = `Hash mismatch at seq ${row.seq}`;
        this.#integrityBlockedReason = reason;
        return { ok: false, checked, tailHash: expectedPrev, reason };
      }

      expectedPrev = row.entry_hash;
      expectedSeq += 1;
      checked += 1;
    }

    return { ok: true, checked, tailHash: expectedPrev };
  }

  // Cross-check every closed tab row against its immutable tab.close ledger snapshot.
  verifyClosedTabSnapshots(): VerifyReport {
    const closedRows = this.#db
      .prepare("SELECT id, version, total_minor, items_json FROM demo_tabs WHERE status = 'closed'")
      .all() as { id: string; version: number; total_minor: number; items_json: string }[];

    const findClose = this.#db.prepare(
      "SELECT data FROM demo_ledger WHERE kind = 'tab.close' AND ref = ? ORDER BY seq DESC LIMIT 1",
    );

    let checked = 0;
    for (const tab of closedRows) {
      const entry = findClose.get(tab.id) as { data: string } | undefined;
      if (!entry) {
        const reason = `Closed tab "${tab.id}" has no matching tab.close ledger entry`;
        this.#integrityBlockedReason = reason;
        return { ok: false, checked, tailHash: GENESIS_HASH, reason };
      }
      const expected = canonicalJson({
        totalMinor: tab.total_minor,
        items: JSON.parse(tab.items_json),
        version: tab.version,
      });
      if (entry.data !== expected) {
        const reason = `Closed tab "${tab.id}" diverges from its tab.close ledger snapshot`;
        this.#integrityBlockedReason = reason;
        return { ok: false, checked, tailHash: GENESIS_HASH, reason };
      }
      checked += 1;
    }
    return { ok: true, checked, tailHash: GENESIS_HASH };
  }

  ledgerCount(): number {
    const row = this.#db.prepare("SELECT COUNT(*) AS c FROM demo_ledger").get() as { c: number };
    return row.c;
  }

  #assertHealthy(): void {
    if (this.#integrityBlockedReason) {
      throw new LedgerIntegrityError(this.#integrityBlockedReason);
    }
  }

  #runIdempotent(
    key: string,
    action: string,
    payload: unknown,
    fn: () => TabRow,
  ): { replayed: boolean; tab: TabRow } {
    const fingerprint = createHash("sha256")
      .update(canonicalJson({ action, payload }), "utf8")
      .digest("hex");

    return this.atomic(() => {
      const existing = this.#db
        .prepare("SELECT fingerprint, response_json FROM demo_idempotency WHERE idempotency_key = ?")
        .get(key) as { fingerprint: string; response_json: string } | undefined;

      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new KeyConflictError(key);
        }
        return { replayed: true, tab: JSON.parse(existing.response_json) as TabRow };
      }

      const tab = fn();
      this.#db
        .prepare(
          "INSERT INTO demo_idempotency (idempotency_key, fingerprint, response_json) VALUES (?, ?, ?)",
        )
        .run(key, fingerprint, JSON.stringify(tab));

      return { replayed: false, tab };
    });
  }

  #appendLedger(ts: string, kind: string, ref: string, dataObj: Record<string, unknown>): LedgerEntry {
    const last = this.#db
      .prepare("SELECT seq, entry_hash FROM demo_ledger ORDER BY seq DESC LIMIT 1")
      .get() as { seq: number; entry_hash: string } | undefined;

    const seq = last ? last.seq + 1 : 1;
    const prevHash = last ? last.entry_hash : GENESIS_HASH;
    const data = canonicalJson(dataObj);
    const entryHash = hashLedgerEntry({ seq, ts, kind, ref, data, prevHash });

    this.#db
      .prepare(
        "INSERT INTO demo_ledger (seq, ts, kind, ref, data, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(seq, ts, kind, ref, data, prevHash, entryHash);

    return { seq, ts, kind, ref, data, prevHash, entryHash };
  }
}
