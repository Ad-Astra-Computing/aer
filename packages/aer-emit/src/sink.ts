// Best-effort AER event sinks - the shared emit core.
//
// A producer emits typed events into an `EventSink`. Two are provided:
//  - `NullSink`: no-op, used when emit is unconfigured.
//  - `createHttpSink`: opens an AER session lazily on the first emit, batches events
//    to the ingest endpoint, and completes the session on close.
//
// Every network operation is strictly best-effort. A failed session open, event
// POST or complete is swallowed (logged to stderr at most once per diagnostic
// kind) and NEVER thrown. Emitting must never be in the critical path of the
// producer's real work.
//
// close() always flushes and waits for every batch it started, including one
// that a threshold-crossing emit() fired off before close() was ever called;
// only after that does it POST /complete. A process exit still needs an
// explicit close() to seal the session - the beforeExit hook below only
// flushes whatever is buffered, best-effort, and never completes.

import type { Principal } from './principal.js';

export type { Principal } from './principal.js';

/** A compressed response is a deliberate refusal (CVE-2026-111497), not a
 * network condition: postChunkWithRetry must recognize it and give up
 * immediately, or a hostile baseUrl turns every batch into a wasted retry
 * budget for no better odds of succeeding. */
class CompressedResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CompressedResponseError';
  }
}

// What the API's Uuid schema accepts. A caller-supplied eventId that does
// not fit this shape is treated as not supplied: the generator still runs
// rather than sending a value ingest would reject the whole event over.
const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface EventSink {
  /**
   * Record one event. Must not throw; returns void or a Promise the caller may
   * ignore. `eventId` lets a caller that can derive a stable id for an event
   * (e.g. one keyed off a transcript message id) make re-emitting it
   * idempotent at ingest; omitted, the sink assigns a fresh random id as
   * before.
   */
  emit(eventType: string, payload: Record<string, unknown>, eventId?: string): void | Promise<void>;
  /** Flush and, if the sink owns a session, complete it. Must not reject. */
  close(): Promise<void>;
}

/** Counts for one sink lifetime. `unconfirmed` covers ambiguous transport
 * outcomes and responses without usable acceptance counts. */
export interface DeliveryReport {
  emitted: number;
  accepted: number;
  duplicates: number;
  dropped: number;
  unconfirmed: number;
}

/** No-op sink. Used when emit is unconfigured. */
export class NullSink implements EventSink {
  emit(): void {
    /* no-op */
  }
  async close(): Promise<void> {
    /* no-op */
  }
}

// The API's own per-request cap (MAX_EVENTS_PER_BATCH) is 1000. Posting at
// half that leaves headroom for the server to lower its cap without this
// sink needing a matching release, and keeps individual requests small
// enough to retry cheaply.
const MAX_EVENTS_PER_POST = 500;
const DEFAULT_MAX_PENDING = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 200;
const MAX_RETRY_AFTER_MS = 5_000;

