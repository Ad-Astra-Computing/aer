import { describe, it, expect } from 'vitest';
import {
  matchModel,
  PolicyEnforcer,
  AerPolicyError,
  type UsagePolicy,
} from './policy.js';

describe('matchModel', () => {
  it('matches exact model names', () => {
    expect(matchModel(['gpt-4o'], 'gpt-4o')).toBe(true);
    expect(matchModel(['gpt-4o'], 'gpt-4o-mini')).toBe(false);
  });

  it('matches with a trailing * wildcard', () => {
    expect(matchModel(['gpt-*'], 'gpt-4o')).toBe(true);
    expect(matchModel(['gpt-*'], 'gpt-4o-mini')).toBe(true);
    expect(matchModel(['claude-*'], 'claude-opus-4')).toBe(true);
    expect(matchModel(['gpt-*'], 'claude-opus-4')).toBe(false);
  });

  it('matches with a leading and internal * wildcard', () => {
    expect(matchModel(['*-vision'], 'gpt-4-vision')).toBe(true);
    expect(matchModel(['*-vision'], 'gpt-4o')).toBe(false);
    expect(matchModel(['gpt-*-preview'], 'gpt-4o-preview')).toBe(true);
    expect(matchModel(['gpt-*-preview'], 'gpt-4o')).toBe(false);
  });

  it('matches model names without case, as the server policy evaluator does', () => {
    expect(matchModel(['gpt-*'], 'GPT-4o')).toBe(true);
    expect(matchModel(['Claude-*'], 'claude-sonnet-4-5')).toBe(true);
    expect(new PolicyEnforcer(policy({ llm: { allowed_models: ['Claude-*'] } })).beforeCall('claude-sonnet-4-5').block).toBeNull();
    expect(new PolicyEnforcer(policy({ llm: { denied_models: ['GPT-*'] } })).beforeCall('gpt-4o').block)
      .toMatchObject({ rule: 'model_denied' });
  });

  it('a bare * matches anything', () => {
    expect(matchModel(['*'], 'anything-at-all')).toBe(true);
    expect(matchModel(['*'], '')).toBe(true);
    expect(matchModel(['*'], 'line-one\nline-two')).toBe(true);
    expect(enforcer(policy({ llm: { denied_models: ['*'] } })).beforeCall('line-one\nline-two').block)
      .toMatchObject({ rule: 'model_denied' });
  });

  it('empty patterns never match', () => {
    expect(matchModel([], 'gpt-4o')).toBe(false);
  });

  it('does not let regex metacharacters in the model leak into the match', () => {
    // A '.' in a pattern is a literal dot, not "any char".
    expect(matchModel(['a.b'], 'axb')).toBe(false);
    expect(matchModel(['a.b'], 'a.b')).toBe(true);
  });

  it('handles a policy pattern with many stars in linear time', () => {
    const pattern = '*a'.repeat(100) + 'b';
    const model = 'a'.repeat(200);
    const start = performance.now();
    expect(matchModel([pattern], model)).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

function enforcer(policy: UsagePolicy | null): PolicyEnforcer {
  return new PolicyEnforcer(policy);
}

function policy(over: Partial<UsagePolicy> = {}): UsagePolicy {
  return {
    policy_id: 'p1',
    version: 3,
    mode: 'block',
    on_unavailable: 'fail_open',
    ...over,
  };
}

describe('PolicyEnforcer.beforeCall: model rules', () => {
  it('applies an environment-scoped policy only to its exact environment', () => {
    const p = policy({ scope: { environment_id: 'env-a' }, llm: { denied_models: ['*'] } });
    expect(new PolicyEnforcer(p, { envId: 'env-a' }).beforeCall('gpt-4o').block)
      .toMatchObject({ rule: 'model_denied' });
    expect(new PolicyEnforcer(p, { envId: 'env-b' }).active).toBe(false);
    expect(new PolicyEnforcer(p, { envId: 'env-b' }).beforeCall('gpt-4o').block).toBeNull();
  });

  it('blocks when a scoped block policy has no trustworthy environment identity', () => {
    const p = policy({ scope: { environment_id: 'env-a' }, llm: { denied_models: ['*'] } });
    expect(new PolicyEnforcer(p).beforeCall('gpt-4o').block)
      .toMatchObject({ rule: 'policy_unavailable', action: 'block' });
  });

  it('does not apply an unknown-scoped token budget in report mode', () => {
    const p = policy({ mode: 'report', scope: { environment_id: 'env-a' }, llm: { max_tokens_per_session: 1 } });
    const e = new PolicyEnforcer(p);
    expect(e.beforeCall('gpt-4o').violations).toEqual([{ rule: 'policy_unavailable', action: 'report', model: 'gpt-4o' }]);
    expect(e.afterCall(5, 5)).toEqual([]);
  });

  it('block mode: denied model returns a blocking violation', () => {
    const e = enforcer(policy({ mode: 'block', llm: { denied_models: ['*-vision'] } }));
    const { violations, block } = e.beforeCall('gpt-4-vision');
    expect(block).not.toBeNull();
    expect(block).toMatchObject({ rule: 'model_denied', model: 'gpt-4-vision', action: 'block' });
    expect(violations).toHaveLength(1);
  });

  it('report mode: denied model reports but does not block', () => {
    const e = enforcer(policy({ mode: 'report', llm: { denied_models: ['*-vision'] } }));
    const { violations, block } = e.beforeCall('gpt-4-vision');
    expect(block).toBeNull();
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ rule: 'model_denied', action: 'report' });
  });

  it('allowed_models allowlist: a model not in the list is model_not_allowed', () => {
    const e = enforcer(policy({ mode: 'block', llm: { allowed_models: ['gpt-*'] } }));
    const denied = e.beforeCall('claude-opus-4');
    expect(denied.block).toMatchObject({ rule: 'model_not_allowed', model: 'claude-opus-4' });
    const ok = enforcer(policy({ mode: 'block', llm: { allowed_models: ['gpt-*'] } })).beforeCall('gpt-4o');
    expect(ok.block).toBeNull();
    expect(ok.violations).toHaveLength(0);
  });

  it('denied takes precedence over allowed', () => {
    const e = enforcer(policy({ mode: 'block', llm: { allowed_models: ['gpt-*'], denied_models: ['gpt-4-vision'] } }));
    const { block } = e.beforeCall('gpt-4-vision');
    expect(block).toMatchObject({ rule: 'model_denied' });
  });

  it('undefined model with an allowlist is model_not_allowed', () => {
    const e = enforcer(policy({ mode: 'block', llm: { allowed_models: ['gpt-*'] } }));
    const { block } = e.beforeCall(undefined);
    expect(block).toMatchObject({ rule: 'model_not_allowed' });
  });

  it('no llm rules: any model passes', () => {
    const e = enforcer(policy({ mode: 'block' }));
    expect(e.beforeCall('anything').block).toBeNull();
  });
});

describe('PolicyEnforcer.beforeCall: call budget', () => {
  it('does not consume a call slot when a block-mode model rule refuses dispatch', () => {
    const e = enforcer(policy({ mode: 'block', llm: { denied_models: ['gpt-*'], max_calls_per_session: 1 } }));
    expect(e.beforeCall('gpt-4o').block).toMatchObject({ rule: 'model_denied' });
    expect(e.beforeCall('claude-sonnet-4').block).toBeNull();
    expect(e.beforeCall('claude-sonnet-4').block).toMatchObject({ rule: 'call_budget', observed: 2 });
  });

  it('emits call_budget when the call count EXCEEDS the max', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_calls_per_session: 2 } }));
    expect(e.beforeCall('m').block).toBeNull(); // call 1
    expect(e.beforeCall('m').block).toBeNull(); // call 2
    const third = e.beforeCall('m'); // call 3 exceeds
    expect(third.block).toMatchObject({ rule: 'call_budget', limit: 2, observed: 3 });
  });

  it('report mode call budget reports and passes', () => {
    const e = enforcer(policy({ mode: 'report', llm: { max_calls_per_session: 1 } }));
    expect(e.beforeCall('m').violations).toHaveLength(0);
    const second = e.beforeCall('m');
    expect(second.block).toBeNull();
    expect(second.violations[0]).toMatchObject({ rule: 'call_budget', action: 'report', limit: 1, observed: 2 });
  });
});

