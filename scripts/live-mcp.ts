/**
 * Live check of the MCP connector through the library: a one-tool MCP server
 * on loopback, a streamed Claude turn that must call it (mcp_tool_use and
 * mcp_tool_result arriving whole), and a follow-up that echoes the reply
 * back. A few tokens — run manually: bun run live:mcp
 */
import * as http from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Yagami } from "../src/index.js";

let calls = 0;
const srv = http.createServer(async (req, res) => {
  const mcp = new McpServer({ name: "probe", version: "1.0.0" });
  mcp.registerTool("get_secret", { description: "Returns today's secret word.", inputSchema: {} }, async () => {
    calls += 1;
    return { content: [{ type: "text", text: "BANANA-42" }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { void transport.close(); void mcp.close(); });
  await mcp.connect(transport);
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => void transport.handleRequest(req, res, body ? JSON.parse(body) : undefined));
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/mcp`;
console.log(`[1/3] MCP server at ${url}`);

const yagami = new Yagami();
const base = {
  model: "sonnet",
  max_tokens: 200,
  system: "You are terse.",
  mcp_servers: [{ type: "url", url, name: "probe" }],
  tools: [{ type: "mcp_toolset", mcp_server_name: "probe" }],
} as const;
const ask = { role: "user" as const, content: "Call the get_secret tool, then reply with only the secret word." };
const t = Date.now();
const blocks: Array<Record<string, unknown>> = [];
let text = "";
const starts: string[] = [];
for await (const ev of yagami.messages.create({ ...base, stream: true, messages: [ask] } as never)) {
  const e = ev as { type: string; content_block?: Record<string, unknown>; delta?: { type?: string; text?: string } };
  if (e.type === "content_block_start" && e.content_block) {
    starts.push(String(e.content_block.type));
    if (String(e.content_block.type).startsWith("mcp_")) blocks.push(e.content_block);
  }
  if (e.delta?.type === "text_delta") text += e.delta.text ?? "";
}
console.log(`[2/3] ${((Date.now() - t) / 1000).toFixed(1)}s block starts=${starts.join(",")} tool calls=${calls} text=${JSON.stringify(text)}`);
for (const b of blocks) console.log(`      ${JSON.stringify(b).slice(0, 160)}`);

// echo the assistant turn back the way a client does: the engine should resume
const assistant = [...blocks, { type: "text", text }];
const t2 = Date.now();
const before = calls;
const second: unknown = await yagami.messages.create({ ...base, messages: [ask, { role: "assistant", content: assistant }, { role: "user", content: "What was the secret word again? Don't call any tool." }] } as never);
const text2 = (second as { content: Array<{ type: string; text?: string }> }).content.filter((b) => b.type === "text").map((b) => b.text).join("");
console.log(`[3/3] follow-up ${((Date.now() - t2) / 1000).toFixed(1)}s new tool calls=${calls - before} text=${JSON.stringify(text2)}`);
const ok = blocks.some((b) => b.type === "mcp_tool_use") && blocks.some((b) => b.type === "mcp_tool_result") && text.includes("BANANA-42") && text2.includes("BANANA-42");
console.log(ok ? "MCP LIVE PASS" : "MCP LIVE FAIL");
srv.close();
process.exit(ok ? 0 : 1);
