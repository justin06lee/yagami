import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { AcpConnection, AcpHandlers } from "../../src/core/providers/acp.js";
import { AcpProvider, acpMcpServers, acpModeDecision, rejectOption } from "../../src/core/providers/acp.js";
import { AuthRequiredError, ProviderError, UsageLimitError } from "../../src/core/errors.js";
import { collect } from "../helpers/fakeProvider.js";

interface FakeOptions {
  resume?: boolean;
  models?: boolean;
  /** Report models the older way (Gemini CLI): a session `models` list, no config option. */
  legacyModels?: boolean;
  modes?: boolean;
  promptError?: Error & { code?: number };
  sessionError?: Error & { code?: number };
  /**
   * Answer a model change the way the protocol asks: with the session's full
   * options, whose reasoning levels are now the picked model's (null: that
   * model has no reasoning option at all). A level the current model doesn't
   * offer is then refused, as OpenCode refuses it.
   */
  modelEfforts?: Record<string, string[] | null>;
  /** Never answer a change to this model. */
  hangOnModel?: string;
  /** Report token counts the way Grok does: under the prompt result's `_meta`. */
  usageInMeta?: boolean;
  /** List models both ways, the older list carrying context sizes (Grok). */
  contextSizes?: Record<string, number>;
  /** Sign-in commands the agent names in its handshake. */
  authMethods?: unknown[];
  /** Never answer newSession. */
  hangOnSession?: boolean;
  /** Offer the modes as a "mode" config option only, as OpenCode 2 does. */
  modeOption?: boolean;
}

function fakeConnection(opts: FakeOptions = {}) {
  let handlers: AcpHandlers = {};
  const calls: Record<string, unknown[]> = { setSessionMode: [], setSessionConfigOption: [], cancel: [], request: [] };
  const modelOption = (current: string) => ({
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: current,
    options: [
      { value: "a", name: "Model A" },
      { value: "b", name: "Model B" },
    ],
  });
  const describe: Record<string, string> = { medium: "Balanced", high: "Deeper" };
  const effortOption = (levels: string[]) => ({
    id: "thought_level",
    name: "Reasoning",
    category: "thought_level",
    type: "select",
    currentValue: levels[0],
    options: levels.map((value) => ({
      value,
      name: value[0]!.toUpperCase() + value.slice(1),
      ...(describe[value] ? { description: describe[value] } : {}),
    })),
  });
  let levels: string[] | null = ["medium", "high"];
  const modeOption = {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select",
    currentValue: "build",
    options: [{ value: "build", name: "Build" }, { value: "plan", name: "Plan" }],
  };
  const configOptions = opts.models === false || opts.legacyModels ? [] : [modelOption("a"), effortOption(levels), ...(opts.modeOption ? [modeOption] : [])];
  const modes = opts.modes === false || opts.modeOption ? null : { currentModeId: "build", availableModes: [{ id: "build" }, { id: "plan" }] };
  const models = opts.legacyModels
    ? {
        currentModelId: "auto",
        availableModels: [
          { modelId: "auto", name: "Auto", description: "Picks for you" },
          { modelId: "gemini-pro", name: "Gemini Pro" },
        ],
      }
    : opts.contextSizes
      ? {
          currentModelId: "a",
          availableModels: Object.entries(opts.contextSizes).map(([modelId, totalContextTokens]) => ({ modelId, name: modelId, _meta: { totalContextTokens } })),
        }
      : undefined;
  const agent = {
    newSession: async () => {
      if (opts.hangOnSession) return new Promise(() => {});
      if (opts.sessionError) throw opts.sessionError;
      return { sessionId: "ses-1", configOptions, modes, ...(models ? { models } : {}) };
    },
    request: async (method: string, params: unknown) => {
      calls["request"]!.push({ method, params });
      return {};
    },
    resumeSession: async () => ({ configOptions, modes }),
    setSessionMode: async (p: unknown) => {
      calls["setSessionMode"]!.push(p);
      return {};
    },
    setSessionConfigOption: async (p: { configId: string; value: string }) => {
      calls["setSessionConfigOption"]!.push(p);
      if (p.configId === "model" && p.value === opts.hangOnModel) return new Promise(() => {});
      if (!opts.modelEfforts) return {};
      if (p.configId === "model") {
        levels = opts.modelEfforts[p.value] ?? null;
        return { configOptions: [modelOption(p.value), ...(levels ? [effortOption(levels)] : [])] };
      }
      if (!levels?.includes(p.value)) throw new Error(`Invalid params: effort not found: ${p.value}`);
      return { configOptions: [] };
    },
    cancel: async (p: unknown) => {
      calls["cancel"]!.push(p);
    },
    prompt: async () => {
      if (opts.promptError) throw opts.promptError;
      const push = (update: unknown) => handlers.onUpdate?.({ sessionId: "ses-1", update } as never);
      push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hm" } });
      push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "po" } });
      push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ng" } });
      push({ sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.002, currency: "USD" } });
      if (opts.usageInMeta) return { stopReason: "end_turn", _meta: { inputTokens: 70, outputTokens: 30, cachedReadTokens: 9 } };
      return { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 3 } };
    },
  };
  const closed = vi.fn();
  const conn: AcpConnection = {
    agent: agent as never,
    init: {
      protocolVersion: 1,
      agentCapabilities: opts.resume === false ? {} : ({ sessionCapabilities: { resume: {} } } as never),
      agentInfo: { name: "FakeAgent", version: "9.9" },
      ...(opts.authMethods ? { authMethods: opts.authMethods } : {}),
    } as never,
    setHandlers: (h) => {
      handlers = h;
    },
    close: closed,
  };
  return { conn, calls, closed };
}

