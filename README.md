<div align="center">

<img src="assets/yagami.png" alt="yagami" width="330" />

# yagami

**Your signed-in coding-agent CLIs, driven from your own app with zero config.**<br>
*Claude Code, Codex, OpenCode, Gemini CLI, Antigravity and any ACP agent — through Anthropic- and OpenAI-shaped calls, on your own subscriptions, with no API key.*

</div>

---

yagami does the T3-Code trick, generalized: it drives the coding-agent CLIs you already installed and logged into — Claude Code through the Agent SDK (`pathToClaudeCodeExecutable`), Codex through `codex exec`, and OpenCode, Gemini CLI, Copilot, Cursor, Qwen Code, Kimi, Goose and the rest of the [ACP registry](https://agentclientprotocol.com) through the Agent Client Protocol. No API keys from any vendor, no separate auth — each spawned engine uses the same login your terminal sessions do.

It is a library for an app running on the machine with the signed-in CLIs: `new Yagami()` finds them itself. There is no server, no URL, no key and nothing to configure. (Up to 0.18 yagami also had an HTTP server mode; it was removed in 0.19.)

> **Personal use only.** This exists so *you* can drive *your own tools* with *your own subscriptions*. Offering subscription-backed access to other people is against every one of these vendors' terms.

## Install

```sh
bun add @justin06lee/yagami
```

The package also ships a small `yagami` command for checking the machine: `yagami doctor` (which harnesses are installed and signed in) and `yagami models`. `make` in this repo builds it and links it into `~/.local/bin`.

## Usage

```ts
import { Yagami } from "@justin06lee/yagami";

const yagami = new Yagami(); // that's it — hooks straight into the host's CLIs

// Anthropic SDK shape:
const msg = await yagami.messages.create({ messages: [{ role: "user", content: "hello" }] });
for await (const ev of yagami.messages.create({ messages: [...], stream: true })) { /* Anthropic stream events */ }

// OpenAI SDK shape, same engine:
const completion = await yagami.chat.completions.create({ messages: [{ role: "user", content: "hello" }] });
for await (const chunk of yagami.chat.completions.create({ messages: [...], stream: true })) { /* chat chunks */ }

// Models across every installed harness:
const { data } = await yagami.models.list();
```

Options are for overrides only (`new Yagami({ defaultModel: "sonnet" })`, `{ defaultProvider: "codex" }`, `{ syncHostConfig: false }`, …); the zero-argument form is the intended use. For lower-level control the engine underneath is `yagami.engine` (a `YagamiEngine` — `complete()` returns cost/session/provider metadata, `stream()` returns raw SSE events), and you can hand-pick providers instead of auto-detecting:

```ts
import { YagamiEngine, ClaudeProvider, AcpProvider } from "@justin06lee/yagami";

const engine = new YagamiEngine({
  providers: [new ClaudeProvider(), new AcpProvider({ id: "gemini", label: "Gemini", command: "gemini", args: ["--acp"] })],
});
const { response, costUsd } = await engine.complete({ messages: [{ role: "user", content: "hello" }] });
```

Every provider implements one small `Provider` contract (`run(turn)` → normalized `session`/`text`/`thinking`/`done` events, plus `listModels()` and `version()`, and optionally `status()` for sign-in state and `limits()` for plan usage), so adding a harness that isn't ACP-capable is one file. Failures are typed: `AuthRequiredError` (carries the login command), `ProviderNotInstalledError` (carries the install hint), `UsageLimitError` (a used-up plan, with `resetsAt` when the harness says), `ProviderError` (with the upstream HTTP `status` when the harness says). `Yagami` and `YagamiEngine` turns reject with an `ApiError` (the HTTP `status` and `type`) whose `cause` is that typed failure, so check `err.cause instanceof AuthRequiredError`. Every CLI yagami starts is ended with everything it started in turn — a launcher that re-executes itself, an npm shim, an agent's MCP servers — and nothing is left waiting on an agent that never answers: an ACP handshake has 30 seconds, a model-list or version probe 20, and a turn aborted before its session exists closes the agent. A consumer that stops reading a turn early ends its process too.

### Web search and fetch

`messages.create` accepts Anthropic's **server tools**, so a turn can go look something up before it answers:

```ts
await yagami.messages.create({
  model: "sonnet",
  tools: [{ type: "web_search_20260209", name: "web_search" }],
  messages: [{ role: "user", content: "What is the current stable Rust version?" }],
});
```

Server tools run *inside* the engine: they map onto the CLI's own `WebSearch` and `WebFetch`, and the results are folded into the reply. A turn still never returns a `tool_use` block for you to execute. Every dated variant of a type works (`web_search_20250305`, `web_search_20260209`, …), `tool_choice` may be `auto` or `none`, and any other tool in the array is rejected: a custom tool would have to run on your side, and there is no round trip here to run it on. Only the claude provider serves them; asking codex or an ACP agent for them fails loudly rather than quietly answering without the lookup. `turn({ webSearch: true })` is the same thing in the one-call form.

### MCP servers

`messages.create` also accepts Anthropic's **MCP connector**: declare the servers in `mcp_servers`, enable them with `mcp_toolset` entries in `tools`, and the engine connects to them for the turn. The model calls their tools as it works, and the activity comes back as `mcp_tool_use` / `mcp_tool_result` content blocks, exactly as the real API does it. When streaming, each arrives whole in its own `content_block_start` event:

```ts
for await (const ev of yagami.messages.create({
  model: "opus",
  stream: true,
  mcp_servers: [{ type: "url", url: "http://127.0.0.1:52011/mcp", name: "editor" }],
  tools: [{ type: "mcp_toolset", mcp_server_name: "editor" }],
  messages: [{ role: "user", content: "What is the root node of the open scene?" }],
})) { /* content_block_start carries mcp_tool_use / mcp_tool_result blocks */ }
```

This is how a program gets tools without running a tool loop: the tools live wherever the MCP server lives (a game editor, a desktop app, a box on the LAN), the turn stays one call, and the server sees a normal MCP client. `authorization_token` becomes a bearer header, `tool_configuration.allowed_tools` and per-toolset `configs` narrow what the model may call, and `mcp_tool_use`/`mcp_tool_result` blocks echoed back in assistant history are accepted (they replay as a short trace when no cached session matches). Servers must speak streamable HTTP or SSE. The claude provider is the only one that connects them, and the turn cap rises from 1 to 64 model turns while they are connected. A request's MCP headers go to Claude Code over stdin rather than its command line when the installed `claude` is new enough to take them that way.

### Harness list, models and one-call turns

For an app that shows its user a list of AI connectors and sends chat turns through whichever one they pick, the client has a small host-facing surface on top of the SDK shapes:

```ts
import { Yagami, UsageLimitError, AuthRequiredError } from "@justin06lee/yagami";

const yagami = new Yagami();

// Every harness yagami knows, installed or not. Starts each installed CLI
// briefly to ask whether it is signed in; no model is called.
for (const h of await yagami.harnesses()) {
  // { id, label, kind, installed, signedIn?, available, account?, plan?,
  //   loginCommand, installHint, detail?, isDefault, agentOnly?, capabilities? }
  console.log(h.label, h.available ? "ready" : h.installed ? `run: ${h.loginCommand}` : `install: ${h.installHint}`);
}

// One harness's models in its own ids, the default first.
const models = await yagami.models.for("grok");   // [{ id, display_name, is_default?, context_window?, … }]

// One read-only completion turn.
const reply = await yagami.turn({
  harness: "grok",                 // omitted: the default harness
  model: models[0].id,             // omitted: the harness's own default
  system: "Answer in Korean.",
  text: "What does this announcement ask for?",
  images: [{ data: pngBase64, mediaType: "image/png" }],
  webSearch: true,                 // where the harness can; otherwise listed in reply.ignored
  effort: "high",
  onText: (delta) => process.stdout.write(delta),
  signal: controller.signal,
});
reply.text;                        // the whole reply
reply.usage;                       // { input, output, cacheRead, cacheWrite }
reply.contextWindow;               // the answering model's context size, where reported
reply.limits;                      // Claude Code: [{ window: "seven_day", utilization: 0.05, resetsAt, status }]

// Plan windows without a turn, as usage gauges draw them (percent 0–100, resets in epoch ms):
const g = await yagami.usageLimits("grok");
// { plan: "Plus", weekly: 0, resets: { weekly: 1798147318000 },
//   windows: [{ id: "seven_day", label: "Weekly", usedPercent: 0, resetsAt: 1798147318000 }], at } | null
const all = await yagami.usageLimitsAll();        // { claude: {...}, codex: {...}, … } — harnesses with none left out
const raw = await yagami.limits("claude");         // the same windows as PlanUsage (utilization 0–1, epoch seconds)
```

### Plan windows

`usageLimits(harness)` reads how much of a harness's plan is used, from the harness itself and without a model call. The result has `fiveHour` and `weekly` (percent used), `scoped` (the first other window, such as a per-model pool or a monthly allowance), `groups` (per-pool readings, as Antigravity has them), `resets` (epoch ms), `plan`, and `windows`, which lists every window reported. It is `null` when the harness reports none. A reading is reused for a minute, so polling it is cheap; `{ maxAgeMs: 0 }` reads afresh.

| Harness | Where it comes from | Windows |
|---|---|---|
| `claude` | the Agent SDK's usage request to Claude Code (what `/usage` shows); no token handling | 5-hour, weekly, per-model pools (Opus, Sonnet, model-scoped) |
| `codex` | `codex app-server`'s `account/rateLimits/read` | by duration: 5-hour, weekly, or the free plan's 30-day; extra limit buckets as pools |
| `antigravity` | `agy usage --json` | 5-hour and weekly per pool (Gemini; Claude & GPT) |
| `grok` | its ACP extension `_x.ai/account/usage` | the plan's weekly (or monthly) window |
| `muse` | `muse usage --json` | the current 5-hour-class window and weekly |
| `vibe` | its ACP extension `_account/read` | the monthly Vibe Code allowance |
| `opencode` | `opencode serve`'s own `/api/experimental/usage/limits`, on a throwaway loopback port | OpenCode Go's 5-hour, weekly and monthly, and Console budgets; nothing without an OpenCode Console sign-in |
| `kimi` | Kimi Code's quota API (`/coding/v1/usages`) with the CLI's stored token, used only while valid and never refreshed or written | 5-hour, 7-day, monthly |

Every other harness reports none. Cortex Code bills Snowflake credits with no plan window to read.

`agentOnly: true` marks a harness whose terms allow it as an agent but not as a model API (Google Antigravity, below): `turn()` and live sessions work, `messages.create` and `chat.completions` refuse it. `harnesses()` leaves `signedIn` out when a harness gives no way to tell without running a turn; `available` is "installed and not known to be signed out". `listHarnesses()` is the same list as a plain function, for a machine where nothing is installed yet and `new Yagami()` has no CLI to stand on. A `PlanLimit`'s `utilization` is a share from 0 to 1 and `resetsAt` is epoch seconds; `status: "rejected"` means that window is used up; `label` and `group` name per-model windows and pools.

`turn()` rejects with the typed failure itself rather than an `ApiError`: `UsageLimitError` when the plan is used up (`resetsAt` set when the harness says when it resets), `AuthRequiredError` (`loginCommand`), `ProviderNotInstalledError` (`installHint`), `ProviderError` for anything else the harness said (with `status` when the harness passes on the HTTP status of the API call that failed), and an `AbortError` when you abort. An ACP agent's reason is read out of the protocol error's `data`, not just its message: Grok reports a spent balance as "Internal error" with the reason underneath, and that comes back as `UsageLimitError` "grok: Grok Build usage balance exhausted (402)". A 402, or wording that says the plan, balance, credits or quota is used up, is a `UsageLimitError`; a plain 429 rate limit stays a `ProviderError` with `status: 429`, because it passes on its own and saying "out of usage" for it would be wrong. A harness you name is that harness or a failure: it never falls through to the default one. Token counts are the harness's own (all zero from a print-mode CLI, which reports none), and Claude Code's `input` leaves out what was read from or written to the prompt cache.

**Two Claude Code accounts** are two harnesses. Give the second its config directory under its own id:

```ts
const yagami = new Yagami({
  providerConfig: {
    "claude-personal": { kind: "claude", configDir: "~/.claude-personal", label: "Claude Code (personal)" },
  },
});
await yagami.turn({ harness: "claude-personal", text: "hello" });
```

`claude` itself runs as your process would run it (its own `CLAUDE_CONFIG_DIR`, or the default account). `configDir: "~/.claude"` selects the default account outright, whatever the environment says. The same entry works in `config.json` under `providers`.

### Claude models and long context

`ClaudeProvider.run()` and `AgentSession` request **1M context by default**, including startup model overrides in `options.model` and `setModel()` switches. The exported `claudeLongContextModel(model: string): string` applies the same policy for embedding bridges:

- `opus`, `sonnet`, `haiku`, `fable`, and `best` stay dynamic aliases, with `[1m]` appended. The installed CLI resolves the current version for its provider/account; Yagami does not pin today's releases.
- Versioned `claude-<family>-<version>` IDs retain their exact version, with `[1m]` appended. An existing `[1m]` suffix is unchanged. Unknown IDs, non-Claude IDs, and special modes such as `opusplan` pass through untouched; their context remains CLI-owned.
- An omitted model, empty string, or `default` explicitly selects `sonnet[1m]` in these Yagami APIs, rather than inheriting an account/settings/environment default. This avoids accidentally opting into a paid Fable default. Select a family or pinned ID explicitly to use something else.
- Unavailable long context fails; Yagami never retries an unsuffixed/shorter model. If a result reports a primary-model capacity below 1M after a 1M request, the turn fails rather than silently accepting a downgrade. Streamed output may already have arrived before this final check.

`ClaudeProvider.listModels()` still discovers every row through the SDK's live `supportedModels()` control call, including future families/versions. `resolved_model` is the CLI's live resolution, not a Yagami version table. `context_window` is accompanied by `context_window_source`: `"requested"` describes the capacity Yagami actually requests for that row, **not verified account availability**; `"observed"` describes effective capacity from a prior result for that resolved model. Unknown context is omitted, never guessed as 200K. No inference request is made just to list models.

The provider's `done.contextWindow` and `AgentSession.contextWindow` expose effective primary-model capacity from `SDKResultMessage.modelUsage[model].contextWindow`, not from the requested suffix; a subagent's smaller window is not mistaken for the primary model's. Raw SDK result messages remain available from `AgentSession`. The lower-level `claudeCodeSession()` intentionally keeps raw SDK model-selection semantics; call `claudeLongContextModel()` yourself there if desired.

### Building a UI on Claude Code

`Yagami`/`YagamiEngine` are completions-only by design (server tools aside, they never hand you a tool call to run). To build an actual coding UI — tools, permissions, plan mode, a warm session across turns — use `AgentSession`, which wraps the full Claude Code agent with the lifecycle the interactive terminal gives you for free:

```ts
import { AgentSession } from "@justin06lee/yagami";

const session = new AgentSession({
  cwd: "/path/to/project",
  parity: "terminal",          // load your CLAUDE.md, skills, hooks, .mcp.json — like the CLI
  appName: "my-app",           // reported to Claude as the client
  onPermission: async (req) => {
    // Your approve/deny UI. Policy stays here; yagami owns the state machine.
    const ok = await showDialog(req.toolName, req.input);
    return ok ? { behavior: "allow" } : { behavior: "deny", message: "user declined" };
  },
});

session.send("fix the failing test");     // process starts here and stays warm
for await (const msg of session) {        // raw SDKMessages — render however you like
  render(msg);
  if (msg.type === "result") break;
}
session.send("now add a test for the edge case");   // next turn resumes the same session
await session.interrupt();                // the CLI's Esc
await session.setModel("opus");           // the CLI's /model
await session.setPermissionMode("plan");  // shift+tab
// the CLI's /rewind: restore tracked files to their state at a user
// message's uuid (needs options: { enableFileCheckpointing: true })
await session.rewindFiles(userMessageUuid);
session.close();
```

This resolves the parts of embedding Claude Code that every host would otherwise reimplement identically — process lifecycle, session resume, interrupt, settings parity, and the permission state machine. What stays yours are the genuinely app-specific choices: rendering the `SDKMessage` stream, deciding what to auto-approve, and picking the working directory. `parity` is `"terminal"` (load user+project+local settings, matching your CLI), `"project"` (project+local only), or `"isolated"` (load nothing — reproducible, no personal config). The permission `fallback` defaults to `"deny"`, so a session is safe before the UI is wired up; `autoAllow`/`autoDeny` skip the handler for named tools. In `bypassPermissions` mode Claude Code approves every tool call without asking, so the handler isn't consulted. A session that starts in bypass with neither `onPermission` nor `permission` gets no permission callback at all, and so no SDK warning that one is being ignored.

For a lower-level handle, `claudeCodeSession(prompt, { options })` returns the raw Agent SDK `Query`.

### One session interface for every harness

Claude Code, Codex and every ACP agent implement `SessionProvider.openSession()`, so a host can drive all of them through one interface. (`AgentSession` above stays for hosts that want Claude's raw SDK messages.) Claude's session is a warm `claude` process run like your terminal (or with `parity: "isolated"`, without your settings and MCP servers). Its tool prompts reach `permissions.decide` with a `kind` (`execute`, `edit`, `read`, `fetch`, …), its AskUserQuestion questions and MCP elicitations reach `input`, and a Task subagent's text and tool calls arrive tagged `thread`. Codex and the ACP agents implement the same method: a live, warm session on the harness's own engine (`codex app-server` — what the Codex TUI runs on; a persistent ACP connection for OpenCode, Gemini, and friends), with the harness's own config, sandbox, and approval flow. Nothing is overridden unless you pass `native` overrides (or `parity: "isolated"`, which switches the user's own MCP servers, plugins and apps off for a Codex thread); approval requests are forwarded to your handler exactly as the harness's own UI would prompt.

```ts
import { createProvider, isSessionProvider } from "@justin06lee/yagami";

const codex = createProvider("codex", {}, { appName: "my-app" });
if (isSessionProvider(codex)) {
  const session = codex.openSession({
    cwd: "/path/to/project",
    permissions: {
      decide: async (req) => (await showDialog(req.tool, req.input)) ? "allow" : "deny",
    },                                    // "allow_always" answers like the TUI's "don't ask again"
    input: {
      // Codex request_user_input and MCP/ACP form or URL elicitations all
      // arrive in this provider-neutral shape. Throwing safely cancels it.
      respond: async (request) => renderInput(request),
    },
  });
  for await (const ev of session.send("fix the failing test")) {
    // normalized AgentEvents: session / turn / text / thinking / tool_call
    // (started→completed, including Codex multi-agent operations) / permission
    // / plan / done. A Codex subagent's own text and tool calls arrive too,
    // tagged `thread` with the id of the thread its spawn_agent call started
  }
  session.send("now add a test");         // same warm thread, context carries
  await session.interrupt();
  await session.close();                  // session.id resumes it later via { resume }
}
```

`ProviderSessionOptions` takes `cwd`, `model`, `resume`, `effort`, `systemPrompt` (extra instructions on top of the harness's own: appended to Claude Code's system prompt, Codex `developerInstructions`, Antigravity `_meta.antigravity.systemPrompt.append`), `permissions`, `permissionMode`, optional `input`, `mcpServers`, `onEvent` (unsolicited updates between turns such as reactive wakeups), and a `native` escape hatch (Codex: `{ sandbox, approvalPolicy, config }`; ACP: `{ mode, args }`). `mcpServers` (`{ name: { url, headers?, allowedTools? } }`, streamable HTTP) connects the session to your own tool servers on top of whatever the harness loads from its config. Codex asks before running their tools, and that ask reaches `permissions.decide` with `server` set to the MCP server's name, so a host can allow exactly its own tools. ACP agents take the servers when they advertise HTTP MCP support or their preset enables `httpMcp` (such as Google Antigravity's `agy acp`), and they don't enforce `allowedTools`. A session provider reports `sessionCapabilities` (`fork`, `mcpServers`, `nativeSystemPrompt`); when `fork` is true, `{ resume, fork: true }` branches at the tip and `{ resume, forkAt: turnId }` branches through an exact `turn` event without mutating the source conversation. ACP `usage_update` notifications stream live `context` events (`tokens`, `window`) and carry `contextTokens`/`contextWindow` on `done`. Input fields preserve labels, options, required/secret flags, primitive constraints, and URLs; omitting the handler declines safely instead of hanging a turn. ACP sessions also map `effort` onto the agent's `thought_level` option when the session's model has one; the level is checked against the model you picked, not the agent's default.