describe('PolicyEnforcer.afterCall: token budget', () => {
  it('does not dispatch another call after observed usage exactly exhausts the budget', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_tokens_per_session: 5 } }));
    expect(e.beforeCall('m').block).toBeNull();
    expect(e.afterCall(2, 3)).toEqual([]);
    expect(e.beforeCall('m').block).toMatchObject({ rule: 'token_budget', limit: 5, observed: 5 });
  });

  it('does not dispatch the first call when the token budget is zero', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_tokens_per_session: 0 } }));
    expect(e.beforeCall('m').block).toMatchObject({ rule: 'token_budget', limit: 0, observed: 0 });
  });

  it('blocks the next call once an observed response has exceeded the token budget', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_tokens_per_session: 5 } }));
    expect(e.beforeCall('m').block).toBeNull();
    expect(e.afterCall(4, 4)).toMatchObject([{ rule: 'token_budget', observed: 8 }]);
    expect(e.beforeCall('m').block).toMatchObject({ rule: 'token_budget', limit: 5, observed: 8 });
  });

  it('continues to report later calls in report mode after the token budget is exceeded', () => {
    const e = enforcer(policy({ mode: 'report', llm: { max_tokens_per_session: 5 } }));
    e.beforeCall('m');
    e.afterCall(4, 4);
    expect(e.beforeCall('m').block).toBeNull();
  });

  it('emits token_budget when cumulative tokens EXCEED the max (report action in block mode, never throws)', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_tokens_per_session: 100 } }));
    expect(e.afterCall(40, 40)).toHaveLength(0); // 80 total, under
    const v = e.afterCall(30, 0); // 110 total, over
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ rule: 'token_budget', limit: 100, observed: 110, action: 'block' });
  });

  it('report mode token budget uses report action', () => {
    const e = enforcer(policy({ mode: 'report', llm: { max_tokens_per_session: 10 } }));
    const v = e.afterCall(6, 6);
    expect(v[0]).toMatchObject({ rule: 'token_budget', action: 'report', observed: 12 });
  });

  it('afterCall never throws', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_tokens_per_session: 1 } }));
    expect(() => e.afterCall(100, 100)).not.toThrow();
  });

  it('treats missing token counts as zero', () => {
    const e = enforcer(policy({ mode: 'block', llm: { max_tokens_per_session: 5 } }));
    expect(e.afterCall(undefined, undefined)).toHaveLength(0);
    expect(e.afterCall(6)).toHaveLength(1);
  });
});

