# Render Deployment (Build Artifact Pipeline)

This document describes the build artifact pipeline used by the Render deployment for CareGuard.

## Overview

The project compiles TypeScript to JavaScript using the standard `tsc` compiler with a build-specific configuration. The compiled output is emitted to the `dist/` directory and served from there by the Render service.

## Build Pipeline

1. **`npm ci`** — Install exact dependency versions from `package-lock.json`.
2. **`npm run build`** — Compile TypeScript to JavaScript using `tsc -p tsconfig.build.json`.

The `tsconfig.build.json` extends the root `tsconfig.json` with the following overrides:

| Option | Value | Description |
|--------|-------|-------------|
| `noEmit` | `false` | Enable output file emission |
| `outDir` | `./dist` | Emit compiled files to the `dist/` directory |
| `rewriteRelativeImportExtensions` | `true` | Rewrite `.ts` import extensions to `.js` in the output |
| `declaration` | `false` | Skip `.d.ts` emission for the production build |
| `sourceMap` | `true` | Generate source maps for error stack traces |

### Runtime

The `startCommand` in `render.yaml` runs the compiled entrypoint:

```
node dist/server.js
```

No Node.js experimental flags (`--experimental-strip-types`, `--experimental-transform-types`) are needed at runtime because all TypeScript has been compiled to JavaScript during the build step.

## Runtime feature flags

### Wallet balance scheduler (`WALLET_BALANCE_CHECK_ENABLED`)

`server.ts` arms the in-process wallet-balance scheduler only when
`WALLET_BALANCE_CHECK_ENABLED === "1"`; unset or any other value leaves it off.
The deploy targets opt in as follows:

| Target | Value | Why |
|--------|-------|-----|
| Render (production) | `"1"`, declared explicitly in `render.yaml` | Render runs a single web process with no cron sidecar, so the in-process scheduler is the only low-balance check mechanism. Leaving the variable unset would silently disable the check in production. |
| Docker Compose (local dev) | `1` by default (`${WALLET_BALANCE_CHECK_ENABLED:-1}`) | The local stack exercises the same code path as production without extra setup. |
| Standalone `npm start` using `.env.example` | `0` | `.env.example` is intentionally opt-in; run `scripts/check-wallet-balance.ts` from cron instead, or set the variable to `1` for a single-process local server. |

The default schedule is every 15 minutes (`WALLET_BALANCE_CHECK_CRON`). When the
flag is on, the service logs `wallet balance scheduler armed` at startup and a
`wallet check startup` result.

**Verify the value on a Render deploy:** open the service's *Environment* tab and
confirm `WALLET_BALANCE_CHECK_ENABLED = 1`, then check the service logs for
`wallet balance scheduler armed` and `wallet check startup`. If neither appears,
the variable was not applied — redeploy or restart the service.

## Environment parity with Docker Compose

`docker-compose.yml` supplies most variables through `env_file: .env`, whereas
`render.yaml` declares them explicitly. The differences below are intentional or
were reconciled when the wallet-balance flag was added:

| Variable | Docker Compose (`server`) | Render | Notes |
|----------|---------------------------|--------|-------|
| `WALLET_BALANCE_CHECK_ENABLED` | `1` (default) | `1` (explicit) | Now consistent across both targets. |
| `PHARMACY_PAYMENT_API_URL` | `http://server:3004` | `http://localhost:3004` | Shared Docker network vs. single-process Render. Render previously declared `PHARMACY_PAYMENT_URL`, which `agent/tools.ts` never reads; it has been corrected to the key the code uses. |
| `PHARMACY_API_URL`, `BILL_AUDIT_API_URL`, `DRUG_INTERACTION_API_URL` | `http://server:3004` | `http://localhost:3004` | Same network vs. single-process distinction. |
| `NODE_VERSION` | pinned by the `Dockerfile` | `22` | The Compose image builds from the Dockerfile, so no separate runtime variable is needed. |
| `STELLAR_*`, `LLM_*`, `USDC_*`, `MAX_SINGLE_TX_USDC`, secrets | provided by `env_file: .env` | declared explicitly (`sync: false` for secrets) | Locally the values come from `.env.example`; on Render, secrets are set in the dashboard. |
| `NEXT_PUBLIC_*`, `GF_SECURITY_*`, `GF_AUTH_*` | `dashboard` / `grafana` services only | not present | `render.yaml` deploys only the server web service. |

## Required Node.js Version

The service must run on **Node.js 22** or later (as specified in `.nvmrc` and `package.json` `engines`).

## Verification

To verify the build locally before deployment:

```bash
npm run build
ls dist/server.js              # compiled entrypoint exists
node dist/server.js             # starts the server from compiled output
```

## Comparison with Local Development

| Aspect | Render (Production) | Local Development |
|--------|---------------------|-------------------|
| Build | `tsc` compiles to `dist/` | `tsx` runtime loads `.ts` directly |
| Start command | `node dist/server.js` | `node --import tsx server.ts` |
| Flags needed | None | None (tsx runtime) |

---

For a deployment topology diagram showing how the Render service relates to Redis, external dependencies, and the Docker Compose stack, see [topology.md](topology.md).
