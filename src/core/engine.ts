import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProviderError, ProviderNotInstalledError, toApiError } from "./errors.js";
import { listHarnesses, type Harness } from "./harnesses.js";
import { debug } from "./log.js";
import type { EngineModel } from "./models.js";
import { parseModelRef, qualifiedModel, type PlanLimit, type PlanUsage, type Provider, type TurnEvent, type TurnRequest } from "./provider.js";
import { loadProviders, neutralDefaultProvider, presetFor, type ProviderConfigEntry } from "./providers/registry.js";
import { SessionCache } from "./sessionCache.js";
import { toUsageLimits, type UsageLimits } from "./usage.js";
import { SseSynthesizer } from "./sse.js";
import {
  flattenConversation,
  normalizeRequest,
  prefillDirective,
  PrefillStripper,
  prefixKey,
  type NormalizedRequest,
} from "./transcript.js";
import { ApiError, type ContentBlock, type MessagesRequest, type MessagesResponse, type SseEvent } from "./types.js";

export type { EngineModel } from "./models.js";

const EFFORT_LEVELS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh", "max"]);
/** Shape of a model-native effort level (Codex splices it into a TOML override). */
const NATIVE_EFFORT = /^[a-z][a-z0-9_-]{0,31}$/;
const THINKING_TYPES: ReadonlySet<string> = new Set(["enabled", "disabled", "adaptive"]);

export interface EngineOptions {
  /** Explicit provider instances (library mode). Overrides config-driven loading. */
  providers?: Provider[];
  /** Per-provider settings (`providers.<id>` in config.json). */
  providerConfig?: Record<string, ProviderConfigEntry>;
  /** Provider used for bare model ids (default: claude if installed, else the first available). */
  defaultProvider?: string;
  /** @deprecated Use providerConfig.claude.path. */
  claudePath?: string;
  /** @deprecated Use providerConfig.claude.configDir. */
  claudeConfigDir?: string;
  /** Working directory for completion turns (inert — tools are disabled/sandboxed). */
  workDir?: string;
  /** Model used when a request omits `model` (may be `provider:model`). */
  defaultModel?: string;
  sessionCache?: SessionCache;
  /** Reported to the CLIs as the client application name. */
  appName?: string;
}

export interface CompleteResult {
  response: MessagesResponse;
  costUsd?: number;
  sessionId?: string;
  provider: string;
  ignored: string[];
  /** Effective context size of the model that answered, where the harness reports it. */
  contextWindow?: number;
  /** The plan's usage windows as reported during the turn (Claude Code). */
  limits?: PlanLimit[];
}

export interface CompleteOptions {
  /** Aborting ends the turn and the CLI behind it. */
  signal?: AbortSignal;
  /** Reply text as it arrives. The resolved response still carries all of it. */
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  /**
   * A one-shot task (`Yagami.turn`): one user message, run by the harness as
   * its own agent, rather than a model-API call. Only a task may run on an
   * agent-only harness (Google Antigravity).
   */
  task?: boolean;
}

export interface StreamStart {
  ignored: string[];
  provider: string;
  events: AsyncGenerator<SseEvent, void, undefined>;
}

/** Metadata about a finished streaming turn, reported via `onResult`. */
export interface StreamResultInfo {
  costUsd?: number;
  sessionId?: string;
}

export interface StreamOptions {
  signal?: AbortSignal;
  /** Called once when a streamed turn completes successfully. */
  onResult?: (info: StreamResultInfo) => void;
}

interface PreparedTurn {
  provider: Provider;
  turn: TurnRequest;
  norm: NormalizedRequest;
  /** Model id to report back (qualified unless it's the default provider's). */
  requestedModel: string;
  ignored: string[];
  /** Cache key the resume came from — set only when resuming a session. */
  resumeKey?: string;
  /** A model-native effort level still to be checked against the model list. */
  effortToConfirm?: string;
}

/**
 * Translates Anthropic Messages API requests into turns on whichever
 * signed-in coding harness the model id names: `claude:…`, `codex:…`,
 * `opencode:…`, `gemini:…` and friends, and bare ids on the default
 * provider (configured, else the first installed by id).
 */
