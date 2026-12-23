import type { ChildProcess } from "node:child_process";
import { spawnCli } from "../launch.js";
import * as readline from "node:readline";
import { AuthRequiredError, classifyProviderFailure, looksLikeAuthFailure, ProviderError, UsageLimitError } from "../errors.js";
import { declineInput, elicitationRequest, elicitationResponse } from "../interaction.js";
import { debug } from "../log.js";
import type { McpServerSpec } from "../mcp.js";
import type {
  AgentEvent,
  ProviderSession,
  ProviderSessionOptions,
  SessionPermissionDecision,
  SessionPermissionMode,
  SessionPermissionRequest,
  SessionInputField,
  SessionInputRequest,
  SessionInputResponse,
  SessionPlanStatus,
} from "../provider.js";
import type { ContentBlockParam, Usage } from "../types.js";
import { writeTempImages } from "./codex.js";
import { killTree } from "./process.js";
import { AsyncQueue } from "./queue.js";
import { VERSION } from "../../version.js";

/**
 * A live, interactive Codex session over `codex app-server` — the same
 * engine the Codex TUI runs on, warm across turns. Nothing is overridden
 * unless asked: approval policy, sandbox, and instructions all come from the
 * user's own `~/.codex/config.toml`, and approval requests are forwarded to
 * the host's permission handler exactly as the TUI would prompt.
 *
 * Protocol: JSON-RPC over stdio, thread/turn API (`thread/start`,
 * `turn/start`, item notifications, server-initiated approval requests).
 */

interface CodexSessionConfig {
  /** Provider id events and errors carry (default "codex"; a second account has its own). */
  id?: string;
  executable: string;
  env: NodeJS.ProcessEnv;
  loginCommand: string;
  options: ProviderSessionOptions;
}

interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

type Pending = { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void };

/** Codex native overrides accepted via ProviderSessionOptions.native. */
interface CodexNative {
  sandbox?: string;
  approvalPolicy?: string;
  config?: Record<string, unknown>;
}

/**
 * Is this `mcpServer/elicitation/request` Codex asking to run an MCP tool?
 * Codex marks those with `_meta.codex_approval_kind: "mcp_tool_call"`,
 * names the server in `serverName`, and puts the tool's name only in the
 * human-readable message (`Allow the <server> MCP server to run tool
 * "<tool>"?`). Anything else is a real elicitation for the input handler.
 */
export function mcpApprovalOf(params: Record<string, unknown>): { server: string; tool: string; title: string; input: unknown } | undefined {
  const meta = params["_meta"];
  if (meta === null || typeof meta !== "object" || (meta as Record<string, unknown>)["codex_approval_kind"] !== "mcp_tool_call") return undefined;
  const server = typeof params["serverName"] === "string" ? params["serverName"] : "";
  const message = typeof params["message"] === "string" ? params["message"] : "";
  const tool = /run tool "([^"]+)"/.exec(message)?.[1] ?? "";
  return { server, tool, title: message || `${server}.${tool}`, input: (meta as Record<string, unknown>)["tool_params"] };
}

/**
 * Add session MCP servers to a thread's config override, in the shape
 * `config.toml` uses (`http_headers`, `enabled_tools`). Codex merges the
 * table with the user's own servers. Calls to them still ask the host's
 * permission handler, like every other approval.
 */
export function codexMcpConfig(
  base: Record<string, unknown> | undefined,
  specs: Record<string, McpServerSpec> | undefined,
): Record<string, unknown> | undefined {
  if (!specs || Object.keys(specs).length === 0) return base;
  const servers: Record<string, unknown> = { ...(base?.["mcp_servers"] as Record<string, unknown> | undefined) };
  for (const [name, spec] of Object.entries(specs)) {
    servers[name] = {
      url: spec.url,
      ...(spec.headers ? { http_headers: spec.headers } : {}),
      ...(spec.allowedTools ? { enabled_tools: spec.allowedTools } : {}),
      ...(spec.toolTimeoutSec ? { tool_timeout_sec: spec.toolTimeoutSec } : {}),
    };
  }
  return { ...base, mcp_servers: servers };
}

/** Is a failed turn the plan running out (not a transient rate limit)? */
export function isUsageLimit(info: unknown, message: string): boolean {
  if (info === "usageLimitExceeded") return true;
  if (isPlainObject(info) && "usageLimitExceeded" in info) return true;
  return /usage limit|hit your (usage )?limit/i.test(message);
}

