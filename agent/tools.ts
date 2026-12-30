/**
 * CareGuard Agent Tools — Real payment integrations on Stellar testnet
 *
 * Supports multiple care recipients via per-recipient data directories.
 *   data/recipients/<recipientId>/spending.json        (legacy, kept for compat)
 *   data/recipients/<recipientId>/transactions.jsonl   (append-only log, one JSON line per tx)
 *   data/recipients/<recipientId>/spending.snapshot.json (compacted every 100 transactions)
 *   data/recipients/<recipientId>/orders.json
 *   data/recipients/<recipientId>/policy.json
 *
 * x402 client: Signs Soroban auth entries, pays USDC per API query via OZ facilitator
 * MPP client: Signs Soroban transfers, pays pharmacies via MPP charge mode
 * Stellar USDC: Direct USDC transfers for bill payments via Horizon
 * Spending policy: Persisted to file, enforced before every payment.
 *   ⚠️  DO NOT COMMIT files under data/recipients/ — they contain
 *   live balances and transaction history. Add them to .gitignore and never
 *   include them in a PR. See data/README.md for details.
 *
 * Persistence strategy (Issue #205):
 *   - New transactions are appended as single JSON lines to transactions.jsonl.
 *   - Every SNAPSHOT_INTERVAL (100) transactions the full tracker state is
 *     compacted into spending.snapshot.json via an atomic rename.
 *   - On read: load the snapshot, then replay only the tail of the JSONL that
 *     was appended after the last compaction.
 *   - spending.json is still written on full saves for backward compatibility
 *     with any tooling that reads it directly.
 */

import "dotenv/config";
import { dirname } from "path";
import { AsyncMutex } from "../shared/async-mutex.ts";
import { getDataDir as resolveDataDir, getRecipientDir as resolveRecipientDir, getRecipientFile } from "./recipient-paths.ts";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  promises as fsPromises,
} from "fs";
import { z } from "zod";
import { strictInputSchema } from "./tool-schemas.ts";
import { logger } from "../shared/logger.ts";
import {
  resolveStellarNetwork,
  validateSignerKeyForNetwork,
} from "../shared/stellar-network.ts";
import {
  BillAuditValidationError,
  validateLineItems,
  type LineItem,
} from "../shared/bill-audit.ts";
import {
  Keypair,
  Networks,
  TransactionBuilder,
  Operation,
  Asset,
  Horizon,
  Account,
} from "@stellar/stellar-sdk";
import {
  type DisputeReasonTemplate,
  inferDisputeTemplate,
  formatDisputeLetter,
} from "../shared/dispute-templates.ts";
import {
  getMedicationHistory,
  recordDosageChange,
  getActiveDosageAtTime,
} from "../shared/medication-history.ts";
import { getProviderBillHistoryStore } from "../services/bill-audit-api/history.ts";
import {
  wrapFetchWithPayment,
  x402Client,
  decodePaymentResponseHeader,
} from "@x402/fetch";
import { createEd25519Signer, ExactStellarScheme } from "@x402/stellar";
import { createMppClient, type MppClientInstance } from "./mpp-client.ts";
import {
  STELLAR_TX_HASH_RE,
  TRANSACTION_CATEGORY,
  isTransactionCategory,
  normalizeTransactionCategory,
  type SpendingPolicy,
  type Transaction,
  STELLAR_MEMO_TEXT_MAX_BYTES,
} from "../shared/types.ts";
import { computeCategoryBreakdown } from "./spending-breakdown.ts";
import { SPENDING_TIMEZONE, getLocalDateStr, getLocalDayBounds } from "./tz.ts";
export { SPENDING_TIMEZONE, getLocalDateStr, getLocalDayBounds };
import { appendAuditEntry } from "../shared/audit-log.ts";
import { notify } from "../shared/notifications.ts";
import { createOrderRecord } from "../shared/order-status.ts";
export {
  getAdherenceStatus,
  confirmAdherenceReminder,
} from "./adherence-tools.ts";
import {
  x402SettlementsTotal,
  paymentsUsdcTotal,
  stellarTxSubmittedTotal,
  policyBlocksTotal,
  paymentRejectedTotal,
  agentSpendingUsd,
  agentTransactionsTotal,
  x402TxExtractionFailedTotal,
  stellarFeeBumpsTotal,
  stellarTxBadSeqRetriesTotal,
} from "../shared/metrics.ts";
import { getTargetFee } from "../shared/stellar-fee.ts";
import {
  assertMockNetworkAllowed,
  createMockReceipt,
  isMockNetwork,
} from "../shared/network-mode.ts";
import { FETCH_TOOL_RESULT_MAX_LIMIT } from "./tool-result.ts";
import {
  isMultisigRequired,
  createMultisigRequest,
  loadMultisigConfig,
  saveMultisigConfig,
  loadMultisigRequests,
  signAndSubmitMultisigRequest,
  rejectMultisigRequest,
} from "../shared/multisig.ts";
import {
  type MultisigConfig,
  type MultisigPendingRequest,
  type RecipientAllergy,
} from "../shared/types.ts";
import {
  checkMedicationAllergies,
  loadRecipientAllergies,
  addRecipientAllergy,
  removeRecipientAllergy,
  type AllergyCheckResult,
} from "../shared/allergies.ts";
import {
  runPriceWatchForRecipient,
  type PriceWatchResult,
} from "./price-watch.ts";
import {
  extractLineItemsFromBillImage,
  type OcrExtractionResult,
} from "../shared/bill-ocr.ts";
import { redactPII } from "../shared/redact.ts";
import {
  DEFAULT_RECIPIENT_ID,
  getCareRecipientsStore,
} from "../services/care-recipients/db.ts";
import {
  HANDOFF_NOTES_TOOL_DEFAULT,
  HANDOFF_NOTES_TOOL_MAX,
} from "./tool-input-validation.ts";

assertMockNetworkAllowed();

// Atomic file write helpers (Issues #203, #204)
function writeAtomically(filePath: string, content: string): void {
  const tempPath = `${filePath}.tmp-${Date.now()}`;
  try {
    writeFileSync(tempPath, content, "utf-8");
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      writeFileSync(filePath.slice(0, filePath.lastIndexOf("/")), "", "utf-8");
    } catch {}
    throw err;
  }
}

function rotateCorruptedFile(filePath: string): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const rotatedPath = `${filePath}.corrupt-${timestamp}`;
  try {
    renameSync(filePath, rotatedPath);
    logger.error(
      { filePath, rotatedPath },
      "[Persistence] Rotated corrupted file",
    );
  } catch (err) {
    logger.error(
      { filePath, err },
      "[Persistence] Failed to rotate corrupted file",
    );
  }
  return rotatedPath;
}

// Resolve Stellar network configuration
const STELLAR_CONFIG = resolveStellarNetwork();
const STELLAR_NETWORK_PASSPHRASE = STELLAR_CONFIG.networkPassphrase;
const HORIZON_URL = STELLAR_CONFIG.horizonUrl;

// Environment
const AGENT_SECRET_KEY = process.env.AGENT_SECRET_KEY;
const PHARMACY_API = process.env.PHARMACY_API_URL || "http://localhost:3001";
const BILL_AUDIT_API =
  process.env.BILL_AUDIT_API_URL || "http://localhost:3002";
const DRUG_INTERACTION_API =
  process.env.DRUG_INTERACTION_API_URL || "http://localhost:3003";
const PHARMACY_PAYMENT_API =
  process.env.PHARMACY_PAYMENT_API_URL || "http://localhost:3005";
const USDC_ISSUER =
  process.env.USDC_ISSUER ||
  "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

// On public network, USDC_ISSUER must be explicitly set.
// Falling back to the testnet issuer on mainnet causes silent incorrect balance reads
// (the issuer address is different on each network). See docs/security/asset-spoofing.md.
if (STELLAR_CONFIG.networkType === "public" && !process.env.USDC_ISSUER) {
  throw new Error(
    "USDC_ISSUER env var must be explicitly set when STELLAR_NETWORK=public. " +
      "Set it to the Circle USDC issuer for Stellar mainnet.",
  );
}

const MIN_FEE_STROOPS = 100;
const MAX_FEE_STROOPS = parseInt(process.env.MAX_FEE_STROOPS || "100000");
const STELLAR_TIMEBOUNDS_SECONDS = parseInt(
  process.env.STELLAR_TIMEBOUNDS_SECONDS || "60",
  10,
);

// Overall wall-clock budget for the fee-bump + retry path (issue #797):
// submitTransactionWithFeeBump's retries and fee-doublings must never, in
// aggregate, run past this many ms — a single submitTransaction call can
// itself block for up to its own timeoutMs, so without an outer budget the
// nested retry loops could keep resubmitting far past any caller's patience.
const FEE_BUMP_BUDGET_MS = 35_000;

/** Injectable clock so tests can simulate elapsed time without real sleeps. */
export interface RetryClock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
const REAL_CLOCK: RetryClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Thrown when the fee-bump/retry budget is exhausted before a submit could start. */
export class RetryBudgetExceededError extends Error {
  constructor(budgetMs: number) {
    super(
      `RETRY_BUDGET_EXCEEDED: no submit attempt started — ${budgetMs}ms budget exhausted`,
    );
    this.name = "RetryBudgetExceededError";
  }
}

if (!AGENT_SECRET_KEY) throw new Error("AGENT_SECRET_KEY required in .env");

const agentKeypair = Keypair.fromSecret(AGENT_SECRET_KEY);

// Validate signer key matches configured network
validateSignerKeyForNetwork(AGENT_SECRET_KEY, STELLAR_CONFIG);

const horizonServer = new Horizon.Server(HORIZON_URL);

// Helper: calculate recommended fee based on network conditions (p90 from Horizon fee_stats)
async function getRecommendedFee(): Promise<string> {
  return getTargetFee(horizonServer);
}

export const TX_HASH_EXTRACTION_FAILED = "extraction_failed" as const;

// Helper: extract real Stellar tx hash from x402 payment response headers.
// Checks PAYMENT-RESPONSE then X-PAYMENT-RESPONSE (and lowercase variants).
// Returns TX_HASH_EXTRACTION_FAILED when the header is missing, malformed, or
// undecodable (logged + counted), or a 64-char hex hash on success. Callers
// must check for the sentinel before passing the result to
// waitForStellarSettlement (#191).
export function extractX402TxHash(
  response: Response,
): string | typeof TX_HASH_EXTRACTION_FAILED | undefined {
  const header = (() => {
    try {
      return (
        response.headers.get("PAYMENT-RESPONSE") ||
        response.headers.get("X-PAYMENT-RESPONSE") ||
        response.headers.get("payment-response") ||
        response.headers.get("x-payment-response") ||
        undefined
      );
    } catch {
      return undefined;
    }
  })();

  if (!header) {
    logger.warn(
      "[x402] extractX402TxHash: missing PAYMENT-RESPONSE/X-PAYMENT-RESPONSE header; hash unverifiable on-chain",
    );
    x402TxExtractionFailedTotal.inc();
    return TX_HASH_EXTRACTION_FAILED;
  }

  const value = typeof header === "string" ? header.trim() : "";
  if (!value) {
    logger.warn(
      "[x402] extractX402TxHash: empty payment response header; hash unverifiable on-chain",
    );
    x402TxExtractionFailedTotal.inc();
    return TX_HASH_EXTRACTION_FAILED;
  }

  // Strategy 1: decode the structured payment-response header
  try {
    const decoded = decodePaymentResponseHeader(value);
    const tx = (decoded as any)?.transaction;
    if (typeof tx === "string" && STELLAR_TX_HASH_RE.test(tx)) return tx;
    if (typeof tx === "string" && tx.trim()) {
      const trimmed = tx.trim();
      if (STELLAR_TX_HASH_RE.test(trimmed)) return trimmed;
    }
  } catch {
    // fall through to strategy 2
  }

  // Strategy 2: the header itself might be a raw 64-char hex hash
  if (STELLAR_TX_HASH_RE.test(value)) return value;

  // All strategies failed — log full header for debugging and count the event
  logger.warn(
    { paymentResponseHeader: value.slice(0, 500) },
    "[x402] extractX402TxHash: all extraction strategies failed; hash unverifiable on-chain",
  );
  x402TxExtractionFailedTotal.inc();
  return TX_HASH_EXTRACTION_FAILED;
}

/**
 * Read a Stellar transaction result code from a Horizon error.
 *
 * Horizon reports failures as `extras.result_codes.transaction` on a 400
 * response; only some SDK/network paths surface the code in `err.message`.
 * Matching on the message alone missed every real Horizon rejection (issue #796),
 * so both are checked.
 */
function getTxResultCode(err: any): string {
  return err?.response?.data?.extras?.result_codes?.transaction ?? "";
}

function isTxResultCode(err: any, code: string): boolean {
  return (
    getTxResultCode(err) === code || String(err?.message ?? "").includes(code)
  );
}

// Helper: submitTransaction with timeout and retry
export async function submitTransactionWithRetry(
  server: Horizon.Server,
  tx: any,
  maxRetries = 2,
  timeoutMs = 35000,
  rebuildTx?: () => Promise<any>,
  deadlineAt?: number,
  clock: RetryClock = REAL_CLOCK,
): Promise<any> {
  let lastError: any;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (deadlineAt !== undefined && clock.now() >= deadlineAt) {
      throw new RetryBudgetExceededError(FEE_BUMP_BUDGET_MS);
    }
    try {
      const result = await server.submitTransaction(tx, {
        timeout: timeoutMs,
      } as any);
      return result;
    } catch (err: any) {
      lastError = err;

      const isBadSeq = isTxResultCode(err, "tx_bad_seq");
      const isTooLate = isTxResultCode(err, "tx_too_late");
      const isTooEarly = isTxResultCode(err, "tx_too_early");

      // Horizon errors carry an HTTP status; only the sequence/timebound codes
      // below are recoverable, everything else propagates untouched.
      if (err?.response?.status && !isBadSeq && !isTooLate && !isTooEarly)
        throw err;

      // tx_too_early: the transaction is not yet valid. Rebuilding cannot help —
      // a fresh envelope has the same lower timebound — so surface it distinctly
      // rather than burning retries or reloading the account.
      if (isTooEarly) throw err;

      // tx_bad_seq: sequence number mismatch — reload account and rebuild with 1 s backoff
      if (isBadSeq && rebuildTx) {
        for (let seqRetry = 0; seqRetry < 3; seqRetry++) {
          if (deadlineAt !== undefined && clock.now() >= deadlineAt) {
            throw new RetryBudgetExceededError(FEE_BUMP_BUDGET_MS);
          }
          await clock.sleep(1000);
          try {
            tx = await rebuildTx();
          } catch {
            break;
          }
          stellarTxBadSeqRetriesTotal.inc();
          logger.warn(
            { seq: tx?.sequence, attempt: seqRetry + 1, reason: "tx_bad_seq" },
            "[Stellar] tx_bad_seq — reloaded account, retrying",
          );
          if (deadlineAt !== undefined && clock.now() >= deadlineAt) {
            throw new RetryBudgetExceededError(FEE_BUMP_BUDGET_MS);
          }
          try {
            const result = await server.submitTransaction(tx, {
              timeout: timeoutMs,
            } as any);
            return result;
          } catch (retryErr: any) {
            lastError = retryErr;
            if (!isTxResultCode(retryErr, "tx_bad_seq")) throw retryErr;
          }
        }
        throw lastError;
      }

      // tx_too_late: timebounds expired — retry once with fresh timebounds if rebuild fn provided
      if (isTooLate && rebuildTx && attempt < maxRetries) {
        logger.warn(
          { attempt: attempt + 1 },
          "[Stellar] tx_too_late, rebuilding with fresh timebounds",
        );
        tx = await rebuildTx();
        continue;
      }
      // A sequence/timebound failure with no way to recover (no rebuild fn, or
      // retries exhausted) is terminal — never fall through to the generic
      // backoff, which would resubmit the same doomed envelope.
      if (isBadSeq || isTooEarly || isTooLate) throw err;
      if (attempt < maxRetries) {
        const delay = Math.pow(2, attempt) * 500;
        if (deadlineAt !== undefined && clock.now() + delay >= deadlineAt) {
          throw new RetryBudgetExceededError(FEE_BUMP_BUDGET_MS);
        }
        logger.warn(
          { attempt: attempt + 1, maxRetries, delay },
          "[Stellar] submitTransaction timeout, retrying",
        );
        await clock.sleep(delay);
      }
    }
  }
  throw lastError;
}

// Helper: submit transaction with automatic fee bump on insufficient_fee error.
//
// Attempt 1 submits a plain transaction at the recommended fee. Each
// tx_insufficient_fee doubles the fee (capped at MAX_FEE_STROOPS) and resubmits
// the transaction wrapped in a fee-bump envelope, for at most FEE_BUMP_MAX_ATTEMPTS
// submissions in total. When the last allowed attempt still fails, that failure
// is surfaced — the loop never retries indefinitely. Non-fee errors are never
// wrapped and propagate on the spot.
export const FEE_BUMP_MAX_ATTEMPTS = 3;

