// Patch node:child_process spawn/exec/execFile/fork and their synchronous
// forms spawnSync/execSync/execFileSync -> process.exec / process.exit.
//
// Records the command basename and a redacted arg count (never the argument
// values). Completion is observed via the ChildProcess 'exit'/'error' events,
// or, for a synchronous call, from its return value or thrown error.
// Idempotent, restores originals, never throws into the host.

import cp from 'node:child_process';
import { basename } from 'node:path';
import { reduceShellCommand, UNKNOWN_COMMAND } from '../shared/shell-reduce.js';
import type { ChildProcess } from 'node:child_process';
import type { CollectorEvent } from '../session.js';
import { redactArgs } from '../redaction.js';

type Capture = (event: CollectorEvent) => void;

const PATCHED = Symbol.for('adastra.aer.patched.child_process');
interface PatchSlot { [PATCHED]?: { restore: () => void } }
const noop = (): void => undefined;

type CmdKind = 'spawn' | 'exec' | 'execFile' | 'fork';

// Reentrancy guard: Node's own `exec()` internally invokes
// `module.exports.execFile` under the hood. Once execFile is patched, that
// internal call goes through OUR wrapper too, producing a second
// process.exec capture for the same logical call - and that second capture
// takes the non-exec (array-args) code path, where `basename()` is applied
// to the WHOLE exec command string (so trailing flags/secrets survive) and
// `args[1]` is an options object, not an argv array (so redaction sees
// nothing to redact). A single module-level flag is sufficient because the
// nested execFile call happens SYNCHRONOUSLY inside `original.apply` below
// (Node builds the child_process object before returning), so there is no
// window for a concurrent, unrelated call to slip in between set and clear.
let inWrappedCall = false;

export function installChildProcessPatch(capture: Capture): () => void {
  const slot = globalThis as unknown as PatchSlot;
  if (slot[PATCHED]) return noop;

  const originals = {
    spawn: cp.spawn, exec: cp.exec, execFile: cp.execFile, fork: cp.fork,
    spawnSync: cp.spawnSync, execSync: cp.execSync, execFileSync: cp.execFileSync,
  };

  const wrap = (original: (...a: never[]) => unknown, kind: CmdKind) =>
    function wrapped(this: unknown, ...args: unknown[]): unknown {
      if (inWrappedCall) {
        // Nested call from inside another wrapped call (e.g. exec -> execFile
        // internally) - already captured at the outer level. Just pass through.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (original as any).apply(this, args);
      }
      const meta = safeExtract(kind, args);
      const start = Date.now();
      safeCapture(capture, {
        event_type: 'process.exec',
        payload: {
          command: meta.command,
          args_redacted: meta.argsRedacted,
          ...(meta.commandKnown === false ? { command_known: false } : {}),
        },
      });
      let child: ChildProcess;
      inWrappedCall = true;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        child = (original as any).apply(this, args) as ChildProcess;
      } finally {
        inWrappedCall = false;
      }
      try {
        child.once?.('exit', (code: number | null) => {
          safeCapture(capture, {
            event_type: 'process.exit',
            payload: {
              ...(child.pid !== undefined ? { pid: child.pid } : {}),
              exit_code: code ?? -1,
              duration_ms: Date.now() - start,
            },
          });
        });
        child.once?.('error', () => {
          safeCapture(capture, {
            event_type: 'process.exit',
            payload: { error: true, duration_ms: Date.now() - start },
          });
        });
      } catch {
        // listener attach failure must not break the spawn
      }
      return child;
    };

  // A synchronous call has no ChildProcess to listen on: the exit is read off
  // the return value (spawnSync) or the thrown error (execSync, execFileSync).
  const wrapSync = (original: (...a: never[]) => unknown, kind: CmdKind) =>
    function wrappedSync(this: unknown, ...args: unknown[]): unknown {
      if (inWrappedCall) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (original as any).apply(this, args);
      }
      const meta = safeExtract(kind, args);
      const start = Date.now();
      safeCapture(capture, {
        event_type: 'process.exec',
        payload: {
          command: meta.command,
          args_redacted: meta.argsRedacted,
          ...(meta.commandKnown === false ? { command_known: false } : {}),
        },
      });
      let result: unknown;
      inWrappedCall = true;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        result = (original as any).apply(this, args);
      } catch (err) {
        safeCapture(capture, { event_type: 'process.exit', payload: syncExitPayload(err, start) });
        throw err;
      } finally {
        inWrappedCall = false;
      }
      safeCapture(capture, {
        event_type: 'process.exit',
        // spawnSync returns its outcome; execSync and execFileSync return
        // output only when the child exited 0.
        payload: kind === 'spawn' ? syncExitPayload(result, start) : { exit_code: 0, duration_ms: Date.now() - start },
      });
      return result;
    };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.spawn = wrap(originals.spawn as any, 'spawn') as typeof cp.spawn;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.exec = wrap(originals.exec as any, 'exec') as typeof cp.exec;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.execFile = wrap(originals.execFile as any, 'execFile') as typeof cp.execFile;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.fork = wrap(originals.fork as any, 'fork') as typeof cp.fork;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.spawnSync = wrapSync(originals.spawnSync as any, 'spawn') as typeof cp.spawnSync;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.execSync = wrapSync(originals.execSync as any, 'exec') as typeof cp.execSync;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  cp.execFileSync = wrapSync(originals.execFileSync as any, 'execFile') as typeof cp.execFileSync;

  const restore = (): void => {
    cp.spawn = originals.spawn;
    cp.exec = originals.exec;
    cp.execFile = originals.execFile;
    cp.fork = originals.fork;
    cp.spawnSync = originals.spawnSync;
    cp.execSync = originals.execSync;
    cp.execFileSync = originals.execFileSync;
  };
  slot[PATCHED] = { restore };

  return function uninstall(): void {
    const s = (globalThis as unknown as PatchSlot)[PATCHED];
    if (s) s.restore();
    delete (globalThis as unknown as PatchSlot)[PATCHED];
  };
}

