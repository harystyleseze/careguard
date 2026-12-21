#!/usr/bin/env tsx
/**
 * Dependency audit gate (issue #671).
 *
 * Runs `npm audit --json` and fails when any high or critical advisory is
 * reported. Unlike the old `... || true` pipeline, a failing gate is never
 * masked:
 *
 *   - high/critical advisories      -> exit 1, offending packages listed
 *   - npm audit cannot reach the
 *     registry (ETIMEDOUT, 5xx, ...) -> retried with backoff, then exit 2
 *   - unparseable / unexpected output -> exit 2
 *   - no high/critical advisories    -> success message, exit 0
 *
 * Usage:
 *   node --import tsx scripts/check-audit.ts [--prefix <dir>] [--input <file>]
 *
 * `--input` reads a saved `npm audit --json` report instead of running npm,
 * which lets you check the gate against a seeded advisory.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const BLOCKING_SEVERITIES = ["high", "critical"] as const;

export type AuditOutcome =
  | { kind: "clean"; counts: Record<string, number> }
  | { kind: "vulnerable"; counts: Record<string, number>; packages: string[] }
  | { kind: "transient"; reason: string }
  | { kind: "invalid"; reason: string };

const TRANSIENT_PATTERN =
  /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|socket hang up|network|\b5\d\d\b/i;

interface AuditReport {
  error?: { code?: string; summary?: string; detail?: string };
  metadata?: { vulnerabilities?: Record<string, number> };
  vulnerabilities?: Record<string, { severity?: string }>;
}

/** Classify the raw stdout of `npm audit --json`. Pure, so it is unit-testable. */
export function classifyAuditOutput(raw: string): AuditOutcome {
  let report: AuditReport;
  try {
    report = JSON.parse(raw);
  } catch {
    const snippet = raw.trim().slice(0, 200) || "<empty output>";
    return TRANSIENT_PATTERN.test(raw)
      ? { kind: "transient", reason: snippet }
      : { kind: "invalid", reason: `npm audit did not return JSON: ${snippet}` };
  }

  if (report.error) {
    const reason = [report.error.code, report.error.summary, report.error.detail]
      .filter(Boolean)
      .join(" - ");
    return TRANSIENT_PATTERN.test(reason)
      ? { kind: "transient", reason }
      : { kind: "invalid", reason: `npm audit error: ${reason || "unknown"}` };
  }

  const counts = report.metadata?.vulnerabilities;
  if (!counts || typeof counts !== "object") {
    return { kind: "invalid", reason: "npm audit report has no metadata.vulnerabilities" };
  }

  const blocking = BLOCKING_SEVERITIES.reduce((n, s) => n + (counts[s] ?? 0), 0);
  if (blocking === 0) return { kind: "clean", counts };

  const packages = Object.entries(report.vulnerabilities ?? {})
    .filter(([, v]) => (BLOCKING_SEVERITIES as readonly string[]).includes(v.severity ?? ""))
    .map(([name, v]) => `${name} (${v.severity})`)
    .sort();
  return { kind: "vulnerable", counts, packages };
}

function runNpmAudit(prefix: string | undefined): Promise<string> {
  const args = ["audit", "--json"];
  if (prefix) args.push("--prefix", prefix);
  return new Promise((resolve) => {
    // npm audit exits non-zero whenever advisories exist, so the exit code is
    // not a reliable signal on its own; classify stdout (fall back to stderr).
    execFile("npm", args, { maxBuffer: 64 * 1024 * 1024 }, (_err, stdout, stderr) => {
      resolve(stdout?.trim() ? stdout : stderr ?? "");
    });
  });
}

export interface RunOptions {
  prefix?: string;
  input?: string;
  maxAttempts?: number;
  backoffMs?: number;
  audit?: (prefix?: string) => Promise<string>;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
}

/** Returns the process exit code: 0 clean, 1 vulnerable, 2 could not audit. */
export async function runAuditGate(opts: RunOptions = {}): Promise<number> {
  const log = opts.log ?? console.log;
  const error = opts.error ?? console.error;
  const maxAttempts = opts.input ? 1 : (opts.maxAttempts ?? 3);
  const backoffMs = opts.backoffMs ?? 5000;
  const audit = opts.audit ?? runNpmAudit;
  const label = opts.prefix ? ` (${opts.prefix})` : "";

  let outcome: AuditOutcome | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const raw = opts.input ? await readFile(opts.input, "utf8") : await audit(opts.prefix);
    outcome = classifyAuditOutput(raw);
    if (outcome.kind !== "transient") break;
    if (attempt < maxAttempts) {
      const wait = backoffMs * attempt;
      log(`npm audit${label} hit a transient error (${outcome.reason}); retry ${attempt}/${maxAttempts - 1} in ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  switch (outcome!.kind) {
    case "clean":
      log(`✅ No high or critical vulnerabilities found${label}.`);
      return 0;
    case "vulnerable":
      error(
        `::error::High/critical vulnerabilities found${label}: ` +
          `critical=${outcome!.counts.critical ?? 0} high=${outcome!.counts.high ?? 0}`,
      );
      for (const p of outcome!.packages) error(`  - ${p}`);
      error("Run `npm audit` locally and upgrade or override the affected packages.");
      return 1;
    case "transient":
      error(
        `::error::npm audit${label} failed after ${maxAttempts} attempts due to a network/registry error: ` +
          `${outcome!.reason}. Failing closed. Re-run the job once the registry is reachable.`,
      );
      return 2;
    case "invalid":
      error(`::error::Could not evaluate npm audit${label}: ${outcome!.reason}`);
      return 2;
  }
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runAuditGate({ prefix: argValue("--prefix"), input: argValue("--input") }).then(
    (code) => process.exit(code),
  );
}
