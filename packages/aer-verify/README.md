# @adastracomputing/aer-verify

Independent, dependency-free verifier for [AER](https://aer.run) bundles.

An AER (Agent Execution Record) is a signed, canonical record of what an AI agent
did. This package lets anyone check that a bundle is genuine, without trusting the
server that served it and without installing a crypto stack: it recomputes the
canonical hash, verifies the Ed25519 signature and confirms the signing-key-id
binds to the public key. The same reference code runs in Node, Cloudflare Workers
and the browser.

## Install

```
npm install @adastracomputing/aer-verify
```

Moving from an earlier release? See [Upgrading](https://github.com/Ad-Astra-Computing/aer/blob/main/docs/upgrading.md#aer-verify).

Zero runtime dependencies. Uses Web Crypto (`crypto.subtle`), available in Node
>= 22, Cloudflare Workers and modern browsers.

Hybrid bundles carry a signed top-level `signature_profile: 'ed25519+ml-dsa-65'`
and `integrity.pq`. The verifier requires both signatures and an out-of-band
`pqPinnedKeys` entry `{ signing_key_id, public_key_spki_b64 }`. The PQ key ID is
the first 16 hex characters of SHA-256 over the SPKI DER public key. A runtime
without ML-DSA-65 Web Crypto support fails closed for a hybrid bundle; the
legacy Ed25519 path remains available. Callers that require quantum-resistant
verification in a runtime without native ML-DSA-65 may inject a separately
reviewed `mlDsa65Verify(spki, hashBytes, signature)` implementation. The core
does not silently fall back to Ed25519. Callers that require quantum-resistant
verification of *all* records must set `policy: { requirePq: true }`. Otherwise
an attacker who could forge Ed25519 in the future could create a fresh
legacy-format record; the marker alone cannot prove a trusted issuance cutoff.

## Verify a bundle

```ts
import { verifyAerBundle } from '@adastracomputing/aer-verify';

// `bundle` is the canonical JSON from GET /v1/aers/:id/bundle.
// `publicKeyHex` is the raw Ed25519 key from GET /v1/keys/:id. For true
// origin-independence, pass a pinned key set you obtained out of band.
const result = await verifyAerBundle(bundle, { publicKeyHex });

if (result.ok) {
  console.log('verified', result.aer_id, result.canonical_hash);
} else {
  console.error('NOT verified:', result.reasons);
}
```

### Pin the platform keys

Passing a `pinnedKeys` set is what makes verification independent of the serving
origin: a hostile server cannot substitute a self-consistent bundle+key pair,
because the key must match one you already trust.

```ts
const result = await verifyAerBundle(bundle, {
  pinnedKeys: [{ signing_key_id: '…', public_key_hex: '…', status: 'active' }],
});
result.checks.key_pinned; // true
```

### Require a pinned key, or require anchoring

`policy.requirePinnedKey` and `policy.requireAnchor` turn an optional check
into one the overall verdict fails without. Passing `pinnedKeys` already
requires the bundle's key to be one of them; `requirePinnedKey` makes that
mandatory even when you passed none. `requireAnchor` fails the verdict on a
bundle that verifies but was never anchored to the transparency log.

```ts
const result = await verifyAerBundle(bundle, {
  pinnedKeys: [{ signing_key_id: '…', public_key_hex: '…', status: 'active' }],
  policy: { requirePinnedKey: true, requireAnchor: true },
});
```

## Result

`verifyAerBundle` returns a `VerifiedAer`:

- `ok`: the policy-evaluated verdict.
- `canonical_hash`: recomputed locally, never echoed from the bundle.
- `checks`: `hash_match`, `signature_valid`, `key_id_binding`, `key_pinned` and
  an `anchor` sub-result.
- `reasons`: stable machine-readable codes (e.g. `hash_mismatch`,
  `signature_invalid`, `key_id_binding_mismatch`, `key_not_pinned`,
  `canonicalize_error`).

`verifyAerBundle` never throws, even on a malformed or attacker-shaped bundle
(unbounded nesting depth, a non-finite number, a bigint, a Date). Any such
shape fails canonicalization and comes back as a normal `ok:false` result with
`canonicalize_error` in `reasons`, rather than an uncaught exception.

## Browsers without native Ed25519

Older Safari lacks Web Crypto Ed25519. Inject a fallback (this package stays
dependency-free):

The verifier rejects malformed and small-order public keys before calling any
injected callback, including for the anchor's DSSE and Ed25519 checkpoint signatures. The callback
must still perform Ed25519 signature verification.

```ts
import * as ed from '@noble/ed25519';
await verifyAerBundle(bundle, {
  publicKeyHex,
  ed25519Verify: (pub, msg, sig) => ed.verifyAsync(sig, msg, pub, { zip215: false }),
});
```

## Transparency anchoring

Pass the record's anchor evidence (the Rekor inclusion proof, checkpoint, leaf
body and DSSE envelope served at `GET /v1/aers/:id/anchor-evidence`) together
with a pinned Rekor log key and pinned AER signing keys, and the package
verifies the whole chain offline: Merkle inclusion under the signed checkpoint,
leaf-to-body binding, body-to-envelope binding and the envelope signature over
the locally recomputed canonical hash. The `anchor` check reports one of four
states: `verified` (full chain holds), `claimed` (the bundle asserts anchoring
but no evidence is available), `invalid` (evidence is present and contradicts
the record, which fails the overall verdict) or `none`. A claim is never
trusted without evidence; `builtinTrustRoot()` supplies the pinned production
log key.

The bundle's own `integrity.anchored` flag is not covered by the signature: the
canonical hash is computed with the whole `integrity` block removed, so anyone
can flip the flag without breaking the signature. It is reported only as
`checks.anchor.claim`, for display. It can never make `anchored` true or the
status `verified`; those come only from evidence that binds the locally
recomputed hash under a pinned AER key and a pinned log key. The one place it
is read is when evidence is present but incomplete (the log body is not stored
yet, or the signing key is not pinned): a bundle that claims anchoring is then
`claimed` and one that does not is `invalid`. Flipping the flag there moves a
record only between those two states and never to `verified`; it gives nobody
anything that editing the bundle does not already give them. Treat `claimed` as
an unverified assertion and use `policy.requireAnchor` when anchoring matters.

## License

Apache-2.0