export async function submitTransactionWithFeeBump(
  server: Horizon.Server,
  account: any,
  operations: any[],
  signer: Keypair,
  initialFee?: string,
  clock: RetryClock = REAL_CLOCK,
): Promise<{ hash: string; fee: string }> {
  let currentFee = initialFee || (await getRecommendedFee());
  let attempt = 0;
  const deadlineAt = clock.now() + FEE_BUMP_BUDGET_MS;

  const buildInner = (source: any) => {
    const builder = new TransactionBuilder(source, {
      fee: currentFee,
      networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
    });
    for (const op of operations) {
      builder.addOperation(op);
    }
    const built = builder.setTimeout(30).build();
    built.sign(signer);
    return built;
  };

  while (attempt < FEE_BUMP_MAX_ATTEMPTS) {
    if (clock.now() >= deadlineAt) {
      throw new RetryBudgetExceededError(FEE_BUMP_BUDGET_MS);
    }

    const isFeeBumpAttempt = attempt > 0;

    try {
      const innerTx = buildInner(account);

      if (!isFeeBumpAttempt) {
        // First attempt: a plain envelope, rebuildable on a sequence collision.
        const result = await submitTransactionWithRetry(
          server,
          innerTx,
          2,
          35000,
          async () => {
            const freshAccount = await server.loadAccount(signer.publicKey());
            return buildInner(freshAccount);
          },
          deadlineAt,
          clock,
        );
        return { hash: result.hash, fee: currentFee };
      }

      // Fee-bump attempt: the inner transaction keeps its own signature and the
      // agent keypair signs the envelope as fee source. A fee-bump envelope
      // cannot be rebuilt mid-flight, so no rebuild fn is passed.
      const feeBumpTx = TransactionBuilder.buildFeeBumpTransaction(
        signer,
        currentFee,
        innerTx,
        STELLAR_NETWORK_PASSPHRASE,
      );
      feeBumpTx.sign(signer);

      const result = await submitTransactionWithRetry(
        server,
        feeBumpTx as any,
        2,
        35000,
        undefined,
        deadlineAt,
        clock,
      );
      return { hash: result.hash, fee: currentFee };
    } catch (err: any) {
      if (err instanceof RetryBudgetExceededError) throw err;

      // Only an insufficient fee is worth bumping; anything else (tx_bad_auth,
      // tx_bad_seq that already exhausted its own retries, …) propagates.
      if (!isTxResultCode(err, "tx_insufficient_fee")) throw err;

      attempt++;
      if (attempt >= FEE_BUMP_MAX_ATTEMPTS) throw err;
      if (clock.now() >= deadlineAt) {
        throw new RetryBudgetExceededError(FEE_BUMP_BUDGET_MS);
      }

      const newFee = Math.min(parseInt(currentFee, 10) * 2, MAX_FEE_STROOPS);
      logger.warn(
        { oldFee: currentFee, newFee, attempt },
        "[Stellar] Insufficient fee, wrapping in fee-bump envelope",
      );
      currentFee = newFee.toString();
      stellarFeeBumpsTotal.inc();
    }
  }

  throw new Error("Failed to submit transaction after fee bump retries");
}

// Helper: wait for a Stellar transaction to be confirmed on-chain
async function waitForStellarSettlement(
  txHash: string,
  maxRetries = 5,
  intervalMs = 1000,
): Promise<boolean> {
  for (let i = 0; i < maxRetries; i++) {
    try {
      await horizonServer.transactions().transaction(txHash).call();
      return true;
    } catch {
      if (i < maxRetries - 1)
        await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
  return false;
}

// --- x402 Client: Auto-handles 402 Payment Required for API queries ---
// Use stellar:testnet or stellar:public scheme based on STELLAR_NETWORK env.
// getSigner() re-reads AGENT_SECRET_KEY on a 60s TTL so the key can be rotated
// without a full process restart. SIGHUP triggers immediate cache invalidation
// (zero-downtime reload). See docs/runbooks/rotate-agent-key.md.
const x402SchemeId =
  `stellar:${STELLAR_CONFIG.networkType}` as `${string}:${string}`;
export const X402_SIGNER_TTL_MS = 60_000;
let _x402Fetch: typeof fetch | null = null;
let _x402FetchCreatedAt = 0;

export function getX402Fetch(): typeof fetch {
  if (isMockNetwork()) return fetch;
  const now = Date.now();
  if (!_x402Fetch || now - _x402FetchCreatedAt > X402_SIGNER_TTL_MS) {
    const key = process.env.AGENT_SECRET_KEY;
    if (!key) throw new Error("AGENT_SECRET_KEY required");
    _x402Fetch = wrapFetchWithPayment(
      fetch,
      new x402Client().register(
        x402SchemeId,
        new ExactStellarScheme(createEd25519Signer(key, x402SchemeId)),
      ),
    );
    _x402FetchCreatedAt = now;
  }
  return _x402Fetch;
}

process.on("SIGHUP", () => {
  _x402Fetch = null;
  _x402FetchCreatedAt = 0;
  logger.info(
    "[x402] SIGHUP received — signer cache invalidated, will reload on next call",
  );
});

// --- MPP Client: Auto-handles 402 for medication order payments ---
// Use factory function to create client instance (supports DI for testing)
let mppClient: MppClientInstance = isMockNetwork()
  ? {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const receipt = createMockReceipt("mpp", {
          url: String(input),
          body: init?.body ? String(init.body) : "",
        });
        return new Response(
          JSON.stringify({
            success: true,
            order: { id: receipt.receiptId },
            receipt,
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Payment-Receipt": Buffer.from(
                JSON.stringify({ reference: receipt.stellarTxHash }),
              ).toString("base64"),
            },
          },
        );
      },
      get lastTxHash() {
        return undefined;
      },
    }
  : createMppClient({
      keypair: agentKeypair,
      mode: "pull",
    });

/**
 * Set a custom MPP client instance (for testing/DI).
 * @param client - MPP client instance to use
 */
export function setMppClient(client: MppClientInstance) {
  mppClient = client;
}

/**
 * Get the current MPP client instance.
 * @returns Current MPP client
 */
export function getMppClient(): MppClientInstance {
  return mppClient;
}

// --- Per-recipient data directories (Issue #261) ---
export function getDataDir(): string {
  return resolveDataDir();
}

let currentRecipientId = "rosa";

const DEFAULT_POLICY: SpendingPolicy = {
  dailyLimit: 100,
  monthlyLimit: 800,
  medicationMonthlyBudget: 300,
  billMonthlyBudget: 500,
  approvalThreshold: 75,
  holdTimeSeconds: 0,
  warningThresholdPct: 80,
  toolFees: {
    comparePharmacyPrices: 0.002,
    auditBill: 0.01,
    checkDrugInteractions: 0.001,
  },
  notifications: { email: false, sms: false },
};

/** Default x402 service fee (USDC) used when a policy omits a tool fee. */
const DEFAULT_TOOL_FEE_USDC = 0.001;

export function getToolFee(toolName: string): number {
  const policy = loadPolicy();
  const fee = policy.toolFees?.[toolName];
  if (fee === undefined || fee === null) {
    logger.warn(
      { toolName, fallbackFee: DEFAULT_TOOL_FEE_USDC },
      "Tool fee not configured; using the default x402 service fee",
    );
    return DEFAULT_TOOL_FEE_USDC;
  }
  return fee;
}

export function setCurrentRecipient(recipientId: string) {
  currentRecipientId = recipientId;
  const dir = getRecipientDir(recipientId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  spendingTracker = loadSpending(recipientId);
  currentPolicy = loadPolicy(recipientId);
}
export function getCurrentRecipient() {
  return currentRecipientId;
}

function getRecipientDir(recipientId: string): string {
  return resolveRecipientDir(recipientId);
}
function getSpendingFile(recipientId?: string): string {
  return getRecipientFile(recipientId || currentRecipientId, "spending.json");
}
/** Append-only JSONL log — one line per transaction (Issue #205). */
function getTransactionLogFile(recipientId?: string): string {
  return getRecipientFile(recipientId || currentRecipientId, "transactions.jsonl");
}
/** Periodic compaction snapshot written every SNAPSHOT_INTERVAL transactions (Issue #205). */
function getSnapshotFile(recipientId?: string): string {
  return getRecipientFile(recipientId || currentRecipientId, "spending.snapshot.json");
}
function getPolicyFile(recipientId?: string): string {
  return getRecipientFile(recipientId || currentRecipientId, "policy.json");
}
function getOrdersFile(recipientId?: string): string {
  return getRecipientFile(recipientId || currentRecipientId, "orders.json");
}
function getDisputesFile(recipientId?: string): string {
  return getRecipientFile(recipientId || currentRecipientId, "disputes.json");
}

// Migrate legacy flat files to per-recipient structure (one-time)
const LEGACY_MIGRATION_COMPLETE = Symbol.for(
  "careguard.legacyDataMigrationComplete",
);

function migrateLegacyData() {
  if (Reflect.get(globalThis, LEGACY_MIGRATION_COMPLETE) === true) return;

  const legacySpending = `${getDataDir()}/spending.json`;
  const legacyOrders = `${getDataDir()}/orders.json`;
  const hasLegacySpending = existsSync(legacySpending);
  const hasLegacyOrders = existsSync(legacyOrders);
  if (!hasLegacySpending && !hasLegacyOrders) {
    Reflect.set(globalThis, LEGACY_MIGRATION_COMPLETE, true);
    return;
  }

  const rosaDir = getRecipientDir("rosa");
  if (!existsSync(rosaDir)) mkdirSync(rosaDir, { recursive: true });
  if (hasLegacySpending && !existsSync(`${rosaDir}/spending.json`)) {
    const data = readFileSync(legacySpending, "utf-8");
    writeFileSync(`${rosaDir}/spending.json`, data);
  }
  if (hasLegacyOrders && !existsSync(`${rosaDir}/orders.json`)) {
    const data = readFileSync(legacyOrders, "utf-8");
    writeFileSync(`${rosaDir}/orders.json`, data);
  }
  if (!existsSync(`${rosaDir}/policy.json`)) {
    writeFileSync(
      `${rosaDir}/policy.json`,
      JSON.stringify(DEFAULT_POLICY, null, 2),
    );
  }
  Reflect.set(globalThis, LEGACY_MIGRATION_COMPLETE, true);
}
migrateLegacyData();

if (!existsSync(getDataDir())) mkdirSync(getDataDir(), { recursive: true });
if (!existsSync(getRecipientDir(currentRecipientId)))
  mkdirSync(getRecipientDir(currentRecipientId), { recursive: true });

interface SpendingTracker {
  medications: number;
  bills: number;
  serviceFees: number;
  transactions: Transaction[];
  /** Persisted month-to-date totals keyed by yearMonth (e.g. "2026-04").
   *  On month boundary crossing, running totals are rotated so budget
   *  enforcement always sees the current month's spend (Issue #208). */
  monthTotals?: {
    yearMonth: string;
    medications: number;
    bills: number;
    serviceFees: number;
  };
}

const SpendingTrackerSchema = z.object({
  medications: z.number(),
  bills: z.number(),
  serviceFees: z.number(),
  // Accept both the legacy Transaction shape (timestamp/type/recipient/status)
  // and the upstream shape (createdAt/metadata). normalizeTransactionCategories
  // casts entries to Transaction after loading, so loose validation is intentional.
  transactions: z.array(z.record(z.string(), z.unknown())),
  monthTotals: z
    .object({
      yearMonth: z.string(),
      medications: z.number(),
      bills: z.number(),
      serviceFees: z.number(),
    })
    .optional(),
});

type PaymentCategory =
  typeof TRANSACTION_CATEGORY.MEDICATIONS | typeof TRANSACTION_CATEGORY.BILLS;

// Zod schema for spending policy — enforces positive values, sane upper bounds,
// and cross-field ordering. holdTimeSeconds uses .min(0) because DEFAULT_POLICY sets it to 0.
export const SpendingPolicySchema = z
  .object({
    dailyLimit: z
      .number()
      .gt(0, "dailyLimit must be greater than 0")
      .max(10_000, "dailyLimit cannot exceed $10,000"),
    monthlyLimit: z
      .number()
      .gt(0, "monthlyLimit must be greater than 0")
      .max(100_000, "monthlyLimit cannot exceed $100,000"),
    medicationMonthlyBudget: z
      .number()
      .gt(0, "medicationMonthlyBudget must be greater than 0")
      .max(50_000, "medicationMonthlyBudget cannot exceed $50,000"),
    billMonthlyBudget: z
      .number()
      .gt(0, "billMonthlyBudget must be greater than 0")
      .max(50_000, "billMonthlyBudget cannot exceed $50,000"),
    approvalThreshold: z
      .number()
      .gt(0, "approvalThreshold must be greater than 0")
      .max(10_000, "approvalThreshold cannot exceed $10,000"),
    holdTimeSeconds: z.number().min(0).max(86_400).default(0),
    timezone: z.string().optional(),
    toolFees: z.record(z.string(), z.number().min(0)).optional(),
    notifications: z
      .object({
        email: z.boolean(),
        sms: z.boolean(),
        emailAddress: z.string().email().optional(),
        phoneNumber: z.string().optional(),
      })
      .optional(),
    /**
     * Soft-warning threshold as a percentage (1–99) of each category budget.
     * When spending crosses this fraction the agent fires a warning notification
     * but does NOT block the transaction. Defaults to DEFAULT_WARNING_THRESHOLD_PCT.
     */
    warningThresholdPct: z.number().int().min(1).max(99).optional(),
  })
  .refine((p) => p.dailyLimit <= p.monthlyLimit, {
    message: "dailyLimit cannot exceed monthlyLimit",
    path: ["dailyLimit"],
  })
  .refine((p) => p.approvalThreshold <= p.dailyLimit, {
    message: "approvalThreshold cannot exceed dailyLimit",
    path: ["approvalThreshold"],
  })
  .refine(
    (p) => p.medicationMonthlyBudget + p.billMonthlyBudget <= p.monthlyLimit,
    {
      message:
        "medicationMonthlyBudget + billMonthlyBudget cannot exceed monthlyLimit",
      path: ["medicationMonthlyBudget"],
    },
  );

/** Default soft-warning threshold: warn at 80% of any budget. */
export const DEFAULT_WARNING_THRESHOLD_PCT = 80;

export type SpendingPolicyInput = z.input<typeof SpendingPolicySchema>;

const SPENDING_CACHE_TTL_MS = 5000;
/** Compact the JSONL log into a snapshot every this many transactions (Issue #205). */
export const SNAPSHOT_INTERVAL = 100;

type SpendingCacheEntry = {
  data: SpendingTracker;
  loadedAt: number;
};

const spendingCache = new Map<string, SpendingCacheEntry>();

function createEmptySpendingTracker(): SpendingTracker {
  return {
    medications: 0,
    bills: 0,
    serviceFees: 0,
    transactions: [],
    monthTotals: {
      yearMonth: getCurrentYearMonth(),
      medications: 0,
      bills: 0,
      serviceFees: 0,
    },
  };
}

function getCurrentYearMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function rotateMonthIfNeeded(tracker: SpendingTracker): boolean {
  const current = getCurrentYearMonth();
  const stored = tracker.monthTotals?.yearMonth;
  if (stored === current) return false;
  // Month boundary crossed — rotate running totals
  tracker.monthTotals = {
    yearMonth: current,
    medications: 0,
    bills: 0,
    serviceFees: 0,
  };
  tracker.medications = 0;
  tracker.bills = 0;
  tracker.serviceFees = 0;
  logger.info(
    { from: stored, to: current },
    "[Budget] Month boundary rotated spending totals",
  );
  return true;
}

function normalizeTransactionCategories(
  data: SpendingTracker,
  recipientId?: string,
): { data: SpendingTracker; migrated: boolean } {
  let migrated = false;
  const transactions = (data.transactions || []).map((tx: any) => {
    if (isTransactionCategory(tx.category)) return tx as Transaction;

    migrated = true;
    const previousCategory = tx.category;
    const normalizedTx = {
      ...tx,
      category: normalizeTransactionCategory(tx.category),
    } as Transaction;
    appendAuditEntry({
      event: "transaction.category_migrated",
      actor: "system",
      details: {
        recipientId: recipientId || currentRecipientId,
        transactionId: tx.id,
        previousCategory,
        currentCategory: TRANSACTION_CATEGORY.SERVICE_FEES,
      },
    });
    return normalizedTx;
  });

  return {
    data: { ...data, transactions },
    migrated,
  };
}

/**
 * Read spending state from disk using the snapshot + JSONL tail strategy (Issue #205).
 *
 * Load order:
 *  1. spending.snapshot.json  — compacted base state
 *  2. transactions.jsonl tail — lines appended after the snapshot was written
 *  3. spending.json fallback   — legacy full-file for backward compatibility
 */
function readSpendingFromDisk(recipientId?: string): SpendingTracker {
  const snapshotFile = getSnapshotFile(recipientId);
  const logFile = getTransactionLogFile(recipientId);
  const legacyFile = getSpendingFile(recipientId);

  // --- Try new snapshot + JSONL tail path first ---
  if (existsSync(snapshotFile)) {
    try {
      const raw = readFileSync(snapshotFile, "utf-8");
      let parsed: any;
      try {
        parsed = JSON.parse(raw);
      } catch (parseErr) {
        logger.warn(
          { file: snapshotFile },
          "[Persistence] JSON parse failed on snapshot",
        );
        rotateCorruptedFile(snapshotFile);
        throw parseErr;
      }

      const validated = SpendingTrackerSchema.safeParse(parsed);
      if (!validated.success) {
        logger.warn(
          { file: snapshotFile, errors: validated.error.issues },
          "[Persistence] Snapshot schema invalid",
        );
        rotateCorruptedFile(snapshotFile);
        throw new Error("Snapshot schema validation failed");
      }

      const snapshot = validated.data as unknown as SpendingTracker & {
        _snapshotTxCount?: number;
      };
      const snapshotTxCount =
        (parsed as any)._snapshotTxCount ?? snapshot.transactions.length;

      // Replay transactions from the JSONL tail that came after the snapshot
      const tailTxs: Transaction[] = [];
      if (existsSync(logFile)) {
        const raw = readFileSync(logFile, "utf-8");
        const lines = raw.split("\n").filter((l) => l.trim().length > 0);
        // Skip the lines already captured in the snapshot
        for (let i = snapshotTxCount; i < lines.length; i++) {
          try {
            tailTxs.push(JSON.parse(lines[i]) as Transaction);
          } catch {
            logger.warn(
              { line: i },
              "[Persistence] Skipping malformed JSONL line",
            );
          }
        }
      }

      const merged: SpendingTracker = {
        medications: snapshot.medications,
        bills: snapshot.bills,
        serviceFees: snapshot.serviceFees,
        transactions: [...snapshot.transactions, ...tailTxs],
      };
      const normalized = normalizeTransactionCategories(merged, recipientId);
      if (normalized.migrated) {
        saveSpending(normalized.data, recipientId);
      }
      return normalized.data;
    } catch (err: any) {
      logger.warn(
        { file: snapshotFile, error: err.message },
        "[Persistence] spending.snapshot.json is corrupted; falling back to legacy file",
      );
    }
  }

  // --- Legacy fallback: spending.json (full JSON blob) ---
  if (!existsSync(legacyFile)) return createEmptySpendingTracker();
  try {
    const raw = readFileSync(legacyFile, "utf-8");
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      logger.error(
        { file: legacyFile },
        "[Persistence] JSON parse failed on spending.json",
      );
      const rotated = rotateCorruptedFile(legacyFile);
      logger.error(
        { rotatedPath: rotated },
        "[Persistence] CRITICAL: Corrupted spending file rotated, starting fresh",
      );
      return createEmptySpendingTracker();
    }

    const validated = SpendingTrackerSchema.safeParse(parsed);
    if (!validated.success) {
      logger.error(
        { file: legacyFile, errors: validated.error.issues },
        "[Persistence] spending.json schema invalid",
      );
      const rotated = rotateCorruptedFile(legacyFile);
      logger.error(
        { rotatedPath: rotated },
        "[Persistence] CRITICAL: Invalid spending schema, starting fresh",
      );
      return createEmptySpendingTracker();
    }

    const normalized = normalizeTransactionCategories(
      validated.data as unknown as SpendingTracker,
      recipientId,
    );
    if (normalized.migrated) {
      saveSpending(normalized.data, recipientId);
    }
    return normalized.data;
  } catch (err: any) {
    logger.error(
      { file: legacyFile, error: err.message },
      "[Persistence] CRITICAL: Unexpected error loading spending.json",
    );
    return createEmptySpendingTracker();
  }
}

