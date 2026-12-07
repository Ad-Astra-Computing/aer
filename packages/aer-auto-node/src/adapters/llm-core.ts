// Generic LLM SDK adapter core. Wraps an SDK's `create` method to emit
// llm.requested / llm.completed / tool.selected from STRUCTURED METADATA ONLY
// (model, token usage, stop reason, tool NAMES) - never prompts, model text, or
// tool arguments (ADR-008: bodies-OFF is absolute). The wrapper observes the
// returned promise without altering its type or consuming streams.

import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { CollectorEvent } from '../session.js';
import type { AdapterStats } from './stats.js';
import { recordableToolName, TOOL_NAME_PLACEHOLDER } from './tool-name.js';
import { isAsyncIterable, tapAsyncIterable, usageObserved, type StreamAccumulator } from './stream-tap.js';
import { AerPolicyError, type PolicyEnforcer, type PolicyViolation } from '../policy.js';
import { canonicalizeRequest, promptCanonTag, responseTag, wireBodyTag, toolArgsTag, toolResultTag, CANON_VERSION } from '../commitment.js';

/**
 * Content-commitment option (ADR-011). Present only when a customer commitment
 * key is configured; then each recognized LLM call HMACs the request (and, for
 * non-streaming, the assembled response) under `key` and emits the tag. Global
 * to the process (env-sourced), unlike the per-session PolicyOption.
 */
export interface CommitOption {
  key: Buffer;
  /** Non-secret key identifier carried on every commitment for rotation/verify. */
  kid: string;
}

type Capture = (event: CollectorEvent) => void;

/** Byte cap on in-process streamed-response accumulation for the response_tag
 * (ADR-011 slice 2). Past this the collector stops accumulating and emits
 * response_captured:false rather than tagging partial text - bounds memory on a
 * runaway/huge stream. 4 MiB is well above any real single completion. */
const MAX_COMMIT_TEXT_BYTES = 4 * 1024 * 1024;

/**
 * Usage-policy hook threaded into the wrapped `create` (P3 slice 2). `enforcer`
 * evaluates model + budget rules per call; `emit` records a policy event
 * (metadata only - model NAME + counts, never content). When absent, the
 * wrapper behaves exactly as before (no enforcement, no policy events).
 */
export interface PolicyOption {
  enforcer: PolicyEnforcer;
  /** Explicit local opt-in: deny calls without an effective governing policy. */
  required?: boolean;
  emit: (eventType: string, payload: Record<string, unknown>) => void;
  /**
   * Present only while the first fetch of this agent's policy in this process
   * is still in flight and inside its bound (`waitUntil`, epoch ms, at most
   * 3 s after that fetch started). A wrapper whose call is already
   * asynchronous (the Vercel provider layer) may wait on it until then and
   * resolve the option again, so a call racing process start is governed.
   * Never rejects. Once the fetch settles, it is absent
   * and nothing waits. The OpenAI and Anthropic client wrappers cannot wait
   * without changing the SDK's own promise type, so they ignore it.
   */
  ready?: Promise<void>;
  waitUntil?: number;
}

/**
 * Either a fixed policy option or a resolver called once per request. The
 * collector passes a resolver so each call is governed by the CURRENT session's
 * enforcer (fetched per session at open), while tests pass a fixed option.
 */
export type PolicyOptionSource = PolicyOption | (() => PolicyOption | undefined);

