// Ed25519 key handling for the verifier core. Web Crypto only, with an injectable
// verify seam so runtimes without native Ed25519 (Safari < 17) can supply a
// fallback (e.g. @noble/ed25519) WITHOUT this package taking a dependency.

import { bytesToHex, hexToBytes } from './bytes.js';

// Fixed 12-byte ASN.1 SPKI prefix for a raw Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

/**
 * Derive the AER signing-key-id from a raw Ed25519 public key: the first 16 hex
 * chars of SHA-256 over the raw 32 key bytes. MUST match
 * the server generator's signingKeyIdFromPublicKey exactly, or the
 * key-id binding check would false-reject every genuine bundle.
 */
export async function signingKeyIdFromPublicKey(publicKeyRaw: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', publicKeyRaw as unknown as ArrayBuffer);
  return bytesToHex(new Uint8Array(digest)).slice(0, 16);
}

/** Convenience wrapper taking a hex-encoded raw public key. */
export async function signingKeyIdFromPublicKeyHex(publicKeyHex: string): Promise<string> {
  return signingKeyIdFromPublicKey(hexToBytes(publicKeyHex));
}

/** Wrap a raw 32-byte Ed25519 public key in SPKI DER for crypto.subtle.importKey. */
export function rawEd25519ToSpki(raw32: Uint8Array): Uint8Array {
  if (raw32.length !== 32) throw new Error(`expected 32-byte Ed25519 key, got ${raw32.length}`);
  const der = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
  der.set(ED25519_SPKI_PREFIX, 0);
  der.set(raw32, ED25519_SPKI_PREFIX.length);
  return der;
}

/** An injectable Ed25519 verifier: (publicKeyRaw, message, signature) => valid. */
export type Ed25519Verify = (
  publicKeyRaw: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
) => Promise<boolean>;

const FIELD = (1n << 255n) - 19n;
const mod = (n: bigint): bigint => ((n % FIELD) + FIELD) % FIELD;
const pow = (base: bigint, exponent: bigint): bigint => {
  let result = 1n;
  for (let b = mod(base), e = exponent; e > 0n; e >>= 1n, b = mod(b * b)) {
    if (e & 1n) result = mod(result * b);
  }
  return result;
};
const EDWARDS_D = mod(-121665n * pow(121666n, FIELD - 2n));
const SQRT_MINUS_ONE = pow(2n, (FIELD - 1n) / 4n);

/** Decode a canonical curve point and reject the eight points of order <= 8. */
export function isSafeEd25519PublicKey(raw: Uint8Array): boolean {
  if (raw.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(raw[i]!);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= FIELD) return false;

  const y2 = mod(y * y);
  const denominator = mod(EDWARDS_D * y2 + 1n);
  if (denominator === 0n) return false;
  const x2 = mod((y2 - 1n) * pow(denominator, FIELD - 2n));
  let x = pow(x2, (FIELD + 3n) / 8n);
  if (mod(x * x) !== x2) x = mod(x * SQRT_MINUS_ONE);
  if (mod(x * x) !== x2 || (x === 0n && sign === 1n)) return false;
  if ((x & 1n) !== sign) x = mod(-x);

  // Three Edwards doublings compute [8]P. A point is weak exactly when
  // [8]P is the identity. Projective coordinates avoid field inversions.
  let X = x, Y = y, Z = 1n;
  for (let i = 0; i < 3; i++) {
    const a = mod(X * X), b = mod(Y * Y), c = mod(2n * Z * Z);
    const d = mod(-a), e = mod((X + Y) * (X + Y) - a - b);
    const g = mod(d + b), f = mod(g - c), h = mod(d - b);
    X = mod(e * f); Y = mod(g * h); Z = mod(f * g);
  }
  return X !== 0n || Y !== Z;
}

/** Apply the key safety rule before any native or injected verifier callback. */
export async function verifyEd25519Strict(
  publicKeyRaw: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
  verify: Ed25519Verify,
): Promise<boolean> {
  return isSafeEd25519PublicKey(publicKeyRaw) && signature.length === 64 &&
    verify(publicKeyRaw, message, signature);
}

/**
 * Default Ed25519 verify using crypto.subtle. Available natively in Node >= 20,
 * Cloudflare Workers and modern browsers. On a runtime without native Ed25519
 * (older Safari) importKey throws; callers should inject a fallback via the
 * `ed25519Verify` option instead of this default.
 */
export const subtleEd25519Verify: Ed25519Verify = async (publicKeyRaw, message, signature) => {
  const key = await crypto.subtle.importKey(
    'spki',
    rawEd25519ToSpki(publicKeyRaw) as unknown as ArrayBuffer,
    { name: 'Ed25519' },
    false,
    ['verify'],
  );
  return crypto.subtle.verify(
    'Ed25519',
    key,
    signature as unknown as ArrayBuffer,
    message as unknown as ArrayBuffer,
  );
};
