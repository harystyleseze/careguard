#!/usr/bin/env node
// `npm run help`: prints each package.json script with its "scripts-info" entry.
// Exits 1 if the two drift apart. O(n) time and space for n scripts.
import { readFileSync } from "node:fs";

const { scripts, "scripts-info": info } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);

const names = Object.keys(scripts);
const width = Math.max(...names.map((name) => name.length));
for (const name of names) console.log(`  ${name.padEnd(width)}  ${info[name] ?? ""}`);

const drift = [
  ...names.filter((name) => !info[name]),
  ...Object.keys(info).filter((name) => !(name in scripts)),
];
if (drift.length > 0) {
  console.error(`\nscripts-info is out of sync with scripts: ${drift.join(", ")}`);
  process.exitCode = 1;
}
