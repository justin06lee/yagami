/**
 * Live check of plan windows: every available harness's usageLimits() on
 * the real CLIs. No model call, no tokens — run manually:
 *   bun run live:usage            # every harness
 *   bun run live:usage -- grok    # only these
 */
import { Yagami } from "../src/index.js";

const only = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const yagami = new Yagami();
const ids = yagami.engine.providerIds.filter((id) => only.length === 0 || only.includes(id));
console.log(`[1/2] reading plan windows for ${ids.length} harnesses: ${ids.join(", ")}`);
let step = 0;
await Promise.all(
  ids.map(async (id) => {
    const t = Date.now();
    const limits = await yagami.usageLimits(id, { maxAgeMs: 0 });
    step += 1;
    const secs = ((Date.now() - t) / 1000).toFixed(1);
    if (!limits) {
      console.log(`[2/2] (${step}/${ids.length}) ${id}: none reported (${secs}s)`);
      return;
    }
    const when = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 16) : "?");
    const rows = limits.windows.map((w) => `${w.group ? `${w.group}/` : ""}${w.label} ${w.usedPercent}% → ${when(w.resetsAt)}`);
    console.log(`[2/2] (${step}/${ids.length}) ${id}: ${limits.plan ?? "plan ?"} · ${rows.join(" · ")} (${secs}s)`);
  }),
);
console.log("LIVE USAGE DONE");
