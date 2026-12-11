import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runHook, main, parseHardTimeoutMs } from './cli.js';

const CONFIGURED = {
  AER_API_KEY: 'k',
  AER_TENANT_ID: 't',
  AER_AGENT_ID: 'a',
  AER_ENV_ID: '01950000-0000-7000-8000-0000000000ad',
  AER_BASE_URL: 'https://api.test',
} as NodeJS.ProcessEnv;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// runHook uses the process-global fetch inside aer-emit's sink. Stub it per test.
function stubFetch() {
  const calls: string[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith('/v1/sessions')) return jsonResponse({ id: 's1', ingest_token: 'tok' });
    return jsonResponse({ ok: true });
  });
  vi.stubGlobal('fetch', fake);
  return { calls };
}

describe('aer-hook fail-open behavior', () => {
  it('unconfigured: does nothing and touches no network', async () => {
    const { calls } = stubFetch();
    await expect(
      runHook(['--harness', 'claude-code'], {}, { readInput: async () => '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"x"}}' }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('garbage stdin: resolves (exit 0) and never rejects', async () => {
    stubFetch();
    await expect(
      runHook(['--harness', 'claude-code'], CONFIGURED, { readInput: async () => 'not json {{{' }),
    ).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('empty stdin: resolves without emitting events', async () => {
    const { calls } = stubFetch();
    await expect(
      runHook(['--harness', 'claude-code'], CONFIGURED, { readInput: async () => '   ' }),
    ).resolves.toBeUndefined();
    // no session opened because nothing was emitted (idle producer stays off-network)
    expect(calls).toHaveLength(0);
    vi.unstubAllGlobals();
  });

  it('valid payload: opens a session and posts a tool event', async () => {
    const { calls } = stubFetch();
    await runHook(['--harness', 'claude-code'], CONFIGURED, {
      readInput: async () =>
        JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
        }),
    });
    expect(calls.some((u) => u.endsWith('/v1/sessions'))).toBe(true);
    expect(calls.some((u) => u.endsWith('/events'))).toBe(true);
    expect(calls.some((u) => u.endsWith('/complete'))).toBe(true);
    vi.unstubAllGlobals();
  });

  it('never rejects even if fetch throws for a valid payload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network down');
      }),
    );
    await expect(
      runHook(['--harness', 'codex'], CONFIGURED, {
        readInput: async () =>
          JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, turn_id: 't' }),
      }),
    ).resolves.toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('never writes to stdout', async () => {
    stubFetch();
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    });
    await runHook(['--harness', 'claude-code'], CONFIGURED, {
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    spy.mockRestore();
    expect(writes.join('')).toBe('');
    vi.unstubAllGlobals();
  });
});

