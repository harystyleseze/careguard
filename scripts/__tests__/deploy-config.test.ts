import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Guards the deployment parity fixes: the flag must actually be declared in
 * render.yaml with the value the server.ts gate checks for, and the payment
 * endpoint key must match what agent/tools.ts reads.
 */
describe("deployment configuration parity", () => {
  const root = process.cwd();
  const read = (file: string) => fs.readFile(path.join(root, file), "utf-8");

  it("enables the wallet-balance scheduler on Render with the value server.ts checks", async () => {
    const [render, server, compose] = await Promise.all([
      read("render.yaml"),
      read("server.ts"),
      read("docker-compose.yml"),
    ]);

    expect(render).toMatch(
      /- key: WALLET_BALANCE_CHECK_ENABLED\s*\n\s*value: "1"/,
    );
    expect(server).toContain(
      'process.env.WALLET_BALANCE_CHECK_ENABLED !== "1"',
    );
    expect(compose).toContain(
      'WALLET_BALANCE_CHECK_ENABLED: "${WALLET_BALANCE_CHECK_ENABLED:-1}"',
    );
  });

  it("uses the payment URL env var key the agent actually reads", async () => {
    const [render, agentTools] = await Promise.all([
      read("render.yaml"),
      read("agent/tools.ts"),
    ]);

    expect(render).toMatch(/- key: PHARMACY_PAYMENT_API_URL\b/);
    expect(render).not.toMatch(/- key: PHARMACY_PAYMENT_URL\b/);
    expect(agentTools).toContain("PHARMACY_PAYMENT_API_URL");
  });

  it("pins compose images by immutable sha256 digest and configures Dependabot docker-compose (#704)", async () => {
    const [compose, override, dependabot] = await Promise.all([
      read("docker-compose.yml"),
      read("docker-compose.override.yml"),
      read(".github/dependabot.yml"),
    ]);

    expect(compose).toMatch(/image:\s*redis:[^@\s]+@sha256:[a-f0-9]{64}/);
    expect(compose).toMatch(/image:\s*prom\/prometheus:[^@\s]+@sha256:[a-f0-9]{64}/);
    expect(compose).toMatch(/image:\s*grafana\/grafana:[^@\s]+@sha256:[a-f0-9]{64}/);
    expect(override).toMatch(/image:\s*redis:[^@\s]+@sha256:[a-f0-9]{64}/);
    expect(dependabot).toContain('package-ecosystem: "docker-compose"');
  });

  it("configures explicit Redis appendfsync and AOF rewrite tuning (#706)", async () => {
    const compose = await read("docker-compose.yml");

    expect(compose).toContain('"--appendonly", "yes"');
    expect(compose).toContain('"--appendfsync", "everysec"');
    expect(compose).toContain('"--no-appendfsync-on-rewrite"');
    expect(compose).toContain('"--auto-aof-rewrite-percentage"');
    expect(compose).toContain('"--auto-aof-rewrite-min-size"');
  });
});
