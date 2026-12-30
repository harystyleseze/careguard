# CareGuard

[![CI](https://github.com/harystyleseze/careguard/actions/workflows/ci.yml/badge.svg)](https://github.com/harystyleseze/careguard/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/harystyleseze/careguard/badge)](https://scorecard.dev/viewer/?uri=github.com/harystyleseze/careguard)

**An autonomous AI agent that manages elderly healthcare spending on Stellar.**

Compares medication prices across pharmacies, audits medical bills for errors, checks drug interactions, and executes real USDC payments — all within caregiver-controlled spending policies. Every transaction settles on Stellar testnet via x402 and MPP.


---

## The Problem

**63 million American caregivers** spend $7,200/year out of pocket and 27 hours/week managing their aging parents' healthcare:

- Same medication costs **10x different** at pharmacies 2 miles apart
- **80% of medical bills** contain errors — average $1,300 overcharge on bills over $10K
- Only **0.1%** of denied insurance claims get appealed
- **71% of caregivers** are financially struggling

There is no tool that autonomously discovers the cheapest options, catches billing errors, and handles payments — with guardrails a caregiver can trust.

## How CareGuard Works

CareGuard is an AI agent with a Stellar wallet that acts on behalf of a family caregiver:

1. **Compares medication prices** across 5 pharmacies per drug — pays $0.002/query via x402 on Stellar
2. **Checks drug interactions** before ordering — pays $0.001/check via x402
3. **Orders medications** from the cheapest pharmacy — pays via MPP Charge on Stellar (real USDC)
4. **Audits medical bills** for duplicates, upcoding, overcharges — pays $0.01/audit via x402
5. **Pays corrected bill amounts** via direct Stellar USDC transfer
6. **Enforces spending policies** — daily/monthly limits, category budgets, caregiver approval thresholds

Every payment is a real Stellar testnet transaction verifiable on [stellar.expert](https://stellar.expert/explorer/testnet).

## Testing

See [load testing prerequisites](load/README.md) for k6 installation, required
services and environment variables, and how to read load-test results.

### USE CASE: Maria & Rosa

> Maria lives 800 miles from her 78-year-old mother Rosa. Rosa takes 4 medications from 3 pharmacies. Last month, Rosa's blood pressure medication cost $47 at CVS — $12 at Costco, 2 miles away. Nobody knew.
>
> Rosa's hospital sent a $2,500 bill with $1,195 in errors — duplicate charges and upcoded procedures. Rosa would have paid it.
>
> **CareGuard found $69.76/month in medication savings and caught $1,195 in billing errors — for $0.03 in agent API costs.**

---

## Architecture

For a full runtime flow diagram, module map, and integration details, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

For deployment topology (Docker Compose and Render), see [docs/deployment/topology.md](docs/deployment/topology.md).

Release images on GHCR are signed with cosign (keyless) and carry SLSA provenance and an SPDX SBOM. To check one before you deploy it:

```sh
cosign verify ghcr.io/harystyleseze/careguard@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/harystyleseze/careguard/\.github/workflows/docker\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

See [docs/security/container-supply-chain.md](docs/security/container-supply-chain.md) for the provenance and SBOM checks.

Release artifacts attached to GitHub Releases (`careguard-v*.tar.gz`, `careguard-v*-sbom.spdx.json`, and `SHA256SUMS.txt`) are also signed keyless with Cosign OIDC (`.sigstore.json` bundles):

```sh
cosign verify-blob careguard-vX.Y.Z.tar.gz \
  --bundle careguard-vX.Y.Z.tar.gz.sigstore.json \
  --certificate-identity-regexp '^https://github\.com/harystyleseze/careguard/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Supply-chain posture is continuously measured by the [OpenSSF Scorecard workflow](.github/workflows/scorecard.yml), with SARIF results uploaded to GitHub **Security → Code scanning**.


```
┌─────────────────────────────────────────────────────────────┐
│                   CAREGIVER DASHBOARD (Next.js)              │
│  Spending overview | Medications | Bills | Policy | Activity │
├─────────────────────────────────────────────────────────────┤
│                 AI AGENT (Groq LLM + tool-use)               │
│  Autonomous decision-making with 7 tools                     │
├──────────────────┬───────────────┬──────────────────────────┤
│   x402 Client    │  MPP Client   │   Spending Policy Engine │
│  Signs Stellar   │  Signs Stellar│   Daily/monthly limits   │
│  transactions    │  transactions │   Category budgets       │
│  per API query   │  per order    │   Approval thresholds    │
├──────────────────┴───────────────┴──────────────────────────┤
│                  STELLAR TESTNET (USDC)                       │
│  OZ Facilitator (x402) | MPP Charge | Direct transfers       │
│  All tx verifiable on stellar.expert                          │
└─────────────────────────────────────────────────────────────┘
```

### Payment Protocols Used

| Protocol | Purpose | How It Works |
|----------|---------|--------------|
| **x402** | Agent pays for API queries (pharmacy prices, bill audits, drug interactions) | Agent calls x402-protected endpoint → gets 402 → signs Stellar auth entry → OZ Facilitator settles payment → agent receives data |
| **MPP Charge** | Agent pays pharmacies for medication orders | Agent orders medication → gets 402 challenge → signs Stellar payment tx → server broadcasts → order confirmed |
| **Stellar USDC Transfer** | Agent pays medical bills | Agent builds Stellar payment tx → signs with keypair → submits to Horizon → USDC transferred |

### Services

| Service | Port | Protocol | Price |
|---------|------|----------|-------|
| Pharmacy Price API | 3001 | x402 | $0.002/query |
| Bill Audit API | 3002 | x402 | $0.01/audit |
| Drug Interaction API | 3003 | x402 | $0.001/check |
| AI Agent | 3004 | REST | — |
| Pharmacy Payment | 3005 | MPP Charge | per-order |
| Dashboard | 3000 | Next.js | — |

---

## Quick Start

> Maria lives 800 miles from her 78-year-old mother Rosa. Rosa takes 4 medications from 3 pharmacies. Last month, Rosa's blood pressure medication cost $47 at CVS — $12 at Costco, 2 miles away. Nobody knew.
>
> Rosa's hospital sent a $2,500 bill with $1,195 in errors — duplicate charges and upcoded procedures. Rosa would have paid it.
>
> **CareGuard found $69.76/month in medication savings and caught $1,195 in billing errors — for $0.03 in agent API costs.**

---

## Quick links

- [Getting started guide for caregivers](docs/guides/getting-started-caregiver.md)
- [Caregiver FAQ](docs/guides/faq.md)
- [Approvals tab guide for caregivers](docs/guides/approvals-tab.md)
- [Quick start setup guide](QUICKSTART.md)
- [npm scripts and their prerequisites](CONTRIBUTING.md#npm-scripts) (or run `npm run help`)
- [Architecture overview](docs/ARCHITECTURE.md)
- [Spending policy for caregivers](docs/guides/spending-policy-for-caregivers.md)
- [Spending policy technical reference](docs/SPENDING-POLICY.md)
- [Settings tab guide for caregivers](docs/guides/settings-tab.md)
- [Category budget examples](docs/guides/category-budgets-examples.md)
- [Testnet explained for caregivers](docs/guides/testnet-explained.md)
- [Using the /docs API explorer](docs/api-examples/using-the-docs-ui.md)
- [Drug interaction check API example](docs/api-examples/drug-interactions.md)
- [OpenAPI spec](docs/openapi.yml)

---

## Developer docs and architecture

The developer-facing setup and runtime details live in these focused guides:

- [QUICKSTART.md](QUICKSTART.md) — local environment setup, wallets, env vars, and starting the stack
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — runtime flow, module boundaries, integrations, and data model
- [docs/SPENDING-POLICY.md](docs/SPENDING-POLICY.md) — how daily/monthly limits and category budgets are enforced
- [docs/api-examples/using-the-docs-ui.md](docs/api-examples/using-the-docs-ui.md) — how to browse the `/docs` Scalar API explorer
**Prerequisites:** Node.js 22 or later, npm.

See [QUICKSTART.md](QUICKSTART.md) for the full setup guide.

```bash
# 1. Clone and install
git clone https://github.com/harystyleseze/careguard
cd careguard
npm install --legacy-peer-deps

# 2. Create testnet wallets
npm run setup

# 3. Configure .env (see .env.example)
cp .env.example .env
# Add: OZ_FACILITATOR_API_KEY, LLM_API_KEY, fund agent with testnet USDC

# 4. Start all services
npm run dev

# 5. Start dashboard (separate terminal)
cd dashboard && npm run dev

# 6. Open http://localhost:3000
```

> **Note:** `data/` is a **local working directory**. Spending snapshots, transaction logs, and orders contain medication lists, spending patterns, and wallet activity — they are excluded from version control by `.gitignore` and must never be committed. See `docs/adr/002-pii-in-persistence.md` for details.

### Docker dev (one command)

For a single-command boot of the full stack — server, dashboard, redis, prometheus, grafana — use Docker Compose. See [issue #111](https://github.com/harystyleseze/careguard/issues/111).

```bash
# 1. Configure .env (same as above)
cp .env.example .env

# Grafana needs explicit admin credentials. Set both values in .env;
# Compose stops with an error when either is missing or empty.
# Generate a strong password with: openssl rand -base64 24
#   GRAFANA_ADMIN_USER=admin
#   GRAFANA_ADMIN_PASSWORD=<your strong password>

# 2. Start everything (server + dashboard + redis + monitoring stack)
docker compose up

# 3. Open the apps
#   Dashboard:  http://localhost:3000
#   Server:     http://localhost:3004
#   Prometheus: http://localhost:9090
#   Grafana:    http://localhost:3030  (log in with GRAFANA_ADMIN_USER / GRAFANA_ADMIN_PASSWORD from .env)
#   Redis:      localhost:6379
```

All published ports bind to `127.0.0.1` (localhost). The stack is not reachable from other hosts or from the LAN. Add a local override file with an explicit `ports:` entry only when you need remote access.

Grafana has no default credentials and anonymous access stays disabled. Container logs use the `json-file` driver with rotation (`max-size: 10m`, `max-file: 3`), so each service keeps about 30 MB of logs at most.

### Seed data scripts

Use these scripts to populate `data/` with synthetic test data for dashboard development:

```bash
# Generate synthetic care recipients (default: 5)
npm run seed:recipients -- --count 10

# Generate pharmacy order history (default: 20, add --include-blocked for over-budget orders)
npm run seed:orders -- --count 50 --include-blocked

# Generate medication adherence records for a specific recipient
npm run seed:adherence -- --recipient rosa_garcia --days 30

# Reset data/ to a clean state (prompts unless --yes is passed)
npm run reset:data -- --yes
```

#### Backend-only development (skip dashboard/monitoring)

To speed up local development when working only on backend services, start just the server and redis:

```bash
# Server + redis only (no dashboard, prometheus, or grafana)
docker compose up --profile=
```

Or explicitly without monitoring:

```bash
# Server + redis + dashboard, but skip prometheus/grafana
docker compose up --profile=full
```

The default `docker-compose.yml` builds the production-shape multi-stage images. The auto-loaded `docker-compose.override.yml` swaps the `server` and `dashboard` services for hot-reload dev mode (mounts the source tree, runs `npm run dev`).

To run the prod-shape stack without the dev overrides:

```bash
docker compose -f docker-compose.yml up
```

To tear everything down (including volumes — drops the spending log, redis data, grafana dashboards):

```bash
# Safer wrapper — shows what will be deleted and prompts for confirmation
npm run docker:down:clean

# Skip the prompt in CI or scripted use
npm run docker:down:clean -- --yes

# Raw command (no confirmation — use with care)
docker compose down -v
```

Health checks are enabled on every service. Targets:

| Service     | Health probe                                  |
|-------------|-----------------------------------------------|
| `server`    | `GET /` returns 200                           |
| `dashboard` | `GET /` returns 200                           |
| `redis`     | `redis-cli ping` returns PONG                 |
| `prometheus`| `GET /-/ready`                                |
| `grafana`   | `GET /api/health`                             |

Services are hardened: all Linux capabilities are dropped, `no-new-privileges` is set, and root filesystems are read-only with writable paths supplied by named volumes or tmpfs. `server` keeps `DAC_OVERRIDE` only to write the host-owned `./data` bind mount, and `redis` keeps `CHOWN`, `SETUID`, and `SETGID` so its entrypoint can chown the data volume and switch to the redis user. See the compose header for the exact list.

Prometheus keeps 35 days of metrics by default. Set `PROMETHEUS_RETENTION_TIME` in `.env` to change the window. See [docs/observability/prometheus-retention.md](docs/observability/prometheus-retention.md) for the `remote_write` template and volume durability notes.

Boot time on a warm Docker is ~30s (cold first build is much longer due to npm install). If the dashboard waits forever for `server: healthy`, check `docker compose logs server` — the most common cause is missing/invalid `OZ_FACILITATOR_API_KEY` or `AGENT_SECRET_KEY` in `.env`.

See [docs/observability/health-checks.md](docs/observability/health-checks.md) for the `/health` and `/ready` response schemas and what each dependency check means.

For local Grafana — which dashboards are pre-provisioned, which `prom-client` metric each panel shows, and how to add a dashboard/panel without committing experimental JSON — see [docs/LOCAL-MONITORING.md](docs/LOCAL-MONITORING.md).

---

## API Documentation

The OpenAPI 3.1 spec is rendered as an interactive reference by the unified server:

| What | Local | Production |
|------|-------|------------|
| Interactive reference | <http://localhost:3000/docs> | <https://api.careguard.xyz/docs> |
| Raw spec | <http://localhost:3000/openapi.yml> | <https://api.careguard.xyz/openapi.yml> |

The spec is generated (`npm run gen-openapi`), never hand-edited, and validated in
CI (`npm run validate:openapi`). See [docs/api/README.md](docs/api/README.md) for the
hosting setup, CI validation, and how the x402 `X-PAYMENT` auth scheme works.

---

## Running Tests

```bash
# Install dependencies (if not already done)
npm install --legacy-peer-deps

# Run all tests (root backend + dashboard)
npm run test:all

# Watch mode
npm run test:watch

# Run tests with coverage
npm test -- --coverage
```

Tests are organized in two workspaces:

- **Root workspace** – backend tests for `agent/`, `services/`, `shared/`, `scripts/` (Node environment)
- **Dashboard workspace** – frontend tests for `dashboard/src/` (jsdom environment via `dashboard/vitest.config.ts`)

Shared test helpers (environment scrubber, fetch mock, Horizon mock) live in `tests/setup.ts`.

> **Branch protection:** The `main` branch requires the CI check (`ci`) to pass before merging. Ensure all typecheck, lint, and test steps are green on your PR.

For provider development, run `node --import tsx scripts/test-pricing-providers.ts --list`
to print registered provider names and configuration without making network calls.

---

## Tech Stack

| Component | Technology | Package |
|-----------|-----------|---------|
| AI Agent | Any OpenAI-compatible LLM (Groq, OpenRouter, OpenAI) | `openai` |
| x402 Server | Express + OZ Facilitator on Stellar | `@x402/express`, `@x402/stellar` |
| x402 Client | Auto 402-handling fetch wrapper | `@x402/fetch` |
| MPP Server | Express + Stellar charge mode | `@stellar/mpp`, `mppx` |
| MPP Client | Auto 402-handling fetch | `@stellar/mpp`, `mppx` |
| Bill Payments | Direct Stellar USDC transfers | `@stellar/stellar-sdk` v14 |
| Dashboard | Next.js + TypeScript + Tailwind | `next`, `react` |
| Persistence | JSON file storage | `fs` |

### Key Dependencies

- `@stellar/stellar-sdk` ^14.6.1 — Stellar network interaction
- `@x402/express` + `@x402/stellar` — x402 payment middleware (server-side)
- `@x402/fetch` — x402 payment client (auto 402 handling)
- `@stellar/mpp` + `mppx` — MPP charge mode (server + client)
- `openai` — OpenAI-compatible LLM client (Groq, OpenRouter, etc.)

---

## Verified Results

From real end-to-end test on Stellar testnet:

| Metric | Value |
|--------|-------|
| Medication savings found | **$69.76/month** ($837/year) |
| Billing errors caught | **$1,195** (47.8% of bill) |
| Agent x402 API cost | **$0.030** |
| Agent wallet USDC spent | **$7.53** (medications + bills + API fees) |
| Tool calls (autonomous) | **17** per full task |
| Stellar transactions | All verifiable on [stellar.expert](https://stellar.expert/explorer/testnet) |

**Cost breakdown:** 10 price queries @ $0.002 = $0.02, 1 drug interaction check @ $0.001 = $0.001, 1 bill audit @ $0.01 = $0.01. Total: $0.030 in autonomous AI agent operational costs.

For detailed cost analysis, per-operation breakdown, and cost estimation worksheets, see [Cost Estimation Guide](docs/cost-estimation.md).

---

## Project Structure

```
careguard/
├── agent/
│   ├── server.ts          # AI agent with LLM tool-use + REST API
│   └── tools.ts           # 7 tools: x402 client, MPP client, Stellar transfers, policy engine
├── services/
│   ├── pharmacy-api/      # x402-protected medication price comparison
│   ├── bill-audit-api/    # x402-protected medical bill auditing (CPT code analysis)
│   ├── drug-interaction-api/ # x402-protected drug interaction checking
│   └── pharmacy-payment/  # MPP Charge payment receiver for medication orders
├── dashboard/             # Next.js caregiver dashboard
│   └── src/app/page.tsx   # Overview, Medications, Bills, Policy, Activity tabs
├── shared/
│   └── types.ts           # Shared TypeScript types
├── scripts/
│   └── setup-wallets.ts   # Testnet wallet creation + USDC trustlines
├── data/                  # Local working directory (see note below)
├── .env.example           # Environment variable template
├── QUICKSTART.md          # Setup guide
```

---

## Why CareGuard

### Application of Technology
Uses x402 (per-query API payments) + MPP Charge (medication orders) + direct Stellar USDC transfers (bill payments) + spending policy engine — each payment protocol in its appropriate context.

### Business Value
63M caregivers, $7,200/yr out of pocket, $220B medical debt, 80% of bills have errors. CareGuard saves Rosa $2,320 in year one for $0.03 in API costs.

---

## Market Context

| Metric | Value | Source |
|--------|-------|--------|
| American caregivers | 63 million | AARP 2025 |
| Caregiver OOP spending | $7,200/year | AARP |
| Medical bills with errors | 80% | Orbdoc/Aptarro |
| US medical debt | $220 billion | Peterson-KFF |
| Medication non-adherence cost | $100-300B/year | CDC |
| Caregiver app market | $8.4B → $56.9B by 2032 | Wise Guy Reports |
| Hospital price transparency | Rules took effect April 1, 2026 | CMS |


---

## License

MIT
