---
'@adastracomputing/aer': patch
---

Request uncompressed responses during device sign-in, tenant API operations and project linking while retaining the response compression safety guard. Require UUIDs for linked agents and environments, show environment names when available, and refuse malformed or symlinked project configs while writing updates atomically. Preserve stored credentials when revocation fails.
