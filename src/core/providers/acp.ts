import type { ChildProcess } from "node:child_process";
import { spawnCli, spawnCliSync } from "../launch.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { PassThrough, Readable, Writable } from "node:stream";
// The unstable entry: the stable one strips fields yagami reads — a
// session's configOptions (models, effort levels) and a turn's usage.
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  type CancelNotification,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from "@agentclientprotocol/sdk/unstable";
import type { ContentBlock as AcpContentBlock, HttpHeader, McpServer } from "@agentclientprotocol/sdk/unstable";
import { resolveExecutable } from "../executable.js";
import {
  classifyProviderFailure,
  describeFailure,
  looksLikeAuthFailure,
  looksLikeUsageLimit,
  AuthRequiredError,
  ProviderError,
  UsageLimitError,
  YagamiError,
} from "../errors.js";
import { parseAntigravityUsage, parseGrokUsage, parseMuseUsage, parseVibeAccount, readKimiUsage, readOpenCodeLimits, runCli } from "../usage.js";
import { declineInput, elicitationRequest, elicitationResponse } from "../interaction.js";
import { debug } from "../log.js";
import type { EngineModel } from "../models.js";
import type { McpServerSpec } from "../mcp.js";
import type {
  AgentEvent,
  PlanUsage,
  Provider,
  ProviderCapabilities,
  ProviderStatus,
  ProviderSession,
  ProviderSessionOptions,
  SessionPermissionDecision,
  SessionPermissionMode,
  SessionPermissionRequest,
  SessionPlan,
  SessionPlanEntry,
  SessionProvider,
  TurnEvent,
  TurnRequest,
} from "../provider.js";
import type { ContentBlockParam, Usage } from "../types.js";
import { killTree } from "./process.js";
import { AsyncQueue } from "./queue.js";
import { VERSION } from "../../version.js";

export interface AcpHandlers {
  onUpdate?: (n: SessionNotification) => void;
  onPermission?: (p: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
  onInput?: (p: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
}

/**
 * Where an ACP harness reports its plan windows: an ACP extension method
 * (grok, vibe), its own CLI (antigravity, muse), its local server
 * (opencode), or its quota API on the stored sign-in (kimi).
 */
export type AcpUsageSource = "grok" | "vibe" | "kimi" | "muse" | "antigravity" | "opencode";

/** The agent-side calls yagami makes over a connection. */
export interface AcpAgent {
  newSession(params: NewSessionRequest): Promise<NewSessionResponse>;
  resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse>;
  prompt(params: PromptRequest): Promise<PromptResponse>;
  cancel(params: CancelNotification): Promise<void>;
  setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse>;
  setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse>;
  /** A method outside the typed set (an older agent's `session/set_model`). */
  request(method: string, params: unknown): Promise<unknown>;
}

/** A live ACP agent process plus its negotiated connection. */
export interface AcpConnection {
  agent: AcpAgent;
  init: InitializeResponse;
  setHandlers(handlers: AcpHandlers): void;
  close(): void;
}

export interface AcpProviderOptions {
  id: string;
  label: string;
  /** Executable name or path, resolved like any other CLI. */
  command: string;
  args?: string[];
  /** Explicit executable path override (wins over `command`). */
  path?: string;
  env?: Record<string, string>;
  /**
   * Extra environment for completion turns and probes only — what holds the
   * agent to reading (Grok's `GROK_SANDBOX=read-only`). Interactive sessions
   * (`openSession`) run without it.
   */
  turnEnv?: Record<string, string>;
  /**
   * The session mode completion turns run in, for an agent whose "plan"
   * mode is not a read-only way of answering. Antigravity's turns every
   * prompt into a planning exercise that ends without a reply; its "default"
   * mode answers, and asks before each edit or command. Omitted: a
   * plan/read-only/ask mode when the agent offers one.
   */
  turnMode?: string;
  workDir?: string;
  appName?: string;
  /** Id of the session config option that selects the model (default "model"). */
  modelConfigId?: string;
  /** Agent use only, never the model API (see ProviderCapabilities.agentOnly). */
  agentOnly?: boolean;
  /** Where the agent reports its plan windows; omitted, `limits()` has none. */
  usage?: AcpUsageSource;
  /** Accepts streamable-HTTP MCP servers in newSession/resumeSession even if omitted from initialize.mcpCapabilities. */
  httpMcp?: boolean;
  /** Advertises native system-prompt append (e.g. Antigravity's `_meta.antigravity.systemPrompt.append`). */
  nativeSystemPrompt?: boolean;
  loginCommand?: string;
  installHint?: string;
  /** Test seam: replaces process spawning. */
  connect?: (cwd: string) => Promise<AcpConnection>;
  /** How long a spawned agent gets to finish the ACP handshake before it is
   *  killed (default 30 s). */
  handshakeTimeoutMs?: number;
  /** How long a model-list or version probe may take end to end before the
   *  agent is closed and the probe fails (default 20 s). */
  probeTimeoutMs?: number;
}

const HANDSHAKE_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 20_000;
/** A sign-in check is for a list on screen: it gets less time than a model probe. */
const STATUS_TIMEOUT_MS = 12_000;

/**
 * Translate session MCP server specs into ACP `newSession` servers. They are
 * streamable-HTTP endpoints, which an agent accepts when it advertises
 * `mcpCapabilities.http` (or when `allowHttp` is set for an agent known to
 * support HTTP MCP despite omitting the capability flag, such as `agy acp`);
 * otherwise this throws rather than silently opening a session without the tools.
 */
export function acpMcpServers(
  id: string,
  init: InitializeResponse,
  specs: Record<string, McpServerSpec> | undefined,
  allowHttp = false,
): McpServer[] {
  if (!specs || Object.keys(specs).length === 0) return [];
  const http =
    allowHttp ||
    (init.agentCapabilities as { mcpCapabilities?: { http?: boolean } } | undefined)?.mcpCapabilities?.http === true;
  if (!http) throw new ProviderError(id, "this agent cannot connect to HTTP MCP servers");
  return Object.entries(specs).map(([name, spec]) => ({
    type: "http",
    name,
    url: spec.url,
    headers: Object.entries(spec.headers ?? {}).map(([n, value]): HttpHeader => ({ name: n, value })),
  }));
}

/** Pick the most conservative option an agent offers for a permission ask. */
export function rejectOption(p: RequestPermissionRequest): RequestPermissionResponse {
  const pick =
    p.options.find((o) => o.kind === "reject_once") ??
    p.options.find((o) => o.kind === "reject_always") ??
    p.options[0];
  if (!pick) return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: pick.optionId } };
}

/**
 * Any agent speaking the Agent Client Protocol over stdio — OpenCode,
 * Gemini CLI, Copilot, Cursor, Qwen Code, Kimi, Goose, and anything in the
 * ACP registry. One adapter, many harnesses.
 */
