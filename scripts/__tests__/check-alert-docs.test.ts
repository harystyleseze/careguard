import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const { documentedAlerts, definedAlerts, missingAlerts } = await import(
  "../check-alert-docs.ts"
);

const SAMPLE_SLO = `# SLOs

## SLO → alert mapping

| SLO | Alert | Query basis |
|---|---|---|
| Agent run success rate | \`AgentRunErrorRateHigh\` | runs |
| Payment settlement success rate | \`X402SettlementFailureRateHigh\` | settlements |

## Retention

Nothing else here.
`;

const SAMPLE_RULES = `groups:
  - name: sample
    rules:
      - alert: AgentRunErrorRateHigh
        expr: up == 0
      - alert: X402SettlementFailureRateHigh
        expr: up == 0
`;

describe("check-alert-docs", () => {
  it("extracts only alert names from the mapping table", () => {
    expect(documentedAlerts(SAMPLE_SLO)).toEqual([
      "AgentRunErrorRateHigh",
      "X402SettlementFailureRateHigh",
    ]);
  });

  it("extracts alert names defined in Prometheus rules", () => {
    expect(definedAlerts(SAMPLE_RULES)).toEqual([
      "AgentRunErrorRateHigh",
      "X402SettlementFailureRateHigh",
    ]);
  });

  it("reports documented alerts that have no rule", () => {
    expect(missingAlerts(SAMPLE_SLO, SAMPLE_RULES)).toEqual([]);
    const rulesWithoutSettlement = SAMPLE_RULES.replace(
      "      - alert: X402SettlementFailureRateHigh\n        expr: up == 0\n",
      "",
    );
    expect(missingAlerts(SAMPLE_SLO, rulesWithoutSettlement)).toEqual([
      "X402SettlementFailureRateHigh",
    ]);
  });

  it("keeps the real slo.md table in sync with rules.yml", async () => {
    const root = process.cwd();
    const [slo, rules] = await Promise.all([
      fs.readFile(path.join(root, "docs/observability/slo.md"), "utf-8"),
      fs.readFile(path.join(root, "docker/prometheus/rules.yml"), "utf-8"),
    ]);
    expect(documentedAlerts(slo)).toEqual([
      "AgentRunErrorRateHigh",
      "StellarTxFailureRateHigh",
      "X402SettlementFailureRateHigh",
      "AgentLlmErrorRateHigh",
      "AgentQueueSaturated",
    ]);
    expect(missingAlerts(slo, rules)).toEqual([]);
  });
});
