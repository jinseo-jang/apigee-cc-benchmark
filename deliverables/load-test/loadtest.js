/**
 * loadtest.js — hardened Claude SSE load test (Apigee / Vertex / Mock)
 *
 * Task 7 changes
 *   model    : claude-haiku-4-5  (cheapest; token server offline so curl
 *              verification skipped — haiku confirmed cheapest per spec)
 *   max_tokens: 256  (was 1024)
 *   x-apikey  : read from __ENV.APIKEY, never hardcoded
 *
 * Task 8 — body/header-based error taxonomy (8 k6 Counters)
 *   c_200_complete      200 + message_stop received
 *   c_200_stream_dropped 200 but stream ended without message_stop
 *   c_429_vertex        429 + body contains RESOURCE_EXHAUSTED
 *   c_429_apigee        429 + body contains QuotaViolation/LLMTokenQuota
 *   c_5xx               any 5xx (status tag recorded)
 *   c_timeout           request deadline exceeded / context timeout
 *   c_conn_reset        connection reset / TLS failure / EOF
 *   c_null_res          sse.open returned null/undefined (defensive)
 *
 * 429 body inspection mechanism
 *   xk6-sse readEvents() fires an error event ("unknown event: <line>") for
 *   every response body line that does not match SSE field syntax (id:/event:/
 *   data:/empty). For plain-JSON 429 bodies the entire JSON is emitted line-by-
 *   line into client.on('error'), so RESOURCE_EXHAUSTED and QuotaViolation are
 *   detectable in errorCapture without a second request.
 *   Fallback: when neither discriminator appears in errorCapture a companion
 *   http.post() reads the body the normal HTTP way (returns 429 but exposes
 *   .body). One extra request per 429 — acceptable since 429s are quota errors.
 *
 * ENV variables
 *   TARGET    apigee | vertex | mock   (default: vertex)
 *   RATE      requests/s               (default: 5)
 *   APIKEY    Apigee API key           (required when TARGET=apigee)
 *   PRE_VUS   preAllocatedVUs          (default: 10)
 *   MAX_VUS   maxVUs                   (default: 50)
 */

import sse  from 'k6/x/sse';
import http from 'k6/http';
import { Trend, Counter } from 'k6/metrics';

// ── Latency trends ────────────────────────────────────────────────────────────
const ttft = new Trend('ttft', true); // Time To First Token (ms)
const tpot = new Trend('tpot', true); // Time Per Output Token (ms/token)

// ── Error taxonomy counters (Task 8) ─────────────────────────────────────────
const c_200_complete       = new Counter('c_200_complete');
const c_200_stream_dropped = new Counter('c_200_stream_dropped');
const c_429_vertex         = new Counter('c_429_vertex');
const c_429_apigee         = new Counter('c_429_apigee');
const c_5xx                = new Counter('c_5xx');
const c_timeout            = new Counter('c_timeout');
const c_conn_reset         = new Counter('c_conn_reset');
const c_null_res           = new Counter('c_null_res');

// ── Static config ─────────────────────────────────────────────────────────────
const MODEL    = 'claude-haiku-4-5';
const RATE     = parseInt(__ENV.RATE    || '5',  10);
const PRE_VUS  = parseInt(__ENV.PRE_VUS || '10', 10);
const MAX_VUS  = parseInt(__ENV.MAX_VUS || '50', 10);
const SCENARIO = __ENV.SCENARIO || 'constant'; // 'constant' | 'ramping'

const PROJECT  = '<PROJECT_ID>';
const LOCATION = 'global';

// ── k6 options ────────────────────────────────────────────────────────────────
// SCENARIO=ramping: open-ended ramp to find the Vertex 429 ceiling.
//   stages: 5 → 10 → 20 → 40 → 60 req/s, 45 s each (~3 min 45 s total).
//   preAllocatedVUs=200 (headroom for 60 rps × ~3s avg lat), maxVUs=800.
// SCENARIO=constant (default): original constant-arrival-rate (RATE/PRE_VUS/MAX_VUS).
const _rampingScenario = {
  executor:        'ramping-arrival-rate',
  startRate:       5,
  timeUnit:        '1s',
  preAllocatedVUs: 200,
  maxVUs:          800,
  stages: [
    { target:   5, duration: '45s' },
    { target:  10, duration: '45s' },
    { target:  20, duration: '45s' },
    { target:  40, duration: '45s' },
    { target:  60, duration: '45s' },
    { target:  80, duration: '45s' },
    { target: 100, duration: '45s' },
  ],
};

const _constantScenario = {
  executor:        'constant-arrival-rate',
  rate:            RATE,
  timeUnit:        '1s',
  duration:        '1m',
  preAllocatedVUs: PRE_VUS,
  maxVUs:          MAX_VUS,
};

export const options = {
  scenarios: {
    arrival_scenario: SCENARIO === 'ramping' ? _rampingScenario : _constantScenario,
  },
};

// ── Setup: fetch bearer token once ───────────────────────────────────────────
export function setup() {
  const target = __ENV.TARGET || 'vertex';
  if (target === 'mock') {
    return { token: 'mock-token' }; // mock server ignores auth
  }
  const res = http.get('http://127.0.0.1:8080/token');
  if (res.status !== 200) {
    throw new Error(`Token server error: ${res.status} ${res.body}`);
  }
  return { token: res.body.trim() };
}