export class AcpProvider implements SessionProvider {
  readonly id: string;
  readonly label: string;
  readonly executable: string;
  readonly loginCommand: string;
  readonly capabilities: ProviderCapabilities = {
    resume: true,
    fork: false,
    images: true,
    documents: false,
    systemPrompt: false,
    thinking: false,
    effort: true,
    streaming: "tokens",
    serverTools: false,
    mcpServers: false,
  };
  readonly sessionCapabilities: {
    readonly fork: false;
    readonly mcpServers?: boolean;
    readonly nativeSystemPrompt?: boolean;
  };

  private readonly args: string[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly turnEnv: NodeJS.ProcessEnv;
  private readonly turnMode: string | undefined;
  private readonly httpMcp: boolean;
  private readonly workDir: string;
  private readonly appName: string;
  private readonly modelConfigId: string;
  /** Connects for a completion turn or probe: the agent held to reading. */
  private readonly connectImpl: (cwd: string) => Promise<AcpConnection>;
  /** Connects for an interactive session: the agent as its user runs it. */
  private readonly connectSession: (cwd: string, extraArgs?: string[]) => Promise<AcpConnection>;
  private readonly handshakeTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  /** Context sizes agents reported while running a model, by model id. */
  private readonly observedContexts = new Map<string, number>();

  constructor(options: AcpProviderOptions) {
    this.id = options.id;
    this.label = options.label;
    this.loginCommand = options.loginCommand ?? `${options.command} (sign in per its docs)`;
    this.executable = options.connect
      ? options.path ?? options.command
      : resolveExecutable(options.id, options.command, options.installHint ?? `Install \`${options.command}\` and sign in.`, {
          ...(options.path ? { explicit: options.path } : {}),
        });
    this.args = options.args ?? [];
    this.env = { ...process.env, ...options.env };
    this.turnEnv = { ...this.env, ...options.turnEnv };
    this.turnMode = options.turnMode;
    this.httpMcp = options.httpMcp ?? false;
    this.sessionCapabilities = {
      fork: false,
      ...(this.httpMcp ? { mcpServers: true } : {}),
      ...(options.nativeSystemPrompt ? { nativeSystemPrompt: true } : {}),
    };
    this.workDir = options.workDir ?? path.join(os.tmpdir(), "yagami-workspace");
    this.appName = options.appName ?? "yagami";
    this.modelConfigId = options.modelConfigId ?? "model";
    if (options.agentOnly) this.capabilities.agentOnly = true;
    this.usageSource = options.usage;
    this.connectImpl = options.connect ?? ((cwd) => this.spawnConnection(cwd, this.turnEnv));
    this.connectSession = options.connect ?? ((cwd, extraArgs) => this.spawnConnection(cwd, this.env, extraArgs));
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
    fs.mkdirSync(this.workDir, { recursive: true });
  }

  private spawnConnection(cwd: string, env: NodeJS.ProcessEnv, extraArgs?: string[]): Promise<AcpConnection> {
    return new Promise<AcpConnection>((resolve, reject) => {
      let child: ChildProcess;
      try {
        const args = extraArgs?.length ? [...this.args, ...extraArgs] : this.args;
        child = spawnCli(this.executable, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
      } catch (err) {
        reject(classifyProviderFailure(this.id, this.loginCommand, err));
        return;
      }
      let stderr = "";
      const noteNoise = (d: string) => {
        stderr += d;
        if (stderr.length > 16_000) stderr = stderr.slice(-8_000);
      };
      child.stderr?.on("data", (d: Buffer) => noteNoise(d.toString()));
      // EPIPE from an agent that died mid-write is reported by the exit
      // handler; it must not surface as an uncaught exception in the host
      child.stdin?.on("error", (err) => debug(this.id, `${this.label} closed its stdin early`, err));
      let handlers: AcpHandlers = {};
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(jsonLinesOnly(child.stdout!, noteNoise)) as ReadableStream<Uint8Array>,
      );
      const connection = client({ name: this.appName })
        .onRequest(methods.client.session.requestPermission, ({ params }) =>
          handlers.onPermission ? handlers.onPermission(params) : rejectOption(params),
        )
        .onRequest(methods.client.elicitation.create, ({ params }) =>
          handlers.onInput ? handlers.onInput(params) : Promise.resolve({ action: "decline" as const }),
        )
        .onNotification(methods.client.elicitation.complete, () => {})
        .onNotification(methods.client.session.update, ({ params }) => {
          handlers.onUpdate?.(params);
        })
        .connect(stream);
      const peer = connection.agent;
      const agent: AcpAgent = {
        newSession: (p) => peer.request(methods.agent.session.new, p),
        resumeSession: (p) => peer.request(methods.agent.session.resume, p),
        prompt: (p) => peer.request(methods.agent.session.prompt, p),
        cancel: (p) => peer.notify(methods.agent.session.cancel, p),
        setSessionMode: (p) => peer.request(methods.agent.session.setMode, p).then((r) => r ?? {}),
        setSessionConfigOption: (p) => peer.request(methods.agent.session.setConfigOption, p),
        request: (method, params) => peer.request(method, params),
      };
      let settled = false;
      // An agent that never answers the handshake used to be left running
      // for good, with nobody holding it and nothing to close it with.
      const handshake = setTimeout(() => {
        if (settled) return;
        settled = true;
        killTree(child);
        reject(new ProviderError(this.id, `${this.label} did not finish the ACP handshake within ${Math.round(this.handshakeTimeoutMs / 1000)}s`));
      }, this.handshakeTimeoutMs);
      handshake.unref?.();
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshake);
        reject(classifyProviderFailure(this.id, this.loginCommand, err));
      });
      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshake);
        reject(classifyProviderFailure(this.id, this.loginCommand, new Error(`${this.executable} exited with code ${code}${stderr ? `: ${stderr.trim().slice(-400)}` : ""}`)));
      });
      peer
        .request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: this.appName, version: VERSION },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            session: { configOptions: { boolean: {} } },
            plan: {},
            elicitation: { form: {}, url: {} },
          },
        })
        .then((init) => {
          if (settled) return;
          settled = true;
          clearTimeout(handshake);
          resolve({
            agent,
            init,
            setHandlers: (h) => {
              handlers = h;
            },
            close: () => killTree(child),
          });
        })
        .catch((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(handshake);
          killTree(child);
          reject(this.classify(err, stderr));
        });
    });
  }

  private classify(err: unknown, context = ""): Error {
    if (err instanceof YagamiError) return err;
    // the reason is often in the error's data, under a stock message
    const { message, status, resetsAt } = describeFailure(err);
    const code = (err as { code?: number } | undefined)?.code;
    // Kimi answers a signed-in account whose plan lacks access with the
    // auth-required code; signing in again would not help that
    if (/\b(?:subscription|upgrade your plan)\b/i.test(message)) return new ProviderError(this.id, message.split("\n")[0]!.slice(0, 300), status);
    // 402 is the upstream API refusing for want of balance, whatever words come with it
    if (status === 402 || looksLikeUsageLimit(message)) return new UsageLimitError(this.id, resetsAt, message.split("\n")[0]!.slice(0, 300), status);
    // -32000 is ACP's "authentication required" error code.
    if (code === -32000 || status === 401 || looksLikeAuthFailure(message) || looksLikeAuthFailure(context)) {
      return new AuthRequiredError(this.id, this.loginCommand, message.slice(0, 200));
    }
    return new ProviderError(this.id, message, status);
  }

  async *run(req: TurnRequest): AsyncGenerator<TurnEvent, void, undefined> {
    const conn = await this.connectImpl(this.workDir);
    const queue = new AsyncQueue<TurnEvent>();
    let sessionId: string | undefined;
    let costUsd: number | undefined;
    let contextWindow: number | undefined;
    const onAbort = () => {
      if (sessionId) void conn.agent.cancel({ sessionId }).catch(() => {});
      // no session to cancel yet: the only way to stop is to close the agent
      else conn.close();
    };
    if (req.signal?.aborted) {
      conn.close();
      return;
    }
    req.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      let setup: SessionSetup;
      if (req.resume) {
        if (!supportsResume(conn.init)) {
          throw new ProviderError(this.id, "this agent cannot resume sessions; replaying the transcript instead");
        }
        setup = await conn.agent.resumeSession({ sessionId: req.resume, cwd: this.workDir }).catch((err) => {
          throw this.classify(err);
        });
        sessionId = req.resume;
      } else {
        const created = await conn.agent.newSession({ cwd: this.workDir, mcpServers: [] }).catch((err) => {
          throw this.classify(err);
        });
        sessionId = created.sessionId;
        setup = created;
      }
      yield { type: "session", sessionId };
      setup = await this.holdToReading(conn, sessionId, setup);
      if (req.model) setup = await this.selectModel(conn, sessionId, setup, req.model);
      if (req.effort) await this.selectEffort(conn, sessionId, setup, req.effort);

      const sid = sessionId;
      conn.setHandlers({
        onPermission: async (p) => rejectOption(p),
        onUpdate: (n) => {
          if (n.sessionId !== sid) return;
          const u = n.update;
          if (u.sessionUpdate === "agent_message_chunk" && u.content.type === "text") {
            queue.push({ type: "text", text: u.content.text });
          } else if (u.sessionUpdate === "agent_thought_chunk" && u.content.type === "text") {
            queue.push({ type: "thinking", text: u.content.text });
          } else if (u.sessionUpdate === "usage_update") {
            const cost = (u as { cost?: { amount?: number; currency?: string } | null }).cost;
            if (cost && typeof cost.amount === "number" && (cost.currency ?? "USD") === "USD") costUsd = cost.amount;
            const size = (u as { size?: unknown }).size;
            if (typeof size === "number" && size > 0) contextWindow = size;
          }
        },
      });
      const model = req.model ?? this.currentModel(setup);
      conn.agent
        .prompt({ sessionId, prompt: toAcpBlocks(req.prompt, req.media ?? [], this.id) })
        .then((res) => {
          if (model && contextWindow) this.observedContexts.set(model, contextWindow);
          queue.push({
            type: "done",
            usage: promptUsage(res),
            ...(costUsd !== undefined ? { costUsd } : {}),
            ...(contextWindow ? { contextWindow } : {}),
            // with no model asked for, say which one the agent's default turned out to be
            ...(!req.model && model ? { model } : {}),
            stopReason: mapStopReason(res.stopReason),
          });
          queue.end();
        })
        .catch((err) => queue.fail(this.classify(err)));

      for await (const ev of queue) yield ev;
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
      conn.close();
    }
  }

  /**
   * A live, interactive ACP session: the agent runs warm in the project
   * directory with ITS OWN defaults — no plan-mode hardening, no forced
   * config. Tool calls stream as normalized events and permission requests
   * go to the host's handler, exactly as the agent's own client would ask.
   */
  openSession(options: ProviderSessionOptions): ProviderSession {
    return new AcpAgentSession({
      id: this.id,
      modelConfigId: this.modelConfigId,
      httpMcp: this.httpMcp,
      connect: (cwd, extraArgs) => this.connectSession(cwd, extraArgs),
      classify: (err, ctx) => this.classify(err, ctx),
      selectModel: (conn, sessionId, setup, model) => this.selectModel(conn, sessionId, setup, model),
      selectEffort: (conn, sessionId, setup, effort) => this.selectEffort(conn, sessionId, setup, effort),
      noteContextWindow: (model, window) => {
        if (model && window > 0) this.observedContexts.set(model, window);
      },
      options,
    });
  }

  /**
   * Hardening: put the session in a read-only/plan mode when the agent
   * offers one (or in the preset's `turnMode`). Agents offer it two ways —
   * ACP's session modes, and a "mode" config option, which is the only place
   * OpenCode 2 has it. Refusing permission requests is not enough by itself:
   * an agent the user has set to approve everything never asks.
   */
  private async holdToReading(conn: AcpConnection, sessionId: string, setup: SessionSetup): Promise<SessionSetup> {
    const reading = this.turnMode ? { test: (id: string) => id === this.turnMode } : /^(plan|read[-_]?only|ask)$/i;
    return (await switchAgentMode(conn, sessionId, setup, reading, this.id)).setup;
  }

  /** The model a session is on, as far as it says. */
  private currentModel(setup: SessionSetup): string | undefined {
    const option = this.modelOption(setup);
    return option ? option.currentValue : legacyModels(setup)?.current;
  }

  /** The session's model config option, when it is a select. */
  private modelOption(setup: SessionSetup): SelectOption | undefined {
    const option =
      setup.configOptions?.find((o) => o.id === this.modelConfigId) ?? setup.configOptions?.find((o) => o.category === "model");
    return option?.type === "select" ? option : undefined;
  }

  /**
   * Select a model and return what the session reports afterwards. A
   * session's other options describe its current model, so the reasoning
   * levels in `setup` stop being true once the model changes: OpenCode
   * offers a different set per model and none on a local one, and refuses
   * a level the picked model doesn't have.
   */
  private async selectModel(conn: AcpConnection, sessionId: string, setup: SessionSetup, model: string): Promise<SessionSetup> {
    const option = this.modelOption(setup);
    if (option) {
      if (option.currentValue === model) return setup;
      const changed = await conn.agent.setSessionConfigOption({ sessionId, configId: option.id, value: model }).catch((err) => {
        throw this.classify(err);
      });
      const configOptions = returnedOptions(changed);
      // an agent that answers without its options leaves only the old list to go by
      return configOptions ? { ...setup, configOptions } : setup;
    }
    const legacy = legacyModels(setup);
    if (legacy) {
      if (legacy.current === model) return setup;
      await conn.agent.request("session/set_model", { sessionId, modelId: model }).catch((err) => {
        throw this.classify(err);
      });
      return setup;
    }
    throw new ProviderError(this.id, `cannot select model "${model}": the agent exposes no model option (omit the model to use its default)`);
  }

  private async selectEffort(conn: AcpConnection, sessionId: string, setup: SessionSetup, effort: string): Promise<void> {
    const option = effortOption(setup);
    if (!option) {
      debug(this.id, `${this.label} exposes no reasoning-level option; effort "${effort}" not applied`);
      return;
    }
    if (option.currentValue === effort) return;
    if (!flattenSelectOptions(option).some((candidate) => candidate.value === effort)) {
      debug(this.id, `${this.label} does not offer reasoning level "${effort}"; keeping "${option.currentValue}"`);
      return;
    }
    await conn.agent.setSessionConfigOption({ sessionId, configId: option.id, value: effort }).catch((err) => {
      throw this.classify(err);
    });
  }

  /**
   * Run a short question against a fresh agent and close it, whatever
   * happens. The deadline covers the whole exchange: an agent that answers
   * the handshake and then sits on newSession forever (Gemini, signed out
   * or mid-update) used to hold the probe open — and its process alive —
   * for as long as the host ran.
   */
  private async probe<T>(ask: (conn: AcpConnection, deadline: number) => Promise<T>): Promise<T> {
    const conn = await this.connectImpl(this.workDir);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        ask(conn, Date.now() + this.probeTimeoutMs),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ProviderError(this.id, `${this.label} did not answer within ${Math.round(this.probeTimeoutMs / 1000)}s`)),
            this.probeTimeoutMs,
          );
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      conn.close();
    }
  }

  async listModels(): Promise<EngineModel[]> {
    return this.probe(async (conn, deadline) => {
      let probeWindow: number | undefined;
      conn.setHandlers({
        onUpdate: (n) => {
          const u = n.update as { sessionUpdate?: string; size?: unknown };
          if (u.sessionUpdate === "usage_update" && typeof u.size === "number" && u.size > 0) {
            probeWindow = u.size;
          }
        },
      });
      const created = await conn.agent.newSession({ cwd: this.workDir, mcpServers: [] }).catch((err) => {
        throw this.classify(err);
      });
      const option = this.modelOption(created);
      const legacy = option ? undefined : legacyModels(created);
      const choices = option
        ? flattenSelectOptions(option).map((o) => ({ id: o.value, name: o.name, description: o.description }))
        : legacy?.available ?? [];
      const current = option ? option.currentValue : legacy?.current;
      // an agent may list its models both ways; the older list is where Grok puts context sizes
      const reported = new Map((legacyModels(created)?.available ?? []).flatMap((m) => (m.contextWindow ? [[m.id, m.contextWindow] as const] : [])));
      if (probeWindow && current && !reported.has(current)) reported.set(current, probeWindow);
      const reasoning = effortOption(created);
      const own = option
        ? await this.modelEfforts(
            conn,
            created.sessionId,
            option,
            choices.map((o) => o.id).filter((id) => id !== current),
            // half of what is left: the list matters more than every model's levels
            Math.max(0, (deadline - Date.now()) / 2),
          )
        : new Map<string, SelectOption | undefined>();
      return choices.map((o) => {
        // a model whose own levels could not be read is listed with the session's
        const levels = own.has(o.id) ? own.get(o.id) : reasoning;
        const efforts = levels
          ? flattenSelectOptions(levels).map((entry) => ({
              id: entry.value,
              ...(entry.description ? { description: entry.description } : {}),
            }))
          : [];
        const observed = this.observedContexts.get(o.id);
        const reportedWindow = reported.get(o.id) ?? (probeWindow && !reported.size ? probeWindow : undefined);
        return {
          id: o.id,
          display_name: o.name,
          ...(o.description ? { description: o.description } : {}),
          ...(reportedWindow
            ? { context_window: reportedWindow, context_window_source: "reported" as const }
            : observed
              ? { context_window: observed, context_window_source: "observed" as const }
              : {}),
          ...(efforts.length > 0 ? { reasoning_efforts: efforts } : {}),
          ...(levels ? { default_reasoning_effort: levels.currentValue } : {}),
          ...(o.id === current ? { is_default: true } : {}),
        };
      });
    });
  }

  /**
   * Each model's own reasoning-level option, read by selecting the model in
   * a probe session nobody will use and looking at what the session offers
   * then (undefined: that model has none). A model is left out when the
   * agent doesn't say — it answers without its options, refuses the model,
   * or doesn't get to it within `budgetMs`.
   */
  private async modelEfforts(
    conn: AcpConnection,
    sessionId: string,
    option: SelectOption,
    models: string[],
    budgetMs: number,
  ): Promise<Map<string, SelectOption | undefined>> {
    const found = new Map<string, SelectOption | undefined>();
    let stopped = false;
    const walk = async () => {
      for (const model of models) {
        if (stopped) return;
        let changed: unknown;
        try {
          changed = await conn.agent.setSessionConfigOption({ sessionId, configId: option.id, value: model });
        } catch (err) {
          debug(this.id, `${this.label} would not select "${model}" to read its reasoning levels`, err);
          continue;
        }
        if (stopped) return;
        const configOptions = returnedOptions(changed);
        // no options in the answer: this agent won't say for any model
        if (!configOptions) return;
        if (this.modelOption({ configOptions })?.currentValue !== model) continue;
        found.set(model, effortOption({ configOptions }));
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      walk(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, budgetMs);
        timer.unref?.();
      }),
    ]);
    stopped = true;
    if (timer) clearTimeout(timer);
    return found;
  }

  /**
   * Is the agent signed in? Opens a session and closes it: an agent that
   * needs a login refuses the session (ACP's auth-required error), and no
   * model is asked anything either way.
   */
  private readonly usageSource: AcpUsageSource | undefined;

  /** The plan's windows as the agent reports them, no model call; undefined where it reports none. */
  async limits(): Promise<PlanUsage | undefined> {
    switch (this.usageSource) {
      case "antigravity":
        return parseAntigravityUsage(await runCli(this.executable, ["usage", "--json"]));
      case "muse":
        return parseMuseUsage(await runCli(this.executable, ["usage", "--json"]));
      case "kimi":
        return readKimiUsage();
      case "opencode":
        return readOpenCodeLimits(this.executable);
      case "grok":
        return this.extensionUsage(async (conn) => parseGrokUsage(await conn.agent.request("_x.ai/account/usage", {})));
      case "vibe":
        return this.extensionUsage(async (conn) => {
          const { sessionId } = await conn.agent.newSession({ cwd: this.workDir, mcpServers: [] });
          return parseVibeAccount(await conn.agent.request("_account/read", { sessionId }));
        });
      default:
        return undefined;
    }
  }

  /** Ask an ACP extension method on a short-lived connection, closed whatever happens. */
  private async extensionUsage(ask: (conn: AcpConnection) => Promise<PlanUsage | undefined>): Promise<PlanUsage | undefined> {
    let conn: AcpConnection | undefined;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      conn = await this.connectSession(this.workDir);
      if (over) {
        conn.close();
        return undefined;
      }
      return ask(conn);
    };
    try {
      return await Promise.race([
        run(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), this.probeTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      debug(this.id, `${this.label} did not report its plan usage`, err);
      return undefined;
    } finally {
      over = true;
      if (timer) clearTimeout(timer);
      (conn as AcpConnection | undefined)?.close();
    }
  }

  async status(): Promise<ProviderStatus> {
    let conn: AcpConnection | undefined;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async (): Promise<ProviderStatus> => {
      conn = await this.connectImpl(this.workDir);
      // the handshake came too late to be waited for: nobody else will close this one
      if (over) {
        conn.close();
        return {};
      }
      try {
        await conn.agent.newSession({ cwd: this.workDir, mcpServers: [] });
        return { signedIn: true };
      } catch (err) {
        const failure = this.classify(err);
        if (!(failure instanceof AuthRequiredError)) throw failure;
        const how = loginHint(conn.init);
        return { signedIn: false, ...(how ? { loginCommand: how } : {}), detail: failure.message };
      }
    };
    try {
      return await Promise.race([
        check(),
        new Promise<ProviderStatus>((resolve) => {
          timer = setTimeout(() => resolve({ detail: `${this.label} did not answer within ${Math.round(STATUS_TIMEOUT_MS / 1000)}s` }), STATUS_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      if (err instanceof AuthRequiredError) return { signedIn: false, detail: err.message };
      return { detail: (err instanceof Error ? err.message : String(err)).split("\n")[0]!.slice(0, 200) };
    } finally {
      over = true;
      if (timer) clearTimeout(timer);
      (conn as AcpConnection | undefined)?.close();
    }
  }

  /**
   * The agent's self-reported name/version from the ACP handshake. When the
   * handshake fails (wrong binary, version too old for ACP), falls back to
   * `--version` and says so, because that is exactly what `doctor` needs.
   */
  async version(): Promise<string | undefined> {
    let handshakeError: string | undefined;
    try {
      const conn = await this.connectImpl(this.workDir);
      try {
        const info = conn.init.agentInfo;
        if (info?.version) return `${info.name ?? this.id} ${info.version}`;
        return `${this.id} (ACP ok)`;
      } finally {
        conn.close();
      }
    } catch (err) {
      handshakeError = (err instanceof Error ? err.message : String(err)).split("\n")[0]?.slice(0, 120);
    }
    let plain: string | undefined;
    try {
      const out = spawnCliSync(this.executable, ["--version"], { encoding: "utf8", timeout: 10_000 });
      plain = out.stdout?.trim().split("\n")[0] || undefined;
    } catch {
      plain = undefined;
    }
    return `${plain ?? "unknown version"} ⚠ no ACP handshake (${handshakeError ?? "unknown error"}) — too old, or a different program with the same name?`;
  }
}

interface AcpSessionConfig {
  id: string;
  modelConfigId: string;
  httpMcp: boolean;
  connect: (cwd: string, extraArgs?: string[]) => Promise<AcpConnection>;
  classify: (err: unknown, context?: string) => Error;
  selectModel: (conn: AcpConnection, sessionId: string, setup: SessionSetup, model: string) => Promise<SessionSetup>;
  selectEffort: (conn: AcpConnection, sessionId: string, setup: SessionSetup, effort: string) => Promise<void>;
  noteContextWindow: (model: string | undefined, window: number) => void;
  options: ProviderSessionOptions;
}

/** One warm ACP agent process, verbatim, across turns. */
class AcpAgentSession implements ProviderSession {
  readonly provider: string;

  private conn: AcpConnection | undefined;
  private sessionId: string | undefined;
  private queue: AsyncQueue<AgentEvent> | null = null;
  private opening: Promise<void> | undefined;
  private closed = false;
  private costUsd: number | undefined;
  private contextTokens: number | undefined;
  private contextWindow: number | undefined;
  private nativeSystemPrompt = false;
  private setup: SessionSetup | undefined;
  private mode: SessionPermissionMode | undefined;
  /** Updates often omit title/kind — remember them from the start event. */
  private readonly toolMeta = new Map<string, { name: string; title?: string; kind?: string }>();

  constructor(private readonly cfg: AcpSessionConfig) {
    this.provider = cfg.id;
    this.mode = cfg.options.permissionMode;
  }

  get id(): string | undefined {
    return this.sessionId;
  }

  private emit(event: AgentEvent): void {
    if (this.queue) this.queue.push(event);
    else this.cfg.options.onEvent?.(event);
  }

  private ensureOpen(): Promise<void> {
    this.opening ??= this.open();
    return this.opening;
  }

  private async open(): Promise<void> {
    const { options } = this.cfg;
    const rawArgs = (options.native as { args?: unknown } | undefined)?.args;
    const extraArgs = Array.isArray(rawArgs) ? rawArgs.filter((a): a is string => typeof a === "string") : undefined;
    const conn = await this.cfg.connect(options.cwd, extraArgs);
    this.conn = conn;
    // Install handlers before session creation so initial session notifications
    // (e.g. usage_update carrying the model's context window) are not missed.
    conn.setHandlers({
      onPermission: (p) => this.onPermission(p),
      onInput: (p) => this.onInput(p),
      onUpdate: (n) => this.onUpdate(n),
    });
    let setup: SessionSetup;
    const mcpServers = acpMcpServers(this.provider, conn.init, options.mcpServers, this.cfg.httpMcp);
    const systemMeta =
      options.systemPrompt && supportsSystemPromptAppend(conn.init)
        ? { _meta: { antigravity: { systemPrompt: { append: options.systemPrompt } } } }
        : undefined;
    if (systemMeta) this.nativeSystemPrompt = true;
    if (options.resume && supportsResume(conn.init)) {
      setup = await conn.agent
        .resumeSession({
          sessionId: options.resume,
          cwd: options.cwd,
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          ...systemMeta,
        } as ResumeSessionRequest)
        .catch((err) => {
          throw this.cfg.classify(err);
        });
      this.sessionId = options.resume;
    } else {
      const created = await conn.agent
        .newSession({ cwd: options.cwd, mcpServers, ...systemMeta } as NewSessionRequest)
        .catch((err) => {
          throw this.cfg.classify(err);
        });
      this.sessionId = created.sessionId;
      setup = created;
    }
    const sessionId = this.sessionId;
    // verbatim by default: only an explicit native.mode changes the agent's mode
    const rawMode = (options.native as { mode?: string } | undefined)?.mode;
    const mode = rawMode ? resolveSessionMode(setup, rawMode) : undefined;
    if (mode) {
      await conn.agent.setSessionMode({ sessionId, modeId: mode }).catch((err: unknown) => {
        debug(this.provider, `could not switch to the requested "${mode}" mode`, err);
      });
    }
    else if (this.mode) setup = await this.applyMode(conn, sessionId, setup, this.mode);
    if (options.model) setup = await this.cfg.selectModel(conn, sessionId, setup, options.model);
    if (options.effort) await this.cfg.selectEffort(conn, sessionId, setup, options.effort);
    this.setup = setup;
  }

  /** Switch the agent's own mode to match, when it has one; permission answers follow the mode either way. */
  private async applyMode(conn: AcpConnection, sessionId: string, setup: SessionSetup, mode: SessionPermissionMode): Promise<SessionSetup> {
    const result = await switchAgentMode(conn, sessionId, setup, ACP_MODE_IDS[mode], this.provider);
    if (!result.found) debug(this.provider, `the agent has no ${mode} mode; yagami applies it to the permission requests it answers`);
    return result.setup;
  }

  async setPermissionMode(mode: SessionPermissionMode): Promise<void> {
    this.mode = mode;
    if (!this.conn || !this.sessionId || !this.setup) return; // open() applies it
    this.setup = await this.applyMode(this.conn, this.sessionId, this.setup, mode);
  }

  private async onPermission(p: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const toolCall = p.toolCall as { name?: string; title?: string; kind?: string; rawInput?: unknown } | undefined;
    const request: SessionPermissionRequest = {
      provider: this.provider,
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      tool: toolCall?.name ?? toolCall?.title ?? "tool",
      ...(toolCall?.kind ? { kind: toolCall.kind } : {}),
      ...(toolCall?.title ? { title: toolCall.title } : {}),
      input: toolCall?.rawInput,
      raw: p,
    };
    let decision: SessionPermissionDecision = "deny";
    const automatic = acpModeDecision(this.mode, toolCall?.kind);
    try {
      decision = automatic ?? (await this.cfg.options.permissions.decide(request));
    } catch (err) {
      // an unanswerable ask is a denied ask
      debug(this.provider, `the host's permission handler failed; denying ${request.tool}`, err);
    }
    this.emit({ type: "permission", request, decision });
    const preferred: Record<SessionPermissionDecision, string[]> = {
      allow: ["allow_once", "allow_always"],
      allow_always: ["allow_always", "allow_once"],
      deny: ["reject_once", "reject_always"],
      deny_always: ["reject_always", "reject_once"],
    };
    for (const kind of preferred[decision]) {
      const option = p.options.find((o) => o.kind === kind);
      if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
    }
    return rejectOption(p);
  }

  private async onInput(p: CreateElicitationRequest): Promise<CreateElicitationResponse> {
    const request = elicitationRequest(
      this.provider,
      this.sessionId,
      p as unknown as Record<string, unknown>,
    );
    const handler = this.cfg.options.input;
    let response = declineInput();
    if (handler) {
      try {
        response = await handler.respond(request);
      } catch (err) {
        debug(this.provider, "the host's input handler failed; cancelling the request", err);
        response = { action: "cancel" };
      }
    }
    return elicitationResponse(response) as CreateElicitationResponse;
  }

  private onUpdate(n: SessionNotification): void {
    if (this.sessionId && n.sessionId !== this.sessionId) return;
    const u = n.update;
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        if (u.content.type === "text") this.emit({ type: "text", text: u.content.text });
        break;
      case "agent_thought_chunk":
        if (u.content.type === "text") this.emit({ type: "thinking", text: u.content.text });
        break;
      case "plan":
        this.emit({ type: "plan", plan: acpPlan(u as unknown as Record<string, unknown>) });
        break;
      case "plan_update":
        this.emit({ type: "plan", plan: acpPlan((u as unknown as { plan?: Record<string, unknown> }).plan ?? {}) });
        break;
      case "plan_removed":
        this.emit({
          type: "plan",
          plan: {
            ...(typeof (u as unknown as { planId?: unknown }).planId === "string"
              ? { id: (u as unknown as { planId: string }).planId }
              : {}),
            removed: true,
          },
        });
        break;
      case "tool_call": {
        const t = u as { toolCallId: string; name?: string; title?: string; kind?: string; rawInput?: unknown };
        const meta = {
          name: t.name ?? t.kind ?? "tool",
          ...(t.title ? { title: t.title } : {}),
          ...(t.kind ? { kind: t.kind } : {}),
        };
        this.toolMeta.set(t.toolCallId, meta);
        this.emit({
          type: "tool_call",
          id: t.toolCallId,
          status: "started",
          ...meta,
          ...(t.rawInput !== undefined ? { input: t.rawInput } : {}),
        });
        break;
      }
      case "tool_call_update": {
        const t = u as { toolCallId: string; status?: string; name?: string; title?: string; kind?: string; rawOutput?: unknown };
        const known = this.toolMeta.get(t.toolCallId);
        const meta = {
          name: t.name ?? known?.name ?? t.kind ?? "tool",
          ...(t.title ?? known?.title ? { title: t.title ?? known?.title } : {}),
          ...(t.kind ?? known?.kind ? { kind: t.kind ?? known?.kind } : {}),
        };
        const status = t.status === "completed" ? "completed" : t.status === "failed" ? "failed" : "updated";
        // a finished call gets no more updates; a session that runs for
        // hours must not remember every call it ever made
        if (status !== "updated") this.toolMeta.delete(t.toolCallId);
        this.emit({
          type: "tool_call",
          id: t.toolCallId,
          status,
          ...meta,
          ...(t.rawOutput !== undefined ? { output: t.rawOutput } : {}),
        });
        break;
      }
      case "usage_update": {
        const usage = u as {
          cost?: { amount?: number; currency?: string } | null;
          used?: unknown;
          size?: unknown;
        };
        if (usage.cost && typeof usage.cost.amount === "number" && (usage.cost.currency ?? "USD") === "USD") {
          this.costUsd = usage.cost.amount;
        }
        const used = typeof usage.used === "number" && usage.used >= 0 ? usage.used : undefined;
        const size = typeof usage.size === "number" && usage.size > 0 ? usage.size : undefined;
        if (used !== undefined) this.contextTokens = used;
        if (size !== undefined) {
          this.contextWindow = size;
          this.cfg.noteContextWindow(this.cfg.options.model, size);
        }
        if (used !== undefined || size !== undefined) {
          this.emit({
            type: "context",
            ...(used !== undefined ? { tokens: used } : {}),
            ...(size !== undefined ? { window: size } : {}),
          });
        }
        break;
      }
      default:
        this.emit({ type: "raw", provider: this.provider, payload: u });
        break;
    }
  }

  async *send(input: string | ContentBlockParam[]): AsyncGenerator<AgentEvent, void, undefined> {
    if (this.closed) throw new ProviderError(this.provider, "session is closed");
    if (this.queue) throw new ProviderError(this.provider, "a turn is already running");
    await this.ensureOpen();
    const sessionId = this.sessionId!;
    const text = typeof input === "string" ? input : input.filter((b) => b.type === "text").map((b) => (b as { text?: string }).text ?? "").join("\n");
    const media = typeof input === "string" ? [] : input.filter((b) => b.type === "image");

    const queue = new AsyncQueue<AgentEvent>();
    this.queue = queue;
    this.costUsd = undefined;
    this.conn!.agent
      .prompt({ sessionId, prompt: toAcpBlocks(text, media, this.provider) })
      .then((res) => {
        queue.push({
          type: "done",
          usage: promptUsage(res),
          ...(this.costUsd !== undefined ? { costUsd: this.costUsd } : {}),
          ...(this.contextTokens !== undefined ? { contextTokens: this.contextTokens } : {}),
          ...(this.contextWindow !== undefined ? { contextWindow: this.contextWindow } : {}),
          stopReason: mapStopReason(res.stopReason),
        });
        queue.end();
      })
      .catch((err) => queue.fail(this.cfg.classify(err)));
    try {
      yield { type: "session", sessionId, ...(this.nativeSystemPrompt ? { nativeSystemPrompt: true } : {}) };
      if (this.contextWindow !== undefined || this.contextTokens !== undefined) {
        yield {
          type: "context",
          ...(this.contextTokens !== undefined ? { tokens: this.contextTokens } : {}),
          ...(this.contextWindow !== undefined ? { window: this.contextWindow } : {}),
        };
      }
      for await (const event of queue) yield event;
    } finally {
      if (this.queue === queue) this.queue = null;
    }
  }

  async interrupt(): Promise<void> {
    if (!this.sessionId || !this.conn) return;
    await this.conn.agent.cancel({ sessionId: this.sessionId }).catch(() => {});
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.queue?.fail(new ProviderError(this.provider, "session closed"));
    this.queue = null;
    this.conn?.close();
    this.conn = undefined;
  }
}

function supportsSystemPromptAppend(init: InitializeResponse): boolean {
  const meta = (init.agentCapabilities as { _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } } } | undefined)
    ?._meta;
  return meta?.antigravity?.systemPrompt?.append === true;
}

/**
 * Put an ACP session in the first mode `wanted` matches. Agents offer modes
 * two ways — ACP's session modes, and a "mode" config option, which is the
 * only place OpenCode 2 has it. Returns the session's options afterwards and
 * whether the agent has such a mode at all.
 */
async function switchAgentMode(
  conn: AcpConnection,
  sessionId: string,
  setup: SessionSetup,
  wanted: { test: (id: string) => boolean },
  logAs: string,
): Promise<{ setup: SessionSetup; found: boolean }> {
  const modes = setup.modes as { currentModeId?: string; availableModes?: Array<{ id: string }> } | null | undefined;
  const mode = modes?.availableModes?.find((m) => wanted.test(m.id));
  if (mode) {
    if (modes?.currentModeId !== mode.id) {
      await conn.agent.setSessionMode({ sessionId, modeId: mode.id }).catch((err: unknown) => {
        debug(logAs, `could not switch to ${mode.id} mode; running in the agent's current mode`, err);
      });
    }
    return { setup: { ...setup, modes: { ...modes, currentModeId: mode.id } }, found: true };
  }
  const option = setup.configOptions?.find((o) => o.type === "select" && (o.category === "mode" || o.id === "mode"));
  if (option?.type !== "select") return { setup, found: false };
  const value = flattenSelectOptions(option).find((o) => wanted.test(o.value))?.value;
  if (!value) return { setup, found: false };
  if (option.currentValue === value) return { setup, found: true };
  try {
    const changed = await conn.agent.setSessionConfigOption({ sessionId, configId: option.id, value });
    const configOptions = returnedOptions(changed);
    return { setup: configOptions ? { ...setup, configOptions } : setup, found: true };
  } catch (err) {
    debug(logAs, `could not switch to ${value} mode; running in the agent's current mode`, err);
    return { setup, found: true };
  }
}

/** The agent mode ids each shared permission mode goes by across ACP agents. */
const ACP_MODE_IDS: Record<SessionPermissionMode, RegExp> = {
  default: /^(default|normal|code|build|agent)$/i,
  acceptEdits: /^(accept[-_ ]?edits?|auto[-_ ]?edits?)$/i,
  plan: /^(plan|read[-_]?only|ask)$/i,
  bypassPermissions: /^(bypass[-_ ]?permissions|bypass|yolo|full[-_ ]?access|dangerous|auto[-_ ]?approve)$/i,
};

/** What a permission mode answers by itself for an ACP tool kind, before the host is asked. */
export function acpModeDecision(mode: SessionPermissionMode | undefined, kind: string | undefined): SessionPermissionDecision | undefined {
  if (mode === "bypassPermissions") return "allow";
  const writes = kind === "edit" || kind === "delete" || kind === "move";
  if (mode === "plan" && (writes || kind === "execute")) return "deny";
  if (mode === "acceptEdits" && writes) return "allow";
  return undefined;
}

/** Match a requested mode against the agent's available modes, tolerating camelCase vs kebab-case (e.g. acceptEdits → accept-edits). */
function resolveSessionMode(setup: SessionSetup, requested: string): string {
  const modes = (setup.modes as { availableModes?: Array<{ id: string }> } | null | undefined)?.availableModes;
  if (!modes?.length) return requested;
  if (modes.some((m) => m.id === requested)) return requested;
  const norm = (s: string) => s.replace(/[-_]/g, "").toLowerCase();
  const target = norm(requested);
  return modes.find((m) => norm(m.id) === target)?.id ?? requested;
}

function acpPlan(raw: Record<string, unknown>): SessionPlan {
  const entries = Array.isArray(raw["entries"])
    ? raw["entries"].flatMap((value) => {
        const entry = value as Record<string, unknown>;
        if (typeof entry["content"] !== "string") return [];
        const item: SessionPlanEntry = {
          content: entry["content"],
          status:
            entry["status"] === "completed"
              ? "completed"
              : entry["status"] === "in_progress"
                ? "in_progress"
                : "pending",
          ...(["high", "medium", "low"].includes(String(entry["priority"]))
            ? { priority: entry["priority"] as SessionPlanEntry["priority"] }
            : {}),
        };
        return [item];
      })
    : undefined;
  return {
    ...(typeof raw["planId"] === "string" ? { id: raw["planId"] } : {}),
    ...(entries ? { entries } : {}),
    ...(typeof raw["content"] === "string" ? { markdown: raw["content"] } : {}),
    ...(typeof raw["uri"] === "string" ? { uri: raw["uri"] } : {}),
  };
}

function supportsResume(init: InitializeResponse): boolean {
  const caps = init.agentCapabilities as { sessionCapabilities?: { resume?: unknown } } | undefined;
  return caps?.sessionCapabilities?.resume !== undefined;
}

/**
 * What a new or resumed session reports about itself. `models` is ACP's
 * older session-model list, which Gemini CLI still sends instead of a
 * "model" config option; the SDK no longer types it but passes it through.
 */
interface SessionSetup {
  configOptions?: SessionConfigOption[] | null;
  modes?: unknown;
  models?: unknown;
}

type SelectOption = SessionConfigOption & { type: "select" };

/** The session's reasoning-level option, when it is a select. */
function effortOption(setup: SessionSetup): SelectOption | undefined {
  const option = setup.configOptions?.find(
    (candidate) =>
      candidate.type === "select" &&
      (candidate.category === "thought_level" || /^(?:thought[_-]?level|reasoning[_-]?effort|effort)$/i.test(candidate.id)),
  );
  return option?.type === "select" ? option : undefined;
}

/** The options an agent sent back with a config change, when it sent any. */
function returnedOptions(changed: unknown): SessionConfigOption[] | undefined {
  const configOptions = (changed as { configOptions?: unknown } | null | undefined)?.configOptions;
  return Array.isArray(configOptions) && configOptions.length > 0 ? (configOptions as SessionConfigOption[]) : undefined;
}

/** The legacy `models` list of a session, when the agent sends one. */
function legacyModels(
  setup: SessionSetup,
): { current?: string; available: Array<{ id: string; name: string; description?: string; contextWindow?: number }> } | undefined {
  const raw = setup.models as { availableModels?: unknown; currentModelId?: unknown } | null | undefined;
  if (!raw || !Array.isArray(raw.availableModels)) return undefined;
  const available = (raw.availableModels as Array<Record<string, unknown>>).flatMap((m) => {
    const id = m["modelId"];
    if (typeof id !== "string") return [];
    const description = m["description"];
    const context = (m["_meta"] as { totalContextTokens?: unknown } | null | undefined)?.totalContextTokens;
    return [{
      id,
      name: typeof m["name"] === "string" ? m["name"] : id,
      ...(typeof description === "string" && description ? { description } : {}),
      ...(typeof context === "number" && context > 0 ? { contextWindow: context } : {}),
    }];
  });
  if (available.length === 0) return undefined;
  return { available, ...(typeof raw.currentModelId === "string" ? { current: raw.currentModelId } : {}) };
}

/** Select options may be flat or grouped; return the leaves. */
function flattenSelectOptions(option: SelectOption): Array<{ value: string; name: string; description?: string | null }> {
  const raw = (option as { options?: unknown }).options;
  if (!Array.isArray(raw)) return [];
  const out: Array<{ value: string; name: string; description?: string | null }> = [];
  for (const entry of raw as Array<Record<string, unknown>>) {
    if (typeof entry["value"] === "string") {
      out.push({ value: entry["value"], name: String(entry["name"] ?? entry["value"]), description: entry["description"] as string | undefined });
    } else if (Array.isArray(entry["options"])) {
      for (const leaf of entry["options"] as Array<Record<string, unknown>>) {
        if (typeof leaf["value"] === "string") {
          out.push({ value: leaf["value"], name: String(leaf["name"] ?? leaf["value"]), description: leaf["description"] as string | undefined });
        }
      }
    }
  }
  return out;
}

function toAcpBlocks(text: string, media: ContentBlockParam[], providerId: string): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  for (const block of media) {
    if (block.type !== "image") continue;
    const source = block["source"] as { type?: string; data?: string; media_type?: string } | undefined;
    if (source?.type !== "base64" || typeof source.data !== "string") {
      throw new ProviderError(providerId, "only base64 image sources are supported (URL images are not fetched)");
    }
    blocks.push({ type: "image", data: source.data, mimeType: source.media_type ?? "image/png" });
  }
  if (text.length > 0 || blocks.length === 0) blocks.push({ type: "text", text });
  return blocks;
}

/**
 * The command an agent names for signing in, when its handshake carries one
 * a person can run (Kimi's `terminal-auth`).
 */
function loginHint(init: InitializeResponse): string | undefined {
  for (const method of (init.authMethods ?? []) as Array<Record<string, unknown>>) {
    const terminal = (method["_meta"] as Record<string, unknown> | null | undefined)?.["terminal-auth"] as
      | { command?: unknown; args?: unknown }
      | undefined;
    if (typeof terminal?.command !== "string") continue;
    const args = Array.isArray(terminal.args) ? terminal.args.filter((a): a is string => typeof a === "string") : [];
    return [path.basename(terminal.command), ...args].join(" ");
  }
  return undefined;
}

/**
 * Token counts of a finished prompt. The protocol's place for them is
 * `usage`; Grok reports the same fields under `_meta` instead.
 */
function promptUsage(res: { usage?: unknown; _meta?: unknown }): Usage {
  const meta = res._meta as Record<string, unknown> | null | undefined;
  const usage = res.usage ?? (typeof meta?.["inputTokens"] === "number" ? meta : undefined);
  return mapAcpUsage((usage ?? undefined) as Record<string, unknown> | undefined);
}

function mapAcpUsage(u: Record<string, unknown> | undefined): Usage {
  const num = (k: string) => (typeof u?.[k] === "number" ? (u[k] as number) : 0);
  return {
    input_tokens: num("inputTokens"),
    output_tokens: num("outputTokens"),
    cache_read_input_tokens: num("cachedReadTokens") || num("cacheReadTokens"),
    cache_creation_input_tokens: num("cachedWriteTokens") || num("cacheWriteTokens"),
  };
}

function mapStopReason(reason: string): string {
  switch (reason) {
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

/**
 * Pass only JSON-looking lines through to the protocol reader. Anything
 * else (banners, usage text from a wrong binary) is reported as noise
 * instead of tripping the SDK's parser.
 */
function jsonLinesOnly(input: NodeJS.ReadableStream, onNoise: (line: string) => void): PassThrough {
  const out = new PassThrough();
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trimStart().startsWith("{")) out.write(`${line}\n`);
    else if (line.trim()) onNoise(`${line}\n`);
  });
  rl.on("close", () => out.end());
  return out;
}