export function loadSpending(recipientId?: string): SpendingTracker {
  const resolvedRecipientId = recipientId || currentRecipientId;
  const cached = spendingCache.get(resolvedRecipientId);
  const now = Date.now();

  if (cached && now - cached.loadedAt < SPENDING_CACHE_TTL_MS) {
    return cached.data;
  }

  const data = readSpendingFromDisk(resolvedRecipientId);
  spendingCache.set(resolvedRecipientId, { data, loadedAt: now });
  return data;
}

/**
 * Non-blocking spending loader for request and scheduled-job paths.
 *
 * The synchronous loader remains available for startup and backwards
 * compatibility while callers are migrated. Cache hits do not touch disk;
 * cache misses use fs/promises for every snapshot, log, and legacy read.
 */
export async function loadSpendingAsync(recipientId?: string): Promise<SpendingTracker> {
  const resolvedRecipientId = recipientId || currentRecipientId;
  const cached = spendingCache.get(resolvedRecipientId);
  const now = Date.now();

  if (cached && now - cached.loadedAt < SPENDING_CACHE_TTL_MS) {
    return cached.data;
  }

  const snapshotFile = getSnapshotFile(resolvedRecipientId);
  const logFile = getTransactionLogFile(resolvedRecipientId);
  const legacyFile = getSpendingFile(resolvedRecipientId);

  if (existsSync(snapshotFile)) {
    try {
      const parsed = JSON.parse(await fsPromises.readFile(snapshotFile, "utf-8"));
      const validated = SpendingTrackerSchema.safeParse(parsed);
      if (!validated.success) {
        throw new Error("Snapshot schema validation failed");
      }

      const snapshot = validated.data as unknown as SpendingTracker;
      const snapshotTxCount = parsed._snapshotTxCount ?? snapshot.transactions.length;
      const tailTxs: Transaction[] = [];
      if (existsSync(logFile)) {
        const lines = (await fsPromises.readFile(logFile, "utf-8"))
          .split("\n")
          .filter((line) => line.trim().length > 0);
        for (let i = snapshotTxCount; i < lines.length; i++) {
          try {
            tailTxs.push(JSON.parse(lines[i]!) as Transaction);
          } catch {
            logger.warn({ line: i }, "[Persistence] Skipping malformed JSONL line");
          }
        }
      }

      const normalized = normalizeTransactionCategories(
        {
          medications: snapshot.medications,
          bills: snapshot.bills,
          serviceFees: snapshot.serviceFees,
          transactions: [...snapshot.transactions, ...tailTxs],
        },
        resolvedRecipientId,
      );
      spendingCache.set(resolvedRecipientId, { data: normalized.data, loadedAt: now });
      return normalized.data;
    } catch (err: any) {
      logger.warn(
        { file: snapshotFile, error: err.message },
        "[Persistence] Async snapshot load failed; falling back to legacy file",
      );
    }
  }

  if (!existsSync(legacyFile)) {
    const empty = createEmptySpendingTracker();
    spendingCache.set(resolvedRecipientId, { data: empty, loadedAt: now });
    return empty;
  }

  try {
    const parsed = JSON.parse(await fsPromises.readFile(legacyFile, "utf-8"));
    const validated = SpendingTrackerSchema.safeParse(parsed);
    if (!validated.success) {
      throw new Error("Legacy spending schema validation failed");
    }
    const normalized = normalizeTransactionCategories(
      validated.data as unknown as SpendingTracker,
      resolvedRecipientId,
    );
    spendingCache.set(resolvedRecipientId, { data: normalized.data, loadedAt: now });
    return normalized.data;
  } catch (err: any) {
    logger.error(
      { file: legacyFile, error: err.message },
      "[Persistence] Async spending load failed; starting fresh",
    );
    const empty = createEmptySpendingTracker();
    spendingCache.set(resolvedRecipientId, { data: empty, loadedAt: now });
    return empty;
  }
}

/**
 * Append a single transaction as one JSON line to transactions.jsonl (Issue #205).
 * This is O(1) per call — no full-file rewrite.
 * Also triggers compaction every SNAPSHOT_INTERVAL transactions.
 */
export function appendTransaction(tx: Transaction, recipientId?: string): void {
  const logFile = getTransactionLogFile(recipientId);
  const dir = dirname(logFile);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  appendFileSync(logFile, JSON.stringify(tx) + "\n", "utf-8");

  // Compact into a snapshot every SNAPSHOT_INTERVAL transactions
  const totalTxs = spendingTracker.transactions.length;
  if (totalTxs > 0 && totalTxs % SNAPSHOT_INTERVAL === 0) {
    compactSnapshot(spendingTracker, recipientId);
  }
}

/**
 * Write a periodic compaction snapshot so the JSONL tail stays short (Issue #205).
 * Uses an atomic rename to avoid partial writes.
 */
export function compactSnapshot(
  data: SpendingTracker,
  recipientId?: string,
): void {
  const snapshotFile = getSnapshotFile(recipientId);
  const payload = {
    ...data,
    // Record how many JSONL lines this snapshot covers so the read path
    // knows where the tail starts.
    _snapshotTxCount: data.transactions.length,
  };
  writeAtomically(snapshotFile, JSON.stringify(payload, null, 2));
  logger.info(
    {
      txCount: data.transactions.length,
      recipientId: recipientId || currentRecipientId,
    },
    "[Persistence] Compacted spending snapshot",
  );
}

/**
 * Full save: writes the legacy spending.json for backward compatibility and
 * also seeds the snapshot + JSONL files if they don't exist yet (Issue #205).
 */
export function saveSpending(data: SpendingTracker, recipientId?: string) {
  // 1. Legacy full-file (backward compat for external tooling)
  const file = getSpendingFile(recipientId);
  writeAtomically(file, JSON.stringify(data, null, 2));

  // 2. Write / refresh the snapshot file so the new read path can find state
  compactSnapshot(data, recipientId);

  // 3. Seed the JSONL log with all current transactions if it doesn't exist
  const logFile = getTransactionLogFile(recipientId);
  if (!existsSync(logFile)) {
    const lines = data.transactions.map((tx) => JSON.stringify(tx)).join("\n");
    writeFileSync(logFile, lines.length > 0 ? lines + "\n" : "", "utf-8");
  }

  spendingCache.set(recipientId || currentRecipientId, {
    data,
    loadedAt: Date.now(),
  });
}

let spendingTracker = loadSpending();

// --- Budget mutex (Issue #209) ---
// Consistency model: per-process, per-recipient.
//   Within a single Node.js process the mutex makes the check-and-reserve step
//   atomic: no two concurrent payForMedication / payBill calls can both pass the
//   budget check when only one slot remains.
// Cross-process: if you run multiple server replicas sharing the same data
//   directory, wrap the spending file read-modify-write with proper-lockfile
//   (already a dependency) instead of this in-memory mutex.
const _budgetMutexes = new Map<string, AsyncMutex>();
function getBudgetMutex(recipientId: string): AsyncMutex {
  let m = _budgetMutexes.get(recipientId);
  if (!m) {
    m = new AsyncMutex();
    _budgetMutexes.set(recipientId, m);
  }
  return m;
}

// Per-keypair mutex to serialize Stellar submissions (Issue #XXX).
// Prevents concurrent payBill calls from loading the same sequence number.
const _submissionMutexes = new Map<string, AsyncMutex>();
function getSubmissionMutex(keypairId: string): AsyncMutex {
  let m = _submissionMutexes.get(keypairId);
  if (!m) {
    m = new AsyncMutex();
    _submissionMutexes.set(keypairId, m);
  }
  return m;
}

const MAX_PAYMENT = 1000;
// Platform-level single-transaction cap (issue #83). Sits above the caregiver policy's
// approvalThreshold so a compromised session cannot bypass it. Only changeable by redeploying.
// Read on every call so tests can override process.env.MAX_SINGLE_TX_USDC between runs.
function getPlatformTxCap(): number {
  return parseFloat(process.env.MAX_SINGLE_TX_USDC ?? "100");
}

// Budget values are rounded to 4 decimal places to eliminate float underflow (issue #287).
// 4 dp = sub-cent precision; values within 0.5/BUDGET_SCALE of zero collapse cleanly to zero.
const BUDGET_SCALE = 10_000;
function roundBudget(v: number): number {
  return Math.round(v * BUDGET_SCALE) / BUDGET_SCALE;
}

const MAX_ERROR_LENGTH = 500;

// --- Metric: count sequence-number retries in payBill (#197 / #282) ---
let paybillSeqRetryTotal = 0;
export function getPaybillSeqRetryTotal(): number {
  return paybillSeqRetryTotal;
}
export function resetPaybillSeqRetryTotal(): void {
  paybillSeqRetryTotal = 0;
}

function truncateError(message: string): string {
  return message.replace(/<[^>]*>/g, "").slice(0, MAX_ERROR_LENGTH);
}

interface UpstreamService {
  label: string;
  envVar: string;
  baseUrl: string;
}

// x402 upstreams named in connection-error diagnostics (Issue #1062).
const PHARMACY_UPSTREAM: UpstreamService = {
  label: "Pharmacy API",
  envVar: "PHARMACY_API_URL",
  baseUrl: PHARMACY_API,
};
const BILL_AUDIT_UPSTREAM: UpstreamService = {
  label: "Bill Audit API",
  envVar: "BILL_AUDIT_API_URL",
  baseUrl: BILL_AUDIT_API,
};
const DRUG_INTERACTION_UPSTREAM: UpstreamService = {
  label: "Drug Interaction API",
  envVar: "DRUG_INTERACTION_API_URL",
  baseUrl: DRUG_INTERACTION_API,
};

/**
 * Translate a network-level fetch failure into an actionable error that names
 * the upstream's env var (Issue #1062). Node's fetch (undici) rejects with
 * `TypeError: fetch failed` and carries the socket error code on `err.cause`;
 * @x402/fetch propagates that rejection unchanged.
 */
function upstreamConnectionError(service: UpstreamService, err: any): Error {
  const { label, envVar, baseUrl } = service;
  const docsHint = "See docs/setup/services.md for local service setup.";
  const message =
    typeof err?.message === "string" ? err.message : "Unknown network error";
  const code = err?.cause?.code || err?.code;

  if (code === "ECONNREFUSED") {
    return new Error(
      `${label} connection refused (ECONNREFUSED). This is usually a config or startup issue. ` +
        `Ensure ${envVar} points to a running service (currently ${baseUrl}). ${docsHint}`,
    );
  }

  if (
    code === "ETIMEDOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "UND_ERR_SOCKET"
  ) {
    return new Error(
      `${label} request timed out. This is often transient (network hiccup or cold start). ` +
        `Try again; if it persists, verify the service at ${baseUrl} is reachable. ${docsHint}`,
    );
  }

  if (code === "ENOTFOUND") {
    return new Error(
      `${label} hostname not found (ENOTFOUND). Check ${envVar} (currently ${baseUrl}). ${docsHint}`,
    );
  }

  return new Error(
    `${label} unreachable. ${message}. Verify the service is reachable at ${baseUrl}. ${docsHint}`,
  );
}

function recordServiceFee(
  amount: number,
  description: string,
  recipient: string,
  stellarTxHash?: string,
  txHashStatus?: "extracted" | "extraction_failed",
) {
  rotateMonthIfNeeded(spendingTracker);
  x402SettlementsTotal.inc();
  spendingTracker.serviceFees += amount;
  const tx: Transaction = {
    id: `tx-${Date.now()}`,
    timestamp: new Date().toISOString(),
    type: "service_fee",
    description,
    amount,
    recipient,
    stellarTxHash,
    txHashStatus,
    status: "completed",
    category: TRANSACTION_CATEGORY.SERVICE_FEES,
  };
  spendingTracker.transactions.push(tx);
  agentTransactionsTotal.inc({ status: "completed" });
  agentSpendingUsd.set(
    { category: TRANSACTION_CATEGORY.SERVICE_FEES },
    spendingTracker.serviceFees,
  );
  // Append the single transaction — O(1) — instead of rewriting the whole file
  appendTransaction(tx);
}

/** A payment the agent intends to make; recorded if the policy blocks or holds it. */
type PaymentIntent = Pick<
  Transaction,
  "type" | "description" | "amount" | "recipient"
> & { category: PaymentCategory };

export type SpendingUpdate =
  | { ok: true }
  | {
      ok: false;
      status: "blocked" | "pending";
      policyCheck: ReturnType<typeof checkSpendingPolicy>;
      transaction: Transaction;
    };

/**
 * Atomically check the spending policy and reserve a payment's amount under the
 * per-recipient budget mutex (Issues #17, #209, #1060).
 *
 * This is the single check-and-reserve path for payForMedication / payBill. The
 * policy decision, the blocked/pending transaction record and the reservation
 * all happen in one critical section, so concurrent payments cannot both pass a
 * gate when only one slot remains, and a held payment already counts toward the
 * daily limit when the next caller is evaluated. If the payment itself then
 * fails, the caller rolls the reservation back by subtracting `intent.amount`.
 *
 * Time: O(n) in the recipient's transaction count (the daily-limit scan in
 * evaluateSpendingPolicy). Space: O(1) beyond the recorded transaction.
 */
export async function updateSpending(
  intent: PaymentIntent,
  skipApproval = false,
): Promise<SpendingUpdate> {
  const release = await getBudgetMutex(currentRecipientId).acquire();
  try {
    rotateMonthIfNeeded(spendingTracker);
    const policyCheck = checkSpendingPolicy(intent.amount, intent.category);

    if (!policyCheck.allowed) {
      const transaction: Transaction = {
        id: `tx-${Date.now()}`,
        timestamp: new Date().toISOString(),
        ...intent,
        status: "blocked",
      };
      spendingTracker.transactions.push(transaction);
      appendTransaction(transaction);
      return { ok: false, status: "blocked", policyCheck, transaction };
    }

    if (policyCheck.requiresApproval && !skipApproval) {
      policyBlocksTotal.inc({ reason: "approval_required" });
      const holdSeconds = currentPolicy.holdTimeSeconds ?? 0;
      const submittedAt = new Date().toISOString();
      const transaction: Transaction = {
        id: `tx-${Date.now()}`,
        timestamp: submittedAt,
        ...intent,
        status: "pending",
        pendingUntil: new Date(Date.now() + holdSeconds * 1000).toISOString(),
        submittedAt,
      };
      spendingTracker.transactions.push(transaction);
      agentTransactionsTotal.inc({ status: "pending" });
      // Append only the new pending transaction — O(1) write (Issue #205)
      appendTransaction(transaction);
      return { ok: false, status: "pending", policyCheck, transaction };
    }

    // Reserve before releasing the mutex so no concurrent call can observe the
    // pre-payment balance and pass a check it should fail.
    spendingTracker[intent.category] += intent.amount;
    return { ok: true };
  } finally {
    release();
  }
}

