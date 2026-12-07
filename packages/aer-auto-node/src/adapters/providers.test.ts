import { describe, it, expect } from 'vitest';
import { openaiConfig, openaiResponsesConfig, installOpenAIAdapter } from './openai.js';
import { PolicyEnforcer, AerPolicyError } from '../policy.js';
import { wrapCreate } from './llm-core.js';
import { responseTag, toolArgsTag } from '../commitment.js';
import { anthropicConfig, installAnthropicAdapter } from './anthropic.js';
import type { StreamAccumulator } from './stream-tap.js';
import type { CollectorEvent } from '../session.js';

function foldAll(cfg: { extractStreamChunk?: (c: unknown, a: StreamAccumulator) => void }, chunks: unknown[]): StreamAccumulator {
  const acc: StreamAccumulator = { tool_names: [], chunks: 0 };
  for (const c of chunks) { acc.chunks++; cfg.extractStreamChunk?.(c, acc); }
  return acc;
}

describe('openaiConfig extractors', () => {
  it('extracts model + streaming + tool count from request params', () => {
    expect(openaiConfig.extractRequest([{ model: 'gpt-4o', stream: true, tools: [{}, {}] }])).toEqual({
      provider: 'openai', model: 'gpt-4o', streaming: true, tools_available: 2,
    });
    expect(openaiConfig.extractRequest([{ messages: [] }])).toBeNull();
  });

  it('extracts usage, finish_reason, and tool-call names from a chat completion', () => {
    const res = openaiConfig.extractResponse({
      model: 'gpt-4o-2024',
      usage: { prompt_tokens: 50, completion_tokens: 12 },
      choices: [{
        finish_reason: 'tool_calls',
        message: { tool_calls: [{ function: { name: 'get_weather', arguments: '{"city":"oslo"}' } }] },
      }],
    });
    expect(res).toEqual({
      model: 'gpt-4o-2024', input_tokens: 50, output_tokens: 12, stop_reason: 'tool_calls', tool_names: ['get_weather'],
    });
    // arguments must never appear in extracted metadata
    expect(JSON.stringify(res)).not.toContain('oslo');
  });

  it('returns null for a non-completion object (e.g. a stream)', () => {
    expect(openaiConfig.extractResponse({ [Symbol.asyncIterator]: () => ({}) })).toBeNull();
  });

  it('folds streaming chunks: tool name on its opening delta, usage on the final chunk', () => {
    const acc = foldAll(openaiConfig, [
      { model: 'gpt-4o-2024', choices: [{ delta: { role: 'assistant' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'get_weather', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"oslo"}' } }] } }] },
      { choices: [{ finish_reason: 'tool_calls', delta: {} }] },
      { choices: [], usage: { prompt_tokens: 40, completion_tokens: 9 } },
    ]);
    expect(acc).toMatchObject({
      model: 'gpt-4o-2024', input_tokens: 40, output_tokens: 9, stop_reason: 'tool_calls', tool_names: ['get_weather'],
    });
    // streamed tool arguments must never be captured
    expect(JSON.stringify(acc)).not.toContain('oslo');
  });
});

describe('OpenAI Responses policy coverage', () => {
  it('blocks a denied Responses.create call before the SDK dispatches it', () => {
    let dispatched = 0;
    const responses = { create: (_p: unknown) => { dispatched++; return Promise.resolve({}); } };
    const events: CollectorEvent[] = [];
    const enforcer = new PolicyEnforcer({ policy_id: 'p1', version: 1, mode: 'block', on_unavailable: 'fail_open', llm: { denied_models: ['gpt-*'] } });
    const installed = installOpenAIAdapter((e) => events.push(e), {
      resolveProto: () => null,
      resolveResponsesProto: () => responses,
    }, undefined, { enforcer, emit: (event_type, payload) => events.push({ event_type, payload }) });
    expect(installed.enabled).toBe(true);
    expect(() => responses.create({ model: 'gpt-4o', input: 'secret' })).toThrow(AerPolicyError);
    expect(dispatched).toBe(0);
    expect(events.map((e) => e.event_type)).toEqual(['policy.violation']);
    installed.uninstall();
  });

  it('blocks Responses.compact before SDK dispatch', () => {
    let dispatched = 0;
    const responses = { create: () => Promise.resolve({}), compact: (_p: unknown) => { dispatched++; return Promise.resolve({}); } };
    const events: CollectorEvent[] = [];
    const enforcer = new PolicyEnforcer({ policy_id: 'p1', version: 1, mode: 'block', on_unavailable: 'fail_open', llm: { denied_models: ['gpt-*'] } });
    const installed = installOpenAIAdapter((e) => events.push(e), { resolveProto: () => null, resolveResponsesProto: () => responses }, undefined,
      { enforcer, emit: (event_type, payload) => events.push({ event_type, payload }) });
    expect(() => responses.compact({ model: 'gpt-4o' })).toThrow(AerPolicyError);
    expect(dispatched).toBe(0);
    installed.uninstall();
  });

  it('extracts Responses usage and tool names without content', () => {
    const result = openaiResponsesConfig.extractResponse({ model: 'gpt-4o', usage: { input_tokens: 3, output_tokens: 4 }, output: [
      { type: 'message', content: [{ type: 'output_text', text: 'secret' }] },
      { type: 'function_call', name: 'lookup', arguments: '{"secret":true}' },
    ] });
    expect(result).toMatchObject({ model: 'gpt-4o', input_tokens: 3, output_tokens: 4, tool_names: ['lookup'] });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('folds streamed Responses final usage without retaining text or arguments', () => {
    const acc = foldAll(openaiResponsesConfig, [
      { type: 'response.output_item.added', item: { type: 'function_call', name: 'lookup', arguments: 'secret' } },
      { type: 'response.output_text.delta', delta: 'secret' },
      { type: 'response.completed', response: { model: 'gpt-4o', status: 'completed', usage: { input_tokens: 3, output_tokens: 4 }, output: [] } },
    ]);
    expect(acc).toMatchObject({ model: 'gpt-4o', input_tokens: 3, output_tokens: 4, tool_names: ['lookup'] });
    expect(JSON.stringify(acc)).not.toContain('secret');
  });

  it('commits Responses input, output text and function arguments', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const response = { model: 'gpt-4o', usage: { input_tokens: 2, output_tokens: 3 }, output: [
      { type: 'message', content: [{ type: 'output_text', text: 'secret answer' }] },
      { type: 'function_call', name: 'lookup', arguments: '{"q":"secret"}' },
    ] };
    const wrapped = wrapCreate(async () => response, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    await wrapped({ model: 'gpt-4o', input: 'secret prompt' });
    await Promise.resolve();
    expect(events.find((e) => e.event_type === 'llm.prompt_committed')?.payload['wire_canon_tag']).toMatch(/^[0-9a-f]{64}$/);
    expect(events.find((e) => e.event_type === 'llm.completed')?.payload['response_tag']).toBe(responseTag(key, 'secret answer'));
    expect(events.find((e) => e.event_type === 'tool.selected')?.payload['tool_args_tag']).toBe(toolArgsTag(key, 'lookup', '{"q":"secret"}'));
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('records a failed Responses stream as an error completion', async () => {
    const events: CollectorEvent[] = [];
    const stream = { async *[Symbol.asyncIterator]() { yield { type: 'response.failed', response: { error: { message: 'secret' } } }; } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e));
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'secret', stream: true })) { /* consume */ }
    expect(events.find((e) => e.event_type === 'llm.completed')?.payload).toMatchObject({ ok: false, error: true });
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('commits streamed Responses text when the host consumes it', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const stream = { async *[Symbol.asyncIterator]() {
      yield { type: 'response.output_text.delta', delta: 'secret ' };
      yield { type: 'response.output_text.delta', delta: 'answer' };
      yield { type: 'response.completed', response: { model: 'gpt-4o', usage: { input_tokens: 2, output_tokens: 3 }, output: [] } };
    } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'prompt', stream: true })) { /* consume */ }
    expect(events.find((e) => e.event_type === 'llm.completed')?.payload['response_tag']).toBe(responseTag(key, 'secret answer'));
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('records a resolved failed Responses object as an error, without an answer tag', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const wrapped = wrapCreate(async () => ({ status: 'failed', model: 'gpt-4o', output: [], error: { message: 'secret' } }),
      openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    await wrapped({ model: 'gpt-4o', input: 'secret prompt' });
    await Promise.resolve();
    expect(events.find((e) => e.event_type === 'llm.completed')?.payload).toMatchObject({ ok: false, outcome: 'error', response_captured: false });
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('commits streamed function arguments from the done event, with no argument body in events', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const stream = { async *[Symbol.asyncIterator]() {
      yield { type: 'response.output_item.added', item: { type: 'function_call', id: 'item-1', name: 'lookup' } };
      yield { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{"q":' };
      yield { type: 'response.function_call_arguments.done', item_id: 'item-1', arguments: '{"q":"secret"}' };
      yield { type: 'response.completed', response: { model: 'gpt-4o', usage: { input_tokens: 1, output_tokens: 2 }, output: [] } };
    } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'prompt', stream: true })) { /* consume */ }
    const selected = events.find((e) => e.event_type === 'tool.selected');
    expect(selected?.payload['tool_args_tag']).toBe(toolArgsTag(key, 'lookup', '{"q":"secret"}'));
    expect(selected?.payload['request_ref']).toBe(events.find((e) => e.event_type === 'llm.requested')?.payload['request_ref']);
    expect(JSON.stringify(events)).not.toContain('secret');
  });

  it('marks a host-abandoned stream partial and never commits partial response text', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const stream = { async *[Symbol.asyncIterator]() {
      yield { type: 'response.output_text.delta', delta: 'private fragment' };
      yield { type: 'response.completed', response: { model: 'gpt-4o', output: [] } };
    } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'prompt', stream: true })) break;
    const completed = events.find((e) => e.event_type === 'llm.completed')?.payload;
    expect(completed).toMatchObject({ ok: false, outcome: 'partial', response_captured: false });
    expect(completed?.['response_tag']).toBeUndefined();
  });

  it('marks a resolved incomplete Responses object partial without tagging its text', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const wrapped = wrapCreate(async () => ({ status: 'incomplete', model: 'gpt-4o', output: [
      { type: 'message', content: [{ type: 'output_text', text: 'private fragment' }] },
    ] }), openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    await wrapped({ model: 'gpt-4o', input: 'prompt' });
    await Promise.resolve();
    const completed = events.find((e) => e.event_type === 'llm.completed')?.payload;
    expect(completed).toMatchObject({ ok: false, outcome: 'partial', response_captured: false });
    expect(completed?.['response_tag']).toBeUndefined();
  });

  it.each(['response.incomplete', 'missing terminal'])('marks %s stream partial without tagging fragment', async (terminal) => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const stream = { async *[Symbol.asyncIterator]() {
      yield { type: 'response.output_text.delta', delta: 'private fragment' };
      if (terminal === 'response.incomplete') yield { type: 'response.incomplete', response: { status: 'incomplete', model: 'gpt-4o', output: [] } };
    } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'prompt', stream: true })) { /* consume */ }
    const completed = events.find((e) => e.event_type === 'llm.completed')?.payload;
    expect(completed).toMatchObject({ ok: false, outcome: 'partial', response_captured: false });
    expect(completed?.['response_tag']).toBeUndefined();
  });

  it('does not tag a streamed function call whose complete arguments exceed the memory cap', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const huge = 'x'.repeat(2 * 1024 * 1024);
    const stream = { async *[Symbol.asyncIterator]() {
      yield { type: 'response.output_item.added', item: { type: 'function_call', id: 'item-1', name: 'lookup' } };
      yield { type: 'response.function_call_arguments.done', item_id: 'item-1', arguments: huge };
      yield { type: 'response.completed', response: { model: 'gpt-4o', output: [] } };
    } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'prompt', stream: true })) { /* consume */ }
    const selected = events.find((e) => e.event_type === 'tool.selected')?.payload;
    expect(selected).toMatchObject({ tool: 'lookup' });
    expect(selected?.['tool_args_tag']).toBeUndefined();
  });

  it('caps total retained streamed function arguments across calls', async () => {
    const key = Buffer.alloc(32, 7);
    const events: CollectorEvent[] = [];
    const args = 'x'.repeat(600 * 1024);
    const stream = { async *[Symbol.asyncIterator]() {
      for (const [id, name] of [['item-1', 'first'], ['item-2', 'second']]) {
        yield { type: 'response.output_item.added', item: { type: 'function_call', id, name } };
        yield { type: 'response.function_call_arguments.done', item_id: id, arguments: args };
      }
      yield { type: 'response.completed', response: { model: 'gpt-4o', output: [] } };
    } };
    const wrapped = wrapCreate(async () => stream, openaiResponsesConfig, (e) => events.push(e), undefined, undefined, { key, kid: 'test-kid' });
    for await (const _ of await wrapped({ model: 'gpt-4o', input: 'prompt', stream: true })) { /* consume */ }
    const selected = events.filter((e) => e.event_type === 'tool.selected').map((e) => e.payload);
    expect(selected).toHaveLength(2);
    expect(selected[0]?.['tool_args_tag']).toBe(toolArgsTag(key, 'first', args));
    expect(selected[1]?.['tool_args_tag']).toBeUndefined();
  });
});

