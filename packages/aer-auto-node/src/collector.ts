// Collector: wires config -> transport -> session manager, and builds the
// signed preamble (session.started, dependency.snapshot, collector.report).
//
// NOTE: the dependency snapshot and coverage report here are minimal (milestone
// 1). Milestone 4 enriches them (full lockfile-derived package list, enabled
// patches/adapters, live counters). The event SHAPES and ordering are stable.

import { AsyncLocalStorage } from 'node:async_hooks';
import type { AerAutoConfig, Principal } from './config.js';
import { createHttpTransport } from './transport.js';
import {
  createSessionManager,
  type SessionManager,
  type CollectorEvent,
  type SessionTransport,
} from './session.js';
import { installTransportPatches, type InstalledPatches, type RequestObserver } from './patches/index.js';
import { adapterRows } from './adapters/coverage.js';
import { replacedAdapters, patchRegistryMark, pendingObservations } from './adapters/llm-core.js';
import { installAdapters, patchRemainingCopies, type InstalledAdapters, type AdapterStats, type PolicyOption, type CommitOption } from './adapters/index.js';
import { commitmentKeyFromString, deriveKid } from './commitment.js';
import { buildDependencySnapshot } from './dependencies/snapshot.js';
import { resolveRunId, threadIdentity } from './run-id.js';
import { createAttestor, type Attestor } from './attestor.js';
import { PolicyEnforcer } from './policy.js';
import { fetchUsagePolicyOutcome } from './policy-fetch.js';
import { createPolicyCache } from './policy-cache.js';
import { startFrameworkObserver, type FrameworkObserver } from './frameworks/observe.js';

export const COLLECTOR_NAME = '@adastracomputing/aer-auto-node';
// Baked from package.json at build time by scripts/write-version.mjs.
export { COLLECTOR_VERSION } from './version.generated.js';
import { COLLECTOR_VERSION } from './version.generated.js';
// Event-schema contract this collector build speaks. Declared at session create
// so collector/API version skew is explicit rather than inferred at ingest.
export const SCHEMA_CAPABILITY = 'aer-events.v1';

/** Per-task identity overrides for withSession (server/task strategies). */
export interface WithSessionOpts {
  agentId?: string;
  tenantId?: string;
  envId?: string;
  baseUrl?: string;
  /** Identity this task's session runs on behalf of (P1). Overrides the
   *  process-wide AER_PRINCIPAL_* configuration for this session only. */
  principal?: Principal;
}

export interface Collector {
  config: AerAutoConfig;
  /** The default (process-strategy) session manager. */
  session: SessionManager;
  capture(event: CollectorEvent): void;
  /** Attestation token for `audience` (+ optional `scopes`, `dpop` binding) on the current session, or null. */
  getAttestationFor(audience: string, scopes?: string[], dpop?: boolean): Promise<string | null>;
  /** Synchronous cached-token read for `audience` (+ `scopes`, `dpop`), no mint, or null. */
  peekAttestationFor(audience: string, scopes?: string[], dpop?: boolean): string | null;
  complete(): Promise<void>;
  abort(): Promise<void>;
  /** Run `fn` inside a fresh AER session (task/server strategies + escape hatch). */
  withSession<T>(opts: WithSessionOpts, fn: () => T | Promise<T>): Promise<T>;
  /** Remove all installed transport patches + SDK adapters. */
  uninstall(): void;
  /** Active patch names (also reflected in collector.report). */
  enabledPatches: readonly string[];
  /** Active SDK adapter names (also reflected in collector.report). */
  enabledAdapters: readonly string[];
  /**
   * Resolves when the async adapter pass has finished. `--import` awaits the
   * register module, so the documented setup has no window; a caller invoking
   * bootstrap() by hand should await this before its first provider call.
   */
  ready: Promise<void>;
}