describe('PolicyEnforcer: disabled paths', () => {
  it('mode off is a no-op', () => {
    const e = enforcer(policy({ mode: 'off', llm: { denied_models: ['*'], max_calls_per_session: 0, max_tokens_per_session: 0 } }));
    expect(e.beforeCall('anything')).toEqual({ violations: [], block: null });
    expect(e.afterCall(1000, 1000)).toEqual([]);
    expect(e.active).toBe(false);
  });

  it('null policy is a no-op', () => {
    const e = enforcer(null);
    expect(e.beforeCall('anything')).toEqual({ violations: [], block: null });
    expect(e.afterCall(1000, 1000)).toEqual([]);
    expect(e.active).toBe(false);
  });

  it('active is true for report and block modes', () => {
    expect(enforcer(policy({ mode: 'report' })).active).toBe(true);
    expect(enforcer(policy({ mode: 'block' })).active).toBe(true);
  });

  it('exposes policy_id and version for event payloads', () => {
    const e = enforcer(policy({ policy_id: 'abc', version: 9 }));
    expect(e.policyId).toBe('abc');
    expect(e.version).toBe(9);
  });
});

describe('AerPolicyError', () => {
  it('carries the rule + context fields', () => {
    const err = new AerPolicyError({ rule: 'model_denied', model: 'x', policyId: 'p', version: 1 });
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('AerPolicyError');
    expect(err.rule).toBe('model_denied');
    expect(err.model).toBe('x');
    expect(err.policyId).toBe('p');
    expect(err.version).toBe(1);
  });
});

describe('a policy that could not be refreshed', () => {
  const base = { policy_id: 'p', version: 3, llm: { denied_models: ['x-*'] } } as const;

  it('fail_closed in block mode refuses every call as policy_unavailable', () => {
    const e = new PolicyEnforcer({ ...base, mode: 'block', on_unavailable: 'fail_closed' }, { unavailable: true });
    const r = e.beforeCall('gpt-4o');
    expect(r.block).toMatchObject({ rule: 'policy_unavailable', action: 'block', model: 'gpt-4o' });
    expect(new AerPolicyError({ rule: 'policy_unavailable', model: 'gpt-4o', policyId: 'p', version: 3 }).message).toContain('could not be applied');
  });

  it('fail_open keeps enforcing the last good policy', () => {
    const e = new PolicyEnforcer({ ...base, mode: 'block', on_unavailable: 'fail_open' }, { unavailable: true });
    expect(e.beforeCall('gpt-4o').block).toBeNull();
    expect(e.beforeCall('x-1').block).toMatchObject({ rule: 'model_denied' });
  });

  it('report mode never refuses for it', () => {
    const e = new PolicyEnforcer({ ...base, mode: 'report', on_unavailable: 'fail_closed' }, { unavailable: true });
    expect(e.beforeCall('gpt-4o')).toEqual({ violations: [], block: null });
  });
});
