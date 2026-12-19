# Prometheus Retention and Remote-Write Strategy

> **Change log (2026-07-24):** Retention was raised from 7 to 35 days to cover
> the 30-day SLO windows with five days of slack.
>
> **Change log (2026-12-19):** Retention is now overridable through
> `PROMETHEUS_RETENTION_TIME` in `.env`, and `docker/prometheus/prometheus.yml`
> includes a ready-to-uncomment `remote_write` block for long-term storage.

## Current configuration

Prometheus runs as a single container via `docker-compose.yml` (`prometheus` service):

```yaml
command:
  - "--config.file=/etc/prometheus/prometheus.yml"
  - "--storage.tsdb.retention.time=${PROMETHEUS_RETENTION_TIME:-35d}"
volumes:
  - ./docker/prometheus/prometheus.yml:/etc/prometheus/prometheus.yml:ro
  - prometheus-data:/prometheus
```

- **Retention default: 35 days**, used when `PROMETHEUS_RETENTION_TIME` is not set
  (raised from the previous `7d` default to cover the 30-day SLO windows below with
  slack, see "Alignment with SLO windows"). The value is documented in `.env.example`.
- **Override for production:** set `PROMETHEUS_RETENTION_TIME` in `.env` (for example
  `180d` on a long-lived host with disk headroom). The 35d dev default is deliberate:
  it is the smallest window that still holds a full 30-day SLO window, so local disks
  do not fill with raw 5s-resolution samples.
- **Storage:** local TSDB on the named Docker volume `prometheus-data`. No remote-write
  target is enabled by default, but [`docker/prometheus/prometheus.yml`](../../docker/prometheus/prometheus.yml)
  now has a commented `remote_write` block ready for Grafana Cloud, Mimir, Thanos receive,
  VictoriaMetrics, or any Prometheus-compatible endpoint.
- Scrape/evaluation interval is 5s (`docker/prometheus/prometheus.yml`), so retention
  covers a meaningful amount of raw-resolution data, not just a few samples.
- **Durability expectations:** `prometheus-data` survives container restarts and
  `docker compose down`, but not `docker compose down -v` and not host loss. Treat local
  TSDB as dev/single-host history. For metrics that must outlive the host, enable
  `remote_write` or snapshot the volume.

## Data-loss implication

`prometheus-data` is a named Docker volume. Running `docker compose down -v` removes
named volumes along with the containers, which **deletes all metrics history**,
including anything within the 35-day retention window. A plain `docker compose down`
(no `-v`) or `docker compose restart prometheus` does not touch the volume and is safe.

This means:
- Any SLO/error-budget calculation that needs history older than 35 days, or that
  spans a `down -v`, has no data to work from.
- There is currently no backup of `prometheus-data` — see the note in
  [dashboard-guide.md](./dashboard-guide.md) about Grafana provisioning being
  code-defined (dashboards survive volume loss); Prometheus's raw metrics do not have
  an equivalent code-defined backing store.

## Remote-write / long-term storage options considered

| Option | Trade-off |
|---|---|
| Increase local `--storage.tsdb.retention.time` (e.g. beyond 35d) | Simplest change, no new infra, but still lost entirely on `down -v`; disk usage on the compose host grows with retention × cardinality. |
| Remote-write to a managed backend (Grafana Cloud, Thanos, Mimir, VictoriaMetrics) | Survives volume loss, enables retention far beyond 35d, but adds an external dependency, network egress, and (for hosted options) cost. |
| Periodic snapshot/backup of the `prometheus-data` volume | Cheap to add (`docker run --rm -v prometheus-data:/data ... tar`), keeps data local, but requires a backup schedule and restore process that doesn't exist today. |

## Chosen strategy (interim)

**Interim accepted approach:** use a local retention window that covers the SLO
measurement windows and rely on volume durability for dev; keep a ready remote-write
path for production once there is a long-term store to point at.

Concretely:
- Retention defaults to **`35d`** so the 30-day SLO windows defined in [slo.md](./slo.md)
  have a full window of history plus slack, even across a mid-window Prometheus restart.
  Set `PROMETHEUS_RETENTION_TIME` in `.env` to extend it on production hosts.
- `docker compose down -v` remains destructive by design (it's the documented way to
  reset local dev state) — operators must avoid it on any host being used to track
  real error-budget burn, and this doc is the reference for why.
- Remote-write is **commented out by default**. To enable it, edit a local copy or the
  deployed config at `docker/prometheus/prometheus.yml`: uncomment `remote_write`,
  set `url`, and supply auth through a local `password_file` or bearer token file that
  is never committed. Validate with `promtool check config docker/prometheus/prometheus.yml`.
  Once remote-write is confirmed working, local retention can usually be lowered (for
  example to `7d`) since long-term history lives in the remote store.

### Enabling remote-write

1. Create a credentials file outside git, for example
   `docker/prometheus/remote-write-password` (add it to `.gitignore`), or use your
   provider's token file.
2. Uncomment the `remote_write` block in `docker/prometheus/prometheus.yml`, set `url`
   and the `basic_auth` values, and mount the password file read-only into the
   `prometheus` service in `docker-compose.yml` (for example
   `./docker/prometheus/remote-write-password:/etc/prometheus/remote-write-password:ro`).
3. Restart Prometheus: `docker compose restart prometheus`. Check the remote-write
   queue under Status → Runtime & Build Information or Prometheus logs.
4. Keep `PROMETHEUS_RETENTION_TIME` at 35d or lower for local history once the remote
   store holds the long-term series.

## Alignment with SLO windows

All SLOs in [slo.md](./slo.md) use a 30-day rolling window. A 35-day local retention
gives each SLO a full window of history at all times, including right after a
Prometheus container restart (which does not clear the volume, only `down -v` does).

## Follow-up

When a backend is chosen, record it here, uncomment and configure the `remote_write`
block in `docker/prometheus/prometheus.yml`, and review local retention. Also consider
a scheduled snapshot of `prometheus-data` for hosts that cannot use remote-write.
