import { randomUUID } from 'node:crypto';
import { createReadStream, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { planInit, applyInit, runDoctor, type FsLike, type InitOptions } from './init.js';
import { assertUncompressed } from './http-guard.js';
import { cmdLogin } from './auth/login.js';
import { cmdLogout } from './auth/logout.js';
import { cmdWhoami } from './auth/whoami.js';
import { cmdLink, type AgentSummary, type EnvironmentSummary } from './auth/link.js';
import { resolveAuth, resolveBaseUrl } from './auth/resolve.js';
import { runLiveChecks } from './doctor-live.js';
import { runMcpServe } from './mcp/serve.js';
import { staleRegistrations } from '@adastracomputing/aer-hooks';
import { ingestJsonlStream } from './ingest.js';
import { CLI_VERSION } from './version.generated.js';
import { runClaudeCodeImport } from './import/run.js';
import { verifyAer } from './verify.js';
import { runCommitmentsVerify } from './commitments-verify.js';
import { runCompare } from './compare.js';
import { buildSmokeScript } from './smoke-script.js';
import { collectorApiKey, listSessionIds, awaitNewSession } from './smoke-verify.js';
import { formatCliError, sanitizeForTerminal, stripControlChars } from './cli-error.js';
import {
  listWebhooks,
  createWebhook,
  testWebhook,
  rotateWebhookSecret,
  deleteWebhook,
  listDeliveries,
} from './webhooks.js';
import {
  listAgents, createAgent,
  listSessions, getSession,
  listFindings, findingsRollup, listAudit,
  listAers, getAerMeta,
  getBaseline, retrainBaseline,
  getUsage,
} from './tenant-ops.js';
import { formatUsageHuman, isUsageResponse } from './usage-cmd.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpSentinelLocalApiClient, fetchTenantName } from './sentinel-local/http-client.js';
import { runInstall } from './sentinel-local/install.js';
import { runUninstall } from './sentinel-local/uninstall.js';
import { runStatus } from './sentinel-local/status.js';
import { runPause, runResume } from './sentinel-local/pause-resume.js';
import { runDaemonForever } from './sentinel-local/daemon.js';
import { readPushCredential, readPerInstallKey } from './sentinel-local/state.js';
import { enumerateForPlatform } from './sentinel-local/real-enumerate.js';

const execFileAsync = promisify(execFile);
async function sentinelLocalExecFn(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args);
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const USAGE_TEXT = [
  'Usage:',
  '  aer --version                      print the installed version',
  '  aer init [--yes] [--dry-run] [--json] [--session process|task|server]',
  '           [--entry <script>] [--tenant <id>] [--agent <id>] [--env <id>] [--base-url <url>]',
  '           (wires @adastracomputing/aer-auto-node into this project: auto-instrumentation)',
  '  aer doctor [--json]                check config + live API reachability and tenant auth',
  '  aer smoke                          run a tiny instrumented workload end to end',
  '  aer login [--base-url <url>] [--no-browser]   sign in once per machine, save credentials',
  '  aer mcp login [--base-url <url>] [--no-browser]   same device flow, labelled for an AI assistant (approve as read)',
  '  aer mcp serve [--base-url <url>] [--allow-admin-key] [--max-rpm <n>]',
  '           (stdio MCP server, nine read-only tools over this tenant\'s AER data; see README.md)',
  '  aer logout [--base-url <url> | --all]   revoke the CLI key aer login minted and forget it locally',
  '  aer whoami [--base-url <url>]      show what aer login stored (never the key itself)',
  '  aer link [--agent <id> | --create-agent <name>] [--env <id>] [--base-url <url>]',
  '           (writes aer.config.json for this project from your aer login session)',
  '  aer ingest <file.jsonl | ->        (- = stdin)',
  '  aer import claude-code <file.jsonl | ->   (post-hoc; bodies-off; source_type=import)',
  '  aer verify <aer-id> [--require-pq]',
  '  aer commitments verify --requests <file.json> (--aer <aer-id> | --bundle <file.json>) [--key <public-key.json>]',
  '           (offline: recompute content-commitment tags from YOUR key + plaintext and diff the bundle)',
  '  aer compare <aer-id-a> <aer-id-b> | --bundle-a <file.json> --bundle-b <file.json>',
  '           (verifies both signatures, then reports whether the two sessions received',
  '            identical inputs and took identical actions, and where they first diverged;',
  '            never reads or needs plaintext - see README.md, "Other commands")',
  '  aer badge <aer-id>                 (prints markdown for embedding the AER badge)',
  '  aer agents list',
  '  aer agents create <name> [--framework <type>]',
  '  aer sessions list [--agent <id>] [--limit N]',
  '  aer sessions get <session-id>',
  '  aer findings recent [--limit N] [--severity critical|high|medium|low|info]',
  '  aer findings rollup [--days N] [--agent <id>]',
  '  aer aers list [--limit N] [--table]',
  '  aer download <aer-id> [-o file.json | --out file.json | -o -]   (public; no key)',
  '  aer aers get <aer-id>',
  '  aer baseline show <agent-id>',
  '  aer baseline retrain <agent-id> --last-n N | --sessions id1,id2,...',
  '  aer audit [--limit N]',
  '  aer usage [--json]                 show this tenant\'s current usage against plan limits',
  '  aer webhooks list',
  '  aer webhooks create <url> [description] [--events findings.created,session.completed]',
  '  aer webhooks test <webhook-id>',
  '  aer webhooks rotate <webhook-id>',
  '  aer webhooks delete <webhook-id>',
  '  aer webhooks deliveries <webhook-id> [--limit N]',
  '  aer sentinel-local install [--env <id>] [--label <name>] [--i-understand-local-monitoring] [--regenerate-device-id]',
  '           (Linux/macOS only: installs the local-poll network sensor as a user daemon;',
  '            requires interactive confirmation of what it reads/sends, or the',
  '            --i-understand-local-monitoring flag for non-interactive use)',
  '  aer sentinel-local uninstall [--erase]',
  '  aer sentinel-local status [--json]',
  '  aer sentinel-local pause | resume    (local daemon stop/start only; never changes server state)',
  '',
  '  Pass --help (or -h) after any command to print this text and exit, without',
  '  writing anything or making a network call.',
  '',
  'aer ingest - required env:',
  '  AER_BASE_URL          e.g. https://api.aer.run',
  '  AER_SESSION_ID        uuid of the target session',
  '  AER_INGEST_TOKEN      bearer token returned by POST /v1/sessions',
  '',
  'aer import claude-code - required env (the ids fall back to aer.config.json):',
  '  AER_TENANT_API_KEY    tenant key, write role (or AER_API_KEY)',
  '  AER_TENANT_ID         tenant uuid',
  '  AER_AGENT_ID          agent uuid the imported session belongs to',
  '  AER_ENV_ID            environment uuid',
  '  AER_BASE_URL          optional; default https://api.aer.run',
  '  AER_AGENT_VERSION     optional; default "transcript-import"',
  '',
  'aer verify - required env:',
  '  AER_BASE_URL          e.g. https://api.aer.run',
  '',
  'aer commitments verify - network:',
  '  --bundle <file.json> is fully offline once the outer signature is checked.',
  '  That check needs either --key <public-key.json> (the object GET /v1/keys/:key_id',
  '  returns) or AER_BASE_URL to fetch the key; with neither, the command refuses to',
  '  run rather than report an unverified match. --aer <aer-id> always needs',
  '  AER_BASE_URL, since it has to fetch the bundle itself.',
  '  AER_COMMITMENT_KEY    your 32-byte hex key; never transmitted or logged',
  '',
  'aer doctor - reads (all optional; checks degrade with remediation):',
  '  AER_BASE_URL          API base; falls back to aer.config.json base_url',
  '  AER_API_KEY           tenant key for the auth check (or AER_TENANT_API_KEY)',
  '  AER_AGENT_ID          validate an agent id against the tenant (optional)',
  '',
  '  Also checks the tenant\'s usage cap (GET /v1/usage) once a key is set and',
  '  the API is reachable, and fails with the blocked reason and upgrade URL',
  '  when new sessions are currently refused.',
  '',
  'aer webhooks - required env:',
  '  AER_BASE_URL          e.g. https://api.aer.run',
  '  AER_TENANT_API_KEY    tenant API key (or AER_API_KEY)',
  '',
  'Optional:',
  '  AER_BATCH_SIZE        (ingest) default 500',
].join('\n');

const DEFAULT_BASE_URL = 'https://api.aer.run';

// Printed when a variable a command needs is unset, in place of the whole
// usage text, which never said which one was missing.
const ENV_HELP: Record<string, string> = {
  AER_TENANT_API_KEY: 'an API key with the write role, created at https://aer.run/settings (or AER_API_KEY)',
  AER_TENANT_ID: 'your tenant id, shown at https://aer.run/settings',
  AER_AGENT_ID: 'the agent the session belongs to, shown on its page at https://aer.run/agents',
  AER_ENV_ID: 'any lowercase UUID naming where the agent runs; aer init generates one',
};

function missingEnv(command: string, missing: string[]): never {
  console.error(`${command} needs ${missing.length === 1 ? 'this variable' : 'these variables'} set:`);
  for (const name of missing) console.error(`  ${name.padEnd(20)}${ENV_HELP[name] ?? ''}`);
  console.error('\nThe ids can also come from aer.config.json in this directory, which aer init writes.');
  console.error('Or run `aer login` once per machine and `aer link` once per project instead of setting these.');
  process.exit(64);
}

interface ProjectConfig { tenant_id?: string; agent_id?: string; env_id?: string; base_url?: string }

// The identity aer init wrote for this project. A value it left as a
// placeholder counts as unset, so the error names it rather than the server.
function projectConfig(): ProjectConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(join(process.cwd(), 'aer.config.json'), 'utf8')); } catch { return {}; }
  if (!raw || typeof raw !== 'object') return {};
  const out: ProjectConfig = {};
  for (const key of ['tenant_id', 'agent_id', 'env_id', 'base_url'] as const) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'string' && value !== '' && !value.startsWith('REPLACE_WITH_')) out[key] = value;
  }
  return out;
}

