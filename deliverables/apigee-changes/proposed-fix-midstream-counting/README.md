# Proposed Fix — Drop-Safe Streaming Token Counting

Closes the **critical gap (Finding #3)**: a client that drops an SSE connection
mid-stream is charged **0 tokens**, because the upstream proxy debits the quota only
on the final `message_delta` frame. See the main report (§6, and the "Upstream Issue
Report" appendix) for the empirical proof (complete stream = 2,021 tokens vs. dropped
stream = 0 tokens, both `response_code=200`).

> ⚠️ **Status: PROPOSED — not yet live-validated.** This is a reference implementation
> with sound logic and clear trade-offs. It must be deployed to a **separate test
> proxy** and re-run against the mid-stream-drop scenario before any production use.

## How it works

The fix moves from **"count once at the end"** to **incremental, drop-safe counting**:

| SSE event | Action | Why |
|-----------|--------|-----|
| `message_start` | Charge **input tokens immediately** (authoritative) | Prompt tokens are committed the moment generation starts — even an instant drop now debits the (often large) input cost. This is the biggest anti-abuse lever. |
| `content_block_delta` | **Estimate** output tokens from text length, charge in **batches** (≥ `CHARGE_THRESHOLD`) | A dropped stream still debits output produced up to the drop point, while bounding the number of quota writes. |
| `message_delta` (final) | **True-up** to the authoritative `output_tokens` | A complete stream converges to the exact total. |

Each event sets `delta_token_count` (charge amount) + `is_usage_event` (whether to
charge now). `LTQ-TokenCount` runs on `is_usage_event=true` with
`LLMTokenUsageSource={delta_token_count}`.

## Files

| File | Replaces / patches |
|------|--------------------|
| `resources/jsc/ExtractEventTokens.js` | upstream `apiproxy/resources/jsc/ExtractEventTokens.js` |
| `policies/LTQ-TokenCount.xml` | upstream `apiproxy/policies/LTQ-TokenCount.xml` (usage source → `{delta_token_count}`) |
| `targets-default.xml.eventflow-snippet.xml` | the `<EventFlow>` block in `apiproxy/targets/default.xml` (condition → `is_usage_event=true`) |

## Trade-offs & tuning

- **Accuracy:** output is *estimated* from text length (Anthropic sends no per-delta
  token count) and *trued-up* to the authoritative value on clean completion. For a
  **quota / abuse guard** an estimate is appropriate; it is not a billing system.
- **Performance:** `LTQ-TokenCount` now runs ~`1 + ceil(output/CHARGE_THRESHOLD) + 1`
  times per streamed response instead of once. With `Distributed+Synchronous=true`
  each call is a strongly-consistent write. Tune `CHARGE_THRESHOLD` (default 256) up
  to reduce writes, or make the incremental charges `Synchronous=false` and keep only
  the final true-up synchronous.
- **`CHARS_PER_TOKEN`** (default 4) is a coarse approximation; adjust per observed
  ratio if needed.

## Deploy & validate (recommended before production)

1. Copy these files over an upstream checkout, into a **separate** proxy bundle
   (e.g. `llm-token-limits-fixed`) — do **not** overwrite the production proxy first.
2. Deploy the test proxy; point a client at it.
3. Re-run the mid-stream-drop test:
   - Complete request → confirm final debit ≈ authoritative `total_tokens`.
   - `curl --max-time 2` (drop mid-stream) → confirm the quota is debited a **non-zero**
     partial amount (input + output produced so far), **not** 0.
4. Confirm normal streams still converge to the authoritative total in Cloud Logging.
5. Only then roll into the main proxy.
