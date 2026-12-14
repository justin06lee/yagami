import { describe, expect, it } from "vitest";
import {
  ChatChunkTranslator,
  chatToMessagesRequest,
  modelListBody,
  toChatCompletion,
  type ChatCompletionChunk,
} from "../src/core/openai.js";
import { SseSynthesizer } from "../src/core/sse.js";
import { ApiError, type MessagesResponse } from "../src/core/types.js";

const KEY = "ygm_testkey";

const RESPONSE: MessagesResponse = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-5",
  content: [
    { type: "thinking", thinking: "hmm", signature: "" },
    { type: "text", text: "pong" },
  ],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 2 },
};

describe("chatToMessagesRequest", () => {
  it("folds system/developer messages into `system` and keeps turn order", () => {
    const { req } = chatToMessagesRequest({
      model: "sonnet",
      messages: [
        { role: "system", content: "be brief" },
        { role: "developer", content: [{ type: "text", text: "and kind" }] },
        { role: "user", content: "hi" },
        { role: "assistant", content: "hello" },
        { role: "user", content: "bye" },
      ],
    });
    expect(req.system).toBe("be brief\n\nand kind");
    expect(req.model).toBe("sonnet");
    expect(req.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "bye" },
    ]);
  });

  it("converts image_url parts to Anthropic image blocks", () => {
    const { req } = chatToMessagesRequest({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "what is this" },
            { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } },
            { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
          ],
        },
      ],
    });
    expect(req.messages[0]!.content).toEqual([
      { type: "text", text: "what is this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
      { type: "image", source: { type: "url", url: "https://example.com/cat.png" } },
    ]);
  });

  it("rejects tools, tool messages, and n > 1", () => {
    const user = { role: "user", content: "hi" };
    expect(() => chatToMessagesRequest({ messages: [user], tools: [{}] })).toThrowError(ApiError);
    expect(() => chatToMessagesRequest({ messages: [user], functions: [{}] })).toThrowError(ApiError);
    expect(() => chatToMessagesRequest({ messages: [user, { role: "tool", content: "x" }] })).toThrowError(ApiError);
    expect(() => chatToMessagesRequest({ messages: [user], n: 2 })).toThrowError(ApiError);
  });

  it("maps sampling params, stop, and reasoning_effort; collects unsupported params", () => {
    const { req, extraIgnored, includeUsage } = chatToMessagesRequest({
      messages: [{ role: "user", content: "hi" }],
      max_completion_tokens: 64,
      temperature: 0.5,
      stop: "END",
      reasoning_effort: "minimal",
      presence_penalty: 0.2,
      seed: 7,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(req.max_tokens).toBe(64);
    expect(req.temperature).toBe(0.5);
    expect(req.stop_sequences).toEqual(["END"]);
    expect(req.effort).toBe("low");
    expect(req.stream).toBe(true);
    expect(extraIgnored).toEqual(["presence_penalty", "seed"]);
    expect(includeUsage).toBe(true);
  });

  it("marks an unknown reasoning_effort as ignored instead of failing", () => {
    const { req, extraIgnored } = chatToMessagesRequest({
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "galactic",
    });
    expect(req.effort).toBeUndefined();
    expect(extraIgnored).toContain("reasoning_effort");
  });
});

describe("toChatCompletion", () => {
  it("maps text, thinking, usage, and stop reason", () => {
    const out = toChatCompletion(RESPONSE);
    expect(out.id).toBe("chatcmpl_test");
    expect(out.object).toBe("chat.completion");
    expect(out.model).toBe("claude-sonnet-5");
    expect(out.choices[0]!.message.content).toBe("pong");
    expect(out.choices[0]!.message.reasoning_content).toBe("hmm");
    expect(out.choices[0]!.finish_reason).toBe("stop");
    expect(out.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  });

  it("maps max_tokens to length", () => {
    const out = toChatCompletion({ ...RESPONSE, stop_reason: "max_tokens" });
    expect(out.choices[0]!.finish_reason).toBe("length");
  });
});

describe("ChatChunkTranslator", () => {
  function runThrough(includeUsage: boolean): unknown[] {
    const sse = new SseSynthesizer("msg_abc", "sonnet");
    const translator = new ChatChunkTranslator(includeUsage);
    const events = [
      ...sse.start(),
      ...sse.thinking("mm"),
      ...sse.text("po"),
      ...sse.text("ng"),
      ...sse.finish({ input_tokens: 5, output_tokens: 2 }),
    ];
    return events.flatMap((ev) => translator.push(ev));
  }

  it("re-emits an Anthropic SSE sequence as OpenAI chunks", () => {
    const chunks = runThrough(false) as ChatCompletionChunk[];
    expect(chunks[0]!.choices[0]!.delta).toEqual({ role: "assistant", content: "" });
    expect(chunks[0]!.id).toBe("chatcmpl_abc");
    expect(chunks[0]!.model).toBe("sonnet");
    expect(chunks[1]!.choices[0]!.delta).toEqual({ reasoning_content: "mm" });
    expect(chunks[2]!.choices[0]!.delta).toEqual({ content: "po" });
    expect(chunks[3]!.choices[0]!.delta).toEqual({ content: "ng" });
    const last = chunks[chunks.length - 1]!;
    expect(last.choices[0]!.finish_reason).toBe("stop");
  });

  it("appends a usage chunk when include_usage was requested", () => {
    const chunks = runThrough(true) as ChatCompletionChunk[];
    const last = chunks[chunks.length - 1]!;
    expect(last.choices).toEqual([]);
    expect(last.usage).toEqual({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 });
  });

  it("translates error events and flags them", () => {
    const translator = new ChatChunkTranslator(false);
    const out = translator.push({
      event: "error",
      data: { type: "error", error: { type: "overloaded_error", message: "busy" } },
    });
    expect(translator.errored).toBe(true);
    expect(out[0]).toEqual({ error: { message: "busy", type: "overloaded_error", param: null, code: null } });
  });
});

describe("modelListBody", () => {
  it("handles an empty list without ids", () => {
    const body = modelListBody([]);
    expect(body.data).toEqual([]);
    expect(body.first_id).toBeUndefined();
  });
});