export interface CreateCollectorDeps {
  /** Inject the DEFAULT session's transport (tests); otherwise built from config. */
  transport?: SessionTransport;
  onError?: (err: unknown, ctx: string) => void;
  /**
   * Build a fresh transport for each `withSession` task. Defaults to an HTTP
   * transport built from config (merged with per-task overrides). Tests inject
   * a factory returning fake transports.
   */
  sessionTransportFactory?: (opts: WithSessionOpts) => SessionTransport;
  /**
   * Override patch installation. Defaults to installing the real global
   * transport patches. Tests pass a fake (or `false`) to avoid mutating globals.
   */
  patchInstaller?: ((capture: (e: CollectorEvent) => void, transports: string[], attestor?: Attestor, onRequest?: RequestObserver) => InstalledPatches) | false;
  /**
   * Override SDK adapter installation. Defaults to detecting + patching
   * installed SDKs. Tests pass `false` to avoid touching real modules.
   */
  adapterInstaller?: ((capture: (e: CollectorEvent) => void, adapters: string[], policy?: PolicyOption | (() => PolicyOption | undefined), commit?: CommitOption) => InstalledAdapters) | false;
  /**
   * Fetch the governing usage policy for a session (P3 slice 2). Defaults to the
   * best-effort HTTP fetch over the pristine fetch. Tests inject a fake to
   * exercise enforcement / fail-open without the network. Resolves null when
   * the agent has no policy; throws or rejects when it could not find out.
   */
  policyFetcher?: (opts: { baseUrl: string; agentId?: string | undefined; apiKey?: string | undefined }) => Promise<import('./policy.js').UsagePolicy | null>;
  /** Clock for the usage-policy cache (tests). */
  now?: () => number;
}