function provider(fake: ReturnType<typeof fakeConnection>) {
  return new AcpProvider({ id: "fake", label: "Fake", command: "fake-agent", connect: async () => fake.conn });
}

describe("AcpProvider.run", () => {
  it("maps session updates onto turn events and closes the agent", async () => {
    const fake = fakeConnection();
    const events = await collect(provider(fake).run({ prompt: "ping" }));
    expect(events).toEqual([
      { type: "session", sessionId: "ses-1" },
      { type: "thinking", text: "hm" },
      { type: "text", text: "po" },
      { type: "text", text: "ng" },
      {
        type: "done",
        usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        costUsd: 0.002,
        // the size the agent's usage update gave, and the default model it ran
        contextWindow: 100,
        model: "a",
        stopReason: "end_turn",
      },
    ]);
    expect(fake.closed).toHaveBeenCalledOnce();
  });

  it("switches to a plan mode for hardening when the agent offers one", async () => {
    const fake = fakeConnection();
    await collect(provider(fake).run({ prompt: "ping" }));
    expect(fake.calls["setSessionMode"]).toEqual([{ sessionId: "ses-1", modeId: "plan" }]);
  });

  it("switches to plan through the mode option when that is the only place the agent has it", async () => {
    const fake = fakeConnection({ modeOption: true });
    await collect(provider(fake).run({ prompt: "ping", model: "b" }));
    expect(fake.calls["setSessionMode"]).toEqual([]);
    // the mode first, so nothing runs before the agent is held to reading
    expect(fake.calls["setSessionConfigOption"]).toEqual([
      { sessionId: "ses-1", configId: "mode", value: "plan" },
      { sessionId: "ses-1", configId: "model", value: "b" },
    ]);
  });

  it("runs in the mode it was told to, for an agent whose plan mode does not answer", async () => {
    const stays = fakeConnection();
    const inBuild = new AcpProvider({ id: "fake", label: "Fake", command: "fake-agent", connect: async () => stays.conn, turnMode: "build" });
    await collect(inBuild.run({ prompt: "ping" }));
    // already there: nothing to switch, and plan is left alone
    expect(stays.calls["setSessionMode"]).toEqual([]);

    const moves = fakeConnection({ modeOption: true });
    const inPlan = new AcpProvider({ id: "fake", label: "Fake", command: "fake-agent", connect: async () => moves.conn, turnMode: "plan" });
    await collect(inPlan.run({ prompt: "ping" }));
    expect(moves.calls["setSessionConfigOption"]).toEqual([{ sessionId: "ses-1", configId: "mode", value: "plan" }]);
  });

  it("selects the requested model only when it differs from the current one", async () => {
    const fake = fakeConnection();
    const p = provider(fake);
    await collect(p.run({ prompt: "ping", model: "a" }));
    expect(fake.calls["setSessionConfigOption"]).toEqual([]);
    await collect(p.run({ prompt: "ping", model: "b" }));
    expect(fake.calls["setSessionConfigOption"]).toEqual([{ sessionId: "ses-1", configId: "model", value: "b" }]);
  });

  it("selects the model through session/set_model when the agent reports models the older way", async () => {
    const fake = fakeConnection({ legacyModels: true });
    const p = provider(fake);
    await collect(p.run({ prompt: "ping", model: "auto" }));
    expect(fake.calls["request"]).toEqual([]);
    await collect(p.run({ prompt: "ping", model: "gemini-pro" }));
    expect(fake.calls["request"]).toEqual([{ method: "session/set_model", params: { sessionId: "ses-1", modelId: "gemini-pro" } }]);
  });

  it("applies effort through the agent's reasoning-level option, only when offered", async () => {
    const fake = fakeConnection();
    const p = provider(fake);
    expect(p.capabilities.effort).toBe(true);
    await collect(p.run({ prompt: "ping", effort: "high" }));
    expect(fake.calls["setSessionConfigOption"]).toEqual([{ sessionId: "ses-1", configId: "thought_level", value: "high" }]);
    await collect(p.run({ prompt: "ping", effort: "max" }));
    await collect(p.run({ prompt: "ping", effort: "medium" }));
    expect(fake.calls["setSessionConfigOption"]).toHaveLength(1);
  });

  it("checks effort against the picked model's levels, not the default model's", async () => {
    // OpenCode: the default model offers levels, a local model offers none
    const none = fakeConnection({ modelEfforts: { a: ["medium", "high"], b: null } });
    await collect(provider(none).run({ prompt: "ping", model: "b", effort: "high" }));
    expect(none.calls["setSessionConfigOption"]).toEqual([{ sessionId: "ses-1", configId: "model", value: "b" }]);

    const other = fakeConnection({ modelEfforts: { a: ["medium", "high"], b: ["low", "max"] } });
    const p = provider(other);
    await collect(p.run({ prompt: "ping", model: "b", effort: "high" }));
    expect(other.calls["setSessionConfigOption"]).toEqual([{ sessionId: "ses-1", configId: "model", value: "b" }]);
    await collect(p.run({ prompt: "ping", model: "b", effort: "max" }));
    expect(other.calls["setSessionConfigOption"]!.at(-1)).toEqual({ sessionId: "ses-1", configId: "thought_level", value: "max" });
  });

  it("errors clearly when a model is requested but the agent has no model option", async () => {
    const fake = fakeConnection({ models: false });
    await expect(collect(provider(fake).run({ prompt: "ping", model: "x" }))).rejects.toThrowError(/no model option/);
  });

  it("refuses to resume when the agent lacks resume support so the engine replays", async () => {
    const fake = fakeConnection({ resume: false });
    await expect(collect(provider(fake).run({ prompt: "two", resume: "ses-0" }))).rejects.toBeInstanceOf(ProviderError);
  });

  it("maps ACP auth-required errors onto AuthRequiredError", async () => {
    const err = Object.assign(new Error("Authentication required"), { code: -32000 });
    const fake = fakeConnection({ sessionError: err });
    await expect(collect(provider(fake).run({ prompt: "ping" }))).rejects.toBeInstanceOf(AuthRequiredError);
  });

  it("lists models from the session's model option", async () => {
    const fake = fakeConnection();
    expect(await provider(fake).listModels()).toEqual([
      {
        id: "a",
        display_name: "Model A",
        reasoning_efforts: [
          { id: "medium", description: "Balanced" },
          { id: "high", description: "Deeper" },
        ],
        default_reasoning_effort: "medium",
        is_default: true,
      },
      {
        id: "b",
        display_name: "Model B",
        reasoning_efforts: [
          { id: "medium", description: "Balanced" },
          { id: "high", description: "Deeper" },
        ],
        default_reasoning_effort: "medium",
      },
    ]);
    expect(fake.closed).toHaveBeenCalled();
  });

  it("lists each model with its own reasoning levels", async () => {
    const fake = fakeConnection({ modelEfforts: { a: ["medium", "high"], b: null } });
    expect(await provider(fake).listModels()).toEqual([
      {
        id: "a",
        display_name: "Model A",
        reasoning_efforts: [
          { id: "medium", description: "Balanced" },
          { id: "high", description: "Deeper" },
        ],
        default_reasoning_effort: "medium",
        is_default: true,
      },
      { id: "b", display_name: "Model B" },
    ]);

    const other = fakeConnection({ modelEfforts: { a: ["medium", "high"], b: ["low", "max"] } });
    expect((await provider(other).listModels())[1]).toEqual({
      id: "b",
      display_name: "Model B",
      reasoning_efforts: [{ id: "low" }, { id: "max" }],
      default_reasoning_effort: "low",
    });
  });

  it("still lists models when the agent sits on a model change", async () => {
    const fake = fakeConnection({ modelEfforts: { a: ["medium", "high"], b: null }, hangOnModel: "b" });
    const p = new AcpProvider({ id: "fake", label: "Fake", command: "fake-agent", connect: async () => fake.conn, probeTimeoutMs: 200 });
    const models = await p.listModels();
    // b's own levels are unknown, so it is listed with the default model's
    expect(models.map((m) => [m.id, m.reasoning_efforts?.map((e) => e.id)])).toEqual([
      ["a", ["medium", "high"]],
      ["b", ["medium", "high"]],
    ]);
    expect(fake.closed).toHaveBeenCalled();
  });

  it("reads token counts an agent reports under _meta, and leaves a requested model's name to the engine", async () => {
    const fake = fakeConnection({ usageInMeta: true });
    const events = await collect(provider(fake).run({ prompt: "ping", model: "b" }));
    expect(events.at(-1)).toEqual({
      type: "done",
      usage: { input_tokens: 70, output_tokens: 30, cache_read_input_tokens: 9, cache_creation_input_tokens: 0 },
      costUsd: 0.002,
      contextWindow: 100,
      stopReason: "end_turn",
    });
  });

  it("lists context sizes the agent reports, then the ones a turn showed", async () => {
    const fake = fakeConnection({ contextSizes: { a: 256_000 } });
    const p = provider(fake);
    expect((await p.listModels()).map((m) => [m.id, m.context_window, m.context_window_source])).toEqual([
      ["a", 256_000, "reported"],
      ["b", undefined, undefined],
    ]);
    await collect(p.run({ prompt: "ping", model: "b" }));
    expect((await p.listModels())[1]).toMatchObject({ id: "b", context_window: 100, context_window_source: "observed" });
  });

  it("does not call a plan without access a sign-in problem", async () => {
    const err = Object.assign(new Error("Authentication required: Your current subscription does not have access right now. Upgrade your plan"), { code: -32000 });
    const failure = await collect(provider(fakeConnection({ promptError: err })).run({ prompt: "ping" })).then(() => undefined, (e: unknown) => e);
    expect(failure).toBeInstanceOf(ProviderError);
    expect(failure).not.toBeInstanceOf(AuthRequiredError);
  });

  describe("a failure whose reason is in the error's data", () => {
    const rpc = (code: number, message: string, data?: unknown) => Object.assign(new Error(message), { code, ...(data !== undefined ? { data } : {}) });
    const failure = (err: Error) => collect(provider(fakeConnection({ promptError: err })).run({ prompt: "ping" })).then(() => undefined, (e: unknown) => e);

    it("is a used-up plan when the agent says payment required (Grok)", async () => {
      const err = await failure(rpc(-32603, "Internal error", { message: "API error (status 402 Payment Required): Grok Build usage balance exhausted", http_status: 402 }));
      expect(err).toBeInstanceOf(UsageLimitError);
      expect(err).toMatchObject({ provider: "fake", code: "usage_limit", status: 402 });
      expect((err as Error).message).toBe("fake: Grok Build usage balance exhausted (402)");
      expect((err as UsageLimitError).resetsAt).toBeUndefined();
    });

    it("carries the reset time when the data has one", async () => {
      const epoch = await failure(rpc(-32603, "Internal error", { message: "usage limit reached", http_status: 429, resets_at: 1795251600 }));
      expect(epoch).toBeInstanceOf(UsageLimitError);
      expect(epoch).toMatchObject({ resetsAt: 1795251600, status: 429 });
      const iso = await failure(rpc(-32603, "Internal error", { error: { message: "You are out of credits" }, resetsAt: "2026-11-21T09:00:00Z" }));
      expect(iso).toMatchObject({ resetsAt: 1795251600 });
    });

    it("keeps a passing rate limit a ProviderError, with the reason and the status", async () => {
      const err = await failure(rpc(-32603, "Internal error", { message: "API error (status 429 Too Many Requests): rate limit exceeded, retry in 2s", http_status: 429 }));
      expect(err).toBeInstanceOf(ProviderError);
      expect(err).not.toBeInstanceOf(UsageLimitError);
      expect(err).toMatchObject({ status: 429 });
      expect((err as Error).message).toBe("fake: rate limit exceeded, retry in 2s (429)");
    });

    it("reads the reason wherever the agent put it", async () => {
      expect(((await failure(rpc(-32603, "Internal error", "upstream closed the stream"))) as Error).message).toBe("fake: upstream closed the stream");
      expect(((await failure(rpc(-32603, "Internal error", { error: "model overloaded", status: 503 }))) as ProviderError).message).toBe("fake: model overloaded (503)");
      expect(((await failure(rpc(-32603, "Internal error", { details: "boom" }))) as Error).message).toBe("fake: boom");
      // a message that already says something keeps it, with the data's reason after it
      expect(((await failure(rpc(-32603, "Prompt failed", { message: "context too long" }))) as Error).message).toBe("fake: Prompt failed: context too long");
      // data with nothing to read adds nothing
      expect(((await failure(rpc(-32602, "Invalid params: model not found: x", { providerId: "ollama", modelId: "x" }))) as Error).message).toBe("fake: Invalid params: model not found: x");
      expect(((await failure(rpc(-32603, "Internal error"))) as Error).message).toBe("fake: Internal error");
    });

    it("is a sign-in problem when the data says so", async () => {
      expect(await failure(rpc(-32603, "Internal error", { message: "API error (status 401 Unauthorized): token expired", http_status: 401 }))).toBeInstanceOf(AuthRequiredError);
    });

    it("is typed the same way in an interactive session", async () => {
      const fake = fakeConnection({ promptError: rpc(-32603, "Internal error", { message: "API error (status 402 Payment Required): Grok Build usage balance exhausted", http_status: 402 }) });
      const s = provider(fake).openSession({ cwd: "/tmp/proj", permissions: { decide: async () => "deny" } });
      const err = await collect(s.send("hi")).then(() => undefined, (e: unknown) => e);
      await s.close();
      expect(err).toBeInstanceOf(UsageLimitError);
      expect((err as Error).message).toBe("fake: Grok Build usage balance exhausted (402)");
    });
  });

  it("lists models from the session's older models list (Gemini CLI)", async () => {
    const fake = fakeConnection({ legacyModels: true });
    expect(await provider(fake).listModels()).toEqual([
      { id: "auto", display_name: "Auto", description: "Picks for you", is_default: true },
      { id: "gemini-pro", display_name: "Gemini Pro" },
    ]);
  });

  it("reports the agent's advertised version", async () => {
    expect(await provider(fakeConnection()).version()).toBe("FakeAgent 9.9");
  });
});

