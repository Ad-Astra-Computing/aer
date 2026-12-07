# @adastracomputing/aer-auto-node

Auto-instrumentation for Node agents. Drop it in and AER records what your
agent is actually doing (network calls, LLM turns, tool/function calls, processes,
dependencies) with **zero manual `emit()`**. Events stream to AER live while the
agent runs; completion seals them into a signed record.

What you get: a `register` bootstrap that patches `fetch`, `node:http(s)` and
`node:child_process`; semantic adapters for OpenAI, Anthropic and the Vercel AI
SDK; a dependency snapshot and a signed coverage report; and three session
strategies (`process`, `task`, `server`) plus `withAerSession` for explicit
scoping. The fastest way in is the `register` hook shown below.

ESM only: use `import`, not `require`. Requires Node 22 or newer. `aer init`
installs it for you; to install it yourself instead:
`npm install @adastracomputing/aer-auto-node`.

Moving from an earlier release? See [Upgrading](https://github.com/Ad-Astra-Computing/aer/blob/main/docs/upgrading.md#aer-auto-node).

## Use

```bash
node --import @adastracomputing/aer-auto-node/register your-agent.js
# or
NODE_OPTIONS="--import @adastracomputing/aer-auto-node/register" your-start-command
```

Configuration: non-secret identity lives in `aer.config.json`; the only secret,
`AER_API_KEY`, comes from the environment.

```jsonc
// aer.config.json
{
  "schema": "aer.config.v1",
  "tenant_id": "…",
  "agent_id": "…",
  "env_id": "…",
  "base_url": "https://api.aer.run"
}
```

```bash
export AER_API_KEY=…          # the only secret env var (AER_TENANT_API_KEY also works)
# optional CI overrides: AER_TENANT_ID / AER_AGENT_ID / AER_ENV_ID / AER_BASE_URL
```

## Principal (who the run is for)

Attach the identity a run acts on behalf of, so a record answers "which user or
service did this". It is optional and signed into the record, so keep the id
opaque (an IdP subject or employee id, never an email).

```bash
export AER_PRINCIPAL_ID=emp-77        # opaque, required to set a principal
export AER_PRINCIPAL_KIND=user        # user | service | ci (defaults to user)
export AER_PRINCIPAL_DISPLAY="Grace H." # optional short label for feeds
```

You can also set `principal` in `aer.config.json`, or pass one per task to
`withAerSession({ principal: { id, kind, display } })`, which overrides the
process-wide value for that session only.

## Content commitments (optional)

When you set a commitment key, the collector commits to the LLM request and
response it observes at the trust boundary and signs those commitments into the
record. Each commitment is a one-way HMAC tag computed under your key: AER holds
neither the key nor the plaintext, so it can neither open nor brute-force a tag.
Later you can prove offline, from your key and your retained plaintext, that a
given prompt or response is exactly what the signed record committed to.

```bash
export AER_COMMITMENT_KEY=…    # >=32 bytes; a 64-hex string is the recommended form
```

Provide the key as 64 hex characters (recommended), or base64 / base64url of at
least 32 bytes. Prefer 64-hex to avoid any ambiguity: a base64 string that
happens to be all hex characters with an even length is read as hex. Without a
key the collector emits no commitments; there is deliberately no bare-hash
fallback, which would be a low-entropy oracle.

The tags cover the canonicalized request (`prompt_canon_tag`, so the same logical
prompt to OpenAI or Anthropic yields the same tag), the assembled response text
(`response_tag`, streaming or not), the full canonicalized request body including
sampling parameters (`wire_canon_tag`) and each tool call's arguments and the
tool results fed back in (`tool_args_tag` / `tool_result_tags`). Every tag carries
a non-secret `kid` identifying which key produced it, so keys can rotate. The
`./commitment` subpath export exposes the canonicalization and tagging primitives
for independent verification. The whole path is best-effort and fail-open: a fault
degrades to a name-only event and never breaks the host SDK call.

A `tool_args_tag` is always computed over the tool name the model returned,
even when the record shows `(unrecordable tool name)` in its place (see
*Semantic LLM/tool capture*). Such a tag still commits to what the model
actually sent, but it cannot be opened from the record's `tool` value: open
it from your retained plaintext, the real name and its arguments.

## Safety

- **Kill switch**: `AER_DISABLE=1` installs nothing. No patches, no session, no
  config reads beyond env.
- **Off inside an agent's tool shell**: Claude Code exports its own environment,
  `AER_*` credentials included, into every command it runs. A Node process started
  there (a test, a build script, your app run by the agent) would otherwise record
  into the agent's account. When `CLAUDECODE=1` or `CLAUDE_CODE_ENTRYPOINT` is set,
  the collector does not start and prints one line saying so. Set
  `AER_RECORD_IN_AGENT_SHELL=1` to record such a process on purpose.
- **Never throws into the host**: capture failures are swallowed and counted.
- **Lazy**: the session opens on the first captured event, never for a plain
  script that does nothing instrumentable.
- **Metadata-only defaults**: no request/response bodies, no headers; URLs are
  reduced to their host and process commands to the executable name.

## Semantic LLM/tool capture

SDK adapters (enabled automatically when the SDK is detected) emit `llm.requested`,
`llm.completed` and `tool.selected` from **structured metadata only**: model,
token usage, stop/finish reason and tool **names**. Never prompts, model text, or
tool arguments.

- **OpenAI** (`openai`): `chat.completions.create`
- **Anthropic** (`@anthropic-ai/sdk`): `messages.create`
- **Vercel AI SDK** (`ai`): every call a model makes through `generateText`,
  `streamText`, `generateObject`, `streamObject` or a tool loop, recorded at
  the provider layer (see below). Named imports such as
  `import { generateText } from 'ai'` are covered.

All three are covered for non-streaming calls, streaming token counts and
streaming tool names. The capture mechanism differs by SDK:

| SDK | Mechanism |
|----------|-----------|
| OpenAI (`openai`) | in-band chunk tap (`stream_options.include_usage` for tokens) |
| Anthropic (`@anthropic-ai/sdk`) | in-band chunk tap (message-stream events) |
| Vercel AI SDK (`ai`) | the provider model's `doGenerate` and `doStream`, in `@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/mistral` and `@ai-sdk/groq` |

Every field captured is metadata: model, token counts, finish/stop reason and tool
**names**. Prompts, generated text, content deltas, tool arguments and request
bodies are never captured, on any provider, streaming or not.

### Streaming

For **OpenAI** and **Anthropic** streaming calls the adapter taps the response
stream **in place**: it shadows the stream's async iterator, so as your code
drains it we fold each chunk's structured metadata (token usage, finish/stop
reason, tool **names**) and emit `llm.completed` when the stream ends. It never
reads chunk text, content deltas or tool arguments. The completion carries
`streaming: true`, `duration_ms` and `usage_observed` (`false` when the provider
sent no token usage, for example OpenAI without `stream_options.include_usage`;
`stop_reason` and tool names may still be present). The tap never pulls ahead of
your code, never changes backpressure and preserves the stream object's identity
and methods. A stream you never consume yields only `llm.requested`.

