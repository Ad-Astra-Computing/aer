import { describe, it, expect } from 'vitest';
import { signingKeyIdFromPublicKey as genKid, createInMemorySigner } from '@aer-oss/attestation-test-utils';
import { signingKeyIdFromPublicKey, subtleEd25519Verify, rawEd25519ToSpki, isSafeEd25519PublicKey, verifyEd25519Strict } from './keys.js';

describe('strict Ed25519 public-key boundary', () => {
  it('rejects canonical small-order and noncanonical point encodings', () => {
    const identity = new Uint8Array(32); identity[0] = 1;
    const orderTwo = new Uint8Array(32).fill(0xff); orderTwo[0] = 0xec; orderTwo[31] = 0x7f;
    const orderFour = new Uint8Array(32);
    const noncanonical = new Uint8Array(32).fill(0xff); noncanonical[0] = 0xed; noncanonical[31] = 0x7f;
    for (const key of [identity, orderTwo, orderFour, noncanonical, new Uint8Array(31)]) {
      expect(isSafeEd25519PublicKey(key)).toBe(false);
    }
  });

  it('passes a genuine key and signature through the injected callback', async () => {
    const signer = createInMemorySigner();
    const message = new TextEncoder().encode('strict callback boundary');
    const signature = await signer.sign(message);
    let calls = 0;
    expect(isSafeEd25519PublicKey(signer.publicKey())).toBe(true);
    expect(await verifyEd25519Strict(signer.publicKey(), message, signature, async (key, data, sig) => {
      calls++;
      return subtleEd25519Verify(key, data, sig);
    })).toBe(true);
    expect(calls).toBe(1);
  });
});

describe('signingKeyIdFromPublicKey parity with the generator', () => {
  it('derives the same key-id the server signs bundles with', async () => {
    const signer = createInMemorySigner();
    const pub = signer.publicKey();
    expect(await signingKeyIdFromPublicKey(pub)).toBe(genKid(pub));
  });

  it('is a stable 16-hex-char id', async () => {
    const signer = createInMemorySigner();
    const kid = await signingKeyIdFromPublicKey(signer.publicKey());
    expect(kid).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('subtleEd25519Verify', () => {
  it('accepts a genuine signature and rejects a tampered one', async () => {
    const signer = createInMemorySigner();
    const pub = signer.publicKey();
    const msg = new TextEncoder().encode('the message that was signed');
    const sig = await signer.sign(msg);

    expect(await subtleEd25519Verify(pub, msg, sig)).toBe(true);

    const tampered = new Uint8Array(sig);
    tampered[0] ^= 0xff;
    expect(await subtleEd25519Verify(pub, msg, tampered)).toBe(false);

    const wrongMsg = new TextEncoder().encode('a different message');
    expect(await subtleEd25519Verify(pub, wrongMsg, sig)).toBe(false);
  });

  it('wraps a raw key in a 44-byte SPKI (12-byte prefix + 32-byte key)', () => {
    const spki = rawEd25519ToSpki(new Uint8Array(32));
    expect(spki.length).toBe(44);
  });
});
