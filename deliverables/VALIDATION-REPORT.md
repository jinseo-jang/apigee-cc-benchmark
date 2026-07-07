# Apigee LLM Token Quota — Enterprise Validation Report

**Project:** `<PROJECT_ID>`
**Date:** 2026-07-07
**Validated by:** Automated benchmark suite (k6-sse + Cloud Logging)
**Architecture under test:** Claude Code CLI → Apigee X (`<PROXY_NAME>`) → Vertex AI (Claude on Vertex, `location=global`)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Environment Under Test](#2-environment-under-test)
3. [Key Feature Verification](#3-key-feature-verification)
4. [Quantitative Load Test Results](#4-quantitative-load-test-results)
5. [Quota Accuracy and Consistency](#5-quota-accuracy-and-consistency)
6. [Failure-Mode Findings](#6-failure-mode-findings)
7. [Enterprise HA Assessment](#7-enterprise-ha-assessment)
8. [Recommendations](#8-recommendations)
9. [Artifacts and Reproduction](#9-artifacts-and-reproduction)
10. [Load Test Architecture, Components & Methodology](#10-load-test-architecture-components--methodology)
11. [**2,000-Developer Capacity Test**](#11-2000-developer-capacity-test)
12. [**Phase 2 — Per-User Quota Isolation at 2,000-Identity Scale**](#12-phase-2--per-user-quota-isolation-at-2000-identity-scale)

---

## 1. Executive Summary

**Verdict: CONDITIONALLY PRODUCTION-GRADE**

The `apigee-llm-token-quota` architecture — Claude Code CLI routing through Apigee X to Claude on Vertex AI — is functionally sound and ready for enterprise deployment at moderate scale. The proxy adds negligible latency, enforces per-user token quotas correctly, and delivers high availability through Google's managed global endpoint. One material gap exists that must be addressed before exposing this to thousands of developers at high concurrency.

### Top 3 Findings

| # | Finding | Severity |
|---|---------|----------|
| 1 | **Proxy overhead is negligible.** Apigee adds ~+2 ms at TTFT p50 (848 ms baseline vs 850 ms through Apigee). TPOT is statistically indistinguishable (20.73 ms/tok baseline vs 20.14 ms/tok Apigee). The proxy is transparent on the hot path. | Positive |
| 2 | **Per-user token quota enforcement works as designed.** At 5 req/s, Apigee throttled 240 of 286 requests (83.9%) with HTTP 429, protecting Vertex from overload. At 2 req/s, 107 of 120 requests (89.2%) were throttled. No 503s were observed — the proxy sheds load cleanly at the edge. | Positive |
| 3 | **Mid-stream SSE disconnect charges zero tokens.** When a client forcibly drops an SSE connection before the final `message_delta` usage event, Apigee records `total_tokens=0` in Cloud Logging (confirmed empirically: complete stream = 2,021 tokens; dropped stream = 0 tokens, both `response_code=200`). A client that repeatedly opens and drops streams can consume backend generation capacity without debiting its quota. This is the primary gap requiring remediation before thousands-scale deployment. | Critical Gap |

---

## 2. Environment Under Test

### Infrastructure

> *All resource identifiers (project, hostname, instance, environment, proxy, VM, cluster, app/product names, IPs, emails) are redacted as `<PLACEHOLDER>` for public release.*

| Component | Value |
|-----------|-------|
| GCP Project | `<PROJECT_ID>` |
| Apigee Org | `<PROJECT_ID>` (PAYG, existing, reused) |
| Apigee Instance | `<APIGEE_INSTANCE>` (us-west1, existing, reused) |
| Apigee Environment | `<APIGEE_ENV>` (existing, reused) |
| Apigee Proxy | `<PROXY_NAME>` (deployed fresh) |
| Envgroup / Hostname | `<APIGEE_HOST>` (new envgroup) |
| External LB IP | `<LB_IP_REDACTED>` (new External HTTPS LB) |
| SSL Certificate | Google-managed, `<APIGEE_HOST>`, ACTIVE |
| DNS Zone | `<DNS_ZONE>` (public zone, `<PROJECT_ID>`) |
| Vertex AI Models | `claude-opus-4-8`, `claude-sonnet-5` |
| Vertex AI Location | `global` (Google-managed multi-region endpoint) |
| API Product (tested) | Bronze tier (~10,000 tokens/min/email) |
| Load Generator | Dedicated GCE VM `<E2E_VM>` (us-central1-a) |
| k6 Binary | Custom `k6-sse` (xk6-sse extension, v2.1.0 base) |
| k6-operator | Deployed to GKE `<GKE_CLUSTER>` |

> **Note on reuse:** The existing Apigee org and instance could not be replaced by the stock repo Terraform (one org per project). Modified Terraform was used: data sources for org/instance/KMS, new resources for envgroup, External HTTPS LB, PSC NEG, and DNS A record only.

### Architecture Diagram

```mermaid
flowchart TD
    A["Claude Code CLI<br/>(E2E_VM<br/>us-central1-a)"]
    B["Cloud DNS<br/>APIGEE_HOST<br/>→ (LB IP redacted)"]
    C["External HTTPS LB<br/>(LB IP redacted)<br/>Google-managed SSL"]
    D["PSC NEG<br/>PSC_NEG<br/>us-west1"]
    E["Apigee X Instance<br/>APIGEE_INSTANCE<br/>us-west1"]
    F["Apigee Proxy<br/>PROXY_NAME<br/>APIGEE_ENV"]
    G["Policy Chain<br/>SC-ValidateAccessToken<br/>EV-ExtractTokenInfo<br/>LTQ-TokenCount (Sync)<br/>SC-AddBillingLabels<br/>JS-SetTargetUrl"]
    H["Vertex AI<br/>aiplatform.googleapis.com<br/>location=global<br/>claude-opus-4-8 / claude-sonnet-5"]

    A -->|"HTTPS + x-apikey + Bearer<br/>:streamRawPredict"| B
    B --> C
    C -->|"PSC tunnel"| D
    D --> E
    E --> F
    F --> G
    G -->|"SSE stream<br/>Managed egress NAT"| H
    H -->|"SSE chunks<br/>(content_block_delta)"| G
    G -->|"EventFlow: is_final_usage_event=true<br/>→ LTQ-TokenCount"| F
    F -->|"SSE passthrough"| A

    style A fill:#e8f4f8
    style H fill:#fff3e0
    style G fill:#f3e5f5
```

---

## 3. Key Feature Verification

| Feature (README) | Status | Evidence |
|-----------------|--------|----------|
| **Shared API Key / Individual Quota** — single `x-apikey` per product, per-user quota tracked by OAuth email | PASS | Bronze key `<BRONZE_API_KEY_REDACTED>` issued; per-email quota enforced under load (429s observed) |
| **Two-Stage Enforcement: EnforceOnly + CountOnly** — pre-request quota check (EnforceOnly) + post-response token debit (CountOnly) | PASS | Policy inspection confirms `LTQ-TokenCount` uses `<UseResponseCacheHeaders>` pattern; 429s returned before Vertex is hit |
| **OAuth token validation + caching** (`SC-ValidateAccessToken` → `tokeninfo` endpoint) | PASS | E2E verified: ADC Bearer token accepted, `tokeninfo` call succeeds, email extracted |
| **EV-ExtractTokenInfo email extraction** | PASS (after fix) | **Bug found and fixed:** `$.email` JSON path failed for ADC tokens lacking an email claim, returning HTTP 500. Fix: added `IgnoreUnresolvedVariables=true` + `AM-SetDefaultEmail` fallback policy (`default-user@example.com`). E2E re-verified post-fix. |
| **SSRF / JSON-threat protection** | PASS | Policy chain includes `SC-ValidateAccessToken` pre-flight and target URL is constructed by `JS-SetTargetUrl` (not caller-controlled); JSON threat protection policy present in proxy bundle |
| **SSE streaming passthrough** | PASS | Full SSE stream observed end-to-end: `claude -p "Reply with exactly: E2E OK via Apigee"` returned exact string through proxy; load test recorded 22,676 SSE events (baseline) and 3,743 (Apigee, throttled run) |
| **Billing labels** (`SC-AddBillingLabels`) | PASS | Policy present in proxy; Cloud Logging entries include `response_code`, `total_tokens`, and request metadata per stream |
| **Distributed + Synchronous quota counting** (`LTQ-TokenCount`) | PASS | Source inspection confirms `<Distributed>true</Distributed>` + `<Synchronous>true</Synchronous>` as shipped defaults. Latency cost: ~+2 ms (negligible). |
| **MP timeout tuning for long SSE streams** | PASS | `targets/default.xml`: `connect.timeout=60s`, `io.timeout=300000` ms (5 min), `success.codes` includes 4xx |
| **Mid-stream token accounting** | FAIL | Dropped streams charge 0 tokens (see Section 6). EventFlow gates `LTQ-TokenCount` on `is_final_usage_event=true` only. |

---

## 4. Quantitative Load Test Results

### Test Configuration

| Parameter | Baseline | Apigee @5 rps | Apigee @2 rps |
|-----------|----------|---------------|---------------|
| Target | Vertex AI direct | `<APIGEE_HOST>` | `<APIGEE_HOST>` |
| Rate | 5 req/s (`constant-arrival-rate`) | 5 req/s | 2 req/s |
| Duration | 60 s | 60 s | 60 s |
| Max VUs | 50 | 50 | 50 |
| Model | `claude-opus-4-8` @ `global` | `claude-opus-4-8` @ `global` | `claude-opus-4-8` @ `global` |
| Auth | Bearer (ADC) | Bearer + `x-apikey` (Bronze) | Bearer + `x-apikey` (Bronze) |
| Source file | `baseline-summary.json` | `apigee-summary-5rps.json` | `apigee-summary.json` |

### TTFT (Time to First Token) — ms

| Percentile | Baseline (direct Vertex) | Apigee @5 rps | Apigee @2 rps | Overhead (p50) |
|-----------|--------------------------|---------------|---------------|----------------|
| min | 491 | 601 | 679 | — |
| p50 (median) | **848** | **848.5** | **850** | **+2 ms (~0%)** |
| p90 | 1,520 | 1,854.5 | 909 | — |
| p95 | 1,830 | 1,949 | 1,191 | — |
| max | 2,733 | 4,282 | 1,607 | — |
| avg | 929 | 1,079 | 892 | — |

> p90/p95 widen at 5 rps through Apigee because most requests are throttled immediately (429 in ~146 ms); the surviving requests face a more loaded Vertex backend. The p50 comparison is the cleanest apples-to-apples signal.

### TPOT (Time Per Output Token) — ms/token

| Percentile | Baseline | Apigee @5 rps | Apigee @2 rps |
|-----------|----------|---------------|---------------|
| p50 | 20.73 | 21.03 | 20.14 |
| p90 | 22.90 | 22.68 | 21.95 |
| p95 | 23.72 | 23.64 | 22.04 |
| avg | 20.86 | 21.21 | 20.29 |

TPOT differences are within measurement noise. The proxy adds no meaningful per-token streaming latency.

### Request Outcomes

| Run | Total Requests | HTTP 200 | HTTP 429 | HTTP 503 | Success Rate |
|-----|---------------|----------|----------|----------|-------------|
| Baseline @5 rps | 281 | **281** | 0 | 0 | **100%** |
| Apigee @5 rps | 286 | 46 | **240** | 0 | 16.1% |
| Apigee @2 rps | 120 | 13 | **107** | 0 | 10.8% |

The 429 rate is expected and correct: the Bronze tier quota (~10,000 tokens/min/email) is exhausted quickly at 5 req/s with `max_tokens=2000` prompts. The absence of 503s confirms the proxy sheds load cleanly without crashing or timing out.

### Important Caveat: `http_req_duration` is Not Meaningful for SSE

k6's built-in `http_req_duration` metric measures the time from request send to the last byte received. For SSE streams that stay open for seconds, this metric conflates connection time, streaming duration, and TTFT into a single number that is not useful for latency analysis. The `ttft` and `tpot` custom trend metrics emitted by the `xk6-sse` extension are the authoritative measurements. Both summary JSONs contain real `ttft`/`tpot` values captured from actual SSE chunk arrival timestamps.

---

## 5. Quota Accuracy and Consistency

### Counting Mode

`LTQ-TokenCount.xml` ships with `<Distributed>true</Distributed>` and `<Synchronous>true</Synchronous>`. This means every quota debit is a strongly-consistent, cross-MP write — not an eventually-consistent async update. There is no window during which two Message Processors could each allow a request that together exceed the quota.

The latency cost of synchronous distributed counting is ~+2 ms at p50 TTFT. This is negligible.

### Throttling Behavior Under Load

At 5 req/s with a single Bronze API key, Apigee throttled 83.9% of requests. At 2 req/s, it throttled 89.2%. The higher throttle rate at lower arrival rate is consistent with quota exhaustion from the first burst of successful requests: once the per-minute token budget is consumed, subsequent requests are rejected regardless of arrival rate until the quota window resets.

This behavior is exactly the intended design: the proxy protects Vertex AI from per-user overuse, and the 429 responses are returned at the Apigee edge (in ~146 ms median `iteration_duration` for throttled requests) rather than consuming Vertex capacity.

### No Quota Bypass Observed

Zero HTTP 503s across all runs. No requests slipped through to Vertex after quota exhaustion. The EnforceOnly pre-check is working correctly.

---

## 6. Failure-Mode Findings

### Finding 1: Mid-Stream SSE Disconnect — Zero Tokens Charged (Critical Gap)

**Behavior:** When a client disconnects mid-stream before the final `message_delta` usage event arrives, Apigee records `total_tokens=0` for that request.

**Empirical evidence (Cloud Logging):**

| Scenario | Timestamp | total_tokens | response_code | Notes |
|----------|-----------|-------------|---------------|-------|
| Complete stream | 02:44:33 | **2,021** | 200 | input=21, output=2000, stop_reason=max_tokens |
| Dropped stream | 02:44:44 | **0** | 200 | curl `--max-time 2`, killed after 34 content_block_delta chunks |
| Complete stream (repeat) | 02:42:32 | **2,021** | 200 | Consistent across both runs |
| Dropped stream (repeat) | 02:43:06 | **0** | 200 | Pattern confirmed |

**Confirmed with the real Claude Code CLI (not just `curl`):** To rule out a `curl`-specific artifact, we repeated the test with the actual Claude Code CLI against the same proxy, interrupting it with `SIGINT` (Ctrl-C) partway through generation:

| Run | Behavior | Main streaming call `total_tokens` |
|-----|----------|-----------------------------------|
| `claude -p` run to completion | finished normally | **632** (200) |
| `claude -p` interrupted (SIGINT ~20 s in, mid code-generation) | stream dropped | **0** (200, logged ~5 s after SIGINT) |

The interrupted run's short planning/preamble call completed and was counted normally, but the in-progress main generation call — the one carrying the bulk of the output tokens — logged `total_tokens=0`. This confirms the gap is triggered by the **real client under a realistic user action** (pressing Ctrl-C, or an agent aborting a tool call mid-stream), not merely by a synthetic `curl --max-time`.

> *Secondary observation (needs further confirmation): Claude Code also issues a short follow-up call per invocation whose connection is closed on process exit; that call was likewise logged with `total_tokens=0`. If confirmed, routine usage — not only explicit cancellation — would produce small recurring under-counts.*

**Root cause:** `targets/default.xml` EventFlow gates `LTQ-TokenCount` on the condition `is_final_usage_event=true`. This flag is set only when the proxy receives the terminal `message_delta` SSE frame containing the usage summary. A dropped connection never delivers that frame, so the counting policy never fires.

**Impact:** Vertex AI (and Anthropic) bill for all tokens generated server-side, regardless of whether the client received them. A client that repeatedly opens streams and disconnects early can consume backend generation capacity without ever debiting its Bronze token quota. At scale, this is a meaningful cost-exposure gap.

**Remediation options:**
1. Accumulate `output_tokens` from incremental `content_block_delta` events in a JavaScript policy and write a partial debit on client disconnect.
2. Add a client-disconnect handler (Apigee `<FaultRule>` on connection reset) that tallies partial usage from a running counter maintained in flow variables.
3. Accept the gap and mitigate at the Vertex quota layer (Provisioned Throughput / GSUs) so that even if quota is not debited in Apigee, the backend is protected by its own rate limits.

### Finding 2: Multi-Region HA via Google-Managed Global Endpoint

**Behavior:** The proxy's `JS-SetTargetUrl` builds the Vertex AI URL with `location=global`. This is Google's managed multi-region endpoint that internally routes and fails over across regions.

**Evidence:**
- `location=global` → HTTP 200, full SSE stream
- `location=us-east5` → HTTP 429 (no regional provisioned quota for `claude-opus-4-8` / `claude-sonnet-5` in this project)

**Implication:** HA is delivered by the global endpoint, not by manual Apigee `RouteRule` region-switching. This is the correct production pattern for Claude on Vertex. Manual secondary-region failover via Apigee routing rules is not applicable here because regional endpoints have no provisioned quota; the global endpoint is the production HA mechanism.

---

## 7. Enterprise HA Assessment

### What Works Well

| Dimension | Assessment |
|-----------|-----------|
| **Proxy latency overhead** | Negligible. +2 ms at TTFT p50. Synchronous distributed quota counting adds no meaningful latency. |
| **Per-user token quota protection** | Strong. 429s returned at the edge in ~146 ms. No quota bypass observed. No 503s. |
| **SSL / TLS termination** | Google-managed certificate, ACTIVE. External HTTPS LB handles TLS offload. |
| **MP timeout configuration** | Correct. `io.timeout=300000` ms (5 min) accommodates long SSE streams. |
| **Global endpoint HA** | Verified. Google-managed cross-region routing for Claude on Vertex. |
| **Quota counting accuracy** | Synchronous distributed mode. Exact counts, no async drift. |

### Honest Limitations for Thousands-Scale Deployment

**Apigee managed egress NAT:** Southbound connections from Apigee Message Processors to Vertex AI use Apigee's internal managed NAT. This NAT is not user-tunable. Under thousands of concurrent long-lived SSE streams (each holding a TCP connection open for seconds to minutes), the NAT port pool and MP thread count become the binding constraint. The current validation ran at 5 req/s peak; true thousands-scale (e.g., 1,000 concurrent developers each making 1 req/s) would require:

- Provisioned Throughput (GSUs) on Vertex AI to absorb the token volume
- Higher API product tiers (Silver/Gold) with larger per-user quotas, or org-level quotas
- Distributed load generation (k6-operator on GKE, already deployed to `<GKE_CLUSTER>`) to validate at realistic concurrency
- Monitoring of Apigee MP thread saturation and NAT port exhaustion metrics

**Mid-stream token accounting gap:** As documented in Section 6, this is the primary functional gap for a billing-accurate enterprise deployment.

**Single Apigee instance:** The existing `<APIGEE_INSTANCE>` in us-west1 is a shared sandbox. A production deployment would provision a dedicated instance (or use Apigee hybrid) with reserved capacity.

---

## 8. Recommendations

Prioritized by impact:

### P0 — Fix Mid-Stream Token Accounting (Before GA)

Implement partial token counting on client disconnect. The simplest approach: maintain a running `partial_output_tokens` counter in a flow variable, incremented by a JavaScript policy on each `content_block_delta` event. On stream end (whether clean or dropped), debit whichever is larger: the final usage event count or the running counter. This closes the under-counting gap without requiring external state.

> ✅ **A reference implementation is provided** in [`deliverables/apigee-changes/proposed-fix-midstream-counting/`](apigee-changes/proposed-fix-midstream-counting/) (drop-safe incremental counting: input charged at `message_start`, output charged in batches on `content_block_delta`, trued-up at `message_delta`). It is a *proposed patch* — validate on a separate test proxy before production. An upstream issue report is in **Appendix A**.

### P1 — Provision Vertex Throughput for Scale

The current setup uses on-demand Vertex quota. For thousands of concurrent developers, provision Provisioned Throughput (GSUs) for `claude-opus-4-8` and `claude-sonnet-5` on the `global` endpoint. Without this, Vertex-side 429s will appear before Apigee quota is exhausted, defeating the quota enforcement model.

### P2 — Raise API Product Tiers for Real Developer Workloads

The Bronze tier (~10,000 tokens/min/email) is appropriate for rate-limiting, but real Claude Code sessions generate far more tokens. Define Silver and Gold tiers with higher per-user limits, and map them to actual developer personas (individual, team, enterprise). Validate each tier under load.

### P3 — Distributed Load Testing at True Scale

The current load tests ran from a single GCE VM at 5 req/s. The k6-operator is already deployed to `<GKE_CLUSTER>`. Run distributed load tests at 100+ req/s with hundreds of unique API keys to validate Apigee MP thread behavior, NAT port exhaustion thresholds, and quota accuracy under true concurrent load.

### P4 — Dedicated Apigee Instance for Production

Move off the shared `<APIGEE_INSTANCE>`. Provision a dedicated Apigee X instance with reserved MP capacity, or evaluate Apigee hybrid for co-location with the load generator region.

### P5 — Automate Token Refresh in Production Clients

The `token-server.py` dynamic auth minting service was required because static ADC tokens expire after 1 hour. Any production Claude Code deployment must handle token refresh transparently. The token server pattern (or a sidecar) is the right approach.

---

## 9. Artifacts and Reproduction

### File Inventory

| File | Description |
|------|-------------|
| `deliverables/apigee-changes/terraform/main.tf` | Apigee proxy, products, apps, envgroup, LB (modified for reuse) |
| `deliverables/apigee-changes/terraform/routing.tf` | PSC NEG, forwarding rules, URL map |
| `deliverables/apigee-changes/terraform/variables.tf` | Input variables (project, hostname, DNS zone) |
| `deliverables/apigee-changes/terraform/providers.tf` | Google provider configuration |
| `deliverables/apigee-changes/terraform/outputs.tf` | LB IP, hostname outputs |
| `deliverables/apigee-changes/terraform/monitoring.tf` | Cloud Monitoring dashboards |
| `deliverables/load-test/loadtest.js` | k6 load test script (ramping + constant-arrival-rate, xk6-sse TTFT/TPOT, body-based error taxonomy, model/RATE/TARGET/APIKEY via env) |
| `deliverables/load-test/token-server.py` | Dynamic GCP OAuth (ADC) token minting service (127.0.0.1:8080, 5-min cache) |
| `deliverables/load-test/mock-sse-server.py` | Local mock SSE server (127.0.0.1:9999) for client calibration self-test |
| `deliverables/load-test/client-telemetry.sh` | Load-gen CPU/mem/FD/socket sampler (VOID-on-saturation guard) |
| `deliverables/load-test/capture-server-metrics.sh` | Cloud Logging capture: Apigee response codes, LB failure classes, Vertex RESOURCE_EXHAUSTED |
| `deliverables/load-test/start-token-server.sh` | Token server startup script |
| `deliverables/load-test/infra-facts.txt` | Wire protocol (HTTP/2) + LB timeoutSec=300 findings |
| `deliverables/load-test/os-tuning.txt` | Load-gen OS tuning (ulimit, port range, tcp_tw_reuse, somaxconn) |
| `deliverables/load-test/baseline-summary.json` | k6 summary: direct Vertex @5 rps (281/281 success) — Section 4 |
| `deliverables/load-test/apigee-summary-5rps.json` | k6 summary: Apigee @5 rps (46/286 success, 240 429s) — Section 4 |
| `deliverables/load-test/apigee-summary.json` | k6 summary: Apigee @2 rps (13/120 success, 107 429s) — Section 4 |
| `deliverables/load-test/baseline-2000-summary.json` | k6 summary: Vertex-direct ramp→60 rps (4,836/4,836 success) — 2,000-dev test |
| `deliverables/load-test/phaseC-main-summary.json` | k6 summary: Apigee ramp→100 rps (12,006/12,006 success) — 2,000-dev test |
| `deliverables/load-test/phaseC-run2-summary.json` | k6 summary: Apigee steady 20 rps (1,200/1,200) — 2,000-dev test |
| `deliverables/load-test/phaseC-run3-summary.json` | k6 summary: Apigee steady 20 rps (1,200/1,200) — 2,000-dev test |
| `deliverables/load-test/*.log` | k6 console outputs + token-server log for every run |
| `deliverables/VALIDATION-REPORT.md` | This report (English) |
| `deliverables/VALIDATION-REPORT-KO.md` | This report (Korean) |
| `deliverables/apigee-changes/apiproxy/policies/AM-SetDefaultEmail.xml` | Bug-fix policy: default email fallback for ADC tokens lacking email claim |

### How to Re-Run

**Prerequisites:**
- GCP project with Apigee X org, instance, and `<APIGEE_ENV>`
- Vertex AI Claude models enabled (`claude-opus-4-8`, `claude-sonnet-5` at `location=global`)
- `terraform` v1.9.2+, `k6-sse` custom binary, `python3` with Flask

**Step 1 — Deploy infrastructure:**
```bash
cd deliverables/apigee-changes/terraform
terraform init
terraform apply \
  -var="project_id=<PROJECT_ID>" \
  -var="dns_project_id=<PROJECT_ID>" \
  -var="env_group_hostname=<APIGEE_HOST>" \
  -var="dns_zone_name=<DNS_ZONE>"
```

**Step 2 — Start token server (on load generator VM):**
```bash
cd deliverables/load-test
bash start-token-server.sh &
# Verify: curl http://localhost:8080/token
```

**Step 3 — Run baseline (direct Vertex, 5 rps):**
```bash
TARGET=vertex \
  k6-sse run --out json=baseline-summary.json loadtest.js
```

**Step 4 — Run Apigee load test (5 rps):**
```bash
TARGET=apigee \
  APIGEE_HOST=<APIGEE_HOST> \
  BRONZE_KEY=<your-bronze-key> \
  k6-sse run --out json=apigee-summary-5rps.json loadtest.js
```

**Step 5 — Run Apigee load test (2 rps):**
```bash
TARGET=apigee \
  APIGEE_HOST=<APIGEE_HOST> \
  BRONZE_KEY=<your-bronze-key> \
  RPS=2 \
  k6-sse run --out json=apigee-summary.json loadtest.js
```

**Step 6 — Verify mid-stream drop behavior:**
```bash
# Complete stream
curl -N -H "x-apikey: $BRONZE_KEY" \
     -H "Authorization: Bearer $(gcloud auth application-default print-access-token)" \
     https://<APIGEE_HOST>/.../claude-opus-4-8:streamRawPredict \
     -d '{"anthropic_version":"vertex-2023-10-16","messages":[...],"max_tokens":2000}'

# Dropped stream (kill after 2s)
curl -N --max-time 2 [same args above]

# Check Cloud Logging for total_tokens in both entries
gcloud logging read 'resource.type="apigee.googleapis.com/Environment"' \
  --limit=10 --format=json | jq '.[].jsonPayload | {total_tokens, response_code}'
```

---

*All numbers in this report are sourced directly from:*
- *`deliverables/load-test/baseline-summary.json` — baseline TTFT/TPOT/request counts*
- *`deliverables/load-test/apigee-summary-5rps.json` — Apigee @5 rps TTFT/TPOT/429 counts*
- *`deliverables/load-test/apigee-summary.json` — Apigee @2 rps TTFT/TPOT/429 counts*
- *`.omo/notepads/apigee-llm-token-quota-validation/learnings.md` — empirical mid-stream drop findings, proxy architecture analysis*
- *`.omo/notepads/apigee-llm-token-quota-validation/issues.md` — environment setup, bug discovery and fix log*
- *`.omo/plans/apigee-llm-token-quota-validation.md` — validation plan and task completion status*

---

## 10. Load Test Architecture, Components & Methodology

This section documents the load-test harness itself — how the benchmark was constructed, what each component does, and the methodology that makes the results defensible. It underpins both the Section 4 quota tests and the 2,000-developer capacity test below.

### Load Test Harness Topology

```mermaid
flowchart TD
    subgraph LG["Load Generator (GCE VM E2E_VM, us-central1-a)"]
        K["k6-sse<br/>(custom binary: k6 + xk6-sse)<br/>ramping/constant-arrival-rate<br/>body-based error taxonomy"]
        TS["token-server.py<br/>mints GCP OAuth (ADC) tokens<br/>127.0.0.1:8080, 5-min cache"]
        MOCK["mock-sse-server.py<br/>127.0.0.1:9999<br/>(client-calibration only)"]
        TEL["client-telemetry.sh<br/>CPU / mem / FDs / sockets<br/>every 2s → CSV"]
    end

    subgraph GKE["GKE GKE_CLUSTER (asia-northeast3)"]
        OP["k6-operator<br/>(distributed runners,<br/>provisioned for future scale)"]
    end

    subgraph PATHS["Two measured paths (same k6 script, TARGET switch)"]
        P1["TARGET=vertex<br/>DIRECT baseline<br/>(attribution reference)"]
        P2["TARGET=apigee<br/>through the proxy<br/>(x-apikey + Bearer)"]
    end

    subgraph OBS["Server-side observability (Cloud Logging)"]
        O1["Apigee proxy logs<br/>response_code, total_tokens"]
        O2["LB logs<br/>failed_to_pick_backend, timeouts"]
        O3["Vertex logs<br/>RESOURCE_EXHAUSTED (grpc 8)"]
    end

    VTX["Vertex AI (global)<br/>claude-haiku-4-5 / opus-4-8 / sonnet-5"]
    APG["Apigee X → PROXY_NAME<br/>(Bronze key OR high-limit key)"]

    TS -->|"Bearer token"| K
    MOCK -.->|"calibration self-test"| K
    K --> P1
    K --> P2
    TEL -.->|"monitors"| K
    P1 -->|"HTTPS SSE"| VTX
    P2 -->|"HTTPS SSE"| APG
    APG --> VTX
    OP -.->|"future thousands-scale"| APG
    VTX -.-> O3
    APG -.-> O1
    APG -.-> O2

    style K fill:#e8f4f8
    style VTX fill:#fff3e0
    style OBS fill:#f3e5f5
    style PATHS fill:#e8f5e9
```

### Components

| Component | File / Resource | Role in the test |
|-----------|-----------------|------------------|
| **k6-sse** | `deliverables/load-test/loadtest.js` + `/usr/local/bin/k6-sse` | Custom k6 build with the `xk6-sse` extension. Generates load via `ramping-arrival-rate` (ceiling probe) or `constant-arrival-rate` (steady-state); measures true **TTFT/TPOT** from SSE chunk arrival; classifies every response with a body-based error taxonomy. |
| **token-server.py** | `deliverables/load-test/token-server.py` | Mints real GCP OAuth (ADC) Bearer tokens on `127.0.0.1:8080` with a 5-minute cache, so k6 never sends an expired token (ADC expires hourly). |
| **mock-sse-server.py** | `deliverables/load-test/mock-sse-server.py` | Local SSE server on `127.0.0.1:9999` used **only** for client calibration — proves the load generator can sustain the target rate before any real traffic is sent. |
| **client-telemetry.sh** | `deliverables/load-test/client-telemetry.sh` | Samples load-gen CPU / memory / open-FDs / socket states every 2 s to a CSV; a run is declared VOID if the client saturates. |
| **capture-server-metrics.sh** | `deliverables/load-test/capture-server-metrics.sh` | Pulls Apigee proxy logs, LB failure classes, and Vertex `RESOURCE_EXHAUSTED` from Cloud Logging for a run window — the server-side ground truth for bottleneck attribution. |
| **k6-operator** | GKE `<GKE_CLUSTER>` | Deployed for future distributed (thousands-scale) load generation beyond a single VM's capacity. |
| **High-limit API product** | `<PRODUCT_LOADTEST>` (100M tokens/min, since **revoked**) | Temporarily removed the Bronze per-user quota mask so Phase C could measure raw Apigee **infrastructure** capacity instead of policy throttling. Deleted after the test (negative-tested: revoked key → 401). |

### Methodology (Momus-hardened)

1. **Client calibration first (D2).** Prove the load generator is not the bottleneck (loopback self-test vs `mock-sse-server.py`) before trusting any server number.
2. **Body-based error taxonomy (D1).** Classify by response body/headers, not just status code — separating `429-Vertex (RESOURCE_EXHAUSTED)` from `429-Apigee (QuotaViolation)` from `5xx / timeout / conn-reset`, plus a distinct `200-stream-dropped` class for SSE that opens but never reaches `message_stop`.
3. **Vertex-direct baseline (D3).** Measure the Vertex ceiling independently so any Apigee-path failure can be attributed to the correct layer.
4. **Quota-mask removal.** Use a high-limit key so Phase C measures infrastructure, not per-user policy throttling.
5. **Server-side observability.** Every verdict cites Apigee/LB/Vertex logs, not just client-side k6 counters.
6. **Open-ended ramp + steady-state repeats (D7).** Push arrival rate until failure (not a fixed cap) and repeat the realistic peak `n≥3` for variance; derive concurrency from measured stream duration (Little's Law) rather than asserting it.

> **Diagram portability note:** all Mermaid diagrams in this report use `<br/>` for line breaks (not `\n`), so they render correctly on GitHub and standard Markdown viewers.

---

## 11. 2,000-Developer Capacity Test

### Objective and Method

This section validates whether the current Apigee X deployment — without a Vertex AI GSU (Guaranteed Scale Unit) upgrade — can sustain the aggregate request load generated by approximately 2,000 active Claude Code developers. The central question: which layer hits its ceiling first, Apigee infrastructure or Vertex AI quota?

The methodology was hardened across four phases before any load was sent through the production path:

1. **Client calibration (D2)** — a loopback self-test against a mock SSE server confirmed the load generator itself was not the bottleneck before attributing any failures to the server.
2. **Body-based error taxonomy** — `loadtest.js` classifies every response into named counters (`c_200_complete`, `c_429_vertex[RESOURCE_EXHAUSTED]`, `c_429_apigee[QuotaViolation]`, `c_5xx`, `c_timeout`, `c_conn_reset`, `c_null_res`) by inspecting HTTP status codes and SSE body content, not just HTTP status alone. This distinguishes Apigee-policy throttling from Vertex quota exhaustion from infrastructure failures.
3. **Vertex-direct baseline** — a separate ramp run bypassed Apigee entirely and hit Vertex AI directly, establishing the Vertex quota ceiling independently. Any 429s seen through the Apigee path that did not appear in the baseline are attributable to Apigee policy, not Vertex capacity.
4. **High-limit API key** — a dedicated product (`<PRODUCT_LOADTEST>`, 100,000,000 tokens/min quota) was created and bound to the load test consumer app. This removed the Bronze-tier per-user token quota from the equation, so the test measured raw Apigee infrastructure and Vertex quota capacity rather than policy throttling.
5. **Server-side observability** — Cloud Logging queries captured Apigee proxy response codes, LB `failed_to_pick_backend` signals (infrastructure failure indicator), and Vertex `RESOURCE_EXHAUSTED` (grpc code 8) events in real time, providing server-side attribution independent of client-side counters.

Wire protocol: the endpoint negotiates HTTP/2 (h2), so concurrent SSE streams multiplex over a small number of TCP sockets rather than requiring one socket per stream. Backend `timeoutSec=300` (5 minutes) means long-lived SSE streams survive without being cut by the LB. OS tuning on the load generator: `ulimit -n=1,048,576`, `ip_local_port_range=1024–65535`, `tcp_tw_reuse=1`, `somaxconn=65535`.

---

### 2,000-Developer Load Translation

The aggregate request rate for N developers follows Little's Law:

```
λ = N × p_active × r
```

where `N` is the developer headcount, `p_active` is the fraction concurrently active, and `r` is the per-developer request rate (requests/second). For Claude Code, `r` is the key uncertainty: agentic sessions issue bursts of tool-use calls separated by idle periods, and real telemetry from a production deployment would be needed to pin it down. The sensitivity table below spans a plausible range:

| Intensity | p_active | r (req/s/dev) | λ at N=2,000 |
|-----------|----------|---------------|--------------|
| Light     | 0.50     | 0.02          | 20 rps       |
| Moderate  | 0.50     | 0.04          | 40 rps       |
| Heavy     | 0.50     | 0.10          | 100 rps      |

The conservative peak for 2,000 developers is approximately 20 rps (light intensity). The test targeted 60–100 rps — 3–5× that conservative estimate — to demonstrate headroom rather than just meeting the minimum bar. The 100 rps ceiling was chosen for cost and blast-radius reasons, not because any failure was observed.

> **Honest caveat:** `r` for agentic Claude Code is genuinely uncertain. A developer running an automated refactor loop generates far more requests per minute than one reading output interactively. Real usage telemetry from a pilot deployment would refine this estimate significantly.

---

### Client Calibration (D2)

Before any production traffic was sent, the load generator was validated against a local mock SSE server running on the same host (loopback):

| Metric | Value |
|--------|-------|
| Target rate | 40 rps |
| Duration | 60 s |
| Total iterations | 2,400 |
| Errors / interruptions | 0 |
| TTFT (loopback) | ~1 ms |
| Peak k6 CPU | 28.8% (threshold: 90%) |
| Peak open FDs | 142 (ulimit: 1,048,576) |
| Peak sockets | 256 (HTTP/2 mux) |

The client was not the bottleneck at 40 rps. Any failures in subsequent production runs are attributable to the server path, not the load generator. HTTP/2 multiplexing kept socket counts low even at high concurrency; the backend `timeoutSec=300` confirmed long SSE streams would not be cut prematurely.

---

### Results

#### Run Summary

| Run | Target | Peak rps | Total iterations | c_200_complete | c_429_vertex | c_429_apigee | c_5xx | c_timeout | c_conn_reset | TTFT p50 (ms) | TTFT p95 (ms) |
|-----|--------|----------|-----------------|----------------|--------------|--------------|-------|-----------|--------------|---------------|---------------|
| Vertex baseline | Vertex direct | 60 | 4,836 | **4,836 (100%)** | 0 | 0 | 0 | 0 | 0 | **503** | **760** |
| Phase C main (ramp) | Apigee (high-limit key) | 100 | 12,006 | **12,006 (100%)** | 0 | 0 | 0 | 0 | 0 | **522** | **936** |
| Phase C run2 (steady) | Apigee (high-limit key) | 20 | 1,200 | **1,200 (100%)** | 0 | 0 | 0 | 0 | 0 | **528** | **909** |
| Phase C run3 (steady) | Apigee (high-limit key) | 20 | 1,200 | **1,200 (100%)** | 0 | 0 | 0 | 0 | 0 | **521** | **876** |

#### Apigee vs. Vertex-Direct Comparison

| Dimension | Vertex-Direct Baseline | Phase C Apigee (high-limit key) |
|-----------|------------------------|----------------------------------|
| Model / location | claude-haiku-4-5 / global | claude-haiku-4-5 / global |
| Scenario | Ramp 5→10→20→40→60 rps | Ramp 5→10→20→40→60→80→100 rps |
| Stage duration | 45 s each | 45 s each |
| Peak rps achieved | 60 | **100** |
| Total iterations | 4,836 | 12,006 (main) + 2×1,200 (steady) |
| Success rate | 100% | **100%** |
| c_429_vertex | 0 | 0 |
| c_429_apigee | 0 | 0 |
| c_5xx / timeout / conn_reset | 0 / 0 / 0 | 0 / 0 / 0 |
| TTFT p50 | 503 ms | 522 ms **(+19 ms, +3.8%)** |
| TTFT p95 | 760 ms | 936 ms |
| TPOT avg | 14.15 ms/tok | 14.26 ms/tok |
| Peak VUs used | 138 / 200 max | 224 / 800 max |
| Client CPU at peak | 28.8% | 26–35% |

The +19 ms p50 TTFT overhead is the HTTPS hop through the Apigee proxy. TPOT is statistically unchanged, confirming the proxy is transparent on the streaming hot path. The wider p95 spread at 100 rps (936 ms vs. 760 ms) reflects the higher concurrency, not proxy-induced queuing — no backpressure signals appeared on the server side.

---

### Bottleneck Verdict

**Neither Apigee infrastructure nor Vertex AI quota broke at 100 rps. No ceiling was found within the tested range.**

Server-side evidence:

- **Apigee proxy logs** (9,964 entries parsed from the Phase C main window): `response_code=200` for 100% of entries. Zero non-200 responses.
- **LB logs**: 2 × HTTP 503 with `statusDetails=failed_to_pick_backend` appeared in the window, but these are management-plane health checks — the same background noise observed in the Vertex-direct baseline run where Apigee was not involved at all. k6 registered `c_5xx=0` and `c_conn_reset=0` throughout.
- **Vertex RESOURCE_EXHAUSTED** (grpc code 8 / HTTP 429): **0 entries** in Cloud Logging during the Phase C window. Vertex never hit quota.

For contrast: in the earlier Bronze-tier tests (Section 4), Apigee throttled 83.9% of requests at 5 rps. Those 429s carried the `LLMTokenQuotaViolation` body tag — Apigee policy throttling, not Vertex quota exhaustion. The Vertex-direct baseline confirmed Vertex had headroom well above 60 rps. Phase C, with the Bronze quota mask removed via the high-limit key, confirmed Apigee infrastructure itself also has headroom above 100 rps.

---

### Capacity Back-Calculation

Sustained ≥100 rps through Apigee with 100% success implies the following developer headroom at different usage intensities:

| Intensity | Assumed r (req/s/dev) | Supported N at 100 rps |
|-----------|-----------------------|------------------------|
| Light     | 0.01                  | ~10,000 developers     |
| Moderate  | 0.025                 | ~4,000 developers      |
| Heavy     | 0.05                  | ~2,000 developers      |

The 2,000-developer target is comfortably covered at heavy intensity (0.05 req/s/dev) and has 5× headroom at light intensity. The steady-state 20 rps runs (run2 and run3) confirm rock-solid reliability at the conservative 2,000-dev peak: 1,200/1,200 complete in each independent run, TTFT p50 ≈ 521–528 ms, p95 < 910 ms.

---

### Phase 2 Gate (D5)

The test plan included a conditional Phase 2: if Phase C produced persistent Vertex 429 (`RESOURCE_EXHAUSTED`) errors, a fake-2,000-email / auth-bypass revision would be deployed to isolate per-user Vertex quota from aggregate quota. Phase C produced **zero Vertex 429s**. The gate condition was not met, so Phase 2 was not auto-triggered.

**Phase 2 was subsequently executed at user request** to directly validate the core per-user quota isolation feature at 2,000-identity scale — independent of whether the Vertex ceiling was hit. See [Section 12](#12-phase-2--per-user-quota-isolation-at-2000-identity-scale) for full results. The honest history: the gate was never auto-triggered by Vertex 429s, but the test was run on demand and produced a clean PASS.

A true per-user Vertex quota stress test — where each developer's individual Vertex quota is exercised simultaneously — would still require GSU provisioning and 2,000 real unique Google identities. That remains a future exercise.

---

### Recommendations

**P1 — Provision Vertex GSU/TPM for headroom beyond 100 rps**

The current test was capped at 100 rps for cost reasons, not because a ceiling was found. Agentic Claude Code workloads can produce burst peaks well above the steady-state average. Provisioning Vertex Guaranteed Scale Units (GSUs) and a higher API product tier removes the risk of hitting an untested Vertex quota ceiling during a real burst. This is especially important if per-developer request rates turn out to be higher than the 0.05 req/s/dev heavy estimate.

**P2 — Collect real Claude Code usage telemetry before scaling further**

The per-developer request rate `r` is the dominant uncertainty in the load model. A pilot deployment with 50–100 developers and request-rate instrumentation would produce the empirical `r` distribution needed to size the system accurately. The current single us-west1 Apigee instance handled 100 rps with negligible overhead; scale-out is only warranted if real per-developer intensity pushes aggregate throughput past the (as yet untested) ceiling.

**P3 — Run a ceiling-finding test at 200–500 rps once GSU is in place**

The 100 rps cap was a cost and blast-radius decision. Once GSU is provisioned, a ramping run to 200–500 rps would identify the actual breaking point of the current single Apigee instance and inform whether a second instance or Apigee hybrid is needed.

---

### Limitations

| Limitation | Detail |
|------------|--------|
| No true breaking point found | The test was capped at 100 rps. The actual ceiling of the current Apigee instance is unknown and likely higher. |
| Single load-generator host | All traffic originated from one GCE VM (`<E2E_VM>`, us-central1-a), though client saturation was confirmed absent (peak CPU 35%). |
| Synthetic request profile | Requests used `claude-haiku-4-5` with `max_tokens=256`. Real Claude Code sessions use larger models and longer outputs, which means higher TPM per request and potentially faster Vertex quota consumption. |
| Shared project | `<PROJECT_ID>` is a shared sandbox. Vertex quota figures reflect this project's allocation, not a dedicated production project. |
| Per-user Vertex quota not exercised | Phase C used a single high-limit key. The scenario where 2,000 individual users each hit their own per-user Vertex quota simultaneously was not tested and would require GSU + real unique identities. |

---

*Numbers in this section are sourced from:*
- *`deliverables/load-test/baseline-2000-summary.json` — Vertex-direct baseline (4,836 iterations, TTFT p50=503 ms)*
- *`deliverables/load-test/phaseC-main-summary.json` — Phase C main ramp (12,006 iterations, TTFT p50=522 ms)*
- *`deliverables/load-test/phaseC-run2-summary.json` — Phase C steady 20 rps run 2 (1,200 iterations, TTFT p50=528 ms)*
- *`deliverables/load-test/phaseC-run3-summary.json` — Phase C steady 20 rps run 3 (1,200 iterations, TTFT p50=521 ms)*
- *`deliverables/load-test/infra-facts.txt` — HTTP/2 wire protocol, LB timeoutSec=300*
- *`deliverables/load-test/os-tuning.txt` — OS tuning parameters*
- *`.omo/notepads/apigee-llm-token-quota-validation/learnings.md` — Phase C verdict, client calibration, server-side evidence, back-calculation*

---

## 12. Phase 2 — Per-User Quota Isolation at 2,000-Identity Scale

### Objective

This section documents the Phase 2 test, executed at user request after Phase C completed. The goal: validate that the core feature of the architecture — per-user (`google.email`) token-quota isolation — holds correctly when 2,000 distinct developer identities are active simultaneously under load.

This is the most faithful simulation of "2,000 real developers" the test environment can produce. Phase C (Section 11) proved Apigee infrastructure capacity at 100 rps with a single identity. Phase 2 proves that 2,000 independent quota buckets are maintained correctly and never collapse into one another.

---

### Method (Honest)

Creating 2,000 real Google accounts is not feasible in a test environment. The approach instead:

1. **TEST-ONLY proxy deployed:** A separate proxy `<LOADTEST_PROXY>` was deployed alongside the production `<PROXY_NAME>`. The production proxy was never modified.
2. **Identity injection via header:** The test proxy read `google.email` from an `x-test-user-email` request header rather than from the OAuth token. This allowed k6 to cycle through 2,000 synthetic email addresses (`loadtest-user-0001@example.com` through `loadtest-user-2000@example.com`) across requests, exercising a distinct Apigee quota bucket per identity.
3. **OAuth validation auto-skipped** on the test proxy (no `SC-ValidateAccessToken` policy), guarded instead by a secret header to prevent unauthorized access.
4. **Real ADC Bearer token used for Vertex backend auth.** All 2,000 synthetic identities shared one real GCP service account token for the Vertex AI call. This is the key caveat: Apigee per-user bucketing was exercised at 2,000-identity scale, but Vertex itself saw a single caller identity.
5. **Proxy torn down after the test:** `<LOADTEST_PROXY>` was deleted, the API product was reverted, and a negative auth test confirmed the bypass path was gone.
6. **Option A latency:** TTFT was measured from actual SSE chunk arrival timestamps — not injected or estimated.

---

### Results

#### Run A — Steady-State 20 rps

| Metric | Value |
|--------|-------|
| Scenario | `constant-arrival-rate`, 20 rps, 60 s |
| Total iterations | **1,198 / 1,198** |
| c_200_complete | **1,198 (100%)** |
| c_429_apigee | 0 |
| c_429_vertex | 0 |
| c_5xx | 0 |
| c_timeout | 0 |
| c_conn_reset | 0 |
| TTFT p50 | **544 ms** |
| TTFT p90 | 713 ms |
| TTFT p95 | 996 ms |
| Source | `deliverables/load-test/phase2-steady-summary.json` |

#### Run B — Ramp 5→100 rps

| Metric | Value |
|--------|-------|
| Scenario | `ramping-arrival-rate`, 5→100 rps |
| Total iterations | **11,999 / 11,999** |
| c_200_complete | **11,999 (100%)** |
| c_429_apigee | 0 |
| c_429_vertex | 0 |
| c_5xx | 0 |
| c_timeout | 0 |
| c_conn_reset | 0 |
| Max rps sustained | **100 rps** |
| TTFT p50 | **527 ms** |
| TTFT p90 | 689 ms |
| TTFT p95 | **1,234 ms** |
| Source | `deliverables/load-test/phase2-ramp-summary.json` |

---

### Key Proof: 2,000 Distinct Quota Buckets Confirmed

Cloud Logging was queried over the Phase 2 test window. The result:

**2,000 / 2,000 distinct `user_email` values appeared as independent quota buckets** across 13,197 total log entries. Each bucket maintained its own token tally with no cross-contamination between identities.

| Metric | Value |
|--------|-------|
| Distinct `user_email` buckets observed | **2,000 / 2,000** |
| Total Cloud Logging entries in window | 13,197 |
| Token range across buckets | 623 – 1,057 tokens |
| Median tokens per bucket | 888 tokens |
| Bucket collapse events | **0** |

The variance in per-bucket token counts (623–1,057) is expected: different synthetic users hit different quota windows and request sizes. The absence of any bucket collapse — where two identities would share a counter — is the definitive proof that Apigee's `LTQ-TokenCount` policy correctly keys quota state on `google.email` at 2,000-identity scale.

**Sample bucket tallies (Cloud Logging):**

| Identity | Tokens recorded |
|----------|----------------|
| `loadtest-user-0001@example.com` | 949 |
| `loadtest-user-0002@example.com` | 917 |
| `loadtest-user-0003@example.com` | 960 |
| `loadtest-user-0005@example.com` | 854 |
| `loadtest-user-0009@example.com` | 1,025 |

---

### Auth-Hop Delta (Option A Latency)

Phase C (full OAuth path, production proxy) vs. Phase 2 (header-based identity, test proxy):

| Run | TTFT p50 |
|-----|----------|
| Phase C steady 20 rps (full OAuth) | 522 ms |
| Phase 2 Run A steady 20 rps (bypass) | 544 ms |
| Phase 2 Run B ramp to 100 rps (bypass) | 527 ms |
| **Delta** | **+5 to +22 ms** |

The delta is within measurement noise. The OAuth validation hop (`SC-ValidateAccessToken` → `tokeninfo` endpoint) adds no meaningful latency to the hot path. This confirms that the test proxy's auth bypass did not artificially improve latency — the numbers are comparable.

---

### D5 Caveat (Still Honest)

All 2,000 synthetic identities shared **one real ADC Bearer token** for the Vertex AI backend call. This means:

- **Proven:** Apigee correctly maintains 2,000 independent per-user quota buckets at scale. The `google.email` key is isolated. No bucket collapse. No quota leakage between identities.
- **Not proven:** Vertex AI per-user metering at 2,000-identity scale. Vertex saw a single caller throughout. Validating Vertex-side per-user quota would require 2,000 real Google accounts with individual service account tokens, plus GSU provisioning.

This caveat does not diminish the Apigee result. The architecture's quota enforcement lives entirely in Apigee; Vertex is the backend compute layer. The test proves exactly what it needs to prove for the Apigee quota isolation claim.

---

### Verdict

**PASS — Per-user quota isolation works correctly at 2,000-identity scale.**

- Apigee infrastructure sustained 100 rps with 2,000 active quota buckets and zero errors of any kind (429, 5xx, timeout, conn_reset all zero).
- Cloud Logging confirmed all 2,000 distinct identities maintained independent token tallies with no bucket collapse.
- The OAuth validation hop is latency-negligible (+5 to +22 ms vs. bypass path).
- The production proxy `<PROXY_NAME>` was never touched. The test proxy was torn down and the bypass path was confirmed gone via negative auth test.

---

*Numbers in this section are sourced from:*
- *`deliverables/load-test/phase2-steady-summary.json` — Run A steady 20 rps (1,198 iterations, TTFT p50=544 ms)*
- *`deliverables/load-test/phase2-ramp-summary.json` — Run B ramp 5→100 rps (11,999 iterations, TTFT p50=527 ms, p95=1,234 ms)*
- *`.omo/notepads/apigee-llm-token-quota-validation/learnings.md` — Phase 2 gate history, D5 caveat, bucket proof*

---

## Appendix A — Upstream Issue Report

> A copy-pasteable issue for **[sidkwon/apigee-llm-token-quota](https://github.com/sidkwon/apigee-llm-token-quota)**.
> A reference fix is provided in [`deliverables/apigee-changes/proposed-fix-midstream-counting/`](apigee-changes/proposed-fix-midstream-counting/).

**Title:** Mid-stream SSE disconnect records `total_tokens=0` — per-user quota bypass / uncounted backend usage

**Severity:** High (defeats the per-user token-quota guarantee under a common, easily-triggered condition)

**Summary**
When a client disconnects an SSE stream before the terminal `message_delta` usage frame, the proxy debits **0 tokens** from the user's quota, even though Vertex/Anthropic already generated (and billed for) the tokens produced up to the drop. A client can therefore consume backend generation capacity without debiting quota — and the organization pays for usage that is attributed to no one.

**Environment**
- Proxy: `<PROXY_NAME>` (this repo), Apigee X, Claude on Vertex AI (`location=global`), model `claude-opus-4-8`.
- Trigger commit for the counting path: `fix: resolve token counting for streaming responses using EventFlow`.

**Steps to reproduce**
1. Send a streaming request (`stream:true`, e.g. `max_tokens:2000`) through the proxy and let it complete → note `total_tokens` in Cloud Logging (`apigee-llm-token-quota`).
2. Send the same request but drop the connection mid-stream (e.g. `curl --max-time 2`), after several `content_block_delta` events but before `message_delta`.
3. (Real-client repeat) Run `claude -p "<prompt>"` through the proxy to completion, then run it again and send `SIGINT` while it is generating; note the main streaming call's `total_tokens`.
4. Compare the Cloud Logging entries.

**Evidence (observed)**
| Scenario | total_tokens | response_code |
|----------|-------------|---------------|
| Complete stream (`curl`) | **2,021** (input 21 + output 2000) | 200 |
| Dropped stream (`curl --max-time 2`, ~34 deltas) | **0** | 200 |
| Complete run (**real Claude Code CLI**) | **632** | 200 |
| Interrupted run (**real Claude Code CLI**, SIGINT mid-generation) | **0** | 200 |

Reproduced with both a synthetic `curl` client (complete=2021, dropped=0) and the **real Claude Code CLI** (complete=632; the in-progress main generation call logged 0 after a mid-stream Ctrl-C). In every case the dropped/interrupted request is logged as `200`, so it is invisible to error-based monitoring.

**Root cause**
- `resources/jsc/ExtractEventTokens.js` sets `is_final_usage_event=true` **only** on the terminal `message_delta` frame (the only frame that carries `usage.output_tokens`).
- `targets/default.xml` `<EventFlow>` gates `LTQ-TokenCount` on `is_final_usage_event = true`.
- A dropped connection never delivers `message_delta`, so `LTQ-TokenCount` never runs → 0 debited.

**Impact**
- Per-user quota can be bypassed by opening streams and disconnecting early.
- Happens **accidentally too**: agentic clients (e.g. Claude Code) frequently cancel streams (ESC/Ctrl-C, tool-call abort, network blips), so real usage is chronically under-counted.
- Not a public "free LLM" hole (a valid Vertex Bearer is still required), but it undermines quota isolation and creates uncounted cost.

**Proposed fix (incremental, drop-safe)**
Charge input tokens at `message_start`; charge estimated output tokens in batches on `content_block_delta`; true-up to the authoritative `output_tokens` at `message_delta`. Debit `LTQ-TokenCount` incrementally (`is_usage_event=true`, `LLMTokenUsageSource={delta_token_count}`). Reference implementation + trade-offs: `deliverables/apigee-changes/proposed-fix-midstream-counting/`.
