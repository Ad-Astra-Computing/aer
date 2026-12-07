import { describe, it, expect, vi } from 'vitest';
import { createCollector } from './collector.js';
import { resolveConfig } from './config.js';
import { installAdapters } from './adapters/index.js';
import { AerPolicyError, type UsagePolicy } from './policy.js';
import type { CollectorEvent, SessionTransport } from './session.js';
import type { PolicyOption } from './adapters/index.js';

function recordingTransport(): { transport: SessionTransport; emitted: () => CollectorEvent[] } {
  const all: CollectorEvent[] = [];
  return {
    transport: {
      async open() {},
      async emit(events) { all.push(...events); },
      async complete() {},
      async abort() {},
    },
    emitted: () => all,
  };
}

// A fake OpenAI `create` prototype so the REAL openai adapter installs against it.
function fakeProto(impl: (...args: unknown[]) => unknown): { create: (...a: unknown[]) => unknown } {
  return { create: impl };
}

// Install the real adapters against a fake proto, threading the collector's
// policy resolver through exactly as production does.
function adapterInstaller(proto: { create: (...a: unknown[]) => unknown }) {
  return (capture: (e: CollectorEvent) => void, adapters: string[], policy?: PolicyOption | (() => PolicyOption | undefined)) =>
    installAdapters(capture, adapters, { openai: { resolveProto: () => proto } }, policy);
}

function config() {
  return resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1' }, configFile: {} });
}

function policy(over: Partial<UsagePolicy> = {}): UsagePolicy {
  return { policy_id: 'p1', version: 5, mode: 'block', on_unavailable: 'fail_open', ...over };
}

