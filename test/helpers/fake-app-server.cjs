#!/usr/bin/env node
/**
 * A scripted `codex app-server` for CodexAgentSession tests: JSON-RPC over
 * stdio, thread/turn API. One turn: two message deltas, a command execution
 * gated on an approval round-trip (the decision is echoed into the command
 * output so tests can assert it), token usage, and a completed message whose
 * full text exceeds the deltas (exercising the gap fill).
 */
const readline = require("node:readline");

const rl = readline.createInterface({ input: process.stdin });
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

let THREAD = "th-fake-1";
let turnSeq = 0;
let interactive = false;
let interactiveAnswers;
let currentTimeOk = false;
let startConfig = null;
let startModes = null;

function startTools() {
  const turnId = `turn-${turnSeq}`;
  notify("item/started", {
    threadId: THREAD,
    turnId,
    item: {
      type: "collabAgentToolCall",
      id: "agent-1",
      tool: "spawnAgent",
      status: "inProgress",
      senderThreadId: THREAD,
      receiverThreadIds: ["sub-1"],
      prompt: "Check the tests",
      model: "gpt-test",
      reasoningEffort: "high",
      agentsStates: {},
    },
  });
  notify("item/completed", {
    threadId: THREAD,
    turnId,
    item: {
      type: "collabAgentToolCall",
      id: "agent-1",
      tool: "spawnAgent",
      status: "completed",
      senderThreadId: THREAD,
      receiverThreadIds: ["sub-1"],
      prompt: "Check the tests",
      model: "gpt-test",
      reasoningEffort: "high",
      agentsStates: { "sub-1": { status: "completed" } },
    },
  });
  // the spawned agent works on its own thread: announced, then a command and
  // a message of its own; its deltas and its turn ending are not the
  // session's, and a thread nobody here spawned is nobody's business
  notify("thread/started", { thread: { id: "sub-1", parentThreadId: THREAD } });
  notify("item/started", {
    threadId: "sub-1",
    turnId: "sub-turn-1",
    item: { type: "commandExecution", id: "sub-exec-1", command: "bun test", cwd: "/tmp", status: "inProgress" },
  });
  notify("item/agentMessage/delta", { threadId: "sub-1", turnId: "sub-turn-1", itemId: "sub-msg-1", delta: "All " });
  notify("item/completed", {
    threadId: "sub-1",
    turnId: "sub-turn-1",
    item: { type: "agentMessage", id: "sub-msg-1", text: "All tests pass." },
  });
  notify("turn/completed", { threadId: "sub-1", turn: { id: "sub-turn-1", status: "completed", error: null } });
  notify("item/completed", {
    threadId: "stranger",
    turnId: "x",
    item: { type: "agentMessage", id: "stranger-1", text: "not ours" },
  });
  notify("item/started", {
    threadId: THREAD,
    turnId,
    item: { type: "commandExecution", id: "exec-1", command: "echo hi", cwd: "/tmp", status: "inProgress" },
  });
  send({
    jsonrpc: "2.0",
    id: 900,
    method: "item/commandExecution/requestApproval",
    params: { threadId: THREAD, turnId, itemId: "exec-1", command: "echo hi", cwd: "/tmp" },
  });
}

