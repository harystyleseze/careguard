import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runbookDir = path.join(repoRoot, "docs/runbooks");
const indexPath = path.join(runbookDir, "README.md");
const readme = await readFile(indexPath, "utf8");
const indexStart = readme.indexOf("## Index");
const nextSection = readme.indexOf("\n## ", indexStart + "## Index".length);

if (indexStart === -1) {
  console.error("Runbook README is missing the '## Index' section.");
  process.exit(1);
}

const indexSection = readme.slice(
  indexStart,
  nextSection === -1 ? readme.length : nextSection,
);
const indexedLinks = [...indexSection.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)]
  .map((match) => match[1].split(/[?#]/, 1)[0])
  .filter((target) => target.endsWith(".md"))
  .map((target) => path.resolve(runbookDir, target))
  .filter((target) => path.dirname(target) === runbookDir)
  .map((target) => path.basename(target));

const indexed = new Set(indexedLinks);
const actual = (await readdir(runbookDir, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "README.md")
  .map((entry) => entry.name)
  .sort();
const missing = actual.filter((file) => !indexed.has(file));
const stale = [...indexed].filter((file) => !actual.includes(file));
const duplicates = [...new Set(indexedLinks.filter((file, index) => indexedLinks.indexOf(file) !== index))];

if (missing.length || stale.length || duplicates.length) {
  console.error("Runbook index does not match docs/runbooks Markdown files.");
  if (missing.length) console.error(`Missing from index: ${missing.join(", ")}`);
  if (stale.length) console.error(`Indexed files not found: ${stale.join(", ")}`);
  if (duplicates.length) console.error(`Duplicate index entries: ${duplicates.join(", ")}`);
  process.exit(1);
}

console.log(`Runbook index verified: all ${actual.length} runbooks are indexed exactly once.`);