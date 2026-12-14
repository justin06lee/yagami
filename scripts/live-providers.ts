/**
 * Live multi-provider check of the library against the real CLIs on this
 * machine: a turn per provider through messages.create, a follow-up that
 * must resume the harness session from the echoed reply, and a streamed
 * turn. Costs a few tokens on each signed-in subscription — run manually:
 *   bun run live:providers
 */
import { Yagami } from "../src/index.js";

const yagami = new Yagami();
const engine = yagami.engine;
console.log(`[1/3] providers: ${engine.providerIds.join(", ")} (default ${engine.defaultProviderId})`);

const targets: Array<[string, string | undefined]> = [
  ["claude", "sonnet"],
  ["codex", "codex"],
  ["opencode", "opencode"],
];
const results: Record<string, boolean> = {};
const text = (content: Array<{ type: string; text?: unknown }>) =>
  content.filter((b) => b.type === "text").map((b) => String(b.text)).join("");

for (const [name, model] of targets) {
  if (!engine.providerIds.includes(name)) {
    console.log(`[2/3] ${name}: skipped (not available)`);
    continue;
  }
  const ask = { role: "user" as const, content: "Reply with exactly: pong" };
  try {
    const t = Date.now();
    const first = await yagami.messages.create({ model, max_tokens: 32, messages: [ask] });
    const reply = text(first.content);
    console.log(`[2/3] ${name}: ${((Date.now() - t) / 1000).toFixed(1)}s model=${first.model} reply=${JSON.stringify(reply)}`);
    results[name] = reply.toLowerCase().includes("pong");

    // the assistant reply echoed back: the engine resumes the harness session
    const t2 = Date.now();
    const second = await yagami.messages.create({
      model,
      max_tokens: 32,
      messages: [ask, { role: "assistant", content: reply }, { role: "user", content: "Now say that same word in uppercase, nothing else." }],
    });
    const reply2 = text(second.content);
    console.log(`      follow-up ${((Date.now() - t2) / 1000).toFixed(1)}s reply=${JSON.stringify(reply2)}`);
    results[`${name}-followup`] = reply2.includes("PONG");
  } catch (err) {
    console.log(`[2/3] ${name}: FAILED ${(err as Error).message.slice(0, 200)}`);
    results[name] = false;
  }
}

// streaming through the default provider
const types = new Set<string>();
let streamed = "";
for await (const ev of yagami.messages.stream({ max_tokens: 64, messages: [{ role: "user", content: "Count from 1 to 3, one number per line." }] })) {
  types.add(ev.type);
  const delta = (ev as { delta?: { type?: string; text?: string } }).delta;
  if (delta?.type === "text_delta") streamed += delta.text ?? "";
}
console.log(`[3/3] stream: events=${[...types].join(",")} text=${JSON.stringify(streamed)}`);
results["stream"] = types.has("message_start") && types.has("message_stop") && streamed.includes("3");

const failed = Object.entries(results).filter(([, ok]) => !ok).map(([k]) => k);
console.log(failed.length === 0 ? "\nLIVE PROVIDERS PASS" : `\nLIVE PROVIDERS FAIL: ${failed.join(", ")}`);
process.exit(failed.length === 0 ? 0 : 1);