export class YagamiEngine {
  readonly providers: Map<string, Provider>;
  readonly unavailable: Map<string, string>;
  readonly defaultProviderId: string;
  private readonly defaultModel: string | undefined;
  private readonly cache: SessionCache;
  /** Per-provider settings the engine was built from; empty for hand-picked instances. */
  private readonly providerConfig: Record<string, ProviderConfigEntry>;
  private readonly modelsPromises = new Map<string, Promise<EngineModel[]>>();
  /** Model lists that have arrived, for checks that cannot wait on a probe. */
  private readonly modelsLoaded = new Map<string, EngineModel[]>();

  constructor(options: EngineOptions = {}) {
    const workDir = options.workDir ?? path.join(os.tmpdir(), "yagami-workspace");
    fs.mkdirSync(workDir, { recursive: true });
    this.defaultModel = options.defaultModel;
    this.cache = options.sessionCache ?? new SessionCache();

    if (options.providers) {
      this.providers = new Map(options.providers.map((p) => [p.id, p]));
      this.unavailable = new Map();
      this.providerConfig = {};
    } else {
      const config: Record<string, ProviderConfigEntry> = { ...options.providerConfig };
      if (options.claudePath || options.claudeConfigDir) {
        config["claude"] = {
          ...config["claude"],
          ...(options.claudePath ? { path: options.claudePath } : {}),
          ...(options.claudeConfigDir ? { configDir: options.claudeConfigDir } : {}),
        };
      }
      const loaded = loadProviders(config, { workDir, ...(options.appName ? { appName: options.appName } : {}) });
      this.providers = loaded.providers;
      this.unavailable = loaded.unavailable;
      this.providerConfig = config;
    }

    const wanted =
      options.defaultProvider ?? neutralDefaultProvider(this.providers.keys(), (id) => this.providers.get(id)?.capabilities.agentOnly === true);
    if (!wanted || !this.providers.has(wanted)) {
      const reason = wanted ? this.unavailable.get(wanted) : "no supported coding-agent CLI was found on this machine";
      throw new ProviderNotInstalledError(wanted ?? "(none)", reason ?? "not installed");
    }
    this.defaultProviderId = wanted;
  }

  /** "Use a provider that …", naming the installed ones that can. */
  private capableOf(capability: "serverTools" | "mcpServers", does: string): string {
    const able = [...this.providers.values()].filter((p) => p.capabilities[capability]).map((p) => p.id);
    return able.length > 0 ? `Use a provider that ${does} (installed: ${able.join(", ")})` : `Use a provider that ${does} (none is installed)`;
  }

  get defaultProvider(): Provider {
    return this.providers.get(this.defaultProviderId)!;
  }

  /** Executable of the default provider. */
  get executable(): string {
    return this.defaultProvider.executable;
  }

  /** @deprecated Use `executable`. */
  get claudePath(): string {
    return this.executable;
  }

  get providerIds(): string[] {
    return [...this.providers.keys()];
  }

  /** Route a request's model id to a provider and its native model. */
  resolve(model: string | undefined): { provider: Provider; model?: string } {
    const ref = parseModelRef(model ?? this.defaultModel, this.providers.keys());
    if (ref.providerId && !this.providers.has(ref.providerId)) {
      throw new ApiError(503, "api_error", `provider "${ref.providerId}" is not available: ${this.unavailable.get(ref.providerId) ?? "not installed"}`);
    }
    const provider = this.providers.get(ref.providerId ?? this.defaultProviderId)!;
    return ref.model ? { provider, model: ref.model } : { provider };
  }

  /**
   * Every known harness — installed or not — with its sign-in state and
   * what to run when it is missing or signed out. No model is asked
   * anything; `status: false` skips the sign-in checks too.
   */
  harnesses(options: { status?: boolean } = {}): Promise<Harness[]> {
    return listHarnesses({
      providerConfig: this.providerConfig,
      providers: this.providers,
      defaultProvider: this.defaultProviderId,
      ...(options.status !== undefined ? { status: options.status } : {}),
    });
  }

  /** The provider behind a harness id; throws ProviderNotInstalledError saying why there is none. */
  harness(id: string): Provider {
    const provider = this.providers.get(id);
    if (provider) return provider;
    throw new ProviderNotInstalledError(id, presetFor(id)?.installHint ?? "", this.unavailable.get(id) ?? "unknown harness");
  }

  /**
   * One harness's own models, in its native ids, the default first. Rejects
   * with the typed failure (not installed, signed out) rather than an
   * ApiError. Lists are remembered for the life of the engine; `refresh`
   * asks the CLI again.
   */
  async harnessModels(id: string, options: { refresh?: boolean } = {}): Promise<EngineModel[]> {
    const provider = this.harness(id);
    if (options.refresh) this.modelsPromises.delete(id);
    const models = await this.providerModels(id, provider);
    return [...models.filter((m) => m.is_default), ...models.filter((m) => !m.is_default)].map((m) => ({ ...m, provider: id }));
  }