function loadPolicy(recipientId?: string): SpendingPolicy {
  const file = getPolicyFile(recipientId);
  if (!existsSync(file)) return { ...DEFAULT_POLICY };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    const validated = SpendingPolicySchema.safeParse(parsed);
    if (!validated.success) {
      logger.warn(
        { file, errors: validated.error.issues },
        "[Persistence] policy.json schema invalid",
      );
      rotateCorruptedFile(file);
      return { ...DEFAULT_POLICY };
    }
    return validated.data;
  } catch (err: any) {
    logger.warn(
      { file, error: err.message },
      "[Persistence] policy.json is corrupted; falling back to the default policy",
    );
    rotateCorruptedFile(file);
    return { ...DEFAULT_POLICY };
  }
}

const GENERIC_EQUIVALENTS: Record<string, string[]> = {
  'lipitor': ['atorvastatin'],
  'atorvastatin': ['atorvastatin'],
  'advil': ['ibuprofen'],
  'motrin': ['ibuprofen'],
  'ibuprofen': ['ibuprofen'],
  'tylenol': ['acetaminophen'],
  'acetaminophen': ['acetaminophen'],
  'zocor': ['simvastatin'],
  'simvastatin': ['simvastatin'],
  'lasix': ['furosemide'],
  'furosemide': ['furosemide'],
};

function resolveInteractionSeverity(value?: string): 'severe' | 'moderate' | 'mild' {
  const normalized = String(value ?? '').toLowerCase();
  if (['major', 'severe', 'critical'].includes(normalized)) return 'severe';
  if (['moderate', 'warning'].includes(normalized)) return 'moderate';
  return 'mild';
}

function resolveSeverityThreshold(recipientId?: string): 'any' | 'major' | 'moderate' | 'mild' {
  const threshold = (loadPolicy(recipientId).severityThreshold ?? 'any').toLowerCase();
  if (threshold === 'major' || threshold === 'moderate' || threshold === 'mild' || threshold === 'any') {
    return threshold;
  }
  return 'any';
}

function shouldBlockInteraction(severity: string, threshold: 'any' | 'major' | 'moderate' | 'mild') {
  const normalized = resolveInteractionSeverity(severity);
  const rank = { mild: 1, moderate: 2, severe: 3 } as const;
  const thresholdRank = { any: 4, major: 3, moderate: 2, mild: 1 } as const;
  return rank[normalized] >= thresholdRank[threshold];
}

function buildGenericAlternatives(drugName: string) {
  const normalized = drugName.toLowerCase();
  return (GENERIC_EQUIVALENTS[normalized] ?? []).map((name) => ({
    name,
    label: `Generic equivalent of ${drugName}`,
    informationalOnly: true,
    safetyCheckRecommended: true,
  }));
}

function savePolicy(policy: SpendingPolicy, recipientId?: string) {
  writeAtomically(getPolicyFile(recipientId), JSON.stringify(policy, null, 2));
}

function assertValidSpendingPolicy(policy: SpendingPolicy) {
  SpendingPolicySchema.parse(policy);
}

let currentPolicy: SpendingPolicy = loadPolicy();

export function setSpendingPolicy(policy: SpendingPolicyInput): void;
export function setSpendingPolicy(
  recipientId: string,
  policy: SpendingPolicyInput,
): void;
export function setSpendingPolicy(
  policyOrRecipientId: SpendingPolicyInput | string,
  maybePolicy?: SpendingPolicyInput,
) {
  if (typeof policyOrRecipientId === "string") {
    setCurrentRecipient(policyOrRecipientId);
  }
  const policy =
    typeof policyOrRecipientId === "string" ? maybePolicy : policyOrRecipientId;
  if (!policy) {
    throw new Error("Spending policy required");
  }
  const rawMerged = {
    ...DEFAULT_POLICY,
    ...policy,
    notifications: {
      ...DEFAULT_POLICY.notifications,
      ...(policy.notifications || {}),
      email: policy.notifications?.email ?? false,
      sms: policy.notifications?.sms ?? false,
    },
  };
  const normalizedPolicy: SpendingPolicy = SpendingPolicySchema.parse(rawMerged);
  const previous = currentPolicy;
  currentPolicy = normalizedPolicy;
  savePolicy(normalizedPolicy);
  appendAuditEntry({
    event: "policy.updated",
    actor: "caregiver",
    details: {
      previous: { ...previous },
      current: { ...normalizedPolicy },
    },
  });
  notify({
    level: "info",
    title: "Spending Policy Updated",
    description: `Daily: $${normalizedPolicy.dailyLimit}, Monthly: $${normalizedPolicy.monthlyLimit}, Meds: $${normalizedPolicy.medicationMonthlyBudget}, Bills: $${normalizedPolicy.billMonthlyBudget}, Approval: $${normalizedPolicy.approvalThreshold}`,
  });
}
export function getSpendingTracker(): any {
  // Return the latest disk-backed policy rather than the potentially stale
  // module-level `currentPolicy` so multi-instance deployments observe
  // updates made via the caregiver HTTP API.
  const policy = loadPolicy();
  (spendingTracker as any).policy = policy;
  return spendingTracker;
}
export function resetSpendingTracker(recipientId?: string) {
  if (recipientId) {
    setCurrentRecipient(recipientId);
  }
  const previousTotal =
    spendingTracker.medications +
    spendingTracker.bills +
    spendingTracker.serviceFees;
  // #1069: reuse the single empty-tracker builder so monthTotals is present
  // immediately after a reset instead of waiting for rotateMonthIfNeeded.
  spendingTracker = createEmptySpendingTracker();
  saveSpending(spendingTracker);
  appendAuditEntry({
    event: "spending.reset",
    actor: "caregiver",
    details: { previousTotal: +previousTotal.toFixed(2) },
  });
}

// --- Tool: Compare pharmacy prices (pays via x402) ---
export async function comparePharmacyPrices(
  drugName: string,
  zipCode: string = "90210",
  dosage: string = "unspecified",
) {
  const url = `${PHARMACY_API}/pharmacy/compare?drug=${encodeURIComponent(drugName)}&dosage=${encodeURIComponent(dosage)}&zip=${encodeURIComponent(zipCode)}`;
  const fee = getToolFee('comparePharmacyPrices');
  logger.info({ drug: drugName, fee }, '[x402] paying for pharmacy price query');
  const genericAlternatives = buildGenericAlternatives(drugName);

  if (isMockNetwork()) {
    const receipt = createMockReceipt("x402:pharmacy-prices", {
      drugName,
      zipCode,
    });
    const data = {
      drug: drugName,
      dosage,
      zipCode,
      usedZipCode:
        zipCode === "10001" || zipCode === "33101" ? zipCode : "90210",
      isFallbackZip:
        zipCode !== "90210" && zipCode !== "10001" && zipCode !== "33101",
      protocol: {
        name: "x402",
        mockNetwork: true,
        price: `$${fee.toFixed(3)}`,
        payTo: "mock-pharmacy-price-api",
        receipt,
      },
      prices: [
        {
          pharmacyName: "MockCare Pharmacy",
          pharmacyId: "mock-pharmacy-1",
          price: 4.25,
          distance: "1.0 mi",
          inStock: true,
        },
        {
          pharmacyName: "MockTown Drugs",
          pharmacyId: "mock-pharmacy-2",
          price: 9.75,
          distance: "2.4 mi",
          inStock: true,
        },
      ],
      cheapest: {
        pharmacyName: "MockCare Pharmacy",
        pharmacyId: "mock-pharmacy-1",
        price: 4.25,
        distance: "1.0 mi",
      },
      mostExpensive: {
        pharmacyName: "MockTown Drugs",
        pharmacyId: "mock-pharmacy-2",
        price: 9.75,
      },
      potentialSavings: 5.5,
      savingsPercent: 56.4,
      genericAlternatives,
      substitutionNote: genericAlternatives.length > 0 ? 'Informational only: a generic equivalent may be available. This is not a medical recommendation.' : undefined,
    };
    recordServiceFee(
      fee,
      `x402 query: pharmacy prices for ${drugName}`,
      "mock-pharmacy-price-api",
      receipt.stellarTxHash,
    );
    return data;
  }

  let response: Response;
  try {
    response = await getX402Fetch()(url);
  } catch (err) {
    throw upstreamConnectionError(PHARMACY_UPSTREAM, err);
  }

  if (!response.ok) {
    const error = await response.text();
    throw new Error(
      `Pharmacy API error (${response.status}): ${truncateError(error)}`,
    );
  }

  let data: any;
  try {
    data = await response.json();
  } catch (err) {
    return { ok: false, reason: "MALFORMED_RESPONSE" };
  }
  if (genericAlternatives.length > 0 && !data.genericAlternatives) {
    data.genericAlternatives = genericAlternatives;
    data.substitutionNote = 'Informational only: a generic equivalent may be available. This is not a medical recommendation.';
  }

  // Extract real Stellar tx hash from x402 payment response header
  const txHashResult = extractX402TxHash(response);
  const txHash =
    txHashResult === TX_HASH_EXTRACTION_FAILED ? undefined : txHashResult;
  const txHashStatus =
    txHashResult === TX_HASH_EXTRACTION_FAILED
      ? ("extraction_failed" as const)
      : txHash
        ? ("extracted" as const)
        : undefined;

  // Wait for on-chain settlement before recording the fee
  if (txHash) {
    const settled = await waitForStellarSettlement(txHash);
    if (!settled) {
      throw new Error(
        `x402 settlement not confirmed on-chain for tx ${txHash}`,
      );
    }
  }

  recordServiceFee(
    fee,
    `x402 query: pharmacy prices for ${drugName}`,
    data.protocol?.payTo || "pharmacy-price-api",
    txHash,
    txHashStatus,
  );

  return data;
}

// --- Tool: Fetch Rosa's hospital bill (free endpoint, no x402 payment) ---
export async function fetchRosaBill(recipientId?: string) {
  const rid = recipientId ?? currentRecipientId;
  logger.info({ recipientId: rid }, "[fetch] getting care recipient bill");

  if (isMockNetwork()) {
    return {
      patientName: "Rosa Garcia",
      facilityName: "Mock General Hospital",
      dateOfService: "2026-03-15",
      lineItems: [
        {
          description: "Office visit, moderate",
          cptCode: "99213",
          quantity: 1,
          chargedAmount: 130,
        },
      ],
    };
  }

  const url = new URL(`${BILL_AUDIT_API}/bill/sample`);
  if (rid) url.searchParams.set("recipientId", rid);
  const response = await fetch(url.toString());

  if (!response.ok) {
    throw new Error(
      `Failed to fetch bill (${response.status}): service may be starting up. Try again in a moment.`,
    );
  }

  try {
    return await response.json();
  } catch (err) {
    return { ok: false, reason: "MALFORMED_RESPONSE" };
  }
}

// --- Tool: Fetch care recipient's bill AND audit it in one step (pays via x402) ---
export async function fetchAndAuditBill(recipientId?: string) {
  const rid = recipientId ?? currentRecipientId;
  logger.info(
    { recipientId: rid },
    "[fetch+audit] getting care recipient bill and auditing it",
  );

  // Step 1: Fetch the bill (free)
  const bill = await fetchRosaBill(rid);

  // Step 2: Audit it (pays via x402)
  return await auditBill(bill.lineItems);
}

