// tailTranscript reads whatever complete new JSONL lines a Claude Code
// transcript has gained since the last call, bounded and fail-open, and
// reduces each assistant entry to model + token counts. This locks the
// incremental-read contract in isolation, before session-store/cli wiring.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { tailTranscript, MAX_TRANSCRIPT_READ_BYTES } from './transcript-tail.js';

function assistantLine(opts: { id: string; uuid: string; model?: string; inTok?: number; outTok?: number; ts?: string; text?: string }): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: opts.uuid,
    timestamp: opts.ts ?? '2026-09-01T00:00:00.000Z',
    message: {
      id: opts.id,
      role: 'assistant',
      model: opts.model ?? 'claude-opus-4-8',
      usage: { input_tokens: opts.inTok ?? 10, output_tokens: opts.outTok ?? 20, cache_read_input_tokens: 9999 },
      content: [{ type: 'text', text: opts.text ?? 'SECRET-COMPLETION-TEXT' }],
    },
  });
}

function userToolResultLine(): string {
  return JSON.stringify({
    type: 'user',
    uuid: 'u1',
    timestamp: '2026-09-01T00:00:01.000Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'SECRET-RESULT-TEXT' }] },
  });
}

describe('tailTranscript', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-transcript-'));
    file = path.join(dir, 't.jsonl');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads new complete assistant lines and extracts model + token counts only', () => {
    fs.writeFileSync(file, assistantLine({ id: 'msg_1', uuid: 'a1', inTok: 12, outTok: 340 }) + '\n');
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({ messageId: 'msg_1', model: 'claude-opus-4-8', provider: 'anthropic', inputTokens: 12, outputTokens: 340 });
    expect(result.nextOffset).toBeGreaterThan(0);
    expect(result.reset).toBe(false);
  });

  it('never carries message text or tool result content in the result', () => {
    fs.writeFileSync(file, assistantLine({ id: 'msg_1', uuid: 'a1' }) + '\n' + userToolResultLine() + '\n');
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    const blob = JSON.stringify(result);
    expect(blob).not.toContain('SECRET-COMPLETION-TEXT');
    expect(blob).not.toContain('SECRET-RESULT-TEXT');
  });

  it('does not consume a trailing partial line', () => {
    const complete = assistantLine({ id: 'msg_1', uuid: 'a1' }) + '\n';
    const partial = '{"type":"assistant","message":{"id":"msg_2"';
    fs.writeFileSync(file, complete + partial);
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events.map((e) => e.messageId)).toEqual(['msg_1']);
    expect(result.nextOffset).toBe(Buffer.byteLength(complete, 'utf8'));
  });

  it('is incremental: a second call from the returned offset sees only newly appended lines', () => {
    fs.writeFileSync(file, assistantLine({ id: 'msg_1', uuid: 'a1' }) + '\n');
    const first = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    fs.appendFileSync(file, assistantLine({ id: 'msg_2', uuid: 'a2' }) + '\n');
    const second = tailTranscript({ transcriptPath: file, offset: first.nextOffset, emittedMessageIds: [] });
    expect(second.events.map((e) => e.messageId)).toEqual(['msg_2']);
  });

  it('dedupes streamed partial entries sharing a message id, keeping the final usage', () => {
    const stream =
      assistantLine({ id: 'msg_1', uuid: 'a1', inTok: 5, outTok: 1 }) + '\n' +
      assistantLine({ id: 'msg_1', uuid: 'a2', inTok: 5, outTok: 40 }) + '\n' +
      assistantLine({ id: 'msg_1', uuid: 'a3', inTok: 5, outTok: 340 }) + '\n';
    fs.writeFileSync(file, stream);
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.outputTokens).toBe(340);
  });

  it('leaves a message unattributed when repeated rows disagree about its lane', () => {
    const row = (uuid: string, sidechain: boolean, agentId?: string) => {
      const line = JSON.parse(assistantLine({ id: 'msg_1', uuid })) as Record<string, unknown>;
      line['isSidechain'] = sidechain;
      if (agentId !== undefined) line['agentId'] = agentId;
      return JSON.stringify(line);
    };
    fs.writeFileSync(file, [row('a1', false), row('a2', true, 'child-a'), row('a3', false)].join('\n') + '\n');
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.isSidechain).toBeUndefined();
    expect(result.events[0]!.harnessAgentId).toBeUndefined();
  });

  it('skips a message id already in emittedMessageIds', () => {
    fs.writeFileSync(file, assistantLine({ id: 'msg_1', uuid: 'a1' }) + '\n');
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: ['msg_1'] });
    expect(result.events).toHaveLength(0);
  });

  it('resets to offset 0 without re-emitting when the file shrinks (truncation/rotation)', () => {
    fs.writeFileSync(file, assistantLine({ id: 'msg_1', uuid: 'a1' }) + '\n' + assistantLine({ id: 'msg_2', uuid: 'a2' }) + '\n');
    const first = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(first.events.map((e) => e.messageId)).toEqual(['msg_1', 'msg_2']);

    // Truncate to a short new transcript (a new session reusing the path).
    fs.writeFileSync(file, assistantLine({ id: 'msg_3', uuid: 'a3' }) + '\n');
    const afterTruncate = tailTranscript({
      transcriptPath: file,
      offset: first.nextOffset,
      emittedMessageIds: ['msg_1', 'msg_2'],
    });
    expect(afterTruncate.reset).toBe(true);
    // Only the genuinely new message comes back; the already-emitted ids
    // from before the truncation are never repeated even though the offset
    // reset re-scans from byte 0.
    expect(afterTruncate.events.map((e) => e.messageId)).toEqual(['msg_3']);
  });

  it('bounds the read to MAX_TRANSCRIPT_READ_BYTES and carries the offset forward', () => {
    const line = assistantLine({ id: 'msg_pad', uuid: 'pad', text: 'x'.repeat(1000) }) + '\n';
    const linesNeeded = Math.ceil((MAX_TRANSCRIPT_READ_BYTES * 1.5) / Buffer.byteLength(line, 'utf8'));
    let content = '';
    for (let i = 0; i < linesNeeded; i++) {
      content += assistantLine({ id: `msg_${i}`, uuid: `u${i}`, text: 'x'.repeat(1000) }) + '\n';
    }
    fs.writeFileSync(file, content);
    const first = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(first.nextOffset).toBeLessThan(Buffer.byteLength(content, 'utf8'));
    expect(first.nextOffset).toBeLessThanOrEqual(MAX_TRANSCRIPT_READ_BYTES);

    const second = tailTranscript({ transcriptPath: file, offset: first.nextOffset, emittedMessageIds: first.events.map((e) => e.messageId) });
    // Together the two bounded reads eventually see every line.
    const seen = new Set([...first.events, ...second.events].map((e) => e.messageId));
    expect(seen.has('msg_0')).toBe(true);
  });

  it('holds back a message id straddling a cap-limited read, so its final usage is not lost', () => {
    // A fixed-byte-length line lets the boundary between two reads be placed
    // exactly on a message id, rather than approximately.
    const LINE_LEN = 300;
    function fixedLine(id: string, uuid: string, outTok: number): string {
      const build = (padLen: number): string =>
        JSON.stringify({
          type: 'assistant', uuid,
          timestamp: '2026-09-01T00:00:00.000Z',
          message: { id, role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: outTok }, content: [{ type: 'text', text: 'x'.repeat(Math.max(0, padLen)) }] },
        });
      const base = build(0);
      const line = build(LINE_LEN - Buffer.byteLength(base, 'utf8'));
      expect(Buffer.byteLength(line, 'utf8')).toBe(LINE_LEN);
      return line;
    }
    const STRIDE = LINE_LEN + 1; // + the '\n' each written line is followed by

    const numLines = Math.floor(MAX_TRANSCRIPT_READ_BYTES / STRIDE);
    // numLines * STRIDE <= MAX_TRANSCRIPT_READ_BYTES < (numLines + 1) * STRIDE,
    // so the boundary message is exactly the last complete line the first
    // read can hold.
    let content = '';
    for (let i = 0; i < numLines - 1; i++) content += fixedLine(`filler_${i}`, `fu${i}`, 1) + '\n';
    content += fixedLine('boundary_msg', 'ub-a', 1) + '\n'; // stale usage: still streaming
    for (let i = 0; i < 20; i++) content += fixedLine(`after_${i}`, `au${i}`, 1) + '\n';
    content += fixedLine('boundary_msg', 'ub-b', 999) + '\n'; // the real final usage

    fs.writeFileSync(file, content);
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(MAX_TRANSCRIPT_READ_BYTES);

    const first = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(first.events.some((e) => e.messageId === 'boundary_msg')).toBe(false);
    expect(first.events.some((e) => e.messageId === 'filler_0')).toBe(true);
    // Rolled back to right before boundary_msg's own line, not the full window.
    expect(first.nextOffset).toBe((numLines - 1) * STRIDE);

    const second = tailTranscript({
      transcriptPath: file,
      offset: first.nextOffset,
      emittedMessageIds: first.events.map((e) => e.messageId),
    });
    const boundaryEvent = second.events.find((e) => e.messageId === 'boundary_msg');
    expect(boundaryEvent).toBeDefined();
    // The final, later usage was captured, not the stale mid-stream one.
    expect(boundaryEvent!.outputTokens).toBe(999);
  });

  it('tolerates a missing transcript file silently', () => {
    const result = tailTranscript({ transcriptPath: path.join(dir, 'nope.jsonl'), offset: 0, emittedMessageIds: [] });
    expect(result.events).toEqual([]);
    expect(result.nextOffset).toBe(0);
    expect(result.reset).toBe(false);
  });

  it('refuses a non-regular file at the transcript path (e.g. a directory)', () => {
    const notAFile = path.join(dir, 'a-directory.jsonl');
    fs.mkdirSync(notAFile);
    const result = tailTranscript({ transcriptPath: notAFile, offset: 0, emittedMessageIds: [] });
    expect(result.events).toEqual([]);
    expect(result.nextOffset).toBe(0);
    expect(result.reset).toBe(false);
  });

  it('tolerates malformed JSON lines and non-assistant entries', () => {
    fs.writeFileSync(
      file,
      'not json at all\n' +
        JSON.stringify({ type: 'system', uuid: 's1' }) + '\n' +
        assistantLine({ id: 'msg_1', uuid: 'a1' }) + '\n',
    );
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events.map((e) => e.messageId)).toEqual(['msg_1']);
  });

  it('falls back to entry.uuid when the message carries no id', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'assistant',
        uuid: 'fallback-uuid',
        timestamp: '2026-09-01T00:00:00.000Z',
        message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 2 } },
      }) + '\n',
    );
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events[0]!.messageId).toBe('fallback-uuid');
  });

  it('skips an assistant entry with no model rather than emitting a partial marker', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', usage: { input_tokens: 1 } } }) + '\n',
    );
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toEqual([]);
  });

  it('carries the observed agentId only for a sidechain transcript entry', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        isSidechain: true,
        agentId: 'agent-42',
        agentType: 'code-reviewer',
        timestamp: '2026-09-01T00:00:00.000Z',
        message: { id: 'msg_sub', role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 2 } },
      }) + '\n',
    );
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events[0]).toMatchObject({ isSidechain: true, agentType: 'code-reviewer', harnessAgentId: 'agent-42' });
  });

  it('does not assign a parent entry or an invalid sidechain id to a subagent', () => {
    const parent = JSON.parse(assistantLine({ id: 'parent', uuid: 'p1' })) as Record<string, unknown>;
    parent['agentId'] = 'agent-42';
    const invalid = JSON.parse(assistantLine({ id: 'sub', uuid: 's1' })) as Record<string, unknown>;
    invalid['isSidechain'] = true;
    invalid['agentId'] = '<secret value>';
    fs.writeFileSync(file, JSON.stringify(parent) + '\n' + JSON.stringify(invalid) + '\n');
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toHaveLength(2);
    expect(result.events[0]!.harnessAgentId).toBeUndefined();
    expect(result.events[1]!.harnessAgentId).toBeUndefined();
  });

  it('skips the entire entry when the model does not fit the identifier shape', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'assistant', uuid: 'a1', timestamp: '2026-09-01T00:00:00.000Z',
        message: { id: 'msg_1', role: 'assistant', model: '<synthetic>', usage: { input_tokens: 1, output_tokens: 2 } },
      }) + '\n',
    );
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toEqual([]);
  });

  it('drops an ill-shaped agentType but still records the usage', () => {
    fs.writeFileSync(
      file,
      JSON.stringify({
        type: 'assistant', uuid: 'a1', agentType: '<synthetic>', timestamp: '2026-09-01T00:00:00.000Z',
        message: { id: 'msg_1', role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 2 } },
      }) + '\n',
    );
    const result = tailTranscript({ transcriptPath: file, offset: 0, emittedMessageIds: [] });
    expect(result.events).toHaveLength(1);
    expect(result.events[0]!.agentType).toBeUndefined();
  });
});