// Claude Code keeps one transcript per session in a folder named for the
// project directory, every character outside [A-Za-z0-9] turned into '-'.
// history.jsonl beside it is prompt history, not a transcript.
function transcriptHint(cwd: string): string {
  const lines = [
    'aer import claude-code needs a transcript file.',
    'Claude Code keeps one per session under ~/.claude/projects/<project>/<session-id>.jsonl,',
    'where <project> is the project directory with each / replaced by -.',
  ];
  const slug = cwd.replace(/[^A-Za-z0-9]/g, '-');
  const dir = join(homedir(), '.claude', 'projects', slug);
  let newest: string[] = [];
  try {
    newest = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, 3)
      .map(({ f }) => `  ~/.claude/projects/${slug}/${f}`);
  } catch { /* no transcripts for this directory */ }
  if (newest.length > 0) lines.push('', 'The newest for this directory:', ...newest);
  return lines.join('\n');
}

function usage(): never {
  console.error(USAGE_TEXT);
  process.exit(64);
}

// Printed for --help/-h. Distinct from usage(): exits 0 (this was an explicit,
// successful request for help, not a usage error) and writes to stdout, since
// that is where a coding agent or script expects successful output to land.
function printHelp(): never {
  console.log(USAGE_TEXT);
  process.exit(0);
}

// P3: a flag with no value (or immediately followed by another flag, e.g.
// `aer login --base-url --no-browser`) must not silently swallow the next
// flag as its value.
function readFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  const value = args[idx + 1];
  if (value === undefined || value.startsWith('--')) return undefined;
  return value;
}

const realFs: FsLike = {
  readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
  writeFile: (p, c) => writeFileSync(p, c),
  exists: (p) => existsSync(p),
};

const REGISTER = '@adastracomputing/aer-auto-node/register';
const SESSION_STRATEGIES = ['process', 'task', 'server'] as const;

