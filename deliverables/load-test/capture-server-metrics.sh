#!/usr/bin/env bash
#
# capture-server-metrics.sh
# Reusable server-side observability capture for Apigee LLM load tests.
#
# Pulls server-side evidence during a load-test window so the verdict can cite
# server signals, not just k6 client-side error codes.
#
# Sources captured:
#   1. Apigee proxy logs (apigee-llm-token-quota)  -> response_code distribution
#   2. LB request logs (http_load_balancer)         -> statusDetails / 502/503/504
#   3. Vertex AI (aiplatform.googleapis.com)         -> 429 / RESOURCE_EXHAUSTED
#
# NOTE: Apigee-managed tenant egress NAT is NOT directly observable. Egress-NAT
#       exhaustion is INFERRED from client-side conn-reset/timeout classes
#       (k6 dial/read errors), NOT directly measured server-side.
#
# Usage:
#   ./capture-server-metrics.sh <START_ISO> <END_ISO>
#   ./capture-server-metrics.sh                # defaults to last 15 minutes
#
# Examples:
#   ./capture-server-metrics.sh 2026-07-07T04:00:00Z 2026-07-07T04:15:00Z
#
set -uo pipefail

PROJECT="<PROJECT_ID>"
APIGEE_LOG="projects/${PROJECT}/logs/apigee-llm-token-quota"
OUTDIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ---- auth ----
export CLOUDSDK_AUTH_ACCESS_TOKEN="$(gcloud auth application-default print-access-token 2>/dev/null)"

# ---- time window ----
if [[ -n "${1:-}" && -n "${2:-}" ]]; then
  START="$1"
  END="$2"
