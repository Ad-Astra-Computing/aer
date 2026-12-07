import { describe, it, expect } from 'vitest';
import { parseCheckpoint, verifyCheckpoint, keyHint, keyHintHex, type CheckpointKey } from './checkpoint.js';
import { base64ToBytes, bytesToBase64 } from '../bytes.js';
import { rawEd25519ToSpki, subtleEd25519Verify } from '../keys.js';
import { createInMemorySigner } from '@aer-oss/attestation-test-utils';
import {
  REKOR_V1_SPKI_B64,
  REKOR_V1_NAME,
  REKOR_V1_CHECKPOINT,
  REKOR_V1_CHECKPOINT_TREE_SIZE,
  REKOR_V1_CHECKPOINT_ROOT_B64,
} from './fixtures.js';

const rekorKey: CheckpointKey = {
  name: REKOR_V1_NAME,
  spki: base64ToBytes(REKOR_V1_SPKI_B64),
  algorithm: 'ecdsa-p256',
};

describe('Rekor checkpoint parsing', () => {
  it('parses the header lines of a real checkpoint', () => {
    const cp = parseCheckpoint(REKOR_V1_CHECKPOINT);
    expect(cp.origin).toBe('rekor.sigstore.dev - 1193050959916656506');
    expect(cp.treeSize).toBe(REKOR_V1_CHECKPOINT_TREE_SIZE);
    expect(cp.rootHash).toEqual(base64ToBytes(REKOR_V1_CHECKPOINT_ROOT_B64));
    expect(cp.signatures).toHaveLength(1);
    expect(cp.signatures[0]!.name).toBe(REKOR_V1_NAME);
    expect(cp.signatures[0]!.keyHint).toHaveLength(4);
  });

  it('exposes the key hint as the first 4 bytes of SHA-256 over the SPKI', async () => {
    // The production checkpoint's signature line carries hint c0d23d6a.
    expect(await keyHintHex(rekorKey.spki)).toBe('c0d23d6a');
  });

  it('rejects a note with no signature block', () => {
    expect(() => parseCheckpoint('origin\n1\ncm9vdA==\n')).toThrow(/separator/);
  });

  it('rejects a note with too few header lines', () => {
    expect(() => parseCheckpoint('origin\n1\n\n— x AAAAAAA=')).toThrow(/too few/);
  });
});

describe('Rekor checkpoint verification (production wire bytes)', () => {
  it('verifies the real production checkpoint signature', async () => {
    const res = await verifyCheckpoint(REKOR_V1_CHECKPOINT, [rekorKey]);
    expect(res.valid).toBe(true);
    expect(res.signedBy).toBe(REKOR_V1_NAME);
    expect(res.treeSize).toBe(REKOR_V1_CHECKPOINT_TREE_SIZE);
  });

  it('rejects a checkpoint whose body was tampered', async () => {
    // Flip the tree size; the signature no longer covers this body.
    const tampered = REKOR_V1_CHECKPOINT.replace('1506280580', '1506280581');
    const res = await verifyCheckpoint(tampered, [rekorKey]);
    expect(res.valid).toBe(false);
  });

  it('rejects when no pinned key matches the signer name', async () => {
    const res = await verifyCheckpoint(REKOR_V1_CHECKPOINT, [
      { ...rekorKey, name: 'someone.else.dev' },
    ]);
    expect(res.valid).toBe(false);
  });

  it('rejects when the pinned key is the wrong key (hint mismatch)', async () => {
    // A different but structurally valid P-256 SPKI: hint won't match, so we never
    // even reach the crypto check.
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const other = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
    const res = await verifyCheckpoint(REKOR_V1_CHECKPOINT, [
      { name: REKOR_V1_NAME, spki: other, algorithm: 'ecdsa-p256' },
    ]);
    expect(res.valid).toBe(false);
  });

  it('returns valid=false (no throw) on a structurally broken note', async () => {
    const res = await verifyCheckpoint('not a checkpoint', [rekorKey]);
    expect(res.valid).toBe(false);
  });
});

describe('Ed25519 checkpoint callback boundary', () => {
  async function noteFor(spki: Uint8Array, signature: Uint8Array): Promise<string> {
    const body = 'example.test\n1\n' + bytesToBase64(new Uint8Array(32)) + '\n';
    const hinted = new Uint8Array(4 + signature.length);
    hinted.set(await keyHint(spki));
    hinted.set(signature, 4);
    return body + '\n— example.test ' + bytesToBase64(hinted) + '\n';
  }

  it('rejects an identity-point log key before a permissive callback', async () => {
    const identity = new Uint8Array(32); identity[0] = 1;
    const spki = rawEd25519ToSpki(identity);
    const note = await noteFor(spki, new Uint8Array(64));
    let calls = 0;
    const result = await verifyCheckpoint(note, [{ name: 'example.test', spki, algorithm: 'ed25519' }],
      async () => { calls++; return true; });
    expect(result.valid).toBe(false);
    expect(calls).toBe(0);
  });

  it('accepts an ordinary signed Ed25519 checkpoint', async () => {
    const signer = createInMemorySigner();
    const spki = rawEd25519ToSpki(signer.publicKey());
    const body = 'example.test\n1\n' + bytesToBase64(new Uint8Array(32)) + '\n';
    const note = await noteFor(spki, await signer.sign(new TextEncoder().encode(body)));
    const result = await verifyCheckpoint(note, [{ name: 'example.test', spki, algorithm: 'ed25519' }], subtleEd25519Verify);
    expect(result.valid).toBe(true);
  });
});