function cmdInit(args: string[]): void {
  const has = (f: string): boolean => args.includes(f);
  const flag = (f: string): string | undefined => readFlag(args, f);
  const env = process.env;
  const session = flag('--session');
  // A typo here (e.g. "tsak") must fail loudly, not silently fall back to the
  // default strategy: a coding agent scripting `aer init` has no other way to
  // notice the value was ignored.
  if (session !== undefined && !(SESSION_STRATEGIES as readonly string[]).includes(session)) {
    console.error(`invalid --session value "${session}" (expected one of: ${SESSION_STRATEGIES.join(', ')})\n`);
    usage();
  }
  const entry = flag('--entry');
  const tenantId = flag('--tenant') ?? env['AER_TENANT_ID'];
  const agentId = flag('--agent') ?? env['AER_AGENT_ID'];
  // Nothing issues an environment id and nothing registers it: it is a name
  // you give one place your agents run. Generate one rather than leaving a
  // placeholder the reader has no way to resolve.
  const envId = flag('--env') ?? env['AER_ENV_ID'] ?? randomUUID();
  const baseUrl = flag('--base-url') ?? env['AER_BASE_URL'];

  const opts: InitOptions = {
    cwd: process.cwd(),
    yes: has('--yes'),
    dryRun: has('--dry-run'),
    json: has('--json'),
    ...(session !== undefined ? { session: session as (typeof SESSION_STRATEGIES)[number] } : {}),
    ...(entry ? { entry } : {}),
    ...(tenantId ? { tenantId } : {}),
    ...(agentId ? { agentId } : {}),
    ...(envId ? { envId } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };

  const plan = planInit(realFs, opts);

  if (opts.dryRun) {
    if (opts.json) {
      console.log(JSON.stringify({
        manifest: plan.manifest,
        files: plan.files.map((f) => ({ path: f.path, action: f.action })),
        scriptChanges: plan.scriptChanges,
      }, null, 2));
    } else {
      console.error('Plan (dry run, nothing written):');
      for (const f of plan.files) console.error(`  ${f.action.padEnd(9)} ${f.path}`);
      for (const c of plan.scriptChanges) console.error(`  script    ${c.script}: ${c.after}`);
    }
    return;
  }

  applyInit(realFs, plan);
  if (opts.json) {
    console.log(JSON.stringify(plan.manifest, null, 2));
  } else {
    console.error('AER wired in:');
    for (const f of plan.files) if (f.action !== 'skip') console.error(`  ${f.action.padEnd(9)} ${f.path}`);
    for (const c of plan.scriptChanges) console.error(`  script    ${c.script}`);
    console.error('\nNext: set AER_API_KEY, fill identity in aer.config.json, then `aer doctor`.');
  }
}

async function cmdDoctor(args: string[]): Promise<void> {
  const env = process.env;
  const config = runDoctor(realFs, { cwd: process.cwd(), env });
  // Package-independent live checks: API reachability + tenant auth. Run only
  // when a base URL is configured (env or aer.config.json), so a pure-config
  // check still works offline.
  const cfg = (() => {
    try { return JSON.parse(realFs.readFile(`${process.cwd()}/aer.config.json`) ?? '{}') as { base_url?: string; agent_id?: string }; }
    catch { return {}; }
  })();
  // Same helper as every tenant command (P1-1): refuse rather than send an
  // env-sourced key toward a base URL a cloned repo's aer.config.json chose.
  const auth = resolveAuth({ env, cfg, defaultBaseUrl: DEFAULT_BASE_URL });
  if (auth.baseUrlMismatch) {
    console.error(auth.baseUrlMismatch);
    process.exit(64);
  }
  const baseUrl = env['AER_BASE_URL'] ?? cfg.base_url;
  const live = await runLiveChecks({
    baseUrl,
    apiKey: collectorApiKey(env),
    agentId: env['AER_AGENT_ID'] ?? cfg.agent_id,
  });

  // Hooks registrations are independent of the Node collector: a project that
  // records through aer-hooks has none of the Node checks above, so this runs
  // unconditionally. Best-effort: a broken PATH probe must never fail doctor
  // itself, only surface as an empty (not thrown) list of stale registrations.
  const staleHooks = await staleRegistrations().catch(() => []);

  const checks = [...config.checks, ...live.checks];
  const ok = config.ok && live.ok; // stale hook registrations are WARN, not a failing check
  if (args.includes('--json')) {
    console.log(JSON.stringify({ ok, checks, warnings: config.warnings ?? [], hooks: { stale_registrations: staleHooks } }, null, 2));
  } else {
    for (const c of checks) console.error(`${c.ok ? '✓' : '✗'} ${c.name}: ${c.detail}`);
    for (const w of config.warnings ?? []) console.error(`WARN: ${w.detail}`);
    for (const f of staleHooks) console.error(`WARN: ${f.detail} - fix: ${f.fix}`);
    console.error(ok ? '\nOK' : '\nFAILED');
  }
  if (!ok) process.exit(1);
}

async function cmdSmoke(): Promise<void> {
  // Run a trivial instrumented workload (one fetch, one subprocess), then ask
  // the API whether a new session for this agent arrived and completed. Only
  // that counts as success: a workload exits 0 whether or not anything was
  // recorded. Requires an API key and a valid aer.config.json identity (run
  // `aer doctor` first).
  const doctor = runDoctor(realFs, { cwd: process.cwd(), env: process.env });
  if (!doctor.ok) {
    console.error('smoke: not configured, run `aer doctor` and fix the failing checks first.');
    process.exit(1);
  }
  const cfg = projectConfig();
  // Same helper as every tenant command (P1-1): refuse rather than hand
  // AER_API_KEY to the collector against a base URL a cloned repo's
  // aer.config.json chose.
  const auth = resolveAuth({ env: process.env, cfg, defaultBaseUrl: DEFAULT_BASE_URL });
  if (auth.baseUrlMismatch) {
    console.error(auth.baseUrlMismatch);
    process.exit(64);
  }
  const target = auth.baseUrl;
  // The key the collector reads, which doctor checked. The tenant commands
  // prefer AER_TENANT_API_KEY; the collector does not, and smoke tests the
  // collector.
  const apiKey = collectorApiKey(process.env) as string;
  const agentId = process.env['AER_AGENT_ID'] || cfg.agent_id;
  let before: Set<string>;
  try {
    before = await listSessionIds({ baseUrl: target, apiKey, agentId });
  } catch (e) {
    console.error(`smoke: cannot list this agent's sessions at ${target} (${(e as Error).message}); run \`aer doctor\`.`);
    process.exit(1);
  }
  const script = buildSmokeScript(target);
  const code: number = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', REGISTER, '-e', script], {
      stdio: 'inherit',
      env: {
        ...process.env,
        // Hand the collector exactly what was checked above.
        AER_API_KEY: apiKey,
        AER_BASE_URL: target,
        // Running smoke is an explicit request to record, including from an
        // agent's tool shell, where the collector otherwise stays off.
        AER_RECORD_IN_AGENT_SHELL: '1',
      },
    });
    child.on('exit', (c) => resolve(c ?? -1));
    child.on('error', () => resolve(-1));
  });
  if (code !== 0) {
    console.error(`smoke: workload exited ${code}`);
    process.exit(1);
  }
  let session: { id: string; status: string } | null;
  try {
    session = await awaitNewSession({ baseUrl: target, apiKey, agentId, before });
  } catch (e) {
    console.error(`smoke: the workload ran, but the session check failed: ${(e as Error).message}`);
    process.exit(1);
  }
  if (!session) {
    console.error(`smoke: the workload ran, but no session reached ${target}. Nothing was recorded; check the [aer:auto] lines above.`);
    process.exit(1);
  }
  if (session.status !== 'completed') {
    console.error(`smoke: session ${session.id} was opened but is ${session.status}, not completed.`);
    process.exit(1);
  }
  console.error(`smoke: recorded session ${session.id} and it completed.`);
}

// argv is the command's own arguments (no node/script path), so tests can
// drive `main` directly without touching the real process.argv.

// Resolution order for every tenant-authenticated command: flag (none of
// these take one directly today), then AER_TENANT_API_KEY/AER_API_KEY, then
// aer.config.json, then the credentials file aer login wrote. See
// auth/resolve.ts. Exits with the same usage-error shape as before aer login
// existed when nothing resolves.
function requireTenantAuth(commandLabel: string): { baseUrl: string; apiKey: string } {
  const cfg = projectConfig();
  const auth = resolveAuth({ env: process.env, cfg, defaultBaseUrl: DEFAULT_BASE_URL });
  if (auth.baseUrlMismatch) {
    console.error(auth.baseUrlMismatch);
    process.exit(64);
  }
  if (!auth.apiKey) {
    console.error(`${commandLabel} needs a tenant API key: set AER_TENANT_API_KEY (or AER_API_KEY), or run \`aer login\` and \`aer link\`.`);
    process.exit(64);
  }
  if (auth.expired) {
    console.error('Stored credentials have expired; run `aer login` again.');
    process.exit(1);
  }
  return { baseUrl: auth.baseUrl, apiKey: auth.apiKey };
}

