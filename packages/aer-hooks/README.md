# @adastracomputing/aer-hooks

Record what a coding harness does, using the harness's own hooks. Claude Code and
OpenAI Codex CLI both fire shell hooks that pass a JSON event on stdin
(SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, SessionEnd and
the subagent boundaries). One binary normalizes both harnesses' payloads,
along with Antigravity's, and emits the tool events into AER.

ESM only: use `import`, not `require`. Requires Node 22 or newer.

## Install

The harness will run `aer-hook` on every event, so `aer-hook` has to be on
the harness's `PATH` for as long as you want recording. Put it there first:

```
npm install -g @adastracomputing/aer-hooks          # npm
nix profile add github:Ad-Astra-Computing/aer#tools  # Nix, also installs the aer CLI
```

Then wire it into the harness:

```
aer-hooks install claude-code
aer-hooks install codex
```

That writes `aer-hook --harness <name> --lifecycle v2` into the harness config
for the whole run lifecycle: SessionStart, UserPromptSubmit, PreToolUse,
PostToolUse, Stop, SubagentStart, SubagentStop and SessionEnd. `Stop` fires
once per assistant turn, so the record is completed at `SessionEnd` and a
multi-turn conversation stays one record. On Claude Code the SessionEnd entry
carries its own `timeout`, because that harness otherwise allows SessionEnd
hooks 1.5 seconds. If `aer-hook` is not on `PATH` at install
time, the installer writes the absolute path of the copy it is running from and
says so, which keeps recording working but ties the config to that install
location. `npx @adastracomputing/aer-hooks install ...` works the same way, and
is the case that needs the absolute path, since `npx` puts nothing on `PATH`.

Codex keeps its configuration in `$CODEX_HOME` when that is set, rather than
`~/.codex`, so `aer-hooks install codex` (and `status` and `uninstall`) use
`$CODEX_HOME/hooks.json` in that case, also with `--dir` set to your home
directory. `CODEX_HOME` has to be an absolute path: Codex resolves a relative
one against whatever directory it starts in, so `install` refuses it and
`status` reports it. If AER hooks are still in `~/.codex/hooks.json` from
before `CODEX_HOME` was set, `install` and `status` warn that they would fire
again if it were unset, and print the command that removes them.

That command is idempotent: running it again after an upgrade updates the
existing registration in place, rather than leaving it on an older hook
lifecycle. `npx @adastracomputing/aer doctor` (from the `aer` CLI) also
watches for a registration that has fallen behind, whether that is a missing
`--lifecycle v2`, an `aer-hook` on `PATH` older than the `aer-hooks` release
the CLI carries or a nix-profile copy of `aer-hook` shadowing the project's
own, and prints the exact re-run that fixes each one.

Moving from an earlier release? See [Upgrading](https://github.com/Ad-Astra-Computing/aer/blob/main/docs/upgrading.md#aer-hooks).

Check what is wired, and whether each wired command still resolves, with:

```
npx @adastracomputing/aer-hooks status
```

Remove AER's entries (and only AER's) with:

```
npx @adastracomputing/aer-hooks uninstall claude-code
```

### Codex will not run the hook until you trust it

Codex skips any hook it has not been told to trust, and skips it silently, so
a Codex install that looks finished records nothing. After installing, start
Codex: its startup review lists the new hooks, and "Trust all and continue"
approves them (or run `/hooks` inside Codex and approve the AER entries).
Trust is recorded against the command itself, so upgrading AER can change the
command and need approving again. A project-local `.codex` layer also has to
be a trusted project before its hooks load at all. For automation that has
already vetted its hooks, `codex exec --dangerously-bypass-hook-trust` runs
them without a recorded approval, for that invocation only.

As of Codex 0.162.0, the startup review does not offer `permission_denied`
for trust the way it does every other AER hook, including its sibling
`permission_request`, so a normal "Trust all and continue" never records
approval for it. The practical effect: `approval.decided` for a denied call
is never recorded in the Codex TUI, even once everything else is trusted.
`codex exec` is unaffected, since it bypasses trust entirely. This is a Codex
limitation, not something `aer-hooks install` can route around.