// --- Tool: Audit a medical bill (pays via x402) ---
export async function auditBill(
  lineItemsInput: unknown,
  options?: { providerId?: string; providerName?: string; recipientId?: string },
) {
  let lineItems: LineItem[];
  try {
    lineItems = validateLineItems(lineItemsInput);
  } catch (error) {
    if (error instanceof BillAuditValidationError) {
      return {
        ok: false,
        reason: error.code,
        message: error.message,
        issues: error.issues,
      };
    }
    throw error;
  }

  const fee = getToolFee("auditBill");
  logger.info(
    { lineItemCount: lineItems.length, fee, providerId: options?.providerId },
    "[x402] paying for bill audit",
  );

  if (isMockNetwork()) {
    const receipt = createMockReceipt("x402:bill-audit", { lineItems });
    const totalCharged = lineItems.reduce(
      (sum, item) => sum + item.chargedAmount,
      0,
    );

    const historyStore = getProviderBillHistoryStore();
    let comparisonBasis;
    const auditedItems = lineItems.map((item) => {
      let status = "valid";
      let errorDescription: string | null = null;
      let suggestedAmount = item.chargedAmount;

      if (options?.providerId) {
        const hist = historyStore.compareAgainstHistory({
          providerId: options.providerId,
          providerName: options.providerName,
          cptCode: item.cptCode,
          currentChargedAmount: item.chargedAmount,
        });
        if (hist) {
          comparisonBasis = {
            priorBillsCount: hist.priorBillsCount,
            dateRange: hist.dateRange,
            providerName: options.providerName || hist.providerId,
          };
          if (hist.isMaterialIncrease) {
            status = "flagged";
            suggestedAmount = +hist.historicalAverage.toFixed(2);
            errorDescription = `Billed amount $${item.chargedAmount.toFixed(
              2,
            )} is ${hist.increasePercent.toFixed(
              1,
            )}% higher than provider historical average of $${hist.historicalAverage.toFixed(
              2,
            )} across ${hist.priorBillsCount} prior bills`;
          }
        }
      }

      return {
        ...item,
        status,
        errorDescription,
        suggestedAmount,
      };
    });

    const errorCount = auditedItems.filter((i) => i.status !== "valid").length;
    const totalOvercharge = auditedItems.reduce((sum, i) => {
      return i.status !== "valid" ? sum + (i.chargedAmount - (i.suggestedAmount ?? i.chargedAmount)) : sum;
    }, 0);
    const totalCorrect = totalCharged - totalOvercharge;

    if (options?.providerId) {
      historyStore.recordBillCharges({
        providerId: options.providerId,
        providerName: options.providerName || "Healthcare Provider",
        recipientId: options.recipientId,
        lineItems,
      });
    }

    const data = {
      auditTimestamp: new Date().toISOString(),
      protocol: {
        name: "x402",
        mockNetwork: true,
        price: `$${fee.toFixed(2)}`,
        payTo: "mock-bill-audit-api",
        receipt,
      },
      totalCharged: +totalCharged.toFixed(2),
      totalCorrect: +totalCorrect.toFixed(2),
      totalOvercharge: +totalOvercharge.toFixed(2),
      savingsPercent: +( (totalOvercharge / (totalCharged || 1)) * 100 ).toFixed(1),
      errorCount,
      lineItems: auditedItems,
      comparisonBasis,
      recommendation:
        errorCount > 0
          ? `Identified $${totalOvercharge.toFixed(2)} in discrepancies compared to provider history. Submit a formal dispute letter before paying.`
          : "Mock network audit completed. No errors detected.",
    };
    recordServiceFee(
      fee,
      "x402 query: medical bill audit",
      "mock-bill-audit-api",
      receipt.stellarTxHash,
    );
    return data;
  }

  let response: Response;
  try {
    response = await getX402Fetch()(`${BILL_AUDIT_API}/bill/audit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        lineItems,
        providerId: options?.providerId,
        providerName: options?.providerName,
        recipientId: options?.recipientId,
      }),
    });
  } catch (err) {
    throw upstreamConnectionError(BILL_AUDIT_UPSTREAM, err);
  }

  if (!response.ok) {
    const error = await response.text();
    const bodyPreview = truncateError(error);

    if (response.status >= 500) {
      throw new Error(
        `Bill Audit API is up but failing (${response.status}). This indicates a downstream/service bug or outage. ` +
          `Try again later or check the Bill Audit service logs. Details: ${bodyPreview}`,
      );
    }

    if (response.status >= 400 && response.status < 500) {
      throw new Error(
        `Bill Audit API rejected the request (${response.status}). This is likely a caller/input issue. ` +
          `Verify the payload schema and required env vars. Details: ${bodyPreview}`,
      );
    }

    throw new Error(
      `Bill Audit API error (${response.status}): ${bodyPreview}`,
    );
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    return { ok: false, reason: "MALFORMED_RESPONSE" };
  }

  const txHashResult = extractX402TxHash(response);
  const txHash =
    txHashResult === TX_HASH_EXTRACTION_FAILED ? undefined : txHashResult;
  const txHashStatus =
    txHashResult === TX_HASH_EXTRACTION_FAILED
      ? ("extraction_failed" as const)
      : txHash
        ? ("extracted" as const)
        : undefined;

  // Wait for on-chain settlement before recording the fee
  if (txHash) {
    const settled = await waitForStellarSettlement(txHash);
    if (!settled) {
      throw new Error(
        `x402 settlement not confirmed on-chain for tx ${txHash}`,
      );
    }
  }

  recordServiceFee(
    fee,
    "x402 query: medical bill audit",
    data.protocol?.payTo || "bill-audit-api",
    txHash,
    txHashStatus,
  );

  return data;
}

// --- Tool: Check drug interactions (pays via x402) ---
export async function checkDrugInteractions(
  medications: string[],
  severityThresholdOverride: 'any' | 'major' | 'moderate' | 'mild' | string = 'any',
  recipientId?: string,
) {
  if (medications.length < 2) {
    return {
      ok: false,
      reason: "NEED_AT_LEAST_TWO_MEDS",
      message: "Drug interaction checks require at least 2 medications.",
      receivedMedications: medications.length,
      requiredMedications: 2,
    };
  }

  const threshold = (
    ['any', 'major', 'moderate', 'mild'].includes(String(severityThresholdOverride).toLowerCase())
      ? String(severityThresholdOverride).toLowerCase()
      : resolveSeverityThreshold(recipientId)
  ) as 'any' | 'major' | 'moderate' | 'mild';

  const medsParam = medications.join(',');
  const fee = getToolFee('checkDrugInteractions');
  logger.info(
    { medicationCount: medications.length, fee, threshold },
    '[x402] paying for drug interaction check',
  );

  const syntheticInteractions = [
    { drug1: 'warfarin', drug2: 'ibuprofen', severity: 'moderate', recommendation: 'Monitor for bleeding risk and consider an alternative pain reliever.' },
    { drug1: 'lisinopril', drug2: 'spironolactone', severity: 'moderate', recommendation: 'Monitor potassium and blood pressure closely.' },
  ].filter((interaction) => medications.some((med) => med.toLowerCase().includes(interaction.drug1)) && medications.some((med) => med.toLowerCase().includes(interaction.drug2)));

  const data = isMockNetwork()
    ? {
        medications,
        protocol: {
          name: 'x402',
          mockNetwork: true,
          price: `$${fee.toFixed(3)}`,
          payTo: 'mock-drug-interaction-api',
          receipt: createMockReceipt('x402:drug-interactions', { medications }).stellarTxHash,
        },
        interactions: syntheticInteractions,
        summary: syntheticInteractions.length > 0
          ? `Detected ${syntheticInteractions.length} interaction(s) while checking ${medications.join(', ')}.`
          : 'Mock network interaction check completed. No interactions detected.',
      }
    : await (async () => {
        const response = await getX402Fetch()(
          `${DRUG_INTERACTION_API}/drug/interactions?meds=${encodeURIComponent(
            medications.join(','),
          )}`,
        );

        if (!response.ok) {
          const error = await response.text();
          throw new Error(
            `Drug Interaction API error (${response.status}): ${truncateError(error)}`,
          );
        }

        const payload = await response.json();
        const txHashResult = extractX402TxHash(response);
        const txHash = txHashResult === TX_HASH_EXTRACTION_FAILED ? undefined : txHashResult;
        const txHashStatus = txHashResult === TX_HASH_EXTRACTION_FAILED
          ? 'extraction_failed' as const
          : txHash ? 'extracted' as const : undefined;

        if (txHash) {
          const settled = await waitForStellarSettlement(txHash);
          if (!settled) {
            throw new Error(
              `x402 settlement not confirmed on-chain for tx ${txHash}`,
            );
          }
        }

        recordServiceFee(
          fee,
          `x402 query: drug interactions for ${medications.join(', ')}`,
          payload.protocol?.payTo || 'drug-interaction-api',
          txHash,
          txHashStatus,
        );
        return payload;
      })();

  const interactions = Array.isArray(data.interactions) ? data.interactions : [];
  const effectiveInteractions = interactions.map((interaction: any) => ({
    ...interaction,
    severity: resolveInteractionSeverity(interaction.severity),
  }));

  const severityWeights: Record<string, number> = { severe: 3, moderate: 2, mild: 1 };
  const highest = effectiveInteractions.reduce((max: string | null, current: any) => {
    if (!max) return current.severity;
    return (severityWeights[current.severity] || 0) > (severityWeights[max] || 0) ? current.severity : max;
  }, null as string | null);

  const decision = effectiveInteractions.length === 0 ? 'none' : shouldBlockInteraction(highest || 'mild', threshold) ? 'block' : 'warn';
  const summaryText = effectiveInteractions.length === 0
    ? 'Mock network interaction check completed. No interactions detected.'
    : decision === 'block'
      ? `Detected ${effectiveInteractions.length} interaction(s) at or above the configured ${threshold} threshold.`
      : `Detected ${effectiveInteractions.length} interaction(s), but they remain below the configured ${threshold} threshold.`;

  return {
    ...data,
    interactions: effectiveInteractions,
    summary: summaryText,
    decision,
    blockingThreshold: threshold,
    ok: true,
  };
}

// --- Tool: Check spending policy ---
export function checkSpendingPolicy(amount: number, category: PaymentCategory) {
  // Always load the latest policy from disk so multi-instance deployments
  // pick up caregiver updates performed via POST /agent/policy.
  const policy = loadPolicy();
  const result = evaluateSpendingPolicy(policy, spendingTracker, amount, category);
  if (!result.allowed) {
    let reasonText = "Policy-blocked payment exceeds current budget limits.";
    if (result.reason?.includes("monthly budget")) {
      reasonText = `${category} payment exceeds the current monthly budget.`;
    } else if (result.reason?.includes("daily limit")) {
      reasonText = "Payment exceeds the current daily limit but is clinically time-sensitive.";
    }
    return {
      ...result,
      exceptionRequestable: true,
      exceptionRequest: {
        amount,
        category,
        reason: reasonText,
      },
    };
  }

  const budget =
    category === TRANSACTION_CATEGORY.MEDICATIONS
      ? policy.medicationMonthlyBudget
      : policy.billMonthlyBudget;
  const thresholdPct =
    policy.warningThresholdPct ?? DEFAULT_WARNING_THRESHOLD_PCT;
  const projectedSpend = result.currentSpending + amount;
  const projectedPct = budget > 0 ? (projectedSpend / budget) * 100 : 0;
  if (projectedPct >= thresholdPct) {
    const warningMsg = `Spending on ${category} will reach ${projectedPct.toFixed(0)}% of the $${budget} budget after this payment ($${projectedSpend.toFixed(2)} of $${budget}).`;
    appendAuditEntry({
      event: "policy.budget_warning",
      actor: "agent",
      details: {
        category,
        amount,
        currentSpending: result.currentSpending,
        projectedSpend: +projectedSpend.toFixed(2),
        budget,
        thresholdPct,
        projectedPct: +projectedPct.toFixed(1),
      },
    });
    notify({
      level: "warning",
      title: `Budget Warning — ${category}`,
      description: warningMsg,
      context: {
        category,
        thresholdPct,
        projectedPct: +projectedPct.toFixed(1),
        budget,
      },
    });
    logger.warn(
      { category, thresholdPct, projectedPct: +projectedPct.toFixed(1) },
      "[Policy] soft warning threshold crossed",
    );
  }

  return {
    ...result,
    ...(projectedPct >= thresholdPct
      ? {
          budgetWarning: true,
          budgetWarningPct: +projectedPct.toFixed(1),
          warningThresholdPct: thresholdPct,
        }
      : {}),
  };
}

/** Month-to-date spend a policy decision is evaluated against. */
export interface SpendingPolicyState {
  medications: number;
  bills: number;
  serviceFees: number;
  transactions: ReadonlyArray<Pick<Transaction, "timestamp" | "amount" | "category">>;
}

/**
 * Pure policy decision behind check_spending_policy. Split out so the
 * dashboard's policy-change preview (#1238) can replay historical
 * transactions through the exact same rules instead of duplicating them.
 * `now` picks the "today" window used for the daily limit.
 */
export function evaluateSpendingPolicy(
  policy: SpendingPolicy,
  state: SpendingPolicyState,
  amount: number,
  category: PaymentCategory,
  now: Date = new Date(),
) {
  const budget =
    category === TRANSACTION_CATEGORY.MEDICATIONS
      ? policy.medicationMonthlyBudget
      : policy.billMonthlyBudget;
  const currentSpending =
    category === TRANSACTION_CATEGORY.MEDICATIONS
      ? state.medications
      : state.bills;
  const remaining = roundBudget(budget - currentSpending);
  const totalMonthlySpending =
    state.medications +
    state.bills +
    state.serviceFees;
  const globalRemaining = roundBudget(
    policy.monthlyLimit - totalMonthlySpending,
  );

  const effectiveTz = policy.timezone ?? SPENDING_TIMEZONE;
  const { dayStart, dayEnd } = getLocalDayBounds(effectiveTz, now);
  const dayStartMs = dayStart.getTime();
  const dayEndMs = dayEnd.getTime();
  const totalToday = state.transactions
    .filter((t) => {
      const txTimestamp = new Date(t.timestamp).getTime();
      return (
        Number.isFinite(txTimestamp) &&
        txTimestamp >= dayStartMs &&
        txTimestamp < dayEndMs &&
        t.category === category
      );
    })
    .reduce((sum, t) => sum + t.amount, 0);
  const dailyRemaining = roundBudget(policy.dailyLimit - totalToday);
  const monthlyRemaining = remaining;

  if (amount > globalRemaining) {
    return {
      allowed: false,
      reason: `Payment of $${amount.toFixed(2)} would exceed overall monthly limit. Monthly limit: $${policy.monthlyLimit}, spent: $${totalMonthlySpending.toFixed(2)}, remaining: $${globalRemaining.toFixed(2)}`,
      requiresApproval: false,
      currentSpending,
      budgetRemaining: remaining,
      globalBudgetRemaining: globalRemaining,
      dailyRemaining,
      monthlyRemaining,
    };
  }

  if (amount > remaining) {
    return {
      allowed: false,
      reason: `Payment of $${amount.toFixed(2)} exceeds ${category} monthly budget. Budget: $${budget}, spent: $${currentSpending.toFixed(2)}, remaining: $${remaining.toFixed(2)}`,
      requiresApproval: false,
      currentSpending,
      budgetRemaining: remaining,
      dailyRemaining,
      monthlyRemaining,
    };
  }

  if (totalToday + amount > policy.dailyLimit) {
    return {
      allowed: false,
      reason: `Payment of $${amount.toFixed(2)} would exceed daily limit of $${policy.dailyLimit}. Already spent today: $${totalToday.toFixed(2)}`,
      requiresApproval: false,
      currentSpending,
      budgetRemaining: remaining,
      dailyRemaining,
      monthlyRemaining,
    };
  }

  return {
    allowed: true,
    requiresApproval: amount >= policy.approvalThreshold,
    currentSpending,
    budgetRemaining: roundBudget(remaining - amount),
    dailyRemaining,
    monthlyRemaining,
  };
}

export type PolicyOutcome = "allowed" | "requires_approval" | "blocked";

export interface PolicyImpactEntry {
  id: string;
  timestamp: string;
  description: string;
  amount: number;
  category: PaymentCategory;
  before: PolicyOutcome;
  after: PolicyOutcome;
  changed: boolean;
}

export interface PolicyImpact {
  /** How many recent payments were replayed. */
  evaluated: number;
  /** Payments the current policy allowed that the proposed one would block. */
  newlyBlocked: number;
  /** Payments the current policy blocked that the proposed one would allow. */
  newlyAllowed: number;
  /** Payments whose approval requirement flips either way. */
  approvalChanged: number;
  entries: PolicyImpactEntry[];
}

function policyOutcome(
  result: ReturnType<typeof evaluateSpendingPolicy>,
): PolicyOutcome {
  if (!result.allowed) return "blocked";
  return result.requiresApproval ? "requires_approval" : "allowed";
}

function yearMonthOf(date: Date, tz: string): string {
  return getLocalDateStr(tz, date).slice(0, 7);
}

/**
 * Estimates how a proposed policy would have treated the recipient's most
 * recent medication/bill payments (#1238). Each payment is re-evaluated with
 * evaluateSpendingPolicy() against the month-to-date and same-day spend that
 * preceded it, once under the current policy and once under the proposed one.
 * Prior spend is taken as it actually happened, so the estimate answers "would
 * this payment have gone through?" rather than modelling cascading effects.
 */
export function simulatePolicyImpact(
  currentPolicy: SpendingPolicy,
  proposedPolicy: SpendingPolicy,
  transactions: ReadonlyArray<Transaction>,
  limit = 10,
): PolicyImpact {
  const tz = currentPolicy.timezone ?? SPENDING_TIMEZONE;
  const spent = transactions
    .filter((t) => {
      const ts = new Date(t.timestamp).getTime();
      return (
        Number.isFinite(ts) &&
        (t.status === "completed" || t.status === "approved") &&
        Number.isFinite(t.amount)
      );
    })
    .sort(
      (a, b) =>
        new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    );

  const payments = spent
    .filter(
      (t) =>
        t.category === TRANSACTION_CATEGORY.MEDICATIONS ||
        t.category === TRANSACTION_CATEGORY.BILLS,
    )
    .slice(-limit);

  const entries = payments.map((tx): PolicyImpactEntry => {
    const at = new Date(tx.timestamp);
    const atMs = at.getTime();
    const month = yearMonthOf(at, tz);
    const prior = spent.filter((t) => {
      const ts = new Date(t.timestamp).getTime();
      return t !== tx && ts <= atMs && yearMonthOf(new Date(ts), tz) === month;
    });
    const sum = (category: string) =>
      prior
        .filter((t) => t.category === category)
        .reduce((s, t) => s + t.amount, 0);
    const state: SpendingPolicyState = {
      medications: sum(TRANSACTION_CATEGORY.MEDICATIONS),
      bills: sum(TRANSACTION_CATEGORY.BILLS),
      serviceFees: sum(TRANSACTION_CATEGORY.SERVICE_FEES),
      transactions: prior,
    };
    const category = tx.category as PaymentCategory;
    const before = policyOutcome(
      evaluateSpendingPolicy(currentPolicy, state, tx.amount, category, at),
    );
    const after = policyOutcome(
      evaluateSpendingPolicy(proposedPolicy, state, tx.amount, category, at),
    );
    return {
      id: tx.id,
      timestamp: tx.timestamp,
      description: tx.description,
      amount: tx.amount,
      category,
      before,
      after,
      changed: before !== after,
    };
  });

  return {
    evaluated: entries.length,
    newlyBlocked: entries.filter(
      (e) => e.before !== "blocked" && e.after === "blocked",
    ).length,
    newlyAllowed: entries.filter(
      (e) => e.before === "blocked" && e.after !== "blocked",
    ).length,
    approvalChanged: entries.filter(
      (e) =>
        e.before !== "blocked" &&
        e.after !== "blocked" &&
        e.before !== e.after,
    ).length,
    entries: entries.reverse(),
  };
}

/** Preview of a proposed policy against the current recipient's history. */
export function previewSpendingPolicy(
  proposed: SpendingPolicyInput,
  limit?: number,
): PolicyImpact {
  const current = loadPolicy();
  const normalized: SpendingPolicy = { ...current, ...proposed } as SpendingPolicy;
  assertValidSpendingPolicy(normalized);
  return simulatePolicyImpact(
    current,
    normalized,
    spendingTracker.transactions,
    limit,
  );
}

async function executeMedicationPayment(
  pharmacyId: string,
  pharmacyName: string,
  drugName: string,
  amount: number,
) {
  logger.info(
    { pharmacy: pharmacyName, amount },
    "[MPP] paying for medication",
  );

  let stellarTxHash: string | undefined;
  let mppOrderId: string | undefined;

  if (isMockNetwork()) {
    const receipt = createMockReceipt("mpp:medication-order", {
      pharmacyId,
      pharmacyName,
      drugName,
      amount,
    });
    stellarTxSubmittedTotal.inc({ result: "success" });
    paymentsUsdcTotal.inc({ type: "medication" });
    return {
      success: true,
      stellarTxHash: receipt.stellarTxHash,
      mppOrderId: receipt.receiptId,
    };
  }

  try {
    const response = await mppClient.fetch(
      `${PHARMACY_PAYMENT_API}/pharmacy/order`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          drug: drugName,
          pharmacy: pharmacyName,
          amount,
        }),
      },
    );

    let data;
    try {
      data = await response.json();
    } catch (err) {
      return { ok: false, reason: "MALFORMED_RESPONSE" };
    }
    if (!data.success) {
      throw new Error(data.error || "MPP payment failed");
    }

    // Prefer an explicit receipt provided in the HTTP response headers
    // (Payment-Receipt) or in the JSON body. Do NOT rely on a module-level
    // `lastTxHash` value because parallel payments can race and overwrite
    // that shared state.
    const receiptHeader =
      response.headers.get("Payment-Receipt") ||
      response.headers.get("payment-receipt");
    if (receiptHeader) {
      try {
        const receipt = JSON.parse(
          Buffer.from(receiptHeader, "base64").toString(),
        );
        stellarTxHash =
          receipt.reference ||
          receipt.hash ||
          receipt.transaction ||
          receipt.stellarTxHash;
      } catch {
        // If header is not base64 JSON, treat it as a raw hash
        stellarTxHash = receiptHeader;
      }
    }

    // Fallbacks from body
    if (!stellarTxHash && data.receipt) {
      stellarTxHash =
        data.receipt.stellarTxHash ||
        data.receipt.reference ||
        data.receipt.hash ||
        data.receipt.transaction;
    }
    if (!stellarTxHash && data.order && data.order.receipt) {
      stellarTxHash = data.order.receipt;
    }

    mppOrderId = data.order?.id;
  } catch (err: any) {
    stellarTxSubmittedTotal.inc({ result: "error" });
    return { success: false, error: `MPP payment failed: ${err.message}` };
  }

  // Standardize on a real 64-char hex hash or undefined (#14) — never an
  // un-decodable receipt blob — so downstream consumers (e.g. TxLink) don't
  // need to guess at the shape of this field.
  if (stellarTxHash && !STELLAR_TX_HASH_RE.test(stellarTxHash)) {
    logger.warn(
      { receivedValue: stellarTxHash },
      "[MPP] payment succeeded but receipt did not contain a valid Stellar tx hash",
    );
    stellarTxHash = undefined;
  }

  stellarTxSubmittedTotal.inc({ result: "success" });
  paymentsUsdcTotal.inc({ type: "medication" });

  return { success: true, stellarTxHash, mppOrderId };
}

async function executeBillPayment(
  providerId: string,
  providerName: string,
  description: string,
  amount: number,
) {
  const recipientKey = process.env.BILL_PROVIDER_PUBLIC_KEY;
  if (!recipientKey) {
    return { success: false, error: "BILL_PROVIDER_PUBLIC_KEY not configured" };
  }

  logger.info(
    { provider: providerName, amount },
    "[Stellar] transferring USDC",
  );

  let stellarTxHash: string | undefined;
  try {
    const account = await horizonServer.loadAccount(agentKeypair.publicKey());
    const usdcAsset = new Asset("USDC", USDC_ISSUER);

    const paymentOp = Operation.payment({
      destination: recipientKey,
      asset: usdcAsset,
      amount: amount.toFixed(7),
    });

    const result = await submitTransactionWithFeeBump(
      horizonServer,
      account,
      [paymentOp],
      agentKeypair,
    );

    stellarTxHash = result.hash;
    logger.info(
      { txHash: stellarTxHash, fee: result.fee },
      "[Stellar] TX confirmed",
    );
  } catch (err: any) {
    stellarTxSubmittedTotal.inc({ result: "error" });
    const errorDetail =
      err?.response?.data?.extras?.result_codes || err.message;
    return {
      success: false,
      error: `Stellar USDC transfer failed: ${JSON.stringify(errorDetail)}`,
    };
  }

  stellarTxSubmittedTotal.inc({ result: "success" });
  paymentsUsdcTotal.inc({ type: "bill" });

  return { success: true, stellarTxHash };
}

async function getPendingTransaction(txId: string) {
  const tracker = getSpendingTracker();
  const tx = tracker.transactions.find((t: any) => t.id === txId);
  if (!tx) {
    return { error: "Transaction not found" };
  }
  if (tx.status !== "pending") {
    return { error: "Transaction is not pending" };
  }
  return { tx, tracker };
}

export async function approvePendingTransaction(txId: string): Promise<any> {
  const tracker = spendingTracker;
  const tx = tracker.transactions.find((t: any) => t.id === txId);
  if (!tx) return { success: false, error: "Transaction not found" };
  if (tx.status !== "pending")
    return { success: false, error: "Transaction is not pending" };

  let result: any;
  try {
    if (tx.category === TRANSACTION_CATEGORY.MEDICATIONS) {
      const match = tx.description.match(/(.+) from (.+)/);
      if (!match) throw new Error("Cannot parse transaction description");
      const [, drugName, pharmacyName] = match;
      result = await executeMedicationPayment(
        tx.recipient,
        pharmacyName,
        drugName,
        tx.amount,
      );
    } else if (tx.category === TRANSACTION_CATEGORY.BILLS) {
      const match = tx.description.match(/(.+) — (.+)/);
      if (!match) throw new Error("Cannot parse transaction description");
      const [, description, providerName] = match;
      result = await executeBillPayment(
        tx.recipient,
        providerName,
        description,
        tx.amount,
      );
    } else {
      throw new Error("Unknown transaction category");
    }
  } catch (err: any) {
    tx.status = "rejected";
    saveSpending(tracker);
    spendingTracker = tracker;
    return { success: false, error: err.message };
  }

  if (!result.success) {
    tx.status = "rejected";
    saveSpending(tracker);
    spendingTracker = tracker;
    return { success: false, error: result.error };
  }

  tx.status = "completed";
  tx.stellarTxHash = result.stellarTxHash;
  if (result.mppOrderId) tx.mppOrderId = result.mppOrderId;

  rotateMonthIfNeeded(spendingTracker);
  if (tx.category === TRANSACTION_CATEGORY.MEDICATIONS) {
    spendingTracker.medications += tx.amount;
    agentSpendingUsd.set(
      { category: TRANSACTION_CATEGORY.MEDICATIONS },
      spendingTracker.medications,
    );
  } else if (tx.category === TRANSACTION_CATEGORY.BILLS) {
    spendingTracker.bills += tx.amount;
    agentSpendingUsd.set(
      { category: TRANSACTION_CATEGORY.BILLS },
      spendingTracker.bills,
    );
  }
  agentTransactionsTotal.inc({ status: "completed" });
  tracker.transactions = tracker.transactions.map((t: any) =>
    t.id === tx.id ? tx : t,
  );
  saveSpending(tracker);
  spendingTracker = tracker;

  return { success: true, transaction: tx };
}

export function cancelPendingTransaction(txId: string): any {
  const tracker = spendingTracker;
  const tx = tracker.transactions.find((t: any) => t.id === txId);
  if (!tx) return { success: false, error: "Transaction not found" };
  if (tx.status !== "pending")
    return { success: false, error: "Transaction is not pending" };

  tx.status = "cancelled";
  tracker.transactions = tracker.transactions.map((t: any) =>
    t.id === tx.id ? tx : t,
  );
  saveSpending(tracker);
  spendingTracker = tracker;
  return { success: true, transaction: tx };
}

export async function processPendingTransactions() {
  const tracker = spendingTracker;
  const now = Date.now();
  const pending = tracker.transactions.filter(
    (t: any) =>
      t.status === "pending" &&
      t.pendingUntil &&
      new Date(t.pendingUntil).getTime() <= now,
  );
  for (const tx of pending) {
    await approvePendingTransaction(tx.id);
  }
  return { processed: pending.map((t: any) => t.id) };
}

// --- Tool: Pay for medication via MPP Charge (real Stellar payment) ---
export async function payForMedication(
  arg1: string,
  arg2: string | number,
  arg3: string,
  arg4?: number | string,
  skipApproval: boolean = false,
  daysSupply: number = 30,
  memo?: string,
  _recipientId?: string,
  costSplit?: {
    shares: Array<{
      caregiverId?: string;
      contributor_id?: string;
      caregiverName?: string;
      contributor_name?: string;
      amount?: number;
      share_amount?: number;
      status?: "owed" | "settled";
    }>;
    payerId?: string;
    payerName?: string;
    description?: string;
  },
) {
  let pharmacyId: string;
  let pharmacyName: string;
  let drugName: string;
  let amount: number;
  let targetRecipientId: string;

  if (typeof arg2 === "number") {
    // Dual signature support: payForMedication(drugName, amount, pharmacyName, recipientId)
    drugName = arg1;
    amount = arg2;
    pharmacyName = arg3;
    pharmacyId = pharmacyName.toLowerCase().replace(/\s+/g, "-");
    targetRecipientId = typeof arg4 === "string" ? arg4 : currentRecipientId;
  } else {
    // Standard signature: payForMedication(pharmacyId, pharmacyName, drugName, amount, skipApproval, daysSupply, _recipientId)
    pharmacyId = arg1;
    pharmacyName = arg2;
    drugName = arg3;
    amount = typeof arg4 === "number" ? arg4 : 0;
    targetRecipientId = _recipientId ?? currentRecipientId;
  }

  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_PAYMENT) {
    return {
      success: false,
      error: `Invalid payment amount: $${amount}. Amount must be a positive finite number <= $${MAX_PAYMENT}.`,
    };
  }
  // Check multi-sig authorization (Issue #1226) - custody-level check beyond single-key caps & policy checks
  const multisigConfig = loadMultisigConfig(targetRecipientId);
  const multisigNeeded = isMultisigRequired(amount, targetRecipientId);
  if (multisigNeeded && (multisigConfig.coSignerPublicKey || multisigConfig.coSigners.length > 0)) {
    const msigReq = await createMultisigRequest({
      recipientId: targetRecipientId,
      type: "medication",
      description: `${drugName} from ${pharmacyName}`,
      amount,
      recipientAddress: pharmacyId,
      destinationWallet: pharmacyId,
      envelopeXdr: Buffer.from(
        JSON.stringify({ pharmacyId, pharmacyName, drugName, amount }),
      ).toString("base64"),
      requiredSigner: multisigConfig.coSignerPublicKey || multisigConfig.coSigners[0],
      windowMinutes: multisigConfig.windowMinutes,
    });

    const tx: Transaction & { pendingUntil?: string; submittedAt?: string } = {
      id: `tx-${Date.now()}`,
      timestamp: new Date().toISOString(),
      type: "medication" as const,
      description: `${drugName} from ${pharmacyName} [Awaiting Co-Signer Multi-Sig]`,
      amount,
      recipient: pharmacyId,
      status: "pending" as const,
      category: TRANSACTION_CATEGORY.MEDICATIONS,
      pendingUntil: msigReq.expiresAt,
      submittedAt: new Date().toISOString(),
    };
    spendingTracker.transactions.push(tx);
    agentTransactionsTotal.inc({ status: "pending" });
    appendTransaction(tx, targetRecipientId);

    return {
      success: false,
      multisigPending: true,
      requestId: msigReq.id,
      requiredSignatures: 2,
      status: "pending_cosignature",
      requiredSigner: msigReq.requiredSigner,
      expiresAt: msigReq.expiresAt,
      message: `Payment of $${amount.toFixed(2)} exceeds threshold of $${multisigConfig.thresholdAmount.toFixed(2)}. Multi-signature authorization required.`,
      error: `REQUIRES CO-SIGNER MULTI-SIG: $${amount.toFixed(2)} exceeds multi-sig threshold ($${multisigConfig.thresholdAmount.toFixed(2)}). Order requires co-caregiver signature in Wallet tab.`,
      transaction: tx,
    };
  }

  if (amount > getPlatformTxCap()) {
    return {
      success: false,
      error: `BLOCKED BY PLATFORM CAP: $${amount.toFixed(2)} exceeds MAX_SINGLE_TX_USDC ($${getPlatformTxCap().toFixed(2)})`,
    };
  }

  // Check recipient allergies (Issue #1230)
  const allergyCheck = checkMedicationAllergies(drugName, targetRecipientId);
  if (allergyCheck.blocked) {
    const primaryConflict = allergyCheck.conflicts.find(
      (c) => c.severity === "severe" || c.severity === "life_threatening",
    );
    logger.warn(
      { drugName, recipientId: targetRecipientId, conflict: primaryConflict },
      "[allergy-check] payment blocked due to severe allergy contraindication",
    );
    return {
      success: false,
      blocked: true,
      reason: "ALLERGY_CONTRAINDICATION",
      error: `BLOCKED BY ALLERGY GUARD: Patient has documented ${primaryConflict?.severity.replace("_", "-")} allergy to ${primaryConflict?.allergy.substance}. Cannot order ${drugName}.`,
      conflicts: allergyCheck.conflicts,
    };
  }
  // Validate optional memo: Stellar MEMO_TEXT is limited to 28 bytes.
  if (memo !== undefined) {
    const memoBytes = Buffer.byteLength(memo, "utf8");
    if (memoBytes > STELLAR_MEMO_TEXT_MAX_BYTES) {
      return {
        success: false,
        error: `Memo too long: ${memoBytes} bytes. Maximum is ${STELLAR_MEMO_TEXT_MAX_BYTES} bytes for Stellar MEMO_TEXT.`,
      };
    }
  }

  // Atomically check policy and reserve the budget before the async payment
  // (Issues #209, #1060).
  const reservation = await updateSpending(
    {
      type: "medication",
      category: TRANSACTION_CATEGORY.MEDICATIONS,
      description: `${drugName} from ${pharmacyName}`,
      amount,
      recipient: pharmacyId,
    },
    skipApproval,
  );
  if (!reservation.ok) {
    const { policyCheck, transaction } = reservation;
    if (reservation.status === "pending") {
      return {
        success: false,
        error: `REQUIRES CAREGIVER APPROVAL: ${amount.toFixed(2)} exceeds the ${currentPolicy.approvalThreshold} approval threshold.`,
        transaction,
      };
    }

    const reason = policyCheck.reason!.includes("daily")
      ? "daily_limit"
      : policyCheck.reason!.includes("overall monthly limit")
        ? "monthly_limit"
        : "budget";
    policyBlocksTotal.inc({ reason });
    paymentRejectedTotal.inc({ reason });

    // Surface the full budget context so the LLM can decide whether to ask
    // the caregiver for an override or pick a cheaper option (Issue #160).
    const dailyRemaining = policyCheck.dailyRemaining ?? 0;
    const monthlyRemaining = policyCheck.monthlyRemaining ?? 0;
    const budgetContext = {
      reason,
      attempted: amount,
      dailyRemaining,
      monthlyRemaining,
      suggestion:
        `Relay this to the caregiver: the $${amount.toFixed(2)} payment was blocked by the spending policy. ` +
        `Remaining budget is $${dailyRemaining.toFixed(2)} today and $${monthlyRemaining.toFixed(2)} this month for ${TRANSACTION_CATEGORY.MEDICATIONS}. ` +
        `Ask them to approve a one-time override, or choose a cheaper option that fits the remaining budget.`,
    };

    return {
      success: false,
      error: `BLOCKED BY SPENDING POLICY: ${policyCheck.reason}`,
      transaction,
      budgetContext,
    };
  }

  // Execute real MPP charge payment to pharmacy (outside the mutex — can be slow)
  const paymentResult = await executeMedicationPayment(
    pharmacyId,
    pharmacyName,
    drugName,
    amount,
  );
  if (!paymentResult.success) {
    // Roll back the optimistic reservation on payment failure.
    spendingTracker.medications -= amount;
    return paymentResult;
  }

  const tx: Transaction = {
    id: `tx-${Date.now()}`,
    timestamp: new Date().toISOString(),
    type: "medication" as const,
    description: `${drugName} from ${pharmacyName} [MPP Charge]`,
    amount,
    recipient: pharmacyId,
    stellarTxHash: paymentResult.stellarTxHash,
    mppOrderId: paymentResult.mppOrderId,
    status: "completed" as const,
    category: TRANSACTION_CATEGORY.MEDICATIONS,
    ...(memo ? { memo } : {}),
    // New medication orders start with 'submitted' status (Feature: order lifecycle).
    order_status: "submitted" as const,
    order_status_history: [
      {
        status: "submitted" as const,
        timestamp: new Date().toISOString(),
        updatedBy: "system",
      },
    ],
  };

  // medications was already incremented during the reservation step above.
  spendingTracker.transactions.push(tx);
  agentTransactionsTotal.inc({ status: "completed" });
  agentSpendingUsd.set(
    { category: TRANSACTION_CATEGORY.MEDICATIONS },
    spendingTracker.medications,
  );
  // Append only the new completed transaction — O(1) write (Issue #205)
  appendTransaction(tx);

  // Register the new order in the order-lifecycle tracker (Feature: order status).
  createOrderRecord(tx.id, currentRecipientId, drugName, pharmacyName);

  // Schedule adherence reminder (Issue #264)
  const reminderDate = new Date(
    Date.now() + daysSupply * 24 * 60 * 60 * 1000,
  ).toISOString();
  await appendAdherenceEntry({
    recipientId: currentRecipientId,
    reminderDate,
    drug: drugName,
    orderId: paymentResult.mppOrderId || tx.id,
  });

  // Notify on significant payment (Issue #265)
  if (amount > currentPolicy.approvalThreshold) {
    notify({
      level: "info",
      title: "Medication Payment Made",
      description: `$${amount.toFixed(2)} paid for ${drugName} at ${pharmacyName}. Adherence reminder scheduled for ${new Date(reminderDate).toLocaleDateString()}.`,
      context: {
        recipientId: currentRecipientId,
        txId: tx.id,
        stellarTxHash: paymentResult.stellarTxHash,
      },
    });
  }

  let createdSplit;
  if (costSplit?.shares && Array.isArray(costSplit.shares) && costSplit.shares.length > 0) {
    try {
      createdSplit = getCareRecipientsStore().createCostSplit({
        recipientId: targetRecipientId,
        transactionId: tx.id,
        totalAmount: amount,
        payerId: costSplit.payerId || "primary_caregiver",
        payerName: costSplit.payerName || "Primary Caregiver",
        description: costSplit.description || `${drugName} from ${pharmacyName}`,
        shares: costSplit.shares.map((s) => ({
          caregiverId: s.caregiverId || s.contributor_id || "contributor",
          caregiverName: s.caregiverName || s.contributor_name || "Caregiver",
          amount: Number(s.amount || s.share_amount || 0),
          status: s.status || "owed",
        })),
      });
    } catch (err: any) {
      logger.warn({ err: err?.message || err }, "[cost-split] failed recording medication split");
    }
  }

  return { success: true, transaction: tx, ...(createdSplit ? { costSplit: createdSplit } : {}) };
}

// Helper: build, sign, and submit a single USDC payment so payBill can retry on tx_bad_seq
async function buildAndSubmitUsdcPayment(
  account: any,
  recipientKey: string,
  amount: number,
): Promise<string> {
  const usdcAsset = new Asset("USDC", USDC_ISSUER);
  const stellarTx = new TransactionBuilder(account, {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.payment({
        destination: recipientKey,
        asset: usdcAsset,
        amount: amount.toFixed(7),
      }),
    )
    .setTimeout(30)
    .build();
  stellarTx.sign(agentKeypair);
  const sigHint = stellarTx.signatures[0]?.hint();
  if (!sigHint || !sigHint.equals(agentKeypair.signatureHint())) {
    throw new Error(
      `Signer mismatch: expected ${agentKeypair.publicKey()} — refusing to submit`,
    );
  }
  console.log(
    `  [Stellar] Signer verified: ${agentKeypair.publicKey().slice(0, 8)}...`,
  );
  const result = await horizonServer.submitTransaction(stellarTx);
  return (result as any).hash;
}

// --- Tool: Pay a medical bill via real Stellar USDC transfer ---
export async function payBill(
  arg1: string,
  arg2: string | number,
  arg3: string,
  arg4?: number | string,
  skipApproval: boolean = false,
  memo?: string,
  _recipientId?: string,
  costSplit?: {
    shares: Array<{
      caregiverId?: string;
      contributor_id?: string;
      caregiverName?: string;
      contributor_name?: string;
      amount?: number;
      share_amount?: number;
      status?: "owed" | "settled";
    }>;
    payerId?: string;
    payerName?: string;
    description?: string;
  },
) {
  let providerId: string;
  let providerName: string;
  let description: string;
  let amount: number;
  let targetRecipientId: string;

  if (typeof arg2 === "number") {
    // Dual signature support: payBill(providerId/destination, amount, description, recipientId)
    providerId = arg1;
    amount = arg2;
    description = arg3;
    providerName = description;
    targetRecipientId = typeof arg4 === "string" ? arg4 : currentRecipientId;
  } else {
    // Standard signature: payBill(providerId, providerName, description, amount, skipApproval, _recipientId)
    providerId = arg1;
    providerName = arg2;
    description = arg3;
    amount = typeof arg4 === "number" ? arg4 : 0;
    targetRecipientId = _recipientId || currentRecipientId;
  }

  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_PAYMENT) {
    return {
      success: false,
      error: `Invalid payment amount: $${amount}. Amount must be a positive finite number <= $${MAX_PAYMENT}.`,
    };
  }
  // Check multi-sig authorization (Issue #1226) - custody-level check beyond single-key caps & policy checks
  const multisigConfig = loadMultisigConfig(targetRecipientId);
  const multisigNeeded = isMultisigRequired(amount, targetRecipientId);
  if (multisigNeeded && (multisigConfig.coSignerPublicKey || multisigConfig.coSigners.length > 0)) {
    let envelopeXdr: string = "";
    try {
      const account = new Account(agentKeypair.publicKey(), "100");
      const usdcAsset = new Asset("USDC", USDC_ISSUER);
      const paymentOp = Operation.payment({
        destination: providerId,
        asset: usdcAsset,
        amount: amount.toFixed(7),
      });
      const fee = "100";
      const builder = new TransactionBuilder(account, {
        fee,
        networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
      });
      builder.addOperation(paymentOp);
      builder.setTimeout((multisigConfig.windowMinutes || 1440) * 60);
      const built = builder.build();
      built.sign(agentKeypair);
      envelopeXdr = built.toXDR();
    } catch {
      envelopeXdr = Buffer.from(
        JSON.stringify({ recipientKey: providerId, providerName, amount, description }),
      ).toString("base64");
    }

    const msigReq = await createMultisigRequest({
      recipientId: targetRecipientId,
      type: "bill",
      description: `${description} — ${providerName}`,
      amount,
      destinationWallet: providerId,
      recipientAddress: providerId,
      envelopeXdr,
      requiredSigner: multisigConfig.coSignerPublicKey || multisigConfig.coSigners[0],
      windowMinutes: multisigConfig.windowMinutes,
    });

    const tx: Transaction & { pendingUntil?: string; submittedAt?: string } = {
      id: `tx-${Date.now()}`,
      timestamp: new Date().toISOString(),
      type: "bill" as const,
      description: `${description} — ${providerName} [Awaiting Co-Signer Multi-Sig]`,
      amount,
      recipient: providerId,
      status: "pending" as const,
      category: TRANSACTION_CATEGORY.BILLS,
      pendingUntil: msigReq.expiresAt,
      submittedAt: new Date().toISOString(),
    };
    spendingTracker.transactions.push(tx);
    agentTransactionsTotal.inc({ status: "pending" });
    appendTransaction(tx, targetRecipientId);

    return {
      success: false,
      multisigPending: true,
      requestId: msigReq.id,
      requiredSignatures: 2,
      status: "pending_cosignature",
      requiredSigner: msigReq.requiredSigner,
      expiresAt: msigReq.expiresAt,
      message: `Payment of $${amount.toFixed(2)} exceeds threshold of $${multisigConfig.thresholdAmount.toFixed(2)}. Multi-signature authorization required.`,
      error: `REQUIRES CO-SIGNER MULTI-SIG: $${amount.toFixed(2)} exceeds multi-sig threshold ($${multisigConfig.thresholdAmount.toFixed(2)}). Transaction envelope generated awaiting co-caregiver signature in Wallet tab.`,
      transaction: tx,
    };
  }

  if (amount > getPlatformTxCap()) {
    return {
      success: false,
      error: `BLOCKED BY PLATFORM CAP: $${amount.toFixed(2)} exceeds MAX_SINGLE_TX_USDC ($${getPlatformTxCap().toFixed(2)})`,
    };
  }
  // Validate optional memo: Stellar MEMO_TEXT is limited to 28 bytes.
  if (memo !== undefined) {
    const memoBytes = Buffer.byteLength(memo, "utf8");
    if (memoBytes > STELLAR_MEMO_TEXT_MAX_BYTES) {
      return {
        success: false,
        error: `Memo too long: ${memoBytes} bytes. Maximum is ${STELLAR_MEMO_TEXT_MAX_BYTES} bytes for Stellar MEMO_TEXT.`,
      };
    }
  }
  // Atomically check policy and reserve the budget before the async payment
  // (Issue #209).
  const releaseBill = await getBudgetMutex(currentRecipientId).acquire();
  let billPolicyCheck: ReturnType<typeof checkSpendingPolicy>;
  try {
    rotateMonthIfNeeded(spendingTracker);
    billPolicyCheck = checkSpendingPolicy(amount, TRANSACTION_CATEGORY.BILLS);
    if (!billPolicyCheck.allowed) {
      const reason = billPolicyCheck.reason!.includes("daily")
        ? "daily_limit"
        : "budget";
      policyBlocksTotal.inc({ reason });

      const tx = {
        id: `tx-${Date.now()}`,
        timestamp: new Date().toISOString(),
        type: "bill" as const,
        description: `${description} — ${providerName}`,
        amount,
        recipient: providerId,
        status: "blocked" as const,
        category: TRANSACTION_CATEGORY.BILLS,
      };
      spendingTracker.transactions.push(tx);
      appendTransaction(tx as any);

      // Notify caregiver that a bill payment was blocked by policy (push
      // channel included via "all" — Feature: push notifications).
      notify({
        level: "warning",
        title: "Payment blocked by spending policy",
        description: `$${amount.toFixed(2)} for ${description} — ${providerName} was blocked. Reason: ${reason}.`,
        context: { recipientId: currentRecipientId, txId: tx.id, reason },
        recipientCaregiverId: "caregiver",
      });

      return {
        success: false,
        error: `BLOCKED BY SPENDING POLICY: ${billPolicyCheck.reason}`,
        transaction: tx,
      };
    }

    if (billPolicyCheck.requiresApproval && !skipApproval) {
      policyBlocksTotal.inc({ reason: "approval_required" });
      const holdSeconds = (currentPolicy as any)?.holdTimeSeconds ?? 0;
      const submittedAt = new Date().toISOString();
      const pendingUntil = new Date(
        Date.now() + holdSeconds * 1000,
      ).toISOString();
      const tx: Transaction & { pendingUntil?: string; submittedAt?: string } =
        {
          id: `tx-${Date.now()}`,
          timestamp: submittedAt,
          type: "bill" as const,
          description: `${description} — ${providerName}`,
          amount,
          recipient: providerId,
          status: "pending" as const,
          category: TRANSACTION_CATEGORY.BILLS,
          pendingUntil,
          submittedAt,
        };
      spendingTracker.transactions.push(tx);
      agentTransactionsTotal.inc({ status: "pending" });
      // Append only the new pending transaction — O(1) write (Issue #205)
      appendTransaction(tx);

      // Notify caregiver that approval is needed (push channel included —
      // Feature: push notifications).
      notify({
        level: "warning",
        title: "Approval needed: bill payment",
        description: `$${amount.toFixed(2)} for ${description} — ${providerName} exceeds the approval threshold of $${currentPolicy.approvalThreshold}.`,
        context: { recipientId: currentRecipientId, txId: tx.id, pendingUntil },
        recipientCaregiverId: "caregiver",
      });

      return {
        success: false,
        error: `REQUIRES CAREGIVER APPROVAL: ${amount.toFixed(2)} exceeds the ${currentPolicy.approvalThreshold} approval threshold.`,
        transaction: tx,
      };
    }

    // Reserve the budget before releasing the mutex.
    spendingTracker.bills += amount;
  } finally {
    releaseBill();
  }

  // Execute real Stellar USDC transfer (serialised per-keypair to avoid sequence races — Issue #XXX)
  const recipientKey = process.env.BILL_PROVIDER_PUBLIC_KEY;
  if (!recipientKey) {
    spendingTracker.bills -= amount; // roll back reservation
    return { success: false, error: "BILL_PROVIDER_PUBLIC_KEY not configured" };
  }

  logger.info(
    { provider: providerName, amount },
    "[Stellar] transferring USDC",
  );

  let stellarTxHash: string | undefined;

  const releaseSubmission = await getSubmissionMutex(
    agentKeypair.publicKey(),
  ).acquire();
  try {
    const account = await horizonServer.loadAccount(agentKeypair.publicKey());
    const usdcAsset = new Asset("USDC", USDC_ISSUER);

    const paymentOp = Operation.payment({
      destination: recipientKey,
      asset: usdcAsset,
      amount: amount.toFixed(7),
    });

    const result = await submitTransactionWithFeeBump(
      horizonServer,
      account,
      [paymentOp],
      agentKeypair,
    );

    stellarTxHash = result.hash;
    logger.info(
      { txHash: stellarTxHash, fee: result.fee },
      "[Stellar] TX confirmed",
    );
  } catch (err: any) {
    stellarTxSubmittedTotal.inc({ result: "error" });
    const errorDetail =
      err?.response?.data?.extras?.result_codes || err.message;
    spendingTracker.bills -= amount; // roll back reservation on Stellar failure
    return {
      success: false,
      error: `Stellar USDC transfer failed: ${JSON.stringify(errorDetail)}`,
    };
  } finally {
    releaseSubmission();
  }

  stellarTxSubmittedTotal.inc({ result: "success" });
  paymentsUsdcTotal.inc({ type: "bill" });

  const tx: Transaction = {
    id: `tx-${Date.now()}`,
    timestamp: new Date().toISOString(),
    type: "bill" as const,
    description: `${description} — ${providerName} [Stellar USDC]`,
    amount,
    recipient: providerId,
    stellarTxHash,
    status: "completed" as const,
    category: TRANSACTION_CATEGORY.BILLS,
    ...(memo ? { memo } : {}),
  };

  // bills was already incremented during the reservation step above.
  spendingTracker.transactions.push(tx);
  agentTransactionsTotal.inc({ status: "completed" });
  agentSpendingUsd.set(
    { category: TRANSACTION_CATEGORY.BILLS },
    spendingTracker.bills,
  );
  // Append only the new completed transaction — O(1) write (Issue #205)
  appendTransaction(tx);

  // Notify on significant payment (Issue #265)
  if (amount > currentPolicy.approvalThreshold) {
    notify({
      level: "info",
      title: "Bill Payment Made",
      description: `$${amount.toFixed(2)} paid to ${providerName} for ${description}`,
      context: { recipientId: currentRecipientId, txId: tx.id, stellarTxHash },
    });
  }

  let createdSplit;
  if (costSplit?.shares && Array.isArray(costSplit.shares) && costSplit.shares.length > 0) {
    try {
      createdSplit = getCareRecipientsStore().createCostSplit({
        recipientId: currentRecipientId,
        transactionId: tx.id,
        totalAmount: amount,
        payerId: costSplit.payerId || "primary_caregiver",
        payerName: costSplit.payerName || "Primary Caregiver",
        description: costSplit.description || `${description} — ${providerName}`,
        shares: costSplit.shares.map((s) => ({
          caregiverId: s.caregiverId || s.contributor_id || "contributor",
          caregiverName: s.caregiverName || s.contributor_name || "Caregiver",
          amount: Number(s.amount || s.share_amount || 0),
          status: s.status || "owed",
        })),
      });
    } catch (err: any) {
      logger.warn({ err: err?.message || err }, "[cost-split] failed recording bill split");
    }
  }

  return { success: true, transaction: tx, ...(createdSplit ? { costSplit: createdSplit } : {}) };
}

// --- Tool: Get spending summary ---
export function getSpendingSummary() {
  const policy = loadPolicy();
  const total =
    spendingTracker.medications +
    spendingTracker.bills +
    spendingTracker.serviceFees;
  return {
    policy,
    spending: {
      medications: +spendingTracker.medications.toFixed(2),
      bills: +spendingTracker.bills.toFixed(2),
      serviceFees: +spendingTracker.serviceFees.toFixed(4),
      total: +total.toFixed(2),
    },
    budgetRemaining: {
      medications: +(
        policy.medicationMonthlyBudget - spendingTracker.medications
      ).toFixed(2),
      bills: +(policy.billMonthlyBudget - spendingTracker.bills).toFixed(2),
    },
    transactionCount: spendingTracker.transactions.length,
    recentTransactions: spendingTracker.transactions.slice(-5),
    // Additive (#1185): per-category totals for 7d / 30d / all-time, from
    // completed transactions. Older clients ignore it.
    categoryBreakdown: computeCategoryBreakdown(spendingTracker.transactions),
  };
}

// --- Tool: Get wallet balance from Horizon ---
export async function getWalletBalance() {
  const address = agentKeypair.publicKey();
  logger.info({ address }, "[Horizon] fetching wallet balance");

  try {
    const account = await horizonServer.loadAccount(address);

    const usdcBalance = account.balances.find(
      (b: any) => b.asset_code === "USDC" && b.asset_issuer === USDC_ISSUER,
    );

    const xlmBalance = account.balances.find(
      (b: any) => b.asset_type === "native",
    );

    return {
      address,
      balances: {
        usdc: usdcBalance
          ? parseFloat((usdcBalance as any).balance).toFixed(2)
          : "0.00",
        xlm: xlmBalance
          ? parseFloat((xlmBalance as any).balance).toFixed(2)
          : "0.00",
      },
      usdcTrustlineMissing: !usdcBalance,
      timestamp: new Date().toISOString(),
    };
  } catch (err: any) {
    logger.error(
      { err: err.message, address },
      "[Horizon] failed to fetch balance",
    );
    throw new Error(`Failed to fetch wallet balance: ${err.message}`);
  }
}

// --- Tool: Check medication adherence (Issue #264) ---
export function checkAdherence(recipientId?: string) {
  const id = recipientId || currentRecipientId;
  const file = ADHERENCE_FILE;
  if (!existsSync(file)) {
    return { pendingReminders: 0, entries: [], flagged: false };
  }
  const content = readFileSync(file, "utf-8").trim();
  if (!content) return { pendingReminders: 0, entries: [], flagged: false };

  const lines = content.split("\n").filter(Boolean);
  const entries: AdherenceEntry[] = lines.map((l) => JSON.parse(l));
  const recipientEntries = entries.filter((e) => e.recipientId === id);
  const now = new Date();
  const pending = recipientEntries.filter(
    (e) => !e.responded && new Date(e.reminderDate) <= now,
  );
  const missed = recipientEntries.filter(
    (e) => e.responded && e.taken === false,
  );
  const flagged = recipientEntries.some((e) => e.flagged);

  return {
    pendingReminders: pending.length,
    totalEntries: recipientEntries.length,
    pending,
    missedDoses: missed.length,
    flagged,
    lastReminder:
      recipientEntries.length > 0
        ? recipientEntries[recipientEntries.length - 1].reminderDate
        : null,
  };
}

// --- Helper: Load/save orders.json for a recipient ---
interface OrderRecord {
  id: string;
  drug: string;
  pharmacy: string;
  amount: number;
  status: string;
  timestamp: string;
  network?: string;
  protocol?: string;
}
function loadOrders(recipientId?: string): OrderRecord[] {
  const file = getOrdersFile(recipientId);
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf-8"));
}
function saveOrders(orders: OrderRecord[], recipientId?: string) {
  writeAtomically(getOrdersFile(recipientId), JSON.stringify(orders, null, 2));
}

// --- Tool: Schedule an adherence reminder after pharmacy order (Issue #264) ---
const ADHERENCE_FILE = `${getDataDir()}/adherence.jsonl`;
interface AdherenceEntry {
  recipientId: string;
  reminderDate: string;
  drug: string;
  orderId: string;
  responded: boolean;
  taken: boolean | null;
  skippedCount: number;
  flagged: boolean;
}
async function appendAdherenceEntry(
  entry: Omit<
    AdherenceEntry,
    "responded" | "taken" | "skippedCount" | "flagged"
  >,
) {
  const fullEntry: AdherenceEntry = {
    ...entry,
    responded: false,
    taken: null,
    skippedCount: 0,
    flagged: false,
  };
  try {
    await fsPromises.appendFile(ADHERENCE_FILE, JSON.stringify(fullEntry) + "\n");
  } catch {
    try {
      appendFileSync(ADHERENCE_FILE, JSON.stringify(fullEntry) + "\n");
    } catch {}
  }
}

export interface DisputeRecord {
  id: string;
  billId: string;
  recipientId: string;
  template: DisputeReasonTemplate;
  totalOvercharge: number;
  errorCount: number;
  letterBody: string;
  facility: string;
  caregiverName: string;
  caregiverEmail: string;
  createdAt: string;
  status: "draft" | "generated" | "sent" | "resolved";
}

function loadDisputes(recipientId?: string): DisputeRecord[] {
  const file = getDisputesFile(recipientId);
  if (!existsSync(file)) return [];
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return [];
  }
}

function saveDisputeRecord(record: DisputeRecord, recipientId?: string): void {
  const file = getDisputesFile(recipientId);
  const dir = getRecipientDir(recipientId || currentRecipientId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const existing = loadDisputes(recipientId);
  existing.push(record);
  writeAtomically(file, JSON.stringify(existing, null, 2));
}

// --- Tool: Generate a dispute letter PDF + email body (Issues #266, #1224) ---
export function generateDisputeLetter(
  billId: string,
  errorIds: string[],
  auditResult: {
    totalOvercharge: number;
    errorCount: number;
    lineItems: Array<{
      description: string;
      cptCode?: string;
      chargedAmount: number;
      suggestedAmount?: number;
      errorDescription?: string;
      annotation?: string;
    }>;
  },
  recipientInfo: {
    name: string;
    facility: string;
    caregiverName: string;
    caregiverEmail: string;
  },
  reason?: DisputeReasonTemplate,
  recipientId?: string,
) {
  const errorItems = auditResult.lineItems.filter(
    (item) => errorIds.length === 0 || errorIds.includes(item.description),
  );

  const templateKey: DisputeReasonTemplate =
    reason ||
    inferDisputeTemplate(
      errorItems.map((item) => ({
        errorDescription: item.errorDescription,
        description: item.description,
      })),
    );

  const emailBody = formatDisputeLetter(templateKey, {
    billId,
    recipientInfo,
    disputedItems: errorItems,
    totalOvercharge: auditResult.totalOvercharge,
  });

  const pdf = `careguard-dispute-letter-${billId}.pdf`;

  const record: DisputeRecord = {
    id: `dispute_${Date.now()}`,
    billId,
    recipientId: recipientId || currentRecipientId,
    template: templateKey,
    totalOvercharge: auditResult.totalOvercharge,
    errorCount: auditResult.errorCount,
    letterBody: emailBody,
    facility: recipientInfo.facility,
    caregiverName: recipientInfo.caregiverName,
    caregiverEmail: recipientInfo.caregiverEmail,
    createdAt: new Date().toISOString(),
    status: "generated",
  };

  saveDisputeRecord(record, recipientId);

  return { pdf, emailBody, template: templateKey, disputeRecord: record };
}

const recipientIdSchema = z.string().min(1).optional();
const amountSchema = z.union([z.number(), z.string()]);

const TOOL_INPUT_SCHEMAS = {
  compare_pharmacy_prices: z
    .object({
      drug_name: z.string().min(1),
      dosage: z.string().min(1),
      zip_code: z.string().optional(),
      recipient_id: recipientIdSchema,
    })
    .strict(),
  audit_medical_bill: z
    .object({
      line_items_json: z.string().min(1),
      recipient_id: recipientIdSchema,
    })
    .strict(),
  check_drug_interactions: z
    .object({
      medications: z.array(z.string().min(1)),
      recipient_id: recipientIdSchema,
    })
    .strict(),
  fetch_tool_result: z
    .object({
      result_id: z.string().min(1),
      offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().positive().max(FETCH_TOOL_RESULT_MAX_LIMIT).optional(),
    })
    .strict(),
  pay_for_medication: z
    .object({
      pharmacy_id: z.string().min(1),
      pharmacy_name: z.string().min(1),
      drug_name: z.string().min(1),
      amount: amountSchema,
      days_supply: amountSchema.optional(),
      recipient_id: recipientIdSchema,
    })
    .strict(),
  pay_bill: z
    .object({
      provider_id: z.string().min(1),
      provider_name: z.string().min(1),
      description: z.string().min(1),
      amount: amountSchema,
      recipient_id: recipientIdSchema,
    })
    .strict(),
  check_spending_policy: z
    .object({
      amount: amountSchema,
      category: z.enum(["medications", "bills"]),
      recipient_id: recipientIdSchema,
    })
    .strict(),
  fetch_rosa_bill: z.object({}).strict(),
  fetch_and_audit_bill: z
    .object({
      recipient_id: recipientIdSchema,
    })
    .strict(),
  get_spending_summary: z
    .object({
      recipient_id: recipientIdSchema,
    })
    .strict(),
  get_wallet_balance: z.object({}).strict(),
  generate_dispute_letter: z
    .object({
      bill_id: z.string().min(1),
      audit_result_json: z.string().min(1),
      error_descriptions: z.array(z.string()).optional(),
      recipient_name: z.string().optional(),
      facility: z.string().optional(),
      caregiver_name: z.string().optional(),
      caregiver_email: z.string().optional(),
      recipient_id: recipientIdSchema,
    })
    .strict(),
  get_adherence_status: z
    .object({
      recipient_id: recipientIdSchema,
    })
    .strict(),
  confirm_adherence: z
    .object({
      record_id: z.string().min(1),
    })
    .strict(),
} as const;

export function validateToolInput(
  name: string,
  input: unknown,
): Record<string, unknown> {
  const schema = TOOL_INPUT_SCHEMAS[name as keyof typeof TOOL_INPUT_SCHEMAS];
  if (!schema) {
    throw new Error(`Unknown tool: ${name}`);
  }

  const result = schema.safeParse(input ?? {});
  if (result.success) {
    return result.data as Record<string, unknown>;
  }

  const unknownKeys = result.error.issues
    .filter((issue) => issue.code === "unrecognized_keys")
    .flatMap((issue) => ((issue as any).keys as string[]) || []);
  if (unknownKeys.length > 0) {
    throw new Error(
      `Invalid tool input for ${name}: unknown field(s) not allowed: ${unknownKeys.join(", ")}`,
    );
  }

  const details = result.error.issues
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid tool input for ${name}: ${details}`);
}

// Claude API tool definitions
export const TOOL_DEFINITIONS = [
  {
    name: "compare_pharmacy_prices",
    description:
      'Compare medication prices across multiple pharmacies. Pays $0.002 USDC per query via x402 on Stellar. Pass the medication dosage exactly as known; the returned dosage field is reliable and echoed from the request for safety. Returns prices sorted cheapest to most expensive, with potential savings. If the medication is unknown or no prices are found, the tool returns { ok: false, reason: "NO_PRICES_FOUND" } which you should handle gracefully (e.g. notify the caregiver). Each pharmacy has an inStock field that is always true: it means the pharmacy lists the medication in its price catalog, not that real-time inventory was checked.',
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        drug_name: {
          type: "string",
          description: "Name of the medication (e.g., Lisinopril, Metformin)",
        },
        dosage: {
          type: "string",
          description:
            "Medication dosage exactly as prescribed or provided (e.g., 10mg)",
        },
        zip_code: {
          type: "string",
          description: "ZIP code for pharmacy location (default: 90210)",
        },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["drug_name", "dosage"],
    }),
  },
  {
    name: "audit_medical_bill",
    description:
      "Audit a medical bill for errors (duplicates, upcoding, overcharges). 80% of medical bills contain errors. Pays $0.01 USDC per audit via x402 on Stellar. Pass line_items_json as a JSON string array of line items. Each line item must include description, cptCode, quantity, and chargedAmount. cptCode must match /^(?:\\d{5}|J\\d{4})$/, quantity must be > 0, and chargedAmount must be > 0. Optionally pass provider_id/provider_name to cross-reference against historical charges from that provider.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        line_items_json: {
          type: "string",
          description:
            'JSON string of line items array. Each item must include description, cptCode, quantity, and chargedAmount. Example: [{"description":"Office visit","cptCode":"99213","quantity":1,"chargedAmount":130}]',
        },
        provider_id: {
          type: "string",
          description: "Healthcare provider ID for historical charge comparisons",
        },
        provider_name: {
          type: "string",
          description: "Healthcare provider name",
        },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["line_items_json"],
    }),
  },
  {
    name: "check_drug_interactions",
    description:
      "Check for drug-drug interactions. Pays $0.001 USDC per check via x402 on Stellar. Requires at least 2 medications; if fewer are supplied, the tool returns NEED_AT_LEAST_TWO_MEDS instead of claiming there are no interactions. Returns severity levels and clinical recommendations.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        medications: {
          type: "array",
          items: { type: "string" },
          description: "List of medication names",
        },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["medications"],
    }),
  },
  {
    name: "fetch_tool_result",
    description:
      `Fetch the remainder of a previously truncated tool result by result_id. Use this when a tool response includes resultId, summary, or hasMore=true and you need the full data before concluding. Maximum limit is ${FETCH_TOOL_RESULT_MAX_LIMIT} items per page.`,
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        result_id: {
          type: "string",
          description: "Identifier returned in the truncated tool response",
        },
        offset: {
          type: "number",
          description: "Zero-based offset into the stored result (default: 0)",
        },
        limit: {
          type: "number",
          description: "Maximum number of items to fetch (default: 10)",
        },
      },
      required: ["result_id"],
    }),
  },
  {
    name: "pay_for_medication",
    description: `Pay a pharmacy for a medication order via MPP Charge on Stellar (real USDC payment). Subject to spending policy limits. Amount must be between $0.01 and $${MAX_PAYMENT}. If the payment is blocked by spending policy, the result includes a budgetContext object { reason, attempted, dailyRemaining, monthlyRemaining, suggestion }: relay it to the caregiver so they can either approve a one-time override or pick a cheaper option within the remaining budget. Optionally supports splitting costs across contributing caregivers.`,
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        pharmacy_id: { type: "string" },
        pharmacy_name: { type: "string" },
        drug_name: { type: "string" },
        amount: {
          type: "number",
          description: "Payment amount in USD (min: 0.01, max: 10000)",
        },
        days_supply: {
          type: "number",
          description: "Days supply for adherence tracking (default: 30)",
        },
        memo: {
          type: "string",
          description:
            "Optional caregiver memo for personal record-keeping (max 28 bytes, Stellar MEMO_TEXT limit).",
        },
        cost_split: {
          type: "object",
          description:
            "Optional cost split across caregivers, e.g. { shares: [{ caregiverId, caregiverName, amount }] }",
        },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["pharmacy_id", "pharmacy_name", "drug_name", "amount"],
    }),
  },
  {
    name: "pay_bill",
    description:
      "Pay a medical bill via direct Stellar USDC transfer. Subject to spending policy limits. If the bill has been audited and errors found, pay only the corrected amount. Amount must be between $0.01 and $10,000.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        provider_id: { type: "string" },
        provider_name: { type: "string" },
        description: { type: "string" },
        amount: {
          type: "number",
          description: "Payment amount in USD (min: 0.01, max: 10000)",
        },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["provider_id", "provider_name", "description", "amount"],
    }),
  },
  {
    name: "check_spending_policy",
    description:
      "Check if a payment amount is within the caregiver-set spending policy limits before attempting payment.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        amount: { type: "number" },
        category: { type: "string", enum: ["medications", "bills"] },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["amount", "category"],
    }),
  },
  {
    name: "fetch_rosa_bill",
    description:
      "Fetch the current care recipient's hospital bill. Returns the bill with line items including CPT codes and charged amounts.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {},
      required: [] as string[],
    }),
  },
  {
    name: "fetch_and_audit_bill",
    description:
      "Fetch the care recipient's hospital bill AND audit it for errors in one step. Pays $0.01 USDC via x402. Returns the audit results with errors found, overcharges, and corrected total. Use this instead of calling fetch_bill + audit_medical_bill separately.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: [] as string[],
    }),
  },
  {
    name: "get_spending_summary",
    description:
      "Get current spending summary: total spent, budget remaining per category, recent transactions with Stellar tx hashes for the current care recipient.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: [] as string[],
    }),
  },
  {
    name: "get_wallet_balance",
    description:
      "Get the current on-chain wallet balance (USDC and XLM) from Stellar Horizon. Returns real-time balance data. If usdcTrustlineMissing is true, the agent wallet lacks a USDC trustline — instruct the caregiver to fund the wallet at https://faucet.circle.com.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {},
      required: [] as string[],
    }),
  },
  {
    name: "generate_dispute_letter",
    description:
      "Generate a dispute letter PDF and email body for a billing error. Use after audit finds overcharges. Letter includes audit findings, CPT codes, fair-market rates, caregiver contact info, and any caregiver annotations on individual line items (the annotation field on each line item in the audit_result_json).",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        bill_id: { type: "string", description: "The disputed bill ID" },
        audit_result_json: {
          type: "string",
          description:
            "JSON string of the full audit result from audit_medical_bill",
        },
        error_descriptions: {
          type: "array",
          items: { type: "string" },
          description:
            "List of error descriptions to include (empty = all errors)",
        },
        recipient_name: {
          type: "string",
          description: "Recipient/patient name",
        },
        facility: {
          type: "string",
          description: "Healthcare facility/hospital name",
        },
        caregiver_name: {
          type: "string",
          description: "Caregiver name for signature",
        },
        caregiver_email: {
          type: "string",
          description: "Caregiver email for signature",
        },
        reason: {
          type: "string",
          enum: [
            "duplicate_charge",
            "coding_error",
            "balance_billing",
            "unbundling",
            "general_dispute",
          ],
          description:
            "Dispute reason selecting the template: 'duplicate_charge', 'coding_error', 'balance_billing', 'unbundling', or 'general_dispute'",
        },
        recipient_id: {
          type: "string",
          description: "Care recipient ID (default: rosa)",
        },
      },
      required: ["bill_id", "audit_result_json"],
    }),
  },
  {
    name: "get_adherence_status",
    description:
      "Get medication adherence status for a recipient — pending reminders, confirmed doses, skipped doses, and flagged persistent skips.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        recipient_id: {
          type: "string",
          description: "Recipient identifier (default: rosa)",
        },
      },
      required: [] as string[],
    }),
  },
  {
    name: "confirm_adherence",
    description:
      "Confirm that a medication dose was taken. Call this when the caregiver reports the recipient took their medication.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        record_id: {
          type: "string",
          description: "Adherence record ID to confirm",
        },
      },
      required: ["record_id"],
    }),
  },
  {
    name: "get_handoff_notes",
    description:
      "Read the latest shift handoff notes co-caregivers left for a care recipient, newest first. Call this before answering questions about the recipient's recent care, doses, or symptoms.",
    input_schema: strictInputSchema({
      type: "object" as const,
      properties: {
        recipient_id: {
          type: "string",
          description: `Care recipient registry ID (default: ${DEFAULT_RECIPIENT_ID})`,
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: HANDOFF_NOTES_TOOL_MAX,
          description: `Number of most recent notes to return (default: ${HANDOFF_NOTES_TOOL_DEFAULT})`,
        },
      },
      required: [] as string[],
    }),
  },
];

