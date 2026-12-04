#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Command } from "commander";
import { YagamiEngine } from "./core/engine.js";
import { qualifiedModel } from "./core/provider.js";
import { ClaudeProvider } from "./core/providers/claude.js";
import { listHarnesses } from "./core/harnesses.js";
import { createProvider } from "./core/providers/registry.js";
import { startYagami } from "./server.js";
import {
  clearServerState,
  configFilePath,
  generateApiKey,
  isProcessAlive,
  isServerProcess,
  loadConfig,
  loadFileConfig,
  logFilePath,
  maskKey,
  readServerState,
  saveConfig,
  sessionCachePath,
  writeServerState,
} from "./server/config.js";
import { debug } from "./core/log.js";
import { VERSION } from "./version.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const program = new Command();

program
  .name("yagami")
  .description("Anthropic- and OpenAI-compatible API served by your signed-in coding-agent CLIs")
  .version(VERSION);

interface StartFlags {
  port?: string;
  host?: string;
  claude?: string;
  provider?: string;
  cors?: boolean;
  daemon?: boolean;
  log?: string;
}

program
  .command("start", { isDefault: true })
  .description("start the yagami server")
  .option("-p, --port <port>", "port to listen on")
  .option("-H, --host <host>", "host to bind (default 127.0.0.1)")
  .option("--claude <path>", "path to the claude executable")
  .option("--provider <id>", "default provider for bare model ids (claude, codex, opencode, gemini, …)")
  .option("--cors", "enable permissive CORS (for browser clients)")
  .option("--daemon", "run in the background (managed with `yagami stop`/`yagami status`)")
  .option("--log <file>", "log file for --daemon mode (default ~/.config/yagami/yagami.log)")
  .action(async (opts: StartFlags) => {
    // First run: generate a key automatically so the endpoint is never open.
    const fileConfig = loadFileConfig();
    let freshKey: string | undefined;
    if (fileConfig.apiKeys.length === 0 && !process.env["YAGAMI_API_KEY"]) {
      freshKey = generateApiKey();
      fileConfig.apiKeys.push(freshKey);
      saveConfig(fileConfig);
    }

    if (opts.daemon) {
      await startDaemon(opts, freshKey);
      return;
    }

    try {
      const running = await startYagami({
        port: opts.port !== undefined ? Number(opts.port) : undefined,
        host: opts.host,
        claudePath: opts.claude,
        defaultProvider: opts.provider,
        cors: opts.cors,
      });

      writeServerState({
        pid: process.pid,
        host: running.config.host,
        port: running.config.port,
        url: running.url,
        startedAt: new Date().toISOString(),
        version: VERSION,
        ...(process.env["YAGAMI_LOG_FILE"] ? { log: process.env["YAGAMI_LOG_FILE"] } : {}),
      });
      const shutdown = () => {
        running.sessionCache.persistNow();
        clearServerState(process.pid);
        void running
          .close()
          .catch((err: unknown) => debug("server", "close reported an error on shutdown", err))
          .finally(() => process.exit(0));
        // Don't hang on a stuck in-flight response.
        setTimeout(() => process.exit(0), 3000).unref?.();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);

      const engine = running.engine;
      const version = await engine.defaultProvider.version();
      const others = engine.providerIds.filter((id) => id !== engine.defaultProviderId);
      console.log(`yagami v${VERSION}`);
      console.log(`  listening   ${running.url}`);
      console.log(`  provider    ${engine.defaultProviderId} — ${engine.executable}${version ? ` (${version})` : ""}`);
      console.log(
        `  also        ${others.length > 0 ? `${others.join(", ")} (use model "<provider>:<model>")` : "no other harness CLIs found — see `yagami doctor`"}`,
      );
      console.log(`  config      ${configFilePath()}`);
      if (freshKey) {
        console.log(`  api key     ${freshKey}`);
        console.log("              (newly generated and saved — `yagami key` prints it again)");
      } else {
        console.log(`  api keys    ${running.config.apiKeys.map(maskKey).join(", ")} (\`yagami key\` prints them in full)`);
      }
      if (!["127.0.0.1", "localhost", "::1"].includes(running.config.host)) {
        console.log(
          `  ⚠ bound to ${running.config.host} — reachable beyond this machine. Only do this on a network you trust.`,
        );
      }
      console.log("\nConnect apps — either dialect, same key (`yagami key` prints ready-to-paste env exports):");
      console.log(`  Anthropic apps   baseURL ${running.url}      (ANTHROPIC_BASE_URL / ANTHROPIC_API_KEY)`);
      console.log(`  OpenAI apps      baseURL ${running.url}/v1   (OPENAI_BASE_URL / OPENAI_API_KEY)`);
    } catch (err) {
      console.error(`yagami: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

async function startDaemon(opts: StartFlags, freshKey: string | undefined): Promise<void> {
  const existing = readServerState();
  if (existing && isServerProcess(existing)) {
    console.error(`yagami is already running (pid ${existing.pid}, ${existing.url}) — \`yagami stop\` first`);
    process.exitCode = 1;
    return;
  }
  clearServerState();

  // request lines name models and sessions; nobody else on the box needs them
  const logPath = opts.log ? path.resolve(opts.log) : logFilePath();
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(logPath, "a", 0o600);
  const args = [process.argv[1]!, "start"];
  if (opts.port !== undefined) args.push("-p", opts.port);
  if (opts.host !== undefined) args.push("-H", opts.host);
  if (opts.claude !== undefined) args.push("--claude", opts.claude);
  if (opts.provider !== undefined) args.push("--provider", opts.provider);
  if (opts.cors) args.push("--cors");

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, YAGAMI_LOG_FILE: logPath },
  });
  fs.closeSync(fd);
  let exitCode: number | null | undefined;
  child.on("exit", (code) => {
    exitCode = code;
  });
  child.unref();

  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && exitCode === undefined) {
    const state = readServerState();
    if (state && state.pid === child.pid) {
      console.log(`yagami v${VERSION} running in the background`);
      console.log(`  pid   ${child.pid}`);
      console.log(`  url   ${state.url}`);
      console.log(`  log   ${logPath}`);
      if (freshKey) {
        console.log(`  key   ${freshKey}`);
        console.log("        (newly generated and saved — `yagami key` prints it again)");
      }
      console.log("        `yagami key` prints the URL, key, and env exports for client apps");
      return;
    }
    await sleep(200);
  }
  console.error(
    exitCode !== undefined
      ? `yagami exited immediately (code ${exitCode}) — see ${logPath}`
      : `yagami did not report ready within 15s — see ${logPath}`,
  );
  process.exitCode = 1;
}

