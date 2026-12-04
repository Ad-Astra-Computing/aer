// Best-effort fetch of the agent's usage policy at session open.
//
// GET ${baseUrl}/v1/agents/${agentId}/usage-policy with the tenant API key. This
// MUST NEVER throw or block session open: any failure (network, non-2xx,
// malformed) yields null, which disables enforcement (fail-open). A fetch you
// could not complete has no mode, and this feature is a cost control not a
// security boundary, so the default on any fetch failure is fail-open.
//
// The caller passes a PRISTINE fetch (the collector's stashed pre-patch fetch)
// so the policy fetch never re-instruments the collector's own traffic.

import type { PolicyMode, UsagePolicy, UsagePolicyLlm } from './policy.js';

// CVE-2026-111497 (Node Brotli decoder OOB write, RCE-capable): fetch() decodes
// a body lazily on first read, based on the server's own Content-Encoding, and
// a hostile server picks that header regardless of what was requested. This
// endpoint is operator-configured but still an external server whose bytes
// this process does not control, so the body is never read until this passes.
async function assertUncompressed(res: Response): Promise<void> {
  const enc = res.headers.get('content-encoding');
  if (enc !== null && enc.toLowerCase() !== 'identity') {
    await res.body?.cancel().catch(() => {});
    throw new Error(`refusing a response compressed as '${enc}' (CVE-2026-111497)`);
  }
}

export interface FetchUsagePolicyOptions {
  baseUrl: string;
  agentId?: string | undefined;
  apiKey?: string | undefined;
  fetchImpl?: typeof fetch;
  /** Time-bound the fetch so it never stalls session open. Default 3000ms. */
  timeoutMs?: number;
}

const VALID_MODES: readonly PolicyMode[] = ['off', 'report', 'block'];

export type UsagePolicyOutcome =
  | { status: 'policy'; policy: UsagePolicy }
  /** An answer: the agent has no policy (404), or there is no agent to govern. */
  | { status: 'none' }
  /** Not an answer: the fetch failed, timed out or returned something unreadable. */
  | { status: 'unavailable' };

/**
 * Fetch + parse the agent's usage policy, telling "no policy" (404) apart
 * from "could not find out" (network error, timeout, any other status, a
 * body it cannot read). Never throws.
 */
export async function fetchUsagePolicyOutcome(opts: FetchUsagePolicyOptions): Promise<UsagePolicyOutcome> {
  const agentId = opts.agentId;
  if (!agentId) return { status: 'none' }; // no agent → no policy to fetch
  const fetchImpl = opts.fetchImpl ?? fetch;
  const baseUrl = opts.baseUrl.replace(/\/$/, '');
  const url = `${baseUrl}/v1/agents/${encodeURIComponent(agentId)}/usage-policy`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 3000);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${opts.apiKey ?? ''}` },
      signal: controller.signal,
    });
    if (res.status === 404) return { status: 'none' };
    if (!res.ok) return { status: 'unavailable' };
    await assertUncompressed(res);
    const policy = parsePolicy((await res.json()) as unknown);
    return policy ? { status: 'policy', policy } : { status: 'unavailable' };
  } catch {
    return { status: 'unavailable' };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The policy, or null when there is none or it could not be fetched
 * (fail-open). Never throws. Use fetchUsagePolicyOutcome to tell those apart.
 */
export async function fetchUsagePolicy(opts: FetchUsagePolicyOptions): Promise<UsagePolicy | null> {
  const out = await fetchUsagePolicyOutcome(opts);
  return out.status === 'policy' ? out.policy : null;
}

function parsePolicy(json: unknown): UsagePolicy | null {
  if (!json || typeof json !== 'object') return null;
  const o = json as Record<string, unknown>;
  const policyId = o['policy_id'];
  const version = o['version'];
  if (typeof policyId !== 'string' || typeof version !== 'number') return null;
  // Trust nothing from the wire: an unrecognized mode disables enforcement.
  const rawMode = o['mode'];
  const mode: PolicyMode = VALID_MODES.includes(rawMode as PolicyMode) ? (rawMode as PolicyMode) : 'off';
  const onUnavailable = o['on_unavailable'] === 'fail_closed' ? 'fail_closed' : 'fail_open';
  const scope = parseScope(o['scope']);
  if (o['scope'] !== undefined && scope === null) return null;
  const llm = parseLlm(o['llm']);
  return {
    policy_id: policyId,
    version,
    mode,
    on_unavailable: onUnavailable,
    ...(scope ? { scope } : {}),
    ...(llm ? { llm } : {}),
  };
}

function parseScope(raw: unknown): UsagePolicy['scope'] | null {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const scope = raw as Record<string, unknown>;
  const environmentId = scope['environment_id'];
  if (environmentId === undefined && Object.keys(scope).length === 0) return {};
  if (typeof environmentId !== 'string' || environmentId.length === 0 || Object.keys(scope).length !== 1) return null;
  return { environment_id: environmentId };
}

function parseLlm(raw: unknown): UsagePolicyLlm | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const out: UsagePolicyLlm = {};
  const allowed = stringArray(o['allowed_models']);
  const denied = stringArray(o['denied_models']);
  if (allowed) out.allowed_models = allowed;
  if (denied) out.denied_models = denied;
  if (typeof o['max_tokens_per_session'] === 'number') out.max_tokens_per_session = o['max_tokens_per_session'];
  if (typeof o['max_calls_per_session'] === 'number') out.max_calls_per_session = o['max_calls_per_session'];
  return Object.keys(out).length > 0 ? out : undefined;
}

function stringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === 'string');
  return out.length > 0 ? out : undefined;
}
