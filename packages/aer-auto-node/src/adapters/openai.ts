// OpenAI SDK adapter. Wraps chat.completions.create to emit llm.* / tool.* from
// structured response metadata (model, usage, finish_reason, tool-call names).
// Never reads prompts, message text, or tool-call arguments.

import { wrapCreate, patchMethod, type ProviderConfig, type PolicyOptionSource, type CommitOption } from './llm-core.js';
import { loadAppModule, type AdapterDeps, type AdapterInstall, type ProtoTarget } from './resolve.js';
import type { AdapterStats } from './stats.js';
import type { CollectorEvent } from '../session.js';

export const openaiConfig: ProviderConfig = {
  provider: 'openai',
  stainlessClient: true,
  extractRequest(args) {
    const p = args[0] as { model?: unknown; stream?: unknown; tools?: unknown } | undefined;
    if (!p || typeof p !== 'object' || typeof p.model !== 'string') return null;
    return {
      provider: 'openai',
      model: p.model,
      ...(p.stream === true ? { streaming: true } : {}),
      ...(Array.isArray(p.tools) ? { tools_available: p.tools.length } : {}),
    };
  },
  extractResponse(response) {
    const r = response as {
      model?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      choices?: unknown;
    } | null;
    if (!r || typeof r !== 'object' || (!('usage' in r) && !('choices' in r))) return null;

    const usage = r.usage ?? {};
    const choices = Array.isArray(r.choices) ? r.choices : [];
    const tool_names: string[] = [];
    let stop_reason: string | undefined;
    if (choices[0] && typeof choices[0].finish_reason === 'string') stop_reason = choices[0].finish_reason;
    for (const c of choices) {
      const tcs = (c as { message?: { tool_calls?: unknown } })?.message?.tool_calls;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          const name = (tc as { function?: { name?: unknown } })?.function?.name;
          if (typeof name === 'string') tool_names.push(name);
        }
      }
    }
    return {
      ...(typeof r.model === 'string' ? { model: r.model } : {}),
      ...(typeof usage.prompt_tokens === 'number' ? { input_tokens: usage.prompt_tokens } : {}),
      ...(typeof usage.completion_tokens === 'number' ? { output_tokens: usage.completion_tokens } : {}),
      ...(stop_reason ? { stop_reason } : {}),
      tool_names,
    };
  },
  // Assembled response text for the response commitment (ADR-011). Concatenates
  // choice message content in order. Read only on the commitment path; one-way
  // hashed, never emitted.
  extractResponseText(response) {
    const r = response as { choices?: unknown } | null;
    if (!r || typeof r !== 'object' || !Array.isArray(r.choices)) return null;
    const parts: string[] = [];
    for (const c of r.choices) {
      const content = (c as { message?: { content?: unknown } })?.message?.content;
      if (typeof content === 'string') parts.push(content);
      else if (Array.isArray(content)) {
        for (const p of content) {
          const txt = (p as { text?: unknown })?.text;
          if (typeof txt === 'string') parts.push(txt);
        }
      }
    }
    return parts.length > 0 ? parts.join('') : null;
  },
  // Tool calls with arguments (ADR-011 slice 2). arguments is a JSON STRING in the
  // OpenAI shape; the commitment normalizes it so it matches Anthropic's object.
  extractToolCalls(response) {
    const r = response as { choices?: unknown } | null;
    if (!r || typeof r !== 'object' || !Array.isArray(r.choices)) return null;
    const calls: Array<{ name: string; args: unknown }> = [];
    for (const c of r.choices) {
      const tcs = (c as { message?: { tool_calls?: unknown } })?.message?.tool_calls;
      if (!Array.isArray(tcs)) continue;
      for (const tc of tcs) {
        const fn = (tc as { function?: { name?: unknown; arguments?: unknown } })?.function;
        if (typeof fn?.name === 'string') calls.push({ name: fn.name, args: fn.arguments });
      }
    }
    return calls.length > 0 ? calls : null;
  },
  // Tool RESULTS fed back into this request: OpenAI carries them as role:'tool'
  // messages. Commit the content (ADR-011 slice 2).
  extractToolResults(args) {
    const p = args[0] as { messages?: unknown } | undefined;
    if (!p || !Array.isArray(p.messages)) return null;
    const out: Array<{ content: unknown }> = [];
    for (const m of p.messages) {
      if (m && typeof m === 'object' && (m as { role?: unknown }).role === 'tool') {
        out.push({ content: (m as { content?: unknown }).content });
      }
    }
    return out.length > 0 ? out : null;
  },
  // Streaming response text delta (ADR-011 slice 2). Read only on the commitment
  // path; assembled + one-way hashed at stream end, never emitted.
  extractStreamText(chunk) {
    const c = chunk as { choices?: unknown } | null;
    if (!c || typeof c !== 'object' || !Array.isArray(c.choices)) return null;
    let text = '';
    for (const ch of c.choices) {
      const d = (ch as { delta?: { content?: unknown } })?.delta?.content;
      if (typeof d === 'string') text += d;
    }
    return text.length > 0 ? text : null;
  },
  // Streaming (v1.1): fold ChatCompletionChunk metadata. usage arrives on the
  // final chunk only when the caller set stream_options.include_usage; we read
  // it if present but never require it. tool-call NAMES appear in the delta that
  // opens each tool call; argument deltas are ignored.
  extractStreamChunk(chunk, acc) {
    const c = chunk as {
      model?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
      choices?: unknown;
    } | null;
    if (!c || typeof c !== 'object') return;
    if (typeof c.model === 'string') acc.model = c.model;
    const u = c.usage;
    if (u && typeof u === 'object') {
      if (typeof u.prompt_tokens === 'number') acc.input_tokens = u.prompt_tokens;
      if (typeof u.completion_tokens === 'number') acc.output_tokens = u.completion_tokens;
    }
    const choices = Array.isArray(c.choices) ? c.choices : [];
    for (const ch of choices) {
      const fr = (ch as { finish_reason?: unknown }).finish_reason;
      if (typeof fr === 'string') acc.stop_reason = fr;
      const tcs = (ch as { delta?: { tool_calls?: unknown } }).delta?.tool_calls;
      if (Array.isArray(tcs)) {
        for (const tc of tcs) {
          const name = (tc as { function?: { name?: unknown } })?.function?.name;
          if (typeof name === 'string' && name && !acc.tool_names.includes(name)) acc.tool_names.push(name);
        }
      }
    }
  },
};