`permissionMode` (`"default" | "acceptEdits" | "plan" | "bypassPermissions"`, after Claude Code's) is one vocabulary for every harness, and `session.setPermissionMode(mode)` changes it mid-session. Omitted, each harness keeps its own configuration.

| Mode | Claude | Codex | ACP agent |
|---|---|---|---|
| `default` | the SDK's mode, switched live | `workspace-write` sandbox, asks on request | its `default`/`build`/`code`/`agent` mode when it has one |
| `acceptEdits` | the SDK's mode | `workspace-write`; edit approvals answered "allow" by yagami | its `accept-edits` mode if any; edit/delete/move requests allowed by yagami |
| `plan` | the SDK's mode | `read-only` sandbox; edit and command approvals refused | its `plan`/`read-only`/`ask` mode; edit/delete/move/execute requests refused |
| `bypassPermissions` | the SDK's mode | `danger-full-access`, approval policy `never` | its `bypass`/`yolo`/full-access mode if any; every request allowed |

Claude switches at once. Codex starts the thread in the mode and sends a later switch with the next `turn/start`, so it applies from the next turn. An ACP agent switches its own mode when it has a matching one, and yagami answers the agent's permission requests by the mode either way; requests answered by the mode still produce a `permission` event. Codex sessions stream `context` events (`tokens` is the latest request's context, `window` the model's context window, from `thread/tokenUsage/updated`) and put `contextTokens`/`contextWindow` on `done`, as Claude and ACP sessions do.

The completion-turn `run()` path stays for API-style callers; sessions are for hosts that want the real interactive agent.


## Providers

A bare model id goes to the **default provider**: the one config names (`defaultProvider`), else the first installed harness by id, alphabetically, skipping agent-only ones. No vendor is preferred, so set `defaultProvider` if bare ids should land somewhere particular. `"<provider>:<model>"` routes to another harness; a bare provider id (`"codex"`) means that harness's own default model. `yagami.models.list()` and `yagami models` list everything that's actually installed, with ids ready to paste.

| Provider | Driven through | Resume | Images | System prompt | Thinking / effort |
|---|---|---|---|---|---|
| `claude` — Claude Code | Agent SDK → your `claude` binary | yes, forking | yes (+ documents) | native | native |
| `codex` — Codex CLI | `codex exec --json` (read-only sandbox) | yes | yes | emulated | effort only |
| `opencode`, `gemini`, `antigravity`, `copilot`, `cursor`, `grok`, `kimi`, `muse`, `qwen`, `goose`, `kilo`, `cline`, `auggie`, `droid`, `kiro`, `junie`, `devin`, `vibe`, `qoder`, `codebuddy`, `poolside`, `stakpak`, `cortex`, `autohand`, `kimchi`, `minimax`, `bob`, `nova`, `vtcode`, `dirac`, `dimcode`, `deepagents`, `fast-agent`, `glm`, `corust`, `crow`, `harn`, `sigit`, `minion`, `amp`, `codex-acp`, `claude-acp` | Agent Client Protocol over stdio | if the agent supports it | if the agent supports it | emulated | `thought_level` when exposed |
| any CLI you add with `kind: "print"` | its non-interactive print mode | no | no | emulated | no |

The ACP row is the [ACP registry](https://agentclientprotocol.com/registry)'s coding agents, each launched as the registry launches it under the command its own installer puts on `PATH`: Google Antigravity (`agy acp`), Grok Build (`grok agent stdio`), Kimi Code (`kimi acp`), Muse Code (`muse acp`), Kiro (`kiro-cli acp`), Junie, Devin, Mistral Vibe (`vibe-acp`), Qoder, CodeBuddy, Poolside (`pool acp`) and the rest. A print-mode CLI gets the prompt on stdin (or as an argument) and its stdout is the reply: no sessions, no token counts, no model list. None is preset, because a print mode has no permission channel: yagami refuses every tool an ACP agent asks for, but cannot refuse a print-mode CLI anything, so whether a turn can edit files or run commands is up to the flags you give it. Freebuff is not here because it cannot be driven at all: its CLI is a terminal UI only, with no print mode and no ACP (as of 0.2.36).

**Google Antigravity is agent-only.** Its [terms](https://antigravity.google/terms) (clause 6, as of December 2026) allow putting a third-party front end on it over ACP, running it headless and calling it as a tool or subagent from another harness. They forbid three things: using its OAuth tokens outside the official runtime, modifying or bypassing the runtime, and "repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend". yagami launches the unmodified `agy acp` on the CLI's own sign-in and never reads its credentials. It serves Antigravity only as an agent: as a one-shot task through `yagami.turn({ harness: "antigravity" })` (one user message, like `agy -p`) or as a live session through `openSession`. The model API refuses it: `messages.create` and `chat.completions` reject it with a 403 `permission_error`, and `models.list()` leaves it out. The same holds for any config entry that launches `agy`. Its terms also forbid sharing one account's entitlements across users, so keep it to your own use.

"Emulated" means the system prompt is folded into the user turn as a `<system>` block; unsupported `thinking`/`effort` are accepted and reported in `ignored` (on `engine.complete()` and `turn()`) rather than rejected. An ACP agent whose model has no reasoning-level option, or not the level asked for, keeps its own (the debug log says so); the levels are the requested model's, which can differ from the agent's default model or be absent, as with OpenCode's local models. Without native forking, a resumed session is single-use: a sibling branch of the same conversation falls back to transcript replay instead of corrupting the shared session.

Any other agent works too — add it to config with its launch command. `kind` says how to drive an id that isn't a preset: `"acp"` (the default), `"print"` for a CLI with only a non-interactive mode, `"claude"` for another Claude Code account, or `"codex"` for another Codex account:

```jsonc
{
  "defaultProvider": "claude",
  "providers": {
    "codex":    { "sandbox": "read-only" },                 // "workspace-write" if you trust the callers
    "gemini":   { "path": "/opt/homebrew/bin/gemini" },
    "my-agent": { "command": "my-agent", "args": ["acp"], "label": "My Agent" },
    "my-cli":   { "kind": "print", "command": "my-cli", "args": ["-p", "{prompt}"],   // no {prompt}: the prompt goes to stdin
                  "modelArgs": ["--model", "{model}"], "models": ["small", "big"] },
    "claude-personal": { "kind": "claude", "configDir": "~/.claude-personal" },
    "codex-work":      { "kind": "codex", "configDir": "~/.codex-work" },   // CODEX_HOME for a second Codex account
    "goose":    { "enabled": false }                        // hide a preset even if installed
  }
}
```

`yagami doctor` shows every known harness, whether it's installed, whether it's signed in and as whom, its version, and — for Claude — whether the bundled Agent SDK build matches your binary. Sign-in is asked of the CLI itself, with no model call: `claude auth status`, `codex login status`, and for an ACP agent whether it opens a session or refuses with ACP's auth-required error. Install and login commands are each vendor's documented ones; where a CLI has no separate login command the hint says to run it and sign in, and an agent that names its own login command in the ACP handshake (Kimi) overrides the preset's.

### Windows

yagami runs on Windows (x64) under Node and Bun, including inside a `bun build --compile` app. It finds a CLI the way Windows would: each `PATH` directory, then the usual install directories (`%USERPROFILE%\.local\bin` for Claude Code's native installer, `%APPDATA%\npm` for `npm -g`, WinGet's `Links`, `~\.bun\bin`, Scoop's `shims`, pnpm, Volta, Cargo, Chocolatey). For a bare name it tries `.exe` first, then `.cmd` and `.bat`, and never the extensionless shell script npm also writes. A configured `path` may use backslashes, a drive letter, or leave off `.exe`.

Node and Bun refuse to start a `.cmd` without a shell, and npm installs most CLIs as `.cmd` shims. yagami reads an npm shim and starts what it points at: the package's `.exe` (Claude Code), or `node` with the package's script (Codex, Gemini, Copilot and the other npm-installed ACP agents). Arguments, line breaks included, reach the CLI unchanged. Any other `.cmd` or `.bat` runs through `cmd.exe` with every argument quoted and escaped. A line break can't pass through `cmd.exe`, so yagami refuses an argument that contains one. Prompts go over stdin, so this only applies to a print-mode CLI configured with a `{prompt}` argument. A path to a `.js`, `.cjs` or `.mjs` CLI runs with `node`. No console window opens. For Claude Code, the Agent SDK gets the real binary (an npm `claude.cmd` is unwrapped to its `claude.exe`), and a script install is run with `node` rather than the host's own runtime. The spawn helpers are exported (`spawnCli`, `spawnCliSync`, `execFileCli`, `planLaunch`) for hosts that start CLIs themselves.

Plan-window readers that rely on one platform return nothing elsewhere rather than failing. The login hint for a second Claude account is written in PowerShell syntax (`$env:CLAUDE_CONFIG_DIR="…"; claude auth login`).

What CI proves on `windows-latest` (job `windows-harnesses`, run under Node and again bun-compiled): Claude Code from its native installer and from npm, and Codex from npm, are each found by `listHarnesses()`, run `--version` and their sign-in check through yagami's own spawn path, and a `turn()` and a live session (Claude's `AgentSession`, Codex's app-server) start the CLI and come back with the CLI's own "not signed in" error. A runner has no sign-in, so no turn has completed on Windows. The ACP agents and the plan-window readers share the same lookup and launch code but have not been run on Windows.

### CLI

| Command | What it does |
|---|---|
| `yagami doctor` | Check every harness CLI: installed, signed in and as whom, version, and the Agent SDK ↔ `claude` build match. `--live` sends one tiny real turn (`--provider <id>` picks which) |
| `yagami models` | List models across every installed provider (`--provider <id>` to filter), and why a provider reported none |

### Config

Optional. `~/.config/yagami/config.json` (override the directory with `YAGAMI_CONFIG_DIR`):

```jsonc
{
  "defaultProvider": "claude",  // provider for bare model ids
  "defaultModel": "sonnet",     // used when a request omits `model` (may be "provider:model")
  "providers": { ... }          // see above; every preset is auto-detected when omitted
}
```

Env overrides: `YAGAMI_PROVIDER`, `YAGAMI_DEFAULT_MODEL`, `YAGAMI_CLAUDE_PATH`. The older `claudePath` / `claudeConfigDir` keys still work as shorthands for `providers.claude`. Options passed to `new Yagami({ … })` win over the file.

A config file that exists but isn't valid JSON is not treated as "no config": `new Yagami()` warns and proceeds with auto-detection alone. Everything yagami survives on purpose — a failed model probe, a session cache it couldn't save, a host handler that threw — is reported on stderr; set `YAGAMI_DEBUG=1` to also see the expected, recoverable kind, and `setLogSink(fn)` routes all of it wherever your app logs (`setLogSink(() => {})` silences it, `setLogSink(null)` restores stderr).

## How it works

- **Engine**: each request becomes one sandboxed turn on the chosen harness. Claude runs with `tools: []`, `settingSources: []` (your CLAUDE.md/skills never leak into API completions), `strictMcpConfig: true` and `skills: []` (your claude.ai connectors and skills stay out too; only a request's own MCP servers load), `maxTurns: 1` and a deny-all permission callback — a request with server tools or MCP servers lifts the turn cap (24 and 64) and allows exactly those tools; Codex runs in its read-only sandbox with no approvals (the prompt reaches it on stdin, never as an argument, so a message that starts with `-` is a message and a long replayed transcript can't overflow the argument list); ACP agents are moved to a plan/read-only mode when they offer one — as an ACP session mode or as a `mode` config option, which is where OpenCode 2 has it — and every permission request is refused; Antigravity stays in its `default` mode, which asks before each edit or command (its plan mode plans instead of answering); Grok, which offers no such mode, runs under its own `read-only` sandbox profile (`GROK_SANDBOX`), which lets it write only to temp directories and `~/.grok`. A print-mode CLI added in config runs with exactly the flags you gave it. All of them work in a throwaway directory. A completion is text-in/text-out and cannot edit anything on the host — though agents other than Claude keep their own read-only tools, so they can still *look* at that empty directory. One limit to know: refusing permission requests only holds an agent that asks. An ACP agent that offers no plan mode and that you have configured to approve everything by itself will act on that configuration; of the presets, a write attempt was checked against OpenCode (plan mode), Antigravity (refused permission) and Grok (sandbox).
- **Dialects**: `messages.create` is native Anthropic. `chat.completions.create` translates OpenAI shapes at the edge — system/developer messages fold into `system`, `image_url` parts become image blocks, streams are re-emitted as `chat.completion.chunk` events, and thinking output rides along as `reasoning_content`. `models.list()` returns one merged shape both SDKs parse.
- **Multi-turn**: the Messages API is stateless but harness sessions aren't. yagami hashes each conversation prefix (per provider) and remembers which session produced it; a follow-up request resumes that session and sends only the new user message. Unmatched histories fall back to replaying the transcript in a single prompt, and if a cached session turns out to be gone, the stale mapping is dropped and the request transparently retries via replay. The cache lives as long as the `Yagami` instance; pass `new Yagami({ sessionCache: new SessionCache({ persistPath }) })` to keep it across restarts.
- **Streaming**: every harness's output is normalized into deltas and re-emitted as a proper Anthropic SSE sequence — `message_start` → thinking/text content blocks → `message_delta` → `message_stop` (or the OpenAI chunk sequence on the chat-completions path). Claude and ACP agents stream tokens; Codex streams per message part.
- **Models**: `models.list()` asks each installed CLI what it supports (Claude via the SDK, Codex via its app-server protocol, ACP agents via their session config, or the session model list agents like Gemini CLI still send) — probed once per process, then cached. `context_window` comes with `context_window_source`: `"requested"` (what yagami asks Claude for), `"reported"` (the harness's own list, as Grok gives it) or `"observed"` (what a finished turn on that model said). An ACP agent's reasoning levels are read per model, by selecting each one in the probe session; a model the agent won't report on is listed with its default model's levels. Callers also receive native model metadata when reported: reasoning levels/default, input modalities, fast/auto/adaptive-thinking flags, personality and multi-agent support, service tiers, and the provider's default model. Failed probes are skipped and retried next time.


## Limitations

- No client tool loop: custom `tools` / `tool_choice` / function calling are rejected with 400 (by design, see above), as are `tool_use`/`tool_result` content blocks and OpenAI `tool`/`function` messages. Tools reach the model only as Anthropic server tools or through the MCP connector, where they run on your MCP server inside the turn.
- User messages may contain `text`, `image`, and `document` blocks (documents: Claude only; images: base64 sources only outside Claude); `system` and assistant messages are text-only. Thinking blocks echoed back in assistant history are dropped, not rejected. A conversation whose *history* contains images/documents can only be continued while the `Yagami` instance that produced it still has that session cached.
- Assistant prefill (a trailing `assistant` message) is emulated: the engine is instructed to continue from the prefill text, and the response carries only the continuation, like the real API. An accidentally repeated prefill is stripped from the reply, including mid-stream.
- `max_tokens`, `temperature`, `top_p`, `top_k`, `stop_sequences` (and their OpenAI counterparts, plus `presence_penalty`, `seed`, `response_format`, …) are accepted but ignored (reported in `ignored`) — none of the CLI engines expose them. OpenAI `n` must be 1.
- `thinking` and a yagami-extension `effort` ("low"…"max") are passed through where the harness supports them (see the provider table) and reported as ignored elsewhere. `effort` also takes a model's own levels beyond those — whatever the target model lists in `reasoning_efforts` in `models.list()`, like Codex's `"ultra"`; a level outside "low"…"max" that the model doesn't list is a 400 naming the levels it does take. With no model named, the provider's default model (`is_default`) is checked. OpenAI `reasoning_effort` maps onto `effort` ("low"…"max" only).
- Cost is reported only by harnesses that price their own turns (Claude, OpenCode); Codex reports token usage without cost.

## Development

```sh
bun run typecheck && bun run test   # unit tests (no tokens spent)
bun run live:providers              # messages.create, session resume and streaming on the real CLIs (tiny token cost each)
bun run live:harnesses              # harness list, models and a turn() on each signed-in harness
bun run live:mcp                    # the MCP connector through a streamed Claude turn
bun run live:usage                  # every harness's plan windows (no tokens)
bun run live:session                # a live Claude Code AgentSession with a real tool call
make build                          # build dist/ only
```

Dependencies keep themselves current. Every day Dependabot opens a PR for anything newer: the patch and minor updates come grouped into one PR, and each major update gets its own. CI (typecheck, tests, build on Linux and macOS) runs on each one. A patch or minor PR that passes merges itself. A major one waits for review. Nothing is published to npm automatically.

Codex sessions preserve proposed plan documents and stream reasoning summaries as they arrive, and completed items only fill missing text. A failed resume is reported as an error; it never silently opens an empty conversation. Only one send can run at a time, including during startup. Input and permission handlers receive an abort signal when the harness resolves their request, their turn stops, or the session closes; hosts should dismiss the corresponding prompt. Close and reopen a failed session with its last ID to retry.