// The bug this guards against: a harness fires the hook once per event as a
// SEPARATE process, so without cross-process correlation every tool call would
// open its own AER session. These drive runHook repeatedly against a SHARED
// cache dir (via XDG_CACHE_HOME) and count opens/completes.
describe('aer-hook cross-invocation session correlation', () => {
  let cacheDir: string;
  let openIds: string[];
  let opens: number;
  let completes: number;
  let eventSessionIds: string[];
  let fetchImpl: typeof fetch;

  const cc = (o: Record<string, unknown>): string => JSON.stringify(o);

  function envWith(): NodeJS.ProcessEnv {
    return { ...CONFIGURED, XDG_CACHE_HOME: cacheDir } as NodeJS.ProcessEnv;
  }
  function fire(payload: Record<string, unknown>): Promise<void> {
    return runHook(['--harness', 'claude-code'], envWith(), {
      readInput: async () => cc(payload),
      fetch: fetchImpl,
    });
  }

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hooks-test-'));
    openIds = [];
    opens = 0;
    completes = 0;
    eventSessionIds = [];
    fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions')) {
        opens += 1;
        const id = `sess-${opens}`;
        openIds.push(id);
        return jsonResponse({ id, ingest_token: `tok-${opens}` });
      }
      if (url.endsWith('/complete')) {
        completes += 1;
        return jsonResponse({ ok: true });
      }
      const m = /\/v1\/sessions\/([^/]+)\/events$/.exec(url);
      if (m) eventSessionIds.push(m[1]!);
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });

  it('SessionStart, 3 tool pairs, Stop => exactly ONE open and ONE complete', async () => {
    const sid = 'harness-session-1';
    await fire({ hook_event_name: 'SessionStart', session_id: sid });
    for (let i = 0; i < 3; i++) {
      await fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `c${i}` }, session_id: sid });
      await fire({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: {}, session_id: sid });
    }
    await fire({ hook_event_name: 'Stop', session_id: sid });

    expect(opens).toBe(1);
    expect(completes).toBe(1);
    // Every emitted event went to the one opened session.
    expect(eventSessionIds.length).toBeGreaterThan(0);
    expect(new Set(eventSessionIds)).toEqual(new Set(['sess-1']));
  });

  it('a tool event with no prior SessionStart opens once and is reused', async () => {
    const sid = 'harness-session-2';
    await fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, session_id: sid });
    await fire({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: {}, session_id: sid });
    expect(opens).toBe(1);
    expect(completes).toBe(0); // no Stop yet, session stays open
    expect(new Set(eventSessionIds)).toEqual(new Set(['sess-1']));
  });

  it('two different harness sessions get two different AER sessions', async () => {
    await fire({ hook_event_name: 'SessionStart', session_id: 'hs-A' });
    await fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, session_id: 'hs-A' });
    await fire({ hook_event_name: 'SessionStart', session_id: 'hs-B' });
    await fire({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, session_id: 'hs-B' });
    expect(opens).toBe(2);
    expect(new Set(eventSessionIds)).toEqual(new Set(['sess-1', 'sess-2']));
  });

  it('with nowhere to keep state, still resolves, never throws, and records the event on its own', async () => {
    // Point every place the store could live under a regular file, so every
    // mkdir fails with ENOTDIR. cacheDir (the real temp dir) is left for afterEach.
    const blocker = path.join(cacheDir, 'blocker-file');
    fs.writeFileSync(blocker, 'x');
    const badEnv = { ...CONFIGURED, XDG_CACHE_HOME: path.join(blocker, 'nope'), TMPDIR: blocker } as NodeJS.ProcessEnv;
    await expect(
      runHook(['--harness', 'claude-code'], badEnv, {
        readInput: async () => cc({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {}, session_id: 'hs-x' }),
        fetch: fetchImpl,
        hardTimeoutMs: 700,
      }),
    ).resolves.toBeUndefined();
    expect(opens).toBe(1);
    expect(completes).toBe(0);
  });

  // With no state, a lead Stop is sent on its own with client_ref, which the
  // server puts on the lead's RUNNING record; it must never complete it.
  it('a stateless lead Stop never completes the session it reached', async () => {
    const blocker = path.join(cacheDir, 'blocker-file');
    fs.writeFileSync(blocker, 'x');
    const badEnv = { ...CONFIGURED, XDG_CACHE_HOME: path.join(blocker, 'nope'), TMPDIR: blocker } as NodeJS.ProcessEnv;
    await runHook(['--harness', 'claude-code', '--lifecycle', 'v2'], badEnv, {
      readInput: async () => cc({ hook_event_name: 'Stop', session_id: 'hs-stop' }),
      fetch: fetchImpl,
      hardTimeoutMs: 700,
    });
    expect(completes).toBe(0);
  });

  // The TOCTOU bug this guards against: two hook processes for the SAME harness
  // session, launched together, both see no stored session and each open their
  // own upstream AER session, orphaning one. A slow (delayed) fetch widens the
  // race window the way a real network round trip does.
  it('two concurrent hooks for the same harness session converge on one AER session', async () => {
    const sid = 'harness-session-concurrent';
    const slowFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions')) {
        await new Promise((r) => setTimeout(r, 15));
        opens += 1;
        const id = `sess-${opens}`;
        openIds.push(id);
        return jsonResponse({ id, ingest_token: `tok-${opens}` });
      }
      if (url.endsWith('/complete')) {
        completes += 1;
        return jsonResponse({ ok: true });
      }
      const m = /\/v1\/sessions\/([^/]+)\/events$/.exec(url);
      if (m) eventSessionIds.push(m[1]!);
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    await Promise.all([
      runHook(['--harness', 'claude-code'], envWith(), {
        readInput: async () => cc({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'a' }, session_id: sid }),
        fetch: slowFetch,
      }),
      runHook(['--harness', 'claude-code'], envWith(), {
        readInput: async () =>
          cc({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'b' }, session_id: sid }),
        fetch: slowFetch,
      }),
    ]);

    expect(opens).toBe(1);
    expect(new Set(eventSessionIds)).toEqual(new Set(['sess-1']));
  });
});

