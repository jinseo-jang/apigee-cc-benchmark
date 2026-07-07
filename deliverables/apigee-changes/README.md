# Apigee Changes (our net modifications vs. upstream)

These are the **only files we created or modified** on top of the upstream sample
[`sidkwon/apigee-llm-token-quota`](https://github.com/sidkwon/apigee-llm-token-quota).
The full upstream repo is **not** republished here (it is an external project with
its own history/license); clone it directly from the link above and apply these changes.

All values here are sanitized: real emails, IPs, the Apigee tenant project id, and any
tokens/keys are replaced with `<..._REDACTED>` placeholders.

## What changed and why

| File | Change | Why |
|------|--------|-----|
| `terraform/main.tf` | Org/instance/KMS switched from `resource` to **`data` sources**; only new env group + attachment created | The target project already had an Apigee org + `<APIGEE_INSTANCE>` (1 org/project max) — the stock TF would fail. Reuse instead of recreate. |
| `terraform/routing.tf` | New External HTTPS LB + PSC NEG (`data.google_apigee_instance...service_attachment`) + managed SSL + DNS A record for the custom hostname | Attach a custom-domain front door to the existing instance without touching it. |
| `terraform/{variables,providers,outputs,monitoring}.tf` | Aligned to the reuse model | Support the above. |
| `apiproxy/policies/EV-ExtractTokenInfo.xml` | Added `IgnoreUnresolvedVariables=true` | ADC tokens lacking an `email` claim caused a **500** (`Invalid JSON path $.email`). |
| `apiproxy/policies/AM-SetDefaultEmail.xml` | **New** AssignMessage: default `google.email` fallback | Prevents the 500 above; gives a safe quota identifier when email is absent. |
| `apiproxy/proxies/default.xml` | Wired `AM-SetDefaultEmail` into PreFlow (conditioned on empty `google.email`) | Activate the fallback. |
| `deploy-<PROXY_NAME>.sh` | Use `CLOUDSDK_AUTH_ACCESS_TOKEN` instead of interactive `gcloud auth print-access-token` | Non-interactive/automated deploy. |

## NOT included (intentionally)
- `terraform.tfstate` / `*.backup` — contain live IPs, the Apigee tenant project id, and full resource state. **Never publish.**
- `set-env.sh` — local config with the service-account email (see `set-env.sh.example` upstream).
- The upstream files we did not change.

See the main [`VALIDATION-REPORT.md`](../VALIDATION-REPORT.md) (§2, §3, §6) for the full context.