// Best-effort display detection for `aer login`'s browser auto-open: never
// required, since the flow must work headless over SSH.
function hasDisplay(): boolean {
  if (process.platform === 'darwin' || process.platform === 'win32') return true;
  return !!(process.env['DISPLAY'] || process.env['WAYLAND_DISPLAY']);
}

// P1-2: never shell out through `cmd /c start`. cmd.exe parses its whole
// command line for & | < > ^ %, even when node passes the URL as a separate
// argv entry, so a hostile verification_uri could inject a second command.
// rundll32's FileProtocolHandler opens a URL without going through cmd.exe
// at all. The URL itself is already validated (https-only, no userinfo) in
// device-login.ts before this is ever called.
function openBrowserBestEffort(url: string): void {
  const [cmd, args] = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
  child.on('error', () => { /* opening a browser is a convenience only */ });
  child.unref();
}

async function promptAgentChoice(agents: AgentSummary[]): Promise<number> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('Pick an agent:');
    // agent_id/name are tenant-controlled strings (anyone holding an ingest
    // token can set a name), so they go through the same terminal sanitizer
    // as any other server-sourced text before they reach the console.
    agents.forEach((a, i) => console.log(`  [${i}] ${sanitizeForTerminal(a.name ?? a.agent_id, 80)} (${sanitizeForTerminal(a.agent_id, 80)})`));
    const answer = await rl.question('> ');
    const idx = Number.parseInt(answer.trim(), 10);
    return Number.isNaN(idx) ? -1 : idx;
  } finally {
    rl.close();
  }
}

const ENV_NAME_MAX_LEN = 64;

export type EnvironmentChoice =
  | { kind: 'existing'; id: string }
  | { kind: 'new'; name: string }
  | { kind: 'blank' }
  | { kind: 'invalid'; message: string };

// Pure so index parsing, the out-of-range case and the length/sanitization
// cap are unit-testable without faking stdin. A bare integer is read as a
// pick from the numbered list (even one typed by hand, matching what the
// prompt itself prints); anything else becomes a literal new name.
export function resolveEnvironmentChoice(rawAnswer: string, environments: EnvironmentSummary[]): EnvironmentChoice {
  // Stripped, not sanitizeForTerminal-truncated: a "[truncated]" marker
  // appended to an over-length answer would become part of the stored name
  // itself, not just a display artifact. Length is checked on its own below.
  const answer = stripControlChars(rawAnswer).trim();
  if (answer === '') return { kind: 'blank' };
  if (/^\d+$/.test(answer)) {
    const chosen = environments[Number.parseInt(answer, 10)];
    if (!chosen) return { kind: 'invalid', message: `No environment at index ${answer}. Pick a listed number or type a new name.` };
    return { kind: 'existing', id: chosen.environment_id };
  }
  if (answer.length > ENV_NAME_MAX_LEN) {
    return { kind: 'invalid', message: `Name is too long (max ${ENV_NAME_MAX_LEN} characters). Try a shorter one.` };
  }
  return { kind: 'new', name: answer };
}

// An environment is a name you reuse across runs ("laptop", "ci"), never
// issued or registered server-side. Offering the ones already seen, with a
// blank answer accepted as "pick nothing, I'll take the generated id", is
// cheaper for a returning user than typing the same name twice and safer
// than a silently-minted uuid nobody chose.
async function promptEnvironmentName(environments: EnvironmentSummary[]): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (environments.length > 0) {
      console.log('Pick an environment, or type a new name:');
      environments.forEach((e, i) => console.log(
        `  [${i}] ${sanitizeForTerminal(e.environment_id, 80)} (${e.session_count} session${e.session_count === 1 ? '' : 's'})`,
      ));
    } else {
      console.log('Name this environment (e.g. "laptop" or "ci"), or leave blank:');
    }
    for (;;) {
      const answer = await rl.question('> ');
      const choice = resolveEnvironmentChoice(answer, environments);
      switch (choice.kind) {
        case 'existing': return choice.id;
        case 'new': return choice.name;
        case 'blank': return '';
        case 'invalid': console.log(choice.message); continue;
      }
    }
  } finally {
    rl.close();
  }
}

/**
 * This package's version. Baked in at build time by scripts/write-version.mjs
 * rather than read from package.json at runtime, since not every install
 * layout ships dist/main.js next to its manifest.
 */
