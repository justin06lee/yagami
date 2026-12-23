#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { Command } from "commander";
import { YagamiEngine } from "./core/engine.js";
import { loadHostEngineConfig, yagamiConfigDir } from "./core/hostConfig.js";
import { qualifiedModel } from "./core/provider.js";
import { ClaudeProvider } from "./core/providers/claude.js";
import { listHarnesses } from "./core/harnesses.js";
import { createProvider } from "./core/providers/registry.js";
import { debug } from "./core/log.js";
import { VERSION } from "./version.js";

/**
 * Checks for the library: which harnesses are installed and signed in, and
 * what models they offer. yagami has no server; apps use `new Yagami()`.
 */
const program = new Command();

program
  .name("yagami")
  .description("check the signed-in coding-agent CLIs the yagami library drives")
  .version(VERSION);

/** The host config the library reads, with the Claude overrides folded in. */
function hostProviders() {
  const cfg = loadHostEngineConfig();
  const providerConfig = { ...cfg.providerConfig };
  if (cfg.claudePath || cfg.claudeConfigDir) {
    providerConfig["claude"] = {
      ...providerConfig["claude"],
      ...(cfg.claudePath ? { path: cfg.claudePath } : {}),
      ...(cfg.claudeConfigDir ? { configDir: cfg.claudeConfigDir } : {}),
    };
  }
  return { cfg, providerConfig };
}

program
  .command("doctor")
  .description("check which coding-agent CLIs yagami can drive and whether they work")
  .option("--live", "send one real (tiny) completion through the default provider")
  .option("--provider <id>", "provider to use for --live (default: config's, else the first installed by id)")
  .action(async (opts: { live?: boolean; provider?: string }) => {
    let failed = false;
    const { cfg, providerConfig } = hostProviders();
    const configured = opts.provider ?? cfg.defaultProvider;

    console.log(`node        ${process.version}`);
    const configPath = path.join(yagamiConfigDir(), "config.json");
    console.log(`config      ${configPath}${fs.existsSync(configPath) ? "" : " (none — every installed harness is detected)"}`);

    console.log("\nproviders   (model ids route as \"<provider>:<model>\"; bare ids go to the default)");
    const detected = await listHarnesses({ providerConfig, ...(configured ? { defaultProvider: configured } : {}) });
    const defaultProvider = configured ?? detected.find((d) => d.isDefault)?.id ?? "(none)";
    const installed = detected.filter((d) => d.installed);
    for (const d of detected) {
      const marker = d.id === defaultProvider ? "*" : " ";
      if (!d.installed) {
        if (presetIsNiche(d.id)) continue; // keep the list readable
        console.log(`  ${marker} ${d.id.padEnd(11)} not installed — ${d.installHint}`);
        continue;
      }
      let version: string | undefined;
      try {
        version = await createProvider(d.id, providerConfig[d.id] ?? {}, {}).version();
      } catch (err) {
        version = `✗ ${err instanceof Error ? err.message : String(err)}`;
      }
      console.log(`  ${marker} ${d.id.padEnd(11)} ${d.path}${version ? ` (${version})` : ""}`);
      if (d.signedIn === true) {
        console.log(`    ${"".padEnd(11)} signed in${d.account ? ` as ${d.account}` : ""}${d.plan ? ` (${d.plan})` : ""}`);
      } else if (d.signedIn === false) {
        console.log(`    ${"".padEnd(11)} ✗ not signed in — run: ${d.loginCommand}`);
      } else if (d.detail) {
        console.log(`    ${"".padEnd(11)} sign-in unknown — ${d.detail}`);
      }
    }
    const hidden = detected.filter((d) => !d.installed && presetIsNiche(d.id)).length;
    if (hidden > 0) console.log(`    … ${hidden} more presets not installed (see README for the full list)`);
    if (!installed.some((d) => d.id === defaultProvider)) {
      failed = true;
      console.log(`  ✗ default provider "${defaultProvider}" is not installed`);
    }

    if (installed.some((d) => d.id === "claude")) {
      try {
        const claude = createProvider("claude", providerConfig["claude"] ?? {}, {}) as ClaudeProvider;
        const skew = await claude.versionSkew();
        if (skew) {
          console.log(`\nagent sdk   ${skew.sdkVersion} ↔ claude ${skew.binaryVersion} — ${skew.inSync ? "in sync" : `⚠ ${skew.note}`}`);
        }
      } catch (err) {
        // skew check is advisory
        debug("doctor", "could not compare the Agent SDK build with the claude binary", err);
      }
    }

    if (opts.live && !failed) {
      console.log(`\nlive check: sending one tiny completion through ${defaultProvider}…`);
      try {
        const engine = new YagamiEngine({ providerConfig, defaultProvider, ...(cfg.defaultModel ? { defaultModel: cfg.defaultModel } : {}) });
        const started = Date.now();
        const result = await engine.complete(
          { messages: [{ role: "user", content: "Reply with exactly: pong" }], max_tokens: 32 },
          // a one-shot task, which an agent-only default harness also takes
          { task: true },
        );
        const text = result.response.content
          .filter((b) => b.type === "text")
          .map((b) => b["text"])
          .join("");
        console.log(`  reply     ${JSON.stringify(text)}`);
        console.log(`  model     ${result.response.model}`);
        console.log(`  latency   ${((Date.now() - started) / 1000).toFixed(1)}s`);
        if (result.costUsd !== undefined) console.log(`  cost      $${result.costUsd.toFixed(6)}`);
      } catch (err) {
        failed = true;
        console.log(`  ✗ ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (failed) process.exitCode = 1;
  });

/** Presets most people won't have; hidden from doctor unless installed. */
function presetIsNiche(id: string): boolean {
  return !["claude", "codex", "opencode", "gemini", "antigravity", "copilot", "cursor", "grok", "kimi", "muse", "qwen", "goose"].includes(id);
}

program
  .command("models")
  .description("list models across every installed provider (ids are ready to paste into requests)")
  .option("--provider <id>", "only this provider")
  .action(async (opts: { provider?: string }) => {
    const { cfg, providerConfig } = hostProviders();
    try {
      const engine = new YagamiEngine({
        providerConfig,
        ...(cfg.defaultProvider ? { defaultProvider: cfg.defaultProvider } : {}),
      });
      let reported = 0;
      for (const { provider, models, error } of await engine.probeModels()) {
        if (opts.provider && provider !== opts.provider) continue;
        if (models.length === 0 && !error) continue;
        reported += 1;
        const agentOnly = engine.harness(provider).capabilities.agentOnly === true;
        console.log(`${provider}${provider === engine.defaultProviderId ? " (default — bare ids work too)" : ""}${agentOnly ? " (agent only — not served over the API; its terms allow one-shot tasks and sessions)" : ""}`);
        if (error) console.log(`  ✗ ${error.split("\n")[0]}`);
        for (const m of models) {
          // an agent-only harness takes its own ids through turn({ harness, model })
          console.log(`  ${(agentOnly ? m.id : qualifiedModel(provider, m.id)).padEnd(40)} ${m.display_name}${m.resolved_model ? ` → ${m.resolved_model}` : ""}`);
        }
      }
      if (reported === 0) console.log("no models reported — run `yagami doctor`");
    } catch (err) {
      console.error(`yagami: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

// Whatever a command could not handle itself (an unreadable config file, a
// dead binary) is one line, not a stack trace.
await program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(`yagami: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
