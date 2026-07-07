# Apigee → Claude on Vertex AI — Enterprise Validation & Load Test

An independent, **production-grade validation and load test** of the Apigee LLM
token-quota architecture for **Claude Code** at enterprise scale — evaluating whether
a single Apigee X gateway can safely serve **~2,000 developers** routing through it to
**Claude on Vertex AI**, with correct per-user token-quota enforcement and negligible
latency overhead.

> Architecture under test is based on the open-source sample
> **[sidkwon/apigee-llm-token-quota](https://github.com/sidkwon/apigee-llm-token-quota)**.
> This repo contains the *validation work* (reports, load-test harness, and our net
> changes) — not a fork of the upstream sample.

> 🇰🇷 한국어 보고서: **[deliverables/VALIDATION-REPORT-KO.md](deliverables/VALIDATION-REPORT-KO.md)**
> 🇬🇧 English report: **[deliverables/VALIDATION-REPORT.md](deliverables/VALIDATION-REPORT.md)**

---

## What this is

`Claude Code CLI → Apigee X (token-quota proxy) → Claude on Vertex AI (global endpoint)`

The Apigee proxy enforces a **per-user (per-email) LLM token quota** using a single
shared API key, so hundreds/thousands of developers can share one key while each is
metered and throttled independently. This project answers three questions with data:

1. **Does it work?** — Are the advertised features (per-user quota, two-stage
   enforcement, OAuth validation, SSE streaming, billing labels) actually correct?
2. **Is it fast?** — What latency does the proxy add on the streaming hot path?
3. **Does it scale to ~2,000 developers?** — Which layer bottlenecks first under load,
   and does per-user quota isolation hold at 2,000 distinct identities?

---

## Architecture under test

```mermaid
flowchart LR
    A["Claude Code CLI"] --> B["Cloud DNS"]
    B --> C["External HTTPS LB (Google-managed SSL)"]
    C --> D["PSC NEG"]
    D --> E["Apigee X — token-quota proxy"]
    E --> F["Vertex AI — Claude (location=global)"]
    F -->|"SSE stream"| E
    E -->|"per-email token quota + billing labels"| A
```

---

## Key findings

| # | Finding | Verdict |
|---|---------|---------|
| 1 | **Proxy latency overhead is negligible** — ~+2 ms TTFT p50 at low load, ~+19 ms at 100 rps. TPOT unchanged. | ✅ Positive |
| 2 | **Per-user token quota enforcement works** — one user hitting their limit returns `429` at the edge without affecting others; no backend overload. | ✅ Positive |
| 3 | **~2,000-developer capacity** — sustained **100 rps** (5× the conservative 2,000-dev peak of ~20 rps) with **12,006 requests, 100 % success, 0 errors**. Neither Apigee infra nor Vertex quota bottlenecked within the tested range. | ✅ Positive |
| 4 | **Per-user quota isolation at scale** — a 2,000-distinct-identity run produced **2,000 / 2,000 independent quota buckets** (verified in Cloud Logging, zero bucket collapse). | ✅ Positive |
| 5 | **Mid-stream SSE disconnect charges 0 tokens** — a dropped stream is billed by Vertex but debits nothing in Apigee (`total_tokens=0`). Cost-exposure gap to fix before GA. | ⚠️ Critical gap |
| 6 | **Bug found & fixed** — `EV-ExtractTokenInfo` returned HTTP 500 for tokens without an `email` claim; fixed with `IgnoreUnresolvedVariables` + a default-email fallback policy. | 🔧 Fixed |

**Overall:** *conditionally production-grade* — the architecture comfortably handles the
~2,000-developer target at tested intensities; the mid-stream token-accounting gap and
Vertex Provisioned-Throughput (GSU) sizing are the main items before high-scale GA.

---

## Repository structure

```
.
├── README.md                        ← this file
└── deliverables/
    ├── VALIDATION-REPORT.md         ← full validation report (English)
    ├── VALIDATION-REPORT-KO.md      ← 전체 검증 보고서 (한국어)
    ├── load-test/                   ← k6 (xk6-sse) load-test harness + sanitized results
    │   ├── loadtest.js              ← baseline/Phase-C script (TTFT/TPOT, body-based error taxonomy)
    │   ├── loadtest-phase2.js       ← 2,000-identity per-user-quota test
    │   ├── token-server.py          ← dynamic GCP OAuth (ADC) token minter
    │   ├── mock-sse-server.py       ← loopback client-calibration server
    │   ├── client-telemetry.sh      ← load-gen saturation guard
    │   ├── capture-server-metrics.sh← server-side (Apigee/LB/Vertex) log capture
    │   └── *-summary.json / *.log   ← sanitized k6 run results
    └── apigee-changes/              ← our net changes vs. the upstream sample (sanitized)
        ├── terraform/               ← IaC adapted to reuse an existing Apigee org/instance
        ├── apiproxy/                ← the EV-ExtractTokenInfo fix + default-email fallback
        └── README.md                ← what changed and why
```

---

## Methodology (hardened)

The load test was designed to produce *defensible* numbers, not just green checkmarks:

- **Client calibration first** — a loopback self-test proves the load generator is not
  the bottleneck before any server number is trusted.
- **Body-based error taxonomy** — every response is classified by body/headers, not just
  status code, to distinguish **Apigee** `429 (QuotaViolation)` from **Vertex**
  `429 (RESOURCE_EXHAUSTED)` from `5xx`/timeout/connection-reset.
- **Direct-to-Vertex baseline** — establishes the Vertex ceiling independently so any
  Apigee-path failure can be attributed to the correct layer.
- **Server-side observability** — verdicts cite Apigee proxy logs, LB failure classes,
  and Vertex quota errors, not just client-side counters.
- **Open-ended ramp + steady-state repeats** — push until failure, then repeat the
  realistic peak for variance.
- **True TTFT/TPOT** — measured from real SSE chunk arrival via a custom `k6` build with
  the `xk6-sse` extension (stock `k6` cannot measure first-token latency on streams).

---

## Reproducing

The load-test harness and our infrastructure changes are under `deliverables/`. High level:

1. Provision the Apigee front door (see `deliverables/apigee-changes/terraform/`) and
   deploy the proxy onto an existing Apigee org/instance.
2. Start the token minter: `python3 deliverables/load-test/token-server.py`.
3. Run the load tests with the custom `k6-sse` binary (see the report's *Reproduction*
   section for exact commands and env vars).

> All commands and configs use `<PLACEHOLDER>` identifiers — set your own project,
> hostname, and keys.

---

## Security & redaction

This repository is sanitized for public release: **all** real project IDs, hostnames,
resource names, IPs, service accounts, emails, API keys, and OAuth tokens are replaced
with `<PLACEHOLDER>` values. Live credentials used during testing were revoked. Internal
state (raw logs, Terraform state, original un-redacted files) is **not** published.

---

## Credits

- Upstream architecture & sample: **[sidkwon/apigee-llm-token-quota](https://github.com/sidkwon/apigee-llm-token-quota)**
- Load generation: [k6](https://k6.io) + [xk6-sse](https://github.com/phymbert/xk6-sse)
- Backend model platform: Anthropic **Claude on Google Cloud Vertex AI**

*This repository contains validation/benchmark findings only. Refer to the upstream
project and Google Cloud / Anthropic documentation for the architecture itself.*
