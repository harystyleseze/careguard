# E2E Tests

Full-stack Playwright tests that boot the dashboard and drive it against a mocked agent server (Issue #51).

## What's tested

`tests/full-run.spec.ts` — Full agent run from the dashboard:

1. Open `/`
2. Click "Compare Medication Prices"
3. Assert the agent task completes within 30 s
4. Assert the Medications tab shows all 4 drugs with price data
5. Assert the Activity tab shows 4+ service-fee transactions and 4 medication orders

All agent API calls (`/agent/run`, `/agent/profile`, `/agent/spending`, etc.) are intercepted by Playwright route mocks — no real Stellar or LLM credentials needed.

## Running locally

```bash
# Install the E2E package dependencies and Chromium (first time, or after changes)
npm ci --prefix e2e
npm run install:browsers --prefix e2e

# Run from careguard/ root
npm run e2e
```

The config starts the Next.js dashboard automatically on port 3000. If it's already running, it reuses the existing server.

## CI

The E2E workflow installs Playwright from `e2e/package.json` using its lockfile,
builds and starts the dashboard, then invokes the root `e2e` script with
`PLAYWRIGHT_SKIP_WEBSERVER=true`. The dashboard package remains responsible for
the app runtime; the E2E package owns only the Playwright runner and test tooling.

Screenshots and traces are uploaded on failure (configured in `playwright.config.ts`).

## Config

| Option | Value |
|---|---|
| Base URL | `http://localhost:3000` (override with `PLAYWRIGHT_BASE_URL`) |
| Workers | 1 (single worker to avoid port conflicts) |
| Timeout | 30 s per test |
| Browser | Chromium (headless) |
| Retries in CI | 1 |

## Adding tests

Add new `.spec.ts` files under `e2e/tests/`. Use the `mockAgentApis` helper in `full-run.spec.ts` as a reference for intercepting agent API calls.
