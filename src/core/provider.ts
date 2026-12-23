import type { McpServerSpec } from "./mcp.js";
import type { ContentBlockParam, ThinkingParam, Usage } from "./types.js";
import type { EngineModel } from "./models.js";

/** What a provider can natively honor; the engine emulates or rejects the rest. */
export interface ProviderCapabilities {
  /** Can continue a previous session by id (otherwise history is replayed as text). */
  resume: boolean;
  /** Resuming leaves the original session intact (branches are safe). */
  fork: boolean;
  images: boolean;
  documents: boolean;
  systemPrompt: boolean;
  thinking: boolean;
  effort: boolean;
  /** Token-level deltas or whole chunks per message part. */
  streaming: "tokens" | "chunks";
  /**
   * Can run Anthropic server tools (web search/fetch) inside the turn. Still
   * completions-only: results are folded into the reply, never emitted as
   * `tool_use` blocks for the caller to execute.
   */
  serverTools: boolean;
  /**
   * Can connect the request's `mcp_servers` and let the model call their
   * tools during the turn (Anthropic's MCP connector). Tool activity is
   * reported as `tool_use` / `tool_result` turn events.
   */
  mcpServers: boolean;
  /**
   * Usable as an agent only: one-shot tasks (`Yagami.turn`) and live
   * sessions, never behind the model API (Messages, Chat Completions, the
   * HTTP server). Set where the harness's terms forbid serving it as a raw
   * model proxy — Google Antigravity's do.
   */
  agentOnly?: boolean;
}

/** One completion turn, already normalized by the engine. */
export interface TurnRequest {
  /** Full prompt text (history already flattened, prefill directive appended). */
  prompt: string;
  /** Image/document blocks (Anthropic shape) attached to the prompt. */
  media?: ContentBlockParam[];
  system?: string;
  /** Provider-native model id; undefined means the provider's own default. */
  model?: string;
  /** Provider session id to continue. */
  resume?: string;
  thinking?: ThinkingParam;
  effort?: string;
  /** CLI tool names to enable for this turn (see `core/serverTools.ts`). */
  serverTools?: string[];
  /** MCP servers to connect for this turn, by name (see `core/mcp.ts`). */
  mcpServers?: Record<string, McpServerSpec>;
  signal?: AbortSignal;
}

export type TurnEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  /** The model called a tool on one of the request's MCP servers. */
  | { type: "tool_use"; id: string; name: string; serverName: string; input: unknown }
  /** What that call returned (already executed by the MCP server). */
  | { type: "tool_result"; toolUseId: string; isError: boolean; content: string }
  | {
      type: "done";
      usage: Usage;
      costUsd?: number;
      /** Effective primary-model capacity reported by the harness result. */
      contextWindow?: number;
      model?: string;
      stopReason?: string;
      /** The plan's usage windows as the harness reported them during the turn. */
      limits?: PlanLimit[];
    };

/**
 * One usage window of a subscription plan — Claude Code's five-hour and
 * seven-day allowances, for instance.
 */
export interface PlanLimit {
  /**
   * The window: "five_hour", "seven_day" and "monthly" are the shared names;
   * anything else is the harness's own ("seven_day_opus", "budget_…").
   */
  window: string;
  /** Display name where the window id alone doesn't say ("Opus", "Monthly (code)"). */
  label?: string;
  /** The model pool the window belongs to, for a harness with pools (Antigravity, Codex). */
  group?: { id: string; name: string; models?: string[] };
  /** Share of the window used so far, 0 to 1, when the harness says. */
  utilization?: number;
  /** When the window resets, in epoch seconds. */
  resetsAt?: number;
  /** "rejected" means the window is used up and turns fail until it resets. */
  status?: "allowed" | "warning" | "rejected";
}

/** What a harness says about the account it is signed in with. */
export interface PlanUsage {
  /** Plan name as the harness reports it ("max", "pro", …). */
  plan?: string;
  windows: PlanLimit[];
}

/**
 * Whether a harness is ready to take a turn, found without asking a model
 * anything. `signedIn` is left out when the harness gives no way to tell
 * short of running a turn.
 */
export interface ProviderStatus {
  signedIn?: boolean;
  /** Account the CLI is signed in as, when it says. */
  account?: string;
  /** Plan name, when it says. */
  plan?: string;
  /** The command that signs this CLI in, when the CLI names a more exact one than the preset's. */
  loginCommand?: string;
  /** Why the check came out the way it did, in the harness's words. */
  detail?: string;
}

/**
 * A coding-agent harness yagami can drive: a signed-in CLI on this machine,
 * wrapped so the engine can run sandboxed completion turns through it.
 */