The Codex TUI runs its sessions in a background app-server by default, so
leaving the TUI with `/exit` disconnects from the session rather than ending
it. Codex ends it, and fires the SessionEnd that completes the record, when
the app-server unloads the idle session about a minute later. With
`codex --no-daemon`, and with `codex exec`, the record completes as Codex
exits.

### Keep the key out of the agent's shell

The hook needs `AER_API_KEY`, `AER_TENANT_ID`, `AER_AGENT_ID` and `AER_ENV_ID`, and
optionally `AER_BASE_URL`, `AER_AGENT_VERSION`, `AER_PRINCIPAL_ID` and
`AER_SESSION_TAGS`. With a key,
tenant or agent missing, the hook does nothing; with `AER_ENV_ID` missing it also
does nothing and says so on stderr, since the API refuses to open a session without
one. A harness does not tell its hooks its own version, so without
`AER_AGENT_VERSION`, the hook reports a Codex CLI version when it can read the
local rollout header; otherwise the session version is `unspecified`.

Set `AER_SESSION_TAGS=env:dev,ticket:123` in the hook's owner-only env file to
group new sessions. Use at most 10 comma-separated tags of up to 40 ASCII
letters, digits, `.`, `_`, `:`, `/`, `+` or `-`, starting with a letter or digit.
Invalid tags are omitted and reported without echoing their values; recording
continues. Tags are tenant-authored labels for filtering, not signed evidence,
and cannot be added to a session after it opens. Do not put secrets in tags.

Do not export them in your shell profile. A harness passes its environment to every
command its agent runs, so an exported key reaches all of them, and anything among
them that loads an AER emitter (an instrumented app, a test, `aer smoke`) records
under the agent the hooks record under. Put them in a file only you can read and
point the hooks at it instead:

```
install -m 600 /dev/null ~/.config/aer/hooks.env
$EDITOR ~/.config/aer/hooks.env      # AER_API_KEY=..., AER_TENANT_ID=..., AER_AGENT_ID=..., AER_ENV_ID=...
aer-hooks install claude-code --env-file ~/.config/aer/hooks.env
```

Every command the installer writes then carries `--env-file <path>`. The hook reads
only the file's `AER_*` lines and never puts the values into its own environment,
so nothing it starts inherits them. It refuses a file that is a link,
belongs to another user or can be read or written by anyone else, and says so on
stderr without showing the contents. Refused at hook run time rather than install
time (the file changed, or the flag was added by hand), the hook warns on stderr
and falls back to the process's own environment rather than recording nothing, so
a reader should not assume a refusal means silence. Installing again without
`--env-file` keeps the file already configured. `AER_ENV_FILE=<path>` works in
place of the flag. `aer-hooks status` and `aer doctor` warn when an AER key is
exported in the shell they run in while hooks are wired.

## One AER session per harness session

The harness runs the hook once per event as a separate process. To record a whole
harness session as one AER session instead of one session per tool call, the first
event opens an AER session and the later events join it. What the hook needs to
carry between events (the open session, the next event position, how far the
transcript has been read and which events the server has not yet accepted) is kept
in a small file under your cache dir (`$XDG_CACHE_HOME/aer-hooks` or
`~/.cache/aer-hooks`). That file holds a short-lived ingest token, so it is written
owner-only (0600) in an owner-only directory, and the token is removed when the
record completes. State untouched for a day expires.

If the cache dir cannot be written, the hook uses `$XDG_RUNTIME_DIR/aer-hooks`, then
a per-user `aer-hooks-<uid>` directory under the temp dir, refusing any directory it
does not own or that is a link. If none of them can be written, each event is still
recorded, sent on its own and joined to the running record by the server; the server
accepts a limited number of such joins per record (16), so a long session without
anywhere to keep state loses the events past that.

Events are queued on disk first and leave the queue only once the server has
accepted them. If the API is slow, fails or is unreachable, nothing is lost: the
events stay queued (up to 1000; past that the oldest are dropped and the count is
reported on the record) and the next hook event sends them. Only one hook process at
a time talks to the server for a harness session; the others queue their events and
return at once, so concurrent hooks from a lead agent and its subagents never wait
on each other's network calls or open a second session. If the server has closed the
session (for example after a long idle period), the next event opens a new one and
sends what was queued to it.

### Long sessions are recorded in parts