export interface HttpSinkOptions {
  baseUrl: string;
  apiKey: string;
  tenantId?: string | undefined;
  agentId?: string | undefined;
  environmentId?: string | undefined;
  agentVersion?: string | undefined;
  principal?: Principal | undefined;
  /** Injectable fetch for tests. Defaults to global fetch. */
  fetch?: typeof fetch | undefined;
  /**
   * source_type stamped on every event. Must be one of the API's SOURCE_TYPES
   * enum (sdk|wrapper|ebpf|gateway|user|import). Default 'wrapper' (harness/hook
   * capture is auto-instrumentation, same category the auto-node collector uses).
   */
  sourceType?: 'sdk' | 'wrapper' | 'ebpf' | 'gateway' | 'user' | 'import' | 'harness' | undefined;
  /** Injectable event_id generator for tests. Defaults to crypto.randomUUID(). */
  newId?: (() => string) | undefined;
  /** Injectable clock for tests. Defaults to new Date(). */
  now?: (() => Date) | undefined;
  /** Max events buffered before a flush is triggered. Default 64. */
  batchSize?: number | undefined;
  /**
   * Max events ever held in memory awaiting a flush. Once exceeded, the
   * oldest events are dropped to make room for new ones and the drop count is
   * reported once. Default 10000.
   */
  maxPending?: number | undefined;
  /** Per-request timeout, enforced via AbortController. Default 10000ms. */
  requestTimeoutMs?: number | undefined;
  /** Sink for one-time (per diagnostic kind) error diagnostics. Default process.stderr. */
  logError?: ((message: string) => void) | undefined;
  /** Label used in the one-time error diagnostic. Default 'aer-emit'. */
  logLabel?: string | undefined;
  /**
   * Attach to an already-open session instead of opening a new one. When set,
   * the sink never POSTs /v1/sessions and emits straight to the given session
   * with the given ingest token. Used to share one AER session across separate
   * hook processes.
   */
  session?: { id: string; ingestToken: string } | undefined;
  /**
   * POST /complete on close(). Default true. Set false when this sink is a
   * short-lived participant in a session whose lifecycle another process owns
   * (e.g. a per-tool-call hook that must not end the harness session).
   */
  completeOnClose?: boolean | undefined;
  /**
   * Called once with the session identity the moment a session is opened
   * lazily (never called in attach mode). Lets the caller persist the id and
   * ingest token so later processes can attach to the same session.
   */
  onOpen?: ((info: { id: string; ingestToken: string; reused?: boolean }) => void) | undefined;
  /**
   * Whether POST /complete landed, for a caller holding recovery state. A
   * failed completion is otherwise only a line on stderr, and a caller that
   * discards its ingest token on close leaves the session open forever.
   */
  onComplete?: ((ok: boolean) => void) | undefined;
  /** Called once after close() settles all flushes and completion. Counts are
   * event-level, do not contain payloads, and never change onComplete's meaning. */
  onDeliveryReport?: ((report: DeliveryReport) => void) | undefined;
  /**
   * Which collector opened this session. The API stores it, and a reader
   * needs it to tell a harness recording from a wrapped process without
   * inferring it from what the events happen to contain.
   */
  collector?: { name: string; version?: string; schema_capability?: string } | undefined;
  /**
   * Idempotency key for session open (ADR-023 A1): a repeat open with the same
   * client_ref while the prior session is still running reuses it instead of
   * minting a duplicate. Derive with `deriveClientRef`. A strict server that
   * predates this field 400s the whole request; on that specific failure the
   * open is retried exactly once with client_ref omitted, so an old server
   * degrades to the pre-idempotency behaviour rather than failing outright.
   */
  clientRef?: string | undefined;
}

interface OpenSession {
  sessionId: string;
  ingestToken: string;
}

/** The subset of the /events response body this sink inspects. */
interface IngestResponseBody {
  accepted?: number;
  duplicates?: number;
  rejected?: number;
  dropped_keys?: string[];
  warning?: string;
}

/**
 * HTTP sink that speaks the AER control-plane API. The session is opened lazily on
 * the first emit so an idle producer never touches the network. All failures are
 * swallowed and logged at most once per diagnostic kind.
 */
