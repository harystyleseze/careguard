import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { classifyAuditOutput, runAuditGate } from "../check-audit.ts";

const counts = (o: Partial<Record<string, number>> = {}) => ({
  info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0, ...o,
});

const CLEAN = JSON.stringify({ vulnerabilities: {}, metadata: { vulnerabilities: counts() } });
const MODERATE_ONLY = JSON.stringify({
  vulnerabilities: { "left-pad": { severity: "moderate" } },
  metadata: { vulnerabilities: counts({ moderate: 1, total: 1 }) },
});
// Seeded high + critical advisories (#671 acceptance criterion).
const SEEDED = JSON.stringify({
  vulnerabilities: {
    lodash: { severity: "critical" },
    minimist: { severity: "high" },
    "left-pad": { severity: "low" },
  },
  metadata: { vulnerabilities: counts({ low: 1, high: 1, critical: 1, total: 3 }) },
});
const NETWORK_ERROR = JSON.stringify({
  error: { code: "ETIMEDOUT", summary: "request to https://registry.npmjs.org/-/npm/v1/security/advisories/bulk failed" },
});

const quiet = { log: () => {}, error: () => {}, backoffMs: 0 };

describe("classifyAuditOutput", () => {
  it("treats a report with no advisories as clean", () => {
    expect(classifyAuditOutput(CLEAN).kind).toBe("clean");
  });

  it("does not block on moderate/low advisories", () => {
    expect(classifyAuditOutput(MODERATE_ONLY).kind).toBe("clean");
  });

  it("flags seeded high/critical advisories and lists the packages", () => {
    const out = classifyAuditOutput(SEEDED);
    expect(out).toMatchObject({
      kind: "vulnerable",
      packages: ["lodash (critical)", "minimist (high)"],
    });
  });

  it("classifies registry/network failures as transient", () => {
    expect(classifyAuditOutput(NETWORK_ERROR).kind).toBe("transient");
    expect(classifyAuditOutput("npm error code EAI_AGAIN").kind).toBe("transient");
  });

  it("classifies unexpected output as invalid, never clean", () => {
    expect(classifyAuditOutput("").kind).toBe("invalid");
    expect(classifyAuditOutput("{}").kind).toBe("invalid");
    expect(classifyAuditOutput(JSON.stringify({ error: { code: "ENOLOCK" } })).kind).toBe("invalid");
  });
});

describe("runAuditGate", () => {
  it("passes and prints the success message when there are no vulns", async () => {
    const log = vi.fn();
    const code = await runAuditGate({ ...quiet, log, audit: async () => CLEAN });
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("No high or critical vulnerabilities"));
  });

  it("fails with exit 1 on a seeded high/critical advisory", async () => {
    expect(await runAuditGate({ ...quiet, audit: async () => SEEDED })).toBe(1);
  });

  it("retries transient failures and succeeds once the registry recovers", async () => {
    const audit = vi.fn().mockResolvedValueOnce(NETWORK_ERROR).mockResolvedValueOnce(CLEAN);
    expect(await runAuditGate({ ...quiet, audit })).toBe(0);
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it("fails closed (exit 2) when transient failures persist", async () => {
    const audit = vi.fn().mockResolvedValue(NETWORK_ERROR);
    expect(await runAuditGate({ ...quiet, maxAttempts: 3, audit })).toBe(2);
    expect(audit).toHaveBeenCalledTimes(3);
  });

  it("reads a saved report via --input", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "audit-"));
    const file = path.join(dir, "report.json");
    await writeFile(file, SEEDED);
    expect(await runAuditGate({ ...quiet, input: file })).toBe(1);
  });
});