export interface Provider {
  readonly id: string;
  readonly label: string;
  /** Resolved path of the CLI binary (for diagnostics). */
  readonly executable: string;
  readonly capabilities: ProviderCapabilities;
  /** Shell command that signs the CLI in, for error messages. */
  readonly loginCommand: string;
  /** Run one sandboxed completion turn. Throws typed errors on failure. */
  run(req: TurnRequest): AsyncGenerator<TurnEvent, void, undefined>;
  /** Models the CLI reports as available (may spawn a short-lived process). */
  listModels(): Promise<EngineModel[]>;
  /** CLI version string, if it can be determined. */
  version(): Promise<string | undefined>;
  /** Sign-in state, checked quickly and without a model call. */
  status?(): Promise<ProviderStatus>;
  /** The plan's usage windows right now, without a model call, where the harness reports them. */
  limits?(): Promise<PlanUsage | undefined>;
}

export interface ModelRef {
  providerId?: string;
  model?: string;
}

/**
 * Split a request's `model` into provider + native model. `"codex:gpt-5"`
 * routes to codex; a bare provider id (`"codex"`) means that provider's
 * default model; anything else is a model for the default provider. The
 * split happens only at the first colon and only when the prefix names a
 * known provider, so ids like `"ollama/llama3:8b"` stay intact.
 */
export function parseModelRef(model: string | undefined, providerIds: Iterable<string>): ModelRef {
  if (!model) return {};
  const ids = new Set(providerIds);
  if (ids.has(model)) return { providerId: model };
  const colon = model.indexOf(":");
  if (colon > 0) {
    const prefix = model.slice(0, colon);
    if (ids.has(prefix)) {
      const rest = model.slice(colon + 1);
      return rest ? { providerId: prefix, model: rest } : { providerId: prefix };
    }
  }
  return { model };
}

export function qualifiedModel(providerId: string, model: string): string {
  return `${providerId}:${model}`;
}

// ---------------------------------------------------------------------------
// Agentic sessions (library mode): tools, permissions, the works.
// ---------------------------------------------------------------------------

export type SessionPermissionDecision = "allow" | "allow_always" | "deny" | "deny_always";

export type SessionInputValue = string | number | boolean | string[];

export interface SessionInputOption {
  value: string;
  label: string;
  description?: string;
}

/** One renderable field from a harness question or MCP elicitation. */
export interface SessionInputField {
  id: string;
  label: string;
  description?: string;
  type: "string" | "number" | "integer" | "boolean" | "select" | "multiselect";
  required: boolean;
  secret?: boolean;
  allowOther?: boolean;
  options?: SessionInputOption[];
  format?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  default?: SessionInputValue;
}

/** A provider-neutral blocking request for human input. */
export interface SessionInputRequest {
  provider: string;
  sessionId?: string;
  kind: "questions" | "form" | "url";
  message: string;
  source?: string;
  fields?: SessionInputField[];
  url?: string;
  blocking?: boolean;
  raw?: unknown;
}

export type SessionInputResponse =
  | { action: "accept"; values?: Record<string, SessionInputValue> }
  | { action: "decline" | "cancel" };

export interface SessionInputHandler {
  respond(req: SessionInputRequest, signal?: AbortSignal): Promise<SessionInputResponse>;
}

export type SessionPlanStatus = "pending" | "in_progress" | "completed";

export interface SessionPlanEntry {
  content: string;
  status: SessionPlanStatus;
  priority?: "high" | "medium" | "low";
}

export interface SessionPlan {
  id?: string;
  explanation?: string;
  entries?: SessionPlanEntry[];
  markdown?: string;
  uri?: string;
  removed?: boolean;
}

/** A harness asking the host whether a tool may run. */
export interface SessionPermissionRequest {
  provider: string;
  sessionId?: string;
  /** Tool name as the harness calls it (e.g. "Bash", "Edit", or an ACP title). */
  tool: string;
  /** For MCP tool calls, the MCP server the tool belongs to, when the harness says. */
  server?: string;
  /** Coarse category when known: read | edit | delete | execute | fetch | other … */
  kind?: string;
  title?: string;
  input?: unknown;
  /** Provider-native payload for hosts that want to go deep. */
  raw?: unknown;
}

export interface SessionPermissionHandler {
  decide(req: SessionPermissionRequest, signal?: AbortSignal): Promise<SessionPermissionDecision>;
}

/**
 * Every normalized event. `thread` is set on text, thinking and tool calls
 * that came from a subagent the session spawned rather than from the session
 * itself — Codex's multi-agent threads, keyed by the spawned thread's id
 * (the `receiverThreadIds` of the spawn_agent call that started it). Hosts
 * nest those under the spawning call instead of reading them as the reply.
 */