export function createHttpSink(opts: HttpSinkOptions): EventSink {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const sourceType = opts.sourceType ?? 'wrapper';
  const genId = opts.newId ?? (() => globalThis.crypto.randomUUID());
  const clock = opts.now ?? (() => new Date());
  const batchSize = opts.batchSize ?? 64;
  const maxPending = opts.maxPending ?? DEFAULT_MAX_PENDING;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const label = opts.logLabel ?? 'aer-emit';
  const logError = opts.logError ?? ((m: string) => process.stderr.write(m + '\n'));

  // Attach mode: a session was handed to us, so we never open one.
  const attached = opts.session !== undefined;
  let session: OpenSession | null = attached
    ? { sessionId: opts.session!.id, ingestToken: opts.session!.ingestToken }
    : null;
  let openAttempted = attached;
  let openInFlight: Promise<OpenSession | null> | null = null;
  let disabled = false;
  const pending: Array<{ eventType: string; payload: Record<string, unknown>; eventId?: string }> = [];
  let droppedForCapacity = 0;
  const delivery: DeliveryReport = { emitted: 0, accepted: 0, duplicates: 0, dropped: 0, unconfirmed: 0 };
  let deliveryReported = false;
  let closed = false;

  function reportDelivery(): void {
    if (deliveryReported) return;
    deliveryReported = true;
    // Unexpected flush failures still leave the affected events unconfirmed.
    delivery.unconfirmed += Math.max(0, delivery.emitted - delivery.accepted - delivery.duplicates - delivery.dropped - delivery.unconfirmed);
    try {
      opts.onDeliveryReport?.({ ...delivery });
    } catch {
      /* reporting must never break the producer */
    }
  }

  // Every diagnostic kind (hard-disable, partial-accept, retry-exhausted,
  // buffer-overflow) logs at most once, so a chatty failure mode still leaves
  // exactly one line per kind rather than spamming stderr.
  const loggedKinds = new Set<string>();
  function noteOnce(kind: string, message: string): void {
    if (loggedKinds.has(kind)) return;
    loggedKinds.add(kind);
    try {
      logError(message);
    } catch {
      /* logging must never throw */
    }
  }

  function noteFatal(context: string, err: unknown): void {
    disabled = true;
    const msg = err instanceof Error ? err.message : String(err);
    noteOnce('disabled', `${label}: emit disabled after ${context}: ${msg}`);
  }

  // In-flight flush promises, tracked so close() can wait for ALL of them -
  // including one a threshold-crossing emit() started before close() was
  // ever called - not just a fresh flush of its own.
  const inFlightFlushes = new Set<Promise<void>>();
  let flushChain: Promise<void> = Promise.resolve();

  function scheduleFlush(): Promise<void> {
    const p = flushChain.then(() => doFlush());
    flushChain = p.catch(() => undefined);
    inFlightFlushes.add(p);
    const forget = (): void => {
      inFlightFlushes.delete(p);
    };
    p.then(forget, forget);
    return p;
  }

  async function sleep(ms: number): Promise<void> {
    if (ms <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  function parseRetryAfterMs(res: Response): number {
    const header = res.headers.get('retry-after');
    if (!header) return RETRY_BASE_MS;
    const seconds = Number(header);
    if (!Number.isFinite(seconds) || seconds < 0) return RETRY_BASE_MS;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }

  async function timedFetch(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      const res = await doFetch(url, { ...init, signal: controller.signal });
      // CVE-2026-111497: fetch() decodes Brotli lazily, on whichever later
      // read (.text()/.json()) this response gets, and a hostile or
      // compromised baseUrl picks Content-Encoding on its own regardless of
      // what was requested. One choke point for open/events/complete.
      const enc = res.headers.get('content-encoding');
      if (enc !== null && enc.toLowerCase() !== 'identity') {
        await res.body?.cancel().catch(() => {});
        throw new CompressedResponseError(`refusing a response compressed as '${enc}' (CVE-2026-111497)`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function openSession(): Promise<OpenSession | null> {
    if (session) return session;
    if (openInFlight) return openInFlight;
    openAttempted = true;
    openInFlight = (async () => {
      try {
        const bodyOf = (includeClientRef: boolean): Record<string, unknown> => {
          const body: Record<string, unknown> = {};
          if (opts.tenantId !== undefined) body['tenant_id'] = opts.tenantId;
          if (opts.agentId !== undefined) body['agent_id'] = opts.agentId;
          if (opts.environmentId !== undefined) body['environment_id'] = opts.environmentId;
          if (opts.agentVersion !== undefined) body['agent_version'] = opts.agentVersion;
          if (opts.principal !== undefined) body['principal'] = opts.principal;
          if (opts.collector !== undefined) body['collector'] = opts.collector;
          if (includeClientRef && opts.clientRef !== undefined) body['client_ref'] = opts.clientRef;
          return body;
        };
        const post = (body: Record<string, unknown>): Promise<Response> =>
          timedFetch(`${opts.baseUrl}/v1/sessions`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${opts.apiKey}`,
            },
            body: JSON.stringify(body),
          });

        let res = await post(bodyOf(true));
        // A server that predates client_ref rejects the whole request with a
        // strict-schema 400 rather than ignoring the unknown field. Retry
        // exactly once without it, so an old server degrades to the
        // pre-idempotency behaviour instead of failing the open outright.
        // Gated on the error body actually naming client_ref: a 400 for any
        // OTHER reason (a bad tenant_id, an oversized field) would otherwise
        // retry too, doubling the Argon2id cost of a rejection that client_ref
        // had nothing to do with.
        if (!res.ok && res.status === 400 && opts.clientRef !== undefined) {
          const bodyText = await res.text().catch(() => '');
          if (/client_ref/i.test(bodyText)) {
            res = await post(bodyOf(false));
          }
        }
        if (!res.ok) {
          noteFatal('session open', new Error(`HTTP ${res.status}`));
          return null;
        }
        const json = (await res.json()) as Record<string, unknown>;
        // The API returns agent_session_id (see POST /v1/sessions). Keep id/
        // session_id as tolerant fallbacks, but the real contract is first.
        const sessionId = pickString(json, ['agent_session_id', 'id', 'session_id']);
        const ingestToken = pickString(json, ['ingest_token', 'ingestToken', 'token']);
        if (!sessionId || !ingestToken) {
          noteFatal('session open', new Error('response missing id or ingest token'));
          return null;
        }
        session = { sessionId, ingestToken };
        if (opts.onOpen) {
          try {
            const info: { id: string; ingestToken: string; reused?: boolean } = { id: sessionId, ingestToken };
            if (json['reused'] === true) info.reused = true;
            opts.onOpen(info);
          } catch {
            /* onOpen persistence is best-effort and must never break the sink */
          }
        }
        return session;
      } catch (err) {
        noteFatal('session open', err);
        return null;
      } finally {
        openInFlight = null;
      }
    })();
    return openInFlight;
  }

  /** Codes where the credential or the session itself is gone: retrying cannot help. */
  function isTerminal(status: number): boolean {
    return status === 401 || status === 403 || status === 404 || status === 409;
  }

  /** Codes worth a bounded retry: rate limiting and transient upstream failures. */
  function isRetryable(status: number): boolean {
    return status === 429 || status === 502 || status === 503 || status === 504;
  }

  async function postChunkWithRetry(s: OpenSession, chunk: unknown[]): Promise<void> {
    let attempt = 0;
    for (;;) {
      let res: Response;
      try {
        res = await timedFetch(`${opts.baseUrl}/v1/sessions/${s.sessionId}/events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${s.ingestToken}`,
          },
          body: JSON.stringify(chunk),
        });
      } catch (err) {
        if (err instanceof CompressedResponseError) {
          delivery.unconfirmed += chunk.length;
          noteOnce('event-ingest-dropped', `${label}: cannot confirm a batch of ${chunk.length} events: ${err.message}`);
          return;
        }
        if (attempt < MAX_RETRIES) {
          attempt++;
          await sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
          continue;
        }
        delivery.unconfirmed += chunk.length;
        noteOnce(
          'event-ingest-dropped',
          `${label}: cannot confirm a batch of ${chunk.length} events after ${MAX_RETRIES} retries: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }

      if (isTerminal(res.status)) {
        delivery.dropped += chunk.length;
        noteFatal('event ingest', new Error(`HTTP ${res.status}`));
        return;
      }

      if (isRetryable(res.status)) {
        if (attempt < MAX_RETRIES) {
          attempt++;
          const waitMs = res.status === 429 ? parseRetryAfterMs(res) : RETRY_BASE_MS * 2 ** (attempt - 1);
          await sleep(waitMs);
          continue;
        }
        delivery.unconfirmed += chunk.length;
        noteOnce(
          'event-ingest-dropped',
          `${label}: cannot confirm a batch of ${chunk.length} events after ${MAX_RETRIES} retries: HTTP ${res.status}`,
        );
        return;
      }

      if (!res.ok) {
        // A 4xx refusal is a known drop; a 5xx may follow a committed write.
        // Keep the sink usable for later batches in either case.
        if (res.status >= 500) delivery.unconfirmed += chunk.length;
        else delivery.dropped += chunk.length;
        noteOnce('event-ingest-dropped', `${label}: ${res.status >= 500 ? 'cannot confirm' : 'dropping'} a batch of ${chunk.length} events: HTTP ${res.status}`);
        return;
      }

      let body: IngestResponseBody | null = null;
      try {
        body = (await res.json()) as IngestResponseBody;
      } catch {
        /* a 2xx without usable counts is unconfirmed, not a known drop */
      }
      if (body) {
        const rejected = typeof body.rejected === 'number' ? body.rejected : 0;
        if (res.status === 207 || rejected > 0 || body.dropped_keys?.length || body.warning) {
          noteOnce(
            'event-ingest-partial',
            `${label}: ingest reported issues on a batch (accepted=${body.accepted ?? '?'}, rejected=${rejected}${
              body.warning ? `, warning=${body.warning}` : ''
            })`,
          );
        }
      }
      const accepted = Number.isSafeInteger(body?.accepted) && body!.accepted! >= 0 ? body!.accepted! : 0;
      const duplicates = Number.isSafeInteger(body?.duplicates) && body!.duplicates! >= 0 ? body!.duplicates! : 0;
      const rejected = Number.isSafeInteger(body?.rejected) && body!.rejected! >= 0 ? body!.rejected! : 0;
      if (accepted + duplicates + rejected > chunk.length) {
        delivery.unconfirmed += chunk.length;
        noteOnce('event-ingest-counts', `${label}: ingest returned inconsistent event counts`);
        return;
      }
      delivery.accepted += accepted;
      delivery.duplicates += duplicates;
      delivery.dropped += rejected;
      delivery.unconfirmed += chunk.length - accepted - duplicates - rejected;
      return;
    }
  }

  async function doFlush(): Promise<void> {
    if (disabled) {
      delivery.dropped += pending.length;
      pending.length = 0;
      return;
    }
    // Never open a session just to flush nothing; an idle producer stays off-network.
    if (pending.length === 0) return;
    const s = session ?? (await openSession());
    if (!s) {
      delivery.dropped += pending.length;
      pending.length = 0;
      return;
    }
    if (pending.length === 0) return;
    // Wire shape MUST match the API's EventSchema: BaseEvent fields (event_id,
    // agent_session_id, source_type, timestamp_observed, severity_hint) plus
    // event_type + payload, posted as a BARE ARRAY. The variant schema is
    // .strict(), so stray keys (an old seq/type/ts) are rejected - send none.
    const ts = clock().toISOString();
    const all = pending.splice(0, pending.length).map((e) => ({
      event_id: e.eventId ?? genId(),
      agent_session_id: s.sessionId,
      event_type: e.eventType,
      source_type: sourceType,
      severity_hint: 'info' as const,
      timestamp_observed: ts,
      payload: e.payload,
    }));
    // Chunk so no single request can ever exceed the server's per-batch cap.
    for (let i = 0; i < all.length; i += MAX_EVENTS_PER_POST) {
      if (disabled) {
        delivery.dropped += all.length - i;
        return;
      }
      const chunk = all.slice(i, i + MAX_EVENTS_PER_POST);
      await postChunkWithRetry(s, chunk);
    }
  }

  // A single beforeExit handler flushes whatever is buffered, best-effort,
  // when the event loop would otherwise go idle. This is not a signal
  // handler and changes no signal semantics; a caller that wants the session
  // marked complete still must call close() itself.
  const exitHandler = (): void => {
    scheduleFlush().catch(() => undefined);
  };
  process.on('beforeExit', exitHandler);
  let exitHandlerRemoved = false;
  function removeExitHandler(): void {
    if (exitHandlerRemoved) return;
    exitHandlerRemoved = true;
    process.removeListener('beforeExit', exitHandler);
  }

  return {
    emit(eventType, payload, eventId): void {
      if (closed) {
        noteOnce('closed', `${label}: emit called after close; event was not recorded`);
        return;
      }
      delivery.emitted++;
      if (disabled) {
        delivery.dropped++;
        return;
      }
      const validId = eventId !== undefined && UUID_LOWER.test(eventId) ? eventId : undefined;
      pending.push(validId !== undefined ? { eventType, payload, eventId: validId } : { eventType, payload });
      if (pending.length > maxPending) {
        const overflow = pending.length - maxPending;
        pending.splice(0, overflow);
        droppedForCapacity += overflow;
        delivery.dropped += overflow;
        noteOnce(
          'buffer-overflow',
          `${label}: dropped ${overflow} oldest buffered event(s), buffer over its ${maxPending}-event cap (total dropped so far: ${droppedForCapacity})`,
        );
      }
      if (pending.length >= batchSize) {
        // fire-and-forget; the caller must never await the emit path
        scheduleFlush().catch(() => undefined);
      }
    },
    async close(): Promise<void> {
      removeExitHandler();
      closed = true;
      try {
        // Wait for the last flush and every threshold-triggered flush before
        // reporting delivery or completing the session.
        scheduleFlush().catch(() => undefined);
        while (inFlightFlushes.size > 0) {
          await Promise.allSettled([...inFlightFlushes]);
        }
        if (opts.completeOnClose === false) return;
        if (!openAttempted || disabled || !session) return;
        const reportComplete = (ok: boolean): void => {
          try {
            opts.onComplete?.(ok);
          } catch {
            /* best-effort, like onOpen */
          }
        };
        try {
          const res = await timedFetch(`${opts.baseUrl}/v1/sessions/${session.sessionId}/complete`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${session.ingestToken}`,
            },
            body: JSON.stringify({}),
          });
          if (!res.ok) noteOnce('complete-failed', `${label}: session complete failed: HTTP ${res.status}`);
          reportComplete(res.ok);
        } catch (err) {
          noteOnce('complete-failed', `${label}: session complete failed: ${err instanceof Error ? err.message : String(err)}`);
          reportComplete(false);
        }
      } finally {
        reportDelivery();
      }
    },
  };
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return null;
}