function ownVersion(): string {
  return CLI_VERSION;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  // --version before anything else, for the same reason as --help: asking a
  // binary what it is must never write a file or make a network call.
  if (argv.includes('--version') || argv.includes('-V')) {
    console.log(ownVersion());
    return;
  }

  // --help/-h anywhere in the invocation must print usage and exit before any
  // other command handling runs, so probing --help can never write a file or
  // make a network call.
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
  }

  const [command, sub, ...rest] = argv;
  const baseUrl = process.env['AER_BASE_URL'];

  if (command === 'init') {
    cmdInit([sub, ...rest].filter((x): x is string => !!x));
    return;
  }

  if (command === 'doctor') {
    await cmdDoctor([sub, ...rest].filter((x): x is string => !!x));
    return;
  }

  if (command === 'smoke') {
    await cmdSmoke();
    return;
  }

  if (command === 'login') {
    const args = [sub, ...rest].filter((x): x is string => x !== undefined);
    const baseUrlFlag = readFlag(args, '--base-url');
    const noBrowser = args.includes('--no-browser');
    const code = await cmdLogin(
      { baseUrlFlag, noBrowser },
      {
        env: process.env,
        defaultBaseUrl: DEFAULT_BASE_URL,
        clientVersion: ownVersion(),
        hostname: () => osHostname(),
        hasDisplay,
        openBrowser: openBrowserBestEffort,
        print: (l) => console.log(l),
        printErr: (l) => console.error(l),
      },
    );
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === 'mcp') {
    const args = rest.filter((x): x is string => x !== undefined);
    if (sub === 'login') {
      const baseUrlFlag = readFlag(args, '--base-url');
      const noBrowser = args.includes('--no-browser');
      const code = await cmdLogin(
        { baseUrlFlag, noBrowser, clientName: 'aer-mcp' },
        {
          env: process.env,
          defaultBaseUrl: DEFAULT_BASE_URL,
          clientVersion: ownVersion(),
          hostname: () => osHostname(),
          hasDisplay,
          openBrowser: openBrowserBestEffort,
          print: (l) => console.log(l),
          printErr: (l) => console.error(l),
        },
      );
      if (code !== 0) process.exit(code);
      return;
    }
    if (sub === 'serve') {
      const baseUrlFlag = readFlag(args, '--base-url');
      const allowAdminKey = args.includes('--allow-admin-key');
      const maxRpmArg = readFlag(args, '--max-rpm');
      let maxRpm: number | undefined;
      if (maxRpmArg !== undefined) {
        const parsed = Number(maxRpmArg);
        if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
          console.error(`--max-rpm must be a positive integer, got "${maxRpmArg}"\n`);
          usage();
        }
        maxRpm = parsed;
      }
      const code = await runMcpServe(
        { baseUrlFlag, allowAdminKey, ...(maxRpm !== undefined ? { maxRpm } : {}) },
        {
          env: process.env,
          defaultBaseUrl: DEFAULT_BASE_URL,
          cliVersion: ownVersion(),
          stdin: process.stdin,
          stdout: process.stdout,
          printErr: (l) => console.error(l),
        },
        projectConfig(),
      );
      if (code !== 0) process.exit(code);
      return;
    }
    console.error('aer mcp needs a subcommand: aer mcp serve, or aer mcp login\n');
    usage();
  }

  if (command === 'logout') {
    const args = [sub, ...rest].filter((x): x is string => x !== undefined);
    const baseUrlFlag = readFlag(args, '--base-url');
    const all = args.includes('--all');
    const resolvedBaseUrl = resolveBaseUrl({ env: process.env, cfg: projectConfig(), baseUrlFlag, defaultBaseUrl: DEFAULT_BASE_URL });
    const code = await cmdLogout(
      { baseUrl: resolvedBaseUrl, all },
      { env: process.env, print: (l) => console.log(l), printErr: (l) => console.error(l) },
    );
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === 'whoami') {
    const args = [sub, ...rest].filter((x): x is string => x !== undefined);
    const baseUrlFlag = readFlag(args, '--base-url');
    const resolvedBaseUrl = resolveBaseUrl({ env: process.env, cfg: projectConfig(), baseUrlFlag, defaultBaseUrl: DEFAULT_BASE_URL });
    const code = cmdWhoami(
      { baseUrl: resolvedBaseUrl },
      { env: process.env, print: (l) => console.log(l), printErr: (l) => console.error(l) },
    );
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === 'link') {
    const args = [sub, ...rest].filter((x): x is string => x !== undefined);
    const agentId = readFlag(args, '--agent');
    const createAgentName = readFlag(args, '--create-agent');
    const envIdFlag = readFlag(args, '--env');
    const baseUrlFlag = readFlag(args, '--base-url');
    const code = await cmdLink(
      {
        ...(agentId ? { agentId } : {}),
        ...(createAgentName ? { createAgentName } : {}),
        ...(envIdFlag ? { envId: envIdFlag } : {}),
        ...(baseUrlFlag ? { baseUrlFlag } : {}),
      },
      {
        cwd: process.cwd(),
        env: process.env,
        defaultBaseUrl: DEFAULT_BASE_URL,
        isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
        print: (l) => console.log(l),
        printErr: (l) => console.error(l),
        readFile: (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } },
        writeFile: (p, c) => writeFileSync(p, c),
        randomUUID,
        promptChoice: promptAgentChoice,
        promptEnvName: promptEnvironmentName,
      },
    );
    if (code !== 0) process.exit(code);
    return;
  }

  if (command === 'ingest') {
    const file = sub;
    if (!file) usage();
    const sessionId = process.env['AER_SESSION_ID'];
    const token = process.env['AER_INGEST_TOKEN'];
    const batchSize = process.env['AER_BATCH_SIZE'] ? Number(process.env['AER_BATCH_SIZE']) : undefined;
    if (!baseUrl || !sessionId || !token) usage();

    // '-' means read from stdin; otherwise treat as a file path
    const stream = file === '-' ? process.stdin : createReadStream(file);
    try {
      const summary = await ingestJsonlStream({
        stream,
        baseUrl,
        sessionId,
        token,
        ...(batchSize !== undefined ? { batchSize } : {}),
      });
      console.log(JSON.stringify(summary, null, 2));
      if (summary.rejected > 0 && summary.errors && summary.errors.length > 0) {
        console.error(`rejected events, first ${summary.errors.length} of ${summary.rejected}:`);
        for (const e of summary.errors) console.error(`  [${e.index}] ${sanitizeForTerminal(e.message)}`);
      }
    } catch (err) {
      console.error(formatCliError(err));
      process.exit(1);
    }
    return;
  }

  if (command === 'import') {
    // Only Claude Code transcripts today; `sub` is the format selector.
    if (sub !== 'claude-code') {
      console.error('aer import needs the format before the file: aer import claude-code <file.jsonl>');
      process.exit(64);
    }
    const file = rest[0];
    if (!file) {
      console.error(transcriptHint(process.cwd()));
      process.exit(64);
    }
    const cfg = projectConfig();
    const auth = resolveAuth({ env: process.env, cfg, defaultBaseUrl: DEFAULT_BASE_URL });
    if (auth.baseUrlMismatch) {
      console.error(auth.baseUrlMismatch);
      process.exit(64);
    }
    const apiKey = auth.apiKey;
    const tenantId = auth.tenantId;
    const agentId = process.env['AER_AGENT_ID'] || cfg.agent_id;
    const environmentId = process.env['AER_ENV_ID'] || cfg.env_id;
    const agentVersion = process.env['AER_AGENT_VERSION'];
    const batchSize = process.env['AER_BATCH_SIZE'] ? Number(process.env['AER_BATCH_SIZE']) : undefined;
    const missing = Object.entries({
      AER_TENANT_API_KEY: apiKey,
      AER_TENANT_ID: tenantId,
      AER_AGENT_ID: agentId,
      AER_ENV_ID: environmentId,
    }).filter(([, value]) => !value).map(([name]) => name);
    if (!apiKey || !tenantId || !agentId || !environmentId) missingEnv('aer import claude-code', missing);
    if (auth.expired) {
      console.error('Stored credentials have expired; run `aer login` again.');
      process.exit(1);
    }
    if (file !== '-' && !existsSync(file)) {
      console.error(`cannot read ${file}: no such file`);
      process.exit(1);
    }

    const stream = file === '-' ? process.stdin : createReadStream(file);
    const summary = await runClaudeCodeImport({
      stream,
      baseUrl: auth.baseUrl,
      apiKey,
      tenantId,
      agentId,
      environmentId,
      ...(agentVersion ? { agentVersion } : {}),
      ...(batchSize !== undefined ? { batchSize } : {}),
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (command === 'badge') {
    const aerId = sub;
    if (!aerId || !baseUrl) usage();
    const encodedAerId = encodeURIComponent(aerId);
    // Validate the AER exists (probe metadata endpoint or canonical bundle).
    // canonical is public, so no auth needed.
    const probe = await fetch(`${baseUrl}/v1/aers/${encodedAerId}/canonical`, { method: 'HEAD', headers: { 'accept-encoding': 'identity' } });
    if (probe.status === 404) {
      console.error(`AER not found: ${aerId}`);
      process.exit(2);
    }
    const badgeUrl = `${baseUrl}/v1/aers/${encodedAerId}/badge.svg`;
    const consoleHost = baseUrl.replace(/^https?:\/\/aer-api\./, 'https://aer.');
    const verifyUrl = `${consoleHost}/verify?aer=${encodedAerId}`;
    console.log(`Badge URL:`);
    console.log(`  ${badgeUrl}`);
    console.log();
    console.log(`Markdown (drop into README.md):`);
    console.log(`  [![AER](${badgeUrl})](${verifyUrl})`);
    console.log();
    console.log(`HTML:`);
    console.log(`  <a href="${verifyUrl}"><img src="${badgeUrl}" alt="AER"></a>`);
    return;
  }

  if (command === 'download') {
    const aerId = sub;
    if (!aerId || !baseUrl) usage();
    const outPath = readFlag(rest, '-o') ?? readFlag(rest, '--out') ?? `${aerId}.json`;
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/v1/aers/${encodeURIComponent(aerId)}/bundle`, { headers: { 'accept-encoding': 'identity' } });
    await assertUncompressed(res);
    if (!res.ok) {
      console.error(`Failed: ${res.status} ${sanitizeForTerminal(await res.text())}`);
      process.exit(1);
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (outPath === '-') {
      process.stdout.write(bytes);
    } else {
      const { writeFileSync } = await import('node:fs');
      writeFileSync(outPath, bytes);
      console.error(`Wrote ${bytes.byteLength} bytes to ${outPath}`);
    }
    return;
  }

  if (command === 'verify') {
    const aerId = sub;
    if (!aerId || !baseUrl) usage();

    try {
      const result = await verifyAer({ baseUrl, aerId, requirePq: rest.includes('--require-pq') });
      console.log(JSON.stringify(result, null, 2));
      if (!result.verified) process.exit(1);
    } catch (err) {
      console.error(formatCliError(err));
      process.exit(1);
    }
    return;
  }

  if (command === 'compare') {
    // Positional AER ids need AER_BASE_URL to fetch their bundles; --bundle-a/
    // --bundle-b work fully offline. Either way both signatures are verified
    // before any comparison is reported (fail closed, same posture as `aer
    // verify` and `aer commitments verify`).
    try {
      const { result, exitCode } = await runCompare([sub, ...rest].filter((x): x is string => x !== undefined), {
        ...(baseUrl ? { baseUrl } : {}),
      });
      console.log(JSON.stringify(result, null, 2));
      if (exitCode !== 0) process.exit(exitCode);
    } catch (err) {
      console.error(formatCliError(err));
      process.exit(1);
    }
    return;
  }

  if (command === 'commitments' && sub === 'verify') {
    // AER_BASE_URL is NOT required here: --bundle with --key is fully offline.
    // runCommitmentsVerify itself enforces that a network source or a --key
    // file is available before it will report anything as matched.
    // The key comes from the environment and is never passed on the command line,
    // transmitted or logged. Output is tags + booleans only, never the plaintext.
    const { result, exitCode } = await runCommitmentsVerify(rest, {
      ...(baseUrl ? { baseUrl } : {}),
      commitmentKey: process.env['AER_COMMITMENT_KEY'],
    });
    console.log(JSON.stringify(result, null, 2));
    if (exitCode !== 0) process.exit(exitCode);
    return;
  }

  if (command === 'agents' || command === 'sessions' || command === 'findings' || command === 'audit' || command === 'aers' || command === 'baseline') {
    // A command without its subcommand used to fall through to the whole usage
    // text, which reads as the tool ignoring you. Name what is missing.
    // `aer audit` is the one of these with a bare form: the usage text
    // documents `aer audit [--limit N]`, and `aer audit list` is kept.
    if (command !== 'audit' && (sub === undefined || sub.startsWith('-'))) {
      console.error(`aer ${command} needs a subcommand, for example: aer ${command} list\n`);
      usage();
    }
    const opts = requireTenantAuth(`aer ${command}`);

    if (command === 'agents' && sub === 'list') {
      console.log(JSON.stringify(await listAgents(opts), null, 2));
      return;
    }
    if (command === 'agents' && sub === 'create') {
      const name = rest[0];
      if (!name) usage();
      const frameworkType = readFlag(rest, '--framework');
      console.log(JSON.stringify(await createAgent({
        ...opts, name, ...(frameworkType ? { frameworkType } : {}),
      }), null, 2));
      return;
    }
    if (command === 'sessions' && sub === 'list') {
      const agentId = readFlag(rest, '--agent');
      const limitArg = readFlag(rest, '--limit');
      const limit = limitArg ? parseInt(limitArg, 10) : undefined;
      console.log(JSON.stringify(await listSessions({
        ...opts,
        ...(agentId ? { agentId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }), null, 2));
      return;
    }
    if (command === 'sessions' && sub === 'get') {
      const sessionId = rest[0];
      if (!sessionId) usage();
      console.log(JSON.stringify(await getSession({ ...opts, sessionId }), null, 2));
      return;
    }
    if (command === 'findings' && sub === 'recent') {
      const limitArg = readFlag(rest, '--limit');
      const severity = readFlag(rest, '--severity');
      const limit = limitArg ? parseInt(limitArg, 10) : undefined;
      console.log(JSON.stringify(await listFindings({
        ...opts,
        ...(limit !== undefined ? { limit } : {}),
        ...(severity ? { severity } : {}),
      }), null, 2));
      return;
    }
    if (command === 'findings' && sub === 'rollup') {
      const daysArg = readFlag(rest, '--days');
      const agentId = readFlag(rest, '--agent');
      const days = daysArg ? parseInt(daysArg, 10) : undefined;
      console.log(JSON.stringify(await findingsRollup({
        ...opts,
        ...(days !== undefined ? { days } : {}),
        ...(agentId ? { agentId } : {}),
      }), null, 2));
      return;
    }
    if (command === 'aers' && sub === 'list') {
      const limitArg = readFlag(rest, '--limit');
      const limit = limitArg ? parseInt(limitArg, 10) : undefined;
      const wantTable = rest.includes('--table');
      const res = await listAers({
        ...opts,
        ...(limit !== undefined ? { limit } : {}),
      }) as { aers: Array<{ aer_id: string; generated_at: string; anchored?: boolean; verification_status: string }>; next_cursor: string | null };
      if (wantTable) {
        console.log(['aer_id', 'badge', 'status', 'generated_at'].join('\t'));
        for (const a of res.aers) {
          console.log([
            a.aer_id,
            a.anchored ? 'anchored' : 'signed',
            a.verification_status,
            a.generated_at,
          ].join('\t'));
        }
        if (res.next_cursor) console.log(`\n# more: --cursor ${res.next_cursor}`);
      } else {
        console.log(JSON.stringify(res, null, 2));
      }
      return;
    }
    if (command === 'aers' && sub === 'get') {
      const aerId = rest[0];
      if (!aerId) usage();
      console.log(JSON.stringify(await getAerMeta({ ...opts, aerId }), null, 2));
      return;
    }
    if (command === 'baseline' && sub === 'show') {
      const agentId = rest[0];
      if (!agentId) usage();
      console.log(JSON.stringify(await getBaseline({ ...opts, agentId }), null, 2));
      return;
    }
    if (command === 'baseline' && sub === 'retrain') {
      const agentId = rest[0];
      if (!agentId) usage();
      const lastNArg = readFlag(rest, '--last-n');
      const sessionsArg = readFlag(rest, '--sessions');
      // tenant_id is required by the retrain endpoint; pull it from the agents list
      const agentsRes = (await listAgents(opts)) as { agents: Array<{ agent_id: string; tenant_id: string }> };
      const tenantId = agentsRes.agents.find((a) => a.agent_id === agentId)?.tenant_id;
      if (!tenantId) {
        console.error(`agent not found for this tenant: ${agentId}`);
        process.exit(1);
      }
      console.log(JSON.stringify(await retrainBaseline({
        ...opts, agentId, tenantId,
        ...(lastNArg ? { lastN: parseInt(lastNArg, 10) } : {}),
        ...(sessionsArg ? { sessionIds: sessionsArg.split(',').map((s) => s.trim()) } : {}),
      }), null, 2));
      return;
    }
    if (command === 'audit' && (sub === undefined || sub === 'list' || sub.startsWith('-'))) {
      // `aer audit [--limit N]` and `aer audit list [--limit N]`.
      const args = sub && sub !== 'list' ? [sub, ...rest] : rest;
      const limitArg = readFlag(args, '--limit');
      const limit = limitArg ? parseInt(limitArg, 10) : undefined;
      console.log(JSON.stringify(await listAudit({
        ...opts,
        ...(limit !== undefined ? { limit } : {}),
      }), null, 2));
      return;
    }
    usage();
  }

  if (command === 'usage') {
    // Bare form, like `aer audit`: no subcommand, just `aer usage [--json]`.
    const args = [sub, ...rest].filter((x): x is string => x !== undefined);
    const unknown = args.find((a) => a !== '--json');
    if (unknown) {
      console.error(`aer usage: unrecognized argument '${unknown}'. Usage: aer usage [--json]`);
      process.exit(1);
    }
    const opts = requireTenantAuth('aer usage');
    const usageData = await getUsage(opts);
    if (args.includes('--json')) {
      console.log(JSON.stringify(usageData, null, 2));
    } else if (isUsageResponse(usageData)) {
      console.log(formatUsageHuman(usageData));
    } else {
      console.error('aer usage: unrecognized response from GET /v1/usage. Run with --json to see the raw body.');
      process.exit(1);
    }
    return;
  }

  if (command === 'webhooks') {
    const opts = requireTenantAuth('aer webhooks');

    if (sub === 'list') {
      console.log(JSON.stringify(await listWebhooks(opts), null, 2));
      return;
    }
    if (sub === 'create') {
      const url = rest[0];
      if (!url) usage();
      // 'description' is optional and positional; --events is a flag
      const description = rest[1] && !rest[1].startsWith('--') ? rest[1] : undefined;
      const eventsFlag = readFlag(rest, '--events');
      const eventTypes = eventsFlag ? eventsFlag.split(',').map((s) => s.trim()) : undefined;
      console.log(JSON.stringify(await createWebhook({
        ...opts, url,
        ...(description ? { description } : {}),
        ...(eventTypes ? { eventTypes } : {}),
      }), null, 2));
      return;
    }
    if (sub === 'test') {
      const webhookId = rest[0];
      if (!webhookId) usage();
      console.log(JSON.stringify(await testWebhook({ ...opts, webhookId }), null, 2));
      return;
    }
    if (sub === 'rotate') {
      const webhookId = rest[0];
      if (!webhookId) usage();
      console.log(JSON.stringify(await rotateWebhookSecret({ ...opts, webhookId }), null, 2));
      return;
    }
    if (sub === 'delete') {
      const webhookId = rest[0];
      if (!webhookId) usage();
      await deleteWebhook({ ...opts, webhookId });
      console.log(`deleted ${webhookId}`);
      return;
    }
    if (sub === 'deliveries') {
      const webhookId = rest[0];
      if (!webhookId) usage();
      const limitArg = readFlag(rest, '--limit');
      const limit = limitArg ? parseInt(limitArg, 10) : undefined;
      console.log(JSON.stringify(await listDeliveries({
        ...opts, webhookId, ...(limit !== undefined ? { limit } : {}),
      }), null, 2));
      return;
    }
    usage();
  }

  if (command === 'sentinel-local') {
    await cmdSentinelLocal(sub, rest.filter((x): x is string => x !== undefined));
    return;
  }

  usage();
}

// §10.1's disclosure (v6 wording, after five rounds of review corrections to
// earlier drafts that each undersold what this sensor actually reads and
// sends). Shown before any interactive install confirmation, and before a
// non-interactive install is accepted as one `--i-understand-local-
// monitoring` can skip, but what it says must be read regardless.
export function buildLocalMonitoringDisclosure(tenantName: string): string[] {
  return [
    'AER Sentinel local-poll sensor - what this installs:',
    `This will run continuously in the background on this machine, under tenant "${tenantName}".`,
    "Every 15 seconds, it reads this machine's own list of open network connections and the names of every process it runs on this machine, to recognize AI coding tools among them.",
    "For a process it recognizes as an AI coding tool, it also reads that process's working directory and the configuration files AER's hook integrations would use there for any supported tool, to check whether AER's own monitoring hooks are set up for the one it recognized.",
    'To make that recognition in the first place, it reads the command line of every process holding a network connection (on macOS, every such process; on Linux, those run by Node, Python and similar runtimes): for a process that turns out not to be a recognized AI tool, that command line is discarded immediately and never stored, sent or logged anywhere.',
    'It never reads the command line of a process that is not holding a network connection at all.',
    'It never reads file contents beyond that one configuration check, and never sends the file itself, only whether AER hooks appear configured (a label, self-reported by that file, not independently verified).',
    'What leaves this machine is a closed-set label naming the tool and, where checkable, whether its AER hooks appear configured.',
    "When the destination is a recognized AI provider, AER additionally receives that provider's name, the destination address and port: matching a provider's own published address range, or a locally-resolved address, is evidence the tool talked to that provider's infrastructure, not proof of which specific traffic it sent (several providers share address space between their API and other properties).",
    'When a known AI tool talks to an address this machine cannot place, AER receives a timestamped record of that connection, never the address itself.',
    'None of this is sent anywhere beyond what is described above: no file contents, no raw command line, no full executable path or arguments, no traffic content, for any process, recognized AI tool or not.',
    "Checking whether a connection matches a known AI provider also causes this machine to look up that provider's address periodically while an AI tool is active, which is itself visible to network monitoring on this machine or network as DNS activity toward AI providers, independent of whatever the tool's own traffic already reveals.",
    'It never reads browser data or traffic, and classifying a process as a browser stops it from ever being reported on, regardless of what it connects to.',
    `Anyone with read access to tenant "${tenantName}", including other members of your team, can see what this machine reports.`,
  ];
}

export async function confirmLocalMonitoringConsent(
  tenantName: string,
  opts: { nonInteractive: boolean },
): Promise<boolean> {
  for (const line of buildLocalMonitoringDisclosure(tenantName)) console.log(line);
  // should-fix 6: the flag only skips the PROMPT, never the disclosure
  // above, which every caller just printed regardless of this branch.
  if (opts.nonInteractive) return true;
  // Never install silently as part of a scripted setup with no explicit
  // signal either way (§10.1): a non-interactive session with no flag is a
  // refusal, not a default "yes".
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question("Type 'yes' to confirm and install: ");
    return answer.trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

// H3: the resident daemon process only ever needs the push token (stored
// locally at install time) to call push() - it must never load the tenant
// API key into a long-running background process. The base URL it talks to
// is derived from the stored ingest_url's own origin, never re-resolved
// from env/project config (which is also how it would end up needing the
// tenant key via resolveAuth/projectConfig in the first place).
async function cmdSentinelLocal(sub: string | undefined, args: string[]): Promise<void> {
  if (sub === 'run-daemon') {
    const credential = readPushCredential(process.env);
    const perInstallKey = readPerInstallKey(process.env);
    if (!credential || !perInstallKey) {
      console.error('sentinel-local run-daemon: not installed. Run `aer sentinel-local install` first.');
      process.exit(1);
    }
    const baseUrl = new URL(credential.ingestUrl).origin;
    const apiClient = new HttpSentinelLocalApiClient({ baseUrl, apiKey: '' });
    await runDaemonForever({
      perInstallKey,
      sensorSourceId: credential.sensorSourceId,
      pushToken: credential.pushToken,
      apiClient,
      enumerate: enumerateForPlatform(),
    });
    return;
  }

  if (sub === 'install') {
    const opts = requireTenantAuth('aer sentinel-local install');
    const apiClient = new HttpSentinelLocalApiClient({ baseUrl: opts.baseUrl, apiKey: opts.apiKey });
    const environmentId = readFlag(args, '--env');
    const deviceLabel = readFlag(args, '--label');
    const regenerateDeviceIdFlag = args.includes('--regenerate-device-id');
    const nonInteractiveConsent = args.includes('--i-understand-local-monitoring');
    let tenantName: string;
    try {
      tenantName = await fetchTenantName({ baseUrl: opts.baseUrl, apiKey: opts.apiKey });
    } catch (err) {
      // B6: the disclosure's whole point is naming who can see this
      // invasive sensor's data - a failed lookup must abort before consent
      // is even shown, never fall back to a placeholder the user would
      // unknowingly consent against.
      console.error(
        'sentinel-local install: could not look up the tenant name to show in the consent ' +
        `disclosure (${err instanceof Error ? err.message : String(err)}). Aborting; retry once the API is reachable.`,
      );
      process.exit(1);
    }
    const consentAcknowledged = await confirmLocalMonitoringConsent(tenantName, { nonInteractive: nonInteractiveConsent });
    if (!consentAcknowledged) {
      console.error(
        'sentinel-local install: consent not confirmed; aborting. Re-run and type `yes` at the ' +
        'prompt, or pass --i-understand-local-monitoring for non-interactive use.',
      );
      process.exit(1);
    }
    try {
      await runInstall({
        apiClient,
        execFn: sentinelLocalExecFn,
        consentAcknowledged,
        ...(environmentId !== undefined ? { environmentId } : {}),
        ...(deviceLabel !== undefined ? { deviceLabel } : {}),
        ...(regenerateDeviceIdFlag ? { regenerateDeviceId: true } : {}),
        print: (l) => console.log(l),
      });
    } catch (err) {
      console.error(formatCliError(err));
      process.exit(1);
    }
    return;
  }

  if (sub === 'uninstall') {
    const erase = args.includes('--erase');
    let apiClient: HttpSentinelLocalApiClient;
    if (erase) {
      // --erase also needs GET /v1/fleet/sensors and the erase route,
      // neither of which accepts a push token: real tenant scope needed.
      const opts = requireTenantAuth('aer sentinel-local uninstall --erase');
      apiClient = new HttpSentinelLocalApiClient({ baseUrl: opts.baseUrl, apiKey: opts.apiKey });
    } else {
      // The disable route accepts the sensor's own stored push token, so
      // plain uninstall never needs a live tenant login (same as run-daemon).
      const credential = readPushCredential(process.env);
      const baseUrl = credential ? new URL(credential.ingestUrl).origin : DEFAULT_BASE_URL;
      apiClient = new HttpSentinelLocalApiClient({ baseUrl, apiKey: credential?.pushToken ?? '' });
    }
    try {
      await runUninstall({ apiClient, execFn: sentinelLocalExecFn, erase, print: (l) => console.log(l) });
    } catch (err) {
      console.error(formatCliError(err));
      process.exit(1);
    }
    return;
  }

  if (sub === 'status') {
    const report = await runStatus({ execFn: sentinelLocalExecFn });
    if (args.includes('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`installed:        ${report.installed}`);
      console.log(`unit file exists: ${report.unitExists}`);
      console.log(`daemon active:    ${report.daemonActive ?? 'unknown'}`);
      console.log(`device id:        ${report.deviceId ?? '(none)'}`);
      console.log(`sensor source id: ${report.sensorSourceId ?? '(none)'}`);
      console.log(`outbox depth:     ${report.outboxDepth}`);
      console.log(`dropped rows:     ${report.droppedCount}`);
      if (report.codexHome) {
        console.log(`CODEX_HOME:       recorded=${report.codexHome.recordedValue ?? report.codexHome.recorded} current=${report.codexHome.current ?? '(unset)'}${report.codexHome.stale ? ' [STALE: re-run install]' : ''}`);
      }
    }
    return;
  }

  if (sub === 'pause') {
    await runPause({ execFn: sentinelLocalExecFn });
    console.log('Paused the local-poll daemon (local only; the server registration is unchanged).');
    return;
  }

  if (sub === 'resume') {
    await runResume({ execFn: sentinelLocalExecFn });
    console.log('Resumed the local-poll daemon.');
    return;
  }

  console.error('Usage: aer sentinel-local <install|uninstall|status|pause|resume> [options]');
  process.exit(64);
}
