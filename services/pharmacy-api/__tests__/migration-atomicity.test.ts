/**
 * Migration atomicity tests for services/pharmacy-api/db.ts.
 *
 * migrate() used to issue one bare db.exec() containing every CREATE TABLE /
 * CREATE INDEX statement. If the process died after the first CREATE TABLE,
 * the on-disk store was left with a half-created schema. These tests prove the
 * migration now runs inside an explicit BEGIN/COMMIT/ROLLBACK transaction:
 * a failure part-way through rolls back every earlier DDL statement too.
 */

import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

const { MIGRATION_STATEMENTS, runMigrations, createPharmacyPricingStore } =
  await import("../db.ts");

/** Every user-created object currently in the database. */
function schemaObjects(db: any): string[] {
  return (
    db
      .prepare(
        "SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as { type: string; name: string }[]
  ).map((row) => `${row.type}:${row.name}`);
}

describe("pharmacy schema migration", () => {
  it("creates the full schema on the successful path", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");

    runMigrations(db);

    expect(schemaObjects(db)).toEqual([
      "index:idx_prices_drug_name",
      "index:idx_prices_pharmacy_id",
      "table:drugs",
      "table:pharmacies",
      "table:prices",
    ]);

    // The tables are usable after commit (foreign keys and constraints intact).
    db.exec("INSERT INTO pharmacies (id, name, distance_miles) VALUES ('cvs-1', 'CVS', 0.5)");
    db.exec("INSERT INTO drugs (name, display_name) VALUES ('aspirin', 'Aspirin')");
    db.exec("INSERT INTO prices (drug_name, pharmacy_id, price) VALUES ('aspirin', 'cvs-1', 4.99)");
    expect(
      (db.prepare("SELECT COUNT(*) AS count FROM prices").get() as { count: number })
        .count,
    ).toBe(1);

    db.close();
  });

  it("rolls back every DDL statement when interrupted mid-migration", () => {
    const realDb = new DatabaseSync(":memory:");
    realDb.exec("PRAGMA foreign_keys = ON");
    const calls: string[] = [];

    // Simulate the process being killed after the first two CREATE TABLEs:
    // statements 0 and 1 are applied inside the open transaction, then the
    // third statement throws before it can execute.
    const interruptedDb = {
      exec(sql: string) {
        calls.push(sql);
        if (sql === MIGRATION_STATEMENTS[2]) {
          throw new Error("simulated interruption during migration");
        }
        return realDb.exec(sql);
      },
      prepare(sql: string) {
        return realDb.prepare(sql);
      },
    };

    expect(() => runMigrations(interruptedDb)).toThrow(
      /simulated interruption during migration/,
    );

    // BEGIN was opened, the two earlier statements ran, then ROLLBACK (never
    // COMMIT) closed the transaction.
    expect(calls).toEqual([
      "BEGIN",
      MIGRATION_STATEMENTS[0],
      MIGRATION_STATEMENTS[1],
      MIGRATION_STATEMENTS[2],
      "ROLLBACK",
    ]);
    expect(calls).not.toContain("COMMIT");

    // No partial schema survived the interruption.
    expect(schemaObjects(realDb)).toEqual([]);
    realDb.close();
  });

  it("keeps the constructor's successful path unchanged", () => {
    const store = createPharmacyPricingStore({
      dbPath: ":memory:",
      seedData: { pharmacies: [], drugs: [], prices: [] },
    });
    expect(store.getDrugCount()).toBe(0);
    expect(store.listPharmacies()).toEqual([]);
    store.close();
  });
});