describe("AcpProvider.status", () => {
  it("is signed in when the agent opens a session, and closes the agent", async () => {
    const fake = fakeConnection();
    expect(await provider(fake).status()).toEqual({ signedIn: true });
    expect(fake.closed).toHaveBeenCalled();
  });

  it("is signed out when the agent refuses the session, with the login command the agent names", async () => {
    const refused = Object.assign(new Error("Authentication required"), { code: -32000 });
    const plain = await provider(fakeConnection({ sessionError: refused })).status();
    expect(plain).toMatchObject({ signedIn: false });
    expect(plain.loginCommand).toBeUndefined();

    const fake = fakeConnection({
      sessionError: refused,
      authMethods: [{ id: "login", name: "Login", _meta: { "terminal-auth": { command: "/opt/homebrew/bin/kimi", args: ["login"] } } }],
    });
    expect(await provider(fake).status()).toMatchObject({ signedIn: false, loginCommand: "kimi login" });
    expect(fake.closed).toHaveBeenCalled();
  });

  it("cannot tell when the agent fails some other way or never answers", async () => {
    const broken = await provider(fakeConnection({ sessionError: new Error("spawn EACCES") })).status();
    expect(broken.signedIn).toBeUndefined();
    expect(broken.detail).toMatch(/EACCES/);

    vi.useFakeTimers();
    try {
      const fake = fakeConnection({ hangOnSession: true });
      const pending = provider(fake).status();
      await vi.advanceTimersByTimeAsync(13_000);
      const status = await pending;
      expect(status.signedIn).toBeUndefined();
      expect(status.detail).toMatch(/did not answer/);
      expect(fake.closed).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("acpMcpServers", () => {
  const init = (http?: boolean) => ({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http } } }) as never;

  it("maps specs to ACP http servers, empty headers when none", () => {
    expect(acpMcpServers("fake", init(true), undefined)).toEqual([]);
    expect(acpMcpServers("fake", init(true), { envlocal: { url: "http://127.0.0.1:4242/mcp" } })).toEqual([
      { type: "http", name: "envlocal", url: "http://127.0.0.1:4242/mcp", headers: [] },
    ]);
    expect(acpMcpServers("fake", init(true), { s: { url: "https://x/mcp", headers: { Authorization: "Bearer t" } } })).toEqual([
      { type: "http", name: "s", url: "https://x/mcp", headers: [{ name: "Authorization", value: "Bearer t" }] },
    ]);
  });

  it("refuses HTTP servers an agent has not said it can reach", () => {
    expect(acpMcpServers("fake", init(false), {})).toEqual([]);
    expect(() => acpMcpServers("fake", init(false), { s: { url: "https://x/mcp" } })).toThrow(ProviderError);
    expect(() => acpMcpServers("fake", init(), { s: { url: "https://x/mcp" } })).toThrow(/cannot connect to HTTP MCP servers/);
  });
});

describe("rejectOption", () => {
  it("prefers reject_once, then reject_always, then the first option", () => {
    const req = (kinds: string[]) =>
      ({ sessionId: "s", toolCall: { toolCallId: "t", title: "x" }, options: kinds.map((kind, i) => ({ optionId: `o${i}`, name: kind, kind })) }) as never;
    expect(rejectOption(req(["allow_once", "reject_once"]))).toEqual({ outcome: { outcome: "selected", optionId: "o1" } });
    expect(rejectOption(req(["allow_once", "reject_always"]))).toEqual({ outcome: { outcome: "selected", optionId: "o1" } });
    expect(rejectOption(req(["allow_once"]))).toEqual({ outcome: { outcome: "selected", optionId: "o0" } });
    expect(rejectOption(req([]))).toEqual({ outcome: { outcome: "cancelled" } });
  });
});

// ── the agentic session layer ──────────────────────────────────────────

import { isSessionProvider, type SessionPermissionDecision } from "../../src/core/provider.js";

function sessionFake(opts: { permissionDecision?: SessionPermissionDecision; interactive?: boolean; http?: boolean } = {}) {
  let handlers: AcpHandlers = {};
  const calls: Record<string, unknown[]> = { setSessionMode: [], cancel: [], newSession: [], resumeSession: [] };
  const agent = {
    newSession: async (p: unknown) => {
      calls["newSession"]!.push(p);
      return { sessionId: "ses-9", configOptions: [], modes: { currentModeId: "build", availableModes: [{ id: "build" }, { id: "plan" }] } };
    },
    resumeSession: async (p: unknown) => {
      calls["resumeSession"]!.push(p);
      return { configOptions: [], modes: null };
    },
    setSessionMode: async (p: unknown) => {
      calls["setSessionMode"]!.push(p);
      return {};
    },
    cancel: async (p: unknown) => {
      calls["cancel"]!.push(p);
    },
    prompt: async () => {
      const push = (update: unknown) => handlers.onUpdate?.({ sessionId: "ses-9", update } as never);
      if (opts.interactive) {
        push({
          sessionUpdate: "plan",
          entries: [
            { content: "Ask for a name", priority: "high", status: "in_progress" },
            { content: "Continue", priority: "medium", status: "pending" },
          ],
        });
        const answer = await (handlers as AcpHandlers & {
          onInput?: (request: unknown) => Promise<unknown>;
        }).onInput?.({
          sessionId: "ses-9",
          mode: "form",
          message: "Name the workspace",
          requestedSchema: {
            type: "object",
            properties: { name: { type: "string", title: "Workspace name" } },
            required: ["name"],
          },
        });
        push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(answer) } });
      }
      push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wor" } });
      push({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read README.md", kind: "read", rawInput: { path: "README.md" } });
      const answer = await (handlers.onPermission
        ? handlers.onPermission({
            sessionId: "ses-9",
            toolCall: { toolCallId: "tc-1", title: "Read README.md", kind: "read", rawInput: { path: "README.md" } },
            options: [
              { optionId: "y", name: "Yes", kind: "allow_once" },
              { optionId: "ya", name: "Always", kind: "allow_always" },
              { optionId: "n", name: "No", kind: "reject_once" },
            ],
          } as never)
        : Promise.resolve({ outcome: { outcome: "cancelled" } } as never));
      push({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed", rawOutput: { picked: (answer as { outcome: { optionId?: string } }).outcome.optionId ?? "none" } });
      // a stray update after completion: the call's metadata has been let go of by then
      push({ sessionUpdate: "tool_call_update", toolCallId: "tc-1", rawOutput: { late: true } });
      push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "king" } });
      return { stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 2 } };
    },
  };
  const closed = vi.fn();
  const conn: AcpConnection = {
    agent: agent as never,
    init: {
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: opts.http ?? false } },
      agentInfo: { name: "FakeAgent" },
    } as never,
    setHandlers: (h) => {
      handlers = h;
    },
    close: closed,
  };
  return { conn, calls, closed };
}

