// Read token usage off Codex `token_usage_record` lines and the active model
// off `turn_context` lines, never a `response_item` line (which can carry
// prompt/completion content, tool args or tool results).
//
// This shape is read from the openai/codex source, not a documented or
// versioned contract (Codex's own hooks docs say the transcript format may
// change without notice). See this change's commit message for the exact
// source files and struct fields this was checked against; re-check them if
// Codex stops emitting a matching line.

import { identifierField } from './model-usage.js';

export interface CodexUsage {
  responseId: string;
  turnId?: string;
  inputTokens?: number;
  outputTokens?: number;
}

export interface CodexSessionMeta {
  provider: string;
}

/** Model active for the following response records in a Codex rollout. */
export function extractCodexTurnModel(entry: unknown): string | undefined {
  const e = isObj(entry) ? entry : undefined;
  if (e?.['type'] !== 'turn_context') return undefined;
  const payload = isObj(e['payload']) ? e['payload'] : undefined;
  return identifierField(payload?.['model']);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function tokenCount(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined;
}

// Undefined means "not a usable token_usage_record"; callers skip the line
// rather than record a partial marker. Only `usage.input_tokens` and
// `usage.output_tokens` are read off `usage`: no other field of TokenUsage
// (and none of turn_token_usage/thread_token_usage, which are running totals,
// not this response's own count) is recorded here.
export function extractCodexUsage(entry: unknown): CodexUsage | undefined {
  const e = isObj(entry) ? entry : undefined;
  if (!e || e['type'] !== 'token_usage_record') return undefined;
  const payload = isObj(e['payload']) ? e['payload'] : undefined;
  if (!payload) return undefined;
  const responseId = identifierField(payload['response_id']);
  if (!responseId) return undefined;
  const usage = isObj(payload['usage']) ? payload['usage'] : undefined;
  const out: CodexUsage = { responseId };
  const turnId = identifierField(payload['turn_id']);
  if (turnId !== undefined) out.turnId = turnId;
  const inputTokens = tokenCount(usage?.['input_tokens']);
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  const outputTokens = tokenCount(usage?.['output_tokens']);
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  return out;
}

// Reads the vendor off a rollout's session_meta line, written once as the
// first line of every rollout file. Checked against real local sessions
// (~/.codex/sessions/**/*.jsonl): payload.model_provider is a plain string
// ("openai"), set once per session, never guessed from the model name. This
// is the real source of truth providerOf exists only to approximate for a
// transcript that predates this field or was truncated before line one.
export function extractCodexSessionMeta(entry: unknown): CodexSessionMeta | undefined {
  const e = isObj(entry) ? entry : undefined;
  if (!e || e['type'] !== 'session_meta') return undefined;
  const payload = isObj(e['payload']) ? e['payload'] : undefined;
  if (!payload) return undefined;
  const provider = identifierField(payload['model_provider']);
  if (!provider) return undefined;
  return { provider };
}
