---
'@adastracomputing/aer-verify': minor
'@adastracomputing/aer': minor
---

Verify both Ed25519 and ML-DSA-65 signatures when a bundle carries a signed
`signature_profile` marker and its matching `integrity.pq` block. Require a
pinned ML-DSA public key, reject a removed PQ block, and support an external
`requirePq` policy. Existing Ed25519 bundles remain valid.
The CLI exposes that policy with `aer verify <id> --require-pq`.