The **Vercel AI SDK**'s own module cannot be patched (its namespace is sealed),
so the collector records one layer down, where each real model call happens:
the provider model's `doGenerate` and `doStream`. One step of a tool loop is one
call and one `llm.completed`. A streamed call hands the SDK a pass-through
stream that reads the finish part's token counts and finish reason and each
tool call's **name** as your code reads the stream, and records the call when
the stream ends. It pulls from the provider only when your code pulls, and
never reads text deltas or tool inputs. A stream that fails or is aborted is
recorded as `ok: false`. A stream your code stops reading early (a `break` out
of the loop, or cancelling it) is recorded as `ok: true` with what was seen up
to that point, usually no token counts. As with OpenAI and Anthropic, a stream
you never read yields only `llm.requested`, and its tokens never count toward a
usage policy's budget. A provider package not in the list above (for example
`@ai-sdk/openai-compatible`) is not instrumented: its requests are still
recorded by host, and the closing report marks the Vercel adapter
`unverifiable` rather than claiming no model traffic happened.

The **final `collector.report`** carries an `adapter_activity` summary so you can
see SDK-level activity at a glance without scanning the event firehose. It is
keyed by provider and only lists adapters that actually ran:

```json
"adapter_activity": {
  "openai":    { "calls": 42, "ok": 41, "error": 1, "tool_selections": 7 },
  "anthropic": { "calls": 5,  "ok": 5,  "error": 0, "tool_selections": 2 }
}
```

