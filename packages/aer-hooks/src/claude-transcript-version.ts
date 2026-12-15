// Claude Code writes a `version` identifier on user and assistant transcript
// rows. Read only a bounded tail and return that one validated field; message
// bodies, paths and other transcript data stay local and are never emitted.
import * as fs from 'node:fs';

const MAX_READ_BYTES = 1024 * 1024;
const VERSION_RE = /^[0-9][A-Za-z0-9.+_-]*$/;

export function claudeTranscriptVersion(transcriptPath: string | undefined): string | undefined {
  if (!transcriptPath) return undefined;
  let fd: number | undefined;
  try {
    if (!fs.statSync(transcriptPath).isFile()) return undefined;
    // O_NONBLOCK also covers a file-to-FIFO swap between stat and open.
    fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const size = stat.size;
    if (!Number.isSafeInteger(size) || size <= 0) return undefined;
    const start = Math.max(0, size - MAX_READ_BYTES);
    const buffer = Buffer.alloc(Math.min(size, MAX_READ_BYTES));
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, start);
    let text = buffer.subarray(0, bytes).toString('utf8');
    // A tail can begin in the middle of a JSONL row. Never parse it as a
    // complete row, even if the fragment happens to be syntactically valid.
    if (start > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline < 0) return undefined;
      text = text.slice(firstNewline + 1);
    }
    let found: string | undefined;
    for (const line of text.split('\n')) {
      if (!line || line.length > MAX_READ_BYTES) continue;
      let value: unknown;
      try { value = JSON.parse(line); } catch { continue; }
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const row = value as Record<string, unknown>;
      if (row['type'] !== 'user' && row['type'] !== 'assistant') continue;
      const version = row['version'];
      if (typeof version === 'string' && version.length <= 64 && VERSION_RE.test(version)) found = version;
    }
    return found;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* best effort */ }
  }
}
