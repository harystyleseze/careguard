# ADR-0002: Payment Protocols Across API Queries, Medication Orders, and Bill Settlement

- **Status:** Accepted
- **Date:** 2026-12-21
- **Relates to:** [#738](https://github.com/harystyleseze/careguard/issues/738)

## Context

CareGuard executes USDC payments on Stellar across three distinct product flows with very different latency, receipt, counterparty, and policy requirements:

1. **Per-query API monetization** — The AI agent pays sub-cent fees ($0.001–$0.01 USDC) to internal/partner HTTP endpoints (`GET /pharmacy/compare`, `POST /bill/audit`, `POST /interactions/check`) during reasoning loops.
2. **E-commerce medication orders** — The AI agent pays a pharmacy payment receiver (`POST /pharmacy/order`) for prescription refills and receives an order confirmation + payment receipt tied to a stateful order lifecycle.
3. **Medical bill settlement** — The AI agent settles larger, caregiver-governed healthcare provider invoices (tens to thousands of USDC) directly to a provider's Stellar public key (`BILL_PROVIDER_PUBLIC_KEY`), subject to spending policy caps, optional multi-signature co-signing, and fee-bump resilience.

Using a single payment protocol for every flow would force either unnecessary coordinator overhead on simple provider payouts or excessive on-chain ceremony for sub-cent API queries. This ADR records why CareGuard uses three distinct payment integrations rather than standardizing on one.

## Decision

Keep all three payment protocols, each scoped to the context that matches its settlement, state, and cost model:

| Protocol                         | Use Case                                                                                                                            | Code Module(s)                                                                                                                                                                                                                                                          | Cost Model                                                                                                                                                                 |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **x402**                         | Per-query API calls (pharmacy price comparison at $0.002/query, bill audit at $0.01/audit, drug interaction checks at $0.001/check) | Server: `shared/x402-middleware.ts` (`applyX402Middleware`), `services/pharmacy-api/server.ts`, `services/bill-audit-api/server.ts`, `services/drug-interaction-api/server.ts`<br>Client: `agent/tools.ts` (`wrapFetchWithPayment`, `x402Client`, `ExactStellarScheme`) | Sub-cent per HTTP request settled in USDC via OpenZeppelin Channels facilitator; gas/submission handled through the facilitator flow rather than custom client retry loops |
| **MPP Charge**                   | Medication orders with stateful challenge/receipt and order persistence                                                             | Server: `services/pharmacy-payment/server.ts` (`Mppx.create`, `stellar.charge`, `Store.fileSystem`)<br>Client: `agent/mpp-client.ts` (`createMppClient`), `agent/tools.ts` (`payForMedication` -> `executeMedicationPayment`)                                           | Per-order USDC payment via HTTP `402` challenge (`X-Payment-Challenge` / `Payment-Receipt`), plus Stellar network fee for server-broadcasted settlement                    |
| **Direct Stellar USDC Transfer** | Direct medical bill payments to healthcare providers                                                                                | `agent/tools.ts` (`payBill`, `executeBillPayment`, `submitTransactionWithFeeBump`, `submitTransactionWithRetry`), `shared/stellar-fee.ts` (`getTargetFee`), `shared/multisig.ts`                                                                                        | Exact invoice amount in USDC + dynamic Stellar stroop fee (`getTargetFee` p90 / fee-bump budget up to `MAX_FEE_STROOPS`), with zero third-party facilitator fee            |

## Rejected Alternatives

### 1. Standardize Everything on MPP Charge (`All-MPP`)

- **Why rejected:**
  - **API micro-queries:** Running stateful HTTP 402 challenges backed by `Store.fileSystem` (`data/mpp-store.json`) and full order-record locking for every $0.001–$0.01 read/audit call adds unnecessary disk I/O, challenge-store churn, and coupling to a single payment receiver model when x402 already provides declarative route-level pricing (`paymentMiddlewareFromConfig`).
  - **Direct medical bills:** Medical bill recipients (hospitals, clinics) are modeled as raw Stellar destination accounts (`BILL_PROVIDER_PUBLIC_KEY`) rather than MPP-enabled HTTP merchants. Forcing bill settlement through an MPP merchant endpoint would require every external provider to run an MPP server and breaks direct multi-sig envelope signing (`shared/multisig.ts`).

### 2. Standardize Everything on Direct Stellar Transfers (`All-Direct-Transfer`)

- **Why rejected:**
  - **API micro-queries & pharmacy orders:** Direct Horizon submissions lack standardized HTTP `402 Payment Required` negotiation (`PAYMENT-RESPONSE` / `Payment-Receipt` headers). Every paid API endpoint would have to invent custom pre-payment proof headers, track replayable transaction hashes manually, and wait on Horizon indexing before serving a $0.002 query.
  - **Per-keypair sequence contention:** `agent/tools.ts` serializes direct Horizon submissions per `agentKeypair` (`getSubmissionMutex`) to prevent `tx_bad_seq` collisions. Routing high-frequency API queries through the same Horizon submission mutex would bottleneck concurrent tool calls.

### 3. Standardize Everything on x402 (`All-x402`)

- **Why rejected:**
  - **Medication orders:** `services/pharmacy-payment/server.ts` requires an explicit two-step challenge store (`data/mpp-store.json`) and atomic order persistence (`data/orders.json` via `proper-lockfile`) bound to the payment authorization lifecycle (`result.withReceipt(...)`).
  - **Medical bills:** Larger provider payouts require local multi-sig transaction envelope construction (`TransactionBuilder` + `toXDR()` in `payBill`), custom `MEMO_TEXT` validation, dynamic fee-bump control, and independence from third-party facilitator availability so bills can settle directly against Horizon.

## Operational Coupling Added by Each Protocol

| Protocol                         | Operational & Runtime Coupling                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **x402**                         | **OpenZeppelin Facilitator dependency:** Requires `OZ_FACILITATOR_API_KEY` (mandatory at boot when `STELLAR_NETWORK=public`) and reachability to `X402_FACILITATOR_URL` (default `https://channels.openzeppelin.com/x402/testnet`). `shared/x402-middleware.ts` runs in **fail-closed** mode: startup sync rejection exits the process (`handleX402UnhandledRejection`), and periodic `checkFacilitatorHealth` failures flip `createX402HealthGate` to return HTTP `503` on protected routes. |
| **MPP Charge**                   | **MPP signer & challenge store persistence:** Requires `MPP_SECRET_KEY` and `PHARMACY_1_PUBLIC_KEY` in `services/pharmacy-payment/server.ts`, plus writable local storage for `data/mpp-store.json` (in-flight challenge state across restarts) and `data/orders.json` (`proper-lockfile` atomic writes). Client payments use `agent/mpp-client.ts` (`Mppx.create` + `stellarCharge`) signed with `AGENT_SECRET_KEY`.                                                                         |
| **Direct Stellar USDC Transfer** | **Direct Horizon submit path:** Couples `agent/tools.ts` directly to `HORIZON_URL`, `AGENT_SECRET_KEY`, `BILL_PROVIDER_PUBLIC_KEY`, and network-matched `USDC_ISSUER`. Requires a per-signer submission mutex (`getSubmissionMutex`), `horizonServer.feeStats()` lookups (`shared/stellar-fee.ts`), `tx_bad_seq` / `tx_too_late` rebuild loops (`submitTransactionWithRetry`), and a bounded fee-bump retry budget (`FEE_BUMP_BUDGET_MS`).                                                    |

## Consequences

### Positive

- Each payment surface uses a protocol calibrated to its transaction size, latency budget, and counterparty model.
- API providers use declarative per-route pricing without maintaining order databases; pharmacy orders get durable challenge/receipt state; medical bills retain direct on-chain custody, multi-sig support, and fee control.
- Failure modes are isolated: an OZ facilitator outage degrades x402 API queries (`503`) without blocking direct Horizon bill payments.

### Negative

- The repository maintains three Stellar payment SDK stacks (`@x402/*`, `@stellar/mpp` + `mppx`, and `@stellar/stellar-sdk` direct Horizon submission) and three corresponding environment/runbook surfaces (`OZ_FACILITATOR_API_KEY`, `MPP_SECRET_KEY`, `BILL_PROVIDER_PUBLIC_KEY`).
- Contributors must understand which protocol owns which route/tool when debugging payment failures or updating dependencies (tracked in `.github/workflows/sensitive-deps.yml`).

## Compliance

- New per-query paid HTTP endpoints must use `applyX402Middleware` from `shared/x402-middleware.ts`.
- New pharmacy order payment flows must go through `agent/mpp-client.ts` and `services/pharmacy-payment/server.ts`.
- Direct provider payouts must use the serialized Horizon submission path (`submitTransactionWithFeeBump`) and spending-policy/multi-sig checks in `agent/tools.ts`.
