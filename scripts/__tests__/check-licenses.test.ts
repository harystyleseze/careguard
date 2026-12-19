import { describe, expect, it } from "vitest";
import {
  checkLockfile,
  isAllowed,
  licenseOf,
  packageName,
  parseSpdx,
  unusedExceptions,
  validatePolicy,
} from "../check-licenses.mjs";

const allowed = new Set(["MIT", "Apache-2.0", "ISC"]);
const ok = (expr: string) => isAllowed(parseSpdx(expr), allowed);

describe("SPDX evaluation (#680)", () => {
  it("accepts allowlisted ids", () => {
    expect(ok("MIT")).toBe(true);
  });

  it("passes OR when either side is allowed", () => {
    expect(ok("(GPL-3.0-only OR MIT)")).toBe(true);
    expect(ok("MIT OR SEE LICENSE IN FEEL-FREE.md")).toBe(true);
  });

  it("requires every side of AND", () => {
    expect(ok("MIT AND ISC")).toBe(true);
    expect(ok("MIT AND GPL-3.0-only")).toBe(false);
  });

  it("honours AND over OR precedence and parentheses", () => {
    expect(ok("GPL-2.0-only OR MIT AND ISC")).toBe(true);
    expect(ok("(GPL-2.0-only OR MIT) AND AGPL-3.0-only")).toBe(false);
  });

  it("rejects copyleft and free-text-only licenses", () => {
    expect(ok("GPL-3.0-only")).toBe(false);
    expect(ok("SEE LICENSE IN LICENSE.md")).toBe(false);
  });

  it("throws on malformed expressions", () => {
    expect(() => parseSpdx("(MIT OR")).toThrow();
    expect(() => parseSpdx("MIT AND")).toThrow();
  });
});

describe("package metadata", () => {
  it("normalises legacy license shapes", () => {
    expect(licenseOf({ license: { type: "MIT" } })).toBe("MIT");
    expect(licenseOf({ licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] })).toBe("(MIT OR Apache-2.0)");
    expect(licenseOf({})).toBeNull();
  });

  it("derives nested and scoped package names from lockfile keys", () => {
    expect(packageName("node_modules/a/node_modules/@b/c", {})).toBe("@b/c");
  });
});

describe("checkLockfile", () => {
  const lock = {
    packages: {
      "": { name: "root", license: "ISC" },
      "node_modules/good": { version: "1.0.0", license: "MIT" },
      "node_modules/copyleft": { version: "2.0.0", license: "GPL-3.0-only" },
      "node_modules/mystery": { version: "0.1.0" },
      "node_modules/@img/lib-x64": { version: "1.0.0", license: "LGPL-3.0-or-later" },
    },
  };
  const policy = {
    allowed: [...allowed],
    exceptions: [
      { package: "@img/lib-*", license: "LGPL-3.0-or-later", justification: "dynamically linked" },
      { package: "gone", license: "GPL-2.0-only", justification: "stale" },
    ],
  };

  it("fails disallowed and unknown licenses, honours exceptions", () => {
    const results = checkLockfile(lock, policy);
    const byName = Object.fromEntries(results.map((r) => [r.name, r.status]));
    expect(byName).toEqual({
      good: "allowed",
      copyleft: "fail",
      mystery: "fail",
      "@img/lib-x64": "exception",
    });
  });

  it("does not let an exception cover a changed license", () => {
    const relicensed = {
      packages: { "node_modules/@img/lib-x64": { version: "2.0.0", license: "GPL-3.0-only" } },
    };
    expect(checkLockfile(relicensed, policy)[0].status).toBe("fail");
  });

  it("reports exceptions that match nothing", () => {
    const results = checkLockfile(lock, policy);
    expect(unusedExceptions(policy, results).map((e) => e.package)).toEqual(["gone"]);
  });

  it("requires a justification on every exception", () => {
    expect(validatePolicy({ allowed: ["MIT"], exceptions: [{ package: "x", license: "GPL-3.0-only" }] })).toEqual([
      'exceptions[0] is missing "justification"',
    ]);
  });
});