// The bug this section guards against: Claude Code sends no model on any hook
// payload, so every hooks-recorded session had tool.* events and no llm.*
// events at all. transcript_path is on every payload, and the transcript's
// assistant entries carry message.model / message.usage, so PostToolUse/Stop/
// SubagentStop/SessionEnd read it (bounded, incremental, bodies-off) and emit
// llm.completed alongside the tool events.
describe('aer-hook Claude Code transcript llm usage', () => {
  let cacheDir: string;
  let transcriptDir: string;
  let postedEvents: Array<{ event_type: string; payload: Record<string, unknown> }>;
  let fetchImpl: typeof fetch;

  function envWith(): NodeJS.ProcessEnv {
    return { ...CONFIGURED, XDG_CACHE_HOME: cacheDir } as NodeJS.ProcessEnv;
  }

  function assistantLine(id: string, uuid: string, model = 'claude-opus-4-8', inTok = 12, outTok = 340): string {
    return JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: '2026-09-01T00:00:00.000Z',
      message: {
        id,
        role: 'assistant',
        model,
        usage: { input_tokens: inTok, output_tokens: outTok },
        content: [{ type: 'text', text: 'SECRET-ASSISTANT-TEXT' }],
      },
    });
  }

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hooks-transcript-'));
    transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hooks-transcript-file-'));
    postedEvents = [];
    fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions')) return jsonResponse({ id: 'sess-1', ingest_token: 'tok-1' });
      if (url.endsWith('/complete')) return jsonResponse({ ok: true });
      if (/\/v1\/sessions\/[^/]+\/events$/.test(url) && init?.body) {
        for (const e of JSON.parse(String(init.body)) as Array<Record<string, unknown>>) {
          postedEvents.push({ event_type: e['event_type'] as string, payload: e['payload'] as Record<string, unknown> });
        }
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  });

  it('PostToolUse with a transcript_path emits llm.completed with model + token counts', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    const sid = 'harness-llm-1';

    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({
          hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath,
          tool_name: 'Bash', tool_input: {}, tool_response: {},
        }),
    });

    const llm = postedEvents.find((e) => e.event_type === 'llm.completed');
    expect(llm).toBeDefined();
    expect(llm!.payload).toMatchObject({ model: 'claude-opus-4-8', provider: 'anthropic', input_tokens: 12, output_tokens: 340 });
  });

  it('reads SubagentStop agent transcript without resetting the parent transcript cursor', async () => {
    const parentPath = path.join(transcriptDir, 'parent.jsonl');
    const agentPath = path.join(transcriptDir, 'agent.jsonl');
    const sid = 'harness-subagent-usage-1';
    fs.writeFileSync(parentPath, assistantLine('parent-1', 'p1') + '\n');
    const agent = JSON.parse(assistantLine('agent-1', 'a1')) as Record<string, unknown>;
    agent['isSidechain'] = true;
    agent['agentId'] = 'agent-42';
    fs.writeFileSync(agentPath, JSON.stringify(agent) + '\n');
    const run = (payload: Record<string, unknown>) => runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl, readInput: async () => JSON.stringify({ session_id: sid, ...payload }),
    });
    await run({ hook_event_name: 'PostToolUse', transcript_path: parentPath, tool_name: 'Bash', tool_input: {}, tool_response: {} });
    await run({ hook_event_name: 'PostToolUse', transcript_path: agentPath, agent_id: 'agent-42', tool_name: 'Bash', tool_input: {}, tool_response: {} });
    await run({ hook_event_name: 'SubagentStop', transcript_path: parentPath, agent_transcript_path: agentPath, agent_id: 'agent-42' });
    fs.appendFileSync(parentPath, assistantLine('parent-2', 'p2') + '\n');
    await run({ hook_event_name: 'PostToolUse', transcript_path: parentPath, tool_name: 'Bash', tool_input: {}, tool_response: {} });
    const usage = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(usage).toHaveLength(3);
    expect(usage.map((e) => e.payload['harness_agent_id'])).toEqual([undefined, 'agent-42', undefined]);
  });

  it('uses the SubagentStop agent id for sidechain usage whose transcript entry omits it', async () => {
    const parentPath = path.join(transcriptDir, 'parent-no-entry-id.jsonl');
    const agentPath = path.join(transcriptDir, 'agent-no-entry-id.jsonl');
    fs.writeFileSync(parentPath, '');
    const agent = JSON.parse(assistantLine('agent-no-id', 'a1')) as Record<string, unknown>;
    agent['isSidechain'] = true;
    fs.writeFileSync(agentPath, JSON.stringify(agent) + '\n');
    const run = (payload: Record<string, unknown>) => runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () => JSON.stringify({ session_id: 'harness-subagent-no-entry-id', ...payload }),
    });
    await run({ hook_event_name: 'PostToolUse', transcript_path: parentPath, tool_name: 'Bash', tool_input: {}, tool_response: {} });
    await run({ hook_event_name: 'SubagentStop', transcript_path: parentPath, agent_transcript_path: agentPath, agent_id: 'agent-42' });
    const usage = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(usage).toHaveLength(1);
    expect(usage[0]!.payload['harness_agent_id']).toBe('agent-42');
  });

  it('reports completed-agent model calls omitted by the bounded outbox', async () => {
    const parentPath = path.join(transcriptDir, 'parent-many-calls.jsonl');
    const agentPath = path.join(transcriptDir, 'agent-many-calls.jsonl');
    fs.writeFileSync(parentPath, '');
    fs.writeFileSync(agentPath, Array.from({ length: 905 }, (_, i) => {
      const line = JSON.parse(assistantLine(`agent-${i}`, `a${i}`)) as Record<string, unknown>;
      line['isSidechain'] = true;
      line['agentId'] = 'agent-42';
      return JSON.stringify(line);
    }).join('\n') + '\n');
    const run = (payload: Record<string, unknown>) => runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl, readInput: async () => JSON.stringify({ session_id: 'harness-subagent-many-calls', ...payload }),
    });
    await run({ hook_event_name: 'PostToolUse', transcript_path: parentPath, tool_name: 'Bash', tool_input: {}, tool_response: {} });
    await run({ hook_event_name: 'SubagentStop', transcript_path: parentPath, agent_transcript_path: agentPath, agent_id: 'agent-42' });
    const report = postedEvents.find((e) => e.event_type === 'collector.report' && e.payload['phase'] === 'subagent_end');
    expect(report?.payload['events_dropped_budget']).toBe(5);
  });

  it('never puts the transcript assistant text on the wire', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'hs-y', transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    expect(JSON.stringify(postedEvents)).not.toContain('SECRET-ASSISTANT-TEXT');
  });

  it('is incremental across invocations: the second only reports the newly appended turn', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    const sid = 'harness-llm-2';
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    expect(postedEvents.filter((e) => e.event_type === 'llm.completed')).toHaveLength(1);

    fs.appendFileSync(transcriptPath, assistantLine('msg_2', 'a2', 'claude-opus-4-8', 1, 2) + '\n');
    postedEvents = [];
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    const second = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(second).toHaveLength(1);
    expect(second[0]!.payload['output_tokens']).toBe(2);
  });

  it('stays incremental on a third invocation: the transcript offset is never clobbered back to its first value', async () => {
    // Regression test: buildQueuedEvents used to run the Codex transcript
    // scanner unconditionally alongside the Claude Code one and apply both
    // scans' resulting state, even though the Codex scanner is a no-op on a
    // Claude Code event. Its "no-op" result is the PRIOR state unchanged
    // (not undefined), so from the third call onward it silently overwrote
    // the real scanner's freshly-advanced offset with the stale pre-scan
    // value, freezing the offset and re-emitting every message since.
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    const sid = 'harness-llm-3rd-call';
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });

    fs.appendFileSync(transcriptPath, assistantLine('msg_2', 'a2', 'claude-opus-4-8', 1, 2) + '\n');
    postedEvents = [];
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    expect(postedEvents.filter((e) => e.event_type === 'llm.completed')).toHaveLength(1);

    fs.appendFileSync(transcriptPath, assistantLine('msg_3', 'a3', 'claude-opus-4-8', 3, 4) + '\n');
    postedEvents = [];
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    const third = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(third).toHaveLength(1);
    expect(third[0]!.payload['output_tokens']).toBe(4);
  });

  it('does not re-emit on a re-run against the same unchanged transcript (session_end path)', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    const sid = 'harness-llm-3';
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
    });
    postedEvents = [];
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'SessionEnd', session_id: sid, transcript_path: transcriptPath, reason: 'other' }),
    });
    expect(postedEvents.filter((e) => e.event_type === 'llm.completed')).toHaveLength(0);
  });

  it('a PreToolUse (not a settle point) never scans the transcript', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    await runHook(['--harness', 'claude-code'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 'hs-z', transcript_path: transcriptPath, tool_name: 'Bash', tool_input: { command: 'ls' } }),
    });
    expect(postedEvents.some((e) => e.event_type === 'llm.completed')).toBe(false);
  });

  it('a missing transcript file is silent: no throw, no llm.completed, tool event still recorded', async () => {
    await expect(
      runHook(['--harness', 'claude-code'], envWith(), {
        fetch: fetchImpl,
        readInput: async () =>
          JSON.stringify({
            hook_event_name: 'PostToolUse', session_id: 'hs-missing', transcript_path: path.join(transcriptDir, 'gone.jsonl'),
            tool_name: 'Bash', tool_input: {}, tool_response: {},
          }),
      }),
    ).resolves.toBeUndefined();
    expect(postedEvents.some((e) => e.event_type === 'tool.completed')).toBe(true);
    expect(postedEvents.some((e) => e.event_type === 'llm.completed')).toBe(false);
  });

  // P2-2: with no session_id, every invocation is a fresh single-shot with no
  // persisted offset, so scanning would replay the whole transcript on each
  // call. Two calls against the same never-consumed transcript must not
  // double-report it.
  it('never scans the transcript on the no-session-id (!ref) single-shot path', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    for (let i = 0; i < 2; i++) {
      await runHook(['--harness', 'claude-code'], envWith(), {
        fetch: fetchImpl,
        readInput: async () =>
          JSON.stringify({ hook_event_name: 'PostToolUse', transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
      });
    }
    expect(postedEvents.some((e) => e.event_type === 'llm.completed')).toBe(false);
  });

  // With nowhere to keep a transcript position, reading the transcript would
  // send the same model calls again on every event, so it is not read at
  // all; the tool event itself is still recorded.
  it('never scans the transcript when no state can be kept', async () => {
    const transcriptPath = path.join(transcriptDir, 't.jsonl');
    fs.writeFileSync(transcriptPath, assistantLine('msg_1', 'a1') + '\n');
    const blocker = path.join(cacheDir, 'blocker-file');
    fs.writeFileSync(blocker, 'x');
    const badEnv = { ...CONFIGURED, XDG_CACHE_HOME: path.join(blocker, 'nope'), TMPDIR: blocker } as NodeJS.ProcessEnv;
    await runHook(['--harness', 'claude-code'], badEnv, {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({ hook_event_name: 'PostToolUse', session_id: 'hs-degraded', transcript_path: transcriptPath, tool_name: 'Bash', tool_input: {}, tool_response: {} }),
      hardTimeoutMs: 700,
    });
    expect(postedEvents.some((e) => e.event_type === 'tool.completed')).toBe(true);
    expect(postedEvents.some((e) => e.event_type === 'llm.completed')).toBe(false);
  });
});

