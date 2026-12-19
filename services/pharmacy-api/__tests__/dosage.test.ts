import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearDosageCache,
  DOSAGE_CACHE_MAX_ENTRIES,
  dosageScopeFromRequest,
  getDosageCacheSize,
  resolveRequestedDosage,
} from '../dosage.ts';

describe('Pharmacy dosage round-trip', () => {
  beforeEach(() => {
    clearDosageCache();
  });

  it('stores and returns the per-drug dosage from the request (single tenant)', () => {
    expect(resolveRequestedDosage('lisinopril', '10mg')).toBe('10mg');
    expect(resolveRequestedDosage('lisinopril')).toBe('10mg');
  });

  it('does not leak one recipient\'s dosage to another recipient on the same drug', () => {
    expect(resolveRequestedDosage('lisinopril', '40mg', 'recipient-a')).toBe('40mg');

    // Recipient B never supplied a dosage, so A's 40mg must not appear for them.
    expect(resolveRequestedDosage('lisinopril', undefined, 'recipient-b')).toBe('unspecified');

    // B's own dosage round-trips for B only; A is unaffected.
    expect(resolveRequestedDosage('lisinopril', '5mg', 'recipient-b')).toBe('5mg');
    expect(resolveRequestedDosage('lisinopril', undefined, 'recipient-a')).toBe('40mg');
    expect(resolveRequestedDosage('lisinopril', undefined, 'recipient-b')).toBe('5mg');
  });

  it('keeps a default (no-scope) tenant isolated from explicitly scoped tenants', () => {
    expect(resolveRequestedDosage('metformin', '500mg')).toBe('500mg');
    expect(resolveRequestedDosage('metformin', undefined, 'tenant-b')).toBe('unspecified');
    expect(resolveRequestedDosage('metformin')).toBe('500mg');
  });

  it('bounds the backing store under high-cardinality drug names', () => {
    const total = DOSAGE_CACHE_MAX_ENTRIES + 500;
    for (let i = 0; i < total; i += 1) {
      resolveRequestedDosage(`drug-${i}`, `dose-${i}mg`);
    }

    expect(getDosageCacheSize()).toBeLessThanOrEqual(DOSAGE_CACHE_MAX_ENTRIES);
    expect(getDosageCacheSize()).toBe(DOSAGE_CACHE_MAX_ENTRIES);
  });

  it('keeps legitimately repeated drug names cached under eviction pressure', () => {
    // Simulate real traffic: a frequently-used drug is queried repeatedly while
    // a flood of unique (garbage-like) names pushes evictions. LRU keeps the
    // hot entry because it is refreshed more recently than the garbage.
    for (let i = 0; i < DOSAGE_CACHE_MAX_ENTRIES + 200; i += 1) {
      if (i % 20 === 0) {
        expect(resolveRequestedDosage('atorvastatin', '20mg')).toBe('20mg');
      }
      resolveRequestedDosage(`garbage-${i}`, 'x');
    }

    expect(resolveRequestedDosage('atorvastatin')).toBe('20mg');
    // Re-supplying the dosage round-trips as before.
    expect(resolveRequestedDosage('atorvastatin', '20mg')).toBe('20mg');
    expect(resolveRequestedDosage('atorvastatin')).toBe('20mg');
    expect(getDosageCacheSize()).toBeLessThanOrEqual(DOSAGE_CACHE_MAX_ENTRIES);
  });

  it('derives the scope from the x-recipient-id request header', () => {
    const req = { header: (name: string) => (name === 'x-recipient-id' ? 'rosa' : undefined) };
    expect(dosageScopeFromRequest(req)).toBe('rosa');
    expect(dosageScopeFromRequest({ header: () => undefined })).toBeUndefined();
  });
});