An interactive session can stay open for days and may never send its end event. So
that it is still sealed and summarised, the hook completes the record at the first
turn end once the record is four hours old, and before the next event when the
harness has been quiet for an hour. The session carries on in a new record under the
same session reference, with event positions continuing from the last one, so the
parts can be read back as one run. `AER_HOOK_CHECKPOINT_MINUTES` sets the age and
`AER_HOOK_QUIET_MINUTES` the quiet period; `0` turns either off. With both off, a
session that never sends its end is left for the server to close after it goes
quiet, without the summary a completed record gets. Whatever the settings, a record
is also completed at a turn end once it holds 20,000 events, well under the most the
server accepts in one session.

The first time the hook meets a transcript that already has history (it was
installed partway through a session), it records at most the 50 most recent model
calls from it rather than replaying the whole history.

On Claude Code, a subagent's tool calls join its lead session's record rather
than opening one of their own: the hook reads the lead's session id out of
its own environment, and falls back to checking a short chain of parent
processes when a harness version does not expose it. `--root-session <id>`
overrides both, for a caller that already knows which session a subagent
belongs to. A subagent event that still cannot find its lead is dropped
rather than starting a session of its own, and the drop is counted on the
closing record so a run that lost events is visibly incomplete rather than
silently split across two records.

## Redaction, with no way to turn it off

The hook records tool names, argument KEY names (the `Object.keys` of the tool
input) and result flags for most tools, never argument values or result
content, and there is no flag that changes that. A few tools carry a narrow,
named exception instead of the bare key-name rule: a shell command is reduced
to the programs it runs (up to 16) and the hosts its network clients were
pointed at (up to 8), never the command line itself; a file read or write
records the path, and the path alone unless effects recording (below)
computes a keyed digest of the content too (for a Codex `apply_patch`, the
path each file header names, joined to the session's working directory when
it is relative, up to 16 per patch, with the number of files it named in
`count` when that is more); a web fetch records the target's
host and scheme, never its path or query; a Claude Code `Skill` call records
the invoked skill's own name alone, never the arguments it was invoked with;
and a Claude Code transcript's
assistant messages contribute `llm.completed` events carrying the model name
and the input/output token counts, read from the transcript's `message.model`
and `message.usage` fields plus the entry's id, timestamp and subagent type,
never the prompt or completion text. A Codex rollout transcript contributes
the same `llm.completed` event from its `token_usage_record` lines, each
carrying only a response id, a turn id and input/output token counts. The
model comes from the matching rollout turn when available, or from the hook
event for the main thread. At `SubagentStop`, the hook scans the completed
child rollout separately and attributes calls to the child only when that
rollout identifies its model. Large completed rollouts are capped: parsed
calls dropped by the cap are counted, and unread earlier bytes produce a
partial-coverage warning. Every payload is filtered against the set
of keys AER ingest stores before it is sent, so a value the record could not
hold never reaches the wire either.

If you need evidence about the arguments themselves, use content commitments:
the record carries a one-way tag you can later open against your own
retained plaintext with a key that never leaves your machine.

## Risk labels (destructive commands, credential access, privilege escalation)

A shell command's programs are reduced further into closed-set labels: which
well-known verb it ran (`git push`, `rm`, `DROP TABLE`, ...), which of a
fixed list of flags it carried (`recursive`, `force`, `no_preserve_root`,
...), which class of location a path belongs to (a build directory, the
repository root, an SSH key directory, a shell startup file, ...), whether a
privilege-elevation or service-manager wrapper (`sudo`, `doas`, `pkexec`,
`run0`, `systemd-run`, `mdo`, `machinectl`) ran it, and similar signals the
server uses to flag destructive commands, credential access, recorder
tampering and privilege escalation. These labels are computed on your
machine from the command your agent ran; the command itself, its arguments,
file names inside a class, branch names, usernames and search patterns never
leave your machine. An elevation or service-manager wrapper that hits a flag
outside its own known set stops there: the wrapper is still recorded, but
the line reads as unresolved instead of risking a username, path or config
file name going out as if it were a program name.

## Effects recording (file content digests)

