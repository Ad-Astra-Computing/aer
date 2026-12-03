# Historical hybrid re-anchoring proposal

This is the interoperability contract proposed for ADR-017's historical sweep.
It is **not a production activation decision**. The public Rekor service's
deployed version and acceptance of this entry have not been established.

## Record and envelope

Keep the original bundle bytes, Ed25519 signature, canonical hash, and original
anchor immutable. Create a separate re-anchor attestation with this JSON payload:

```json
{
  "_type": "https://aer.dev/attestation/historical-reanchor/v1",
  "aer_id": "<original aer_id>",
  "canonical_hash": "<64 lowercase hex characters>",
  "original_signature": {
    "alg": "ed25519",
    "signature": "<original base64 Ed25519 signature>",
    "signing_key_id": "<original Ed25519 key id>"
  },
  "original_anchor_uuid": "<original Rekor UUID, if one exists>"
}
```

The `original_anchor_uuid` is optional and identifies the earlier anchor; it
does not replace verification of that anchor. A verifier must compare the other
fields with the **original, verified bundle**, including the exact original
signature bytes and signing key id. The re-anchor's signer is a separate
identity from the original bundle signer.

Encode the payload as UTF-8 JSON, then make a DSSE envelope with
`payloadType` `application/vnd.aer.historical-reanchor+json` and the payload
encoded as standard base64. Sign the same DSSE pre-authentication encoding
`PAE(payloadType, payloadBytes)` twice: once with the re-anchor Ed25519 key
and once with the re-anchor ML-DSA-65 key. Put both signatures in the envelope,
each with a distinct pinned key id. The two signatures cover identical payload
bytes. The envelope is stored alongside the new Rekor evidence, separately
from the original bundle and anchor.

For Rekor v1 `dsse/0.0.1`, propose:

```json
{
  "kind": "dsse",
  "apiVersion": "0.0.1",
  "spec": {
    "proposedContent": {
      "envelope": "<the DSSE envelope serialized as a JSON string>",
      "verifiers": [
        "<base64 of PEM Ed25519 PUBLIC KEY>",
        "<base64 of PEM ML-DSA-65 PUBLIC KEY>"
      ]
    }
  }
}
```

The log verifies **every** DSSE signature before accepting a proposed entry.
It stores hashes of the envelope and payload, plus each signature and its
canonicalized verifier, sorted by base64 signature text. It does not store the
full envelope; AER must retain the exact envelope bytes. It does not validate
the historical claim inside the payload, so AER must verify that claim.

## Offline verification requirements

The re-anchor is valid only when all of these hold:

1. The original bundle still verifies under a pinned original Ed25519 key.
2. The re-anchor payload equals that bundle's `aer_id`, canonical hash,
   original signature bytes, and original signing key id. If the earlier anchor
   UUID is present, it equals the original anchor's UUID.
3. Both re-anchor DSSE signatures verify over the exact same PAE under **two
   separately pinned keys**, one Ed25519 and one ML-DSA-65. Distinct key ids
   and expected algorithms are required. Extra or missing signatures fail.
4. The new Rekor body commits to the payload hash, both signature bytes, and
   their verifier keys. Its exact bytes hash to the proven leaf; a pinned Rekor
   checkpoint key verifies the inclusion proof.
5. Re-anchor time is reported only as the log's claimed integrated time unless
   the SET or another authenticated time source is verified. Inclusion under a
   signed checkpoint does not by itself authenticate `integratedTime`.

The existing `@adastracomputing/aer-verify` anchor path accepts exactly one
Ed25519 DSSE signature and binds it to the original bundle signer. It must not
be reused to claim hybrid historical re-anchoring. A separate evidence type
and verification path are needed before a sweep.

## Acceptance evidence and limits

On 2026-12-03, a local probe against the official Rekor **v1.6.5** source
(`a33fe44769f404932434f452644096ccf70861fc`, Go 1.27) generated disposable
Ed25519 and ML-DSA-65 keys. It signed one DSSE PAE with both keys and passed
the proposed entry above to `V001Entry.Unmarshal`; `Insertable()` returned
true. The command `go test ./pkg/types/dsse/v0.0.1 -run
TestAERHybridProposedContent -count=1` passed. The payload used a placeholder
original signature, confirming Rekor's acceptance checks the envelope signatures
but does not verify the historical claim. No log entry was submitted.

This proves acceptance in the tagged source's local entry handler. It does not
establish the hosted Rekor deployment version, its configured entry types, or
any service-level size and rate limits. A controlled staging-log insertion and
readback with disposable keys remains the next interoperability gate. Rekor v2
does not support DSSE entries in its standard log and currently lists no
ML-DSA-65 signing key among its default `hashedrekord` algorithms; a v2 plan
needs separate design and testing.

Primary sources: [Rekor v1 DSSE entry handler](https://github.com/sigstore/rekor/blob/v1.6.5/pkg/types/dsse/v0.0.1/entry.go),
[Rekor v1 DSSE schema](https://github.com/sigstore/rekor/blob/v1.6.5/pkg/types/dsse/v0.0.1/dsse_v0_0_1_schema.json),
[Sigstore verifier selection](https://github.com/sigstore/sigstore/blob/v1.11.4/pkg/signature/verifier.go),
[Rekor v2 client guide](https://github.com/sigstore/rekor-tiles/blob/main/CLIENTS.md).
