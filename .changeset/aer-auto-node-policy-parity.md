---
"@adastracomputing/aer-auto-node": patch
---

Honor an environment-scoped policy only for the environment that opens the
session. If a scoped block policy arrives without a configured environment
identity, refuse calls rather than apply it to an unknown scope. Keep wildcard
matching aligned with the server for model names containing line breaks.
