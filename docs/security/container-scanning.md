# Container image CVE scanning

`.github/workflows/docker.yml` scans the GHCR image with
[Trivy](https://trivy.dev) on every release tag before it is pushed (#684).

## What runs

1. **Build image for CVE scan.** The workflow builds the `linux/amd64` image
   locally (`load: true`, nothing pushed yet), reusing the registry build cache.
2. **Trivy scan (SARIF report).** Trivy scans OS packages and Node libraries
   for HIGH and CRITICAL CVEs, fixable or not, and writes `trivy-results.sarif`.
3. **Upload Trivy SARIF.** The report is uploaded to the repository's
   **Security → Code scanning** tab under the `trivy-image` category. This needs
   the job's `security-events: write` permission.
4. **Trivy gate.** A second Trivy pass with `ignore-unfixed: true` fails the job
   if any HIGH or CRITICAL CVE has a fix available. Because this step runs
   before **Build and push**, a failing image is never published.

The scan covers the `linux/amd64` image. The `linux/arm64` image is built from
the same Dockerfile and base image, so it has the same packages.

## Fixing a failure

Usually one of these fixes it:

- Bump the base image (`node:22-alpine`) to pick up patched OS packages.
- Update the npm dependency named in the report, or add an `overrides` entry in
  `package.json` for a transitive one.

Then push a new tag.

## Allowlisting a CVE

The gate already skips CVEs with no fix available, so you do not need an
entry for those. They still show up in the Security tab.

For a **fixable** CVE that cannot be taken yet, for example because the fix
needs a major upgrade or the vulnerable code path is not reachable in
CareGuard, add an entry to [`.trivyignore.yaml`](../../.trivyignore.yaml):

```yaml
vulnerabilities:
  - id: CVE-2099-0001
    purls:
      - pkg:npm/example-lib@1.2.3
    statement: >-
      Only reachable through the XML import path, which CareGuard does not use.
      Fix requires example-lib 2.x (tracked in #1234). Reviewed by @owner.
    expired_at: 2099-03-31
```

- `statement` is required. Say why the risk is acceptable, who reviewed it,
  and which issue tracks the real fix.
- `expired_at` is required, at most 90 days out. After that date the entry
  stops applying and the gate fails again, so the decision gets reviewed.
- Narrow the entry with `purls` or `paths` so it covers only the affected
  package.

Changes to `.trivyignore.yaml` need code-owner review.