/** OpenAI Responses uses a separate SDK resource and response schema. */
// A terminal function-call event carries the full argument string. Keep at most
// 1 MiB across a streamed response; larger calls stay name-only, never tagged
// from a prefix of their arguments.
const MAX_COMMIT_TOOL_ARGS_BYTES = 1024 * 1024;
const MAX_COMMIT_TOOL_CALLS = 256;

export const openaiResponsesConfig: ProviderConfig = {
  provider: 'openai',
  stainlessClient: true,
  streamRequiresTerminal: true,
  extractRequest: openaiConfig.extractRequest,
  isFailedResponse(response) {
    return (response as { status?: unknown } | null)?.status === 'failed';
  },
  isPartialResponse(response) {
    return (response as { status?: unknown } | null)?.status === 'incomplete';
  },
  extractResponseText(response) {
    const output = (response as { output?: unknown } | null)?.output;
    if (!Array.isArray(output)) return null;
    const parts: string[] = [];
    for (const item of output) {
      if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'message') continue;
      const content = (item as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const part of content) {
        if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'output_text') {
          const text = (part as { text?: unknown }).text;
          if (typeof text === 'string') parts.push(text);
        }
      }
    }
    return parts.length > 0 ? parts.join('') : null;
  },
  extractStreamText(chunk) {
    const c = chunk as { type?: unknown; delta?: unknown } | null;
    return c?.type === 'response.output_text.delta' && typeof c.delta === 'string' ? c.delta : null;
  },
  extractToolCalls(response) {
    const output = (response as { output?: unknown } | null)?.output;
    if (!Array.isArray(output)) return null;
    const calls: Array<{ name: string; args: unknown }> = [];
    for (const item of output) {
      if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'function_call') {
        const call = item as { name?: unknown; arguments?: unknown };
        if (typeof call.name === 'string') calls.push({ name: call.name, args: call.arguments });
      }
    }
    return calls.length > 0 ? calls : null;
  },
  extractToolResults(args) {
    const input = (args[0] as { input?: unknown } | null)?.input;
    if (!Array.isArray(input)) return null;
    const results: Array<{ content: unknown }> = [];
    for (const item of input) {
      if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'function_call_output') {
        results.push({ content: (item as { output?: unknown }).output });
      }
    }
    return results.length > 0 ? results : null;
  },
  extractResponse(response) {
    const r = response as { model?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; output?: unknown; status?: unknown } | null;
    if (!r || typeof r !== 'object' || (!('output' in r) && !('usage' in r))) return null;
    const tool_names: string[] = [];
    if (Array.isArray(r.output)) for (const item of r.output) {
      if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'function_call') {
        const name = (item as { name?: unknown }).name;
        if (typeof name === 'string') tool_names.push(name);
      }
    }
    return {
      ...(typeof r.model === 'string' ? { model: r.model } : {}),
      ...(typeof r.usage?.input_tokens === 'number' ? { input_tokens: r.usage.input_tokens } : {}),
      ...(typeof r.usage?.output_tokens === 'number' ? { output_tokens: r.usage.output_tokens } : {}),
      ...(typeof r.status === 'string' ? { stop_reason: r.status } : {}),
      tool_names,
    };
  },
  extractStreamChunk(chunk, acc) {
    const c = chunk as { type?: unknown; response?: { model?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown }; output?: unknown } } | null;
    if (!c || typeof c !== 'object') return;
    if (c.type === 'response.failed') {
      acc._providerFailed = true;
    } else if (c.type === 'response.completed' || c.type === 'response.incomplete') {
      if (c.type === 'response.completed') acc._providerCompleted = true;
      else acc._providerIncomplete = true;
      const meta = openaiResponsesConfig.extractResponse(c.response);
      if (!meta) return;
      if (meta.model) acc.model = meta.model;
      if (meta.input_tokens !== undefined) acc.input_tokens = meta.input_tokens;
      if (meta.output_tokens !== undefined) acc.output_tokens = meta.output_tokens;
      if (meta.stop_reason) acc.stop_reason = meta.stop_reason;
      for (const name of meta.tool_names) if (!acc.tool_names.includes(name)) acc.tool_names.push(name);
    } else if (c.type === 'response.output_item.added') {
      const item = (chunk as { item?: { type?: unknown; id?: unknown; name?: unknown } }).item;
      if (item?.type === 'function_call' && typeof item.name === 'string') {
        if (!acc.tool_names.includes(item.name)) acc.tool_names.push(item.name);
        if (typeof item.id === 'string') (acc._toolNamesByItemId ??= new Map()).set(item.id, item.name);
      }
    }
  },
  extractStreamToolCalls(chunk, acc) {
    const c = chunk as { type?: unknown; item_id?: unknown; arguments?: unknown; response?: { output?: unknown } } | null;
    if (!c || typeof c !== 'object') return;
    const add = (id: string, name: string, args: unknown): void => {
      const ids = (acc._commitToolCallIds ??= new Set());
      if (ids.has(id)) return;
      if (typeof args !== 'string') return;
      const bytes = Buffer.byteLength(args, 'utf8');
      if (bytes > MAX_COMMIT_TOOL_ARGS_BYTES || (acc._commitToolArgsBytes ?? 0) + bytes > MAX_COMMIT_TOOL_ARGS_BYTES || ids.size >= MAX_COMMIT_TOOL_CALLS) return;
      ids.add(id);
      acc._commitToolArgsBytes = (acc._commitToolArgsBytes ?? 0) + bytes;
      (acc._commitToolCalls ??= []).push({ name, args });
    };
    if (c.type === 'response.function_call_arguments.done' && typeof c.item_id === 'string' && typeof c.arguments === 'string') {
      const name = acc._toolNamesByItemId?.get(c.item_id);
      if (name) add(c.item_id, name, c.arguments);
    } else if (c.type === 'response.completed' && Array.isArray(c.response?.output)) {
      for (const [index, item] of c.response.output.entries()) {
        if (!item || typeof item !== 'object' || (item as { type?: unknown }).type !== 'function_call') continue;
        const call = item as { id?: unknown; name?: unknown; arguments?: unknown };
        if (typeof call.name === 'string' && typeof call.arguments === 'string') add(typeof call.id === 'string' ? call.id : `index:${index}`, call.name, call.arguments);
      }
    }
  },
};

