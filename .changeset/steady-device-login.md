---
'@adastracomputing/aer': patch
---

Request uncompressed responses during device sign-in, tenant API operations and project linking while retaining the response compression safety guard. Require a UUID for linked environments so the CLI cannot write a configuration the session API will reject.
