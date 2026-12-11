import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { codexCliVersion } from './codex-version.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function rollout(header: unknown, newline = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aer-codex-version-'));
  dirs.push(dir);
  const file = path.join(dir, 'rollout.jsonl');
  fs.writeFileSync(file, JSON.stringify(header) + (newline ? '\n' : ''));
  return file;
}

describe('Codex CLI version from local rollout header', () => {
  it('reads only a complete session_meta header', () => {
    expect(codexCliVersion(rollout({ type: 'session_meta', payload: { cli_version: '0.155.0', base_instructions: 'SECRET' } }))).toBe('0.155.0');
    expect(codexCliVersion(rollout({ type: 'session_meta', payload: { cli_version: '0.155.0' } }, false))).toBeUndefined();
  });
  it('does not infer a version from an unrelated or malformed header', () => {
    expect(codexCliVersion(rollout({ type: 'response_item', payload: { cli_version: '0.155.0' } }))).toBeUndefined();
    expect(codexCliVersion(rollout({ type: 'session_meta', payload: { cli_version: 'oops\nSECRET' } }))).toBeUndefined();
    expect(codexCliVersion('/does/not/exist')).toBeUndefined();
  });
});