interface ExecMeta {
  command: string;
  argsRedacted: string;
  /**
   * Present and false only when the line was refused. Without it, an agent
   * hiding behind a no-op expansion is indistinguishable from a binary that
   * happens to be called unknown, and refusals cannot be counted.
   */
  commandKnown?: false;
}

/** Mark a refusal, and say nothing extra when the name was read. */
function execMeta(command: string | null, argsRedacted: string): ExecMeta {
  return command === null
    ? { command: UNKNOWN_COMMAND, argsRedacted, commandKnown: false }
    : { command, argsRedacted };
}

// Whether argv[0] is a whole shell line rather than a program. Whitespace
// alone missed `ls>/tmp/secret`, which the shell splits and we did not.
const SHELL_META_RE = /[\s;&|<>()$`'"\\*?]/;

/** Whether the call asked node to run argv[0] through a shell. */
function usesShell(args: unknown[]): boolean {
  for (const arg of args) {
    if (typeof arg === 'object' && arg !== null && !Array.isArray(arg)) {
      const shell = (arg as { shell?: unknown }).shell;
      if (shell === true || typeof shell === 'string') return true;
    }
  }
  return false;
}

/**
 * A program name from an argv[0], or null when it is not one. The refusals
 * run BEFORE basename: a URL, an scp target or a directory each have a final
 * segment that looks like a name, and none of them ran.
 */
function safeProgramName(first: string): string | null {
  if (first.startsWith('~') || first.includes(':') || first.endsWith('/')) return null;
  const name = basename(first);
  return /^[A-Za-z0-9._+-]{1,64}$/.test(name) ? name : null;
}

// A whole shell line: only the program name survives, and only when the
// parser understood the line. Everything else is a count.
function extractShellString(first: string): ExecMeta {
  const tokens = first.trim().split(/\s+/).filter(Boolean);
  const command = reduceShellCommand(first);
  return execMeta(command === UNKNOWN_COMMAND ? null : command, redactArgs(tokens.slice(1)));
}

function safeExtract(kind: CmdKind, args: unknown[]): ExecMeta {
  try {
    if (kind === 'fork') {
      // fork(modulePath, args?, options?) runs the Node executable. The first
      // argument is a module path, not argv[0]; training its basename as a
      // process would turn filenames into false executable names.
      const options = Array.isArray(args[1]) ? args[2] : args[1];
      const configuredExecPath = typeof options === 'object' && options !== null
        ? (options as { execPath?: unknown }).execPath
        : undefined;
      const execPath = configuredExecPath === undefined ? process.execPath : configuredExecPath;
      const childArgs = Array.isArray(args[1]) ? args[1].length : 0;
      const redacted = redactArgs(Array.from({ length: childArgs + 1 }, () => ''));
      return execMeta(typeof execPath === 'string' ? safeProgramName(execPath) : null, redacted);
    }
    const first = typeof args[0] === 'string' ? (args[0] as string) : String(args[0]);
    if (kind === 'exec') return extractShellString(first);
    // spawn / execFile normally pass an argv array in args[1]. A named
    // import of `exec` (`import { exec } from 'node:child_process'`) binds
    // directly to the pre-patch function, so it never goes through our own
    // exec wrapper - but Node's exec() still calls the shared, patched
    // execFile property internally, landing here with the WHOLE shell
    // command string as `first` and a plain options object (not an argv
    // array) as args[1]. Treat that shape the same way `exec` is treated,
    // otherwise the raw command - flags, secrets and all - ends up in
    // `command` unredacted.
    // The shell option settles it on its own. An argv array alongside it is
    // the normal shape from cross-spawn and execa, and reading the array as
    // proof that argv[0] is a program path put the tail of the line back in
    // the record.
    if (usesShell(args) || !Array.isArray(args[1]) || SHELL_META_RE.test(first)) {
      return extractShellString(first);
    }
    const list = Array.isArray(args[1]) ? (args[1] as string[]) : [];
    // An argv[0] is a path or a program name, never a line, so basename is
    // right here. It is still validated: a name that is not one is unknown.
    // A program genuinely named `unknown` is a name we read, not a refusal.
    return execMeta(safeProgramName(first), redactArgs(list));
  } catch {
    return execMeta(null, redactArgs([]));
  }
}

/**
 * The process.exit payload for a synchronous call, from a spawnSync result or
 * the error execSync/execFileSync threw. Both carry `status`, `signal`, `pid`
 * and, when the child never started, `error` or an errno `code`. Never reads
 * stdout, stderr or the error message.
 */
function syncExitPayload(outcome: unknown, start: number): Record<string, unknown> {
  const duration_ms = Date.now() - start;
  try {
    const o = (outcome ?? {}) as { status?: unknown; signal?: unknown; pid?: unknown; error?: unknown; code?: unknown };
    const pid = typeof o.pid === 'number' && o.pid > 0 ? { pid: o.pid } : {};
    if (typeof o.status === 'number') return { ...pid, exit_code: o.status, duration_ms };
    if (typeof o.signal === 'string') return { ...pid, exit_code: -1, duration_ms };
    return { error: true, duration_ms };
  } catch {
    return { error: true, duration_ms };
  }
}

function safeCapture(capture: Capture, event: CollectorEvent): void {
  try { capture(event); } catch { /* never break the host */ }
}