rl.on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  // responses to OUR server requests (input, elicitation, and approval)
  if (msg.method === undefined && msg.id !== undefined) {
    if (msg.id === 899) {
      currentTimeOk = Number.isInteger(msg.result?.currentTimeAt);
      startTools();
      return;
    }
    if (msg.id === 901) {
      interactiveAnswers = msg.result;
      send({
        jsonrpc: "2.0",
        id: 902,
        method: "mcpServer/elicitation/request",
        params: {
          threadId: THREAD,
          turnId: `turn-${turnSeq}`,
          serverName: "demo",
          mode: "form",
          message: "Name this workspace",
          requestedSchema: {
            type: "object",
            properties: {
              name: { type: "string", title: "Workspace name", description: "A short name" },
            },
            required: ["name"],
          },
          _meta: null,
        },
      });
      return;
    }
    if (msg.id === 903) {
      const accepted = msg.result?.action === "accept";
      notify("item/completed", {
        threadId: THREAD,
        turnId: `turn-${turnSeq}`,
        item: {
          type: "mcpToolCall",
          id: "mcp-1",
          server: "envlocal",
          tool: "get_status",
          status: accepted ? "completed" : "failed",
          arguments: {},
          result: accepted ? { content: [{ type: "text", text: "3 blocks" }] } : null,
          error: accepted ? null : { message: "user rejected MCP tool call" },
        },
      });
      finishTurn(`config=${JSON.stringify(startConfig)} approval=${JSON.stringify(msg.result)}`);
      return;
    }
    if (msg.id === 902) {
      finishTurn(`input=${JSON.stringify(interactiveAnswers)} elicitation=${JSON.stringify(msg.result)}`);
      return;
    }
    const decision = msg.result?.decision ?? "no-decision";
    notify("item/completed", {
      threadId: THREAD,
      turnId: `turn-${turnSeq}`,
      item: {
        type: "commandExecution",
        id: "exec-1",
        command: "echo hi",
        cwd: "/tmp",
        status: decision === "accept" || decision === "acceptForSession" ? "completed" : "declined",
        aggregatedOutput: `decision=${JSON.stringify(decision)} currentTime=${currentTimeOk}`,
        exitCode: decision === "accept" || decision === "acceptForSession" ? 0 : 1,
      },
    });
    finishTurn();
    return;
  }
  switch (msg.method) {
    case "initialize":
      send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } });
      break;
    case "initialized":
      break;
    case "config/read":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { config: { model: "gpt-test", mcp_servers: { notes: { command: "notes-mcp" }, envlocal: { url: "http://old/mcp" } } }, origins: {} },
      });
      break;
    case "thread/start":
      startConfig = msg.params.config ?? null;
      startModes = { sandbox: msg.params.sandbox, approvalPolicy: msg.params.approvalPolicy };
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: THREAD, startedFresh: true } } });
      break;
    case "thread/resume":
      if (msg.params.threadId === "th-unavailable") {
        send({ id: msg.id, error: { code: -32000, message: "thread resume failed: service unavailable" } });
        break;
      }
      THREAD = msg.params.threadId;
      send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: THREAD, resumed: true } } });
      break;
    case "thread/fork":
      THREAD = `${msg.params.threadId}-fork-${msg.params.lastTurnId ?? "tip"}`;
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { thread: { id: THREAD, forkedFromId: msg.params.threadId }, forkParams: msg.params },
      });
      break;
    case "model/list":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          data: [
            {
              id: "gpt-test",
              model: "gpt-test",
              displayName: "GPT Test",
              description: "A test model",
              hidden: false,
              supportedReasoningEfforts: [
                { reasoningEffort: "medium", description: "Balanced" },
                { reasoningEffort: "high", description: "Deeper" },
              ],
              defaultReasoningEffort: "medium",
              inputModalities: ["text", "image"],
              supportsPersonality: true,
              multiAgentVersion: "v2",
              serviceTiers: [{ id: "priority", name: "Priority", description: "Lower latency" }],
              defaultServiceTier: "priority",
              isDefault: true,
            },
          ],
          nextCursor: null,
        },
      });
      break;
    case "turn/start": {
      turnSeq += 1;
      const turnId = `turn-${turnSeq}`;
      send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId, status: "inProgress" } } });
      const prompt = msg.params?.input?.find?.((item) => item.type === "text")?.text ?? "";
      if (prompt.includes("[modes]")) {
        // echo the sandbox and approval settings the thread and this turn were given
        finishTurn(JSON.stringify({ start: startModes, turn: { approvalPolicy: msg.params.approvalPolicy, sandboxPolicy: msg.params.sandboxPolicy } }));
        break;
      }
      if (prompt.includes("[plan]")) {
        notify("item/completed", { threadId: THREAD, turnId, item: { type: "plan", id: "plan-1", text: "Inspect, implement, verify." } });
      }
      if (prompt.includes("[reasoning]")) {
        notify("item/reasoning/summaryTextDelta", { threadId: THREAD, turnId, itemId: "reason-1", summaryIndex: 0, delta: "Checking " });
        notify("item/reasoning/summaryTextDelta", { threadId: THREAD, turnId, itemId: "reason-1", summaryIndex: 0, delta: "the files" });
        notify("item/completed", { threadId: THREAD, turnId, item: { type: "reasoning", id: "reason-1", summary: ["Checking the files carefully"] } });
      }
      if (prompt.includes("[die]")) {
        // the engine crashing mid-turn: nothing more is ever said
        process.exit(3);
      }
      if (prompt.includes("[capped]")) {
        // the plan running out: the account's window is used up, then the turn fails
        notify("account/rateLimits/updated", {
          rateLimits: {
            primary: { usedPercent: 100, resetsAt: 1798000000, windowDurationMins: 300 },
            secondary: { usedPercent: 40, resetsAt: 1799000000, windowDurationMins: 10080 },
          },
        });
        notify("turn/completed", {
          threadId: THREAD,
          turn: { id: turnId, status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } },
        });
        break;
      }
      if (prompt.includes("[malformed]")) {
        // shapes the session must survive without taking the host down:
        // a delta with no text, a completion with no turn, usage with no
        // numbers, and a notification nobody has heard of
        notify("item/agentMessage/delta", { threadId: THREAD, turnId, itemId: "msg-1" });
        notify("turn/completed", { threadId: THREAD });
        notify("thread/tokenUsage/updated", { threadId: THREAD, turnId, tokenUsage: null });
        notify("item/completed", { threadId: THREAD, turnId });
        notify("something/new", { threadId: THREAD, turnId, payload: { deep: [1, 2, 3] } });
      }
      if (prompt.includes("[mcp]")) {
        // Codex asks before running an MCP tool: an elicitation whose _meta
        // marks it as a tool approval, with the tool named only in the message
        notify("item/started", {
          threadId: THREAD,
          turnId,
          item: { type: "mcpToolCall", id: "mcp-1", server: "envlocal", tool: "get_status", status: "inProgress", arguments: {} },
        });
        send({
          jsonrpc: "2.0",
          id: 903,
          method: "mcpServer/elicitation/request",
          params: {
            threadId: THREAD,
            turnId,
            serverName: "envlocal",
            mode: "form",
            message: 'Allow the envlocal MCP server to run tool "get_status"?',
            requestedSchema: { type: "object", properties: {} },
            _meta: {
              codex_approval_kind: "mcp_tool_call",
              persist: ["session", "always"],
              tool_description: "Cell count and grid config.",
              tool_params: { verbose: true },
              tool_params_display: [],
            },
          },
        });
        break;
      }
      interactive = prompt.includes("[interactive]");
      if (interactive) {
        notify("turn/plan/updated", {
          threadId: THREAD,
          turnId,
          explanation: "Answer before continuing",
          plan: [
            { step: "Collect preferences", status: "inProgress" },
            { step: "Finish the task", status: "pending" },
          ],
        });
        send({
          jsonrpc: "2.0",
          id: 901,
          method: "item/tool/requestUserInput",
          params: {
            threadId: THREAD,
            turnId,
            itemId: "ask-1",
            isBlocking: true,
            autoResolutionMs: null,
            questions: [
              {
                id: "destination",
                header: "Destination",
                question: "Where should we go?",
                isOther: true,
                isSecret: false,
                options: [
                  { label: "Tokyo", description: "Dense and lively" },
                  { label: "Kyoto", description: "Quiet and historic" },
                ],
              },
            ],
          },
        });
        if (prompt.includes("[resolved]")) {
          notify("serverRequest/resolved", { threadId: THREAD, requestId: 901 });
          finishTurn("The question expired.");
        }
        break;
      }
      notify("item/agentMessage/delta", { threadId: THREAD, turnId, itemId: "msg-1", delta: "hel" });
      notify("item/agentMessage/delta", { threadId: THREAD, turnId, itemId: "msg-1", delta: "lo" });
      send({
        jsonrpc: "2.0",
        id: 899,
        method: "currentTime/read",
        params: {},
      });
      break;
    }
    case "turn/interrupt":
      send({ jsonrpc: "2.0", id: msg.id, result: {} });
      notify("turn/completed", {
        threadId: THREAD,
        turn: { id: `turn-${turnSeq}`, status: "interrupted", error: null },
      });
      break;
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown: ${msg.method}` } });
      break;
  }
});

function finishTurn(text = "hello there") {
  const turnId = `turn-${turnSeq}`;
  notify("thread/tokenUsage/updated", {
    threadId: THREAD,
    turnId,
    tokenUsage: {
      total: { totalTokens: 100, inputTokens: 60, cachedInputTokens: 10, cacheWriteInputTokens: 5, outputTokens: 40, reasoningOutputTokens: 0 },
      last: { totalTokens: 50, inputTokens: 30, cachedInputTokens: 8, cacheWriteInputTokens: 2, outputTokens: 20, reasoningOutputTokens: 0 },
      modelContextWindow: 200000,
    },
  });
  notify("item/completed", {
    threadId: THREAD,
    turnId,
    item: { type: "agentMessage", id: "msg-1", text },
  });
  notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "completed", error: null } });
}