describe('anthropicConfig extractors', () => {
  it('extracts model + streaming + tool count from request params', () => {
    expect(anthropicConfig.extractRequest([{ model: 'claude-opus-4', stream: false, tools: [{}] }])).toEqual({
      provider: 'anthropic', model: 'claude-opus-4', tools_available: 1,
    });
  });

  it('extracts usage, stop_reason, and tool_use names from a messages response', () => {
    const res = anthropicConfig.extractResponse({
      model: 'claude-opus-4-8',
      stop_reason: 'tool_use',
      usage: { input_tokens: 200, output_tokens: 35 },
      content: [
        { type: 'text', text: 'secret thoughts' },
        { type: 'tool_use', name: 'search_docs', input: { q: 'sensitive' } },
      ],
    });
    expect(res).toEqual({
      model: 'claude-opus-4-8', input_tokens: 200, output_tokens: 35, stop_reason: 'tool_use', tool_names: ['search_docs'],
    });
    expect(JSON.stringify(res)).not.toContain('secret thoughts');
    expect(JSON.stringify(res)).not.toContain('sensitive');
  });

  it('folds the message stream: input on message_start, output+stop on message_delta, tool name on content_block_start', () => {
    const acc = foldAll(anthropicConfig, [
      { type: 'message_start', message: { model: 'claude-opus-4-8', usage: { input_tokens: 210 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'search_docs', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"sensitive"}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 33 } },
      { type: 'message_stop' },
    ]);
    expect(acc).toMatchObject({
      model: 'claude-opus-4-8', input_tokens: 210, output_tokens: 33, stop_reason: 'tool_use', tool_names: ['search_docs'],
    });
    // streamed tool-input JSON must never be captured
    expect(JSON.stringify(acc)).not.toContain('sensitive');
  });
});

