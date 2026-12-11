# AGENTS.md

For an AI coding agent. Most of you are here because someone asked you to add
AER to a project or coding harness, so those paths come first. Working on this
repository itself is at the bottom.

AER records what an agent run actually did and seals it into a signed record
anyone can verify. Adding it to a Node project takes one command and should not
require editing application code.

## If asked to record a coding harness

First identify the target. Use `aer-hooks` for Claude Code, Codex CLI and
Antigravity; use `aer init` for a Node application. For opencode, follow the
[`aer-hooks` plugin instructions](./packages/aer-hooks/README.md) instead of
installing a shell hook.

Ensure `aer-hook` is installed on a persistent `PATH`, then inspect existing
wiring with `aer-hooks status`. Obtain the tenant, agent and environment UUIDs.
Have a workspace admin sign in at `https://aer.run`, open
[Settings → API Keys](https://aer.run/settings#api-keys), enter a name for this
harness, select **write**, open **Bind this key to an identity**, choose the
target agent, choose an expiry and select **Mint key**. Key creation may require
recent authentication. Copy the one-time key into the owner-only env file;
it will not be shown again. `aer login` may mint a personal CLI credential,
but it does not provision the hook key; hooks never read the CLI credential
store, and you must not read or reuse it on the owner's behalf. If no separate
hook key is available, report that recording is inactive and stop the setup
before claiming success.

Put `AER_API_KEY`, `AER_TENANT_ID`, `AER_AGENT_ID` and `AER_ENV_ID` in an
owner-only file (mode `0600`). Never put the key in a repository, shell profile,
command argument or printed output. For Codex, install and check the registration
as follows; replace `codex` with `claude-code` or `antigravity` for those harnesses:

```sh
aer-hooks install codex --env-file "$HOME/.config/aer/hooks.env"
aer-hooks status
```

Check that the env file contains a nonempty hook key without printing it. In
Codex, run `/hooks` and approve the AER entry; an untrusted hook is skipped.
Start a fresh harness session after approval, make a benign tool call, end the
session and confirm its record appears in AER. Do not call recording active
until that canary appears. Installing hooks cannot reconstruct earlier activity;
a wiring check alone does not prove capture. Recheck `/hooks` after reinstalling
or upgrading the hook, because Codex trusts the exact registered command.

## Adding AER to a project

Run this from the project root:

```sh
npx @adastracomputing/aer init --yes --json
```

On Nix, without npm:

```sh
nix run github:Ad-Astra-Computing/aer#aer -- init --yes --json
```

It detects the package manager, the entrypoints and any known agent SDKs, wires
the collector into the run scripts and writes four files:

| File | What it is |
| --- | --- |
| `aer.config.json` | Non-secret identity: tenant, agent and environment |
| `.env.example` | The variables to set, with placeholders |
| `aer.integration.json` | Machine-readable record of what changed |
| `AER_INTEGRATION.md` | The same thing for a human reader |

It also appends a short AER section to the project's own `AGENTS.md`, creating
it if absent, so the next agent knows the collector is there. Existing content
is preserved and re-running does not duplicate it.

Instrumentation loads before the program, so no application code changes:

```json
"start": "NODE_OPTIONS=\"--import @adastracomputing/aer-auto-node/register\" node agent.js"
```

## Read the manifest, do not re-derive it

`aer.integration.json` is the source of truth for what the integration did:

```json
{
  "schema": "aer.integration.v1",
  "entrypoints": ["start"],
  "instrumentation": { "register": "@adastracomputing/aer-auto-node/register",
                       "session_strategy": "process" },
  "env_required": ["AER_API_KEY"],
  "verify_command": "npx @adastracomputing/aer doctor"
}
```

Use `--dry-run --json` to see the plan without touching anything. Do that first
when proposing a change for a human to approve.

## Confirm it, do not assume it

```sh
npx @adastracomputing/aer doctor --json
```

`doctor` exits non-zero when anything is wrong, so it is safe to gate on, and
each check reports separately. Do not report success until it exits zero. To
prove the whole path end to end, including that a record comes out:

```sh
npx @adastracomputing/aer smoke
```

## What you need from a person

An AER account, from [aer.run](https://aer.run). Either the person runs
`npx @adastracomputing/aer login` once on their own machine and
`npx @adastracomputing/aer link` once in the project, or they hand you
`AER_API_KEY`. Never write a key into a tracked file, a commit, a log line or
a chat message you print back; do not read `~/.config/aer/credentials.json`
or any other credential store on the person's behalf.

Every `aer` subcommand resolves that key in a fixed order: `AER_API_KEY`
(or `AER_TENANT_API_KEY`) first, then `aer.config.json` for a base URL, then
the credentials `aer login` stored on disk. No command takes the key as a
flag. An environment key always wins over a stored login. The collector
(`aer-auto-node`) and the harness hooks (`aer-hooks`) never consult a stored
login. The collector reads `AER_API_KEY` from its own process; the hooks
read it from the harness environment or, preferably, from the file named by
`--env-file` (next section).

Verifying a record needs no account and no network:
`@adastracomputing/aer-verify` checks the hash, the signature and the
transparency-log evidence locally.

## Working in someone else's repository

If you are a coding agent operating inside a repository that already has AER
wired in through `aer-hooks` (Claude Code, Codex CLI, Antigravity), do not export
`AER_API_KEY` or the other `AER_*` identity variables in a shell you start:
the harness passes its environment to every command it runs, so an exported
key would reach unrelated commands too, not only the hook. Credentials for
hooks belong in an owner-only file (`aer-hooks install <harness> --env-file
<path>`), never a shell profile.

To check that an existing integration still works, run `npx
@adastracomputing/aer doctor`; it exits non-zero and names each problem, so
do not report an integration healthy without a zero exit. A zero exit does
not mean every hook registration is current: a stale one (an end-of-session
entry with no time budget, a relative `CODEX_HOME`, an Antigravity
registration recording no tool calls, an outdated `aer-hooks` release) is a
warning, not a failing check, so read the warnings too.

## Choosing a package

| You want to | Use |
| --- | --- |
| Instrument a Node agent with no code changes | `aer-auto-node`, through `aer init` |
| Emit events from your own code | `aer-sdk-ts`, or `aer_sdk` for Python |
| Record MCP tool activity without touching the harness | `aer-mcp-recorder` |
| Record Claude Code, Codex CLI, opencode or Antigravity | `aer-hooks` |
| Let only attested agents reach your MCP server | `aer-mcp-guard` |
| Check attestation tokens at your own API | `aer-resource-node` |
| Verify a signed record | `aer-verify` |

## Mistakes to avoid

Do not add manual `emit()` calls alongside `aer-auto-node`. It records tool
calls, model calls and egress on its own, and hand-written events duplicate.

Do not put prompts, tool arguments, tool results or file contents into events.
AER is bodies-off: the server strips unknown payload keys at ingest, so the data
is dropped rather than stored. See [bodies-off](./docs/concepts/bodies-off.md).

Do not pin an exact version unless asked. These packages move together.

## Working on this repository

Everything above is about using AER. This section is for changing it.

Nix is the toolchain. `nix develop` gives Node, pnpm, Python and pytest. Do not
install tools globally; add them to the flake devShell.

```sh
pnpm install --frozen-lockfile
pnpm -r build && pnpm -r typecheck && pnpm -r test
nix flake check --all-systems
```

Write the failing test first. Any change to a published package needs a
changeset (`pnpm changeset`), or it never ships.

Tests never build: they read `dist` and fail when it is missing or older than
its sources, so build first. Packages are published only by `release.yml`. A
hand `pnpm publish` ships without provenance and without the test gate.

Before a release pull request merges, `pnpm matrix` must pass: it installs the
packed tarballs into a throwaway directory and drives every package as a
customer would. Before `pnpm promote`, run it again with
`--source registry --tag next --upgrade-from latest`. See
[CONTRIBUTING.md](./CONTRIBUTING.md).

These invariants hold everywhere and breaking one is a defect, not a tradeoff:

- **Bodies-off.** Never record prompts, model output, tool arguments, tool
  results or file contents. A command becomes its executable name, a URL its
  host.
- **The verifier stays dependency-free and offline.** Someone must be able to
  check a record without trusting or reaching us.
- **Fail closed.** Admission control and token verification deny when they
  cannot decide. An unreachable JWKS is a denial.
- **The Python SDK is stdlib-only** and is not published to PyPI.
- **ESM only, Node 22 or newer**, and every library ships its own types.

Treat all external input and model output as hostile until validated. No secret
enters the repository, a commit, a log line or a test fixture. Pin every
third-party action to a full commit SHA.