  /**
   * A harness's plan usage right now, without a model call — Claude Code's
   * five-hour and seven-day windows. Undefined where the harness has no way
   * to say.
   */
  async limits(id: string = this.defaultProviderId): Promise<PlanUsage | undefined> {
    const provider = this.harness(id);
    return provider.limits ? provider.limits() : undefined;
  }

  private readonly usageRead = new Map<string, { at: number; value: Promise<UsageLimits | null> }>();

  /**
   * A harness's plan windows in the shape usage gauges draw (percent 0–100,
   * resets in epoch ms); null where the harness reports none. A reading is
   * reused for `maxAgeMs` (default 60 s) so a polling host doesn't hammer
   * the harness's own usage source; `maxAgeMs: 0` reads afresh.
   */
  async usageLimits(id: string = this.defaultProviderId, options: { maxAgeMs?: number } = {}): Promise<UsageLimits | null> {
    const provider = this.harness(id);
    const maxAge = options.maxAgeMs ?? 60_000;
    const kept = this.usageRead.get(id);
    if (kept && Date.now() - kept.at < maxAge) return kept.value;
    const value = (provider.limits ? provider.limits() : Promise.resolve(undefined)).then(
      (usage) => toUsageLimits(usage),
      (err: unknown) => {
        debug("usage", `${id} did not report its plan usage`, err);
        return null;
      },
    );
    this.usageRead.set(id, { at: Date.now(), value });
    return value;
  }

  /** Every available harness's plan windows, keyed by harness id; harnesses that report none are left out. */
  async usageLimitsAll(options: { maxAgeMs?: number } = {}): Promise<Record<string, UsageLimits>> {
    const ids = [...this.providers.keys()];
    const read = await Promise.all(ids.map((id) => this.usageLimits(id, options)));
    const out: Record<string, UsageLimits> = {};
    ids.forEach((id, i) => {
      const reading = read[i];
      if (reading) out[id] = reading;
    });
    return out;
  }

  /**
   * Models across every available provider. The default provider's ids are
   * listed bare as well as qualified; others only as `provider:model`.
   * Providers whose probe fails are skipped (their error is not cached).
   */
  async listModels(): Promise<EngineModel[]> {
    const out: EngineModel[] = [];
    for (const { provider: id, models } of await this.probeModels()) {
      // the model API can't serve an agent-only harness, so it doesn't list one
      if (this.providers.get(id)?.capabilities.agentOnly) continue;
      for (const m of models) {
        if (id === this.defaultProviderId) out.push({ ...m, provider: id });
        out.push({ ...m, id: qualifiedModel(id, m.id), provider: id });
      }
    }
    return out;
  }