`calls` counts recognized SDK calls, `ok` / `error` count completions by outcome
and `tool_selections` counts tool calls observed in responses. Counts are
metadata only.

When a batch of events cannot be delivered (the AER API refused it, failed or
did not answer within 10 seconds), the collector drops it rather than retrying
without end, and counts its events. The final `collector.report` then carries
`events_dropped_budget`, the number of events the collector could not confirm,
so the record says it is short instead of looking complete. A batch that timed
out may still have arrived, so the count is an upper bound. The field is
absent when every batch arrived.

Two of the AER API's refusals are not treated like an ordinary failure. When
the tenant's usage cap has been reached, or this agent is paused by the
tenant operator, the API answers with a structured 403 and the collector
throws `AerRefusalError` (exported from this package) instead of a generic
`Error`, carrying `kind` (`'usage_limit_reached'` or `'agent_paused'`) and
`recheckAfterSeconds`, plus a clear, plain-English `message`, never a raw
JSON dump. A refusal while opening a session ends it the way any open
failure does; a refusal while sending events sets a cooldown instead of
retrying on every later batch: nothing more is sent to the API until
`recheckAfterSeconds` has passed, with one clear line logged for the whole
episode rather than one per dropped batch. Events dropped during the
cooldown still count toward `events_dropped_budget`. Once the cooldown
elapses the collector tries again as normal, so the tenant's own cap or
pause state is respected without the collector hammering the API or going
silent for good.

A tool name comes from the model, so it is recorded only when the record can
keep it: a string of at most 200 UTF-16 code units with no control characters.
The AER API accepts names up to 512, but a longer name would break the
commitment the record keeps for that call's tool arguments. Any other name is
recorded as `(unrecordable tool name)` and counted in that provider's
`tool_names_replaced`, which appears only when it is not zero. The call itself
is still recorded.

## Known limitation

Patch-based capture observes **`globalThis.fetch`** (the common case) and
**default-import property access** for `node:http(s)` / `node:child_process`
(`import cp from 'node:child_process'; cp.spawn(...)`). A **named import**
(`import { spawn } from 'node:child_process'`) binds to the original function
before the patch applies and is not captured; use
default-import property access (`cp.spawn(...)`) or `globalThis.fetch` so the
patched function is resolved at call time.

The synchronous forms `spawnSync`, `execSync` and `execFileSync` are captured the
same way as their asynchronous counterparts: a `process.exec` event before the
call and a `process.exit` event with the exit code after it, including when the
call throws.

`exec` and `execFile` are the one exception to "not captured": Node's own `exec()`
implementation calls the shared, patched `execFile` property internally regardless
of which import style the caller used, so a named-import `exec` (or
`promisify(exec)`) is still observed. In every case, for every import style, the
recorded `process.exec` event carries only the executable's basename and a
redacted argument count. The full command line, its arguments and any inline
`VAR=value` prefix are never recorded.

`node:fs` is not instrumented at all. No file read, write, rename or delete
produces an event of any kind, so a session's event trail is not a record of file
activity.

## Session strategies

Set `session.strategy` in `aer.config.json`:

- **`process`** (default): one process is one session. Opens on the first captured
  event, completes on clean exit. Right for CLI and one-shot agents.
- **`task`**: a fresh session per `withAerSession(...)` task. Activity outside a
  task falls back to a process session (or is dropped with
  `session.requireTask: true`).
- **`server`**: long-running apps get **no implicit session**. Wrap each agent run
  in `withAerSession(...)`; anything outside is not recorded.

```ts
import { withAerSession } from '@adastracomputing/aer-auto-node';

app.post('/run', async (req, res) => {
  const result = await withAerSession({ agentId: 'support-bot' }, async () => {
    return runAgent(req.body);   // all fetch/LLM/tool/process activity in here
  });                            // is captured into ONE session, completed on return
  res.json(result);
});
```

## Attestation injection (admission control)

For a protected resource that only admits AER-registered agents, list
it under `protected_resources`. The collector then attaches a short-lived
`X-AER-Attestation` token (minted for the running session + that audience) to
matching outbound requests. An agent that doesn't run the collector sends no
token and is denied by the resource's verifier (`@adastracomputing/aer-resource-node`).