type Capture = (event: CollectorEvent) => void;

export function installOpenAIAdapter(capture: Capture, deps: AdapterDeps = {}, stats?: AdapterStats, policy?: PolicyOptionSource, commit?: CommitOption): AdapterInstall {
  const proto = (deps.resolveProto ?? defaultResolveProto)();
  const responsesProto = (deps.resolveResponsesProto ?? (deps.resolveProto ? () => null : defaultResolveResponsesProto))();
  const uninstalls = [
    proto && patchMethod(proto, 'create', (orig) => wrapCreate(orig, openaiConfig, capture, stats, policy, commit), 'openai'),
    responsesProto && patchMethod(responsesProto, 'create', (orig) => wrapCreate(orig, openaiResponsesConfig, capture, stats, policy, commit), 'openai-responses'),
    responsesProto && patchMethod(responsesProto, 'compact', (orig) => wrapCreate(orig, openaiResponsesConfig, capture, stats, policy, commit), 'openai-responses-compact'),
  ].filter((u): u is () => void => typeof u === 'function');
  return { enabled: uninstalls.length > 0, uninstall: () => { for (const u of uninstalls) u(); } };
}

export const OPENAI_PACKAGE = 'openai';

/** The prototype carrying `create` inside one copy of the package. */
export function openaiProtoOf(mod: unknown): ProtoTarget | null {
  try {
    if (!mod) return null;
    const m = mod as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const OpenAI = (m['default'] ?? m['OpenAI'] ?? m) as any;
    const proto = OpenAI?.Chat?.Completions?.prototype ?? OpenAI?.Completions?.prototype;
    return proto && typeof proto.create === 'function' ? (proto as ProtoTarget) : null;
  } catch {
    return null;
  }
}

export function openaiResponsesProtoOf(mod: unknown): ProtoTarget | null {
  try {
    const m = mod as Record<string, unknown> | null;
    const OpenAI = (m?.['default'] ?? m?.['OpenAI'] ?? m) as { Responses?: { prototype?: ProtoTarget } } | null;
    const proto = OpenAI?.Responses?.prototype;
    return proto && typeof proto.create === 'function' ? proto : null;
  } catch { return null; }
}

function defaultResolveProto(): ProtoTarget | null {
  return openaiProtoOf(loadAppModule(OPENAI_PACKAGE));
}

function defaultResolveResponsesProto(): ProtoTarget | null {
  return openaiResponsesProtoOf(loadAppModule(OPENAI_PACKAGE));
}
