---
"@adastracomputing/aer-hooks": patch
---

Retry Codex token usage when neither its rollout turn nor the triggering hook
identifies a model. Clear cached turn and provider metadata after an in-place
rollout reset so later usage cannot inherit stale attribution.
