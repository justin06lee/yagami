/**
 * Windows smoke check against the built dist — what ruri wails' sidecar
 * imports. CI runs it on windows-latest twice: under Node, and compiled with
 * `bun build --compile --target=bun-windows-x64` the way the sidecar is.
 *
 * A runner has no sign-in, so no turn can succeed here. What it proves per
 * CLI: yagami finds it, starts it through its own spawn path (`--version`,
 * the sign-in check), and a turn and a live session get as far as the CLI
 * starting and saying it is not signed in — not a spawn failure.
 *
 *   SMOKE_CLAUDE_PATHS  ;-separated claude installs to check one by one
 *   SMOKE_EXPECT        ;-separated harness ids that must be found
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AuthRequiredError,
  ClaudeProvider,
  CodexProvider,
  ProviderNotInstalledError,
  Yagami,
  findExecutable,
  listHarnesses,
  planLaunch,
  startAgentSession,
} from "../dist/index.js";

const runtime = typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`;
const started = Date.now();
const failures = [];
const log = (line) => console.log(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${line}`);
const check = (ok, what) => {
  log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};
const within = (ms, promise, what) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer in ${ms / 1000}s`)), ms).unref?.())]);

/** A failure that came from the CLI itself, not from failing to start it. */
const spawnFailure = /ENOENT|EINVAL|EACCES|spawn|not recognized as an internal|cannot find the path/i;
const notSignedIn = /log ?in|sign ?in|auth|401|unauthori|credential|api key/i;

function judgeFailure(label, err) {
  const name = err?.constructor?.name ?? typeof err;
  const message = String(err?.message ?? err).split("\n")[0].slice(0, 240);
  log(`     ${label} → ${name}: ${message}`);
  check(!(err instanceof ProviderNotInstalledError), `${label}: the CLI was found`);
  check(!spawnFailure.test(message), `${label}: the CLI started (no spawn error)`);
  check(err instanceof AuthRequiredError || notSignedIn.test(message), `${label}: the CLI says it is not signed in`);
}

log(`yagami Windows smoke · ${runtime} · ${os.platform()} ${os.release()} ${os.arch()}`);
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "yagami smoke "));

// 1. the harness list, as a host shows it
const expect = (process.env.SMOKE_EXPECT ?? "claude;codex").split(";").filter(Boolean);
log(`[1/4] listHarnesses() — expecting ${expect.join(", ")}`);
const harnesses = await within(120_000, listHarnesses({ syncHostConfig: false }), "listHarnesses");
for (const id of expect) {
  const h = harnesses.find((x) => x.id === id);
  log(`     ${id}: installed=${h?.installed} signedIn=${h?.signedIn} path=${h?.path ?? "-"}${h?.detail ? ` detail=${h.detail}` : ""}`);
  check(h?.installed === true, `${id}: listHarnesses finds it`);
  check(h?.signedIn === false, `${id}: its sign-in check ran and says signed out`);
  if (h?.path) log(`     ${id}: launched as ${JSON.stringify(planLaunch(h.path, ["--version"]))}`);
}

// 2. each Claude Code install on its own: version, sign-in, a turn, a session
const claudePaths = (process.env.SMOKE_CLAUDE_PATHS ?? "").split(";").filter(Boolean);
if (claudePaths.length === 0) {
  const found = findExecutable("claude");
  if (found) claudePaths.push(found);
}
log(`[2/4] Claude Code — ${claudePaths.length} install(s): ${claudePaths.join(", ")}`);
for (const claudePath of claudePaths) {
  const tag = `claude (${path.basename(path.dirname(claudePath))}\\${path.basename(claudePath)})`;
  check(fs.existsSync(claudePath), `${tag}: exists`);
  const provider = new ClaudeProvider({ path: claudePath, workDir });
  const version = await provider.version();
  log(`     ${tag}: --version → ${version}`);
  check(/\d+\.\d+\.\d+/.test(version ?? ""), `${tag}: --version runs through yagami's spawn path`);
  const status = await within(60_000, provider.status(), `${tag} status`);
  log(`     ${tag}: status → ${JSON.stringify(status)}`);
  check(status.signedIn === false, `${tag}: auth status runs and says signed out`);

  const yagami = new Yagami({ syncHostConfig: false, claudePath });
  try {
    const result = await within(180_000, yagami.turn({ harness: "claude", text: "Reply with: pong" }), `${tag} turn`);
    check(false, `${tag}: a turn without sign-in should fail, got ${JSON.stringify(result.text).slice(0, 80)}`);
  } catch (err) {
    judgeFailure(`${tag} turn()`, err);
  }

  const session = startAgentSession("Reply with: pong", { claudePath, cwd: workDir, parity: "isolated" });
  try {
    await within(180_000, (async () => {
      for await (const message of session) {
        if (message.type === "result") {
          if (message.is_error || message.subtype !== "success") throw new Error(`result ${message.subtype}: ${(message.errors ?? [message.result]).join("; ")}`);
          throw new Error(`unexpected success: ${message.result}`);
        }
      }
      throw new Error("session ended without a result");
    })(), `${tag} session`);
  } catch (err) {
    judgeFailure(`${tag} AgentSession`, err);
  } finally {
    session.close();
  }
}

// 3. Codex: version, sign-in, a turn (codex exec), a session (codex app-server)
const codexPath = findExecutable("codex");
log(`[3/4] Codex — ${codexPath ?? "not found"}`);
if (codexPath) {
  const provider = new CodexProvider({ workDir });
  const version = await provider.version();
  log(`     codex: --version → ${version}`);
  check(/\d+\.\d+\.\d+/.test(version ?? ""), "codex: --version runs through yagami's spawn path");
  const status = await within(60_000, provider.status(), "codex status");
  log(`     codex: status → ${JSON.stringify(status)}`);
  check(status.signedIn === false, "codex: login status runs and says signed out");

  const yagami = new Yagami({ syncHostConfig: false });
  try {
    const result = await within(180_000, yagami.turn({ harness: "codex", text: "Reply with: pong" }), "codex turn");
    check(false, `codex: a turn without sign-in should fail, got ${JSON.stringify(result.text).slice(0, 80)}`);
  } catch (err) {
    judgeFailure("codex turn() (codex exec)", err);
  }

  const session = provider.openSession({
    cwd: workDir,
    parity: "isolated",
    permissions: { decide: async () => "deny" },
  });
  try {
    await within(180_000, (async () => {
      for await (const event of session.send("Reply with: pong")) {
        if (event.type === "text") throw new Error(`unexpected reply: ${event.text}`);
      }
      throw new Error("session turn ended without an error");
    })(), "codex session");
  } catch (err) {
    judgeFailure("codex session (codex app-server)", err);
  } finally {
    await session.close();
  }
} else {
  check(!expect.includes("codex"), "codex: found");
}

// 4. verdict
log(`[4/4] ${failures.length === 0 ? "passed" : `FAILED ${failures.length}:\n  - ${failures.join("\n  - ")}`}`);
fs.rmSync(workDir, { recursive: true, force: true });
process.exit(failures.length === 0 ? 0 : 1);