export type AgentEvent =
  | { type: "session"; sessionId: string; nativeSystemPrompt?: boolean }
  /** Provider-native turn id, used by hosts to fork an exact exchange. */
  | { type: "turn"; id: string }
  /** `messageId` groups the pieces of one message, where the harness says (Codex). */
  | { type: "text"; text: string; thread?: string; messageId?: string }
  | { type: "thinking"; text: string; thread?: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      status: "started" | "updated" | "completed" | "failed";
      title?: string;
      kind?: string;
      input?: unknown;
      output?: unknown;
      thread?: string;
    }
  | { type: "permission"; request: SessionPermissionRequest; decision: SessionPermissionDecision }
  | { type: "plan"; plan: SessionPlan }
  /** Live context occupancy and window capacity reported by the harness (e.g. ACP usage_update). */
  | { type: "context"; tokens?: number; window?: number }
  | { type: "done"; usage?: Usage; costUsd?: number; contextTokens?: number; contextWindow?: number; stopReason?: string }
  /** Anything the harness said that has no normalized shape. */
  | { type: "raw"; provider: string; payload: unknown };

/**
 * One permission vocabulary for every live harness, after Claude Code's:
 * - `default`: the harness asks (through `permissions.decide`) before edits and commands.
 * - `acceptEdits`: file edits go ahead without asking; commands still ask.
 * - `plan`: read-only — nothing is edited or run.
 * - `bypassPermissions`: nothing asks; every tool runs.
 * Each provider maps it onto what its harness has (see `openSession`).
 */
export type SessionPermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

export interface ProviderSessionOptions {
  /** Project directory the agent works in. */
  cwd: string;
  model?: string;
  /** Provider session id to continue. */
  resume?: string;
  /** Fork the resumed session instead of continuing it in place. */
  fork?: boolean;
  /** Fork the resumed session through this provider-native turn, inclusive. */
  forkAt?: string;
  /**
   * "terminal" loads the same settings the interactive CLI would — user and
   * project config, instructions, hooks, MCP servers. "isolated" keeps the
   * user's own tools out: Codex switches off their MCP servers, plugins and
   * apps for the thread (the rest of config.toml still applies). ACP agents
   * always load their own config.
   */
  parity?: "terminal" | "isolated";
  permissions: SessionPermissionHandler;
  /**
   * Start in this permission mode. Omitted, the harness's own configured
   * behaviour applies (Claude's settings, Codex's config.toml, the ACP
   * agent's default mode). Change it later with `setPermissionMode`.
   */
  permissionMode?: SessionPermissionMode;
  /** Blocking questions and MCP/ACP elicitations. Omitted means decline safely. */
  input?: SessionInputHandler;
  appName?: string;
  effort?: string;
  thinking?: ThinkingParam;
  /**
   * Instructions for the session on top of the harness's own: Claude appends
   * them to Claude Code's system prompt, Codex sends them as developer
   * instructions, Antigravity appends natively. Where the `session` event
   * lacks `nativeSystemPrompt`, the host folds it into the first turn itself.
   */
  systemPrompt?: string;
  /**
   * MCP servers (streamable HTTP) the session connects to, besides any the
   * harness loads from its own config. Their tool calls reach
   * `permissions.decide` like everything else, with `server` set where the
   * harness reports it (Codex, Claude). `allowedTools` is enforced by Codex
   * and Claude; ACP agents see every tool the server lists.
   */
  mcpServers?: Record<string, McpServerSpec>;
  /** Provider-specific escape hatch (Claude: Agent SDK `Options`; Codex: { sandbox, approvalPolicy, config }; ACP: { mode, args }). */
  native?: Record<string, unknown>;
  /**
   * Called for unsolicited events arriving while no `send()` turn is active
   * (e.g. reactive wakeups from background subagents, workflows, or timers,
   * and initial session context updates).
   */
  onEvent?: (event: AgentEvent) => void;
}

export interface ProviderSessionCapabilities {
  /** Can fork a resumed conversation, optionally at an exact reported turn. */
  fork: boolean;
  /** Accepts streamable-HTTP `mcpServers` in `openSession()`. */
  mcpServers?: boolean;
  /** Accepts `systemPrompt` natively on the session instead of user-turn `<system>` emulation. */
  nativeSystemPrompt?: boolean;
}

/** One live conversation with a harness: send turns, get normalized events. */
export interface ProviderSession {
  readonly provider: string;
  /** Provider session id once known (use it to resume later). */
  readonly id: string | undefined;
  send(input: string | ContentBlockParam[]): AsyncGenerator<AgentEvent, void, undefined>;
  interrupt(): Promise<void>;
  /**
   * Switch permission mode for the rest of the session. Claude switches at
   * once; Codex applies it from the next turn; an ACP agent switches its own
   * session mode when it has a matching one, and yagami applies the mode to
   * the permission requests it answers either way.
   */
  setPermissionMode?(mode: SessionPermissionMode): Promise<void>;
  close(): Promise<void>;
}

/** Providers that can host agentic sessions implement this too. */
export interface SessionProvider extends Provider {
  readonly sessionCapabilities: ProviderSessionCapabilities;
  openSession(options: ProviderSessionOptions): ProviderSession;
}

export function isSessionProvider(p: Provider): p is SessionProvider {
  return typeof (p as Partial<SessionProvider>).openSession === "function";
}