// Codex sends no token usage on any hook payload either, but (unlike Claude
// Code) it carries no model/usage on its transcript's token_usage_record
// line either: the model comes from the triggering hook event's own
// `meta.model` (Codex sends `model` on every event), the token counts from
// the rollout. See codex-transcript.ts / shared/codex-usage.ts.
describe('aer-hook Codex transcript llm usage', () => {
  let cacheDir: string;
  let transcriptDir: string;
  let postedEvents: Array<{ event_type: string; payload: Record<string, unknown> }>;
  let fetchImpl: typeof fetch;

  function envWith(): NodeJS.ProcessEnv {
    return { ...CONFIGURED, XDG_CACHE_HOME: cacheDir } as NodeJS.ProcessEnv;
  }

  function tokenUsageRecordLine(responseId: string, turnId = 'turn_1', inTok = 12, outTok = 340): string {
    const usage = { input_tokens: inTok, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: outTok, reasoning_output_tokens: 0, total_tokens: inTok + outTok };
    return JSON.stringify({
      timestamp: '2026-10-12T00:00:00.000Z',
      type: 'token_usage_record',
      payload: {
        thread_id: 'thr_1', turn_id: turnId, session_id: 'ses_1', root_turn_id: turnId,
        response_id: responseId, usage, turn_token_usage: usage, thread_token_usage: usage,
      },
    });
  }

  // Real rollout's first line, trimmed of base_instructions (the full
  // system prompt, never read or recorded).
  function sessionMetaLine(provider: string): string {
    return JSON.stringify({
      timestamp: '2026-10-06T07:27:16.660Z', ordinal: 0, type: 'session_meta',
      payload: { session_id: 'ses_1', originator: 'codex_exec', cli_version: '0.155.0', model_provider: provider },
    });
  }

  beforeEach(() => {
    cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hooks-codex-transcript-'));
    transcriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hooks-codex-transcript-file-'));
    postedEvents = [];
    fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions')) return jsonResponse({ id: 'sess-1', ingest_token: 'tok-1' });
      if (url.endsWith('/complete')) return jsonResponse({ ok: true });
      if (/\/v1\/sessions\/[^/]+\/events$/.test(url) && init?.body) {
        for (const e of JSON.parse(String(init.body)) as Array<Record<string, unknown>>) {
          postedEvents.push({ event_type: e['event_type'] as string, payload: e['payload'] as Record<string, unknown> });
        }
      }
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.rmSync(transcriptDir, { recursive: true, force: true });
  });

  it('opens a Codex session with the CLI version observed in its rollout header', async () => {
    const transcriptPath = path.join(transcriptDir, 'rollout-version.jsonl');
    fs.writeFileSync(transcriptPath, sessionMetaLine('openai') + '\n');
    await runHook(['--harness', 'codex'], { ...envWith(), AER_SESSION_TAGS: 'env:dev,ticket:123' }, {
      fetch: fetchImpl,
      readInput: async () => JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'codex-version-1', transcript_path: transcriptPath }),
    });
    const open = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.find(([url]) => String(url).endsWith('/v1/sessions'));
    expect(open).toBeDefined();
    expect(JSON.parse(String(open?.[1]?.body))).toMatchObject({ agent_version: '0.155.0', tags: ['env:dev', 'ticket:123'] });
  });

  it('PostToolUse with a transcript_path emits llm.completed with the hook-event model + rollout token counts', async () => {
    const transcriptPath = path.join(transcriptDir, 'rollout.jsonl');
    fs.writeFileSync(transcriptPath, tokenUsageRecordLine('resp_1') + '\n');
    const sid = 'harness-codex-llm-1';

    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({
          hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath,
          model: 'gpt-5.1-codex', turn_id: 'turn_1', tool_use_id: 'tu_1',
          tool_name: 'shell', tool_input: {}, tool_response: {},
        }),
    });

    const llm = postedEvents.find((e) => e.event_type === 'llm.completed');
    expect(llm).toBeDefined();
    expect(llm!.payload).toMatchObject({ model: 'gpt-5.1-codex', provider: 'openai', input_tokens: 12, output_tokens: 340, turn_id: 'turn_1' });
  });

  it('attributes a Codex child rollout to the child without replacing the parent scan cursor', async () => {
    const parentPath = path.join(transcriptDir, 'parent.jsonl');
    const childPath = path.join(transcriptDir, 'child.jsonl');
    fs.writeFileSync(parentPath, sessionMetaLine('openai') + '\n' +
      JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn_p', model: 'gpt-parent' } }) + '\n' +
      tokenUsageRecordLine('parent-1', 'turn_p') + '\n');
    fs.writeFileSync(childPath, sessionMetaLine('openai') + '\n' +
      JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn_c', model: 'gpt-child' } }) + '\n' +
      tokenUsageRecordLine('child-1', 'turn_c') + '\n');
    const sid = 'codex-child-cursor';
    const run = (payload: Record<string, unknown>) => runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl, readInput: async () => JSON.stringify({ session_id: sid, ...payload }),
    });
    await run({ hook_event_name: 'PostToolUse', transcript_path: parentPath, model: 'gpt-parent', tool_name: 'shell', tool_input: {}, tool_response: {} });
    await run({ hook_event_name: 'PostToolUse', transcript_path: childPath, agent_id: 'child-7', agent_type: 'reviewer', model: 'gpt-child', tool_name: 'shell', tool_input: {}, tool_response: {} });
    await run({ hook_event_name: 'SubagentStop', transcript_path: parentPath, agent_transcript_path: childPath, agent_id: 'child-7', model: 'gpt-parent' });
    fs.appendFileSync(parentPath, tokenUsageRecordLine('parent-2', 'turn_p') + '\n');
    await run({ hook_event_name: 'PostToolUse', transcript_path: parentPath, model: 'gpt-parent', tool_name: 'shell', tool_input: {}, tool_response: {} });
    const usage = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(usage).toHaveLength(3);
    expect(usage.map((e) => [e.payload['model'], e.payload['harness_agent_id'], e.payload['main_thread']])).toEqual([
      ['gpt-parent', undefined, true], ['gpt-child', 'child-7', undefined], ['gpt-parent', undefined, true],
    ]);
    expect(postedEvents.some((e) => e.event_type === 'tool.completed' && e.payload['harness_agent_id'] === 'child-7')).toBe(true);
  });

  it('does not assign the parent hook model to a Codex child call with no rollout model', async () => {
    const childPath = path.join(transcriptDir, 'child-no-model.jsonl');
    fs.writeFileSync(childPath, tokenUsageRecordLine('child-no-model') + '\n');
    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl, readInput: async () => JSON.stringify({
        hook_event_name: 'SubagentStop', session_id: 'codex-child-no-model',
        agent_id: 'child-8', agent_transcript_path: childPath, model: 'gpt-parent',
      }),
    });
    expect(postedEvents.filter((e) => e.event_type === 'llm.completed')).toHaveLength(0);
  });

  it('does not emit an unattributed child model call if Codex omits its child ID', async () => {
    const childPath = path.join(transcriptDir, 'child-no-id.jsonl');
    fs.writeFileSync(childPath, JSON.stringify({ type: 'turn_context', payload: { turn_id: 'turn_c', model: 'gpt-child' } }) + '\n' +
      tokenUsageRecordLine('child-no-id', 'turn_c') + '\n');
    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl, readInput: async () => JSON.stringify({
        hook_event_name: 'SubagentStop', session_id: 'codex-child-no-id',
        agent_transcript_path: childPath, model: 'gpt-parent',
      }),
    });
    expect(postedEvents.filter((e) => e.event_type === 'llm.completed')).toHaveLength(0);
  });

  it('through the real hook entrypoint, reads the provider off session_meta rather than guessing from the model name', async () => {
    // A local-provider model name providerOf(model) could never resolve, so
    // this can only pass by actually reading session_meta, not by a
    // coincidental prefix match the way the fallback-path test above would
    // still pass even if the new code path were silently dead.
    const transcriptPath = path.join(transcriptDir, 'rollout.jsonl');
    fs.writeFileSync(transcriptPath, sessionMetaLine('ollama') + '\n' + tokenUsageRecordLine('resp_1') + '\n');
    const sid = 'harness-codex-llm-2';

    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl,
      readInput: async () =>
        JSON.stringify({
          hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath,
          model: 'llama-3-70b', turn_id: 'turn_1', tool_use_id: 'tu_1',
          tool_name: 'shell', tool_input: {}, tool_response: {},
        }),
    });

    const llm = postedEvents.find((e) => e.event_type === 'llm.completed');
    expect(llm).toBeDefined();
    expect(llm!.payload).toMatchObject({ model: 'llama-3-70b', provider: 'ollama', input_tokens: 12, output_tokens: 340 });
  });

  it('persists the cached provider in the session store across two hook invocations', async () => {
    const transcriptPath = path.join(transcriptDir, 'rollout.jsonl');
    const metaLine = sessionMetaLine('ollama');
    fs.writeFileSync(transcriptPath, metaLine + '\n' + tokenUsageRecordLine('resp_1') + '\n');
    const sid = 'harness-codex-llm-3';
    const input = (responseId: string): string => JSON.stringify({
      hook_event_name: 'PostToolUse', session_id: sid, transcript_path: transcriptPath,
      model: 'llama-3-70b', turn_id: 'turn_1', tool_use_id: `tu_${responseId}`,
      tool_name: 'shell', tool_input: {}, tool_response: {},
    });

    await runHook(['--harness', 'codex'], envWith(), { fetch: fetchImpl, readInput: async () => input('resp_1') });

    // Corrupt session_meta (same byte length, so the token_usage_record
    // offsets after it stay valid) before the second invocation. Each hook
    // invocation is a fresh process reading state from disk, so the only way
    // the second call still reports 'ollama' is a real persisted cache, not
    // in-memory state.
    const garbageLine = 'x'.repeat(metaLine.length);
    const contents = fs.readFileSync(transcriptPath, 'utf8');
    fs.writeFileSync(transcriptPath, garbageLine + contents.slice(metaLine.length));
    fs.appendFileSync(transcriptPath, tokenUsageRecordLine('resp_2') + '\n');

    await runHook(['--harness', 'codex'], envWith(), { fetch: fetchImpl, readInput: async () => input('resp_2') });

    const llmEvents = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(llmEvents).toHaveLength(2);
    expect(llmEvents[1]!.payload).toMatchObject({ provider: 'ollama' });
  });

  it('does not carry a stale provider into a new transcript file with none of its own', async () => {
    const firstTranscript = path.join(transcriptDir, 'rollout-a.jsonl');
    fs.writeFileSync(firstTranscript, sessionMetaLine('ollama') + '\n' + tokenUsageRecordLine('resp_1') + '\n');
    const sid = 'harness-codex-llm-4';

    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl,
      readInput: async () => JSON.stringify({
        hook_event_name: 'PostToolUse', session_id: sid, transcript_path: firstTranscript,
        model: 'llama-3-70b', turn_id: 'turn_1', tool_use_id: 'tu_1',
        tool_name: 'shell', tool_input: {}, tool_response: {},
      }),
    });

    // A second, DIFFERENT transcript with no session_meta line at all (the
    // shape a fresh rollout racing the hook, or a harness that never writes
    // one, would produce). The stale 'ollama' from the first file must not
    // leak into this one; providerOf('gpt-5') resolves deterministically to
    // 'openai' instead.
    const secondTranscript = path.join(transcriptDir, 'rollout-b.jsonl');
    fs.writeFileSync(secondTranscript, tokenUsageRecordLine('resp_2') + '\n');

    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl,
      readInput: async () => JSON.stringify({
        hook_event_name: 'PostToolUse', session_id: sid, transcript_path: secondTranscript,
        model: 'gpt-5', turn_id: 'turn_1', tool_use_id: 'tu_2',
        tool_name: 'shell', tool_input: {}, tool_response: {},
      }),
    });

    // The second call's own emission uses the fresh scan's provider
    // directly, so it would pass even with a stale write-back. The leak
    // only shows up on a THIRD call still on secondTranscript: by then
    // sameFile reads true against whatever got persisted, so a stale
    // write-back would surface as a cached 'ollama' instead of a fresh
    // providerOf('gpt-5') resolution.
    fs.appendFileSync(secondTranscript, tokenUsageRecordLine('resp_3') + '\n');
    await runHook(['--harness', 'codex'], envWith(), {
      fetch: fetchImpl,
      readInput: async () => JSON.stringify({
        hook_event_name: 'PostToolUse', session_id: sid, transcript_path: secondTranscript,
        model: 'gpt-5', turn_id: 'turn_1', tool_use_id: 'tu_3',
        tool_name: 'shell', tool_input: {}, tool_response: {},
      }),
    });

    const llmEvents = postedEvents.filter((e) => e.event_type === 'llm.completed');
    expect(llmEvents).toHaveLength(3);
    expect(llmEvents[0]!.payload).toMatchObject({ provider: 'ollama' });
    expect(llmEvents[1]!.payload).toMatchObject({ provider: 'openai' });
    expect(llmEvents[2]!.payload).toMatchObject({ provider: 'openai' });
  });
});