describe('collector usage-policy enforcement', () => {
  it('keeps parent and child agent policies separate across real OpenAI and Anthropic adapters', async () => {
    const openaiOriginal = vi.fn(async () => ({ model: 'GPT-4o', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const anthropicOriginal = vi.fn(async () => ({ model: 'claude-sonnet-4', usage: { input_tokens: 1, output_tokens: 1 }, content: [] }));
    const openai = fakeProto(openaiOriginal);
    const anthropic = fakeProto(anthropicOriginal);
    const fetcher = vi.fn(async ({ agentId }: { agentId?: string }) => policy({
      policy_id: agentId === 'child-agent' ? 'child-policy' : 'parent-policy',
      llm: { denied_models: agentId === 'child-agent' ? ['GPT-*'] : ['CLAUDE-*'] },
    }));
    const collector = createCollector(
      resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'parent-agent' }, configFile: { session: { strategy: 'task' } } }),
      {
        transport: recordingTransport().transport,
        patchInstaller: false,
        adapterInstaller: (capture, adapters, policyOption) => installAdapters(capture, adapters, {
          openai: { resolveProto: () => openai },
          anthropic: { resolveProto: () => anthropic },
        }, policyOption),
        sessionTransportFactory: () => recordingTransport().transport,
        policyFetcher: fetcher,
      },
    );
    await new Promise((r) => setTimeout(r, 0));

    await expect(collector.withSession({ agentId: 'parent-agent' }, async () =>
      openai.create({ model: 'GPT-4o' }))).resolves.toBeDefined();
    await expect(collector.withSession({ agentId: 'parent-agent' }, async () =>
      anthropic.create({ model: 'claude-sonnet-4' }))).rejects.toMatchObject({ rule: 'model_denied', policyId: 'parent-policy' });
    await collector.withSession({ agentId: 'child-agent' }, async () => undefined);
    await new Promise((r) => setTimeout(r, 0));
    await expect(collector.withSession({ agentId: 'child-agent' }, async () =>
      openai.create({ model: 'GPT-4o' }))).rejects.toMatchObject({ rule: 'model_denied', policyId: 'child-policy' });
    await expect(collector.withSession({ agentId: 'child-agent' }, async () =>
      anthropic.create({ model: 'claude-sonnet-4' }))).resolves.toBeDefined();
    expect(openaiOriginal).toHaveBeenCalledTimes(1);
    expect(anthropicOriginal).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('enforces an environment-scoped policy only in its matching session environment', async () => {
    const original = vi.fn(async () => ({ model: 'claude-sonnet-4', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const proto = fakeProto(original);
    const collector = createCollector(
      resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1' }, configFile: { session: { strategy: 'task' } } }),
      {
        transport: recordingTransport().transport,
        patchInstaller: false,
        adapterInstaller: adapterInstaller(proto),
        sessionTransportFactory: () => recordingTransport().transport,
        policyFetcher: async () => policy({
          mode: 'block', scope: { environment_id: 'environment-a' },
          llm: { denied_models: ['claude-*'] },
        }),
      },
    );
    await new Promise((r) => setTimeout(r, 0));

    await expect(collector.withSession({ envId: 'environment-b' }, async () =>
      proto.create({ model: 'claude-sonnet-4' }))).resolves.toBeDefined();
    await expect(collector.withSession({ envId: 'environment-a' }, async () =>
      proto.create({ model: 'claude-sonnet-4' }))).rejects.toMatchObject({ rule: 'model_denied' });
    expect(original).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing (404)', async () => null],
    ['unavailable (network/401/5xx/malformed)', async () => { throw new Error('unavailable'); }],
  ])('requireUsagePolicy refuses a %s first policy answer and later calls', async (_label, policyFetcher) => {
    const original = vi.fn(async () => ({ model: 'gpt-4o' }));
    const proto = fakeProto(original);
    const collector = createCollector(resolveConfig({
      env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1', AER_REQUIRE_USAGE_POLICY: '1' }, configFile: {},
    }), {
      transport: recordingTransport().transport, patchInstaller: false,
      adapterInstaller: adapterInstaller(proto), policyFetcher,
    });
    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));

    expect(() => proto.create({ model: 'gpt-4o' })).toThrow(AerPolicyError);
    expect(() => proto.create({ model: 'gpt-4o' })).toThrow(AerPolicyError);
    expect(original).not.toHaveBeenCalled();
  });

  it('requireUsagePolicy leaves a call outside an AER session alone', async () => {
    const original = vi.fn(async () => ({ model: 'm' }));
    const proto = fakeProto(original);
    const cfg = resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1', AER_REQUIRE_USAGE_POLICY: '1' } });
    cfg.session.strategy = 'server';
    createCollector(cfg, {
      transport: recordingTransport().transport, patchInstaller: false,
      adapterInstaller: adapterInstaller(proto), policyFetcher: async () => null,
    });
    await expect(proto.create({ model: 'm' })).resolves.toBeDefined();
    expect(original).toHaveBeenCalledTimes(1);
  });

  it('requireUsagePolicy permits a valid report policy after the first fetch', async () => {
    const original = vi.fn(async () => ({ model: 'gpt-4o' }));
    const proto = fakeProto(original);
    const collector = createCollector(resolveConfig({
      env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1', AER_REQUIRE_USAGE_POLICY: '1' }, configFile: {},
    }), {
      transport: recordingTransport().transport, patchInstaller: false,
      adapterInstaller: adapterInstaller(proto), policyFetcher: async () => policy({ mode: 'report' }),
    });
    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));
    await expect(proto.create({ model: 'gpt-4o' })).resolves.toBeDefined();
    expect(original).toHaveBeenCalledTimes(1);
  });

  it('requireUsagePolicy never dispatches when the HTTP policy contains malformed model rules', async () => {
    const original = vi.fn(async () => ({ model: 'm' }));
    const proto = fakeProto(original);
    const agentId = '01950000-0000-7000-8000-000000000002';
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      policy_id: '01950000-0000-7000-8000-000000000001', agent_id: agentId, version: 1, mode: 'block',
      on_unavailable: 'fail_closed', llm: { denied_models: [42] },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchImpl);
    try {
      const collector = createCollector(resolveConfig({
        env: { AER_API_KEY: 'k', AER_AGENT_ID: agentId, AER_REQUIRE_USAGE_POLICY: '1' },
      }), {
        transport: recordingTransport().transport, patchInstaller: false,
        adapterInstaller: adapterInstaller(proto), onError: () => undefined,
      });
      collector.capture({ event_type: 'noop', payload: {} });
      await collector.session.flush();
      await new Promise((r) => setTimeout(r, 0));
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(() => proto.create({ model: 'm' })).toThrow(AerPolicyError);
      expect(original).not.toHaveBeenCalled();
      collector.uninstall();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['missing environment', undefined],
    ['mismatched environment', 'env-b'],
  ])('requireUsagePolicy refuses a scoped report policy with %s', async (_label, envId) => {
    const original = vi.fn(async () => ({ model: 'm' }));
    const proto = fakeProto(original);
    const collector = createCollector(resolveConfig({
      env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1', AER_REQUIRE_USAGE_POLICY: '1', ...(envId ? { AER_ENV_ID: envId } : {}) },
    }), {
      transport: recordingTransport().transport, patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => policy({ mode: 'report', scope: { environment_id: 'env-a' } }),
    });
    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));
    expect(() => proto.create({ model: 'm' })).toThrow(AerPolicyError);
    expect(original).not.toHaveBeenCalled();
  });

  it('uses the session transport environment identity to ignore an out-of-scope policy', async () => {
    const { transport, emitted } = recordingTransport();
    const original = vi.fn(async () => ({ model: 'gpt-4o', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const proto = fakeProto(original);
    const scopedConfig = resolveConfig({
      env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1', AER_ENV_ID: 'env-b' }, configFile: {},
    });
    const collector = createCollector(scopedConfig, {
      transport,
      patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => policy({ scope: { environment_id: 'env-a' }, llm: { denied_models: ['*'] } }),
    });

    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));
    await proto.create({ model: 'gpt-4o' });
    await collector.session.flush();

    expect(original).toHaveBeenCalledTimes(1);
    expect(emitted().some((e) => e.event_type === 'policy.applied')).toBe(false);
    expect(emitted().some((e) => e.event_type === 'policy.violation')).toBe(false);
  });

  it('block mode: a denied model throws AerPolicyError and never calls the SDK; emits policy.applied + policy.violation', async () => {
    const { transport, emitted } = recordingTransport();
    const original = vi.fn(async () => ({ model: 'gpt-4-vision', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const proto = fakeProto(original);
    const collector = createCollector(config(), {
      transport,
      patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => policy({ mode: 'block', llm: { denied_models: ['*-vision'] } }),
    });

    // Touch the session so it opens and the policy fetch resolves.
    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0)); // let the policy fetch settle
    await collector.session.flush();

    // policy.applied recorded once.
    const applied = emitted().filter((e) => e.event_type === 'policy.applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]?.payload).toMatchObject({ policy_id: 'p1', version: 5, mode: 'block' });

    // The wrapped SDK call throws before invoking the original.
    expect(() => proto.create({ model: 'gpt-4-vision' })).toThrow(AerPolicyError);
    expect(original).not.toHaveBeenCalled();
    await collector.session.flush();

    const violation = emitted().find((e) => e.event_type === 'policy.violation');
    expect(violation?.payload).toMatchObject({ rule: 'model_denied', model: 'gpt-4-vision', action: 'block' });
  });

  it('report mode: a denied model is reported but the SDK call proceeds', async () => {
    const { transport, emitted } = recordingTransport();
    const response = { model: 'gpt-4-vision', usage: { prompt_tokens: 1, completion_tokens: 1 } };
    const original = vi.fn(async () => response);
    const proto = fakeProto(original);
    const collector = createCollector(config(), {
      transport,
      patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => policy({ mode: 'report', llm: { denied_models: ['*-vision'] } }),
    });

    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));

    const out = await proto.create({ model: 'gpt-4-vision' });
    await new Promise((r) => setTimeout(r, 0));
    await collector.session.flush();

    expect(out).toBe(response);
    expect(original).toHaveBeenCalledTimes(1);
    const violation = emitted().find((e) => e.event_type === 'policy.violation');
    expect(violation?.payload).toMatchObject({ rule: 'model_denied', action: 'report' });
    expect(emitted().some((e) => e.event_type === 'llm.completed')).toBe(true);
  });

  it('fail-open: a policy fetch that throws leaves enforcement disabled (calls pass, no policy events)', async () => {
    const { transport, emitted } = recordingTransport();
    const original = vi.fn(async () => ({ model: 'gpt-4-vision', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const proto = fakeProto(original);
    const collector = createCollector(config(), {
      transport,
      patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => { throw new Error('policy endpoint down'); },
    });

    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));

    const out = await proto.create({ model: 'gpt-4-vision' });
    await new Promise((r) => setTimeout(r, 0));
    await collector.session.flush();

    expect(out).toBeDefined();
    expect(original).toHaveBeenCalledTimes(1);
    expect(emitted().some((e) => e.event_type.startsWith('policy.'))).toBe(false);
  });

  it('no policy (null): calls pass and no policy.applied is emitted', async () => {
    const { transport, emitted } = recordingTransport();
    const original = vi.fn(async () => ({ model: 'gpt-4o', usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const proto = fakeProto(original);
    const collector = createCollector(config(), {
      transport,
      patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => null,
    });

    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));
    await proto.create({ model: 'gpt-4o' });
    await new Promise((r) => setTimeout(r, 0));
    await collector.session.flush();

    expect(original).toHaveBeenCalledTimes(1);
    expect(emitted().some((e) => e.event_type === 'policy.applied')).toBe(false);
  });

  it('token budget: a token overage in block mode is reported after the call, not thrown', async () => {
    const { transport, emitted } = recordingTransport();
    const original = vi.fn(async () => ({ model: 'gpt-4o', usage: { prompt_tokens: 4, completion_tokens: 4 } }));
    const proto = fakeProto(original);
    const collector = createCollector(config(), {
      transport,
      patchInstaller: false,
      adapterInstaller: adapterInstaller(proto),
      policyFetcher: async () => policy({ mode: 'block', llm: { max_tokens_per_session: 5 } }),
    });

    collector.capture({ event_type: 'noop', payload: {} });
    await collector.session.flush();
    await new Promise((r) => setTimeout(r, 0));

    await expect(proto.create({ model: 'gpt-4o' })).resolves.toBeDefined();
    await new Promise((r) => setTimeout(r, 0));
    await collector.session.flush();

    const budget = emitted().find((e) => e.event_type === 'policy.violation');
    expect(budget?.payload).toMatchObject({ rule: 'token_budget', observed: 8, action: 'block' });
    expect(() => proto.create({ model: 'gpt-4o' })).toThrow(AerPolicyError);
    expect(original).toHaveBeenCalledTimes(1);
    await collector.session.flush();
    expect(emitted().filter((e) => e.event_type === 'policy.violation' && e.payload['rule'] === 'token_budget')).toHaveLength(2);
  });

  it('fetches the policy when the collector starts, so the first SDK call is governed', async () => {
    const { transport } = recordingTransport();
    const original = vi.fn(async () => ({ model: 'gpt-4-vision' }));
    const proto = fakeProto(original);
    const fetcher = vi.fn(async () => policy({ mode: 'block', llm: { denied_models: ['*-vision'] } }));
    createCollector(config(), { transport, patchInstaller: false, adapterInstaller: adapterInstaller(proto), policyFetcher: fetcher });
    // Nothing has been captured and no session is open, yet the fetch has begun.
    expect(fetcher).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 0));
    // The very first call of the process, with no activity before it.
    expect(() => proto.create({ model: 'gpt-4-vision' })).toThrow(AerPolicyError);
    expect(original).not.toHaveBeenCalled();
  });

  it('every session in the process reads one fetch', async () => {
    const def = recordingTransport();
    const fetcher = vi.fn(async () => policy({ mode: 'report' }));
    const collector = createCollector(resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1' }, configFile: { session: { strategy: 'task' } } }), {
      transport: def.transport,
      patchInstaller: false,
      adapterInstaller: false,
      policyFetcher: fetcher,
      sessionTransportFactory: () => recordingTransport().transport,
    });
    for (let i = 0; i < 3; i++) {
      await collector.withSession({}, async () => { collector.capture({ event_type: 'noop', payload: {} }); });
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('offers a wait only while the first fetch is in flight, and none once it has answered', async () => {
    let answer!: (p: UsagePolicy | null) => void;
    const pending = new Promise<UsagePolicy | null>((r) => { answer = r; });
    const seen: Array<PolicyOption | undefined> = [];
    const installer = (_c: (e: CollectorEvent) => void, _a: string[], p?: PolicyOption | (() => PolicyOption | undefined)) => {
      seen.push(undefined);
      probe = typeof p === 'function' ? p : () => p;
      return { enabled: [], uninstall: () => undefined };
    };
    let probe: () => PolicyOption | undefined = () => undefined;
    const collector = createCollector(config(), { transport: recordingTransport().transport, patchInstaller: false, adapterInstaller: installer, policyFetcher: () => pending });
    collector.capture({ event_type: 'noop', payload: {} });
    expect(probe()?.ready).toBeInstanceOf(Promise);
    answer(policy({ mode: 'report' }));
    await probe()?.ready;
    await new Promise((r) => setTimeout(r, 0));
    expect(probe()?.ready).toBeUndefined();
    expect(probe()?.enforcer.mode).toBe('report');
    expect(seen).toHaveLength(1);
  });

  it('no agent or no key: nothing is fetched', async () => {
    const fetcher = vi.fn(async () => null);
    createCollector(resolveConfig({ env: { AER_AGENT_ID: 'agent-1' }, configFile: {} }), { transport: recordingTransport().transport, patchInstaller: false, adapterInstaller: false, policyFetcher: fetcher });
    createCollector(resolveConfig({ env: { AER_API_KEY: 'k' }, configFile: {} }), { transport: recordingTransport().transport, patchInstaller: false, adapterInstaller: false, policyFetcher: fetcher });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('fail_closed: a block policy that cannot be refreshed past its TTL refuses every call in new sessions', async () => {
    let now = 0;
    let down = false;
    const original = vi.fn(async () => ({ model: 'gpt-4o' }));
    const proto = fakeProto(original);
    const collector = createCollector(
      resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1' }, configFile: { session: { strategy: 'task' } } }),
      {
        transport: recordingTransport().transport,
        patchInstaller: false,
        adapterInstaller: adapterInstaller(proto),
        sessionTransportFactory: () => recordingTransport().transport,
        policyFetcher: async () => { if (down) throw new Error('unreachable'); return policy({ mode: 'block', on_unavailable: 'fail_closed', llm: { denied_models: ['nope-*'] } }); },
        now: () => now,
      },
    );
    await new Promise((r) => setTimeout(r, 0));
    const call = () => collector.withSession({}, async () => proto.create({ model: 'gpt-4o' }));
    await expect(call()).resolves.toBeDefined();
    // Past the TTL with the API down: the session that notices still runs on
    // the last good policy while its refresh fails.
    down = true;
    now = 6 * 60_000;
    await expect(call()).resolves.toBeDefined();
    await new Promise((r) => setTimeout(r, 0));
    // Every session after that is refused.
    await expect(call()).rejects.toMatchObject({ rule: 'policy_unavailable' });
    // Once the API answers again, calls go through.
    down = false;
    now += 31_000;
    await call().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 0));
    await expect(call()).resolves.toBeDefined();
    expect(original).toHaveBeenCalledTimes(3);
  });

  it('fail_open: the last good policy keeps governing when a refresh fails', async () => {
    let now = 0;
    let down = false;
    const original = vi.fn(async () => ({ model: 'gpt-4o' }));
    const proto = fakeProto(original);
    const collector = createCollector(
      resolveConfig({ env: { AER_API_KEY: 'k', AER_AGENT_ID: 'agent-1' }, configFile: { session: { strategy: 'task' } } }),
      {
        transport: recordingTransport().transport,
        patchInstaller: false,
        adapterInstaller: adapterInstaller(proto),
        sessionTransportFactory: () => recordingTransport().transport,
        policyFetcher: async () => { if (down) throw new Error('unreachable'); return policy({ mode: 'block', on_unavailable: 'fail_open', llm: { denied_models: ['nope-*'] } }); },
        now: () => now,
      },
    );
    await new Promise((r) => setTimeout(r, 0));
    down = true;
    now = 6 * 60_000;
    await collector.withSession({}, async () => undefined);
    await new Promise((r) => setTimeout(r, 0));
    await expect(collector.withSession({}, async () => proto.create({ model: 'gpt-4o' }))).resolves.toBeDefined();
    await expect(collector.withSession({}, async () => proto.create({ model: 'nope-1' }))).rejects.toMatchObject({ rule: 'model_denied' });
  });
});
