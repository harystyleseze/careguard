#!/usr/bin/env tsx

/**
 * Keep the "SLO → alert mapping" table in docs/observability/slo.md in sync
 * with the alert rules actually defined in docker/prometheus/rules.yml.
 *
 * A documented alert that does not exist in rules.yml sends on-call engineers
 * to a name they will never find in Alertmanager, so this check fails the
 * build when that happens. Run with: npm run check:alert-docs
 */

import fs from "node:fs/promises";
import path from "node:path";

const SLO_DOC_PATH = path.join(process.cwd(), "docs/observability/slo.md");
const RULES_PATH = path.join(process.cwd(), "docker/prometheus/rules.yml");

/** Alert names listed in the `Alert` column of the SLO→alert mapping table. */
export function documentedAlerts(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.findIndex(
    (line) => line.trim() === "## SLO → alert mapping",
  );
  if (heading < 0) return [];

  const names: string[] = [];
  for (let i = heading + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break; // next section
    if (!lines[i].trim().startsWith("|")) continue;
    const cells = lines[i].split("|").map((cell) => cell.trim());
    const alertCell = cells[2] ?? ""; // ["", SLO, Alert, Query basis, ""]
    const name = alertCell.match(/^`([A-Za-z_][A-Za-z0-9_]*)`$/)?.[1];
    if (name) names.push(name);
  }
  return names;
}

/** Alert names defined by `alert:` entries in the Prometheus rules file. */
export function definedAlerts(yamlText: string): string[] {
  return Array.from(
    yamlText.matchAll(/^[ \t]*-[ \t]+alert:[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*$/gm),
    (match) => match[1],
  );
}

/** Documented alerts with no matching rule definition. */
export function missingAlerts(sloMarkdown: string, rulesYaml: string): string[] {
  const defined = new Set(definedAlerts(rulesYaml));
  return documentedAlerts(sloMarkdown).filter((name) => !defined.has(name));
}

async function main() {
  const [sloMarkdown, rulesYaml] = await Promise.all([
    fs.readFile(SLO_DOC_PATH, "utf-8"),
    fs.readFile(RULES_PATH, "utf-8"),
  ]);

  const documented = documentedAlerts(sloMarkdown);
  const defined = definedAlerts(rulesYaml);
  const missing = missingAlerts(sloMarkdown, rulesYaml);

  console.log(
    `Checking ${documented.length} documented alerts against ${defined.length} Prometheus rules...`,
  );

  if (documented.length === 0) {
    console.error("Could not find an 'SLO → alert mapping' table in " + SLO_DOC_PATH);
    process.exit(1);
  }

  if (missing.length > 0) {
    console.error("Documented alerts missing from docker/prometheus/rules.yml:");
    for (const name of missing) console.error(`  - ${name}`);
    console.error(
      "Rename the doc entry to an existing alert, or add the rule to rules.yml.",
    );
    process.exit(1);
  }

  console.log("All documented SLO alerts exist in docker/prometheus/rules.yml.");
}

const invokedDirectly =
  process.argv[1] && /(?:^|\/)check-alert-docs\.(?:ts|js)$/.test(process.argv[1]);

if (invokedDirectly) {
  main().catch((error) => {
    console.error("Error:", error);
    process.exit(1);
  });
}
