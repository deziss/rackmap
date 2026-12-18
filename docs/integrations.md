# 🤖 Automation & API keys

The Ansible inventory script, Prometheus scrape config and Grafana dashboard live in
[`contrib/`](../contrib/README.md).

RackMap is meant to be the source of truth for your fleet, so machine clients are
first-class. Create an **API key** under **Security → API Keys** and use it as a
bearer token:

```bash
curl -H "Authorization: Bearer sk_..." https://rackmap.example.com/api/v1/servers
```

Keys carry a **role ceiling** (`scopeRole`) and an optional expiry. A key can never
exceed the role of whoever created it, and it is capped again at request time
against the owner's *current* role — so demoting or banning a user immediately
demotes their keys. Keys default to `viewer`; mint the least privilege that works.

```bash
# A read-only key that expires in 90 days
curl -X POST https://rackmap.example.com/api/v1/api-keys \
  -H "Content-Type: application/json" \
  -H "Cookie: better-auth.session_token=<your session>" \
  -d '{"name":"ansible","scopeRole":"viewer","expiresInDays":90}'
```

The raw key is returned **once**.

## Ansible dynamic inventory

[`contrib/rackmap-inventory.py`](../contrib/rackmap-inventory.py) turns your RackMap
inventory into an Ansible one, so you stop maintaining the fleet in two places:

```bash
export RACKMAP_URL=https://rackmap.example.com
export RACKMAP_API_KEY=sk_...
ansible -i contrib/rackmap-inventory.py gpu -m ping
```

Hosts are grouped by environment, cloud provider, location, server type, owning
team, tag, probe status, and whether they have GPUs. See [contrib/README.md](../contrib/README.md).

## Prometheus

`GET /api/v1/metrics` exposes fleet state in the Prometheus text format. RackMap
deliberately does not store a time series of its own — Prometheus does that job
better than an inventory database would. The single exception is GPU sample
history, because idle detection and cost are windowed questions with no answer
from a snapshot; it is pruned on `GPU_SAMPLE_RETENTION_DAYS` so it stays a buffer
rather than becoming a TSDB.

```yaml
scrape_configs:
  - job_name: rackmap
    metrics_path: /api/v1/metrics
    scheme: https
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/rackmap.key
    static_configs:
      - targets: ["rackmap.example.com"]
```

Exports server/service/certificate counts by status, per-host up/down and probe
latency, probe staleness (a rising `rackmap_server_last_probe_age_seconds` means
the scheduler has stopped), GPU counts, days remaining on every tracked
certificate, heartbeats, runbook runs, alert deliveries, pending/security
updates, reboot-required hosts, open drift events, and active access grants.

**Service discovery.** `GET /api/v1/prometheus/sd` returns `http_sd_configs`
targets for every server (default port `PROMETHEUS_SD_DEFAULT_PORT`, 9100 for
node_exporter) with `rackmap_*` labels, filterable by environment, location, tag,
or status. Both endpoints accept a viewer-scoped API key as a Bearer token.
`contrib/prometheus/prometheus.yml` has a ready scrape config and
`contrib/grafana/rackmap-fleet.json` an importable dashboard.