// ── Main VU iteration ─────────────────────────────────────────────────────────
export default function (data) {
  const token  = data.token;
  const target = __ENV.TARGET || 'vertex';
  const apikey = __ENV.APIKEY  || '';

  // URL selection
  let url;
  if (target === 'mock') {
    url = 'http://127.0.0.1:9999/';
  } else if (target === 'apigee') {
    url = `https://<APIGEE_HOST>/v2/samples/llm-token-limits/v1/projects/${PROJECT}/locations/${LOCATION}/publishers/anthropic/models/${MODEL}:streamRawPredict`;
  } else {
    url = `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/${LOCATION}/publishers/anthropic/models/${MODEL}:streamRawPredict`;
  }

  // Headers
  const headers = {
    'Content-Type':  'application/json',
    'Authorization': `Bearer ${token}`,
  };
  if (target === 'apigee' && apikey) {
    headers['x-apikey'] = apikey;
  }

  // Request body
  const payload = JSON.stringify({
    anthropic_version: 'vertex-2023-10-16',
    messages: [{ role: 'user', content: 'Write a short poem about load testing.' }],
    max_tokens: 256,
    stream: true,
  });

  const sseParams = { method: 'POST', headers, body: payload };

  // ── Per-iteration accumulators ──────────────────────────────────────────────
  const t0            = Date.now();
  let firstTokenAt    = 0;
  let outputTokens    = 0;
  let messageStopSeen = false;
  let bodyCapture     = ''; // SSE event.data lines (happy path or SSE-wrapped 429)
  let errorCapture    = ''; // error strings incl. "unknown event: <JSON body line>"
  let timedOut        = false;
  let connReset       = false;

  // ── SSE open ──────────────────────────────────────────────────────────────
  const res = sse.open(url, sseParams, function (client) {

    client.on('open', function () { /* connection established — no-op */ });

    client.on('event', function (event) {
      // Accumulate event data (covers SSE-wrapped 429 error payloads)
      if (event.data) bodyCapture += event.data + '\n';

      // TTFT — triggered by first meaningful SSE event
      if (!firstTokenAt &&
          (event.name === 'message_start' || event.name === 'content_block_delta')) {
        firstTokenAt = Date.now();
        ttft.add(firstTokenAt - t0);
      }

      // Clean-completion gate
      if (event.name === 'message_stop') {
        messageStopSeen = true;
        client.close();
        return;
      }

      // Output token count for TPOT (arrives in message_delta.usage)
      if (event.name === 'message_delta') {
        try {
          const d = JSON.parse(event.data);
          if (d && d.usage && typeof d.usage.output_tokens === 'number') {
            outputTokens = d.usage.output_tokens;
          }
        } catch (_) { /* ignore malformed delta */ }
      }
    });

    // KEY: for plain-JSON 429/5xx response bodies, xk6-sse readEvents() fires
    // this handler once per body line with "unknown event: <line>" because lines
    // like `{"error":{"status":"RESOURCE_EXHAUSTED"}}` don't match SSE field
    // syntax. errorCapture therefore contains the full body text.
    client.on('error', function (e) {
      const s = (e && typeof e.error === 'function') ? e.error()
              : (e && e.message)                     ? e.message
              : String(e);
      errorCapture += s + '\n';

      if (/timeout|deadline|context canceled/i.test(s))            timedOut  = true;
      if (/connection reset|EOF|tls|refused|broken pipe/i.test(s)) connReset = true;
    });
  });

  // ── Guard: sse.open returned null ──────────────────────────────────────────
  if (res == null) {
    c_null_res.add(1);
    return;
  }

  const t1     = Date.now();
  const status = res.status || 0;
  const errMsg = res.error  || '';
  const combined = bodyCapture + errorCapture + errMsg;

  // ── Error taxonomy ─────────────────────────────────────────────────────────
  if (timedOut || /timeout|deadline exceeded/i.test(errMsg)) {
    c_timeout.add(1);

  } else if (
    status === 0 ||
    connReset ||
    /connection reset|EOF|tls handshake|refused|broken pipe/i.test(errMsg)
  ) {
    c_conn_reset.add(1);

  } else if (status === 200) {
    if (messageStopSeen) {
      c_200_complete.add(1);
    } else {
      c_200_stream_dropped.add(1);
    }

  } else if (status === 429) {
    const body429 = get429Body(url, headers, payload, combined);
    if (/RESOURCE_EXHAUSTED/i.test(body429)) {
      c_429_vertex.add(1);
    } else if (/QuotaViolation|LLMTokenQuota/i.test(body429)) {
      c_429_apigee.add(1);
    } else {
      c_429_vertex.add(1); // unknown discriminator → conservative default
    }

  } else if (status >= 500) {
    c_5xx.add(1);
  }

  // ── TPOT ───────────────────────────────────────────────────────────────────
  if (firstTokenAt > 0 && outputTokens > 0) {
    tpot.add((t1 - firstTokenAt) / outputTokens);
  }
}

/**
 * get429Body — returns a string containing the 429 response body.
 *
 * 1. PRIMARY: `alreadyCaptured` (from SSE error/event accumulators) already
 *    contains the body lines as "unknown event: <line>" entries. If either
 *    discriminator is present, return immediately — zero extra requests.
 *
 * 2. FALLBACK: fire one companion http.post() which returns 429 but exposes
 *    .body as a plain string (unlike xk6-sse which consumes the body). This
 *    handles opaque-proxy 429s where the body is not plain-line JSON.
 */
function get429Body(url, headers, payload, alreadyCaptured) {
  if (/RESOURCE_EXHAUSTED|QuotaViolation|LLMTokenQuota/i.test(alreadyCaptured)) {
    return alreadyCaptured;
  }
  try {
    const r = http.post(url, payload, { headers: headers, responseType: 'text' });
    return (r.body || '') + ' ' + alreadyCaptured;
  } catch (_) {
    return alreadyCaptured;
  }
}
