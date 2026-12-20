#!/usr/bin/env node
/**
 * Dependency license-compliance gate (#680).
 *
 * Enumerates the license of every package in the root and dashboard npm
 * lockfiles (direct and transitive, prod and dev) and fails when a package's
 * license is not on the allowlist in .github/license-policy.json, has no
 * license at all, or cannot be parsed as an SPDX expression.
 *
 * SPDX expressions are evaluated: `A OR B` passes when either side is allowed,
 * `A AND B` only when both are. Packages that legitimately need a license
 * outside the allowlist are listed under `exceptions` in the policy file with a
 * written justification; see docs/security/license-compliance.md.
 *
 * Usage:
 *   node scripts/check-licenses.mjs                # check both trees
 *   node scripts/check-licenses.mjs --json out.json  # also write a full report
 *
 * No dependencies: it reads the lockfiles directly, so it gives the same answer
 * with or without node_modules installed.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Split an SPDX expression into tokens: ids, AND/OR/WITH, parentheses. */
export function tokenize(expression) {
  const tokens = [];
  const re = /\s*(\(|\)|[^\s()]+)/g;
  let match;
  while ((match = re.exec(expression)) !== null) tokens.push(match[1]);
  return tokens;
}

/**
 * Parse an SPDX expression into a tree. Precedence: WITH > AND > OR.
 * Free text such as "SEE LICENSE IN FILE" is kept as one leaf so that
 * "MIT OR SEE LICENSE IN FILE" still passes on its MIT branch.
 */
export function parseSpdx(expression) {
  const tokens = tokenize(expression.trim());
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (t) => t === "AND" || t === "OR" || t === "WITH";

  function parseOr() {
    let left = parseAnd();
    while (peek() === "OR") {
      pos++;
      left = { op: "OR", left, right: parseAnd() };
    }
    return left;
  }
  function parseAnd() {
    let left = parseWith();
    while (peek() === "AND") {
      pos++;
      left = { op: "AND", left, right: parseWith() };
    }
    return left;
  }
  function parseWith() {
    const base = parseAtom();
    if (peek() === "WITH") {
      pos++;
      const exception = tokens[pos++];
      if (!exception || isOp(exception) || exception === "(" || exception === ")") {
        throw new Error(`Missing exception id after WITH in "${expression}"`);
      }
      return { op: "WITH", license: base, exception };
    }
    return base;
  }
  function parseAtom() {
    const token = tokens[pos];
    if (token === undefined) throw new Error(`Unexpected end of "${expression}"`);
    if (token === "(") {
      pos++;
      const inner = parseOr();
      if (tokens[pos] !== ")") throw new Error(`Unbalanced parentheses in "${expression}"`);
      pos++;
      return inner;
    }
    if (token === ")" || isOp(token)) throw new Error(`Unexpected "${token}" in "${expression}"`);
    // Collect consecutive non-operator words into one leaf (free-text licenses).
    const words = [];
    while (pos < tokens.length && !isOp(tokens[pos]) && tokens[pos] !== "(" && tokens[pos] !== ")") {
      words.push(tokens[pos++]);
    }
    return { id: words.join(" ") };
  }

  const tree = parseOr();
  if (pos !== tokens.length) throw new Error(`Unexpected "${tokens[pos]}" in "${expression}"`);
  return tree;
}

/** True when the license tree is satisfied by the allowlist. */
export function isAllowed(tree, allowed) {
  if (tree.op === "OR") return isAllowed(tree.left, allowed) || isAllowed(tree.right, allowed);
  if (tree.op === "AND") return isAllowed(tree.left, allowed) && isAllowed(tree.right, allowed);
  if (tree.op === "WITH") return allowed.has(`${tree.license.id} WITH ${tree.exception}`) || isAllowed(tree.license, allowed);
  return allowed.has(tree.id);
}

/** Normalise the many shapes of package.json `license`/`licenses`. */
export function licenseOf(entry) {
  if (typeof entry.license === "string" && entry.license.trim()) return entry.license.trim();
  if (entry.license && typeof entry.license.type === "string") return entry.license.type;
  if (Array.isArray(entry.licenses) && entry.licenses.length) {
    const ids = entry.licenses.map((l) => (typeof l === "string" ? l : l?.type)).filter(Boolean);
    if (ids.length) return ids.length === 1 ? ids[0] : `(${ids.join(" OR ")})`;
  }
  return null;
}

