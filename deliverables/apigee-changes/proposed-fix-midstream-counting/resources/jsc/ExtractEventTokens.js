/*
 * ExtractEventTokens.js  —  DROP-SAFE streaming token accounting (proposed fix)
 * ---------------------------------------------------------------------------
 * PROBLEM (upstream): the original version set `is_final_usage_event=true` ONLY on
 * the terminal `message_delta` frame, and `LTQ-TokenCount` was gated on that flag.
 * If a client dropped the SSE connection mid-stream, that frame never arrived, so
 * NO tokens were debited (Cloud Logging showed total_tokens=0) even though the
 * backend already generated (and billed) the tokens.
 *
 * FIX STRATEGY (incremental, drop-safe):
 *   1) message_start        -> charge INPUT tokens immediately (authoritative,
 *                              committed the moment generation starts). Even an
 *                              instant drop now debits the (often large) prompt cost.
 *   2) content_block_delta   -> estimate output tokens from text length and charge
 *                              in BATCHES (>= CHARGE_THRESHOLD) so a dropped stream
 *                              still debits output produced up to the drop point,
 *                              while bounding the number of quota writes.
 *   3) message_delta (final) -> TRUE-UP to the authoritative output_tokens so a
 *                              COMPLETE stream converges to the exact total.
 *
 * Each event sets `delta_token_count` (how much to charge NOW) and `is_usage_event`
 * (whether LTQ-TokenCount should run this event). See the EventFlow snippet + the
 * modified LTQ-TokenCount policy (LLMTokenUsageSource = {delta_token_count}).
 *
 * NOTE: output counting is an ESTIMATE (Anthropic does not send per-delta token
 * counts). For a QUOTA (abuse guard) an estimate is acceptable; it is trued-up to
 * the authoritative value whenever the stream completes normally.
 *
 * STATUS: proposed patch — validate in a real Apigee environment before production
 * (see this folder's README). Tune CHARGE_THRESHOLD to trade accuracy vs. #writes.
 */

var CHARS_PER_TOKEN = 4;     // rough Anthropic tokenizer approximation
var CHARGE_THRESHOLD = 256;  // charge accumulated output estimate every N tokens

function estTokens(text) {
    if (!text) return 0;
    return Math.ceil(String(text).length / CHARS_PER_TOKEN);
}
function num(v) { var n = parseInt(v, 10); return isNaN(n) ? 0 : n; }

// running state (persisted across events in flow variables)
var inputCharged   = context.getVariable("input_charged") === "true";
var estOutputTotal = num(context.getVariable("est_output_total"));   // all output est so far
var outputCharged  = num(context.getVariable("output_charged"));     // output already debited

// per-event outputs (consumed by the EventFlow this iteration)
context.setVariable("is_usage_event", false);
context.setVariable("delta_token_count", 0);
context.setVariable("is_final_usage_event", false);

var dataStr = context.getVariable("response.event.current.data");
if (dataStr) {
    try {
        var d = JSON.parse(dataStr);
        if (d && d.type === "message_start" && d.message && d.message.usage) {
            var inTok = d.message.usage.input_tokens || 0;
            context.setVariable("input_token_count", java.lang.Integer.valueOf(inTok));
            if (!inputCharged && inTok > 0) {
                context.setVariable("delta_token_count", java.lang.Integer.valueOf(inTok));
                context.setVariable("is_usage_event", true);
                context.setVariable("input_charged", "true");
            }
        } else if (d && d.type === "content_block_delta" && d.delta && d.delta.text) {
            estOutputTotal += estTokens(d.delta.text);
            context.setVariable("est_output_total", java.lang.Integer.valueOf(estOutputTotal));
            var pending = estOutputTotal - outputCharged;
            if (pending >= CHARGE_THRESHOLD) {
                context.setVariable("delta_token_count", java.lang.Integer.valueOf(pending));
                context.setVariable("is_usage_event", true);
                context.setVariable("output_charged", java.lang.Integer.valueOf(estOutputTotal));
            }
        } else if (d && d.type === "message_delta" && d.usage) {
            var finalOut = d.usage.output_tokens || 0;
            var inTok2   = d.usage.input_tokens || num(context.getVariable("input_token_count"));
            var trueUp   = finalOut - outputCharged;                 // reconcile estimate -> authoritative
            if (trueUp > 0) {
                context.setVariable("delta_token_count", java.lang.Integer.valueOf(trueUp));
                context.setVariable("is_usage_event", true);
                context.setVariable("output_charged", java.lang.Integer.valueOf(finalOut));
            }
            // authoritative totals for logging / data collectors
            context.setVariable("prompt_token_count", java.lang.Integer.valueOf(inTok2));
            context.setVariable("candidates_token_count", java.lang.Integer.valueOf(finalOut));
            context.setVariable("total_token_count", java.lang.Integer.valueOf(inTok2 + finalOut));
            context.setVariable("is_final_usage_event", true);
        }
    } catch (e) {
        // ignore per-chunk JSON parse errors
    }
}