/** The latest reset (epoch seconds) of the rate-limit windows that are used up. */
export function exhaustedResetsAt(snapshot: unknown): number | undefined {
  if (!isPlainObject(snapshot)) return undefined;
  let latest: number | undefined;
  for (const key of ["primary", "secondary"]) {
    const w = snapshot[key];
    if (!isPlainObject(w) || typeof w["usedPercent"] !== "number" || w["usedPercent"] < 100) continue;
    const at = w["resetsAt"];
    if (typeof at === "number" && (latest === undefined || at > latest)) latest = at;
  }
  return latest;
}

/**
 * How a permission mode maps onto Codex: its sandbox, and when it asks.
 * `plan` is the read-only sandbox, `default` and `acceptEdits` write inside
 * the workspace (acceptEdits answers edit approvals itself), and
 * `bypassPermissions` is full access with nothing asked.
 */
export function codexModeSettings(mode: SessionPermissionMode): {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  approvalPolicy: "on-request" | "never";
  sandboxPolicy: Record<string, unknown>;
} {
  if (mode === "plan") return { sandbox: "read-only", approvalPolicy: "on-request", sandboxPolicy: { type: "readOnly", networkAccess: false } };
  if (mode === "bypassPermissions") return { sandbox: "danger-full-access", approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };
  return {
    sandbox: "workspace-write",
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Deep-merge two Codex config overrides; `b` wins where both set a value. */
function mergeConfig(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    const prev = out[key];
    out[key] = isPlainObject(prev) && isPlainObject(value) ? mergeConfig(prev, value) : value;
  }
  return out;
}

export class CodexAgentSession implements ProviderSession {
  readonly provider: string;

  private child: ChildProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private threadId: string | undefined;
  private currentTurnId: string | undefined;
  private queue: AsyncQueue<AgentEvent> | null = null;
  private lastUsage: Usage | undefined;
  /** When a used-up rate-limit window resets (epoch seconds), from account/rateLimits/updated. */
  private limitResetsAt: number | undefined;
  private opening: Promise<void> | undefined;
  private closed = false;
  private sending = false;
  private turnAbort: AbortController | undefined;
  private readonly reasoningEmitted = new Map<string, number>();
  private readonly incoming = new Map<number | string, AbortController>();
  /** Item text already emitted as deltas, so item/completed only fills gaps. */
  private readonly emitted = new Map<string, number>();
  /** Threads this session's agents spawned (and theirs, all the way down):
   *  their work is forwarded tagged with the thread instead of dropped. */
  private readonly subThreads = new Set<string>();
  /** The permission mode asked for, and whether the thread has yet to hear of a change. */
  private mode: SessionPermissionMode | undefined;
  private modeChanged = false;
  /** Latest context occupancy and the model's window, from thread/tokenUsage/updated. */
  private contextTokens: number | undefined;
  private contextWindow: number | undefined;

  constructor(private readonly config: CodexSessionConfig) {
    this.provider = config.id ?? "codex";
    this.mode = config.options.permissionMode;
  }

  get id(): string | undefined {
    return this.threadId;
  }

  private fail(err: Error): void {
    this.turnAbort?.abort();
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
    this.queue?.fail(err);
    this.queue = null;
  }

  private classify(err: unknown): Error {
    const message = err instanceof Error ? err.message : String(err);
    if (looksLikeAuthFailure(message)) {
      return new AuthRequiredError(this.provider, this.config.loginCommand, message.slice(0, 200));
    }
    return classifyProviderFailure(this.provider, this.config.loginCommand, err);
  }

  private request(method: string, params: unknown): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child?.stdin?.writable) return Promise.reject(new ProviderError(this.provider, "app-server is not running"));
    const id = this.nextId++;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  }

  private respond(id: number | string, result: unknown): void {
    if (this.incoming.get(id)?.signal.aborted) return;
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  }

  private notify(method: string, params: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private ensureOpen(): Promise<void> {
    this.opening ??= this.open();
    return this.opening;
  }

  private async open(): Promise<void> {
    const { executable, env, options } = this.config;
    const child = spawnCli(executable, ["app-server"], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
      if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
    });
    // EPIPE from a dying app-server must not become an uncaught exception
    // in the host; the exit handler below is what reports the death.
    child.stdin?.on("error", (err) => debug("codex", "app-server closed its stdin early", err));
    child.on("error", (err) => this.fail(this.classify(err)));
    child.on("exit", (code) => {
      if (this.closed) return;
      this.fail(this.classify(new Error(`codex app-server exited with code ${code}${stderr ? `: ${stderr.trim().slice(-400)}` : ""}`)));
    });
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      let msg: RpcMessage;
      try {
        msg = JSON.parse(line) as RpcMessage;
      } catch {
        return;
      }
      // This runs on the readline event loop: anything a handler throws
      // is an uncaught exception in the host process, not a failed turn.
      try {
        this.dispatch(msg);
      } catch (err) {
        debug("codex", `dropped an app-server message the session could not handle (${msg.method ?? `response ${String(msg.id)}`})`, err);
      }
    });

    await this.request("initialize", {
      clientInfo: { name: this.config.options.appName ?? "yagami", title: this.config.options.appName ?? "yagami", version: VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.notify("initialized", {});

    const native = (options.native ?? {}) as CodexNative;
    const isolation = options.parity === "isolated" ? await this.isolation(options.cwd, options.mcpServers) : undefined;
    const config = codexMcpConfig(mergeConfig(isolation, native.config), options.mcpServers);
    const fromMode = this.mode ? codexModeSettings(this.mode) : undefined;
    const approvalPolicy = native.approvalPolicy ?? fromMode?.approvalPolicy;
    const sandbox = native.sandbox ?? fromMode?.sandbox;
    this.modeChanged = false;
    const overrides = {
      cwd: options.cwd,
      ...(options.model ? { model: options.model } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(sandbox ? { sandbox } : {}),
      ...(config ? { config } : {}),
      ...(options.systemPrompt ? { developerInstructions: options.systemPrompt } : {}),
    };
    if (options.resume && (options.fork || options.forkAt)) {
      const forked = await this.request("thread/fork", {
        threadId: options.resume,
        ...(options.forkAt ? { lastTurnId: options.forkAt } : {}),
        ...overrides,
      });
      this.threadId = (forked["thread"] as { id?: string } | undefined)?.id;
      if (!this.threadId) throw new ProviderError(this.provider, "thread/fork returned no thread id");
      return;
    }
    if (options.resume) {
      // A failed resume must never erase the caller's conversation by
      // quietly starting an empty thread (network and auth errors included).
      const resumed = await this.request("thread/resume", { threadId: options.resume, ...overrides });
      this.threadId = (resumed["thread"] as { id?: string } | undefined)?.id ?? options.resume;
      return;
    }
    const started = await this.request("thread/start", overrides);
    this.threadId = (started["thread"] as { id?: string } | undefined)?.id;
    if (!this.threadId) throw new ProviderError(this.provider, "thread/start returned no thread id");
  }

  /**
   * `parity: "isolated"`: none of the user's own tools. Every MCP server in
   * their config, as Codex resolves it for `cwd`, is switched off for the
   * thread, and so are plugins and apps. The rest of config.toml still
   * applies; Codex has no switch for that.
   */
  private async isolation(cwd: string, keep: Record<string, McpServerSpec> | undefined): Promise<Record<string, unknown>> {
    const read = await this.request("config/read", { cwd });
    const servers = (read["config"] as { mcp_servers?: Record<string, unknown> } | undefined)?.mcp_servers ?? {};
    return {
      features: { plugins: false, apps: false },
      mcp_servers: Object.fromEntries(
        Object.keys(servers)
          .filter((name) => !keep?.[name])
          .map((name) => [name, { enabled: false }]),
      ),
    };
  }

  // ── inbound traffic ────────────────────────────────────────────────

  private dispatch(msg: RpcMessage): void {
    // responses to our requests
    if (msg.method === undefined && msg.id !== undefined) {
      const pending = this.pending.get(msg.id as number);
      if (!pending) return;
      this.pending.delete(msg.id as number);
      if (msg.error) pending.reject(this.classify(new Error(msg.error.message ?? "codex error")));
      else pending.resolve(msg.result ?? {});
      return;
    }
    if (!msg.method) return;
    // server-initiated requests (approvals and friends) carry an id
    if (msg.id !== undefined) {
      const id = msg.id;
      const controller = new AbortController();
      const parent = this.turnAbort?.signal;
      const cancel = () => controller.abort();
      if (parent?.aborted) controller.abort();
      else parent?.addEventListener("abort", cancel, { once: true });
      this.incoming.set(id, controller);
      void this.handleServerRequest(msg.method, id, msg.params ?? {}, controller.signal)
        .finally(() => {
          parent?.removeEventListener("abort", cancel);
          this.incoming.delete(id);
        })
        .catch((err: unknown) => debug("codex", `could not answer the app-server's ${msg.method} request`, err));
      return;
    }
    this.handleNotification(msg.method, msg.params ?? {});
  }

  private push(event: AgentEvent): void {
    this.queue?.push(event);
  }

  /** A thread started: one of ours when its parent is this session's thread
   *  or a thread already ours (an agent's own agent). */
  private adoptThread(thread: Record<string, unknown> | undefined): void {
    const id = thread?.["id"];
    if (typeof id !== "string") return;
    const spawn = (thread?.["source"] as { subAgent?: { thread_spawn?: { parent_thread_id?: unknown } } } | undefined)
      ?.subAgent?.thread_spawn;
    const parent = thread?.["parentThreadId"] ?? spawn?.parent_thread_id;
    if (typeof parent === "string" && (parent === this.threadId || this.subThreads.has(parent))) this.subThreads.add(id);
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === "thread/started") {
      this.adoptThread(params["thread"] as Record<string, unknown> | undefined);
      return;
    }
    const thread = params["threadId"];
    if (thread !== undefined && thread !== this.threadId) {
      // A subagent's thread: what it does reaches the host tagged with the
      // thread, whole items only (its deltas would interleave with the
      // reply's). Its own turn ending is not this turn ending, and a thread
      // that is nobody's here stays dropped.
      if (typeof thread === "string" && this.subThreads.has(thread) && (method === "item/started" || method === "item/completed")) {
        this.handleItem(params["item"] as Record<string, unknown> | undefined, method === "item/completed", thread);
      }
      return;
    }
    if (this.currentTurnId && typeof params["turnId"] === "string" && params["turnId"] !== this.currentTurnId) return;
    switch (method) {
      case "serverRequest/resolved": {
        const requestId = params["requestId"];
        if (typeof requestId === "string" || typeof requestId === "number") this.incoming.get(requestId)?.abort();
        break;
      }
      case "item/agentMessage/delta": {
        const itemId = String(params["itemId"]);
        const delta = params["delta"];
        if (typeof delta !== "string") break;
        this.emitted.set(itemId, (this.emitted.get(itemId) ?? 0) + delta.length);
        this.push({ type: "text", text: delta, messageId: itemId });
        break;
      }
      case "item/reasoning/summaryTextDelta": {
        const delta = params["delta"];
        if (typeof delta !== "string") break;
        const key = `${String(params["itemId"])}:${String(params["summaryIndex"] ?? 0)}`;
        this.reasoningEmitted.set(key, (this.reasoningEmitted.get(key) ?? 0) + delta.length);
        this.push({ type: "thinking", text: delta });
        break;
      }
      case "item/started":
      case "item/completed": {
        this.handleItem(params["item"] as Record<string, unknown>, method === "item/completed");
        break;
      }
      case "thread/tokenUsage/updated": {
        const usage = params["tokenUsage"] as { last?: Record<string, number>; modelContextWindow?: unknown; model_context_window?: unknown } | undefined;
        const last = usage?.last;
        if (last) {
          this.lastUsage = {
            input_tokens: last["inputTokens"] ?? 0,
            output_tokens: last["outputTokens"] ?? 0,
            cache_read_input_tokens: last["cachedInputTokens"] ?? 0,
            cache_creation_input_tokens: last["cacheWriteInputTokens"] ?? 0,
          };
        }
        // occupancy is the latest request's whole context: what went in plus what came out
        const total = last ? (typeof last["totalTokens"] === "number" ? last["totalTokens"] : (last["inputTokens"] ?? 0) + (last["outputTokens"] ?? 0)) : undefined;
        const windowRaw = usage?.modelContextWindow ?? usage?.model_context_window;
        const window = typeof windowRaw === "number" && windowRaw > 0 ? windowRaw : undefined;
        if (total !== undefined) this.contextTokens = total;
        if (window !== undefined) this.contextWindow = window;
        if (total !== undefined || window !== undefined) {
          this.push({
            type: "context",
            ...(this.contextTokens !== undefined ? { tokens: this.contextTokens } : {}),
            ...(this.contextWindow !== undefined ? { window: this.contextWindow } : {}),
          });
        }
        break;
      }
      case "turn/plan/updated": {
        const steps = Array.isArray(params["plan"]) ? params["plan"] : [];
        this.push({
          type: "plan",
          plan: {
            ...(typeof params["explanation"] === "string" ? { explanation: params["explanation"] } : {}),
            entries: steps.flatMap((value) => {
              const step = value as Record<string, unknown>;
              if (typeof step["step"] !== "string") return [];
              return [{
                content: step["step"],
                status: codexPlanStatus(step["status"]),
              }];
            }),
          },
        });
        break;
      }
      case "turn/completed": {
        const turn = params["turn"] as
          | { id?: string; status?: string; error?: { message?: string; codexErrorInfo?: unknown } | null }
          | undefined;
        if (!turn) break;
        const turnId = turn.id;
        if (this.currentTurnId && turnId && turnId !== this.currentTurnId) break;
        const queue = this.queue;
        this.queue = null;
        this.currentTurnId = undefined;
        this.turnAbort?.abort();
        if (!queue) break;
        if (turn.status === "failed") {
          const message = turn.error?.message ?? "turn failed";
          queue.fail(
            isUsageLimit(turn.error?.codexErrorInfo, message)
              ? new UsageLimitError(this.provider, this.limitResetsAt, message)
              : this.classify(new Error(message)),
          );
        } else {
          queue.push({
            type: "done",
            ...(this.lastUsage ? { usage: this.lastUsage } : {}),
            ...(this.contextTokens !== undefined ? { contextTokens: this.contextTokens } : {}),
            ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
            stopReason: turn.status === "interrupted" ? "interrupted" : "end_turn",
          });
          queue.end();
        }
        break;
      }
      case "account/rateLimits/updated": {
        const resets = exhaustedResetsAt(params["rateLimits"]);
        if (resets !== undefined) this.limitResetsAt = resets;
        break;
      }
      case "error": {
        // non-fatal server chatter; the turn's fate rides turn/completed
        this.push({ type: "raw", provider: this.provider, payload: { method, params } });
        break;
      }
      default:
        break;
    }
  }

  /** Normalize thread items into tool_call / thinking events — tagged with
   *  `thread` when the item is a subagent's, from one of its threads. */
  private handleItem(item: Record<string, unknown> | undefined, completed: boolean, thread?: string): void {
    if (!item) return;
    const id = String(item["id"] ?? "");
    const push = (event: AgentEvent) => {
      this.push(thread && (event.type === "text" || event.type === "thinking" || event.type === "tool_call") ? { ...event, thread } : event);
    };
    switch (item["type"]) {
      case "agentMessage": {
        if (!completed) break;
        // fill in whatever the deltas didn't cover (non-streaming paths)
        const text = String(item["text"] ?? "");
        const seen = thread ? 0 : (this.emitted.get(id) ?? 0);
        if (text.length > seen) push({ type: "text", text: text.slice(seen), messageId: id });
        this.emitted.delete(id);
        break;
      }
      case "reasoning": {
        if (!completed) break;
        const summaries = (item["summary"] as string[] | undefined) ?? [];
        summaries.forEach((summary, index) => {
          const key = `${id}:${index}`;
          const seen = thread ? 0 : (this.reasoningEmitted.get(key) ?? 0);
          if (summary.length > seen) push({ type: "thinking", text: summary.slice(seen) });
          this.reasoningEmitted.delete(key);
        });
        break;
      }
      case "commandExecution": {
        const failed = item["status"] === "failed" || item["status"] === "declined";
        push({
          type: "tool_call",
          id,
          name: "shell",
          status: completed ? (failed ? "failed" : "completed") : "started",
          title: String(item["command"] ?? "command"),
          kind: "execute",
          input: { command: item["command"], cwd: item["cwd"] },
          ...(completed ? { output: { output: item["aggregatedOutput"], exitCode: item["exitCode"] } } : {}),
        });
        break;
      }
      case "fileChange": {
        const changes = (item["changes"] as Array<{ path?: string }> | undefined) ?? [];
        const failed = item["status"] === "failed" || item["status"] === "declined";
        push({
          type: "tool_call",
          id,
          name: "apply_patch",
          status: completed ? (failed ? "failed" : "completed") : "started",
          title: changes.map((c) => c.path).filter(Boolean).join(", ") || "file changes",
          kind: "edit",
          input: { changes },
        });
        break;
      }
      case "mcpToolCall": {
        const failed = item["status"] === "failed";
        const result = item["result"] as { content?: unknown } | null | undefined;
        const error = item["error"] as { message?: unknown } | null | undefined;
        push({
          type: "tool_call",
          id,
          name: `${String(item["server"] ?? "mcp")}.${String(item["tool"] ?? "tool")}`,
          status: completed ? (failed ? "failed" : "completed") : "started",
          kind: "other",
          input: item["arguments"],
          ...(completed ? { output: failed ? error?.message : result?.content } : {}),
        });
        break;
      }
      case "webSearch": {
        push({
          type: "tool_call",
          id,
          name: "web_search",
          status: completed ? "completed" : "started",
          kind: "fetch",
          input: { query: item["query"] },
        });
        break;
      }
      case "dynamicToolCall": {
        const failed = item["status"] === "failed" || item["success"] === false;
        const namespace = typeof item["namespace"] === "string" ? `${item["namespace"]}.` : "";
        push({
          type: "tool_call",
          id,
          name: `${namespace}${String(item["tool"] ?? "tool")}`,
          status: completed ? (failed ? "failed" : "completed") : "started",
          kind: "other",
          input: item["arguments"],
          ...(completed ? { output: item["contentItems"] } : {}),
        });
        break;
      }
      case "collabAgentToolCall": {
        const status = item["status"];
        const failed = status === "failed" || status === "interrupted";
        const tool = collabToolName(item["tool"]);
        // the spawned thread is ours from the call that made it, whether or
        // not the server also announces it with thread/started
        if (tool === "spawn_agent" && Array.isArray(item["receiverThreadIds"])) {
          for (const receiver of item["receiverThreadIds"]) if (typeof receiver === "string") this.subThreads.add(receiver);
        }
        push({
          type: "tool_call",
          id,
          name: tool,
          status: completed ? (failed ? "failed" : "completed") : "started",
          title: typeof item["prompt"] === "string" && item["prompt"] ? item["prompt"] : tool,
          kind: "other",
          input: {
            prompt: item["prompt"],
            model: item["model"],
            effort: item["reasoningEffort"],
            receiverThreadIds: item["receiverThreadIds"],
          },
          ...(completed ? { output: item["agentsStates"] } : {}),
        });
        break;
      }
      case "imageView": {
        push({
          type: "tool_call",
          id,
          name: "read_file",
          status: completed ? "completed" : "started",
          title: String(item["path"] ?? "image"),
          kind: "read",
          input: { path: item["path"] },
        });
        break;
      }
      case "plan":
        // a subagent's plan is its own business — it is not this session's
        if (!thread && completed && typeof item["text"] === "string") {
          push({ type: "plan", plan: { id, markdown: item["text"] } });
        }
        break;
      case "userMessage":
        break;
      default:
        if (!thread) push({ type: "raw", provider: this.provider, payload: item });
        break;
    }
  }

  // ── approvals: forwarded to the host, answered like the TUI would ──

  /**
   * What the permission mode answers by itself, before the host is asked:
   * bypass allows everything, plan refuses edits and commands (anything
   * past the read-only sandbox), acceptEdits allows edits.
   */
  private modeDecision(request: SessionPermissionRequest): SessionPermissionDecision | undefined {
    if (this.mode === "bypassPermissions") return "allow";
    if (this.mode === "plan" && (request.kind === "edit" || request.kind === "execute")) return "deny";
    if (this.mode === "acceptEdits" && request.kind === "edit") return "allow";
    return undefined;
  }

  private async decide(request: SessionPermissionRequest, signal?: AbortSignal): Promise<SessionPermissionDecision> {
    if (signal?.aborted) return "deny";
    const automatic = this.modeDecision(request);
    if (automatic) {
      this.push({ type: "permission", request, decision: automatic });
      return automatic;
    }
    try {
      const decision = await this.config.options.permissions.decide(request, signal);
      this.push({ type: "permission", request, decision });
      return decision;
    } catch (err) {
      debug("codex", `the host's permission handler failed; denying ${request.tool}`, err);
      return "deny";
    }
  }

  private async handleServerRequest(method: string, id: number | string, params: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    switch (method) {
      case "item/commandExecution/requestApproval": {
        const decision = await this.decide({
          provider: this.provider,
          ...(this.threadId ? { sessionId: this.threadId } : {}),
          tool: "shell",
          kind: "execute",
          title: String(params["command"] ?? "command"),
          input: { command: params["command"], cwd: params["cwd"], reason: params["reason"] },
          raw: params,
        }, signal);
        this.respond(id, {
          decision: decision === "allow" ? "accept" : decision === "allow_always" ? "acceptForSession" : "decline",
        });
        break;
      }
      case "item/fileChange/requestApproval": {
        const decision = await this.decide({
          provider: this.provider,
          ...(this.threadId ? { sessionId: this.threadId } : {}),
          tool: "apply_patch",
          kind: "edit",
          title: String(params["reason"] ?? "apply file changes"),
          input: { reason: params["reason"], grantRoot: params["grantRoot"] },
          raw: params,
        }, signal);
        this.respond(id, {
          decision: decision === "allow" ? "accept" : decision === "allow_always" ? "acceptForSession" : "decline",
        });
        break;
      }
      case "item/permissions/requestApproval": {
        const requested = params["permissions"] as Record<string, unknown> | undefined;
        const decision = await this.decide({
          provider: this.provider,
          ...(this.threadId ? { sessionId: this.threadId } : {}),
          tool: "permissions",
          kind: "other",
          title: String(params["reason"] ?? "extra permissions"),
          input: requested,
          raw: params,
        }, signal);
        const granted = decision === "allow" || decision === "allow_always";
        this.respond(id, {
          permissions: granted ? { network: requested?.["network"] ?? undefined, fileSystem: requested?.["fileSystem"] ?? undefined } : {},
          scope: decision === "allow_always" ? "session" : "turn",
        });
        break;
      }
      // legacy approval shapes, still sent by some codepaths
      case "execCommandApproval":
      case "applyPatchApproval": {
        const decision = await this.decide({
          provider: this.provider,
          ...(this.threadId ? { sessionId: this.threadId } : {}),
          tool: method === "execCommandApproval" ? "shell" : "apply_patch",
          kind: method === "execCommandApproval" ? "execute" : "edit",
          title: String(params["command"] ?? params["reason"] ?? "approval"),
          input: params,
          raw: params,
        }, signal);
        this.respond(id, {
          decision:
            decision === "allow"
              ? "approved"
              : decision === "allow_always"
                ? "approved_for_session"
                : { denied: { rejection: "denied by the user" } },
        });
        break;
      }
      case "item/tool/requestUserInput": {
        const response = await this.input(codexQuestionRequest(this.provider, this.threadId, params), signal);
        const values = response.action === "accept" ? response.values ?? {} : {};
        this.respond(id, {
          answers: Object.fromEntries(
            Object.entries(values).map(([key, value]) => [
              key,
              { answers: (Array.isArray(value) ? value : [value]).map(String) },
            ]),
          ),
        });
        break;
      }
      case "mcpServer/elicitation/request": {
        // Codex asks before running an MCP tool through an elicitation; that
        // is a permission question, so it goes to the permission handler.
        const approval = mcpApprovalOf(params);
        if (approval) {
          const decision = await this.decide({
            provider: this.provider,
            ...(this.threadId ? { sessionId: this.threadId } : {}),
            tool: approval.tool,
            server: approval.server,
            kind: "other",
            title: approval.title,
            input: approval.input,
            raw: params,
          }, signal);
          const allowed = decision === "allow" || decision === "allow_always";
          this.respond(id, { action: allowed ? "accept" : "decline", content: null, _meta: null });
          break;
        }
        const response = await this.input(elicitationRequest(this.provider, this.threadId, params), signal);
        this.respond(id, { ...elicitationResponse(response), _meta: null });
        break;
      }
      case "currentTime/read": {
        this.respond(id, { currentTimeAt: Math.floor(Date.now() / 1000) });
        break;
      }
      default: {
        // unknown server request — decline rather than hang the turn
        this.child?.stdin?.write(
          `${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported request: ${method}` } })}\n`,
        );
        break;
      }
    }
  }

  private async input(request: SessionInputRequest, signal?: AbortSignal): Promise<SessionInputResponse> {
    const handler = this.config.options.input;
    if (!handler) return declineInput();
    try {
      if (signal?.aborted) return { action: "cancel" };
      return await handler.respond(request, signal);
    } catch (err) {
      debug("codex", "the host's input handler failed; cancelling the request", err);
      return { action: "cancel" };
    }
  }

  // ── the ProviderSession surface ────────────────────────────────────

  async *send(input: string | ContentBlockParam[]): AsyncGenerator<AgentEvent, void, undefined> {
    if (this.closed) throw new ProviderError(this.provider, "session is closed");
    if (this.sending) throw new ProviderError(this.provider, "a turn is already running");
    // Claim the turn before the first await: two cold sends otherwise both
    // pass the guard and replace each other's event queue after initialize.
    this.sending = true;
    const controller = new AbortController();
    this.turnAbort = controller;
    let cleanup = () => {};
    const queue = new AsyncQueue<AgentEvent>();
    try {
      await this.ensureOpen();
      if (controller.signal.aborted) {
        yield { type: "done", stopReason: "interrupted" };
        return;
      }
      const blocks = typeof input === "string" ? [{ type: "text", text: input } as ContentBlockParam] : input;
      const images = writeTempImages(blocks);
      cleanup = images.cleanup;
      const items: Array<Record<string, unknown>> = [];
      for (const block of blocks) {
        if (block.type === "text" && typeof block.text === "string") {
          items.push({ type: "text", text: block.text, text_elements: [] });
        }
      }
      for (const p of images.paths) items.push({ type: "localImage", path: p });
      if (items.length === 0) items.push({ type: "text", text: "", text_elements: [] });

      this.queue = queue;
      this.lastUsage = undefined;
      this.emitted.clear();
      this.reasoningEmitted.clear();
      // a mode switched mid-session reaches Codex with the next turn, and stays
      const modeOverride = this.mode && this.modeChanged ? codexModeSettings(this.mode) : undefined;
      this.modeChanged = false;
      const result = await this.request("turn/start", {
        threadId: this.threadId,
        input: items,
        ...(modeOverride ? { approvalPolicy: modeOverride.approvalPolicy, sandboxPolicy: modeOverride.sandboxPolicy } : {}),
        ...(this.config.options.effort ? { effort: this.config.options.effort } : {}),
      });
      const turnId = (result["turn"] as { id?: string } | undefined)?.id;
      // A short turn may finish before the RPC continuation runs.
      if (this.queue === queue) this.currentTurnId = turnId;
      if (controller.signal.aborted && this.currentTurnId) await this.interrupt();
      yield { type: "session", sessionId: this.threadId! };
      if (turnId) yield { type: "turn", id: turnId };
      for await (const event of queue) yield event;
    } finally {
      cleanup();
      controller.abort();
      // A caller that stops reading the generator also stops the model.
      if (this.queue === queue) await this.interrupt();
      if (this.queue === queue) this.queue = null;
      this.currentTurnId = undefined;
      this.turnAbort = undefined;
      this.sending = false;
    }
  }

  async interrupt(): Promise<void> {
    // Send cancellation before releasing waiting host handlers, so a late
    // answer cannot complete the turn ahead of the interruption.
    const request = this.threadId && this.currentTurnId
      ? this.request("turn/interrupt", { threadId: this.threadId, turnId: this.currentTurnId }).catch(() => {})
      : Promise.resolve();
    this.turnAbort?.abort();
    await request;
  }

  /** Applied from the next turn: Codex takes sandbox and approval policy at turn start. */
  async setPermissionMode(mode: SessionPermissionMode): Promise<void> {
    if (mode === this.mode) return;
    this.mode = mode;
    // open() clears this as it starts the thread in the current mode
    this.modeChanged = true;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.fail(new ProviderError(this.provider, "session closed"));
    killTree(this.child);
    this.child = undefined;
  }
}

function collabToolName(value: unknown): string {
  const names: Record<string, string> = {
    spawnAgent: "spawn_agent",
    sendInput: "send_input",
    resumeAgent: "resume_agent",
    closeAgent: "close_agent",
    sendMessage: "send_message",
    followupTask: "followup_task",
    interruptAgent: "interrupt_agent",
    listAgents: "list_agents",
  };
  return names[String(value)] ?? String(value ?? "agent");
}

function codexPlanStatus(value: unknown): SessionPlanStatus {
  return value === "completed" ? "completed" : value === "inProgress" || value === "in_progress" ? "in_progress" : "pending";
}

function codexQuestionRequest(provider: string, sessionId: string | undefined, raw: Record<string, unknown>): SessionInputRequest {
  const questions = Array.isArray(raw["questions"]) ? raw["questions"] : [];
  const fields: SessionInputField[] = questions.flatMap((value) => {
    const question = value as Record<string, unknown>;
    if (typeof question["id"] !== "string" || typeof question["question"] !== "string") return [];
    const choices = Array.isArray(question["options"])
      ? question["options"].flatMap((option) => {
          const item = option as Record<string, unknown>;
          if (typeof item["label"] !== "string") return [];
          return [{
            value: item["label"],
            label: item["label"],
            ...(typeof item["description"] === "string" ? { description: item["description"] } : {}),
          }];
        })
      : [];
    return [{
      id: question["id"],
      label: question["question"],
      ...(typeof question["header"] === "string" ? { description: question["header"] } : {}),
      type: choices.length > 0 ? "select" : "string",
      required: true,
      secret: question["isSecret"] === true,
      allowOther: question["isOther"] === true,
      ...(choices.length > 0 ? { options: choices } : {}),
    }];
  });
  return {
    provider,
    ...(sessionId ? { sessionId } : {}),
    kind: "questions",
    message: fields.length === 1 ? fields[0]!.label : "Input requested",
    fields,
    blocking: raw["isBlocking"] !== false,
    raw,
  };
}