describe("AcpProvider.openSession", () => {
  it("is a SessionProvider", () => {
    const fake = sessionFake();
    expect(isSessionProvider(provider(fake))).toBe(true);
  });

  it("runs verbatim: no mode forcing, tool events streamed, approvals answered via the handler", async () => {
    const fake = sessionFake();
    const decisions: unknown[] = [];
    const s = provider(fake).openSession({
      cwd: "/tmp/proj",
      permissions: {
        decide: async (req) => {
          decisions.push(req.tool);
          return "allow_always";
        },
      },
    });
    const events = await collect(s.send("work"));
    await s.close();
    expect(s.id).toBe("ses-9");
    // verbatim: the agent keeps its own default mode
    expect(fake.calls["setSessionMode"]).toEqual([]);
    expect(fake.calls["newSession"]).toEqual([{ cwd: "/tmp/proj", mcpServers: [] }]);
    expect(decisions).toEqual(["Read README.md"]);
    const tools = events.filter((e) => e.type === "tool_call") as Array<Record<string, unknown>>;
    expect(tools[0]).toMatchObject({ id: "tc-1", status: "started", kind: "read", title: "Read README.md" });
    // allow_always picked the agent's allow_always option
    expect(tools[1]).toMatchObject({ status: "completed", output: { picked: "ya" } });
    expect(tools[1]).toHaveProperty("title", "Read README.md");
    // once completed, the call is forgotten: a late update carries no remembered title
    expect(tools[2]).toMatchObject({ id: "tc-1", status: "updated", name: "tool", output: { late: true } });
    expect(tools[2]).not.toHaveProperty("title");
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text)).toEqual(["wor", "king"]);
    expect(events.find((e) => e.type === "permission")).toMatchObject({ decision: "allow_always" });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
    expect(fake.closed).toHaveBeenCalled();
  });

  it("passes options.mcpServers to newSession and resumeSession", async () => {
    const mcpServers = { envlocal: { url: "http://127.0.0.1:4242/mcp" } };
    const expected = [{ type: "http", name: "envlocal", url: "http://127.0.0.1:4242/mcp", headers: [] }];
    const fake = sessionFake({ http: true });
    const s = provider(fake).openSession({ cwd: "/tmp/proj", mcpServers, permissions: { decide: async () => "deny" } });
    await collect(s.send("hi"));
    await s.close();
    expect(fake.calls["newSession"]).toEqual([{ cwd: "/tmp/proj", mcpServers: expected }]);

    const again = sessionFake({ http: true });
    const r = provider(again).openSession({ cwd: "/tmp/proj", resume: "ses-9", mcpServers, permissions: { decide: async () => "deny" } });
    await collect(r.send("hi"));
    await r.close();
    expect(again.calls["resumeSession"]).toEqual([{ sessionId: "ses-9", cwd: "/tmp/proj", mcpServers: expected }]);
  });

  it("fails the turn when the agent cannot reach HTTP MCP servers", async () => {
    const fake = sessionFake();
    const s = provider(fake).openSession({
      cwd: "/tmp/proj",
      mcpServers: { envlocal: { url: "http://127.0.0.1:4242/mcp" } },
      permissions: { decide: async () => "deny" },
    });
    await expect(collect(s.send("hi"))).rejects.toThrow(/cannot connect to HTTP MCP servers/);
    await s.close();
    expect(fake.calls["newSession"]).toEqual([]);
  });

  it("honors native.mode, resume, and interrupt", async () => {
    const fake = sessionFake();
    const s = provider(fake).openSession({
      cwd: "/tmp/proj",
      resume: "ses-old",
      native: { mode: "plan" },
      permissions: { decide: async () => "deny" },
    });
    await collect(s.send("hi"));
    expect(fake.calls["resumeSession"]).toEqual([{ sessionId: "ses-old", cwd: "/tmp/proj" }]);
    expect(fake.calls["setSessionMode"]).toEqual([{ sessionId: "ses-old", modeId: "plan" }]);
    await s.interrupt();
    expect(fake.calls["cancel"]).toEqual([{ sessionId: "ses-old" }]);
    await s.close();
  });

  it("puts the agent in the mode matching permissionMode, and follows setPermissionMode", async () => {
    const fake = sessionFake();
    const s = provider(fake).openSession({ cwd: "/tmp/proj", permissionMode: "plan", permissions: { decide: async () => "allow" } });
    await collect(s.send("hi"));
    expect(fake.calls["setSessionMode"]).toEqual([{ sessionId: "ses-9", modeId: "plan" }]);
    await s.setPermissionMode!("default");
    expect(fake.calls["setSessionMode"]).toEqual([{ sessionId: "ses-9", modeId: "plan" }, { sessionId: "ses-9", modeId: "build" }]);
    // no accept-edits mode on this agent: nothing to switch, permission answers follow it instead
    await s.setPermissionMode!("acceptEdits");
    expect(fake.calls["setSessionMode"]).toHaveLength(2);
    await s.close();
  });

  it("answers permission requests by mode before asking the host", async () => {
    const decide = vi.fn(async () => "deny" as const);
    const fake = sessionFake();
    const s = provider(fake).openSession({ cwd: "/tmp/proj", permissionMode: "bypassPermissions", permissions: { decide } });
    const events = await collect(s.send("hi"));
    await s.close();
    expect(decide).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === "permission")).toMatchObject({ decision: "allow" });
    expect(["read", "edit", "delete", "execute"].map((k) => acpModeDecision("plan", k))).toEqual([undefined, "deny", "deny", "deny"]);
    expect(["read", "edit", "move", "execute"].map((k) => acpModeDecision("acceptEdits", k))).toEqual([undefined, "allow", "allow", undefined]);
    expect(acpModeDecision("default", "edit")).toBeUndefined();
  });

  it("skips an effort the picked model does not offer instead of failing the turn", async () => {
    const fake = fakeConnection({ modelEfforts: { a: ["medium", "high"], b: null } });
    const s = provider(fake).openSession({ cwd: "/tmp/proj", model: "b", effort: "high", permissions: { decide: async () => "deny" } });
    const events = await collect(s.send("hi"));
    await s.close();
    expect(fake.calls["setSessionConfigOption"]).toEqual([{ sessionId: "ses-1", configId: "model", value: "b" }]);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });

  it("forwards ACP elicitations and plan updates through the generic session contract", async () => {
    const fake = sessionFake({ interactive: true });
    const requests: Array<Record<string, unknown>> = [];
    const s = provider(fake).openSession({
      cwd: "/tmp/proj",
      permissions: { decide: async () => "allow" },
      input: {
        respond: async (request: Record<string, unknown>) => {
          requests.push(request);
          return { action: "accept", values: { name: "Ruri" } };
        },
      },
    } as never);
    const events = await collect(s.send("work"));
    await s.close();

    expect(requests[0]).toMatchObject({
      provider: "fake",
      kind: "form",
      message: "Name the workspace",
      fields: [{ id: "name", label: "Workspace name", type: "string", required: true }],
    });
    expect(events.find((event) => event.type === "plan")).toEqual({
      type: "plan",
      plan: {
        entries: [
          { content: "Ask for a name", priority: "high", status: "in_progress" },
          { content: "Continue", priority: "medium", status: "pending" },
        ],
      },
    });
    expect(events.filter((event) => event.type === "text").map((event) => (event as { text: string }).text).join(""))
      .toContain('"content":{"name":"Ruri"}');
  });

  it("supports Antigravity HTTP MCP, native systemPrompt append, usage_update context, tool names, mode matching, and idle onEvent", async () => {
    const calls: Record<string, unknown[]> = { newSession: [], setSessionMode: [] };
    let handlers: AcpHandlers = {};
    const conn: AcpConnection = {
      agent: {
        newSession: async (p: unknown) => {
          calls["newSession"]!.push(p);
          handlers.onUpdate?.({ sessionId: "ses-ag", update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 } } as never);
          return {
            sessionId: "ses-ag",
            configOptions: [],
            modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }] },
          };
        },
        resumeSession: async () => ({ configOptions: [], modes: null }),
        setSessionMode: async (p: unknown) => {
          calls["setSessionMode"]!.push(p);
          return {};
        },
        setSessionConfigOption: async () => ({}),
        cancel: async () => {},
        request: async () => ({}),
        prompt: async () => {
          handlers.onUpdate?.({
            sessionId: "ses-ag",
            update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "read_file", kind: "read", title: "File a.ts", rawInput: { Path: "/tmp/a.ts" } },
          } as never);
          handlers.onUpdate?.({
            sessionId: "ses-ag",
            update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawOutput: "ok" },
          } as never);
          handlers.onUpdate?.({
            sessionId: "ses-ag",
            update: { sessionUpdate: "usage_update", used: 12_345, size: 1_048_576 },
          } as never);
          return { stopReason: "end_turn", usage: { inputTokens: 25_000, outputTokens: 200 } };
        },
      } as never,
      init: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" },
      } as never,
      setHandlers: (h) => {
        handlers = h;
      },
      close: vi.fn(),
    };
    const agy = new AcpProvider({
      id: "antigravity",
      label: "Google Antigravity",
      command: "agy",
      httpMcp: true,
      nativeSystemPrompt: true,
      connect: async () => conn,
    });
    expect(agy.sessionCapabilities).toEqual({ fork: false, mcpServers: true, nativeSystemPrompt: true });

    const background: unknown[] = [];
    const s = agy.openSession({
      cwd: "/tmp/proj",
      systemPrompt: "RURI BRIEF",
      mcpServers: { ruri: { url: "http://127.0.0.1:7777/ruri-mcp/c1" } },
      native: { mode: "acceptEdits" },
      permissions: { decide: async () => "allow" },
      onEvent: (ev) => background.push(ev),
    });

    const events = await collect(s.send("hello"));
    expect(calls["newSession"]).toEqual([
      {
        cwd: "/tmp/proj",
        mcpServers: [{ type: "http", name: "ruri", url: "http://127.0.0.1:7777/ruri-mcp/c1", headers: [] }],
        _meta: { antigravity: { systemPrompt: { append: "RURI BRIEF" } } },
      },
    ]);
    expect(calls["setSessionMode"]).toEqual([{ sessionId: "ses-ag", modeId: "accept-edits" }]);
    expect(events[0]).toEqual({ type: "session", sessionId: "ses-ag", nativeSystemPrompt: true });
    expect(events.find((e) => e.type === "tool_call" && e.status === "started")).toMatchObject({
      name: "read_file",
      kind: "read",
      title: "File a.ts",
    });
    expect(events.at(-1)).toMatchObject({
      type: "done",
      contextTokens: 12_345,
      contextWindow: 1_048_576,
    });

    // Unsolicited reactive wakeup event after turn ends reaches onEvent
    handlers.onUpdate?.({
      sessionId: "ses-ag",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "woke up!" } },
    } as never);
    expect(background).toContainEqual({ type: "text", text: "woke up!" });
    await s.close();
  });
});

