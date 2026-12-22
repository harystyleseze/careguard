# ADR 0001: JSON File Storage Over Database

## Status

Accepted

## Context

CareGuard was originally built within a hackathon scope as a single-node unified server targeting Stellar testnet (`render.yaml`, `server.ts`). During early iteration, contributors needed zero-setup local persistence without provisioning, migrating, or operating an external database service (such as PostgreSQL or managed Redis) just to run the agent or tests.

At the same time, CareGuard needed durable local state across restarts for spending limits, pharmacy orders, caregiver policies, medication adherence tracking, agent pause flags, and a tamper-evident audit trail.

## Decision

CareGuard persists core agent and payment runtime state as JSON and append-only JSONL files under `data/` (and per-recipient directories under `data/recipients/<recipientId>/`) rather than requiring a relational database server.

### File-Backed Stores and Owning Modules

| Store / Path                                                                                                | Format                                         | Owning Module(s)                                                                                 | Purpose                                                                                           |
| ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `data/spending.json` & `data/recipients/<id>/spending.json`, `transactions.jsonl`, `spending.snapshot.json` | JSON + append-only JSONL + compacted snapshot  | `agent/tools.ts`, `agent/spending-persistence.ts`, `agent/recipient-paths.ts`, `shared/paths.ts` | Per-recipient spending totals, transaction log, and 100-tx snapshot compaction                    |
| `data/orders.json` & `data/recipients/<id>/orders.json`                                                     | JSON array                                     | `services/pharmacy-payment/server.ts`, `agent/tools.ts`, `shared/paths.ts`                       | Pharmacy medication order history (`loadOrders` / `saveOrder` with `proper-lockfile`)             |
| `data/policy.json` & `data/recipients/<id>/policy.json`                                                     | JSON object                                    | `agent/tools.ts`, `agent/recipient-paths.ts`, `shared/paths.ts`                                  | Caregiver spending policy limits, category budgets, and approval thresholds                       |
| `data/audit.log.jsonl` (+ rotated `.1`–`.12` archives)                                                      | Append-only JSONL (SHA-256 hash-chained)       | `shared/audit-log.ts`, `shared/paths.ts`                                                         | Tamper-evident security, policy, and operational audit log (`appendAuditEntry`, `verifyAuditLog`) |
| `data/adherence.jsonl`                                                                                      | Append-only JSONL (rewritten on status change) | `shared/adherence.ts`                                                                            | Medication adherence reminders, confirmations, skips, and flags                                   |
| `data/agent-state.json`                                                                                     | JSON object + module-level state               | `shared/agent-state.ts`                                                                          | Persisted pause flag, reason, and timestamp (`getAgentState`, `pauseAgent`, `resumeAgent`)        |
| `data/mpp-store.json`                                                                                       | JSON key-value file                            | `services/pharmacy-payment/server.ts`                                                            | In-flight MPP payment challenge state via `Store.fileSystem(path)`                                |

> **Note:** Newer relational lookup tables (`services/pharmacy-api/db.ts` and `services/care-recipients/db.ts`) subsequently adopted Node's built-in `node:sqlite` (`DatabaseSync`), while the core agent/audit/order stores above remain file-backed. See [ADR 010](./010-standardize-storage-layer.md) for the plan to unify these behind a common interface.

All paths under `data/` are excluded from version control via `.gitignore` and CI (`pr-meta.yml`) because they hold PII/PHI-adjacent financial and medical records (see [ADR 002](./002-pii-in-persistence.md) and [`docs/data/retention.md`](../data/retention.md)).

## Consequences

### Positive

- **Zero external infrastructure:** Contributors and single-node deployments (`npm start`) need no database daemon, connection pool, or migration runner.
- **Human-inspectable state:** Spending, policies, orders, and JSONL logs can be inspected directly with standard CLI tools (`cat`, `jq`) during testnet debugging.
- **Fast initial delivery:** Kept hackathon scope focused on Stellar x402/MPP payment flows and policy enforcement.

### Negative

- **Non-atomic writes:** Cross-file updates (for example, recording a payment in spending state, orders, adherence, and the audit log) are not wrapped in a multi-entity transaction. Even within single-file paths, append operations (`appendTransactionToLog`, `appendAdherenceRecord`) and fallback overwrites (such as `rewriteAdherenceFile` falling back to direct `writeFile` if `rename` fails) are vulnerable to partial writes on crash or disk pressure.
- **Read-modify-write races:** File-level locks (`proper-lockfile` in `shared/audit-log.ts` and `services/pharmacy-payment/server.ts`) and in-process `AsyncMutex` instances (`shared/adherence.ts`, `agent/tools.ts`) do not provide ACID isolation across separate processes or containers. Hard process kills can leave stale `.lock` directories (requiring `npm run clear:stale-locks`), and any unlocked read-modify-write sequence risks lost updates under concurrent callers.
- **Loss of module-level state on restart:** Module-level state—such as the in-memory `paused` / `pausedReason` / `pausedAt` variables in `shared/agent-state.ts` (when disk persistence fails or in-memory fallbacks are used), the in-process `Map` cache in `shared/redis.ts` when `REDIS_URL` is unset, and the 24-hour TTL cache in `shared/pricing-sources.ts`—is lost on process restart and diverges across multiple processes.
- **No query layer:** Filtering, sorting, and pagination (such as `auditRouter` in `shared/audit-log.ts` and `readAdherenceRecords` in `shared/adherence.ts`) require full `O(n)` file reads and in-memory scans.
- **No built-in encryption at rest or automated retention:** Files are stored as plaintext JSON/JSONL on the host filesystem, relying on host disk encryption and manual erasure procedures ([`docs/data/retention.md`](../data/retention.md)).

## Revisit Triggers & Migration Path

This decision **must be revisited** when any of the following conditions apply:

1. **Mainnet deployment (`STELLAR_NETWORK=public`):** Real financial value and HIPAA/GDPR obligations require ACID transactions, access controls, and encryption at rest.
2. **Multi-recipient scale:** Increasing recipient counts and transaction history sizes make `O(n)` JSON/JSONL full scans and per-file locking bottlenecks unacceptable.
3. **Horizontal scaling / High Availability (HA):** Running multiple replicas behind a load balancer breaks local filesystem state, `AsyncMutex` serialization, and process-local module variables.

### Related Migration Items

- **[ADR 002: PII-Sensitive Data in Local Persistence](./002-pii-in-persistence.md)** — Documents the PII/PHI risks of `data/` and the planned SQLite migration path (Issue `#111`).
- **[ADR 010: Standardize Storage-Layer Conventions Between JSONL and SQLite Services](./010-standardize-storage-layer.md)** — Defines the `StorageAdapter<T>` abstraction spanning `JsonlAdapter`, `SqliteAdapter`, and `JsonFileAdapter` (Issue `#1447`).
- **[RFC 1444: Replace `shared/agent-state.ts` module-level pause flags with a Redis-backed store](../rfc/1444-redis-agent-state.md)** — Addresses multi-replica pause-state consistency and fail-closed Redis fallback (Issue `#1444`).
- **[Data Storage Convention](../data/storage.md)** & **[Data Retention Policy](../data/retention.md)** — Operational layout, sensitive-file controls, and backup/erasure procedures.