```jsonc
// aer.config.json
{
  "protected_resources": [
    { "host": "mcp.internal", "audience": "mcp://internal-tools" },
    { "host": ".corp.example", "audience": "https://corp.example" }, // leading dot = subdomain suffix
    {
      "host": "payments.internal",
      "audience": "https://payments.internal",
      "scopes": ["payments:read"],
      "enforcement": "block",
      "on_unavailable": "fail_closed",
      "dpop": true
    }
  ]
}
```

`scopes` narrows what the minted token can do (empty means audience-only, and
in `block`/`report` mode a token missing any listed scope is treated as no
valid attestation). `enforcement` stages a resource from `off` (mint and
attach a token, never deny; the default) through `report` to `block` (deny
the request outright when no valid token can be attached). `on_unavailable`
governs `block` mode when minting itself fails because the AER API is down:
`fail_closed` (the default) denies the request, `fail_open` lets it through
and records that it did. `dpop` binds the minted token to a per-session
Ed25519 key: the resource verifier gets `cnf.jkt` at mint and every request
to that host carries an RFC 9449 proof signed by the same key, so a stolen
token cannot be replayed from another client. The resource must also require
DPoP for this to have any effect; `@adastracomputing/aer-resource-node` and
`@adastracomputing/aer-mcp-guard` both support that on their side with
`requireDpop`.

- **HTTPS only.** Tokens are never injected over plain `http://`, and never to a
  host that isn't listed (third-party LLM APIs are untouched unless you add them).
  This also means `enforcement: block` is a no-op for a plain-`http://` resource:
  since no token can ever be attached, the request is sent whether it would have
  been blocked or not, and the actual denial has to come from the resource
  server rejecting the missing token. List a protected resource over `https://`
  if you need `block` to have any effect client-side.
- **Never overwrites** a caller-supplied `X-AER-Attestation` header.
- **No cross-origin leak.** A bearer-style header must not follow a redirect to a
  different origin. On an injected `fetch`, redirects are followed by the
  collector: the token is re-attached only when the next hop maps to the **same
  audience**, and stripped otherwise (capped at 20 hops; `redirect: 'manual'`/
  `'error'` are respected). The `host(s)` patch never follows redirects.
- **`fetch`** is fully covered: the patched call awaits the token before sending.
- **`node:http(s)`** is synchronous and can't await, so it injects a **cached**
  token and warms the cache in the background. The very first request to a
  protected host on a cold cache may go without a token (fail-closed, retry
  succeeds); the collector prewarms the cache at startup for the `process`
  strategy to avoid this. `fetch` has no such window.
- Coverage counters (`injected` / `cache_miss` / `warm_failed` /
  `redirect_cross_origin_stripped` / `redirect_manual_fallback`) ride in the
  final `collector.report`, useful when a redirected resource intermittently
  rejects attestation.

`withAerSession` uses `AsyncLocalStorage`, so concurrent requests get isolated
sessions across `await`s. It completes the session when the body resolves and
aborts it if the body throws.

## Usage policies

When an operator has set a usage policy for the agent (via the control plane), the
collector enforces it on LLM calls made through the supported SDKs and provider
packages listed above. Calls through an uninstrumented provider are not governed
by this policy. When an API key and an agent id
are configured, it fetches that agent's policy as soon as the collector starts.
A session for any other agent (`withAerSession({ agentId })`) fetches its
agent's policy when the first such session starts. The answer is kept per
agent for the whole process and shared by every session; each session still
counts its own calls and tokens.
An environment-scoped policy governs only sessions whose configured or
`withAerSession` environment id matches its scope. A session without an
environment id does not apply an environment-scoped policy.

To require a governing policy before supported Node SDK calls are sent, set
`AER_REQUIRE_USAGE_POLICY=1` (or `"require_usage_policy": true` in
`aer.config.json`). The environment variable takes precedence. This explicit
local setting defaults to false. With it enabled, OpenAI, Anthropic, and Vercel
provider calls are refused with `AerPolicyError` and rule
`policy_unavailable` if the first fetch returns 404, fails, returns an invalid
policy, or reaches the 3-second startup bound. It also refuses a policy in
`off` mode or with an environment scope that does not match the session identity.
A subsequent call remains refused until a governing policy is applied to that
session (or a new session starts with one).
This setting only gates instrumented SDK calls inside an AER session; other
applications and requests are unaffected. It is a local cost-control guard,
not a boundary against code that removes or bypasses the collector.

