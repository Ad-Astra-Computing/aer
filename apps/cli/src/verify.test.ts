import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse, getResponse } from 'msw';
import { generateKeyPairSync, sign as nodeCryptoSign, createHash } from 'node:crypto';
import { verifyAer } from './verify.js';
import { canonicalHash, stripIntegrity } from '@aer/schemas';

const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
const nativeMlDsa = nodeMajor! > 24 || (nodeMajor === 24 && nodeMinor! >= 7);

// Generate a real Ed25519 key pair for the test
const { publicKey: pubKeyObj, privateKey: privKeyObj } = generateKeyPairSync('ed25519');

// Extract raw 32-byte public key from SubjectPublicKeyInfo DER (last 32 bytes)
const pubKeyDer = pubKeyObj.export({ type: 'spki', format: 'der' }) as Buffer;
const pubKeyHex = pubKeyDer.slice(-32).toString('hex');

// The signing key id BINDS to the public key: sha256(rawPubkey)[:16], matching the
// server's derivation. verifyBundleSignature recomputes and asserts this (S3).
const KEY_ID = createHash('sha256').update(pubKeyDer.slice(-32)).digest('hex').slice(0, 16);
// A second, unrelated key whose pubkey does NOT derive to KEY_ID.
const otherPubKeyHex = (generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }) as Buffer).slice(-32).toString('hex');
let keyEndpointPubKeyHex = pubKeyHex;

// Build a minimal but structurally valid AER bundle
function buildBundle(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = {
    schema_version: '1.0',
    aer_id: '01900000-0000-7000-8000-000000000001',
    tenant_id: '01900000-0000-7000-8000-000000000002',
    agent_id: '01900000-0000-7000-8000-000000000003',
    agent_version: '1.0.0',
    agent_session_id: '01900000-0000-7000-8000-000000000004',
    time_window: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:01:00.000Z' },
    execution_graph: { nodes: [], edges: [] },
    observations: { events_total: 0, event_type_counts: {} },
    environment_name: 'test',
    ...overrides,
  };
  const hash = canonicalHash(base);
  // Sign raw bytes of hex hash
  const sigB64 = nodeCryptoSign(null, Buffer.from(hash, 'hex'), privKeyObj).toString('base64');
  return {
    ...base,
    integrity: {
      hash,
      signature: sigB64,
      signing_key_id: KEY_ID,
      anchored: false,
    },
  };
}

const AER_ID = '01900000-0000-7000-8000-000000000001';
let currentBundle = buildBundle();

// A trust root that PINS the test key, so the happy path (a validly-signed bundle whose
// key is trusted) reaches verified:true. Without a trust root override the CLI uses the
// builtin root, which does NOT pin this test key - so an otherwise-valid bundle verifies
// FALSE (key untrusted). That is the whole point of blocker 2: a signature that only
// checks out against a server-served key is not trusted provenance.
const TRUST = { aerSigningKeys: [{ signing_key_id: KEY_ID, public_key_hex: pubKeyHex }], rekorLogs: [] };

// Default: no anchor evidence stored (unanchored / pre-anchor). Individual tests
// override this handler when they need to exercise the anchored path.
const server = setupServer(
  http.get('http://test.local/v1/aers/:id/bundle', () => {
    return HttpResponse.json(currentBundle);
  }),
  http.get('http://test.local/v1/keys/:keyId', () => {
    return HttpResponse.json({
      signing_key_id: KEY_ID,
      sig_alg: 'ed25519',
      public_key_hex: keyEndpointPubKeyHex,
    });
  }),
  http.get('http://test.local/v1/aers/:id/anchor-evidence', () => {
    return HttpResponse.json({ error: 'anchor_evidence_unavailable' }, { status: 404 });
  }),
);

// Resolve requests against the handlers directly instead of relying on msw's
// global fetch patch: under CI load that patch occasionally missed a request,
// which then went to real DNS for test.local (EAI_AGAIN).
const mswFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const response = await getResponse(server.listHandlers(), request);
  if (!response) throw new Error(`unhandled request: ${request.method} ${request.url}`);
  return response;
};
const verify = (opts: Parameters<typeof verifyAer>[0]) => verifyAer({ fetchImpl: mswFetch, ...opts });