else
  # default: last 15 minutes (UTC)
  END="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  START="$(date -u -d '15 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
  echo "[info] no window given, defaulting to last 15 minutes: ${START} -> ${END}"
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SUMMARY="${OUTDIR}/server-metrics-${STAMP}.txt"
APIGEE_JSON="${OUTDIR}/server-apigee-${STAMP}.json"
LB_JSON="${OUTDIR}/server-lb-${STAMP}.json"
VERTEX_JSON="${OUTDIR}/server-vertex-${STAMP}.json"

TIME_FILTER="timestamp>=\"${START}\" AND timestamp<=\"${END}\""

echo "================================================================" | tee "${SUMMARY}"
echo "SERVER-SIDE METRICS CAPTURE"                                        | tee -a "${SUMMARY}"
echo "  project : ${PROJECT}"                                            | tee -a "${SUMMARY}"
echo "  window  : ${START}  ->  ${END}"                                  | tee -a "${SUMMARY}"
echo "  captured: ${STAMP}"                                              | tee -a "${SUMMARY}"
echo "================================================================" | tee -a "${SUMMARY}"
echo "" | tee -a "${SUMMARY}"

# ----------------------------------------------------------------------
# 1. APIGEE PROXY LOGS
# ----------------------------------------------------------------------
echo "---- [1] APIGEE PROXY LOGS (${APIGEE_LOG}) ----" | tee -a "${SUMMARY}"
gcloud logging read "logName=\"${APIGEE_LOG}\" AND ${TIME_FILTER}" \
  --project="${PROJECT}" --format=json > "${APIGEE_JSON}" 2>/dev/null

APIGEE_COUNT="$(python3 -c "import json,sys; print(len(json.load(open('${APIGEE_JSON}'))))" 2>/dev/null || echo 0)"
echo "  saved: ${APIGEE_JSON}  (entries: ${APIGEE_COUNT})" | tee -a "${SUMMARY}"
echo "  response_code distribution:" | tee -a "${SUMMARY}"
python3 - "${APIGEE_JSON}" <<'PY' | tee -a "${SUMMARY}"
import json, sys
from collections import Counter
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    data = []
codes = Counter()
models = Counter()
for e in data:
    jp = e.get("jsonPayload", {}) or {}
    rc = jp.get("response_code", "n/a")
    codes[str(rc)] += 1
    m = jp.get("model")
    if m:
        models[m] += 1
if not codes:
    print("    (no entries in window)")
else:
    total = sum(codes.values())
    for c, n in sorted(codes.items()):
        pct = 100.0 * n / total
        print(f"    {c:>6} : {n:>6}  ({pct:5.1f}%)")
    print(f"    TOTAL  : {total:>6}")
    if models:
        print("  model distribution:")
        for m, n in sorted(models.items(), key=lambda kv: -kv[1]):
            print(f"    {m:>10} : {n}")
PY
echo "" | tee -a "${SUMMARY}"

# ----------------------------------------------------------------------
# 2. LOAD BALANCER REQUEST LOGS
# ----------------------------------------------------------------------
echo "---- [2] LB REQUEST LOGS (http_load_balancer) ----" | tee -a "${SUMMARY}"
gcloud logging read "resource.type=\"http_load_balancer\" AND ${TIME_FILTER}" \
  --project="${PROJECT}" --format=json > "${LB_JSON}" 2>/dev/null

LB_COUNT="$(python3 -c "import json,sys; print(len(json.load(open('${LB_JSON}'))))" 2>/dev/null || echo 0)"
echo "  saved: ${LB_JSON}  (entries: ${LB_COUNT})" | tee -a "${SUMMARY}"
echo "  status / statusDetails (5xx + failure classes):" | tee -a "${SUMMARY}"
python3 - "${LB_JSON}" <<'PY' | tee -a "${SUMMARY}"
import json, sys
from collections import Counter
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    data = []
FAIL_DETAILS = {
    "backend_connection_closed_before_data_sent_to_client",
    "backend_timeout",
    "backend_connection_closed_after_partial_response_sent",
    "failed_to_connect_to_backend",
    "backend_early_response_with_non_error_status",
}
status = Counter()
details = Counter()
fail_hits = Counter()
for e in data:
    hr = e.get("httpRequest", {}) or {}
    st = hr.get("status")
    if st is not None:
        status[str(st)] += 1
    jp = e.get("jsonPayload", {}) or {}
    sd = jp.get("statusDetails")
    if sd:
        details[sd] += 1
        if sd in FAIL_DETAILS:
            fail_hits[sd] += 1
    if isinstance(st, int) and st in (502, 503, 504):
        fail_hits[f"HTTP_{st}"] += 1
if not status and not details:
    print("    (no LB entries in window)")
else:
    if status:
        print("    HTTP status:")
        for s, n in sorted(status.items()):
            print(f"      {s:>4} : {n}")
    if details:
        print("    statusDetails:")
        for d, n in sorted(details.items(), key=lambda kv: -kv[1]):
            print(f"      {n:>6}  {d}")
    if fail_hits:
        print("    *** FAILURE-CLASS HITS (backend timeout/close, 502/503/504): ***")
        for d, n in sorted(fail_hits.items(), key=lambda kv: -kv[1]):
            print(f"      {n:>6}  {d}")
    else:
        print("    (no backend-timeout/close/5xx failure classes in window)")
PY
echo "" | tee -a "${SUMMARY}"

# ----------------------------------------------------------------------
# 3. VERTEX AI QUOTA / ERROR SIGNAL
# ----------------------------------------------------------------------
echo "---- [3] VERTEX AI (aiplatform.googleapis.com) 429 / RESOURCE_EXHAUSTED ----" | tee -a "${SUMMARY}"
gcloud logging read "protoPayload.serviceName=\"aiplatform.googleapis.com\" AND (protoPayload.status.code=8 OR httpRequest.status=429 OR severity>=ERROR) AND ${TIME_FILTER}" \
  --project="${PROJECT}" --format=json > "${VERTEX_JSON}" 2>/dev/null

VERTEX_COUNT="$(python3 -c "import json,sys; print(len(json.load(open('${VERTEX_JSON}'))))" 2>/dev/null || echo 0)"
echo "  saved: ${VERTEX_JSON}  (entries: ${VERTEX_COUNT})" | tee -a "${SUMMARY}"
echo "  error / quota signals:" | tee -a "${SUMMARY}"
python3 - "${VERTEX_JSON}" <<'PY' | tee -a "${SUMMARY}"
import json, sys
from collections import Counter
try:
    data = json.load(open(sys.argv[1]))
except Exception:
    data = []
codes = Counter()
msgs = Counter()
for e in data:
    pp = e.get("protoPayload", {}) or {}
    st = pp.get("status", {}) or {}
    code = st.get("code")
    msg = st.get("message")
    if code is not None:
        codes[str(code)] += 1
    if msg:
        msgs[str(msg)[:80]] += 1
    hr = e.get("httpRequest", {}) or {}
    hs = hr.get("status")
    if hs is not None:
        codes[f"http_{hs}"] += 1
if not codes and not msgs:
    print("    (no Vertex error/quota entries in window)")
    print("    NOTE: Vertex 429/RESOURCE_EXHAUSTED only appears if surfaced to audit logs.")
else:
    if codes:
        print("    status codes (grpc code 8 = RESOURCE_EXHAUSTED):")
        for c, n in sorted(codes.items()):
            print(f"      {c:>10} : {n}")
    if msgs:
        print("    messages:")
        for m, n in sorted(msgs.items(), key=lambda kv: -kv[1])[:10]:
            print(f"      {n:>4}  {m}")
PY
echo "" | tee -a "${SUMMARY}"

# ----------------------------------------------------------------------
# EGRESS-NAT CAVEAT
# ----------------------------------------------------------------------
echo "---- [CAVEAT] APIGEE TENANT EGRESS NAT ----" | tee -a "${SUMMARY}"
cat <<'EOF' | tee -a "${SUMMARY}"
  Apigee-managed tenant egress NAT is NOT directly observable in Cloud Logging.
  Egress-NAT / source-port exhaustion is INFERRED, not measured, via client-side
  signals in the k6 run:
    - dial/connect resets (connection reset by peer)
    - read timeouts with no server-side 5xx counterpart
    - http_req_failed spikes NOT matched by Apigee/LB/Vertex error entries above
  A gap between k6 client errors and the server counts above is the primary
  fingerprint of egress-NAT exhaustion.
EOF
echo "" | tee -a "${SUMMARY}"

echo "================================================================" | tee -a "${SUMMARY}"
echo "SUMMARY FILE : ${SUMMARY}"                                          | tee -a "${SUMMARY}"
echo "RAW JSON     : ${APIGEE_JSON}"                                      | tee -a "${SUMMARY}"
echo "               ${LB_JSON}"                                          | tee -a "${SUMMARY}"
echo "               ${VERTEX_JSON}"                                      | tee -a "${SUMMARY}"
echo "================================================================" | tee -a "${SUMMARY}"