program
  .command("stop")
  .description("stop a running yagami server")
  .action(async () => {
    const state = readServerState();
    if (!state || !isServerProcess(state)) {
      if (state) clearServerState();
      console.log("yagami is not running");
      return;
    }
    // Ask first, insist after: a server wedged in a stuck turn must still
    // end, or `make update` and the next `start` are blocked by it.
    process.kill(state.pid, "SIGTERM");
    if (await exited(state.pid, 5_000)) {
      clearServerState();
      console.log(`stopped yagami (pid ${state.pid})`);
      return;
    }
    process.kill(state.pid, "SIGKILL");
    if (await exited(state.pid, 2_000)) {
      clearServerState();
      console.log(`stopped yagami (pid ${state.pid}) — it ignored SIGTERM and was killed`);
      return;
    }
    console.error(`yagami (pid ${state.pid}) did not exit even after SIGKILL`);
    process.exitCode = 1;
  });

async function exited(pid: number, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await sleep(100);
  }
  return !isProcessAlive(pid);
}

program
  .command("status")
  .description("show whether yagami is running, plus request/cost totals")
  .action(async () => {
    const state = readServerState();
    if (!state || !isServerProcess(state)) {
      if (state) clearServerState();
      console.log("yagami is not running");
      process.exitCode = 1;
      return;
    }
    console.log(`yagami running (pid ${state.pid})`);
    console.log(`  url       ${state.url}`);
    console.log(`  since     ${state.startedAt}`);
    if (state.log) console.log(`  log       ${state.log}`);
    try {
      // the details behind /healthz need the key; the CLI has it
      const key = loadConfig().apiKeys.at(-1);
      const res = await fetch(`${state.url}/healthz`, {
        signal: AbortSignal.timeout(3000),
        ...(key ? { headers: { "x-api-key": key } } : {}),
      });
      const body = (await res.json()) as {
        version?: string;
        provider?: string;
        providers?: string[];
        executable?: string;
        uptime_s?: number;
        requests?: number;
        total_cost_usd?: number;
      };
      console.log(`  version   ${body.version ?? "?"}`);
      if (body.provider === undefined) {
        console.log("  details   need an API key this config doesn't have — run `yagami keygen`");
        return;
      }
      console.log(`  provider  ${body.provider} — ${body.executable ?? "?"}`);
      console.log(`  also      ${(body.providers ?? []).filter((id) => id !== body.provider).join(", ") || "(none)"}`);
      console.log(`  uptime    ${formatUptime(body.uptime_s ?? 0)}`);
      console.log(`  requests  ${body.requests ?? 0}`);
      console.log(`  cost      $${(body.total_cost_usd ?? 0).toFixed(4)} (would-be API cost since start)`);
    } catch {
      console.log(`  healthz   unreachable — process is alive but ${state.url} is not answering`);
    }
  });

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? `${m}m ${s}s` : `${s}s`;
}

