import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({ query: queryMock }));

import { AuthRequiredError } from "../../src/core/errors.js";
import { isSessionProvider, type AgentEvent, type SessionPermissionRequest } from "../../src/core/provider.js";
import { ClaudeProvider } from "../../src/core/providers/claude.js";
import { askUserQuestionRequest, claudeToolKind } from "../../src/core/providers/claudeSession.js";
import { collect } from "../helpers/fakeProvider.js";

type CanUse = (tool: string, input: Record<string, unknown>, o: { signal: AbortSignal; suggestions?: unknown[] }) => Promise<Record<string, unknown>>;

/**
 * A fake Claude Code: each queued user turn gets a reply that runs one Bash
 * call (through canUseTool, like the CLI asks), streams text, and ends in a
 * result. `script` can replace the reply.
 */
function fakeClaude(script?: (turn: number, canUseTool: CanUse) => AsyncGenerator<Record<string, unknown>>) {
  const interrupt = vi.fn(async () => {});
  const setPermissionMode = vi.fn(async () => {});
  const close = vi.fn();
  queryMock.mockImplementation((arg: { prompt: AsyncIterable<unknown>; options: { canUseTool: CanUse } }) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "init", session_id: "sess-1" };
      let turn = 0;
      for await (const _msg of arg.prompt) {
        turn += 1;
        if (script) {
          yield* script(turn, arg.options.canUseTool);
          continue;
        }
        const decision = await arg.options.canUseTool("Bash", { command: "ls", description: "List files" }, { signal: new AbortController().signal });
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          uuid: `a-${turn}-1`,
          message: { model: "claude-sonnet-99", content: [{ type: "tool_use", id: `tu-${turn}`, name: "Bash", input: { command: "ls", description: "List files" } }], usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } },
        };
        yield {
          type: "user",
          parent_tool_use_id: null,
          message: { content: [{ type: "tool_result", tool_use_id: `tu-${turn}`, is_error: decision["behavior"] !== "allow", content: decision["behavior"] === "allow" ? "a.txt" : "denied" }] },
        };
        yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hmm" } } };
        yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: `reply ${turn}` } } };
        yield {
          type: "assistant",
          parent_tool_use_id: null,
          uuid: `a-${turn}-2`,
          message: { model: "claude-sonnet-99", content: [{ type: "text", text: `reply ${turn}` }], usage: { input_tokens: 20, cache_read_input_tokens: 100, output_tokens: 8 } },
        };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          session_id: "sess-1",
          result: `reply ${turn}`,
          stop_reason: "end_turn",
          total_cost_usd: 0.01 * turn,
          usage: { input_tokens: 30, output_tokens: 13 },
          modelUsage: { "claude-sonnet-99": { contextWindow: 1_000_000 } },
        };
      }
    },
    interrupt,
    setPermissionMode,
    close,
  }));
  return { interrupt, setPermissionMode, close };
}

const lastOptions = () => queryMock.mock.calls.at(-1)![0].options;
const provider = (opts: ConstructorParameters<typeof ClaudeProvider>[0] = {}) => new ClaudeProvider({ path: process.execPath, ...opts });

beforeEach(() => queryMock.mockReset());

