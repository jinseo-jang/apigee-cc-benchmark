/**
 * loadtest-phase2.js — Phase 2: 2,000-identity per-user quota isolation test
 *
 * Extends the hardened loadtest.js with:
 *   - SharedArray of 2,000 distinct fake developer emails from fake-emails.csv
 *   - Per-iteration rotating identity: iterationInTest % 2000
 *   - x-test-user-email header so Apigee buckets quota per identity
 *   - x-loadtest-secret header from __ENV.LOADTEST_SECRET
 *   - Target: BYPASS proxy basepath (<LOADTEST_PROXY>)
 *
 * Preserves all Task 8 error taxonomy counters and latency trends from loadtest.js.
 *
 * ENV variables
 *   APIKEY           Apigee API key           (required)
 *   LOADTEST_SECRET  shared secret for bypass  (required)
 *   SCENARIO         ramping | constant        (default: constant)
 *   RATE             requests/s               (default: 5, constant scenario only)
 *   PRE_VUS          preAllocatedVUs          (default: 10, constant scenario only)
 *   MAX_VUS          maxVUs                   (default: 800)
 */

import sse       from 'k6/x/sse';
import http      from 'k6/http';
import { Trend, Counter } from 'k6/metrics';
import { SharedArray }    from 'k6/data';
import exec               from 'k6/execution';

// ── Identity pool — loaded once, shared across all VUs ────────────────────────
const emails = new SharedArray('fake-emails', function () {
  // __ENV.K6_NO_SETUP is not set in data loaders; use open() directly.
  const raw = open('./fake-emails.csv');           // read CSV at init time
  const lines = raw.split('\n');
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (i === 0) continue;                         // skip header row ("email")
    if (line.length > 0) result.push(line);
  }
  return result;                                   // 2000 email strings
});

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
const MAX_VUS  = parseInt(__ENV.MAX_VUS || '800', 10);
const SCENARIO = __ENV.SCENARIO || 'constant'; // 'constant' | 'ramping'

const PROJECT  = '<PROJECT_ID>';
const LOCATION = 'global';

// Phase 2 BYPASS basepath — <LOADTEST_PROXY>
const TARGET_URL = `https://<APIGEE_HOST>/v2/samples/<LOADTEST_PROXY>/v1/projects/${PROJECT}/locations/${LOCATION}/publishers/anthropic/models/${MODEL}:streamRawPredict`;

// ── k6 options ────────────────────────────────────────────────────────────────
// SCENARIO=ramping: ramp 5→10→20→40→60→80→100 rps, 45 s each (~3 min 45 s).
//   preAllocatedVUs=200 (headroom for 100 rps × ~2s avg lat), maxVUs=800.
// SCENARIO=constant (default): constant-arrival-rate driven by RATE/PRE_VUS/MAX_VUS.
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
  const res = http.get('http://127.0.0.1:8080/token');
  if (res.status !== 200) {
    throw new Error(`Token server error: ${res.status} ${res.body}`);
  }
  return { token: res.body.trim() };
}

// ── Main VU iteration ─────────────────────────────────────────────────────────
export default function (data) {
  const token         = data.token;
  const apikey        = __ENV.APIKEY          || '';
  const loadtestSecret = __ENV.LOADTEST_SECRET || '';

  // ── Rotating identity: spread evenly across all 2,000 emails ─────────────
  const identityIndex = exec.scenario.iterationInTest % 2000;
  const userEmail     = emails[identityIndex];

  // ── Headers ───────────────────────────────────────────────────────────────
  const headers = {
    'Content-Type':       'application/json',
    'Authorization':      `Bearer ${token}`,
    'x-apikey':           apikey,
    'x-test-user-email':  userEmail,
    'x-loadtest-secret':  loadtestSecret,
  };

  // ── Request body (same as loadtest.js) ───────────────────────────────────
  const payload = JSON.stringify({
    anthropic_version: 'vertex-2023-10-16',
    messages: [{ role: 'user', content: 'Write a short poem about load testing.' }],
    max_tokens: 256,
    stream: true,
  });

  const sseParams = { method: 'POST', headers, body: payload };

  // ── Per-iteration accumulators ────────────────────────────────────────────
  const t0            = Date.now();
  let firstTokenAt    = 0;
  let outputTokens    = 0;
  let messageStopSeen = false;
  let bodyCapture     = ''; // SSE event.data lines (happy path or SSE-wrapped 429)
  let errorCapture    = ''; // error strings incl. "unknown event: <JSON body line>"
  let timedOut        = false;
  let connReset       = false;

  // ── SSE open ──────────────────────────────────────────────────────────────
  const res = sse.open(TARGET_URL, sseParams, function (client) {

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

  // ── Guard: sse.open returned null ─────────────────────────────────────────
  if (res == null) {
    c_null_res.add(1);
    return;
  }

  const t1      = Date.now();
  const status  = res.status || 0;
  const errMsg  = res.error  || '';
  const combined = bodyCapture + errorCapture + errMsg;

  // ── Error taxonomy ────────────────────────────────────────────────────────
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
    const body429 = get429Body(TARGET_URL, headers, payload, combined);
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

  // ── TPOT ──────────────────────────────────────────────────────────────────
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