// Start scanner (runs in-process). Interval is conservative (5s).
const pendingTransactionScanner = setInterval(() => {
  processPendingTransactions().catch((err) => {
    logger.error(
      { err: err?.message || err },
      "[PendingScanner] error scanning pending transactions",
    );
  });
}, 5000);
pendingTransactionScanner.unref?.();

const spendingCacheRefreshTimer = setInterval(() => {
  for (const recipientId of spendingCache.keys()) {
    try {
      spendingCache.set(recipientId, {
        data: readSpendingFromDisk(recipientId),
        loadedAt: Date.now(),
      });
    } catch (err: any) {
      logger.warn(
        { recipientId, err: err?.message || err },
        "[SpendingCache] refresh failed",
      );
    }
  }
}, SPENDING_CACHE_TTL_MS);
spendingCacheRefreshTimer.unref?.();

// ── Multi-Signature Custody Exports (Issue #1226) ────────────────────────────

export function getRecipientMultisigConfig(recipientId?: string): MultisigConfig {
  return loadMultisigConfig(recipientId || currentRecipientId);
}

export function updateRecipientMultisigConfig(
  config: Partial<MultisigConfig>,
  recipientId?: string,
): MultisigConfig {
  return saveMultisigConfig(recipientId || currentRecipientId, config);
}