  /** Each available provider's own model list, or why it could not give one. */
  async probeModels(): Promise<Array<{ provider: string; models: EngineModel[]; error?: string }>> {
    return Promise.all(
      [...this.providers.entries()].map(async ([id, provider]) => {
        try {
          return { provider: id, models: await this.providerModels(id, provider) };
        } catch (err) {
          debug("models", `${id} did not report its models; skipped until the next probe`, err);
          return { provider: id, models: [], error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
  }

  private providerModels(id: string, provider: Provider): Promise<EngineModel[]> {
    let promise = this.modelsPromises.get(id);
    if (!promise) {
      promise = provider.listModels().then(
        (models) => {
          this.modelsLoaded.set(id, models);
          return models;
        },
        (err) => {
          this.modelsPromises.delete(id);
          throw err;
        },
      );
      this.modelsPromises.set(id, promise);
    }
    return promise;
  }

  /**
   * An agent-only harness answers one-shot tasks, never the model API: its
   * terms forbid serving it as a raw model proxy for another app's agent
   * loop or inference backend. A task is one user message with no MCP
   * servers — what `agy -p "…"` itself takes.
   */
  private assertAllowedUse(req: MessagesRequest, task: boolean): void {
    const { provider } = this.resolve(req.model);
    if (!provider.capabilities.agentOnly) return;
    const how = "Use it as an agent instead: `yagami.turn({ harness })` for a one-shot task, or a live session (`openSession`).";
    if (!task) {
      throw new ApiError(
        403,
        "permission_error",
        `${provider.label} can't be served as a model API: its terms forbid using the harness as a raw model proxy for another agent loop or inference backend. ${how}`,
      );
    }
    const messages = Array.isArray(req.messages) ? req.messages : [];
    if (messages.length !== 1 || messages[0]?.role !== "user" || (Array.isArray(req.mcp_servers) && req.mcp_servers.length > 0)) {
      throw new ApiError(
        403,
        "permission_error",
        `${provider.label} takes one-shot tasks only: a single user message, no replayed conversation and no MCP servers. ${how}`,
      );
    }
  }

  private prepare(req: MessagesRequest, opts: { skipResume?: boolean } = {}): PreparedTurn {
    const norm = normalizeRequest(req);
    const { provider, model } = this.resolve(req.model);
    const caps = provider.capabilities;
    const ignored = [...norm.ignored];

    if (req.thinking != null) {
      if (!THINKING_TYPES.has(String(req.thinking.type))) {
        throw new ApiError(400, "invalid_request_error", `invalid \`thinking.type\`: ${String(req.thinking.type)}`);
      }
      if (!caps.thinking) ignored.push("thinking");
    }
    let effortToConfirm: string | undefined;
    if (req.effort != null) {
      const effort = req.effort;
      // Beyond the standard levels, a harness may take its own (Codex's
      // "ultra"): those pass only when the target model lists them.
      const native = caps.effort && typeof effort === "string" && !EFFORT_LEVELS.has(effort) && NATIVE_EFFORT.test(effort);
      if (typeof effort !== "string" || (!EFFORT_LEVELS.has(effort) && !native)) {
        throw new ApiError(400, "invalid_request_error", `invalid \`effort\`: ${String(effort)}`);
      }
      if (!caps.effort) ignored.push("effort");
      if (native) {
        const models = this.modelsLoaded.get(provider.id);
        if (models) assertModelEffort(provider.id, model, effort, models);
        else effortToConfirm = effort;
      }
    }

    const last = norm.messages[norm.messages.length - 1]!;
    const lastMedia = last.media ?? [];
    if (lastMedia.some((b) => b.type === "image") && !caps.images) {
      throw new ApiError(400, "invalid_request_error", `provider "${provider.id}" does not accept image blocks`);
    }
    if (lastMedia.some((b) => b.type === "document") && !caps.documents) {
      throw new ApiError(400, "invalid_request_error", `provider "${provider.id}" does not accept document blocks`);
    }

    let promptText = norm.lastUserText;
    let resume: string | undefined;
    let resumeKey: string | undefined;
    if (norm.messages.length > 1) {
      const history = norm.messages.slice(0, -1);
      if (caps.resume && !opts.skipResume) {
        resumeKey = prefixKey(norm.system, history, provider.id);
        resume = this.cache.get(resumeKey);
        // Without fork support a resumed session is spent: the mapping must
        // not be reused by a sibling branch, which would corrupt both.
        if (resume && !caps.fork) this.cache.delete(resumeKey);
      }
      if (!resume) {
        // Media in the history can't be replayed as text; only a live cached
        // session (which already holds those blocks) can continue from here.
        if (history.some((m) => m.media && m.media.length > 0)) {
          throw new ApiError(
            400,
            "invalid_request_error",
            "conversation history contains image/document blocks and no cached session matches this prefix; yagami can only replay text history. Continue such conversations against the server that produced them.",
          );
        }
        promptText = flattenConversation(norm.messages);
      }
    }
    if (norm.prefill) promptText = `${promptText}\n\n${prefillDirective(norm.prefill)}`;
    if (norm.system !== undefined && !caps.systemPrompt) {
      promptText = `<system>\n${norm.system}\n</system>\n\n${promptText}`;
    }

    if (norm.serverTools && !caps.serverTools) {
      throw new ApiError(
        400,
        "invalid_request_error",
        `provider "${provider.id}" cannot run server tools (${norm.serverTools.join(", ")}). ` +
          `Answering without them would silently drop the lookup you asked for, so the ` +
          `request is refused instead. ${this.capableOf("serverTools", "can run server tools")}, or drop \`tools\`.`,
      );
    }

    if (norm.mcpServers && !caps.mcpServers) {
      throw new ApiError(
        400,
        "invalid_request_error",
        `provider "${provider.id}" cannot connect MCP servers (${Object.keys(norm.mcpServers).join(", ")}). ` +
          `${this.capableOf("mcpServers", "can connect MCP servers")}, or drop \`mcp_servers\`.`,
      );
    }

    const turn: TurnRequest = {
      prompt: promptText,
      ...(lastMedia.length > 0 ? { media: lastMedia } : {}),
      ...(norm.system !== undefined && caps.systemPrompt ? { system: norm.system } : {}),
      ...(model ? { model } : {}),
      ...(resume ? { resume } : {}),
      ...(req.thinking != null && caps.thinking ? { thinking: req.thinking } : {}),
      ...(typeof req.effort === "string" && caps.effort ? { effort: req.effort } : {}),
      ...(norm.serverTools ? { serverTools: norm.serverTools } : {}),
      ...(norm.mcpServers ? { mcpServers: norm.mcpServers } : {}),
    };
    const requestedModel = model
      ? provider.id === this.defaultProviderId
        ? model
        : qualifiedModel(provider.id, model)
      : provider.id;

    return {
      provider,
      turn,
      norm,
      requestedModel,
      ignored,
      ...(resume && resumeKey ? { resumeKey } : {}),
      ...(effortToConfirm ? { effortToConfirm } : {}),
    };
  }

  /**
   * Check a model-native effort level against the provider's model list,
   * probing it first when no list has arrived yet.
   */
  private async confirmEffort(prepared: PreparedTurn): Promise<void> {
    const { provider, turn, effortToConfirm } = prepared;
    if (!effortToConfirm) return;
    let models: EngineModel[];
    try {
      models = await this.providerModels(provider.id, provider);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new ApiError(
        503,
        "api_error",
        `cannot check \`effort\` "${effortToConfirm}": ${provider.id} did not report its models (${reason})`,
        { cause: err },
      );
    }
    assertModelEffort(provider.id, turn.model, effortToConfirm, models);
  }

  /**
   * A failed resumed attempt usually means the cached session no longer
   * exists. Drop the stale mapping and re-prepare from scratch — the
   * transcript-replay path. Undefined when falling back is impossible.
   */
  private prepareResumeFallback(req: MessagesRequest, failed: PreparedTurn): PreparedTurn | undefined {
    if (!failed.resumeKey) return undefined;
    this.cache.delete(failed.resumeKey);
    try {
      return this.prepare(req, { skipResume: true });
    } catch (err) {
      debug("engine", "cannot replay the transcript after a failed resume; reporting the original failure", err);
      return undefined;
    }
  }

  private storeSession(prepared: PreparedTurn, continuation: string, sessionId: string | undefined): void {
    const { norm, provider } = prepared;
    // Clients replay prefill + continuation as one assistant message, so the
    // stored prefix must record the full text, not just what we returned.
    const fullText = (norm.prefill ?? "") + continuation;
    if (!sessionId || !fullText || !provider.capabilities.resume) return;
    const played = [...norm.messages, { role: "assistant" as const, text: fullText }];
    this.cache.set(prefixKey(norm.system, played, provider.id), sessionId);
  }

  async complete(req: MessagesRequest, options: CompleteOptions = {}): Promise<CompleteResult> {
    this.assertAllowedUse(req, options.task === true);
    const prepared = this.prepare(req);
    await this.confirmEffort(prepared);
    let emitted = false;
    const watched: CompleteOptions = {
      ...options,
      ...(options.onText
        ? {
            onText: (delta) => {
              emitted = true;
              options.onText!(delta);
            },
          }
        : {}),
    };
    try {
      return await this.attemptComplete(prepared, watched);
    } catch (err) {
      // text already handed to the caller cannot be taken back for a second attempt
      const fallback = emitted || options.signal?.aborted ? undefined : this.prepareResumeFallback(req, prepared);
      if (!fallback) throw toApiError(err);
      try {
        return await this.attemptComplete(fallback, watched);
      } catch (err2) {
        throw toApiError(err2);
      }
    }
  }

  private async attemptComplete(prepared: PreparedTurn, options: CompleteOptions = {}): Promise<CompleteResult> {
    const { provider, turn, norm, requestedModel, ignored } = prepared;
    const stripper = norm.prefill ? new PrefillStripper(norm.prefill) : undefined;
    let sessionId: string | undefined;
    let text = "";
    let thinking = "";
    let done: Extract<TurnEvent, { type: "done" }> | undefined;
    // Text and MCP tool activity keep their order, as in the real API.
    const blocks: ContentBlock[] = [];
    const appendText = (chunk: string): void => {
      if (chunk.length === 0) return;
      const last = blocks[blocks.length - 1];
      if (last && last.type === "text") last["text"] = `${String(last["text"])}${chunk}`;
      else blocks.push({ type: "text", text: chunk });
    };

    for await (const ev of provider.run({ ...turn, ...(options.signal ? { signal: options.signal } : {}) })) {
      if (ev.type === "session") {
        sessionId = ev.sessionId;
      } else if (ev.type === "text") {
        const out = stripper ? stripper.push(ev.text) : ev.text;
        text += out;
        appendText(out);
        if (out) options.onText?.(out);
      } else if (ev.type === "thinking") {
        thinking += ev.text;
        options.onThinking?.(ev.text);
      } else if (ev.type === "tool_use") {
        blocks.push(mcpToolUseBlock(ev));
      } else if (ev.type === "tool_result") {
        blocks.push(mcpToolResultBlock(ev));
      } else if (ev.type === "done") {
        done = ev;
      }
    }
    if (stripper) {
      const held = stripper.flush();
      text += held;
      appendText(held);
      if (held) options.onText?.(held);
    }
    if (!done) throw new ProviderError(provider.id, options.signal?.aborted ? "turn aborted" : "turn ended without a result");

    // A client echoes the reply as its text blocks joined by newlines (see
    // transcript.ts), so that is the text the session is remembered under.
    this.storeSession(prepared, blocks.filter((b) => b.type === "text").map((b) => String(b["text"])).join("\n"), sessionId);

    // Always deliver at least one (possibly empty) text block so clients
    // that index content[0] never see a bare message.
    if (!blocks.some((b) => b.type === "text")) blocks.push({ type: "text", text: "" });
    const content: ContentBlock[] = [
      ...(thinking ? [{ type: "thinking", thinking, signature: "" }] : []),
      ...blocks,
    ];
    const response: MessagesResponse = {
      id: `msg_${randomUUID().replace(/-/g, "")}`,
      type: "message",
      role: "assistant",
      model: done.model ?? requestedModel,
      content,
      stop_reason: done.stopReason ?? "end_turn",
      stop_sequence: null,
      usage: done.usage,
    };
    return {
      response,
      ...(done.costUsd !== undefined ? { costUsd: done.costUsd } : {}),
      ...(sessionId ? { sessionId } : {}),
      provider: provider.id,
      ignored,
      ...(done.contextWindow ? { contextWindow: done.contextWindow } : {}),
      ...(done.limits ? { limits: done.limits } : {}),
    };
  }

  /**
   * Validates synchronously (throws ApiError), then returns a lazy generator
   * of Anthropic-style SSE events.
   */
  stream(req: MessagesRequest, streamOptions: StreamOptions = {}): StreamStart {
    this.assertAllowedUse(req, false);
    const prepared = this.prepare(req);
    return {
      ignored: prepared.ignored,
      provider: prepared.provider.id,
      events: this.runStream(req, prepared, streamOptions),
    };
  }

  private async *runStream(
    req: MessagesRequest,
    prepared: PreparedTurn,
    streamOptions: StreamOptions,
  ): AsyncGenerator<SseEvent, void, undefined> {
    const { signal } = streamOptions;
    let emitted = false;
    try {
      await this.confirmEffort(prepared);
    } catch (err) {
      yield errorEvent(err);
      return;
    }
    try {
      for await (const ev of this.attemptStream(prepared, streamOptions)) {
        emitted = true;
        yield ev;
      }
      return;
    } catch (err) {
      if (signal?.aborted) return;
      // A resumed session that died before emitting anything can be retried
      // transparently against a fresh session (transcript replay).
      const fallback = emitted ? undefined : this.prepareResumeFallback(req, prepared);
      if (!fallback) {
        yield errorEvent(err);
        return;
      }
      try {
        yield* this.attemptStream(fallback, streamOptions);
      } catch (err2) {
        if (!signal?.aborted) yield errorEvent(err2);
      }
    }
  }

  private async *attemptStream(
    prepared: PreparedTurn,
    streamOptions: StreamOptions,
  ): AsyncGenerator<SseEvent, void, undefined> {
    const { provider, turn, norm, requestedModel } = prepared;
    const { signal } = streamOptions;
    const stripper = norm.prefill ? new PrefillStripper(norm.prefill) : undefined;
    const sse = new SseSynthesizer(`msg_${randomUUID().replace(/-/g, "")}`, requestedModel);
    let sessionId: string | undefined;
    // Text segments as the client will see them: a tool block ends one text
    // block and the next text starts another, and an echoed history joins
    // them with newlines (see transcript.ts).
    const segments: string[] = [];
    let segmentOpen = false;
    const appendText = (chunk: string): void => {
      if (chunk.length === 0) return;
      if (!segmentOpen) {
        segments.push("");
        segmentOpen = true;
      }
      segments[segments.length - 1] += chunk;
    };
    let done: Extract<TurnEvent, { type: "done" }> | undefined;
    // The envelope is sent with the first content event, not up front, so a
    // resumed session that dies before producing anything can still be
    // retried transparently (nothing has reached the client yet).
    let started = false;
    const start = (): SseEvent[] => {
      if (started) return [];
      started = true;
      return sse.start();
    };

    for await (const ev of provider.run({ ...turn, ...(signal ? { signal } : {}) })) {
      if (ev.type === "session") {
        sessionId = ev.sessionId;
      } else if (ev.type === "text") {
        const out = stripper ? stripper.push(ev.text) : ev.text;
        appendText(out);
        yield* start();
        yield* sse.text(out);
      } else if (ev.type === "thinking") {
        // A thinking block also ends the open text block on the wire.
        segmentOpen = false;
        yield* start();
        yield* sse.thinking(ev.text);
      } else if (ev.type === "tool_use") {
        segmentOpen = false;
        yield* start();
        yield* sse.block(mcpToolUseBlock(ev));
      } else if (ev.type === "tool_result") {
        segmentOpen = false;
        yield* start();
        yield* sse.block(mcpToolResultBlock(ev));
      } else if (ev.type === "done") {
        done = ev;
      }
    }
    if (signal?.aborted) return;
    if (!done) throw new ProviderError(provider.id, "turn ended without a result");
    yield* start();
    if (stripper) {
      const held = stripper.flush();
      appendText(held);
      yield* sse.text(held);
    }
    yield* sse.finish(done.usage, done.stopReason ?? "end_turn");

    this.storeSession(prepared, segments.join("\n"), sessionId);
    streamOptions.onResult?.({
      ...(done.costUsd !== undefined ? { costUsd: done.costUsd } : {}),
      ...(sessionId ? { sessionId } : {}),
    });
  }
}

/** The SSE `error` event for a failure, carrying the ApiError (and its typed cause) for in-process consumers. */
function errorEvent(err: unknown): SseEvent {
  const error = toApiError(err);
  return { event: "error", data: error.toBody(), error };
}

/** Anthropic `mcp_tool_use` block for a tool call the MCP server ran. */
function mcpToolUseBlock(ev: Extract<TurnEvent, { type: "tool_use" }>): ContentBlock {
  return { type: "mcp_tool_use", id: ev.id, name: ev.name, server_name: ev.serverName, input: ev.input ?? {} };
}

/** Anthropic `mcp_tool_result` block for what that call returned. */
function mcpToolResultBlock(ev: Extract<TurnEvent, { type: "tool_result" }>): ContentBlock {
  return {
    type: "mcp_tool_result",
    tool_use_id: ev.toolUseId,
    is_error: ev.isError,
    content: [{ type: "text", text: ev.content }],
  };
}

/**
 * A model-native effort level is passed on only when the target model — or,
 * with no model named, the provider's default — lists it.
 */
function assertModelEffort(providerId: string, model: string | undefined, effort: string, models: EngineModel[]): void {
  const entry = model
    ? models.find((m) => m.id === model || m.resolved_model === model)
    : models.find((m) => m.is_default) ?? (models.length === 1 ? models[0] : undefined);
  const levels = entry?.reasoning_efforts?.map((e) => e.id) ?? [];
  if (levels.includes(effort)) return;
  const name = model ? `${providerId}:${model}` : `${providerId}'s default model`;
  const why = !entry
    ? model
      ? `${name} is not in ${providerId}'s model list`
      : `${providerId} does not say which model is its default; name one`
    : levels.length > 0
      ? `${name} takes ${levels.join(", ")}`
      : `${name} lists no reasoning levels`;
  throw new ApiError(
    400,
    "invalid_request_error",
    `invalid \`effort\`: "${effort}" is not one of ${[...EFFORT_LEVELS].join(", ")}, and ${why}`,
  );
}
