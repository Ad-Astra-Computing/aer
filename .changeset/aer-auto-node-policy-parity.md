---
"@adastracomputing/aer-auto-node": patch
---

Match model policy patterns without case sensitivity, as the AER server does.
Honor an environment-scoped policy only for the environment that opens the
session. If a scoped block policy arrives without a configured environment
identity, refuse calls rather than apply it to an unknown scope.
