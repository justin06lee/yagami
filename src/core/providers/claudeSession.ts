import type { ElicitationRequest, McpServerConfig, Options, PermissionUpdate, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { AgentSession } from "../agentSession.js";
import { claudeResultContextWindow } from "../claudeModels.js";
import { AuthRequiredError, classifyProviderFailure, looksLikeUsageLimit, ProviderError, UsageLimitError } from "../errors.js";
import { declineInput, elicitationRequest, elicitationResponse } from "../interaction.js";
import { debug } from "../log.js";
import { flattenToolResultContent, mcpToolAllowed, parseMcpToolName, type McpServerSpec } from "../mcp.js";
import type { PermissionDecision, PermissionRequest } from "../permission.js";
import type {
  AgentEvent,
  PlanLimit,
  ProviderSession,
  ProviderSessionOptions,
  SessionInputField,
  SessionInputRequest,
  SessionInputResponse,
  SessionPermissionMode,
  SessionPermissionRequest,
} from "../provider.js";
import type { ContentBlockParam } from "../types.js";
import { mapThinking, mapUsage, planLimits } from "./claude.js";
import { AsyncQueue } from "./queue.js";

/** What the provider hands a live Claude session. */
export interface ClaudeSessionConfig {
  id: string;
  executable: string;
  loginCommand: string;
  /** The account's environment (CLAUDE_CONFIG_DIR set or explicitly unset). */
  env: Record<string, string | undefined>;
  /** How the CLI takes MCP servers: over stdin when new enough, else argv. */
  mcpDelivery: () => Promise<"argv" | "initialize">;
  options: ProviderSessionOptions;
}

/** Coarse tool category, as the other harnesses report it. */
export function claudeToolKind(name: string): string {
  if (name === "Bash" || name === "BashOutput" || name === "KillShell" || name === "PowerShell") return "execute";
  if (name === "Edit" || name === "MultiEdit" || name === "Write" || name === "NotebookEdit") return "edit";
  if (name === "Read" || name === "Glob" || name === "Grep" || name === "LS" || name === "NotebookRead") return "read";
  if (name === "WebFetch" || name === "WebSearch") return "fetch";
  if (name === "Task" || name === "Agent") return "think";
  // leaving plan mode is a plan approval, which ACP agents call switch_mode
  if (name === "ExitPlanMode" || name === "EnterPlanMode") return "switch_mode";
  return "other";
}

/** A one-line title for a tool call, from the input field that says what it does. */
function toolTitle(name: string, input: Record<string, unknown>): string | undefined {
  for (const key of ["description", "command", "file_path", "notebook_path", "pattern", "url", "query", "prompt"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim().split("\n")[0]!.slice(0, 200);
  }
  return name.startsWith("mcp__") ? undefined : name;
}

/** Claude's AskUserQuestion input, as the host's input handler takes it. */
export function askUserQuestionRequest(provider: string, sessionId: string | undefined, input: Record<string, unknown>): SessionInputRequest {
  const questions = Array.isArray(input["questions"]) ? (input["questions"] as Array<Record<string, unknown>>) : [];
  const fields: SessionInputField[] = questions.flatMap((q) => {
    if (typeof q["question"] !== "string") return [];
    const options = Array.isArray(q["options"])
      ? (q["options"] as Array<Record<string, unknown>>).flatMap((o) =>
          typeof o["label"] === "string"
            ? [{ value: o["label"], label: o["label"], ...(typeof o["description"] === "string" ? { description: o["description"] } : {}) }]
            : [],
        )
      : [];
    return [{
      id: q["question"],
      label: q["question"],
      ...(typeof q["header"] === "string" ? { description: q["header"] } : {}),
      type: options.length === 0 ? "string" : q["multiSelect"] === true ? "multiselect" : "select",
      required: true,
      allowOther: true,
      ...(options.length > 0 ? { options } : {}),
    }];
  });
  return {
    provider,
    ...(sessionId ? { sessionId } : {}),
    kind: "questions",
    message: fields.length === 1 ? fields[0]!.label : "Input requested",
    fields,
    blocking: true,
    raw: input,
  };
}

/**
 * A live Claude Code session behind the same `ProviderSession` surface as
 * Codex and ACP agents: one warm `claude` process (an {@link AgentSession})
 * whose SDK messages are turned into the shared `AgentEvent`s, and whose
 * permission prompts, questions and MCP elicitations go to the host's
 * `permissions` and `input` handlers.
 */
export class ClaudeAgentSession implements ProviderSession {
  readonly provider: string;

  private readonly agent: AgentSession;
  private readonly cfg: ClaudeSessionConfig;
  private queue: AsyncQueue<AgentEvent> | null = null;
  private pump: Promise<void> | undefined;
  private sessionId: string | undefined;
  private closed = false;
  private interrupted = false;
  private turnAbort: AbortController | undefined;
  private mode: SessionPermissionMode | undefined;
  /** Context occupancy of the latest main-thread reply, and the window it sits in. */
  private contextTokens: number | undefined;
  private contextWindow: number | undefined;
  private primaryModel: string | undefined;
  private lastAssistantUuid: string | undefined;
  private textStreamed = false;
  /** One `session` event per turn, and no repeat of an unchanged `context`. */
  private sessionAnnounced = false;
  private lastContext = "";
  private readonly limits = new Map<string, PlanLimit>();
  /** Tool calls started and not yet finished, for their name on completion. */
  private readonly tools = new Map<string, { name: string; kind: string; title?: string; thread?: string }>();
  private readonly mcpSpecs: Record<string, McpServerSpec> | undefined;
  private readonly ready: Promise<void>;

  constructor(cfg: ClaudeSessionConfig) {
    this.cfg = cfg;
    this.provider = cfg.id;
    const { options } = cfg;
    this.mode = options.permissionMode;
    this.mcpSpecs = options.mcpServers && Object.keys(options.mcpServers).length > 0 ? options.mcpServers : undefined;
    const native = (options.native ?? {}) as Options;
    const thinking = mapThinking(options.thinking);
    const mcpServers: Record<string, McpServerConfig> | undefined = this.mcpSpecs
      ? Object.fromEntries(
          Object.entries(this.mcpSpecs).map(([name, spec]) => [name, { type: "http" as const, url: spec.url, ...(spec.headers ? { headers: spec.headers } : {}) }]),
        )
      : undefined;
    const sdkOptions: Options = {
      ...native,
      env: { ...cfg.env, ...native.env },
      // so setPermissionMode("bypassPermissions") can switch into it later;
      // the session still starts in the mode asked for (or the user's own)
      allowDangerouslySkipPermissions: true,
      ...(options.permissionMode ? { permissionMode: options.permissionMode } : {}),
      ...(options.effort ? { effort: options.effort as Options["effort"] } : {}),
      ...(thinking ? { thinking } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.resume && (options.fork || options.forkAt) ? { forkSession: true } : {}),
      ...(options.resume && options.forkAt ? { resumeSessionAt: options.forkAt } : {}),
      ...(options.systemPrompt ? { systemPrompt: { type: "preset", preset: "claude_code", append: options.systemPrompt } } : {}),
      ...(options.parity === "isolated" ? { strictMcpConfig: true } : {}),
      ...(mcpServers ? { mcpServers: { ...native.mcpServers, ...mcpServers } } : {}),
      onElicitation: (request, { signal }) => this.elicit(request, signal),
    };
    this.agent = new AgentSession({
      claudePath: cfg.executable,
      cwd: options.cwd,
      parity: options.parity === "isolated" ? "isolated" : "terminal",
      ...(options.model ? { model: options.model } : {}),
      appName: options.appName ?? "yagami",
      onPermission: (req) => this.onPermission(req),
      options: sdkOptions,
    });
    // MCP headers carry tokens: over stdin when the CLI can read them there
    this.ready = this.mcpSpecs
      ? cfg.mcpDelivery().then((delivery) => {
          this.agent.updateOptions({ mcpServersDelivery: delivery });
        })
      : Promise.resolve();
  }

  get id(): string | undefined {
    return this.sessionId ?? this.agent.sessionId;
  }

  // ── permissions, questions, elicitations ───────────────────────────

  private async onPermission(req: PermissionRequest): Promise<PermissionDecision> {
    const { toolName, input, signal } = req;
    const mcp = parseMcpToolName(toolName);
    const spec = mcp ? this.mcpSpecs?.[mcp.server] : undefined;
    if (mcp && spec && !mcpToolAllowed(spec, mcp.tool)) {
      return { behavior: "deny", message: `tool "${mcp.tool}" is not enabled on the ${mcp.server} MCP server for this session.` };
    }
    if (toolName === "AskUserQuestion") return this.ask(input, signal);
    const request: SessionPermissionRequest = {
      provider: this.provider,
      ...(this.id ? { sessionId: this.id } : {}),
      tool: mcp ? mcp.tool : toolName,
      ...(mcp ? { server: mcp.server } : {}),
      kind: claudeToolKind(toolName),
      ...(toolTitle(toolName, input) ? { title: toolTitle(toolName, input) } : {}),
      input,
      raw: req,
    };
    let decision: Awaited<ReturnType<ProviderSessionOptions["permissions"]["decide"]>> = "deny";
    try {
      if (!signal.aborted) decision = await this.cfg.options.permissions.decide(request, signal);
    } catch (err) {
      debug(this.provider, `the host's permission handler failed; denying ${toolName}`, err);
    }
    this.emit({ type: "permission", request, decision });
    if (decision === "allow") return { behavior: "allow" };
    if (decision === "allow_always") {
      const rule: PermissionUpdate = { type: "addRules", rules: [{ toolName }], behavior: "allow", destination: "session" };
      return { behavior: "allow", updatedPermissions: req.suggestions?.length ? req.suggestions : [rule] };
    }
    if (decision === "deny_always") {
      // asked once: the rest of the session refuses it without asking again
      this.agent.permissions.denyTool(toolName);
      return { behavior: "deny", message: `tool "${toolName}" denied by the user for this session` };
    }
    return { behavior: "deny", message: `tool "${toolName}" denied by the user` };
  }

  /** AskUserQuestion: the host's input handler answers it, as Codex's questions are answered. */
  private async ask(input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionDecision> {
    const response = await this.input(askUserQuestionRequest(this.provider, this.id, input), signal);
    if (response.action !== "accept") return { behavior: "deny", message: "The user declined to answer." };
    const answers = Object.fromEntries(
      Object.entries(response.values ?? {}).map(([question, value]) => [question, Array.isArray(value) ? value.join(", ") : String(value)]),
    );
    return { behavior: "allow", updatedInput: { ...input, answers } };
  }

  private async elicit(request: ElicitationRequest, signal: AbortSignal) {
    const response = await this.input(elicitationRequest(this.provider, this.id, request as unknown as Record<string, unknown>), signal);
    return elicitationResponse(response) as { action: "accept" | "decline" | "cancel"; content?: Record<string, string | number | boolean | string[]> };
  }

  private async input(request: SessionInputRequest, signal: AbortSignal): Promise<SessionInputResponse> {
    const handler = this.cfg.options.input;
    if (!handler) return declineInput();
    try {
      if (signal.aborted) return { action: "cancel" };
      return await handler.respond(request, signal);
    } catch (err) {
      debug(this.provider, "the host's input handler failed; cancelling the request", err);
      return { action: "cancel" };
    }
  }

  // ── SDK messages → AgentEvents ─────────────────────────────────────

  private emit(event: AgentEvent): void {
    if (this.queue) this.queue.push(event);
    else this.cfg.options.onEvent?.(event);
  }

  /** The context occupancy and window, unless that exact reading went out last. */
  private emitContext(queue: AsyncQueue<AgentEvent> | null = this.queue): void {
    if (this.contextTokens === undefined && this.contextWindow === undefined) return;
    const event: AgentEvent = {
      type: "context",
      ...(this.contextTokens !== undefined ? { tokens: this.contextTokens } : {}),
      ...(this.contextWindow !== undefined ? { window: this.contextWindow } : {}),
    };
    const key = JSON.stringify(event);
    if (key === this.lastContext) return;
    this.lastContext = key;
    if (queue) queue.push(event);
    else this.cfg.options.onEvent?.(event);
  }

  private startPump(): void {
    this.pump ??= (async () => {
      try {
        for await (const msg of this.agent) this.handle(msg);
        this.queue?.fail(new ProviderError(this.provider, "Claude Code ended the session"));
      } catch (err) {
        const error = this.classify(err);
        if (this.queue) this.queue.fail(error);
        else debug(this.provider, "the session ended outside a turn", err);
      } finally {
        this.queue = null;
      }
    })();
  }

  private classify(err: unknown): Error {
    if (err instanceof AuthRequiredError || err instanceof UsageLimitError) return err;
    const message = err instanceof Error ? err.message : String(err);
    const usedUp = [...this.limits.values()].find((l) => l.status === "rejected");
    if (usedUp || looksLikeUsageLimit(message)) return new UsageLimitError(this.provider, usedUp?.resetsAt, message);
    return classifyProviderFailure(this.provider, this.cfg.loginCommand, err);
  }

  private handle(msg: SDKMessage): void {
    switch (msg.type) {
      case "system": {
        if (msg.subtype === "init") {
          const changed = this.sessionId !== msg.session_id;
          this.sessionId = msg.session_id;
          if (!this.sessionAnnounced || changed) {
            this.sessionAnnounced = true;
            this.emit({ type: "session", sessionId: msg.session_id, ...(this.cfg.options.systemPrompt ? { nativeSystemPrompt: true } : {}) });
          }
        } else this.emit({ type: "raw", provider: this.provider, payload: msg });
        return;
      }
      case "stream_event": {
        if (msg.parent_tool_use_id !== null) return;
        const event = msg.event as unknown as { type: string; delta?: { type?: string; text?: string; thinking?: string } };
        if (event.type !== "content_block_delta") return;
        if (event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
          this.textStreamed = true;
          this.emit({ type: "text", text: event.delta.text });
        } else if (event.delta?.type === "thinking_delta" && typeof event.delta.thinking === "string") {
          this.emit({ type: "thinking", text: event.delta.thinking });
        }
        return;
      }
      case "assistant": {
        const thread = msg.parent_tool_use_id ?? undefined;
        const raw = msg.message as unknown as { model?: string; content?: unknown; usage?: Record<string, unknown> };
        const blocks = Array.isArray(raw.content) ? (raw.content as Array<Record<string, unknown>>) : [];
        if (!thread) {
          this.lastAssistantUuid = msg.uuid;
          if (typeof raw.model === "string") this.primaryModel = raw.model;
          // a reply that streamed no deltas (some engine paths) still reaches the host
          if (!this.textStreamed) {
            for (const block of blocks) if (block["type"] === "text" && typeof block["text"] === "string") this.emit({ type: "text", text: block["text"] });
          }
          this.textStreamed = false;
          const usage = raw.usage;
          if (usage) {
            const n = (k: string) => (typeof usage[k] === "number" ? (usage[k] as number) : 0);
            this.contextTokens = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens") + n("output_tokens");
            this.emitContext();
          }
        } else {
          for (const block of blocks) if (block["type"] === "text" && typeof block["text"] === "string") this.emit({ type: "text", text: block["text"], thread });
        }
        for (const block of blocks) {
          if (block["type"] !== "tool_use" || typeof block["id"] !== "string" || typeof block["name"] !== "string") continue;
          const name = block["name"];
          const input = (block["input"] ?? {}) as Record<string, unknown>;
          const meta = { name, kind: claudeToolKind(name), ...(toolTitle(name, input) ? { title: toolTitle(name, input) } : {}), ...(thread ? { thread } : {}) };
          this.tools.set(block["id"], meta);
          this.emit({ type: "tool_call", id: block["id"], status: "started", ...meta, input });
        }
        return;
      }
      case "user": {
        const content = (msg.message as { content?: unknown }).content;
        if (!Array.isArray(content)) return;
        for (const block of content as Array<Record<string, unknown>>) {
          if (block["type"] !== "tool_result" || typeof block["tool_use_id"] !== "string") continue;
          const id = block["tool_use_id"];
          const meta = this.tools.get(id);
          if (!meta) continue;
          this.tools.delete(id);
          this.emit({
            type: "tool_call",
            id,
            status: block["is_error"] === true ? "failed" : "completed",
            ...meta,
            output: flattenToolResultContent(block["content"]),
          });
        }
        return;
      }
      case "rate_limit_event": {
        for (const limit of planLimits(msg.rate_limit_info)) this.limits.set(limit.window, limit);
        this.emit({ type: "raw", provider: this.provider, payload: msg });
        return;
      }
      case "result": {
        this.sessionId = msg.session_id;
        const window = claudeResultContextWindow(msg.modelUsage, this.primaryModel);
        if (window) this.contextWindow = window;
        const queue = this.queue;
        this.queue = null;
        const interrupted = this.interrupted;
        this.interrupted = false;
        this.turnAbort?.abort();
        if (!queue) return;
        const failed = msg.subtype !== "success" || msg.is_error;
        if (failed && !interrupted) {
          const detail = msg.subtype === "success" ? msg.result : "errors" in msg && msg.errors.length > 0 ? msg.errors.join("; ") : msg.subtype;
          queue.fail(this.classify(new Error(detail || "Claude Code reported an error")));
          return;
        }
        this.emitContext(queue);
        if (this.lastAssistantUuid) queue.push({ type: "turn", id: this.lastAssistantUuid });
        queue.push({
          type: "done",
          usage: mapUsage(msg.usage as unknown as Record<string, unknown>),
          ...(msg.total_cost_usd !== undefined ? { costUsd: msg.total_cost_usd } : {}),
          ...(this.contextTokens !== undefined ? { contextTokens: this.contextTokens } : {}),
          ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
          stopReason: interrupted ? "interrupted" : msg.stop_reason === "tool_use" ? "end_turn" : (msg.stop_reason ?? "end_turn"),
        });
        queue.end();
        return;
      }
      default:
        this.emit({ type: "raw", provider: this.provider, payload: msg });
    }
  }

  // ── the ProviderSession surface ────────────────────────────────────

  async *send(input: string | ContentBlockParam[]): AsyncGenerator<AgentEvent, void, undefined> {
    if (this.closed) throw new ProviderError(this.provider, "session is closed");
    if (this.queue) throw new ProviderError(this.provider, "a turn is already running");
    const queue = new AsyncQueue<AgentEvent>();
    this.queue = queue;
    this.turnAbort = new AbortController();
    this.interrupted = false;
    this.textStreamed = false;
    this.lastAssistantUuid = undefined;
    let finished = false;
    try {
      await this.ready;
      this.agent.sendContent(input);
      this.startPump();
      this.sessionAnnounced = this.sessionId !== undefined;
      if (this.sessionId) yield { type: "session", sessionId: this.sessionId, ...(this.cfg.options.systemPrompt ? { nativeSystemPrompt: true } : {}) };
      for await (const event of queue) yield event;
      finished = true;
    } finally {
      // a caller that stops reading also stops the model
      if (!finished && this.queue === queue) {
        await this.interrupt();
        this.queue = null;
      }
      this.turnAbort = undefined;
    }
  }

  async interrupt(): Promise<void> {
    if (!this.queue) return;
    this.interrupted = true;
    this.turnAbort?.abort();
    await this.agent.interrupt().catch((err: unknown) => debug(this.provider, "could not interrupt the turn", err));
  }

  async setPermissionMode(mode: SessionPermissionMode): Promise<void> {
    this.mode = mode;
    if (!this.agent.updateOptions({ permissionMode: mode })) await this.agent.setPermissionMode(mode);
  }

  /** The permission mode last asked for, if any. */
  get permissionMode(): SessionPermissionMode | undefined {
    return this.mode;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.queue?.fail(new ProviderError(this.provider, "session closed"));
    this.queue = null;
    this.agent.close();
  }
}