describe("AcpProvider over a real ACP connection", () => {
  it("answers an agent's elicitation through the SDK's client handler", async () => {
    const agent = fileURLToPath(new URL("../fixtures/acp-elicit-agent.mjs", import.meta.url));
    const p = new AcpProvider({ id: "wire", label: "Wire", command: process.execPath, path: process.execPath, args: [agent] });
    const requests: Array<Record<string, unknown>> = [];
    const s = p.openSession({
      cwd: os.tmpdir(),
      permissions: { decide: async () => "deny" },
      input: {
        respond: async (request: Record<string, unknown>) => {
          requests.push(request);
          return { action: "accept", values: { name: "Ruri" } };
        },
      },
    } as never);
    const events = await collect(s.send("work"));
    await s.close();
    expect(requests[0]).toMatchObject({ provider: "wire", kind: "form", message: "Name the workspace" });
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toContain('"name":"Ruri"');
  }, 20_000);

  it("carries a session's models and a turn's usage and context size over the wire", async () => {
    const agent = fileURLToPath(new URL("../fixtures/acp-elicit-agent.mjs", import.meta.url));
    const p = new AcpProvider({ id: "wire", label: "Wire", command: process.execPath, path: process.execPath, args: [agent] });
    expect((await p.listModels()).map((m) => m.id)).toEqual(["m1"]);
    const events = await collect(p.run({ prompt: "ping" }));
    // no input handler on a completion turn: the question is declined
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toContain('"action":"decline"');
    expect(events.at(-1)).toMatchObject({ type: "done", usage: { input_tokens: 11, output_tokens: 4 }, contextWindow: 4096, costUsd: 0.001 });
  }, 20_000);
});
