import * as fs from 'node:fs';

// The rollout's first line is session_meta. Codex does not put its CLI version
// in the hook payload, so read only this bounded local header at session open.
// The transcript is an unversioned Codex format: fail closed on any change.
const MAX_HEADER_BYTES = 256 * 1024;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function codexCliVersion(transcriptPath: string | undefined): string | undefined {
  if (!transcriptPath) return undefined;
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const size = Math.min(fs.fstatSync(fd).size, MAX_HEADER_BYTES);
      if (size === 0) return undefined;
      const buffer = Buffer.alloc(size);
      const count = fs.readSync(fd, buffer, 0, size, 0);
      const lineEnd = buffer.subarray(0, count).indexOf(10);
      if (lineEnd < 0) return undefined; // do not parse a partially written header
      const header = JSON.parse(buffer.toString('utf8', 0, lineEnd)) as unknown;
      if (typeof header !== 'object' || header === null || Array.isArray(header)) return undefined;
      const row = header as Record<string, unknown>;
      if (row['type'] !== 'session_meta') return undefined;
      const payload = row['payload'];
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
      const version = (payload as Record<string, unknown>)['cli_version'];
      return typeof version === 'string' && version.length <= 128 && VERSION_RE.test(version) ? version : undefined;
    } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}
