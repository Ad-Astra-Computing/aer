---
'@adastracomputing/aer-auto-node': patch
---

Refuse later model calls in block mode after an observed response exceeds the per-session token budget. The call that crosses the limit still completes because its token count is known only after the response.