program
  .command("keygen")
  .description("generate an API key and add it to the config")
  .action(() => {
    const cfg = loadFileConfig();
    const key = generateApiKey();
    cfg.apiKeys.push(key);
    const file = saveConfig(cfg);
    console.log(key);
    console.error(`saved to ${file} (${cfg.apiKeys.length} key${cfg.apiKeys.length === 1 ? "" : "s"} total)`);
  });

program
  .command("key")
  .description("print the server URL, API key, and ready-to-paste env exports for client apps")
  .action(() => {
    const cfg = loadConfig();
    const state = readServerState();
    const live = state !== undefined && isServerProcess(state);
    const url = live ? state.url : `http://${cfg.host}:${cfg.port}`;
    if (cfg.apiKeys.length === 0) {
      console.error("no API keys configured — run `yagami start` (generates one) or `yagami keygen`");
      process.exitCode = 1;
      return;
    }
    const key = cfg.apiKeys[cfg.apiKeys.length - 1]!;
    console.log(`url   ${url}${live ? "" : "   (server not running — this is where `yagami start` will listen)"}`);
    console.log(`key   ${key}`);
    if (cfg.apiKeys.length > 1) {
      console.log(`      (newest of ${cfg.apiKeys.length} keys in ${configFilePath()})`);
    }
    console.log("\nAnthropic-dialect apps:");
    console.log(`  export ANTHROPIC_BASE_URL=${url}`);
    console.log(`  export ANTHROPIC_API_KEY=${key}`);
    console.log("\nOpenAI-dialect apps:");
    console.log(`  export OPENAI_BASE_URL=${url}/v1`);
    console.log(`  export OPENAI_API_KEY=${key}`);
  });

program
  .command("doctor")
  .description("check which coding-agent CLIs yagami can drive and whether they work")
  .option("--live", "send one real (tiny) completion through the default provider")
  .option("--provider <id>", "provider to use for --live (default: config/claude)")
  .action(async (opts: { live?: boolean; provider?: string }) => {
    let failed = false;
    const cfg = loadConfig();
    const providerConfig = { ...cfg.providers };
    if (cfg.claudePath || cfg.claudeConfigDir) {
      providerConfig["claude"] = {
        ...providerConfig["claude"],
        ...(cfg.claudePath ? { path: cfg.claudePath } : {}),
        ...(cfg.claudeConfigDir ? { configDir: cfg.claudeConfigDir } : {}),
      };
    }
    const defaultProvider = opts.provider ?? cfg.defaultProvider ?? "claude";

    console.log(`node        ${process.version}`);
    console.log(`config      ${configFilePath()}${fs.existsSync(configFilePath()) ? "" : " (not created yet)"}`);
    console.log(`api keys    ${cfg.apiKeys.length === 0 ? "none — run `yagami keygen`" : cfg.apiKeys.map(maskKey).join(", ")}`);
    console.log(`bind        ${cfg.host}:${cfg.port}`);
    console.log(`sessions    ${sessionCachePath()}${fs.existsSync(sessionCachePath()) ? "" : " (empty)"}`);
    const state = readServerState();
    console.log(
      `server      ${state && isServerProcess(state) ? `running (pid ${state.pid}, ${state.url})` : "not running"}`,
    );

    console.log("\nproviders   (model ids route as \"<provider>:<model>\"; bare ids go to the default)");
    const detected = await listHarnesses({ providerConfig, defaultProvider });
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
    const cfg = loadConfig();
    try {
      const engine = new YagamiEngine({
        ...(cfg.providers ? { providerConfig: cfg.providers } : {}),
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