export function getRecipientMultisigRequests(
  recipientId?: string,
): MultisigPendingRequest[] {
  return loadMultisigRequests(recipientId || currentRecipientId);
}

export async function authorizeMultisigPayment(
  requestId: string,
  coSignerSecretKey?: string,
  signedXdr?: string,
  recipientId?: string,
) {
  return await signAndSubmitMultisigRequest({
    requestId,
    recipientId: recipientId || currentRecipientId,
    coSignerSecretKey,
    signedXdr,
    horizonServer,
    networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
  });
}

export function rejectMultisigPayment(
  requestId: string,
  reason?: string,
  recipientId?: string,
) {
  return rejectMultisigRequest(requestId, recipientId || currentRecipientId, reason);
}

// ── Medication History Exports (Issue #1227) ─────────────────────────────────

export {
  getMedicationHistory,
  recordDosageChange,
  getActiveDosageAtTime,
};

// ── Exported Allergy, Price-Watch & OCR Tools ─────────────────────────────────

export {
  loadRecipientAllergies,
  addRecipientAllergy,
  removeRecipientAllergy,
  checkMedicationAllergies,
};

export function checkRecipientAllergies(
  medications: string[],
  recipientId?: string,
): AllergyCheckResult {
  return checkMedicationAllergies(medications, recipientId);
}

