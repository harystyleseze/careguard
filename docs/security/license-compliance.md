# Dependency license compliance

CI (`.github/workflows/ci.yml`, step **Dependency license compliance**) runs
`npm run check:licenses` on every push and pull request (#680). The check:

1. Reads `package-lock.json` and `dashboard/package-lock.json` and lists the
   license of every package in each tree: direct and transitive, prod, dev and
   optional.
2. Evaluates each license as an SPDX expression against the allowlist in
   [`.github/license-policy.json`](../../.github/license-policy.json).
   `A OR B` passes if either side is allowed; `A AND B` needs both.
3. Fails the build when a package has a license outside the allowlist, has no
   license, or has one that cannot be parsed. Each failure is printed as a
   GitHub annotation with the package name and version.

Run it locally with `npm run check:licenses`. Add `-- --json report.json` to
write the full per-package report. The script reads only the lockfiles, so it
does not need `node_modules`.

## Allowed licenses

Only permissive licenses are on the allowlist: MIT, MIT-0, ISC, Apache-2.0,
BSD-2-Clause, BSD-3-Clause, 0BSD, BlueOak-1.0.0, Unlicense, CC0-1.0, Zlib and
Python-2.0.

Strong copyleft (GPL, AGPL, SSPL), weak copyleft (LGPL, MPL, EPL),
source-available and unknown licenses are not on the allowlist. A package that
uses one of them needs an exception.

## Adding an exception

When a dependency really needs a license outside the allowlist, add an entry
to `exceptions` in `.github/license-policy.json`:

```json
{
  "package": "@img/sharp-libvips-*",
  "license": "LGPL-3.0-or-later",
  "justification": "Optional prebuilt libvips binaries, dynamically linked and unmodified."
}
```

- `package` is the npm name. `*` matches any characters, so one entry can
  cover a family of platform packages.
- `license` must match the lockfile's license string exactly. If the package
  later changes its license, the exception no longer applies and CI fails
  again, so the new license gets its own review.
- `version` (optional) limits the exception to one version.
- `justification` is required. Say how the package is used (build-time only,
  dev-only, optional binary, dynamically linked) and why that use is
  compatible with the license.

Exception changes need review from a code owner, the same as any other change
under `.github/`. When an exception no longer matches any package, CI prints a
warning; remove the entry in the next change you make.

Do not add a license to `allowed` to fix a single package. Change the
allowlist only for a license the project accepts for every dependency.