export function resolvePolicy(src: PolicyOptionSource | undefined): PolicyOption | undefined {
  if (!src) return undefined;
  if (typeof src === 'function') {
    try { return src() ?? undefined; } catch { return undefined; }
  }
  return src;
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => any;

export interface LlmRequestMeta {
  provider: string;
  model: string;
  streaming?: boolean;
  tools_available?: number;
}

export interface LlmResponseMeta {
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  stop_reason?: string;
  tool_names: string[];
}

export interface ProviderConfig {
  provider: string;
  /** A resolved provider object can report a failed model run without rejecting. */
  isFailedResponse?: (response: unknown) => boolean;
  /** A resolved provider object may contain only a partial answer. */
  isPartialResponse?: (response: unknown) => boolean;
  /** Provider streams that require an explicit terminal success event. */
  streamRequiresTerminal?: true;
  /**
   * The SDK is a Stainless-generated client (openai, @anthropic-ai/sdk): the
   * resource keeps its client on `_client`, and the client awaits its own
   * `prepareOptions` before it builds a request. A call that races the first
   * policy fetch is then gated there, inside the SDK's own promise, instead
   * of going out ungoverned.
   */
  stainlessClient?: true;
  extractRequest: (args: unknown[]) => LlmRequestMeta | null;
  extractResponse: (response: unknown) => LlmResponseMeta | null;
  /**
   * Optional (v1.1). Fold one STREAMING chunk's structured metadata (token
   * usage, finish reason, tool NAMES) into the accumulator - never chunk text,
   * content deltas, or tool arguments. When present, a streaming request taps
   * the response stream and emits llm.completed on stream end instead of at
   * request time. Providers without it keep the v1 best-effort behavior.
   */
  extractStreamChunk?: (chunk: unknown, acc: StreamAccumulator) => void;
  /** Read complete streamed tool arguments only on the keyed commitment path. */
  extractStreamToolCalls?: (chunk: unknown, acc: StreamAccumulator) => void;
  /**
   * Optional (v1.1). For SDKs whose streaming result exposes usage/finish/tool
   * metadata via RESULT PROMISES rather than in-band chunks (Vercel AI SDK).
   * Given the resolved result, attaches non-invasive observers and resolves to
   * the metadata once those promises settle (or null when the result isn't a
   * recognized streaming shape). Reads only usage/finishReason/tool NAMES -
   * never text, deltas, generated output, or tool args. When present, a
   * streaming request defers llm.completed until it settles.
   */
  extractStreamResult?: (result: unknown) => Promise<LlmResponseMeta | null> | null;
  /**
   * Optional (ADR-011). Extract the assembled final TEXT from a non-streaming
   * response so the collector can HMAC it into a response_tag under the customer
   * commitment key. Read ONLY on the commitment path (when a key is configured);
   * the text is one-way hashed and never emitted or retained. Returns null when
   * the response has no text.
   */
  extractResponseText?: (response: unknown) => string | null;
  /**
   * Optional (ADR-011 slice 2). Text delta of ONE streaming chunk, so the
   * collector can assemble the streamed response and HMAC it into a response_tag.
   * Read ONLY on the commitment path; the assembled text is one-way hashed at
   * stream end and never emitted or retained. Returns null for a non-text chunk.
   */
  extractStreamText?: (chunk: unknown) => string | null;
  /**
   * Optional (ADR-011 slice 2). Tool calls (name + arguments) from a non-streaming
   * response, so each gets a tool_args_tag. Read ONLY on the commitment path;
   * arguments are one-way hashed, never emitted. Cross-provider: OpenAI's
   * JSON-string arguments and Anthropic's object input commit to the same tag.
   */
  extractToolCalls?: (response: unknown) => Array<{ name: string; args: unknown }> | null;
  /**
   * Optional (ADR-011 slice 2). Tool RESULTS fed back into this request (a prior
   * tool execution's output, carried as tool-role / tool_result messages), so each
   * gets a tool_result_tag. Read ONLY on the commitment path; content is one-way
   * hashed, never emitted.
   */
  extractToolResults?: (args: unknown[]) => Array<{ content: unknown }> | null;
}

function safe<T>(fn: () => T): T | null {
  try { return fn(); } catch { return null; }
}

function safeCapture(capture: Capture, event: CollectorEvent): void {
  try { capture(event); } catch { /* never break the host SDK call */ }
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return !!v && (typeof v === 'object' || typeof v === 'function') &&
    typeof (v as { then?: unknown }).then === 'function';
}

// Emit a policy.violation event for each violation. Metadata only: rule, model
// NAME, limit, observed counts, action. Never content. Wrapped so a bug in the
// enforcer or emitter never breaks the SDK call.
function emitViolations(policy: PolicyOption, violations: PolicyViolation[]): void {
  for (const v of violations) {
    try {
      policy.emit('policy.violation', {
        policy_id: policy.enforcer.policyId,
        version: policy.enforcer.version,
        rule: v.rule,
        ...(v.model !== undefined ? { model: v.model } : {}),
        ...(v.limit !== undefined ? { limit: v.limit } : {}),
        ...(v.observed !== undefined ? { observed: v.observed } : {}),
        action: v.action,
      });
    } catch { /* never break the host over a policy event */ }
  }
}

/**
 * The usage-policy pre-call gate. Records every violation and, in block mode,
 * throws AerPolicyError so the caller never makes the model call. The opt-in
 * requirement also refuses an unavailable or unusable policy, including an
 * enforcer failure. Default behavior remains fail-open for an enforcer bug.
 */
export function gateBeforeCall(policy: PolicyOption | undefined, model: string | undefined): void {
  if (policy?.required && (!policy.enforcer.active || !policy.enforcer.scopeResolved)) {
    throw new AerPolicyError({
      rule: 'policy_unavailable',
      ...(model !== undefined ? { model } : {}),
      policyId: policy.enforcer.policyId,
      version: policy.enforcer.version,
    });
  }
  if (!policy || !policy.enforcer.active) return;
  let block: PolicyViolation | null = null;
  try {
    const result = policy.enforcer.beforeCall(model);
    emitViolations(policy, result.violations);
    block = result.block;
  } catch {
    if (policy.required) {
      throw new AerPolicyError({
        rule: 'policy_unavailable',
        ...(model !== undefined ? { model } : {}),
        policyId: policy.enforcer.policyId,
        version: policy.enforcer.version,
      });
    }
    block = null; // Default behavior remains fail-open for an enforcer bug.
  }
  if (block) {
    throw new AerPolicyError({
      rule: block.rule,
      ...(block.model !== undefined ? { model: block.model } : {}),
      ...(block.limit !== undefined ? { limit: block.limit } : {}),
      ...(block.observed !== undefined ? { observed: block.observed } : {}),
      policyId: policy.enforcer.policyId,
      version: policy.enforcer.version,
    });
  }
}

/**
 * Post-call token accounting. Tokens are known only after the response, so
 * this reports and never throws, even in block mode.
 */
export function accountAfterCall(policy: PolicyOption | undefined, inputTokens?: number, outputTokens?: number): void {
  if (!policy || !policy.enforcer.active) return;
  try {
    emitViolations(policy, policy.enforcer.afterCall(inputTokens, outputTokens));
  } catch { /* never break the host over token accounting */ }
}

/**
 * Wait for `p` until `until` (epoch ms) at the latest. The timer is a normal,
 * referenced one: a host call is waiting on it, so it must keep the process
 * alive, and it is cleared as soon as `p` settles.
 */
export function settleBy(p: Promise<void>, until: number): Promise<void> {
  const ms = Math.max(0, until - Date.now());
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    p.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}

// The gate a call racing the first policy fetch must pass. It rides the
// async context of that one call, so the client's prepareOptions finds it
// however the SDK copies the request body on the way.
const REQUEST_GATE = new AsyncLocalStorage<Promise<void>>();

// This call's request_ref, exposed for the wrapped SDK invocation's duration.
// The generic fetch/http patches check it first, so a provider's own HTTP
// call shares the id of the llm.requested/llm.completed pair that made it.
// Theoretical caveat: an SDK that lazily spins up a long-lived
// dispatcher/queue on its FIRST call, from inside that call's run() scope,
// could have later calls' fetches inherit call #1's ref instead of their
// own (ALS follows async-resource init context, not call boundaries). Worst
// case is mis-attribution, not a leak, and no known SDK does this.
export const CURRENT_LLM_REQUEST_REF = new AsyncLocalStorage<string>();
const PREPARE_PATCHED = Symbol.for('adastra.aer.adapter.prepareOptions');

/**
 * Make `self`'s client await the current call's gate in prepareOptions,
 * before it builds the request, so a rejection refuses the call without a
 * byte sent and the caller's promise stays the SDK's own. Returns false when
 * the client does not have that shape; the caller then goes ahead ungated.
 */
function gateAtPrepare(self: unknown): boolean {
  const client = (self as { _client?: unknown } | null)?._client as Record<string | symbol, unknown> | undefined;
  if (!client || typeof client !== 'object' || typeof client['prepareOptions'] !== 'function') return false;
  if (client[PREPARE_PATCHED]) return true;
  const original = client['prepareOptions'] as (this: unknown, options: unknown) => unknown;
  const wrapped = async function (this: unknown, options: unknown): Promise<unknown> {
    const gate = REQUEST_GATE.getStore();
    if (gate) await gate;
    return original.call(this, options);
  };
  try {
    client['prepareOptions'] = wrapped;
    if (client['prepareOptions'] !== wrapped) return false;
    client[PREPARE_PATCHED] = true;
    return true;
  } catch {
    return false;
  }
}

/** The tool name to record, counting each one replaced by the placeholder. */
export function toolNameToRecord(name: unknown, provider: string, stats?: AdapterStats): string {
  const recorded = recordableToolName(name);
  if (recorded === TOOL_NAME_PLACEHOLDER) stats?.record(provider, 'tool_name_replaced');
  return recorded;
}

// Observations started but not yet emitted. A session close waits on these,
// so a completion cannot be lost to the flush that was racing it.
const inFlightObservations = new Set<Promise<void>>();

function trackObservation(p: Promise<void>): void {
  inFlightObservations.add(p);
  void p.finally(() => inFlightObservations.delete(p));
}

/**
 * Wait for every model call already observed to finish recording. Callers
 * flush after this, so a completion emitted a few ticks late still lands in
 * the session it belongs to. Never rejects.
 */
export async function pendingObservations(): Promise<void> {
  // A settling observation can start another (a tapped stream), so drain
  // rather than await a single snapshot. Bounded so a stuck stream cannot
  // hold a close open forever.
  for (let pass = 0; pass < 8 && inFlightObservations.size > 0; pass++) {
    await Promise.allSettled([...inFlightObservations]);
  }
}

export function wrapCreate(original: AnyFn, cfg: ProviderConfig, capture: Capture, stats?: AdapterStats, policySource?: PolicyOptionSource, commit?: CommitOption): AnyFn {
  return function wrapped(this: unknown, ...args: unknown[]): unknown {
    const req = safe(() => cfg.extractRequest(args));
    let policy = resolvePolicy(policySource);
    // Mint a client-side correlation id per attempt: joins the optional
    // prompt commitment to the completion, and lets fetch/http patches stamp
    // this call's own HTTP request with the same id (CURRENT_LLM_REQUEST_REF
    // below). A retry re-enters wrapped() with a fresh id, since a retry is a
    // real re-submission.
    const requestRef = randomUUID();

    // Usage-policy pre-call gate (P3). Block-mode violations and the opt-in
    // requirement throw BEFORE the SDK call. Default evaluation and emission
    // failures remain fail-open.
    const emitRequested = (): void => {
      if (!req) return;
      stats?.record(cfg.provider, 'call');
      safeCapture(capture, {
        event_type: 'llm.requested',
        payload: {
          provider: cfg.provider,
          model: req.model,
          request_ref: requestRef,
          ...(req.streaming ? { streaming: true } : {}),
          ...(req.tools_available != null ? { tools_available: req.tools_available } : {}),
        },
      });
    };

    // Content commitment (ADR-011): HMAC the request we are about to submit under
    // the customer key and emit ONLY the tag. Reads message/system/tool bodies,
    // but nothing plaintext ever leaves - the tag is one-way. Wrapped so a bug
    // here never breaks the host SDK call.
    const emitPromptCommitted = (): void => {
      if (commit && req) {
        try {
          const canon = canonicalizeRequest(cfg.provider, args);
          if (canon) {
            // wire_canon_tag (slice 2, capture_point: wire): commits the FULL request
            // body as sent - sampling params and all - alongside the semantic tag.
            const wireTag = safe(() => wireBodyTag(commit.key, args[0]));
            // tool_result_tags (slice 2): commit each tool result fed back into this
            // request (prior tool execution output carried as tool/tool_result msgs).
            const toolResults = safe(() => cfg.extractToolResults?.(args) ?? null);
            const toolResultTags = toolResults
              ? toolResults.map((r) => safe(() => toolResultTag(commit.key, r.content))).filter((t): t is string => t !== null)
              : [];
            safeCapture(capture, {
              event_type: 'llm.prompt_committed',
              payload: {
                request_ref: requestRef,
                provider: cfg.provider,
                model: req.model,
                kid: commit.kid,
                canon: CANON_VERSION,
                capture_point: 'adapter_request',
                prompt_canon_tag: promptCanonTag(commit.key, canon),
                ...(wireTag ? { wire_canon: 'aer-wire.v1', wire_canon_tag: wireTag } : {}),
                ...(toolResultTags.length > 0 ? { tool_result_tags: toolResultTags } : {}),
                message_count: canon.message_count,
                prompt_bytes: canon.text_bytes,
                retained: 'none',
              },
            });
          }
        } catch { /* commitment is best-effort; never break the host */ }
      }
    };

    // A call racing the process's first policy fetch: the SDK's request is
    // held in its own prepareOptions until the fetch answers (never past its
    // bound), then gated like any other call. Otherwise gate now.
    let gate: Promise<void> | undefined;
    if (cfg.stainlessClient && policy?.ready && policy.waitUntil !== undefined && !policy.enforcer.active && gateAtPrepare(this)) {
      gate = settleBy(policy.ready, policy.waitUntil).then(() => {
        policy = resolvePolicy(policySource);
        gateBeforeCall(policy, req?.model);
        emitRequested();
        emitPromptCommitted();
      });
      gate.catch(() => undefined);
    }
    const deferred = gate !== undefined;
    if (!deferred) {
      gateBeforeCall(policy, req?.model);
      emitRequested();
      emitPromptCommitted();
    }

    // Post-call token accounting (P3). Tokens are known only after the response;
    // this is report-after and never throws (even in block mode). Wrapped so an
    // enforcer bug never breaks the host.
    const afterCallPolicy = (res: LlmResponseMeta | null): void => {
      accountAfterCall(policy, res?.input_tokens, res?.output_tokens);
    };

    const emitCompleted = (response: unknown): void => {
      const res = safe(() => cfg.extractResponse(response));
      if (safe(() => cfg.isFailedResponse?.(response) ?? false)) {
        emitError();
        afterCallPolicy(res);
        return;
      }
      const partial = safe(() => cfg.isPartialResponse?.(response) ?? false) === true;
      stats?.record(cfg.provider, partial ? 'error' : 'ok');
      // Commitment fields (ADR-011): join key + response commitment. Response text
      // is read only on the commitment path, HMACed, and never emitted. Only
      // attached when a commitment key is configured, so no-key bundles are byte
      // for byte unchanged (apart from request_ref, which rides every llm.*
      // pair regardless of commitment, so it can join an http.* pair the same
      // request triggered).
      let commitFields: Record<string, unknown> = {};
      if (commit) {
        const text = partial ? null : safe(() => cfg.extractResponseText?.(response) ?? null);
        const respTag = text != null ? safe(() => responseTag(commit.key, text)) : null;
        commitFields = {
          outcome: partial ? 'partial' : 'ok',
          ...(respTag ? { response_tag: respTag } : { response_captured: false }),
        };
      }
      safeCapture(capture, {
        event_type: 'llm.completed',
        payload: {
          provider: cfg.provider,
          ok: !partial,
          request_ref: requestRef,
          ...(res?.model ?? req?.model ? { model: res?.model ?? req?.model } : {}),
          ...(req?.streaming ? { streaming: true } : {}),
          ...(res?.input_tokens != null ? { input_tokens: res.input_tokens } : {}),
          ...(res?.output_tokens != null ? { output_tokens: res.output_tokens } : {}),
          ...(res?.stop_reason ? { stop_reason: res.stop_reason } : {}),
          ...commitFields,
        },
      });
      // Tool-argument commitment (slice 2): on the commitment path, emit each
      // tool.selected with a tool_args_tag over the parsed arguments. Falls back to
      // NAME-only tool.selected when no key is set or no args are extractable, so
      // the no-commit path is byte-for-byte unchanged.
      const toolCalls = commit && !partial ? safe(() => cfg.extractToolCalls?.(response) ?? null) : null;
      if (toolCalls && toolCalls.length > 0) {
        for (const call of toolCalls) {
          stats?.record(cfg.provider, 'tool');
          // Guard the tag computation: a throw in JSON.parse / canonicalization
          // must degrade to a NAME-only tool.selected, never break the host.
          const argsTag = safe(() => toolArgsTag(commit!.key, call.name, call.args));
          safeCapture(capture, {
            event_type: 'tool.selected',
            // request_ref rides alongside the tag (only when a tag exists) so the
            // generator can correlate this tool-argument commitment to the same
            // request's prompt commitment. Tag-less tool.selected stays unchanged.
            payload: { provider: cfg.provider, tool: toolNameToRecord(call.name, cfg.provider, stats), ...(argsTag ? { request_ref: requestRef, tool_args_tag: argsTag } : {}) },
          });
        }
      } else {
        for (const name of res?.tool_names ?? []) {
          stats?.record(cfg.provider, 'tool');
          safeCapture(capture, { event_type: 'tool.selected', payload: { provider: cfg.provider, tool: toolNameToRecord(name, cfg.provider, stats) } });
        }
      }
      afterCallPolicy(res);
    };

    const emitError = (): void => {
      stats?.record(cfg.provider, 'error');
      safeCapture(capture, {
        event_type: 'llm.completed',
        payload: {
          provider: cfg.provider,
          ok: false,
          error: true,
          request_ref: requestRef,
          ...(req?.model ? { model: req.model } : {}),
          ...(commit ? { outcome: 'error', response_captured: false } : {}),
        },
      });
    };

    // Streaming completion (v1.1): emitted when the host finishes draining the
    // tapped stream. Carries usage/stop_reason if any chunk surfaced them, else
    // usage_observed:false + duration so the completion is never lost.
    const emitStreamCompleted = (acc: StreamAccumulator | null, startedAt: number, partial = false): void => {
      stats?.record(cfg.provider, partial ? 'error' : 'ok');
      const model = acc?.model ?? req?.model;
      safeCapture(capture, {
        event_type: 'llm.completed',
        payload: {
          provider: cfg.provider,
          ok: !partial,
          streaming: true,
          request_ref: requestRef,
          ...(model ? { model } : {}),
          ...(acc?.input_tokens != null ? { input_tokens: acc.input_tokens } : {}),
          ...(acc?.output_tokens != null ? { output_tokens: acc.output_tokens } : {}),
          ...(acc?.stop_reason ? { stop_reason: acc.stop_reason } : {}),
          usage_observed: usageObserved(acc),
          duration_ms: Date.now() - startedAt,
          // Streaming response commitment (slice 2): if the stream text was
          // assembled on the commitment path, HMAC it into a real response_tag
          // (same tag as the non-streaming path for identical text). When the
          // provider has no stream-text extractor / nothing was captured, declare
          // response_captured:false so an omitted tag is never mistaken for empty.
          ...(commit
            ? {
                outcome: partial ? 'partial' : 'ok',
                // Real tag only when text was assembled AND not truncated; the tag
                // computation is guarded so a throw degrades to response_captured:false.
                ...((() => {
                  if (!partial && acc && acc._commitText !== undefined && !acc._commitTextTruncated) {
                    const tag = safe(() => responseTag(commit.key, acc._commitText!));
                    if (tag) return { response_tag: tag };
                  }
                  return { response_captured: false };
                })()),
              }
            : {}),
        },
      });
      const taggedNames = new Set<string>();
      if (commit && !partial) for (const call of acc?._commitToolCalls ?? []) {
        taggedNames.add(call.name);
        stats?.record(cfg.provider, 'tool');
        const argsTag = safe(() => toolArgsTag(commit.key, call.name, call.args));
        safeCapture(capture, {
          event_type: 'tool.selected',
          payload: { provider: cfg.provider, tool: toolNameToRecord(call.name, cfg.provider, stats), ...(argsTag ? { request_ref: requestRef, tool_args_tag: argsTag } : {}) },
        });
      }
      for (const name of acc?.tool_names ?? []) {
        if (taggedNames.has(name)) continue;
        stats?.record(cfg.provider, 'tool');
        safeCapture(capture, { event_type: 'tool.selected', payload: { provider: cfg.provider, tool: toolNameToRecord(name, cfg.provider, stats) } });
      }
      afterCallPolicy({ tool_names: acc?.tool_names ?? [], ...(acc?.input_tokens != null ? { input_tokens: acc.input_tokens } : {}), ...(acc?.output_tokens != null ? { output_tokens: acc.output_tokens } : {}) });
    };

    const isStreamReq = req?.streaming === true && typeof cfg.extractStreamChunk === 'function';
    const isStreamResultReq = req?.streaming === true && typeof cfg.extractStreamResult === 'function';
    const startedAt = Date.now();

    let result: unknown;
    try {
      result = CURRENT_LLM_REQUEST_REF.run(requestRef, () =>
        gate ? REQUEST_GATE.run(gate, () => original.apply(this, args)) : original.apply(this, args),
      );
    } catch (err) {
      emitError();
      throw err;
    }

    // Build the once-emitted completion for the result-promise path (Vercel).
    const accFromMeta = (meta: LlmResponseMeta | null): StreamAccumulator => ({
      tool_names: meta?.tool_names ?? [],
      chunks: 0,
      ...(meta?.model != null ? { model: meta.model } : {}),
      ...(meta?.input_tokens != null ? { input_tokens: meta.input_tokens } : {}),
      ...(meta?.output_tokens != null ? { output_tokens: meta.output_tokens } : {}),
      ...(meta?.stop_reason != null ? { stop_reason: meta.stop_reason } : {}),
    });

    const handleResolved = (resolved: unknown): void => {
      if (isStreamReq) {
        // Tap the stream in place so completion (with usage) lands on stream end.
        if (resolved && typeof resolved === 'object' && isAsyncIterable(resolved)) {
          const baseFold = cfg.extractStreamChunk as (chunk: unknown, acc: StreamAccumulator) => void;
          // Compose in the streaming-text accumulation ONLY on the commitment path,
          // so the response_tag can be computed at stream end (slice 2). The text
          // is one-way hashed there and never emitted; off-commit fold is unchanged.
          const fold = (commit && (cfg.extractStreamText || cfg.extractStreamToolCalls))
            ? (chunk: unknown, acc: StreamAccumulator): void => {
                baseFold(chunk, acc);
                if (cfg.extractStreamToolCalls) {
                  try { cfg.extractStreamToolCalls(chunk, acc); } catch { /* commitment is best effort */ }
                }
                if (acc._commitTextTruncated) return;
                const t = cfg.extractStreamText ? safe(() => cfg.extractStreamText!(chunk)) : null;
                if (typeof t !== 'string' || t === '') return;
                // Bound accumulation (O(delta) via a running byte counter): a
                // runaway stream must not grow the customer process unbounded.
                // Past the cap, stop and mark truncated so no tag is emitted over
                // partial text.
                const next = (acc._commitBytes ?? 0) + Buffer.byteLength(t, 'utf8');
                if (next > MAX_COMMIT_TEXT_BYTES) {
                  acc._commitTextTruncated = true;
                  delete acc._commitText;
                } else {
                  acc._commitText = (acc._commitText ?? '') + t;
                  acc._commitBytes = next;
                }
              }
            : baseFold;
          const tapped = tapAsyncIterable(
            resolved,
            fold,
            (acc, errored, interrupted) => {
              if (errored || acc?._providerFailed) emitError();
              else emitStreamCompleted(acc, startedAt, interrupted || acc?._providerIncomplete || (cfg.streamRequiresTerminal === true && !acc?._providerCompleted));
            },
          );
          if (tapped) return; // completion deferred to stream end
        }
        // Stream wasn't iterable or the slot was frozen → never lose the
        // completion: emit a best-effort one now (no usage observed).
        emitStreamCompleted(null, startedAt);
        return;
      }
      if (isStreamResultReq) {
        // Result-promise path: observe usage/finish/tool promises non-invasively
        // and emit completion once they settle. Never blocks or breaks the host.
        let p: Promise<LlmResponseMeta | null> | null = null;
        try { p = (cfg.extractStreamResult as (r: unknown) => Promise<LlmResponseMeta | null> | null)(resolved); }
        catch { p = null; }
        if (p && typeof p.then === 'function') {
          p.then(
            (meta) => emitStreamCompleted(meta ? accFromMeta(meta) : null, startedAt),
            () => emitStreamCompleted(null, startedAt),
          );
        } else {
          // Not a recognized streaming result → best-effort completion now.
          emitStreamCompleted(null, startedAt);
        }
        return;
      }
      emitCompleted(resolved);
    };

    // Observe the result WITHOUT replacing it (preserves the SDK's promise type;
    // streaming responses are tapped in place rather than consumed).
    //
    // Adopting a foreign thenable costs extra microtask ticks, so the caller's
    // await can run first and complete the session before this observation
    // emits. Register the observation so completion can wait for it: a record
    // showing a request that never finished is worse than a slower close.
    if (isThenable(result)) {
      try {
        trackObservation(new Promise<void>((resolve) => {
          Promise.resolve(result).then(
            (r) => { try { handleResolved(r); } finally { resolve(); } },
            (err: unknown) => {
              // A call the policy refused never happened: nothing to record.
              try { if (!(err instanceof AerPolicyError)) emitError(); } finally { resolve(); }
            },
          );
        }));
      } catch { /* observation must not affect the host */ }
    } else {
      handleResolved(result);
    }
    return result;
  };
}

// Idempotent method patch with restore. Stores the original under a Symbol on
// the target object so a double-install is a no-op and uninstall restores.
export function patchMethod(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  target: Record<string, any>,
  key: string,
  makeWrapper: (original: AnyFn) => AnyFn,
  symbolName: string,
): (() => void) | null {
  const noop = (): void => undefined;
  if (!target || typeof target[key] !== 'function') return null;
  // An ESM module namespace is frozen. Writing to one throws, and an
  // uncaught throw here runs inside the customer's startup.
  if (!Object.isExtensible(target)) return null;

  const PATCHED = Symbol.for(`adastra.aer.adapter.${symbolName}`);
  const ORIGINAL = Symbol.for(`adastra.aer.adapter.original.${symbolName}`);
  const slot = target as unknown as Record<symbol, unknown>;
  // Already patched by another collector instance: nothing to do, and the
  // caller is still instrumented.
  if (slot[PATCHED]) return noop;

  const original = target[key] as AnyFn;
  try {
    const wrapper = makeWrapper(original);
    PATCHED_TARGETS.push({ target, key, symbolName });
    // The wrapper itself, not a boolean: at session close we compare it with
    // the installed method to tell whether anyone replaced us afterwards.
    slot[PATCHED] = wrapper;
    slot[ORIGINAL] = original;
    target[key] = wrapper;
  } catch {
    // Sealed, a read-only accessor, a Proxy that refuses: not instrumentable,
    // and never a reason to fail.
    return null;
  }

  return function uninstall(): void {
    if (slot[ORIGINAL]) target[key] = slot[ORIGINAL] as AnyFn;
    delete slot[PATCHED];
    delete slot[ORIGINAL];
  };
}

// Every target we patched, so the closing report can ask whether our wrapper
// is still the installed method. Restoring the original is one line from
// inside the process, and every call after that is invisible to us.
const PATCHED_TARGETS: Array<{ target: Record<string, unknown>; key: string; symbolName: string }> = [];

/**
 * Where the registry stands now. A collector takes one at birth and asks only
 * about patches recorded after it, so a second collector in the same process
 * never reports the first one's targets as missing.
 */
export function patchRegistryMark(): number {
  return PATCHED_TARGETS.length;
}

/**
 * Adapter names whose wrapper is no longer installed, among patches recorded
 * since `from`. The name is the first segment of the patch symbol, so
 * `vercel-provider.openai.doGenerate` reports as `vercel-provider`.
 */
export function replacedAdapters(from = 0): string[] {
  const gone = new Set<string>();
  for (const { target, key, symbolName } of PATCHED_TARGETS.slice(from)) {
    if (!patchIntact(target, key, symbolName)) gone.add(symbolName.split('.')[0] ?? symbolName);
  }
  return [...gone];
}

/**
 * Whether our wrapper is still the installed method. Another agent, or the
 * app, can replace it after we patched, and every call after that was
 * invisible to us.
 */
export function patchIntact(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  target: Record<string, any>,
  key: string,
  symbolName: string,
): boolean {
  try {
    const slot = target as unknown as Record<symbol, unknown>;
    const wrapper = slot[Symbol.for(`adastra.aer.adapter.${symbolName}`)];
    return typeof wrapper === 'function' && target[key] === wrapper;
  } catch {
    return false;
  }
}
