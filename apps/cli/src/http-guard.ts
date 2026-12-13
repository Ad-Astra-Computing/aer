/** CVE-2026-111497 (Node Brotli decoder OOB write, RCE-capable): fetch()
 * decodes a body lazily on first read, based on the server's own
 * Content-Encoding, and a hostile or misconfigured endpoint picks that
 * header regardless of what was requested. Every fetch in this CLI reads
 * from an operator-configured base_url this process does not control the
 * bytes of, so none of their bodies (including an error path's) are read
 * until this passes. One shared helper rather than a copy per file, so a
 * new call site cannot silently add a fourth or fifth unguarded one. */
export async function assertUncompressed(res: Response): Promise<void> {
  const enc = res.headers.get('content-encoding');
  if (enc !== null && enc.toLowerCase() !== 'identity') {
    await res.body?.cancel().catch(() => {});
    throw new Error(`refusing a response compressed as '${enc}' (CVE-2026-111497)`);
  }
}

/** Request an identity representation and retain the response-side refusal.
 * An origin can ignore Accept-Encoding, so the header alone is never a guard. */
export function identityFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    if (init?.headers) new Headers(init.headers).forEach((value, name) => headers.set(name, value));
    headers.set('accept-encoding', 'identity');
    const res = await fetchImpl(input, { ...init, headers: Object.fromEntries(headers) });
    await assertUncompressed(res);
    return res;
  };
}

/** Ask intermediaries for the uncompressed representation, then still refuse
 * compression if a server ignores the request. The response guard remains the
 * security boundary; the header keeps ordinary Cloudflare responses usable. */
export async function fetchUncompressed(fetchImpl: typeof fetch, url: string, init?: RequestInit): Promise<Response> {
  return identityFetch(fetchImpl)(url, init);
}
