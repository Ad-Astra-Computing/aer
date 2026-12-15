import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { claudeTranscriptVersion } from './claude-transcript-version.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-claude-version-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('Claude transcript version', () => {
  it('takes the most recent user or assistant row without reading content onto the wire', () => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', version: '2.1.100', message: { content: 'PRIVATE PROMPT' } }),
      JSON.stringify({ type: 'assistant', version: '2.1.281', message: { content: 'PRIVATE REPLY' } }),
    ].join('\n') + '\n');
    expect(claudeTranscriptVersion(file)).toBe('2.1.281');
  });

  it('ignores untrusted text, malformed rows, and incomplete head lines', () => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', version: '2.1.281', message: { content: 'x'.repeat(1_100_000) } }) + '\n'
      + '{bad json}\n'
      + JSON.stringify({ type: 'user', version: '/private/path' }) + '\n');
    expect(claudeTranscriptVersion(file)).toBeUndefined();
    expect(claudeTranscriptVersion(path.join(dir, 'missing.jsonl'))).toBeUndefined();
  });

  it('does not accept a version from unrelated transcript records', () => {
    const file = path.join(dir, 'session.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'queue-operation', version: '9.9.9' }) + '\n');
    expect(claudeTranscriptVersion(file)).toBeUndefined();
    expect(claudeTranscriptVersion(dir)).toBeUndefined();
  });
});