Set `AER_COMMITMENT_KEY` and a `Write`/`Edit`/`MultiEdit`/`apply_patch` call
inside the detected workspace (the repo root, walked up from `cwd` by `.git`;
else `cwd` itself) also carries a keyed digest, when the path is unclassified
source or one of a short allowlist of classes (`package_manifest`,
`ci_workflow`, a test/grader path): the hook reads the file to compute the
digest, and the bytes never leave the machine, only the resulting HMAC tag
(plus a byte count and a key id) is sent. The record then states "the hook
observed this exact content immediately before, and immediately after, the
tool call that touched this path." Not an atomic snapshot, and not a claim
that this call produced the difference: a concurrent process or a retried
call could have touched the file in between, undetected.

Without a configured key, no digest is computed or stored for any file,
regardless of path or classification; there is no weaker fallback hash. A
digest can only be verified by someone holding the same key used to produce
it, the same as every other AER content commitment. A path outside the
workspace or under `.git`, or shaped like a credential (an SSH key, an
`.env*` file, a certificate or a cloud credential dump) is never hashed,
even with a key configured, and a symlink is refused via `lstat` rather than
followed. Per-harness support for the before/after pairing (it needs a
stable call id): Claude Code and Codex, yes; Antigravity and opencode, not
yet (no id wired into the record for either on this build). The write still
records its path, just with no digest.

This does not claim coverage of every file write an agent makes: only writes
through a tool shape this package recognises, inside the detected workspace,
through an allowlisted class. It does not detect or block a credential file
being written, only decline to digest it. It does not cover file deletion.

## git push outcome (vcs.pushed)