describe('parseHardTimeoutMs', () => {
  it('returns undefined (use the default) when unset', () => {
    const warn = vi.fn();
    expect(parseHardTimeoutMs({}, warn)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts a positive integer string', () => {
    const warn = vi.fn();
    expect(parseHardTimeoutMs({ AER_HOOK_TIMEOUT_MS: '15000' }, warn)).toBe(15000);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['0', '-1', '1.5', 'nope', ''])('falls back and warns once on an invalid value %p', (raw) => {
    const warn = vi.fn();
    expect(parseHardTimeoutMs({ AER_HOOK_TIMEOUT_MS: raw }, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// Production session creation measures 3-4s; the hard timeout must give that
// room while still guaranteeing the hook never blocks the harness's tool.
describe('main() hard-timeout budget', () => {
  it('never blocks: exits the race and writes one stderr diagnostic when runHook exceeds the budget', async () => {
    const stderrWrites: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    });

    const neverResolvingFetch = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const started = Date.now();
    await main(['--harness', 'claude-code'], { ...CONFIGURED, AER_HOOK_TIMEOUT_MS: '30' }, {
      readInput: async () => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }),
      fetch: neverResolvingFetch,
    });
    const elapsed = Date.now() - started;

    spy.mockRestore();
    expect(elapsed).toBeLessThan(1000); // bounded by the 30ms override, not left hanging
    expect(stderrWrites.join('')).toMatch(/timed out|timeout/i);
    expect(stderrWrites.join('')).not.toMatch(/bearer|ingest[-_]?token/i);
  });

  it('does not log a timeout diagnostic when runHook completes within the budget', async () => {
    const stderrWrites: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    const fastFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/v1/sessions')) return jsonResponse({ id: 's1', ingest_token: 'tok' });
      return jsonResponse({ ok: true });
    }) as unknown as typeof fetch;

    await main(['--harness', 'claude-code'], CONFIGURED, {
      readInput: async () => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} }),
      fetch: fastFetch,
    });

    spy.mockRestore();
    expect(stderrWrites.join('')).toBe('');
  });
});