const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = (() => {
    throw new Error('verify tests must not reach the global fetch');
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

describe('verifyAer', () => {
  it('requests identity encoding for every verification response', async () => {
    const requested: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      expect(request.headers.get('accept-encoding')).toBe('identity');
      requested.push(new URL(request.url).pathname);
      return mswFetch(input, init);
    };
    await verifyAer({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST, fetchImpl });
    expect(requested).toEqual([
      `/v1/aers/${AER_ID}/bundle`,
      `/v1/keys/${KEY_ID}`,
      `/v1/aers/${AER_ID}/anchor-evidence`,
    ]);
  });

  it('encodes a path-traversal-shaped aer id as one opaque URL segment', async () => {
    const requestedPaths: string[] = [];
    server.use(
      http.get('http://test.local/*', ({ request }) => {
        requestedPaths.push(new URL(request.url).pathname);
        return HttpResponse.json({ error: 'not_found' }, { status: 404 });
      }),
    );
    await expect(verify({ baseUrl: 'http://test.local', aerId: '../../v1/admin/tenants' })).rejects.toThrow();
    expect(requestedPaths[0]).toBe('/v1/aers/..%2F..%2Fv1%2Fadmin%2Ftenants/bundle');
    server.resetHandlers();
  });

  it('returns verified=true for a valid bundle signed by a PINNED key', async () => {
    currentBundle = buildBundle();
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST });
    expect(result.hash_match).toBe(true);
    expect(result.signature_valid).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.canonical_hash).toBe((currentBundle.integrity as { hash: string }).hash);
  });

  it('enforces trusted PQ-required policy for a legacy bundle', async () => {
    currentBundle = buildBundle();
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST, requirePq: true });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe('pq_required');
  });

  it.skipIf(!nativeMlDsa)('rejects a hybrid bundle until the PQ key is pinned, then verifies both signatures', async () => {
    const bundle = buildBundle({ signature_profile: 'ed25519+ml-dsa-65' });
    const pair = await crypto.subtle.generateKey({ name: 'ML-DSA-65' }, true, ['sign', 'verify']);
    const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
    const hash = (bundle.integrity as Record<string, string>).hash;
    const signature = new Uint8Array(await crypto.subtle.sign('ML-DSA-65', pair.privateKey, Buffer.from(hash, 'hex')));
    const kid = createHash('sha256').update(spki).digest('hex').slice(0, 16);
    (bundle.integrity as Record<string, unknown>).pq = { alg: 'ml-dsa-65', signature: Buffer.from(signature).toString('base64'), signing_key_id: kid };
    currentBundle = bundle;
    const unpinned = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST });
    expect(unpinned.verified).toBe(false);
    expect(unpinned.reason).toBe('pq_key_not_pinned');
    const trusted = { ...TRUST, pqSigningKeys: [{ signing_key_id: kid, public_key_spki_b64: Buffer.from(spki).toString('base64') }] };
    const valid = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: trusted });
    expect(valid.verified).toBe(true);
  });

  it('verifies FALSE for a mathematically-valid bundle whose key is NOT pinned (blocker 2)', async () => {
    currentBundle = buildBundle();
    // No trustRoot override → the builtin root does not pin this test key.
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID });
    expect(result.hash_match).toBe(true);
    expect(result.signature_valid).toBe(true); // signature is mathematically valid…
    expect(result.verified).toBe(false); // …but the key is untrusted, so the verdict is false
    expect(result.reason).toBe('key_not_pinned');
  });

  it('returns hash_match=false when the bundle is tampered', async () => {
    const tampered = { ...buildBundle() } as Record<string, unknown>;
    // Mutate the bundle without updating integrity
    (tampered as Record<string, unknown>)['agent_version'] = '9.9.9';
    currentBundle = tampered;
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID });
    expect(result.hash_match).toBe(false);
    expect(result.verified).toBe(false);
  });

  it('returns signature_valid=false when integrity.signature is wrong', async () => {
    const bundle = buildBundle();
    // Overwrite signature with random bytes
    (bundle.integrity as Record<string, string>)['signature'] =
      Buffer.from('x'.repeat(64)).toString('base64');
    currentBundle = bundle;
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID });
    // hash should still match (we didn't change the bundle body)
    expect(result.hash_match).toBe(true);
    expect(result.signature_valid).toBe(false);
    expect(result.verified).toBe(false);
  });

  it('rejects a key whose public key does not derive to the claimed signing_key_id (S3 key substitution)', async () => {
    currentBundle = buildBundle();
    // The key endpoint returns a different key's pubkey than the id names.
    keyEndpointPubKeyHex = otherPubKeyHex;
    try {
      const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID });
      expect(result.verified).toBe(false);
      expect(result.signature_valid).toBe(false);
      expect(result.reason).toBe('key_id_binding_mismatch');
    } finally {
      keyEndpointPubKeyHex = pubKeyHex;
    }
  });

  it('returns key_not_found reason when the key endpoint returns 404', async () => {
    currentBundle = buildBundle();
    server.use(
      http.get('http://test.local/v1/keys/:keyId', () => {
        return HttpResponse.json({ error: 'not_found' }, { status: 404 });
      }),
    );
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID });
    expect(result.signature_valid).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.reason).toContain('key_not_found');
    // Reset the handler after this test
    server.resetHandlers();
  });

  it('rejects the bundle fetch correctly', async () => {
    server.use(
      http.get('http://test.local/v1/aers/:id/bundle', () => {
        return HttpResponse.json({ error: 'not_found' }, { status: 404 });
      }),
    );
    await expect(verify({ baseUrl: 'http://test.local', aerId: AER_ID })).rejects.toThrow(
      'failed to fetch bundle',
    );
    server.resetHandlers();
  });

  // CVE-2026-111497: fetch() decodes a Brotli body lazily on first read, and a
  // hostile AER_BASE_URL picks Content-Encoding regardless of what was
  // requested. Garbage bytes rather than real Brotli, so an unguarded read
  // would fail on JSON.parse with a DIFFERENT message than the CVE refusal,
  // proving the guard (not a parse failure) is what rejected this.
  it('refuses a compressed bundle response without reading its body', async () => {
    server.use(
      http.get('http://test.local/v1/aers/:id/bundle', () => {
        return new HttpResponse(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-encoding': 'br' },
        });
      }),
    );
    try {
      await expect(verify({ baseUrl: 'http://test.local', aerId: AER_ID })).rejects.toThrow(
        /CVE-2026-111497/,
      );
    } finally {
      server.resetHandlers();
    }
  });

  it('refuses a compressed signing-key response without reading its body', async () => {
    server.use(
      http.get('http://test.local/v1/keys/:keyId', () => {
        return new HttpResponse(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-encoding': 'br' },
        });
      }),
    );
    try {
      await expect(verify({ baseUrl: 'http://test.local', aerId: AER_ID })).rejects.toThrow(
        /CVE-2026-111497/,
      );
    } finally {
      server.resetHandlers();
    }
  });

  it('refuses a compressed anchor-evidence response without reading its body', async () => {
    server.use(
      http.get('http://test.local/v1/aers/:id/anchor-evidence', () => {
        return new HttpResponse(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-encoding': 'br' },
        });
      }),
    );
    try {
      await expect(verify({ baseUrl: 'http://test.local', aerId: AER_ID })).rejects.toThrow(
        /CVE-2026-111497/,
      );
    } finally {
      server.resetHandlers();
    }
  });

  // The 200 case above goes through assertUncompressed before .json(), but an
  // error response built its message from .text() BEFORE that check ran, so a
  // compressed body on a non-2xx bundle fetch still reached the decoder.
  it('refuses a compressed bundle error response without reading its body', async () => {
    server.use(
      http.get('http://test.local/v1/aers/:id/bundle', () => {
        return new HttpResponse(new Uint8Array([1, 2, 3]), {
          status: 500,
          headers: { 'content-encoding': 'br' },
        });
      }),
    );
    try {
      await expect(verify({ baseUrl: 'http://test.local', aerId: AER_ID })).rejects.toThrow(
        /CVE-2026-111497/,
      );
    } finally {
      server.resetHandlers();
    }
  });

  it('reports the strip-integrity canonical hash in the result', async () => {
    currentBundle = buildBundle();
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID });
    const expected = canonicalHash(stripIntegrity(currentBundle));
    expect(result.canonical_hash).toBe(expected);
  });

  it('reports anchor_status none when the bundle does not claim anchoring', async () => {
    currentBundle = buildBundle({}); // integrity.anchored = false
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST });
    expect(result.anchor_status).toBe('none');
    expect(result.anchored).toBe(false);
    expect(result.verified).toBe(true);
  });

  it('reports anchor_status claimed (not verified) when anchoring is claimed but no evidence is served', async () => {
    // A bundle claiming anchored:true whose evidence endpoint 404s (pre-backfill).
    const bundle = buildBundle();
    (bundle.integrity as Record<string, unknown>)['anchored'] = true;
    // Re-sign is unnecessary: integrity.anchored is unsigned display metadata that
    // the verifier reads only as a CLAIM, never trusts.
    currentBundle = bundle;
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST });
    expect(result.anchor_status).toBe('claimed');
    expect(result.anchored).toBe(false); // claimed is NOT cryptographically verified
    expect(result.verified).toBe(true); // but the signature merits still hold
  });

  it('reports anchor_status invalid (verified false) when the served evidence is malformed', async () => {
    const bundle = buildBundle();
    (bundle.integrity as Record<string, unknown>)['anchored'] = true;
    currentBundle = bundle;
    // The endpoint reports the stored evidence is present but corrupt.
    server.use(
      http.get('http://test.local/v1/aers/:id/anchor-evidence', () => {
        return HttpResponse.json({ schema_version: 'aer-anchor-evidence.v1', projection_status: 'malformed' });
      }),
    );
    const result = await verify({ baseUrl: 'http://test.local', aerId: AER_ID, trustRoot: TRUST });
    expect(result.anchor_status).toBe('invalid');
    expect(result.anchored).toBe(false);
    expect(result.verified).toBe(false); // corrupt anchor evidence downgrades the verdict
    server.resetHandlers();
  });
});
