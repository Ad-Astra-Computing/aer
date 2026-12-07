import { describe, it, expect, vi } from 'vitest';
import { fetchUsagePolicy, fetchUsagePolicyOutcome } from './policy-fetch.js';

const OK_POLICY = {
  policy_id: '01950000-0000-7000-8000-000000000001',
  agent_id: '01950000-0000-7000-8000-000000000002',
  version: 4,
  mode: 'block',
  on_unavailable: 'fail_closed',
  llm: { denied_models: ['*-vision'], max_calls_per_session: 50 },
};

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    body: { cancel: async () => {} },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('fetchUsagePolicy', () => {
  it('retains environment scope and rejects an unreadable scope', async () => {
    const base = { baseUrl: 'https://x', agentId: OK_POLICY.agent_id, apiKey: 'k' };
    const environmentId = '01950000-0000-7000-8000-000000000003';
    const scoped = await fetchUsagePolicy({ ...base, fetchImpl: (async () =>
      jsonResponse(200, { ...OK_POLICY, scope: { environment_id: environmentId } })) as typeof fetch });
    expect(scoped?.scope).toEqual({ environment_id: environmentId });
    const malformed = await fetchUsagePolicy({ ...base, fetchImpl: (async () =>
      jsonResponse(200, { ...OK_POLICY, scope: { environment_id: 3 } })) as typeof fetch });
    expect(malformed).toBeNull();
  });

  it('GETs the agent usage-policy with the tenant bearer token', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, OK_POLICY));
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://aer-api.example.com/',
      agentId: OK_POLICY.agent_id,
      apiKey: 'secret-key',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://aer-api.example.com/v1/agents/${OK_POLICY.agent_id}/usage-policy`);
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer secret-key');
    expect(policy).toMatchObject({ policy_id: OK_POLICY.policy_id, version: 4, mode: 'block' });
    expect(policy?.llm?.denied_models).toEqual(['*-vision']);
  });

  it('retains the server environment scope instead of applying a scoped policy everywhere', async () => {
    const environmentId = '01950000-0000-7000-8000-000000000003';
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ...OK_POLICY, scope: { environment_id: environmentId } }));
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: OK_POLICY.agent_id, apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy?.scope).toEqual({ environment_id: environmentId });
  });

  it('does not turn a malformed scope into an unscoped policy', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ...OK_POLICY, scope: { environment_id: 4 } }));
    const outcome = await fetchUsagePolicyOutcome({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(outcome).toEqual({ status: 'unavailable' });
  });

  it('returns null on 404 (no policy configured)', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(404, { error: 'not_found' }));
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy).toBeNull();
  });

  it('returns null on a network error (fail-open: no mode known)', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy).toBeNull();
  });

  it('returns null on a non-2xx / non-404 status', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(500, { error: 'boom' }));
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy).toBeNull();
  });

  it('returns null on malformed JSON', async () => {
    const bad = { ...jsonResponse(200, {}), json: async () => { throw new Error('bad json'); } } as unknown as Response;
    const fetchImpl = vi.fn(async () => bad);
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy).toBeNull();
  });

  it('returns null when required fields are missing / wrong type', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { mode: 'block' })); // no policy_id/version
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy).toBeNull();
  });

  it('rejects an unknown mode rather than silently treating it as off', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ...OK_POLICY, mode: 'nonsense' }));
    const outcome = await fetchUsagePolicyOutcome({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(outcome).toEqual({ status: 'unavailable' });
  });

  it('returns null when no agentId is configured', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, OK_POLICY));
    const policy = await fetchUsagePolicy({
      baseUrl: 'https://x', agentId: undefined, apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(policy).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('fetchUsagePolicyOutcome tells no policy from a fetch that failed', () => {
  const run = (fetchImpl: () => Promise<Response>) =>
    fetchUsagePolicyOutcome({ baseUrl: 'https://x', agentId: OK_POLICY.agent_id, apiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch });

  it('404 is an answer: no policy', async () => {
    expect(await run(async () => jsonResponse(404, { error: 'not_found' }))).toEqual({ status: 'none' });
  });

  it('a policy is an answer', async () => {
    const out = await run(async () => jsonResponse(200, OK_POLICY));
    expect(out).toMatchObject({ status: 'policy', policy: { policy_id: OK_POLICY.policy_id, mode: 'block', on_unavailable: 'fail_closed' } });
  });

  it.each([
    ['another agent', { agent_id: '01950000-0000-7000-8000-000000000099' }],
    ['missing agent ID', { agent_id: undefined }],
    ['malformed agent ID', { agent_id: 'agent-1' }],
    ['malformed policy ID', { policy_id: 'p' }],
    ['malformed scoped environment ID', { scope: { environment_id: 'env-a' } }],
  ])('rejects a policy with %s', async (_name, override) => {
    expect(await run(async () => jsonResponse(200, { ...OK_POLICY, ...override }))).toEqual({ status: 'unavailable' });
  });

  it.each([
    ['unknown mode', { mode: 'unknown' }],
    ['unknown unavailable setting', { on_unavailable: 'maybe' }],
    ['missing unavailable setting', { on_unavailable: undefined }],
    ['invalid version', { version: 0 }],
    ['null LLM rules', { llm: null }],
  ])('malformed policy metadata is unavailable: %s', async (_name, override) => {
    expect(await run(async () => jsonResponse(200, { ...OK_POLICY, ...override }))).toEqual({ status: 'unavailable' });
  });

  it.each([
    ['reviewer regression: numeric denied model', { denied_models: [42] }],
    ['mixed allowed model types', { allowed_models: ['gpt-*', 42] }],
    ['non-array denylist', { denied_models: 'gpt-*' }],
    ['empty pattern', { allowed_models: [''] }],
    ['oversized pattern', { denied_models: ['x'.repeat(201)] }],
    ['too many patterns', { allowed_models: Array(101).fill('m') }],
    ['negative call budget', { max_calls_per_session: -1 }],
    ['fractional call budget', { max_calls_per_session: 1.5 }],
    ['wrong token budget type', { max_tokens_per_session: '10' }],
    ['oversized token budget', { max_tokens_per_session: 1_000_000_000_001 }],
    ['unknown rule field', { max_cost_per_session: 1 }],
    ['array-shaped rules', []],
  ])('malformed present LLM rules are unavailable: %s', async (_name, llm) => {
    expect(await run(async () => jsonResponse(200, { ...OK_POLICY, llm }))).toEqual({ status: 'unavailable' });
  });

  it('accepts valid empty and bounded LLM rules from the server', async () => {
    const out = await run(async () => jsonResponse(200, {
      ...OK_POLICY,
      llm: { allowed_models: [], denied_models: ['gpt-*'], max_calls_per_session: 0, max_tokens_per_session: 1_000_000_000_000 },
    }));
    expect(out).toMatchObject({ status: 'policy', policy: { llm: {
      allowed_models: [], denied_models: ['gpt-*'], max_calls_per_session: 0, max_tokens_per_session: 1_000_000_000_000,
    } } });
  });

  it('a network error, a 5xx, a 401 and a body it cannot read are not answers', async () => {
    expect(await run(async () => { throw new Error('ECONNREFUSED'); })).toEqual({ status: 'unavailable' });
    expect(await run(async () => jsonResponse(503, {}))).toEqual({ status: 'unavailable' });
    expect(await run(async () => jsonResponse(401, {}))).toEqual({ status: 'unavailable' });
    expect(await run(async () => new Response('not json', { status: 200 }))).toEqual({ status: 'unavailable' });
    expect(await run(async () => jsonResponse(200, { version: 'x' }))).toEqual({ status: 'unavailable' });
  });

  it('an aborted first fetch is unavailable', async () => {
    const fetchImpl = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    const out = await fetchUsagePolicyOutcome({
      baseUrl: 'https://x', agentId: 'a', apiKey: 'k', timeoutMs: 10,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(out).toEqual({ status: 'unavailable' });
  });

  it('no agent is an answer: there is nothing to govern', async () => {
    expect(await fetchUsagePolicyOutcome({ baseUrl: 'https://x', apiKey: 'k' })).toEqual({ status: 'none' });
  });

  // CVE-2026-111497: fetch() decodes a Brotli body lazily on first read, and a
  // hostile server picks Content-Encoding regardless of what was requested.
  // A compressed response must never be read; this is fail-open, like any
  // other unreadable response.
  it('a compressed response is not an answer, and its body is never read', async () => {
    let bodyRead = false;
    const res = jsonResponse(200, OK_POLICY, { 'content-encoding': 'br' });
    res.json = (async () => { bodyRead = true; return OK_POLICY; }) as typeof res.json;
    const out = await run(async () => res);
    expect(out).toEqual({ status: 'unavailable' });
    expect(bodyRead).toBe(false);
  });
});