/** Package name for a lockfile entry key such as node_modules/a/node_modules/@b/c. */
export function packageName(key, entry) {
  if (entry.name) return entry.name;
  const idx = key.lastIndexOf("node_modules/");
  return idx === -1 ? key : key.slice(idx + "node_modules/".length);
}

function globToRegExp(glob) {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/** Find an exception that covers this package and its exact license string. */
export function findException(exceptions, name, version, license) {
  return exceptions.find(
    (ex) =>
      globToRegExp(ex.package).test(name) &&
      (ex.version === undefined || ex.version === version) &&
      ex.license === (license ?? "UNKNOWN"),
  );
}

export function validatePolicy(policy) {
  const errors = [];
  if (!Array.isArray(policy.allowed) || policy.allowed.length === 0) {
    errors.push("policy.allowed must be a non-empty array of SPDX ids");
  }
  for (const [i, ex] of (policy.exceptions ?? []).entries()) {
    for (const field of ["package", "license", "justification"]) {
      if (typeof ex[field] !== "string" || !ex[field].trim()) {
        errors.push(`exceptions[${i}] is missing "${field}"`);
      }
    }
  }
  return errors;
}

/**
 * Check one lockfile's packages. Returns every package with its verdict.
 * The root project entry (key "") and workspace links are skipped.
 */
export function checkLockfile(lock, policy) {
  const allowed = new Set(policy.allowed);
  const exceptions = policy.exceptions ?? [];
  const results = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === "" || entry.link) continue;
    const name = packageName(key, entry);
    const version = entry.version ?? "";
    const license = licenseOf(entry);
    let status;
    let reason = "";
    if (!license) {
      status = "fail";
      reason = "no license declared";
    } else {
      try {
        status = isAllowed(parseSpdx(license), allowed) ? "allowed" : "fail";
        if (status === "fail") reason = "license not on allowlist";
      } catch (err) {
        status = "fail";
        reason = `unparseable license: ${err.message}`;
      }
    }
    if (status === "fail") {
      const ex = findException(exceptions, name, version, license);
      if (ex) {
        status = "exception";
        reason = ex.justification;
      }
    }
    results.push({ key, name, version, license: license ?? "UNKNOWN", dev: !!entry.dev, optional: !!entry.optional, status, reason });
  }
  return results;
}

/** Exceptions that matched nothing: stale entries should be removed. */
export function unusedExceptions(policy, allResults) {
  return (policy.exceptions ?? []).filter(
    (ex) => !allResults.some((r) => r.status === "exception" && findException([ex], r.name, r.version, r.license === "UNKNOWN" ? null : r.license)),
  );
}

function main(argv) {
  const jsonIdx = argv.indexOf("--json");
  const jsonOut = jsonIdx !== -1 ? argv[jsonIdx + 1] : null;
  const policyPath = path.join(repoRoot, ".github/license-policy.json");
  const policy = JSON.parse(readFileSync(policyPath, "utf8"));
  const policyErrors = validatePolicy(policy);
  if (policyErrors.length) {
    for (const e of policyErrors) console.error(`::error file=.github/license-policy.json::${e}`);
    process.exit(1);
  }

  const trees = policy.lockfiles ?? ["package-lock.json", "dashboard/package-lock.json"];
  const report = {};
  const all = [];
  let failures = 0;

  for (const rel of trees) {
    const lock = JSON.parse(readFileSync(path.join(repoRoot, rel), "utf8"));
    const results = checkLockfile(lock, policy);
    report[rel] = results;
    all.push(...results);

    const counts = new Map();
    for (const r of results) counts.set(r.license, (counts.get(r.license) ?? 0) + 1);
    console.log(`\n${rel}: ${results.length} packages`);
    for (const [license, n] of [...counts].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(4)}  ${license}`);
    }
    const exceptions = results.filter((r) => r.status === "exception");
    if (exceptions.length) console.log(`  ${exceptions.length} package(s) allowed by documented exception`);

    for (const r of results.filter((x) => x.status === "fail")) {
      failures++;
      console.error(`::error file=${rel}::${r.name}@${r.version} — ${r.license} (${r.reason})`);
    }
  }

  for (const ex of unusedExceptions(policy, all)) {
    console.warn(`::warning file=.github/license-policy.json::Exception for ${ex.package} (${ex.license}) matches no package; remove it.`);
  }

  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));

  if (failures) {
    console.error(
      `\n${failures} package(s) have a disallowed or unknown license. Replace the dependency, or add a justified exception to .github/license-policy.json (see docs/security/license-compliance.md).`,
    );
    process.exit(1);
  }
  console.log("\nAll dependency licenses are allowed.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
