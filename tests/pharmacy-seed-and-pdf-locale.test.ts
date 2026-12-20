import { describe, it, expect } from "vitest";
import { createPharmacyPricingStore } from "../services/pharmacy-api/db.ts";
import { PHARMACY_SEED_DATA } from "../services/pharmacy-api/seed.ts";
import { formatDateTime } from "../dashboard/src/i18n.ts";

describe("Pharmacy multi-zip seeding (#903)", () => {
  it("seeds all zip tiers from PRICING_DATABASE into SQLite pricing store", () => {
    const zipCodes = new Set(
      PHARMACY_SEED_DATA.prices
        .filter((p) => p.drug === "lisinopril")
        .map((p) => p.zipCode),
    );
    expect(zipCodes.has("90210")).toBe(true);
    expect(zipCodes.has("10001")).toBe(true);
    expect(zipCodes.has("33101")).toBe(true);

    const store = createPharmacyPricingStore({ dbPath: ":memory:" });
    try {
      const prices90210 = store.getPrices("lisinopril", "90210");
      const prices10001 = store.getPrices("lisinopril", "10001");
      const prices33101 = store.getPrices("lisinopril", "33101");

      expect(prices90210.find((p) => p.pharmacyId === "costco-001")?.price).toBe(3.5);
      expect(prices10001.find((p) => p.pharmacyId === "costco-001")?.price).toBe(4.2);
      expect(prices33101.find((p) => p.pharmacyId === "costco-001")?.price).toBe(3.1);
    } finally {
      store.close();
    }
  });
});

describe("PDF locale timestamp formatting (#850)", () => {
  it("formats Generated timestamp differently for en and es locales", () => {
    const fixedDate = new Date("2026-06-15T14:30:00Z");
    const enLabel = formatDateTime(fixedDate, "en");
    const esLabel = formatDateTime(fixedDate, "es");

    expect(enLabel).toBe(fixedDate.toLocaleString("en-US"));
    expect(esLabel).toBe(fixedDate.toLocaleString("es-ES"));
    expect(enLabel).not.toBe(esLabel);
  });
});