A plain, single-branch `git push [remote] [branch]` (no multi-refspec, no
`--all`/`--mirror`/`--tags`/`--delete`, no `HEAD:foo` or `:branch` colon
form) gets a `vcs.pushed` event: the already-classified `remote_class`/
`branch_class`, an `outcome` of `accepted`/`rejected`/`unknown` from the
push command's own exit code, and `before_ref`/`after_ref`: a `git
rev-parse` of the remote-tracking ref run before the push and the local
branch run after, each sent only when its output is a bare 40- or 64-hex
git object id. Anything the hook cannot reduce to a single remote and
branch name still gets the event with `outcome: 'unknown'` and no refs. The
same happens when the push shares its command line with any other
invocation (`git push || true`, a pipe, a leading `cd`): the line's exit
code and working directory then describe more than just the push, so
neither ref is attributed to it. A rejected push still reports both refs
when they
resolve, since they are a plain local read, not a claim about what the
remote now holds. Nothing about the command's arguments, the
remote or branch NAME, or the push's own stdout/stderr is ever sent, only
the closed-set classes and the validated hashes.

Per-harness support for the before/after pairing is the same as effects
recording just above, for the same reason (it needs a stable call id):
Claude Code and Codex, yes; Antigravity and opencode, not yet.

## Oversight markers (how much a human was supervising)

Two more event types, needing no configuration, so a completed session's
record can show how much a human was actually in the loop: `human.input`
(a turn started, i.e. the agent received a prompt from a person) and
`approval.decided` (a tool call that needed approval was allowed or
denied, and by what: `decided_by` is `prompted` for a call a person
approved interactively, or `policy` for one an automated rule denied
without ever reaching a person; Claude Code never reports `human` for a
denial, only `prompted` or `policy`). Neither carries the prompt text, the
tool's arguments or its result, the same bodies-off rule as everything else.

A session wired before this shipped needs `aer-hooks install` (or `doctor`)
run again to pick up the two additional hook registrations this needs
(`PermissionRequest`, `PermissionDenied`); `status`/`doctor` warn when a
registration is missing one of them. A lost `PreToolUse` invocation (a
crash, a timeout, a killed process, never reaching the collector) never
gets its `approval.decided` guessed onto an unrelated open call: an
unmatched approval request is counted unresolved instead.

A third event, Claude Code only: `config.changed`, record-only, fired when a
settings file (or, read-only, a skill file) reloads mid-session, or at
session start as a baseline. It never carries the file path, a rule string,
a hook command, an env value or an MCP server name, only closed-set counts
and labels (rule counts, whether hooks are disabled, what changed since the
last snapshot of that file, and the hook's own best-effort guess at which
local action produced the reload). An install from before this shipped
needs `aer-hooks install claude-code` (or `doctor`) run again to pick up the
`ConfigChange` registration; `status`/`doctor` warn when it is missing.

## Fail-open, never blocking

The `aer-hook` binary is designed so it can never break or slow the harness. It
wraps everything in try/catch, never writes to stdout (some harnesses interpret
hook stdout) and caps its own runtime with a hard timeout (default 10000ms,
override with `AER_HOOK_TIMEOUT_MS`), after which it exits 0 regardless. The one
exception is the entry that ends a session: it runs for the budget it declares,
even past `AER_HOOK_TIMEOUT_MS`, and never past 30 seconds (see below). The hook
stops starting network calls shortly before its time runs out, so what it could
not send stays queued for the next event rather than being cut off mid-request;
if the time is exceeded anyway, it writes one stderr line saying so. If AER is
unconfigured it does nothing and exits 0. Recording is always best-effort.
Network calls are never in the critical path of the tool the harness is
running; a file-content digest (below) is the one exception, since it must
read the file before the tool call it is about to witness can complete.

Two of the AER API's refusals get special handling rather than the ordinary
retry-and-eventually-drop path: a tenant over its usage cap, or an agent
paused by the tenant operator, both answer with a structured 403 that names
how long to wait before trying again. The hook never treats either as the
session being gone (it would otherwise drop the session and reopen with the
same `client_ref`, retrying on every later hook invocation); instead it backs
off for the time the API gave it, and logs one clear line for the whole
episode rather than one per hook invocation. The queued events wait for that
retry rather than being dropped outright, but the outbox still has its
ordinary cap (1,000 events, oldest first): a usage-cap refusal can last until
the billing period ends, and a long wait past the cap drops the oldest
events, counted in `events_dropped_budget` on the closing report, same as any
other overflow. Once the wait has passed, the next event tries again
normally.

### How the end of a session is delivered

A harness does not wait long for the hook that ends a session. Claude Code allows a
SessionEnd hook 1.5 seconds unless its entry sets a `timeout`, and in print mode
(`claude -p`) cancels the hook and every process it started when that runs out.
Codex caps its SessionEnd hooks at 3 seconds. Antigravity has no SessionEnd: its
session ends at a `Stop` with `fullyIdle`, and its hooks run for up to 30 seconds by
default. Against a real API, sending the closing report and completing the record
can take several seconds.

So the installer declares on the entry that ends a session how long the harness
allows it (`--end-budget-ms`: 13.5 seconds within the 15-second `timeout` it sets on
Claude Code's SessionEnd, 2.5 seconds for Codex, 25 seconds on Antigravity's
`Stop`). The hook delivers for that long itself, whatever `AER_HOOK_TIMEOUT_MS`
says, and never for more than 30 seconds. As a fallback it also starts a
short-lived background process that outlives the harness: when the entry declares
no budget (a hand-written or edited config), the hook delivers for at most 1.2
seconds from its start and leaves the rest to that process. It sends whatever is
still queued, completes the record and exits after about a minute at most. It gets only the
variables it needs (paths, locale, proxy and certificate settings, `AER_*`), not the
rest of the harness's environment, and reads the credential file itself. It writes
nothing to the terminal: what it has to report goes to `drain.log` in the state
directory, which is kept under 64 KB and never holds a token or a credential.

An install from before 0.6.0 has no `--end-budget-ms` on the entry that ends
a session. Run `aer-hooks install <harness>` again to add it; `aer-hooks
status` and `aer doctor` report an entry without it as `no_end_budget` and
name the harness to reinstall. On Codex, re-running install changes the
registered command, so Codex skips the hook silently until you approve it
again (see [Codex will not run the hook until you trust it](#codex-will-not-run-the-hook-until-you-trust-it)).

Two limits. A container, CI step or sandbox that ends with the harness ends the
background process too, so there the record completes only if the declared budget
was enough. Codex's is the tightest: 2.5 seconds inside its 3-second cap, so against
a slow API a Codex session end often leaves completing the record to the background
process. On a platform without `/bin/sh` (Windows) no background process starts
and the hook delivers within its own time as before. Either way the closing report
stays queued however long the API is unreachable, so a resumed session completes
the record.

### Antigravity records each turn

An `aer-hooks` release before 0.6.0 registered Antigravity's tool events
in a form Antigravity loads and never runs, so those installs record turns
and no tool calls. `aer-hooks status` and `aer doctor` report such a
registration; `aer-hooks install antigravity` rewrites it.

Antigravity has no event for the end of a conversation: it fires `Stop` at
the end of every turn and starts the next turn afresh. The hook completes the
record at that `Stop`, since a record left open would never be sealed, so an
interactive conversation of several turns is recorded as one record per turn.
The parts share the conversation's `client_ref` and can be read back as one
run.

## Install safety

The installer is conservative. It reads, modifies and writes your config in place,
backs the existing file up to `<file>.bak` first, and if the existing JSON is
malformed it aborts rather than overwrite. Re-running is idempotent: it adds no
duplicate entries, and it only ever adds or removes AER's own hook entries.

## opencode (native plugin)

opencode loads in-process JS/TS plugins rather than firing shell hooks, so it gets
a native adapter here. Native plugin capture beats MCP-only: it also sees the
bash/read/write/edit tools that never cross an MCP proxy.

Add a tiny plugin file, `.opencode/plugins/aer.ts`:

```ts
import { aerOpencodePlugin } from '@adastracomputing/aer-hooks';
export const AerPlugin = aerOpencodePlugin;
```

The import resolves from the project's own `node_modules`, so install
`@adastracomputing/aer-hooks` in the project. Then set the same env the shell
hooks use (`AER_BASE_URL`, `AER_API_KEY` or `AER_TENANT_API_KEY`,
`AER_TENANT_ID`, `AER_AGENT_ID`, `AER_ENV_ID`, all required but the base URL).

One AER session is opened per opencode session, declared as the `aer-hooks`
collector recording a harness, with every event marked `harness: opencode`. It
is completed on `session.deleted` or when opencode disposes its plugins, which
is how `opencode run` ends; dispose writes a `session_end` marker first and
waits at most 3 seconds for the AER API, so an API that never answers cannot
hold opencode's exit.

Tool calls are reduced the way the shell hooks reduce them: tool names and
argument KEY names, never values, with the same narrow exceptions. A `bash` call
is reduced to the programs it runs and the hosts its network clients were
pointed at, a `read`, `write` or `edit` records the file path and a `webfetch`
the target's host. A tool name is recorded only when it is a string of at
most 200 UTF-16 code units with no control characters; any other name, such as
an oversized MCP tool name, is recorded as `(unrecordable tool name)`, and each
such call adds one `collector.report` marker with phase `tool_name_replaced`.
If emit is unconfigured the plugin is a total no-op.

The plugin sends events straight from opencode's process as they happen. It
does not have the shell hooks' on-disk queue and retry, so events it cannot
deliver while the API is unreachable are lost rather than sent later. It also
does not open idempotently with `client_ref`, number events with `seq`, write
checkpoint or `events_registered` evidence, or attach subagent sessions to their
lead.

opencode installs `@opencode-ai/plugin` into `.opencode` when it starts and
finds a plugin there. On a machine that has never reached the npm registry, or
sits behind a proxy that blocks it, that install retries for about a minute
before opencode goes on, so an offline first run is slow once. Later runs reuse
the installed package.

Beyond tools, the opencode plugin also records LLM usage. Each assistant
`message.updated` carries the model, provider and token counts, so the plugin emits
`llm.requested` on first sighting of a message and `llm.completed` when it settles
(deduped by message id across the streaming updates). This is bodies-off: only the
model name, provider and input/output token COUNTS are read, never the prompt or
completion text (that content lives in separate `message.part.updated` events the
plugin never reads). These feed the AER token and cost summary the same way the
OpenAI/Anthropic auto-node adapters do.

For lower-level control, `createAerOpencodeHooks({ base })` returns the raw hooks
object.

## Other harnesses

Cline and other MCP-native harnesses are covered by
`@adastracomputing/aer-mcp-recorder` (a transparent MCP proxy). Use that where the
harness speaks MCP; use these hooks where the harness fires shell hooks or (opencode)
loads plugins.

## Limits of enforcement

Hooks capture the tool events the harness chooses to fire, and a user can disable
them. This is a recording aid, not a security boundary. For a boundary that does not
depend on the harness cooperating, record through the MCP proxy or the AER
attestation path.

## License

Apache-2.0
