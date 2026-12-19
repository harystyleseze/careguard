# CareGuard Runbooks

Operational runbooks for on-call engineers. Each runbook follows the template:
**Symptom → Impact → Diagnosis → Mitigation → Remediation → Post-mortem template**

---

## Index

Grouped by area. Keep this table complete: `npm run check:runbook-index` fails CI when a
runbook is missing from the index (or an indexed link points at a file that no longer exists).

### Secrets & credentials

| Runbook | Summary |
|---------|---------|
| [rotate-secrets.md](rotate-secrets.md) | Quarterly and emergency rotation of all secrets (agent wallet, OZ API key, LLM key, MPP secret) |
| [leaked-secret.md](leaked-secret.md) | Secret committed or exposed — revoke, rotate, invalidate keys, and move funds off a compromised wallet |
| [rotate-agent-api-key.md](rotate-agent-api-key.md) | Zero-downtime three-phase rotation of `AGENT_API_KEY` for `/agent/*` endpoints (dual keys → switch → revoke) |
| [rotate-agent-key.md](rotate-agent-key.md) | Zero-downtime SIGHUP rotation of the `AGENT_SECRET_KEY` Stellar signer used for x402/MPP payments |
| [rotate-render-secrets.md](rotate-render-secrets.md) | Updating `sync: false` secrets in Render and reloading running processes with SIGHUP so new values are picked up |
| [webhook-secret-rotation.md](webhook-secret-rotation.md) | Rotating the `WEBHOOK_SECRET` HMAC key that authenticates inbound Stellar deposit webhooks |

### Payments & networks

| Runbook | Summary |
|---------|---------|
| [wallet-low.md](wallet-low.md) | Agent auto-paused due to low USDC or XLM balance — how to fund and resume |
| [oz-facilitator-outage.md](oz-facilitator-outage.md) | OZ facilitator unreachable — recognise, communicate, fail-open vs fail-closed decision |
| [x402-facilitator-down.md](x402-facilitator-down.md) | x402 facilitator sync failure at boot or outage after boot — 503 fail-closed behaviour and recovery |

### Service degradation

| Runbook | Summary |
|---------|---------|
| [llm-rate-limit.md](llm-rate-limit.md) | Groq 429 / LLM provider rate-limit hit — behaviour and provider switching mid-incident |
| [dashboard-disconnected.md](dashboard-disconnected.md) | Dashboard shows "Disconnected" chip — diagnosing API connectivity issues |
| [horizon-down.md](horizon-down.md) | Stellar Horizon outage or testnet congestion — detection, in-doubt settlement verification, fee-bump tuning, recovery |
| [redis-down.md](redis-down.md) | Redis unavailable — in-process cache fallback, degraded webhook replay protection, and recovery |

### Configuration & tuning

| Runbook | Summary |
|---------|---------|
| [csp-changes.md](csp-changes.md) | Content-Security-Policy changes — how to update without breaking the dashboard |
| [rate-limit-tuning.md](rate-limit-tuning.md) | Tuning `RATE_LIMIT_*` thresholds safely — reading `ratelimit_hits_total`, telling throttling from abuse, rollout and rollback |
| [tune-audit-thresholds.md](tune-audit-thresholds.md) | Tuning bill-audit multipliers (overcharge, suggested, upcoded) and the startup validation rules they must satisfy |
| [switch-network.md](switch-network.md) | Switching the cached MPP client between Stellar `testnet` and `public` at runtime via a SIGHUP cache reset |

### Data integrity & recovery

| Runbook | Summary |
|---------|---------|
| [audit-log-tamper-detected.md](audit-log-tamper-detected.md) | Audit-log hash chain mismatch — detection with `verify-audit-log.ts`, integrity assessment, and recovery |
| [backup-restore.md](backup-restore.md) | Disaster recovery with RTO/RPO targets, backups, step-by-step restore, and integrity checks |
| [disk-full.md](disk-full.md) | Disk full / data directory exhaustion — finding large writers and recovering safely without breaking the audit-log hash chain |
| [grafana-backup.md](grafana-backup.md) | Grafana state lost after `docker compose down -v` — what's provisioned (survives) vs UI-only (doesn't), and how to export/restore dashboards |

---

## Runbook template

Use this structure when authoring a new runbook:

```markdown
# Runbook: <Title>

**Symptom**
What the on-call engineer or user observes.

**Impact**
Who is affected and how severely.

**Diagnosis**
Commands / log queries / dashboard checks to confirm root cause.

**Mitigation**
Fastest way to reduce customer impact (may not fix the root cause).

**Remediation**
Permanent fix.

**Post-mortem template**
- Date / duration:
- Root cause:
- Detection lag:
- Mitigation taken:
- Remediation:
- Action items:
```

---

## Related

- `docs/adr/` — architectural decision records
- `docs/security/` — security policies and threat model
- [`docs/observability/sentry.md`](../observability/sentry.md) — Sentry setup, redaction, and the escalation path that feeds into these runbooks
- `CONTRIBUTING.md` — how to add a new runbook
- `README.md` — project overview