export async function runPriceWatch(
  recipientId?: string,
  medications?: string[],
  zipCode?: string,
): Promise<PriceWatchResult> {
  return await runPriceWatchForRecipient(recipientId, medications, zipCode);
}

export async function extractBillLineItemsFromImage(
  imageBase64: string,
): Promise<OcrExtractionResult> {
  return await extractLineItemsFromBillImage(imageBase64);
}

// ── Shift Handoff Notes (#1180) ───────────────────────────────────────────────

/**
 * Latest handoff notes for a recipient. Notes are caregiver free text, so
 * names and drug-plus-dose mentions are redacted with redactPII before they
 * reach the LLM, unless PHI scrubbing is disabled (LLM_PII_SCRUB=false).
 */
export function getHandoffNotes(
  recipientId: string = DEFAULT_RECIPIENT_ID,
  limit: number = HANDOFF_NOTES_TOOL_DEFAULT,
) {
  const scrub = process.env.LLM_PII_SCRUB !== "false";
  const notes = getCareRecipientsStore()
    .listHandoffNotes(recipientId, limit)
    .map((note) => ({
      author: scrub ? redactPII(note.author) : note.author,
      text: scrub ? redactPII(note.text) : note.text,
      createdAt: note.created_at,
    }));
  return { recipientId, count: notes.length, notes };
}