describe('install via injected prototype', () => {
  function capt() {
    const events: CollectorEvent[] = [];
    return { capture: (e: CollectorEvent) => events.push(e), events };
  }

  it('installOpenAIAdapter patches the resolved prototype create and emits events', async () => {
    const proto = { create: async (_p: unknown) => ({ model: 'gpt-4o', usage: { prompt_tokens: 1, completion_tokens: 2 }, choices: [] }) };
    const { capture, events } = capt();
    const { enabled, uninstall } = installOpenAIAdapter(capture, { resolveProto: () => proto });
    expect(enabled).toBe(true);

    await proto.create({ model: 'gpt-4o' });
    await Promise.resolve();
    expect(events.map((e) => e.event_type)).toEqual(['llm.requested', 'llm.completed']);
    expect(events[1]?.payload).toMatchObject({ provider: 'openai', input_tokens: 1, output_tokens: 2 });
    uninstall();
    expect(events.length).toBe(2); // calls after uninstall are not captured
    await proto.create({ model: 'gpt-4o' });
    await Promise.resolve();
    expect(events.length).toBe(2);
  });

  it('reports enabled:false and a no-op uninstall when the SDK is not resolvable', () => {
    const { capture } = capt();
    const { enabled, uninstall } = installAnthropicAdapter(capture, { resolveProto: () => null });
    expect(enabled).toBe(false);
    expect(() => uninstall()).not.toThrow();
  });
});