// The structural guarantee these pin: runHook/main swallow every throw and
// the only process.stdout.write in cli.ts is behind --version, so a
// ConfigChange that hits a bad settings file never surfaces as a blocking
// decision to the harness. Fable's review flagged the existing "never
// signals exit 2" tests (core.test.ts, config-change-plan.test.ts) for
// asserting only the payload's shape, never the process behavior itself.
describe('ConfigChange end to end: malformed and oversized settings never signal exit 2', () => {
  it('a malformed settings file never throws, writes nothing to stdout, and never exits the process itself', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hook-configchange-'));
    try {
      const file = path.join(dir, 'settings.json');
      fs.writeFileSync(file, '{ not json');
      const { calls } = stubFetch();
      const writes: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as unknown as typeof process.exit);

      await expect(
        main(['--harness', 'claude-code'], CONFIGURED, {
          readInput: async () =>
            JSON.stringify({ hook_event_name: 'ConfigChange', session_id: 's-cc-1', source: 'project_settings', file_path: file, cwd: dir }),
        }),
      ).resolves.toBeUndefined();

      stdoutSpy.mockRestore();
      exitSpy.mockRestore();
      vi.unstubAllGlobals();
      expect(writes.join('')).toBe('');
      expect(exitSpy).not.toHaveBeenCalled();
      expect(calls.length).toBeGreaterThan(0); // the event still made it onto the wire
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an oversized settings file never throws and writes nothing to stdout', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-hook-configchange-big-'));
    try {
      const file = path.join(dir, 'settings.json');
      fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x20));
      stubFetch();
      const writes: string[] = [];
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      });

      await expect(
        main(['--harness', 'claude-code'], CONFIGURED, {
          readInput: async () =>
            JSON.stringify({ hook_event_name: 'ConfigChange', session_id: 's-cc-2', source: 'project_settings', file_path: file, cwd: dir }),
        }),
      ).resolves.toBeUndefined();

      stdoutSpy.mockRestore();
      vi.unstubAllGlobals();
      expect(writes.join('')).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
