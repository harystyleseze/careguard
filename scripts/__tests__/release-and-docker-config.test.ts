import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Contract tests for root Dockerfile HEALTHCHECK (#695) and hardened release
 * workflow (#715, #716).
 */
describe("Dockerfile healthcheck and release workflow configuration", () => {
  const root = process.cwd();
  const read = (file: string) => fs.readFile(path.join(root, file), "utf-8");

  it("defines a HEALTHCHECK in root Dockerfile before CMD without conflicting with compose", async () => {
    const [dockerfile, compose] = await Promise.all([
      read("Dockerfile"),
      read("docker-compose.yml"),
    ]);

    const healthcheckIdx = dockerfile.indexOf("HEALTHCHECK ");
    const cmdIdx = dockerfile.indexOf('CMD ["node", "dist/server.js"]');
    expect(healthcheckIdx).toBeGreaterThan(-1);
    expect(cmdIdx).toBeGreaterThan(healthcheckIdx);
    expect(dockerfile).toMatch(/--interval=\d+s/);
    expect(dockerfile).toMatch(/--timeout=\d+s/);
    expect(dockerfile).toMatch(/--start-period=\d+s/);
    expect(dockerfile).toMatch(/--retries=\d+/);
    expect(dockerfile).toContain("/health");

    // Compose keeps its own explicit server healthcheck override.
    expect(compose).toContain("healthcheck:");
  });

  it("scopes release.yml write permissions per job, attaches SBOM/checksums, and avoids direct main pushes", async () => {
    const releaseYml = await read(".github/workflows/release.yml");

    // Workflow-level permissions are read-only, not contents: write.
    expect(releaseYml).toMatch(/^permissions:\n\s+contents: read/m);
    expect(releaseYml).toContain("cancel-in-progress: false");

    // CycloneDX SBOM and SHA-256 checksums are generated and uploaded to the release.
    expect(releaseYml).toContain("cyclonedx-json");
    expect(releaseYml).toContain("SHA256SUMS.txt");
    expect(releaseYml).toContain("gh release upload");

    // CHANGELOG updates open a PR instead of pushing directly to main.
    expect(releaseYml).not.toContain("git-auto-commit-action");
    expect(releaseYml).toContain("gh pr create");
    expect(releaseYml).toContain("chore/changelog-");
  });
});