describe("ClaudeProvider.openSession", () => {
  it("is a SessionProvider like Codex and ACP agents", () => {
    expect(isSessionProvider(provider())).toBe(true);
    expect(provider().sessionCapabilities).toEqual({ fork: true, mcpServers: true, nativeSystemPrompt: true });
  });

  it("streams a turn as shared events: session, tool calls with the host's decision, thinking, text, context, turn, done", async () => {
    fakeClaude();
    const asked: SessionPermissionRequest[] = [];
    const s = provider().openSession({ cwd: "/work", permissions: { decide: async (r) => (asked.push(r), "allow") } });
    const events = await collect(s.send("list the files"));
    expect(asked[0]).toMatchObject({ provider: "claude", tool: "Bash", kind: "execute", title: "List files", input: { command: "ls" } });
    expect(events.map((e) => e.type)).toEqual(["session", "permission", "context", "tool_call", "tool_call", "thinking", "text", "context", "context", "turn", "done"]);
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      expect.objectContaining({ id: "tu-1", name: "Bash", kind: "execute", status: "started", input: { command: "ls", description: "List files" } }),
      expect.objectContaining({ id: "tu-1", name: "Bash", status: "completed", output: "a.txt" }),
    ]);
    expect(events.find((e) => e.type === "text")).toEqual({ type: "text", text: "reply 1" });
    expect(events.at(-3)).toEqual({ type: "context", tokens: 128, window: 1_000_000 });
    expect(events.at(-2)).toEqual({ type: "turn", id: "a-1-2" });
    expect(events.at(-1)).toEqual({
      type: "done",
      usage: { input_tokens: 30, output_tokens: 13, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      costUsd: 0.01,
      contextTokens: 128,
      contextWindow: 1_000_000,
      stopReason: "end_turn",
    });
    expect(s.id).toBe("sess-1");
    // the second turn rides the same warm process
    const second = await collect(s.send("again"));
    expect(second[0]).toEqual({ type: "session", sessionId: "sess-1" });
    expect(second.find((e) => e.type === "text")).toEqual({ type: "text", text: "reply 2" });
    expect(queryMock).toHaveBeenCalledTimes(1);
    await s.close();
  });

  it("passes cwd, parity, model, effort, resume/fork, permission mode, system prompt and MCP servers to the SDK", async () => {
    fakeClaude();
    const s = provider({ configDir: "/tmp/other-account" }).openSession({
      cwd: "/work",
      parity: "isolated",
      model: "opus",
      effort: "high",
      resume: "old-sess",
      forkAt: "a-3-2",
      permissionMode: "plan",
      systemPrompt: "Be brief.",
      appName: "ruri",
      mcpServers: { notes: { url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer x" }, allowedTools: ["read"] } },
      permissions: { decide: async () => "allow" },
    });
    const events = await collect(s.send("hi"));
    const o = lastOptions();
    expect(o).toMatchObject({
      cwd: "/work",
      settingSources: [],
      strictMcpConfig: true,
      model: "opus[1m]",
      effort: "high",
      resume: "old-sess",
      forkSession: true,
      resumeSessionAt: "a-3-2",
      permissionMode: "plan",
      allowDangerouslySkipPermissions: true,
      systemPrompt: { type: "preset", preset: "claude_code", append: "Be brief." },
      mcpServers: { notes: { type: "http", url: "http://127.0.0.1:9/mcp", headers: { Authorization: "Bearer x" } } },
    });
    expect(o.mcpServersDelivery).toMatch(/^(argv|initialize)$/);
    expect(o.env.CLAUDE_CONFIG_DIR).toBe(path.resolve("/tmp/other-account"));
    expect(o.env.CLAUDE_AGENT_SDK_CLIENT_APP).toMatch(/^ruri\//);
    expect(events[0]).toEqual({ type: "session", sessionId: "sess-1", nativeSystemPrompt: true });
    await s.close();
  });

  it("refuses an MCP tool outside the server's allow list without asking the host", async () => {
    let answer: Record<string, unknown> | undefined;
    fakeClaude(async function* (_turn, canUseTool) {
      answer = await canUseTool("mcp__notes__delete", {}, { signal: new AbortController().signal });
      yield { type: "result", subtype: "success", is_error: false, session_id: "sess-1", result: "", usage: {} };
    });
    const decide = vi.fn(async () => "allow" as const);
    const s = provider().openSession({ cwd: "/w", mcpServers: { notes: { url: "http://x/mcp", allowedTools: ["read"] } }, permissions: { decide } });
    await collect(s.send("go"));
    expect(answer).toMatchObject({ behavior: "deny" });
    expect(decide).not.toHaveBeenCalled();
    await s.close();
  });

  it("names the MCP server on a permission request, and remembers allow_always / deny_always", async () => {
    const answers: Array<Record<string, unknown>> = [];
    fakeClaude(async function* (_turn, canUseTool) {
      const signal = new AbortController().signal;
      answers.push(await canUseTool("mcp__notes__read", { id: 1 }, { signal }));
      answers.push(await canUseTool("Write", { file_path: "/w/a" }, { signal }));
      answers.push(await canUseTool("Write", { file_path: "/w/b" }, { signal }));
      yield { type: "result", subtype: "success", is_error: false, session_id: "sess-1", result: "", usage: {} };
    });
    const asked: SessionPermissionRequest[] = [];
    const s = provider().openSession({
      cwd: "/w",
      mcpServers: { notes: { url: "http://x/mcp" } },
      permissions: { decide: async (r) => (asked.push(r), r.tool === "read" ? "allow_always" : "deny_always") },
    });
    await collect(s.send("go"));
    expect(asked.map((r) => [r.tool, r.server, r.kind])).toEqual([["read", "notes", "other"], ["Write", undefined, "edit"]]);
    expect(answers[0]).toMatchObject({ behavior: "allow", updatedPermissions: [{ type: "addRules", rules: [{ toolName: "mcp__notes__read" }], behavior: "allow", destination: "session" }] });
    expect(answers[1]).toMatchObject({ behavior: "deny" });
    expect(answers[2]).toMatchObject({ behavior: "deny" }); // not asked again
    await s.close();
  });

  it("sends AskUserQuestion to the input handler and answers with the chosen labels", async () => {
    let answer: Record<string, unknown> | undefined;
    const input = { questions: [{ question: "Which db?", header: "DB", multiSelect: false, options: [{ label: "pg", description: "Postgres" }, { label: "sqlite", description: "file" }] }] };
    fakeClaude(async function* (_turn, canUseTool) {
      answer = await canUseTool("AskUserQuestion", input, { signal: new AbortController().signal });
      yield { type: "result", subtype: "success", is_error: false, session_id: "sess-1", result: "", usage: {} };
    });
    const s = provider().openSession({
      cwd: "/w",
      permissions: { decide: async () => "deny" },
      input: { respond: async (req) => (expect(req.fields?.[0]).toMatchObject({ id: "Which db?", type: "select" }), { action: "accept", values: { "Which db?": "pg" } }) },
    });
    await collect(s.send("go"));
    expect(answer).toEqual({ behavior: "allow", updatedInput: { ...input, answers: { "Which db?": "pg" } } });
    await s.close();
  });

  it("switches permission mode before the first turn and live afterwards", async () => {
    const fake = fakeClaude();
    const s = provider().openSession({ cwd: "/w", permissions: { decide: async () => "allow" } });
    await s.setPermissionMode!("acceptEdits");
    await collect(s.send("one"));
    expect(lastOptions().permissionMode).toBe("acceptEdits");
    await s.setPermissionMode!("bypassPermissions");
    expect(fake.setPermissionMode).toHaveBeenCalledWith("bypassPermissions");
    await s.close();
  });

  it("fails a turn with the typed error the CLI's result carries", async () => {
    fakeClaude(async function* () {
      yield { type: "result", subtype: "success", is_error: true, session_id: "sess-1", result: "Not logged in · Please run /login", usage: {} };
    });
    const s = provider().openSession({ cwd: "/w", permissions: { decide: async () => "allow" } });
    await expect(collect(s.send("hi"))).rejects.toBeInstanceOf(AuthRequiredError);
    await s.close();
  });

  it("ends an interrupted turn with done/interrupted rather than an error", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fake = fakeClaude(async function* () {
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } };
      await gate;
      yield { type: "result", subtype: "error_during_execution", is_error: true, session_id: "sess-1", errors: ["aborted"], usage: {} };
    });
    fake.interrupt.mockImplementation(async () => release());
    const s = provider().openSession({ cwd: "/w", permissions: { decide: async () => "allow" } });
    const events: AgentEvent[] = [];
    for await (const e of s.send("go")) {
      events.push(e);
      if (e.type === "text") await s.interrupt();
    }
    expect(fake.interrupt).toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "interrupted" });
    await s.close();
  });

  it("tags a subagent's tool calls and text with its thread", async () => {
    fakeClaude(async function* () {
      yield { type: "assistant", parent_tool_use_id: "task-1", uuid: "s1", message: { content: [{ type: "text", text: "sub says" }, { type: "tool_use", id: "tu-s", name: "Grep", input: { pattern: "x" } }] } };
      yield { type: "result", subtype: "success", is_error: false, session_id: "sess-1", result: "", usage: {} };
    });
    const s = provider().openSession({ cwd: "/w", permissions: { decide: async () => "allow" } });
    const events = await collect(s.send("go"));
    expect(events).toContainEqual({ type: "text", text: "sub says", thread: "task-1" });
    expect(events).toContainEqual(expect.objectContaining({ type: "tool_call", id: "tu-s", name: "Grep", kind: "read", thread: "task-1", status: "started" }));
    await s.close();
  });
});

describe("Claude session helpers", () => {
  it("categorizes Claude Code's tools like the other harnesses do", () => {
    expect(["Bash", "Edit", "Read", "WebFetch", "Task", "ExitPlanMode", "mcp__x__y"].map(claudeToolKind)).toEqual(["execute", "edit", "read", "fetch", "think", "switch_mode", "other"]);
  });
  it("makes a multi-select question a multiselect field", () => {
    const req = askUserQuestionRequest("claude", "s", { questions: [{ question: "Which?", header: "H", multiSelect: true, options: [{ label: "a" }, { label: "b" }] }] });
    expect(req).toMatchObject({ kind: "questions", message: "Which?", fields: [{ id: "Which?", type: "multiselect", allowOther: true }] });
  });
});
