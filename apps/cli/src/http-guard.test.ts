import { describe, expect, it, vi } from 'vitest';
import { identityFetch } from './http-guard.js';

describe('identityFetch', () => {
  it('requests identity while preserving the method, bearer token, and body', async () => {
    const underlying = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('accept-encoding')).toBe('identity');
      expect(headers.get('authorization')).toBe('Bearer test-key');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe('{"ok":true}');
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const res = await identityFetch(underlying)('https://api.test/v1/test', {
      method: 'POST', headers: { authorization: 'Bearer test-key' }, body: '{"ok":true}',
    });
    expect(await res.json()).toEqual({ ok: true });
  });

  it('refuses a server that ignores identity without reading its compressed body', async () => {
    let read = false;
    const underlying = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get('accept-encoding')).toBe('identity');
      const res = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-encoding': 'br' } });
      res.json = async () => { read = true; return {}; };
      return res;
    }) as typeof fetch;

    await expect(identityFetch(underlying)('https://api.test/v1/test')).rejects.toThrow(/CVE-2026-111497/);
    expect(read).toBe(false);
  });
});