export function createCollector(config: AerAutoConfig, deps: CreateCollectorDeps = {}): Collector {
  const enabledPatches: string[] = [];
  const enabledAdapters: string[] = [];
  // Resolves once every copy of every SDK this process could use is patched.
  let ready: Promise<void> = Promise.resolve();
  // Started here, not at module load: bootstrap checks the kill switch before
  // calling this, and AER_DISABLE must mean no resolve hook at all. --import
  // still runs it ahead of the customer's entry, so the require.cache
  // baseline is taken before any of their modules load.
  const observer = startFrameworkObserver();
  let adapterStats: AdapterStats | undefined;
  const onError = deps.onError ?? defaultOnError;

  // Snapshot the pristine global fetch BEFORE the transport patches install
  // (below). The collector's OWN wire traffic must never be re-instrumented: the
  // default process transport is built pre-patch, but withSession transports are
  // built lazily AFTER patching and would otherwise capture the patched fetch -
  // a self-instrumentation feedback loop (emit -> http.requested -> emit -> …).
  // Prefer the fetch patch's stashed original in case a prior collector patched.
  const stashedOriginalFetch = (globalThis as Record<symbol, unknown>)[Symbol.for('adastra.aer.original.fetch')];
  const rawFetch = typeof stashedOriginalFetch === 'function'
    ? (stashedOriginalFetch as typeof fetch)
    : globalThis.fetch;
  const pristineFetch: typeof fetch | undefined =
    typeof rawFetch === 'function' ? (rawFetch.bind(globalThis) as typeof fetch) : undefined;

  // Usage policy (P3): one fetch per agent per process, shared by every
  // session; each session keeps its own enforcer, so budgets count per session.
  interface PerSessionPolicy {
    enforcer: PolicyEnforcer;
    /** The cache key whose answer this session is still waiting for. */
    awaiting?: string;
  }
  const sessionPolicy = new WeakMap<SessionManager, PerSessionPolicy>();
  const policyFetcher = deps.policyFetcher
    ?? (async (o: { baseUrl: string; agentId?: string | undefined; apiKey?: string | undefined }) => {
      const out = await fetchUsagePolicyOutcome({ ...o, ...(pristineFetch ? { fetchImpl: pristineFetch } : {}) });
      if (out.status === 'unavailable') throw new Error('usage policy unavailable');
      return out.status === 'policy' ? out.policy : null;
    });
  const policyKey = (baseUrl: string, agentId: string): string => JSON.stringify([baseUrl, agentId]);
  const policyCache = createPolicyCache({
    fetcher: async (key) => {
      const [baseUrl, agentId] = JSON.parse(key) as [string, string];
      try {
        return await policyFetcher({ baseUrl, agentId, ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}) });
      } catch (err) {
        try { onError(err, 'policy-fetch'); } catch { /* reported, then treated as no answer */ }
        throw err;
      }
    },
    ...(deps.now ? { now: deps.now } : {}),
  });

  // Build a SessionManager around a transport (used for both the default
  // process session and each per-task session). Each session emits its own
  // preamble (session.started / dependency.snapshot / collector.report).
  const makeSession = (transport: SessionTransport, eager: boolean, opts: WithSessionOpts = {}): SessionManager => {
    const session = createSessionManager({
      transport,
      eager,
      preamble: () => buildPreamble(config, enabledPatches, enabledAdapters, observer),
      closingReport: (delivery) => {
        const report = buildCollectorReport(
          config, 'final', enabledPatches, enabledAdapters, attestor, adapterStats,
          adapterEvidence(
            config, enabledPatches, enabledAdapters, adapterStats, hostCounts, modelShapedCounts, uninstalled,
            replacedAdapters(patchMark),
          ),
          observer,
        );
        // The same field the hooks use for events they gave up sending; the
        // API reads it off the closing report into the session summary.
        if (delivery.eventsDropped > 0) report.payload['events_dropped_budget'] = delivery.eventsDropped;
        return report;
      },
      onError,
    });
    // Enforcer starts disabled until a governing policy is known. The local
    // requireUsagePolicy option makes supported SDK calls fail closed meanwhile.
    const state: PerSessionPolicy = { enforcer: new PolicyEnforcer(null) };
    sessionPolicy.set(session, state);
    // When an active policy governs this session, emit ONE policy.applied
    // event so the bundle records which policy governed the run.
    const apply = (policy: import('./policy.js').UsagePolicy | null, unavailable = false): void => {
      delete state.awaiting;
      if (!policy) return;
      // Match the identity passed to createHttpTransport for this session.
      // Never infer environment scope from an event supplied by the agent.
      const envId = opts.envId ?? config.envId;
      const enforcer = new PolicyEnforcer(policy, {
        unavailable,
        ...(envId !== undefined ? { envId } : {}),
      });
      state.enforcer = enforcer;
      if (enforcer.active) {
        session.capture({
          event_type: 'policy.applied',
          payload: { policy_id: enforcer.policyId, version: enforcer.version, mode: enforcer.mode },
        });
      }
    };
    const agentId = opts.agentId ?? config.agentId;
    if (agentId) {
      const key = policyKey(opts.baseUrl ?? config.baseUrl, agentId);
      const now = policyCache.peek(key);
      if (now.known) {
        apply(now.policy, now.unavailable === true);
      } else {
        state.awaiting = key;
        policyCache.onSettled(key, (outcome) => apply(outcome.status === 'policy' ? outcome.policy : null));
      }
    }
    return session;
  };

  // Resolve the PolicyOption for the current async context: the enforcer of the
  // session that owns this LLM call, plus an emit that routes policy events to
  // that same session. Returns undefined when there is no active session. While
  // the first fetch is still in flight and inside its bound, `ready` and
  // `waitUntil` say how long a caller may wait for it.
  const currentPolicyOption = (): PolicyOption | undefined => {
    const s = currentSession();
    if (!s) return undefined;
    const state = sessionPolicy.get(s);
    if (!state) return undefined;
    const wait = state.awaiting !== undefined ? policyCache.peek(state.awaiting) : undefined;
    return {
      enforcer: state.enforcer,
      required: config.requireUsagePolicy,
      emit: (eventType, payload) => { s.capture({ event_type: eventType, payload }); },
      ...(wait && !wait.known && wait.pending && wait.waitUntil !== undefined
        ? { ready: wait.pending, waitUntil: wait.waitUntil }
        : {}),
    };
  };

  const buildTransport = (opts: WithSessionOpts = {}): SessionTransport => {
    const tenantId = opts.tenantId ?? config.tenantId;
    const agentId = opts.agentId ?? config.agentId;
    const envId = opts.envId ?? config.envId;
    const principal = opts.principal ?? config.principal;
    return createHttpTransport({
      baseUrl: opts.baseUrl ?? config.baseUrl,
      ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(agentId !== undefined ? { agentId } : {}),
      ...(envId !== undefined ? { envId } : {}),
      ...(principal !== undefined ? { principal } : {}),
      agentVersion: config.agentVersion,
      // Declare this collector's identity + event-schema capability so the API
      // records version skew explicitly (capability negotiation).
      collector: { name: COLLECTOR_NAME, version: COLLECTOR_VERSION, schema_capability: SCHEMA_CAPABILITY },
      // Always send over the pristine fetch so the collector never instruments
      // its own traffic (matters for withSession transports built post-patch).
      ...(pristineFetch ? { fetchImpl: pristineFetch } : {}),
    });
  };
  const transportFactory = deps.sessionTransportFactory ?? buildTransport;

  // Default (process-strategy) session, created lazily on first need.
  const defaultTransport = deps.transport ?? buildTransport();
  let defaultSession: SessionManager | null = null;
  const getDefault = (): SessionManager => {
    if (!defaultSession) defaultSession = makeSession(defaultTransport, config.session.eager);
    return defaultSession;
  };

  // AsyncLocalStorage holds the active per-task session (task/server strategies).
  const als = new AsyncLocalStorage<SessionManager>();

  // Route a captured event to the session that owns the current async context.
  function currentSession(): SessionManager | null {
    const ctx = als.getStore();
    if (ctx) return ctx;
    // No task context: server never has an implicit session; task with
    // requireTask drops; otherwise fall back to the default process session.
    if (config.session.strategy === 'server') return null;
    if (config.session.strategy === 'task' && config.session.requireTask) return null;
    return getDefault();
  }

  // Outbound requests per host, so the closing report can say whether the
  // provider traffic this session made was actually recorded by an adapter.
  const hostCounts = new Map<string, number>();
  // Of those, requests whose path looked like a model call. The patches judge
  // the path in memory and hand over only this verdict; nothing about the
  // path is recorded.
  const modelShapedCounts = new Map<string, number>();
  const onRequest: RequestObserver = (host, modelShaped) => {
    if (modelShaped) modelShapedCounts.set(host, (modelShapedCounts.get(host) ?? 0) + 1);
  };
  const capture = (e: CollectorEvent): void => {
    if (e.event_type === 'http.requested') {
      const host = (e.payload as Record<string, unknown> | undefined)?.['host'];
      if (typeof host === 'string') hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1);
    }
    const s = currentSession();
    if (s) s.capture(e);
  };

  const getAttestationFor = (audience: string, scopes: string[] = [], dpop = false): Promise<string | null> => {
    const s = currentSession();
    return s ? s.getAttestationFor(audience, scopes, dpop) : Promise.resolve(null);
  };

  const peekAttestationFor = (audience: string, scopes: string[] = [], dpop = false): string | null => {
    const s = currentSession();
    return s ? s.peekAttestationFor(audience, scopes, dpop) : null;
  };

  const dpopProofFor = (method: string, url: string, token: string): string | null => {
    const s = currentSession();
    return s ? s.dpopProofFor(method, url, token) : null;
  };

  // Attestation injector for the transport patches: only built when protected
  // resources are configured, so the no-attestation path stays zero-overhead.
  const attestor: Attestor | undefined = config.protectedResources.length > 0
    ? createAttestor({ resources: config.protectedResources, getAttestationFor, peekAttestationFor, dpopProofFor })
    : undefined;

  async function withSession<T>(opts: WithSessionOpts, fn: () => T | Promise<T>): Promise<T> {
    const session = makeSession(transportFactory(opts), false, opts);
    return als.run(session, async () => {
      try {
        const result = await fn();
        // A model call observed a few ticks ago may still be recording. Let
        // it land before the flush, or the record shows a request that never
        // finished and loses the model and token counts with it.
        await pendingObservations();
        await session.complete();
        return result;
      } catch (err) {
        await session.abort();
        throw err;
      }
    });
  }

  const teardowns: Array<() => void> = [];
  let uninstalled = false;
  // Only patches this collector installed are its to answer for.
  const patchMark = patchRegistryMark();
  teardowns.push(() => observer.stop());
  if (deps.patchInstaller !== false) {
    const installer = typeof deps.patchInstaller === 'function' ? deps.patchInstaller : installTransportPatches;
    const installed = installer(capture, config.capture.transport, attestor, onRequest);
    enabledPatches.push(...installed.enabled);
    teardowns.push(installed.uninstall);
  }
  // Content-commitment option (ADR-011): parse the customer key once. When it is
  // absent or too short, `commit` stays undefined and NO commitments are emitted
  // (no bare-hash fallback - an unkeyed tag would be a brute-force oracle).
  let commit: CommitOption | undefined;
  const commitKey = commitmentKeyFromString(config.commitmentKey);
  if (commitKey) commit = { key: commitKey, kid: deriveKid(commitKey) };

  if (deps.adapterInstaller !== false) {
    const installer = typeof deps.adapterInstaller === 'function'
      ? deps.adapterInstaller
      : (c: (e: CollectorEvent) => void, a: string[], p?: PolicyOption | (() => PolicyOption | undefined), cm?: CommitOption) => installAdapters(c, a, {}, p, cm);
    // Pass the resolver (not a fixed option): each LLM call is gated by the
    // enforcer of the session that owns its async context.
    const installed = installer(capture, config.capture.adapters, currentPolicyOption, commit);
    enabledAdapters.push(...installed.enabled);
    adapterStats = installed.stats;
    teardowns.push(installed.uninstall);

    // Second pass, async: reach the ESM copy of a dual-published SDK. The
    // sync pass above only sees what `require` resolves, and an ESM app
    // imports a different class with a different prototype. The register
    // entry point awaits `ready` before the app loads, so nothing is missed.
    const statsForCopies = installed.stats;
    if (statsForCopies) {
      // Bounded: --import awaits this before the customer's entry loads, so a
      // dependency whose module body never settles would otherwise stop
      // their program from starting at all.
      ready = withDeadline(
        patchRemainingCopies(capture, config.capture.adapters, statsForCopies, currentPolicyOption, commit),
        ADAPTER_PATCH_DEADLINE_MS,
      )
        .then((extra) => {
          if (!extra) return;
          for (const name of extra.enabled) {
            if (!enabledAdapters.includes(name)) enabledAdapters.push(name);
          }
          teardowns.push(extra.uninstall);
        })
        .catch(() => undefined);
    }
  }

  // The usage policy is asked for now, not at the first model call, so by the
  // time the agent makes one the answer is normally already here.
  if (config.agentId && config.apiKey) {
    policyCache.prefetch(policyKey(config.baseUrl, config.agentId));
  }

  // Eager prewarm: when protected resources are configured on
  // the process strategy, warm the token cache so the FIRST node:http request to
  // a protected host carries a token too (fetch is always awaited, so covered
  // regardless). Best-effort; deferred a tick so bootstrap finishes installing.
  if (attestor && config.session.strategy === 'process') {
    // Dedupe by resource (audience + dpop binding); warm with that resource's
    // configured scopes so the prewarmed token matches what the request path asks
    // for, including DPoP-bound (cnf) vs bearer tokens.
    const seen = new Set<string>();
    const toWarm: Array<{ audience: string; scopes: string[]; dpop: boolean }> = [];
    for (const r of config.protectedResources) {
      const key = `${r.audience}|${r.dpop ? 'd' : 'b'}`;
      if (!seen.has(key)) { seen.add(key); toWarm.push({ audience: r.audience, scopes: r.scopes, dpop: r.dpop }); }
    }
    queueMicrotask(() => {
      for (const w of toWarm) void getAttestationFor(w.audience, w.scopes, w.dpop).catch(() => undefined);
    });
  }

  return {
    config,
    get session() { return getDefault(); },
    capture,
    getAttestationFor,
    peekAttestationFor,
    withSession,
    // Lifecycle hooks call these on process exit - only the default session
    // needs closing (per-task sessions complete/abort inside withSession).
    complete: async () => {
      await pendingObservations();
      if (defaultSession) await defaultSession.complete();
    },
    abort: () => defaultSession ? defaultSession.abort() : Promise.resolve(),
    uninstall: () => {
      // Recorded, because a record whose patches were torn down mid-run must
      // not go on claiming the coverage they would have given.
      uninstalled = true;
      for (const t of teardowns) { try { t(); } catch { /* ignore */ } }
    },
    enabledPatches,
    enabledAdapters,
    get ready() { return ready; },
  };
}

