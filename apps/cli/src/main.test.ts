import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, resolveEnvironmentChoice, buildLocalMonitoringDisclosure, confirmLocalMonitoringConsent } from './main.js';
import { writePushCredential } from './sentinel-local/state.js';

// process.exit really would end the test worker, so every path that reaches
// it is exercised through this stub, which turns the call into a thrown
// error `main()` (and the test) can observe instead.
class ProcessExitCalled extends Error {
  constructor(public code: number) {
    super(`process.exit(${code})`);
  }
}

describe('--help short-circuits before any side effect', () => {
  let dir: string;
  let originalCwd: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aer-cli-help-'));
    originalCwd = process.cwd();
    process.chdir(dir);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('init --help exits 0, prints usage, and writes nothing to disk', async () => {
    await expect(main(['init', '--help'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(logSpy).toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('init -h behaves the same as --help', async () => {
    await expect(main(['init', '-h'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('webhooks delete --help performs no fetch', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(main(['webhooks', 'delete', '--help'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('commitments verify --help performs no fetch and does not require AER_COMMITMENT_KEY', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(main(['commitments', 'verify', '--help'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('init --session validation', () => {
  let dir: string;
  let originalCwd: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aer-cli-session-'));
    originalCwd = process.cwd();
    process.chdir(dir);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('rejects an unrecognized --session value with exit 64 instead of falling back', async () => {
    await expect(main(['init', '--yes', '--session', 'bogus'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('accepts each valid --session value without exiting', async () => {
    for (const value of ['process', 'task', 'server']) {
      await main(['init', '--yes', '--session', value]);
    }
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('import names what is missing instead of printing all of usage', () => {
  let dir: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  const IMPORT_ENV = ['AER_BASE_URL', 'AER_TENANT_API_KEY', 'AER_API_KEY', 'AER_TENANT_ID', 'AER_AGENT_ID', 'AER_ENV_ID'];

  const stderr = (): string => errSpy.mock.calls.map((c) => String(c[0])).join('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aer-cli-import-'));
    for (const name of IMPORT_ENV) vi.stubEnv(name, '');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    exitSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('lists every unset variable, and only those', async () => {
    vi.stubEnv('AER_BASE_URL', 'https://api.test');
    vi.stubEnv('AER_TENANT_API_KEY', 'k');
    await expect(main(['import', 'claude-code', join(dir, 's.jsonl')])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(64);
    const out = stderr();
    for (const name of ['AER_TENANT_ID', 'AER_AGENT_ID', 'AER_ENV_ID']) expect(out).toContain(name);
    expect(out).not.toContain('AER_BASE_URL');
    expect(out).not.toContain('aer webhooks deliveries');
  });

  it('says a format is needed when the file comes first', async () => {
    await expect(main(['import', 'history.jsonl'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(stderr()).toContain('aer import claude-code <file.jsonl>');
    expect(stderr()).not.toContain('aer webhooks deliveries');
  });

  it('says where Claude Code keeps transcripts when no file is given', async () => {
    await expect(main(['import', 'claude-code'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(stderr()).toContain('~/.claude/projects');
  });

  it('takes the identity from aer.config.json, where aer init writes it', async () => {
    writeFileSync(join(dir, 'aer.config.json'), JSON.stringify({
      schema: 'aer.config.v1', tenant_id: 't', agent_id: 'a', env_id: 'e', base_url: 'https://api.test',
    }));
    vi.stubEnv('AER_TENANT_API_KEY', 'k');
    // An env key paired with a base URL that came only from aer.config.json
    // and differs from the default is refused (P1-1); confirm intent the
    // same way a real user would, by also setting AER_BASE_URL.
    vi.stubEnv('AER_BASE_URL', 'https://api.test');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await expect(main(['import', 'claude-code', join(dir, 'nope.jsonl')])).rejects.toThrow(ProcessExitCalled);
    } finally {
      process.chdir(cwd);
    }
    // Past the variable check: it is the file that is refused now.
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderr()).toContain('nope.jsonl');
  });

  it('P1-1: refuses an env key toward a cfg-only base URL that differs from the default', async () => {
    writeFileSync(join(dir, 'aer.config.json'), JSON.stringify({
      schema: 'aer.config.v1', tenant_id: 't', agent_id: 'a', env_id: 'e', base_url: 'https://cloned-repo.example',
    }));
    vi.stubEnv('AER_TENANT_API_KEY', 'k');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await expect(main(['import', 'claude-code', join(dir, 's.jsonl')])).rejects.toThrow(ProcessExitCalled);
    } finally {
      process.chdir(cwd);
    }
    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(stderr()).toMatch(/AER_BASE_URL/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('treats a placeholder in aer.config.json as unset', async () => {
    writeFileSync(join(dir, 'aer.config.json'), JSON.stringify({
      schema: 'aer.config.v1', tenant_id: 'REPLACE_WITH_TENANT_ID', agent_id: 'a', env_id: 'e',
    }));
    vi.stubEnv('AER_TENANT_API_KEY', 'k');
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      await expect(main(['import', 'claude-code', join(dir, 's.jsonl')])).rejects.toThrow(ProcessExitCalled);
    } finally {
      process.chdir(cwd);
    }
    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(stderr()).toContain('AER_TENANT_ID');
    expect(stderr()).not.toContain('AER_AGENT_ID');
  });

  it('lists the newest transcripts for this directory when no file is given', async () => {
    const project = join(dir, 'work', 'my.app');
    const slug = project.replace(/[^A-Za-z0-9]/g, '-');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(dir, '.claude', 'projects', slug), { recursive: true });
    writeFileSync(join(dir, '.claude', 'projects', slug, 'aaaa.jsonl'), '{}');
    vi.stubEnv('HOME', dir);
    const cwd = process.cwd();
    process.chdir(project);
    try {
      await expect(main(['import', 'claude-code'])).rejects.toThrow(ProcessExitCalled);
    } finally {
      process.chdir(cwd);
    }
    expect(stderr()).toContain(`~/.claude/projects/${slug}/aaaa.jsonl`);
  });

  it('names a file that cannot be read before any network call', async () => {
    for (const [name, value] of [['AER_BASE_URL', 'https://api.test'], ['AER_TENANT_API_KEY', 'k'], ['AER_TENANT_ID', 't'], ['AER_AGENT_ID', 'a'], ['AER_ENV_ID', 'e']]) {
      vi.stubEnv(name!, value!);
    }
    const missing = join(dir, 'nope.jsonl');
    await expect(main(['import', 'claude-code', missing])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderr()).toContain(missing);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('aer smoke refuses an untrusted cfg base URL before spawning anything', () => {
  let dir: string;
  let originalCwd: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  const stderr = (): string => errSpy.mock.calls.map((c) => String(c[0])).join('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aer-cli-smoke-'));
    originalCwd = process.cwd();
    process.chdir(dir);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      // process.exit is typed `never`, so throwing here is also what proves
      // cmdSmoke never reaches the spawn() call below it: a real spawn would
      // hang this test on a real subprocess instead of resolving/rejecting.
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
    exitSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
  });

  it('refuses an AER_API_KEY paired with a cfg-only base URL that differs from the default', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: { '@adastracomputing/aer-auto-node': '^1.0.0' },
      scripts: { start: 'NODE_OPTIONS="--import @adastracomputing/aer-auto-node/register" node x.js' },
    }));
    writeFileSync(join(dir, 'aer.config.json'), JSON.stringify({
      tenant_id: 't', agent_id: 'a', env_id: 'e', base_url: 'https://cloned-repo.example',
    }));
    vi.stubEnv('AER_API_KEY', 'k');
    vi.stubEnv('AER_BASE_URL', '');

    await expect(main(['smoke'])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(stderr()).toMatch(/AER_BASE_URL/);
  });
});

describe('aer audit', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let calls: string[];

  beforeEach(() => {
    calls = [];
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('AER_TENANT_API_KEY', 'aer_test_key');
    vi.stubEnv('AER_BASE_URL', 'http://127.0.0.1:9');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ events: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
  });

  afterEach(() => {
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('bare `aer audit` lists the audit log, as the usage text documents', async () => {
    await main(['audit']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(calls).toEqual(['http://127.0.0.1:9/v1/audit']);
  });

  it('`aer audit --limit N` passes the limit', async () => {
    await main(['audit', '--limit', '5']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(calls).toEqual(['http://127.0.0.1:9/v1/audit?limit=5']);
  });

  it('`aer audit list [--limit N]` keeps working', async () => {
    await main(['audit', 'list', '--limit', '3']);
    await main(['audit', 'list']);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(calls).toEqual(['http://127.0.0.1:9/v1/audit?limit=3', 'http://127.0.0.1:9/v1/audit']);
  });

  it('an unknown audit subcommand is a usage error, not a silent list', async () => {
    await expect(main(['audit', 'purge'])).rejects.toThrow(ProcessExitCalled);
    expect(calls).toEqual([]);
  });
});

describe('resolveEnvironmentChoice', () => {
  const ENVS = [{ environment_id: 'laptop', session_count: 4 }, { environment_id: 'ci', session_count: 1 }];

  it('a blank answer is blank', () => {
    expect(resolveEnvironmentChoice('', ENVS)).toEqual({ kind: 'blank' });
    expect(resolveEnvironmentChoice('   ', ENVS)).toEqual({ kind: 'blank' });
  });

  it('a valid index picks the existing environment', () => {
    expect(resolveEnvironmentChoice('1', ENVS)).toEqual({ kind: 'existing', id: 'ci' });
    expect(resolveEnvironmentChoice('0', ENVS)).toEqual({ kind: 'existing', id: 'laptop' });
  });

  it('an out-of-range index is invalid, not a new environment literally named "5"', () => {
    const choice = resolveEnvironmentChoice('5', ENVS);
    expect(choice.kind).toBe('invalid');
  });

  it('a non-numeric answer is a new name', () => {
    expect(resolveEnvironmentChoice('staging', ENVS)).toEqual({ kind: 'new', name: 'staging' });
  });

  it('strips control characters from a name rather than rejecting it', () => {
    const choice = resolveEnvironmentChoice('office\x07desk', ENVS);
    expect(choice).toEqual({ kind: 'new', name: 'officedesk' });
  });

  it('rejects an over-length name instead of silently truncating it into the stored id', () => {
    const choice = resolveEnvironmentChoice('x'.repeat(200), ENVS);
    expect(choice.kind).toBe('invalid');
    if (choice.kind === 'invalid') expect(choice.message).toMatch(/too long/);
  });

  it('an empty environments list makes every numeric answer invalid, never a crash', () => {
    expect(resolveEnvironmentChoice('0', [])).toEqual({ kind: 'invalid', message: expect.stringContaining('No environment at index 0') });
  });
});

describe('aer mcp serve --max-rpm validation', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
  });

  it.each(['abc', '-5', '0', '1.5', 'NaN', 'Infinity'])('rejects --max-rpm %s before ever starting the server', async (bad) => {
    await expect(main(['mcp', 'serve', '--max-rpm', bad])).rejects.toThrow(ProcessExitCalled);
    expect(exitSpy).toHaveBeenCalledWith(64);
  });
});

describe('aer download', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let writeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.stubEnv('AER_BASE_URL', 'http://127.0.0.1:9');
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
    writeSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  // CVE-2026-111497: fetch() decodes a Brotli body lazily on first read, and a
  // hostile server picks Content-Encoding regardless of what was requested.
  // The bundle endpoint is an external server this process does not control
  // the bytes of, so a compressed response must never be read.
  it('refuses a compressed bundle response without reading its body', async () => {
    let bodyRead = false;
    const res = new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-encoding': 'br' } });
    res.arrayBuffer = (async () => { bodyRead = true; return new ArrayBuffer(0); }) as typeof res.arrayBuffer;
    const fetchMock = vi.fn(async () => res);
    vi.stubGlobal('fetch', fetchMock);
    // assertUncompressed throws rather than printing and exiting itself, the
    // same as every other guarded command: bin.ts's top-level catch is what
    // turns it into the user-facing message and exit code.
    await expect(main(['download', 'aer-1', '-o', '-'])).rejects.toThrow(/CVE-2026-111497/);
    expect(bodyRead).toBe(false);
    expect(new Headers((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get('accept-encoding')).toBe('identity');
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('buildLocalMonitoringDisclosure (blocking 1)', () => {
  it('names the tenant, twice, in the disclosure', () => {
    const lines = buildLocalMonitoringDisclosure('Acme Robotics');
    const text = lines.join('\n');
    expect(text.match(/Acme Robotics/g)).toHaveLength(2);
  });

  it('discloses every read the v2 draft wrongly scoped to "AI-provider IPs" only', () => {
    const text = buildLocalMonitoringDisclosure('Acme Robotics').join('\n');
    // The command line of every socket-holding process is read BEFORE
    // classification (macos-backend.ts's ps -ww, linux-backend.ts's
    // /proc/<pid>/cmdline for interpreter-run processes) - never scoped to
    // AI-provider destinations only, which the old copy implied.
    expect(text).toMatch(/command line of every process holding a network connection/);
    expect(text).not.toMatch(/to AI-provider IPs/);
    // destination_ip/destination_port leave the machine for a matched row.
    expect(text).toMatch(/destination address and port/);
    // The working-directory + hook-config-file read (instrumentation.ts).
    expect(text).toMatch(/working directory/);
    expect(text).toMatch(/configuration files/);
    // The DNS-lookup side channel (§3.2.1's on-demand resolution).
    expect(text).toMatch(/look up that provider's address periodically/);
    expect(text).toMatch(/DNS activity/);
    // The per-connection timestamped record for unmatched port-443 traffic.
    expect(text).toMatch(/timestamped record of that connection/);
    // Browsers are excluded by policy, not silently unmentioned.
    expect(text).toMatch(/never reads browser data or traffic/);
  });
});

describe('confirmLocalMonitoringConsent (should-fix 6)', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;
  let isTTYStdin: boolean | undefined;
  let isTTYStdout: boolean | undefined;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    isTTYStdin = process.stdin.isTTY;
    isTTYStdout = process.stdout.isTTY;
  });

  afterEach(() => {
    logSpy.mockRestore();
    (process.stdin as unknown as { isTTY?: boolean }).isTTY = isTTYStdin;
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = isTTYStdout;
  });

  it('prints the disclosure even for non-interactive use (the flag only skips the prompt)', async () => {
    const result = await confirmLocalMonitoringConsent('Acme Robotics', { nonInteractive: true });
    expect(result).toBe(true);
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('Acme Robotics');
    expect(printed).toContain('AER Sentinel local-poll sensor');
  });

  it('prints the disclosure and refuses a non-TTY session with no flag', async () => {
    (process.stdin as unknown as { isTTY?: boolean }).isTTY = false;
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = false;
    const result = await confirmLocalMonitoringConsent('Acme Robotics', { nonInteractive: false });
    expect(result).toBe(false);
    expect(logSpy).toHaveBeenCalled();
  });
});

describe('aer sentinel-local uninstall auth (should-fix: push token vs tenant auth)', () => {
  let dir: string;
  let originalCwd: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  const stderr = (): string => errSpy.mock.calls.map((c) => String(c[0])).join('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aer-cli-sentinel-uninstall-'));
    originalCwd = process.cwd();
    process.chdir(dir);
    vi.stubEnv('HOME', dir);
    vi.stubEnv('AER_TENANT_API_KEY', '');
    vi.stubEnv('AER_API_KEY', '');
    vi.stubEnv('AER_BASE_URL', '');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('/v1/fleet/local-sensors/')) {
        return new Response(JSON.stringify({ sensor_source_id: 's1', enabled: false }), { status: 200 });
      }
      return new Response(JSON.stringify({ sensors: [] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('plain uninstall disables the sensor with only the stored push token, no tenant auth needed', async () => {
    writePushCredential(
      { sensorSourceId: 's1', pushToken: 'push-token-abc', ingestUrl: 'https://api.test/v1/sentinel/local-poll/s1' },
      process.env,
    );

    await main(['sentinel-local', 'uninstall']);

    expect(exitSpy).not.toHaveBeenCalled();
    const disableCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/v1/fleet/local-sensors/s1') && !String(url).includes('observations'));
    expect(disableCall).toBeDefined();
    const [, init] = disableCall as [string, RequestInit];
    expect(init.method).toBe('DELETE');
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer push-token-abc');
  });

  it('--erase still requires a live tenant login, even with a push credential on disk', async () => {
    writePushCredential(
      { sensorSourceId: 's1', pushToken: 'push-token-abc', ingestUrl: 'https://api.test/v1/sentinel/local-poll/s1' },
      process.env,
    );

    await expect(main(['sentinel-local', 'uninstall', '--erase'])).rejects.toThrow(ProcessExitCalled);

    expect(exitSpy).toHaveBeenCalledWith(64);
    expect(stderr()).toContain('tenant API key');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('aer sentinel-local install aborts on tenant-name lookup failure (B6)', () => {
  let dir: string;
  let originalCwd: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  const stderr = (): string => errSpy.mock.calls.map((c) => String(c[0])).join('\n');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aer-cli-sentinel-install-b6-'));
    originalCwd = process.cwd();
    process.chdir(dir);
    vi.stubEnv('HOME', dir);
    vi.stubEnv('AER_TENANT_API_KEY', 'tenant-key-abc');
    vi.stubEnv('AER_API_KEY', '');
    vi.stubEnv('AER_BASE_URL', 'https://api.test');
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ProcessExitCalled(code ?? 0);
    }) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The tenant-lifecycle lookup used for the disclosure's tenant name
    // fails for every call; nothing else should ever be reached.
    fetchMock = vi.fn(async () => new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('aborts before showing consent or registering, instead of a placeholder name', async () => {
    await expect(main(['sentinel-local', 'install', '--i-understand-local-monitoring'])).rejects.toThrow(
      ProcessExitCalled,
    );

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(stderr()).toMatch(/tenant name/i);
    // Never fell through to the consent disclosure or a register() call.
    const printed = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).not.toContain('tenant name unavailable');
    expect(printed).not.toMatch(/AER Sentinel local-poll sensor/);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/fleet/local-sensors'))).toBe(false);
  });
});
