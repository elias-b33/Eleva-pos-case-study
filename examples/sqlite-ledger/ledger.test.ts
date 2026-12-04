import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  KeyConflictError,
  LedgerIntegrityError,
  SqliteLedgerStore,
  StaleVersionError,
} from "./ledger.ts";

test("atomic idempotent writes, optimistic versions, and anchored verification", () => {
  const store = new SqliteLedgerStore(":memory:");
  try {
    const opened = store.openTab({
      idempotencyKey: "k-open-1",
      tabId: "t1",
      ts: "2026-11-10T18:00:00Z",
    });
    assert.equal(opened.replayed, false);
    assert.equal(opened.tab.version, 1);

    // Retry with identical key replays without duplicating ledger entries.
    const openedRetry = store.openTab({
      idempotencyKey: "k-open-1",
      tabId: "t1",
      ts: "2026-11-10T18:00:00Z",
    });
    assert.equal(openedRetry.replayed, true);
    assert.equal(store.ledgerCount(), 1);

    // Reusing an idempotency key with different payload fails.
    assert.throws(
      () =>
        store.openTab({
          idempotencyKey: "k-open-1",
          tabId: "t2",
          ts: "2026-11-10T18:00:00Z",
        }),
      KeyConflictError,
    );

    const added = store.addItem({
      idempotencyKey: "k-item-1",
      tabId: "t1",
      expectedVersion: 1,
      item: "Pasta",
      priceMinor: 18_500,
      ts: "2026-11-10T18:01:00Z",
    });
    assert.equal(added.tab.version, 2);

    // Stale version from another handheld is rejected cleanly.
    assert.throws(
      () =>
        store.addItem({
          idempotencyKey: "k-item-stale",
          tabId: "t1",
          expectedVersion: 1,
          item: "Water",
          priceMinor: 3_500,
          ts: "2026-11-10T18:01:05Z",
        }),
      StaleVersionError,
    );

    const cp = store.advanceCheckpoint();
    assert.ok(cp);
    assert.equal(cp.seq, 2);

    const closed = store.closeTab({
      idempotencyKey: "k-close-1",
      tabId: "t1",
      expectedVersion: 2,
      ts: "2026-11-10T18:30:00Z",
    });
    assert.equal(closed.tab.status, "closed");

    const tailCheck = store.verifyChain(cp);
    assert.equal(tailCheck.ok, true);
    assert.equal(tailCheck.checked, 1);

    const fullCheck = store.verifyChain(null);
    assert.equal(fullCheck.ok, true);
    assert.equal(fullCheck.checked, 3);
    assert.equal(fullCheck.tailHash, tailCheck.tailHash);

    const snapCheck = store.verifyClosedTabSnapshots();
    assert.equal(snapCheck.ok, true);
    assert.equal(snapCheck.checked, 1);
  } finally {
    store.close();
  }
});

test("on-disk WAL triggers block UPDATE, DELETE, and INSERT OR REPLACE even with recursive_triggers OFF", () => {
  const dir = mkdtempSync(join(tmpdir(), "eleva-ledger-demo-"));
  const dbFile = join(dir, "ledger.sqlite");

  const store = new SqliteLedgerStore(dbFile);
  let attackerConn: DatabaseSync | null = null;
  try {
    assert.equal(store.journalMode(), "wal");

    store.openTab({ idempotencyKey: "k1", tabId: "t1", ts: "2026-11-10T19:00:00Z" });
    store.addItem({
      idempotencyKey: "k2",
      tabId: "t1",
      expectedVersion: 1,
      item: "Risotto",
      priceMinor: 21_500,
      ts: "2026-11-10T19:02:00Z",
    });
    store.closeTab({
      idempotencyKey: "k3",
      tabId: "t1",
      expectedVersion: 2,
      ts: "2026-11-10T19:40:00Z",
    });

    // Separate connection with SQLite's default recursive_triggers = OFF.
    attackerConn = new DatabaseSync(dbFile);
    attackerConn.exec("PRAGMA recursive_triggers = OFF;");

    assert.throws(
      () => attackerConn!.exec("UPDATE demo_ledger SET data = '{}' WHERE seq = 1;"),
      /immutable/i,
    );
    assert.throws(
      () => attackerConn!.exec("DELETE FROM demo_ledger WHERE seq = 1;"),
      /cannot be deleted/i,
    );
    assert.throws(
      () =>
        attackerConn!.exec(
          "INSERT OR REPLACE INTO demo_ledger (seq, ts, kind, ref, data, prev_hash, entry_hash) VALUES (1, '2026-11-10T19:00:00Z', 'fake', 't1', '{}', '0', '0');",
        ),
      /cannot be replaced/i,
    );

    assert.throws(
      () => attackerConn!.exec("UPDATE demo_tabs SET total_minor = 0 WHERE id = 't1';"),
      /immutable/i,
    );
    assert.throws(
      () => attackerConn!.exec("DELETE FROM demo_tabs WHERE id = 't1';"),
      /cannot be deleted/i,
    );
    assert.throws(
      () =>
        attackerConn!.exec(
          "INSERT OR REPLACE INTO demo_tabs (id, version, status, total_minor, items_json) VALUES ('t1', 99, 'open', 0, '[]');",
        ),
      /cannot be replaced/i,
    );
  } finally {
    attackerConn?.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("offline corruption is caught by verifyChain and latches writes closed", () => {
  const store = new SqliteLedgerStore(":memory:");
  try {
    store.openTab({ idempotencyKey: "k1", tabId: "t1", ts: "2026-11-10T20:00:00Z" });
    store.closeTab({
      idempotencyKey: "k2",
      tabId: "t1",
      expectedVersion: 1,
      ts: "2026-11-10T20:10:00Z",
    });

    // Simulate out-of-band file corruption by dropping triggers on the raw handle.
    const raw = store.rawDatabase();
    raw.exec("DROP TRIGGER demo_ledger_no_update;");
    raw.exec("UPDATE demo_ledger SET data = '{\"tampered\":true}' WHERE seq = 1;");

    const report = store.verifyChain(null);
    assert.equal(report.ok, false);
    assert.match(report.reason ?? "", /Hash mismatch at seq 1/i);

    // Subsequent writes fail closed once integrity has tripped.
    assert.throws(
      () => store.openTab({ idempotencyKey: "k3", tabId: "t2", ts: "2026-11-10T20:15:00Z" }),
      LedgerIntegrityError,
    );
  } finally {
    store.close();
  }
});
