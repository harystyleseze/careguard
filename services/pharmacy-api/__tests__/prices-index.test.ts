import { mkdtempSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

const { createPharmacyPricingStore } = await import('../db.ts');

describe('prices table indexing', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'careguard-prices-index-'));
    dbPath = path.join(tempDir, 'pricing.sqlite');
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('does not create a redundant single-column index on drug_name', () => {
    const store = createPharmacyPricingStore({ dbPath });
    const db = new DatabaseSync(dbPath, { readOnly: true });

    try {
      const indexes = (db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'prices'",
      ).all() as Array<{ name: string }>).map((row) => row.name);

      expect(indexes).not.toContain('idx_prices_drug_name');
      // The composite PRIMARY KEY's implicit index is the one that matters.
      expect(indexes).toContain('sqlite_autoindex_prices_1');
    } finally {
      db.close();
      store.close();
    }
  });

  it('uses the composite PK index for drug_name lookups without the redundant index', () => {
    const store = createPharmacyPricingStore({ dbPath });
    const db = new DatabaseSync(dbPath, { readOnly: true });

    try {
      const directPlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT * FROM prices WHERE drug_name = ?',
      ).all('lisinopril') as Array<{ detail: string }>;
      const directDetail = directPlan.map((row) => row.detail).join('\n');
      expect(directDetail).toContain('sqlite_autoindex_prices_1');
      expect(directDetail).not.toContain('idx_prices_drug_name');

      // The real /pharmacy/compare lookup joins drugs -> prices; its prices lookup
      // must still use the PK index (no regression in query planning).
      const joinPlan = db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT pr.price
        FROM prices pr
        INNER JOIN drugs d ON d.name = pr.drug_name
        INNER JOIN pharmacies p ON p.id = pr.pharmacy_id
        WHERE d.name = ?
        ORDER BY pr.price ASC, p.name ASC
      `).all('lisinopril') as Array<{ detail: string }>;
      const pricesStep = joinPlan
        .map((row) => row.detail)
        .find((detail) => detail.includes('prices'));
      expect(pricesStep).toContain('sqlite_autoindex_prices_1');
      expect(joinPlan.map((row) => row.detail).join('\n')).not.toContain(
        'idx_prices_drug_name',
      );
    } finally {
      db.close();
      store.close();
    }
  });

  it('drops the legacy redundant index when migrating an older database', () => {
    // Simulate a DB created by the previous version of the migration.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE drugs (
        name TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        default_dosage TEXT
      );
      CREATE TABLE pharmacies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        distance_miles REAL NOT NULL CHECK (distance_miles >= 0)
      );
      CREATE TABLE prices (
        drug_name TEXT NOT NULL REFERENCES drugs(name) ON DELETE CASCADE,
        pharmacy_id TEXT NOT NULL REFERENCES pharmacies(id) ON DELETE CASCADE,
        price REAL NOT NULL CHECK (price > 0),
        PRIMARY KEY (drug_name, pharmacy_id)
      );
      CREATE INDEX IF NOT EXISTS idx_prices_drug_name ON prices(drug_name);
    `);
    legacy.close();

    const store = createPharmacyPricingStore({ dbPath });
    const db = new DatabaseSync(dbPath, { readOnly: true });

    try {
      const indexes = (db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'prices'",
      ).all() as Array<{ name: string }>).map((row) => row.name);
      expect(indexes).not.toContain('idx_prices_drug_name');
    } finally {
      db.close();
      store.close();
    }
  });

  it('preserves query result correctness for drug_name lookups', () => {
    const store = createPharmacyPricingStore({ dbPath });
    try {
      const prices = store.getPrices('Lisinopril');
      expect(prices.length).toBeGreaterThan(0);
      expect(prices.every((price) => price.drug === 'lisinopril')).toBe(true);

      const sortedByPrice = [...prices].sort((a, b) => a.price - b.price);
      expect(prices.map((p) => p.price)).toEqual(sortedByPrice.map((p) => p.price));
    } finally {
      store.close();
    }
  });
});
