/**
 * Per-drug dosage round-trip cache used by /pharmacy/compare.
 *
 * This used to be a single process-wide `Map<string, string>` keyed only by the
 * normalized drug name. That had two problems:
 *
 *   1. Cross-tenant leak — a dosage submitted for one recipient silently became
 *      the default for every other recipient/caregiver querying the same drug.
 *   2. Unbounded growth — every distinct normalized drug string (including
 *      attacker-supplied garbage) was retained for the life of the process.
 *
 * Both are fixed here:
 *   - Entries are keyed by (scope, drug). `scope` is the recipient/caregiver/
 *     tenant identifier supplied by the caller. Callers without a tenant
 *     dimension use DEFAULT_SCOPE, preserving the original single-tenant
 *     round-trip behavior.
 *   - The store is capped at MAX_ENTRIES with an LRU eviction policy: every read
 *     or write refreshes an entry's recency, and the least-recently-used entry
 *     is dropped once the cap is exceeded. Repeated legitimate drug names stay
 *     hot; a flood of unique names cannot grow the map without bound.
 */

const DEFAULT_SCOPE = "default";
const MAX_ENTRIES = 512;

const dosageByScopeAndDrug = new Map<string, string>();

function normalizeScope(scope: string | undefined): string {
  return (scope?.trim() || DEFAULT_SCOPE).toLowerCase();
}

function cacheKey(normalizedScope: string, normalizedDrug: string): string {
  // NUL separates the two components so no (scope, drug) pair can collide with
  // a different pair that happens to contain the separator text.
  return `${normalizedScope}\u0000${normalizedDrug}`;
}

/**
 * Extract the recipient/tenant scope from an incoming request. The optional
 * `x-recipient-id` header identifies the household making the query; requests
 * without it fall back to the default single-tenant scope.
 */
export function dosageScopeFromRequest(req: {
  header(name: string): string | undefined;
}): string | undefined {
  return req.header("x-recipient-id");
}

export function resolveRequestedDosage(
  drug: string,
  dosage?: string,
  scope?: string,
) {
  const normalizedDrug = drug.toLowerCase().trim();
  const key = cacheKey(normalizeScope(scope), normalizedDrug);

  const supplied = dosage?.trim();
  const resolved = supplied || dosageByScopeAndDrug.get(key) || "unspecified";

  // Delete + set moves the key to the end of the Map, which is our LRU ordering.
  dosageByScopeAndDrug.delete(key);
  dosageByScopeAndDrug.set(key, resolved);

  while (dosageByScopeAndDrug.size > MAX_ENTRIES) {
    const oldest = dosageByScopeAndDrug.keys().next();
    if (oldest.done) break;
    dosageByScopeAndDrug.delete(oldest.value);
  }

  return resolved;
}

/** Current number of cached (scope, drug) entries. Exposed for tests/ops. */
export function getDosageCacheSize(): number {
  return dosageByScopeAndDrug.size;
}

/** Clear all cached dosages (useful for test isolation). */
export function clearDosageCache(): void {
  dosageByScopeAndDrug.clear();
}

export const DOSAGE_CACHE_MAX_ENTRIES = MAX_ENTRIES;