function buildPreamble(
  config: AerAutoConfig,
  enabledPatches: readonly string[],
  enabledAdapters: readonly string[],
  observer?: FrameworkObserver,
): CollectorEvent[] {
  return [
    {
      event_type: 'session.started',
      payload: { agent: config.agentId ?? 'unknown', collector: COLLECTOR_NAME },
    },
    dependencySnapshotEvent(),
    buildCollectorReport(config, 'open', enabledPatches, enabledAdapters, undefined, undefined, undefined, observer),
  ];
}

function dependencySnapshotEvent(): CollectorEvent {
  // Resolves declared deps to installed versions + lockfile hash (snapshot.ts).
  return {
    event_type: 'dependency.snapshot',
    payload: { ...buildDependencySnapshot() },
  };
}

/**
 * Per-adapter evidence for the closing report. The point is the `coverage`
 * verdict: an adapter that claimed to be instrumenting a provider while the
 * transport watched calls to that provider go unrecorded is reported as
 * contradicted, rather than left as a bare name in a list.
 */
/** How long the async adapter pass may hold up the customer's entry. */
const ADAPTER_PATCH_DEADLINE_MS = 5000;

/** The promise, or undefined if it did not settle in time. Never rejects. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    if (typeof timer.unref === 'function') timer.unref();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve(undefined); },
    );
  });
}

function adapterEvidence(
  config: AerAutoConfig,
  enabledPatches: readonly string[],
  enabledAdapters: readonly string[],
  adapterStats: AdapterStats | undefined,
  hostCounts: ReadonlyMap<string, number>,
  modelShapedCounts: ReadonlyMap<string, number>,
  uninstalled: boolean,
  replacedSinceStart: readonly string[],
): Array<Record<string, unknown>> {
  // Torn down means the wrapper was not in place for the rest of the run, so
  // nothing after that point was seen and no verdict is honest.
  if (uninstalled) {
    return [...new Set([...config.capture.adapters, ...enabledAdapters])].sort().map((name) => ({
      name, status: 'uninstalled', coverage: 'unverifiable',
    }));
  }

  const transportWatching = enabledPatches.includes('http')
    || enabledPatches.includes('https')
    || enabledPatches.includes('fetch');
  // One synthetic event per request, so a host seen n times counts n times.
  // These never leave the process; model_shaped exists only here.
  const events: Array<{ event_type: string; payload: { host: string; model_shaped?: true } }> = [];
  for (const [host, n] of hostCounts) {
    const shaped = modelShapedCounts.get(host) ?? 0;
    for (let i = 0; i < n; i += 1) {
      events.push({ event_type: 'http.requested', payload: i < shaped ? { host, model_shaped: true } : { host } });
    }
  }
  const counts = adapterStats?.snapshot() ?? {};
  const calls: Record<string, number> = {};
  for (const [provider, c] of Object.entries(counts)) calls[provider] = c.calls;
  // The Vercel adapter records under each provider it wrapped, so its own row
  // sums them.
  calls['vercel-provider'] = Object.values(counts).reduce((t, c) => t + c.calls, 0);

  return adapterRows({
    replaced: replacedSinceStart,
    patched: enabledAdapters,
    configured: config.capture.adapters,
    calls,
    events,
    transportWatching,
  }) as unknown as Array<Record<string, unknown>>;
}

function buildCollectorReport(
  config: AerAutoConfig,
  phase: 'open' | 'final',
  enabledPatches: readonly string[],
  enabledAdapters: readonly string[],
  attestor?: Attestor,
  adapterStats?: AdapterStats,
  adapters?: Array<Record<string, unknown>>,
  observer?: FrameworkObserver,
): CollectorEvent {
  const frameworks = observer?.observed() ?? [];
  const providers = adapterStats ? Object.keys(adapterStats.snapshot()).sort() : [];
  return {
    event_type: 'collector.report',
    payload: {
      collector: COLLECTOR_NAME,
      version: COLLECTOR_VERSION,
      phase,
      runtime: 'node',
      node_version: process.versions.node,
      // A worker thread runs its own collector and signs its own record, so
      // every record carries what joins it back to the run it came from.
      run_id: resolveRunId(),
      ...threadIdentity(),
      session_strategy: config.session.strategy,
      enabled_patches: [...enabledPatches],
      // Adapters actually detected + patched (not just configured).
      enabled_adapters: [...enabledAdapters],
      // Frameworks actually observed loading, most specific first. Absent when
      // none was seen, which means "did not observe", never "none used": the
      // open report usually predates the agent's own imports.
      ...(frameworks.length > 0 ? { frameworks } : {}),
      // Providers that actually made a call, not merely those installed and
      // patched. enabled_adapters above already says which were patched.
      ...(providers.length > 0 ? { providers } : {}),
      // Evidence per adapter, on the closing report only: the open report
      // predates every call, so it can say nothing about coverage.
      ...(adapters !== undefined ? { adapters } : {}),
      capture_policy: {
        headers: config.capture.headers ? 'on' : 'off',
        bodies: config.capture.bodies ? 'on' : 'off',
        query_strings: config.capture.redact_query ? 'redacted' : 'on',
        args: config.capture.redact_args ? 'redacted' : 'on',
      },
      // Attestation injection coverage (2b); only present when protected
      // resources are configured. `final` phase carries the live counters.
      ...(attestor
        ? {
            attestation: {
              protected_resources: config.protectedResources.map((r) => r.host),
              // Per-resource enforcement so the report shows which hosts can block.
              enforcement: config.protectedResources.map((r) => ({ host: r.host, mode: r.enforcement })),
              injected: attestor.stats.injected,
              cache_miss: attestor.stats.cache_miss,
              warm_failed: attestor.stats.warm_failed,
              redirect_cross_origin_stripped: attestor.stats.redirect_cross_origin_stripped,
              redirect_manual_fallback: attestor.stats.redirect_manual_fallback,
              // Egress enforcement counters (M2).
              egress_blocked: attestor.stats.egress_blocked,
              egress_would_block: attestor.stats.egress_would_block,
              egress_unavailable_fail_open: attestor.stats.egress_unavailable_fail_open,
              egress_insufficient_scope: attestor.stats.egress_insufficient_scope,
            },
          }
        : {}),
      // Per-provider SDK adapter activity (calls/ok/error/tool_selections);
      // only on the `final` report and only for adapters that actually ran.
      ...(adapterStats && !adapterStats.empty
        ? { adapter_activity: adapterStats.snapshot() }
        : {}),
    },
  };
}

function defaultOnError(err: unknown, ctx: string): void {
  // Never throw into the host; one structured line per failure.
  const msg = err instanceof Error ? err.message : String(err);
  console.warn(`[aer:auto] ${ctx} failed: ${msg}`);
}
