# Changelog

## 0.6.2

### Patch Changes

- [`af996ed`](https://github.com/Ad-Astra-Computing/aer/commit/af996edec975493856b665293025ba42df15f38e) - Request identity encoding for public verification, comparison, and commitment bundle responses while continuing to reject compressed responses before reading them.

## 0.6.1

### Patch Changes

- [`76632bb`](https://github.com/Ad-Astra-Computing/aer/commit/76632bbce7cea7c01713c24332298828d2317f81) - Pin the Worker-compatible seed-form ML-DSA-65 production signing key. The previous key was never activated for issuance.

## 0.6.0

### Minor Changes

- [`3c1c3ac`](https://github.com/Ad-Astra-Computing/aer/commit/3c1c3ac3afb2e935cedb74e02119e2bdc038ae62) - Add `aer sentinel-local install`, a built-in local-poll Sentinel sensor
  that watches outbound TCP connections on the machine and classifies which
  local processes are talking to AI-provider APIs, without reading any
  process's command line, path or working directory beyond the closed-set
  evidence the server contract accepts.

  Install requires an explicit interactive confirmation or
  `--i-understand-local-monitoring`, after showing a disclosure of exactly
  what the sensor reads and what it sends upstream (destination IP/port for
  a matched connection; a closed-set label, count or hash otherwise). The
  daemon runs under systemd on Linux or launchd on macOS, backs off on a
  revoked credential or a tenant's reversible billing hold, and halts for
  good on a permanently invalid key or a deleted tenant. `aer sentinel-local
  uninstall` always removes the unit/plist, credential and local state it
  created; `--erase` additionally asks the server to delete this device's
  retained observations.
- [`e1165c2`](https://github.com/Ad-Astra-Computing/aer/commit/e1165c2aca033192e3e73db4f1b4044c44c8b497) - Verify both Ed25519 and ML-DSA-65 signatures when a bundle carries a signed
  `signature_profile` marker and its matching `integrity.pq` block. Require a
  pinned ML-DSA public key, reject a removed PQ block, and support an external
  `requirePq` policy. Existing Ed25519 bundles remain valid.
  The CLI exposes that policy with `aer verify <id> --require-pq`.

## 0.5.0

### Minor Changes

- [`e0f6e7a`](https://github.com/Ad-Astra-Computing/aer/commit/e0f6e7a0a12f734efcbe2c467b0f321e9a9d38cc) - Add `compareBundles` and a new `aer compare <a> <b>` command that checks
  whether two signed AER bundles prove the same prompts, responses and tool
  arguments and results, the same tool calls in the same order, and the same
  observed outcomes (tools used, domains contacted, files touched, processes
  spawned), without ever reading either bundle's plaintext. Both bundles are
  signature-verified before any comparison runs, and the command only ever
  reports a match when every position in both runs was actually checked: a
  commitment-key rotation partway through either run is reported instead of
  silently passing. Useful for confirming two sessions, or two runs of the
  same agent, actually did the same thing.
- [`c74dd7b`](https://github.com/Ad-Astra-Computing/aer/commit/c74dd7be3f12314a7a660b706bf2121f366363ac) - Add `aer mcp serve`, a stdio Model Context Protocol server built into the
  CLI, and `aer mcp login`, a device-flow login labelled for an AI assistant.
  Nine read-only tools (`list_agents`, `get_agent`, `list_sessions`,
  `get_session`, `list_session_events`, `get_session_hosts`, `list_findings`,
  `get_baseline`, `search_observations`) wrap the same tenant-authenticated
  REST routes the CLI already calls, with an explicit field projection per
  tool and read-path re-sanitization of every event payload, so this new
  surface never returns more than ingest would accept today. The server
  refuses to start with an admin-role key unless `--allow-admin-key`, enforces
  its own 60/min client-side rate ceiling, and requires the tenant to opt in
  server-side before any tool call succeeds.
- [`25990de`](https://github.com/Ad-Astra-Computing/aer/commit/25990deac127bfbbd04bb3807188274284022fb9) - Add `aer usage`, a new CLI command that reads `GET /v1/usage` and prints
  this tenant's plan, period and events/sessions usage against their limits
  in plain text by default, or the raw response with `--json`. `aer doctor`
  now checks the tenant's usage cap too, failing with the blocked reason and
  upgrade URL when the API currently refuses new sessions.

  `aer-auto-node`'s HTTP transport now recognizes the AER API's two
  structured usage refusals (a tenant's usage cap reached, or an agent paused
  by the tenant operator) and throws the new exported `AerRefusalError`
  instead of a generic error, with a clear plain-English message. The session
  manager backs off for the time the API gave it instead of retrying on every
  later batch, so a long-running session does not hammer the API while a
  tenant is over its cap or an agent is paused; events captured during that
  window are dropped (not queued, since the window can be long) and counted
  toward the closing report's delivery stats.

  `aer-hooks` now gives the same two refusals the same treatment: a usage cap
  or paused-agent 403 is never mistaken for the session being gone (which
  previously dropped and reopened it on every later hook invocation), and the
  hook backs off for the time the API gave it. Queued events wait for that
  retry rather than being dropped outright, but the outbox's ordinary 1,000-
  event cap still applies underneath a long wait, with the usual
  `events_dropped_budget` accounting. One clear log line covers the whole
  episode rather than one per hook invocation.

### Patch Changes

- [`ef1db85`](https://github.com/Ad-Astra-Computing/aer/commit/ef1db851464f744a465d129ec1a4807827965261) - `aer link` now offers the environments already seen on a tenant and lets you
  name a new one on a terminal, instead of always writing a silently-generated
  id to `aer.config.json`. Leaving the answer blank keeps the old behavior
  exactly.
- [`d4df7ac`](https://github.com/Ad-Astra-Computing/aer/commit/d4df7ac0d6b4e7edbf1320b21c7f92dbd0a3abfe) - Node's fetch decompresses a response by its Content-Encoding header, including Brotli, whose decoder has an out-of-bounds write that can run arbitrary code (CVE-2026-111497, fixed upstream in Node 22.23.4/24.22.1/26.12.1 but not yet available through nixpkgs). The JWKS key fetch, the usage-policy fetch, the auto-node and hooks session transports, the SDK's and emit sink's event/complete/abort calls, the CLI's link command, and every bundle/key/evidence read in the CLI's download, verify, compare, and commitments verify commands each read a response body from a server outside this process's control, so each now refuses a response whose Content-Encoding is anything other than identity before any of it is read, closing the one path bytes could reach that decoder.

## 0.4.3

### Patch Changes

- [`4ff3787`](https://github.com/Ad-Astra-Computing/aer/commit/4ff3787ded34d335ad86f3f49055538562811b4d) - Fix three gaps in the model-to-vendor mapping used for usage-metadata
  events: a bare `codex` model name with no codename resolved to
  `undefined`, one provider's harness/vendor relationship comment was lost
  in an earlier trim, and a new codename from the live model picker needed
  the same bare-form fallback an earlier one already had.

## 0.4.2

### Patch Changes

- [`4829d3d`](https://github.com/Ad-Astra-Computing/aer/commit/4829d3d438ae64c98210023360d04541b3b7a4db) - `aer doctor` now reports an end-of-session hook entry with no time budget,
  a relative `CODEX_HOME` and an Antigravity registration that records no
  tool calls, and compares an installed `aer-hook` against the aer-hooks
  0.6.0 checks bundled into this release instead of 0.5.1's.

## 0.4.1

### Patch Changes

- [`2868e47`](https://github.com/Ad-Astra-Computing/aer/commit/2868e474f718c709f47cb43314012fe3621a9473) - The README now documents `doctor --json`'s `warnings` and
  `hooks.stale_registrations` fields, the tool-shell warning, what
  `commitments verify`'s `anchor_status` field means next to `anchored`
  and `import claude-code`'s stdin input, transcript listing, exit code when
  run with no file and empty transcript refusal.

## 0.4.0

### Minor Changes

- [`f0fcbcb`](https://github.com/Ad-Astra-Computing/aer/commit/f0fcbcb177b9c08467ef070df5e6a03416f70aa2) - `aer commitments verify` no longer reports `bundle_signature.anchored: true`
  from the bundle's own `integrity.anchored` flag. That flag is outside the
  signed hash, so a bundle edited to claim anchoring printed as anchored with
  no transparency-log evidence at all. `anchored` is now true only when an
  anchor was verified, which this command does not do, and the new
  `anchor_status` field shows `claimed` or `none`, the same way `aer verify`
  reports it.
- [`f0fcbcb`](https://github.com/Ad-Astra-Computing/aer/commit/f0fcbcb177b9c08467ef070df5e6a03416f70aa2) - `aer doctor` now warns when it runs inside a Claude Code tool shell
  (`CLAUDECODE=1` or `CLAUDE_CODE_ENTRYPOINT` set) in a project that uses the
  Node collector, because the collector stays off there and the program would
  record nothing. The warning names `AER_RECORD_IN_AGENT_SHELL=1`, the opt-in.
  It does not fail the check. `doctor --json` carries it in a new `warnings`
  list.
- [`f0fcbcb`](https://github.com/Ad-Astra-Computing/aer/commit/f0fcbcb177b9c08467ef070df5e6a03416f70aa2) - `aer smoke` now checks with the API that its workload produced a completed
  session for your agent, and exits 1 when nothing was recorded, instead of
  reporting success whenever the workload itself exited 0. It also hands the
  collector the same key `aer doctor` checked (`AER_API_KEY`, then
  `AER_TENANT_API_KEY`), so a project set up with only `AER_TENANT_API_KEY`
  records instead of silently sending nothing, and its workload's subprocess
  now shows up in the record. `aer smoke` records even when run from an AI
  coding agent's tool shell, since running it is an explicit request to record.

### Patch Changes

- [`f0fcbcb`](https://github.com/Ad-Astra-Computing/aer/commit/f0fcbcb177b9c08467ef070df5e6a03416f70aa2) - `aer audit` and `aer audit --limit N` now list the tenant audit log as the
  usage text describes, instead of exiting with "needs a subcommand".
  `aer audit list` keeps working, and an unknown subcommand is reported as a
  usage error.
- [`2fba316`](https://github.com/Ad-Astra-Computing/aer/commit/2fba31694fe8fdbf23461f479cc71a50fa2843f4) - `aer --version` now reports the real version everywhere, including the nix
  flake app, which previously printed "unknown" because it runs the built
  entry file without a package.json next to it. The version is baked into the
  bundle at build time instead of read from disk at startup.

## 0.3.0

### Minor Changes

- [`958d73b`](https://github.com/Ad-Astra-Computing/aer/commit/958d73bf42c828d6d7067bd6851d962d2d632b24) - `aer doctor` now folds in the hooks staleness report: a registration
  missing `--lifecycle v2`, an outdated installed `aer-hooks` or a
  nix-profile `aer-hook` ahead of the project install, each printed as a
  `WARN` with the exact fix command and carried under
  `hooks.stale_registrations` in `--json` output.
- [`80b8cb4`](https://github.com/Ad-Astra-Computing/aer/commit/80b8cb4f6e19f6f267f11a7d45be371fe1774af9) - Add `aer login`, `aer logout`, `aer whoami` and `aer link`. `aer login` runs
  the device authorization flow, prints a URL and a code to type, and saves the
  resulting tenant key to `~/.config/aer/credentials.json` (0700/0600, atomic,
  symlink-refusing). `aer link` writes `aer.config.json` for the current
  project from that session, with an interactive agent picker on a terminal.
  Every tenant command, including `aer import claude-code`, now falls back to
  these credentials when no environment variable or `aer.config.json` field is
  set, so a machine only needs `aer login` once and each project only needs
  `aer link` once.

### Patch Changes

- [`65e71eb`](https://github.com/Ad-Astra-Computing/aer/commit/65e71eb53a1f013a5cbc5362f458c247cfc41ab2) - `aer import claude-code` now reads model + token counts off a transcript
  assistant message through the same vendored helper aer-hooks uses for its
  live Claude Code capture, so the two paths cannot drift on what counts as
  bodies-off. No output change.
- [`80b8cb4`](https://github.com/Ad-Astra-Computing/aer/commit/80b8cb4f6e19f6f267f11a7d45be371fe1774af9) - Harden `aer login` and friends. Refuse an env or flag
  API key whose base URL came only from a cloned repo's `aer.config.json` and
  differs from the default, unless `AER_BASE_URL` confirms it. Validate the
  server's verification URL (https only, no embedded credentials) before
  printing or opening it, and open a browser on Windows without going through
  `cmd /c start`. Revoke a newly minted key if saving it fails, and revoke an
  existing key before a repeated login replaces it. Never clobber a corrupt
  credentials file: it is moved aside and refused instead. `aer logout --all`
  logs out of every stored base URL; a plain `aer logout` in the wrong
  directory now names where else you are logged in.
- [`2904eda`](https://github.com/Ad-Astra-Computing/aer/commit/2904eda3f0a27639b60394c16d6a3bfae7b536d8) - `aer import claude-code` now says what is wrong instead of printing the whole
  usage text. It names each unset variable and where to find its value, reads
  the tenant, agent and environment ids from `aer.config.json` when they are not
  in the environment, and defaults the API to https://api.aer.run. Run without a
  file, it says where Claude Code keeps transcripts and lists the newest for the
  current directory. A file with no session activity, such as
  `~/.claude/history.jsonl`, is refused before a session is created, rather than
  producing a signed record of an empty session.

## 0.2.0

### Minor Changes

- [`5d8c488`](https://github.com/Ad-Astra-Computing/aer/commit/5d8c4884b029fdc66566df9fbd36217e57de1a89) - **Breaking:** the minimum supported Node is now 22, up from 20.

  Node 20 reached end of life on 30 April 2026 and receives no further security
  fixes, so these packages no longer claim to support it. Node 22 is supported
  until 30 April 2027 and remains the floor until then. Node 24 is the current
  long-term support release and is recommended.

  With pnpm, which enforces this field, installing on Node 20 now fails rather
  than warning. With npm it warns.

### Patch Changes

- [`88331c8`](https://github.com/Ad-Astra-Computing/aer/commit/88331c834e0f663e56bcfd218c457950a3aa9945) - Build the CLI bundle for Node 22, the supported minimum, instead of Node 18.

## 0.1.6

### Patch Changes

- [`6c416e4`](https://github.com/Ad-Astra-Computing/aer/commit/6c416e4999a4f97d7ea62080b1518817f52f3516) - Answer `--version`

  Neither binary could say which version it was. That is the first question a
  support conversation asks when a record looks wrong, and the answer was
  unavailable from the machine that produced it. `aer --version`, `aer-hooks
  --version` and `aer-hook --version` now print the installed version and exit 0,
  and `-V` is accepted for both spellings people reach for.

  The version is read from the package manifest a release bumps, never restated
  in the source, so it cannot drift a release behind.

## 0.1.5

### Patch Changes

- [`b4ae8ef`](https://github.com/Ad-Astra-Computing/aer/commit/b4ae8efe0fa502cf5ad5e0529966af3cf262fa9f) - doctor: do not fail for hooks-only setups

  `aer doctor` always ran the Node auto-instrumentation checks (aer-auto-node
  installed, NODE_OPTIONS wired, aer.config.json identity), so a user who
  records through the coding-harness hooks or the SDK saw an overall FAILED for
  a collector they never chose. Those checks now run only when the Node
  collector is actually set up here; otherwise doctor reports it as an optional,
  not-configured line and passes on the live API and auth checks. A present but
  broken Node-collector setup still fails.
- [`7f9d050`](https://github.com/Ad-Astra-Computing/aer/commit/7f9d050e186fc7faf57e8b403ecda79c37df119a) - Stop recording part of a shell command line as the program that ran

  The reducer that turns a shell command into a program name split the line on
  whitespace and took the first token. That is not how a shell reads a line, and
  in several ordinary cases the token it picked was not the program:

  - `MSG="hello world" notify` recorded `world`, because the skip over the
    leading assignment stepped one whitespace token at a time and landed inside
    the quoted value. An inline credential recorded the credential.
  - `ls;cat /etc/shadow`, `ls&&curl example.com` and `ls|grep secret` recorded
    `shadow`, `example.com` and `secret`: an operator glued to a token hid the
    command boundary entirely.
  - `ls>/tmp/private-name` recorded the redirect target, and `2>/dev/null cmd`
    recorded `null`.
  - A bare URL or an scp-style target recorded its last path segment.

  The collector had a second route to the same outcome. It decided whether
  argv[0] was a whole shell line by testing it for whitespace, so
  `spawn('ls>/tmp/private-name', { shell: true })` was treated as a program path
  and reduced with `basename`.

  Both now use one quote-aware parser that honours quoting, escapes, operators
  and redirections, and answers `unknown` whenever it did not fully understand
  the line. A partial parse states something false about what ran, which is
  worse than saying nothing. The collector also reads the `shell` option rather
  than guessing from whitespace.

  These values reach a signed record, so anyone who imported a transcript or ran
  the collector over a shell command in one of these shapes has records naming
  something other than the program that ran. New records are correct; existing
  ones are not rewritten, because a signed record is not editable.

## 0.1.4

### Patch Changes

- [`d42d8c1`](https://github.com/Ad-Astra-Computing/aer/commit/d42d8c1ed5a348a1de3167e7efa511f3e4d1a9ae) - `aer sessions`, `aer agents` and the other grouped commands say which subcommand is missing instead of printing the whole usage text, and the entry-point tests now run multi-word commands through the real binary rather than only their first word.
- [`6061958`](https://github.com/Ad-Astra-Computing/aer/commit/6061958ffba371ece17ea1c384299bab70a545a1) - Generate an environment id during `aer init` and accept either name for the tenant key.

  Nothing issues an environment id and nothing registers it, so `REPLACE_WITH_ENV_ID` left the reader with a value they had no way to look up. `aer init` now writes one.

  `sessions`, `agents`, `findings`, `audit`, `aers`, `baseline`, `webhooks` and `import` read only `AER_TENANT_API_KEY`, while the collector and `aer doctor` document `AER_API_KEY`. Setting the documented name printed usage instead of authenticating. Either name now works everywhere.

## 0.1.3

### Patch Changes

- [`a8a5c01`](https://github.com/Ad-Astra-Computing/aer/commit/a8a5c019393e0a7f575ec272a304d8159d310167) - Publish an entry point that cannot decline to run. The bundle previously
  contained a guard deciding whether it was the process entry, which in a
  bin-only package could produce exactly one failure: deciding wrongly and
  exiting 0 in silence. That is what shipped in 0.1.1. The published bundle now
  starts from a wrapper that simply runs, and the guard lives only in the source
  the tests import. Covered by tests that install the packed tarball and run the
  installed binary.

## 0.1.2

### Patch Changes

- [`c34c6f9`](https://github.com/Ad-Astra-Computing/aer/commit/c34c6f98e35264a5f1da9d90f451e54ff702a104) - Run the CLI when it is invoked through its installed `bin` symlink. npm links
  `node_modules/.bin/aer` to `dist/main.js`, and Node resolves that symlink for
  `import.meta.url` but not for `process.argv[1]`, so the entry-point guard
  comparing the two verbatim was false for every installed copy. `npx
  @adastracomputing/aer <anything>` loaded, ran nothing and exited 0, printing no
  output and looking like success to a script. Both sides are now resolved, the
  way `aer-hooks` and `aer-mcp-recorder` already did it.

## 0.1.1

### Patch Changes

- [`0dc1bfd`](https://github.com/Ad-Astra-Computing/aer/commit/0dc1bfd919a421416a86d779348e9ac30f967526) - Fix `aer smoke` crashing with ERR_AMBIGUOUS_MODULE_SYNTAX, `aer init --entry`
  silently succeeding when the named script does not exist, `aer doctor` not
  accepting AER_TENANT_API_KEY, raw stack traces on `aer verify`/`aer ingest`
  HTTP errors and `aer commitments verify` accepting a signature from an
  unpinned key that `aer verify` would reject.

- [`873d85b`](https://github.com/Ad-Astra-Computing/aer/commit/873d85bb88f9c8ec5ff561d18f8be3d19e6fefe9) - `--help`/`-h` anywhere in the command line now prints usage and exits before
  any file write or network call, instead of running the command. Every
  user-supplied id interpolated into a request URL (session, AER, agent,
  webhook) is now percent-encoded as a single path segment, closing a
  path-segment injection gap. `aer commitments verify --bundle` no longer
  requires `AER_BASE_URL`: pass `--key <public-key.json>` for a fully offline
  signature check, or set `AER_BASE_URL` to fetch the key; with neither, the
  command refuses to run rather than report an unverified match. `aer ingest`
  now surfaces a sample of the gateway's per-event validation errors instead of
  only a rejected count. `aer init --session` rejects an unrecognized value
  (exit 64) instead of silently falling back to `process`, and `--dry-run`
  correctly labels a not-yet-existing file as `create` rather than
  `overwrite`. Server response text printed to the terminal is now stripped of
  control characters and capped in length.

## 0.1.0 - 2026-07-26

Initial release of the `aer` command line.

- `aer init`, `aer doctor` and `aer smoke` to wire auto-instrumentation into a
  Node project and check the integration end to end.
- `aer ingest` for JSONL event batches and `aer import claude-code` for post-hoc
  transcript import (bodies-off).
- `aer verify` for local signature verification of a published AER and
  `aer commitments verify` for offline content-commitment opening.
- Tenant operations: agents, sessions, findings, AER listing and download,
  baselines, audit log and webhook management.