Each session keeps the policy it started with. A session started more than 5
minutes after the last fetch for its agent starts a refresh and uses the
previous answer until the refresh arrives; sessions after it get the new one.
With the default process strategy there is one session per process, so a
changed policy takes effect when the process next starts. With the task and
server strategies it takes effect in sessions that start after the refresh.
A policy can allow or deny models by case-insensitive glob (`gpt-*`, `*-vision`) and cap the calls
and tokens per session. It runs in one of three modes:

- **off**: no enforcement.
- **report**: the collector emits a `policy.violation` event and lets the call
  proceed. Use this to measure what a policy would catch before you turn it on.
- **block**: the collector throws `AerPolicyError` before the SDK call happens, so
  the offending call is never sent. Your own `try/catch` around the LLM call sees
  it. Token budgets are the one exception: tokens are known only after a response,
  so the response that crosses the budget is reported after the fact. Once
  observed usage exceeds the budget, later calls in that session are refused.
  Calls without provider token usage cannot be counted toward this budget.

When a policy is in effect the collector records one `policy.applied` event so the
signed record shows which policy governed the run, and a `policy.violation` event
per breach. Policy events carry the model name and counts only, never prompts or
content, consistent with the metadata-only rule.

The fetch is best-effort and time-bound (3 seconds). A 404 means the agent has
no policy, and that answer is kept like any other. Anything else that is not a
policy (a network error, a timeout, another status, a body that cannot be read)
is not an answer, and the collector tries again after 30 seconds:

- **No answer yet.** By default, when the first fetch for an agent fails,
  sessions run ungoverned (fail-open) until a later fetch succeeds. With
  `require_usage_policy` enabled, supported SDK calls are refused until a
  governing policy is available in a new session.
- **An earlier answer.** When a refresh fails, the last policy fetched keeps
  governing new sessions. Once it is more than 5 minutes old and the latest
  refresh has failed, a new session applies `on_unavailable` as the policy
  says: with `fail_closed` in block mode, every LLM call in that session is
  refused with `AerPolicyError` and rule `policy_unavailable`; with `fail_open`,
  or in report mode, the last policy goes on governing as before.

**Latency.** The only call that can wait is one made while the process's first
fetch for its agent is still in flight: in practice a call made in the first
moments after the process starts, or the first calls of a session for an agent
the process has not fetched yet. It waits until that fetch answers, and
never later than 3 seconds after the fetch started; after that it goes ahead
ungoverned by default, or is refused when `require_usage_policy` is enabled.
Until the answer arrives its mode is not known, so this applies
whatever the policy turns out to be, or when there is none. Once any answer
has arrived, no call waits, in any mode. On the Vercel AI SDK the call waits
before it reaches the provider package. On OpenAI and Anthropic it waits inside
the SDK's own request preparation, so the promise you get back is still the
SDK's own; an SDK build without that hook is not held, and such a racing call
is not governed by default. With `require_usage_policy` enabled, the collector
refuses that unpatchable startup call before dispatch.

Requests the collector itself makes to the AER API are abandoned after
10 seconds each, so an API that accepts connections and never answers never
blocks your process's exit. It can delay it by up to about 30 seconds: at exit
the collector sends the last batch of events, the closing report and the
completion one after another, and each can take the full 10 seconds.

```ts
import { AerPolicyError } from '@adastracomputing/aer-auto-node';

try {
  await client.chat.completions.create({ model: 'gpt-4o', messages });
} catch (err) {
  if (err instanceof AerPolicyError) {
    // blocked by usage policy: err.rule, err.model, err.limit, err.observed
  } else {
    throw err;
  }
}
```

**Limits of enforcement.** This enforcement is best-effort and bypassable by anyone who
removes the collector. It stops runaway and misconfigured agents, not a hostile
operator. The strong path is attestation scopes at a protected LLM gateway (see
<em>Attestation injection</em> above), where the model access is gated by a signed
token the resource verifies, not by client-side code the caller controls.

## Programmatic API (advanced)

```ts
import { captureEvent, getActiveSession } from '@adastracomputing/aer-auto-node';

// Manual escape hatch for things the auto-capture can't see:
captureEvent({ event_type: 'tool.completed', payload: { tool: 'my_tool', ok: true } });
```

Auto-capture is the norm; reach for `captureEvent` only as an escape hatch.
