import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcess,
  type ExecFileException,
  type ExecFileOptions,
  type SpawnOptions,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
} from "node:child_process";
import { envGet, findExecutable, hostOf, pathFor, type HostContext } from "./executable.js";

/**
 * Starting a resolved CLI the same way on every OS.
 *
 * On macOS and Linux a CLI is a file that runs. On Windows many are not:
 * npm installs `codex.cmd`, `gemini.cmd`, `claude.cmd`, … batch shims, and
 * Node and Bun refuse to spawn a `.cmd` or `.bat` without a shell (the
 * CVE-2024-27980 fix). So every launch goes through planLaunch:
 *
 * 1. An npm shim (written by cmd-shim) is read and unwrapped to what it
 *    runs: the package's own `.exe`, or `node` with the package's script.
 *    Nothing passes through cmd.exe, so arguments — prompts included —
 *    reach the CLI exactly as given.
 * 2. Any other `.cmd`/`.bat` runs through `cmd.exe /d /s /c` with every
 *    argument quoted for the C runtime and caret-escaped for cmd.exe.
 * 3. A `.js`/`.cjs`/`.mjs` named by path runs with `node` (Windows has no
 *    shebangs).
 * 4. Everything else — every file on macOS/Linux, an `.exe` on Windows —
 *    is spawned directly, as before.
 *
 * Windows launches always get windowsHide, so no console window flashes up
 * in a GUI host.
 */

export interface LaunchPlan {
  command: string;
  args: string[];
  /** Set for cmd.exe: the command line is already quoted. */
  windowsVerbatimArguments?: boolean;
  /** How the plan was reached, for diagnostics and tests. */
  via: "direct" | "shim" | "cmd";
}

/** What an npm cmd-shim runs. */
export interface CmdShimTarget {
  /** `node` when the shim runs the target through Node, else the target runs itself. */
  runner: "node" | "direct";
  /** Absolute path of the file the shim points at. */
  target: string;
  /** Options the shim passes to node before the script (from its shebang). */
  runnerArgs: string[];
  /** The `node.exe` beside the shim, which the shim prefers when present. */
  localNode: string;
}

const SHIM_DIR = String.raw`(?:%dp0%|%~dp0)\\?`;

/**
 * Read an npm cmd-shim (`codex.cmd`), the format npm, bun's npm fallback
 * and pnpm's `@zkochan/cmd-shim` write. Returns undefined for any other
 * batch file. Two forms matter:
 *
 *   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
 *   "%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*
 */
export function parseCmdShim(content: string, shimPath: string): CmdShimTarget | undefined {
  const p = pathFor("win32");
  const lines = content.split(/\r?\n/).filter((l) => l.includes("%*"));
  const line = lines[lines.length - 1];
  if (!line) return undefined;
  const forward = line.slice(0, line.lastIndexOf("%*"));
  const target = new RegExp(String.raw`"${SHIM_DIR}([^"]+)"\s*$`, "i").exec(forward);
  if (!target) return undefined;
  const dir = p.dirname(shimPath);
  const targetPath = p.join(dir, target[1]!);
  const before = forward.slice(0, target.index);
  const runner = new RegExp(String.raw`(?:"%_prog%"|"${SHIM_DIR}node(?:\.exe)?"|(?:^|[\s&|])node(?:\.exe)?)([^"&|]*)$`, "i").exec(before);
  const localNode = p.join(dir, "node.exe");
  if (runner) {
    const runnerArgs = runner[1]!.trim().split(/\s+/).filter(Boolean);
    return { runner: "node", target: targetPath, runnerArgs, localNode };
  }
  const ext = p.extname(targetPath).toLowerCase();
  if (ext === ".exe" || ext === ".com") return { runner: "direct", target: targetPath, runnerArgs: [], localNode };
  // a script the shim runs with something other than node (sh, a shebang
  // interpreter): leave it to cmd.exe, which knows how the shim does it
  if (/\.(c|m)?js$/.test(ext)) return { runner: "node", target: targetPath, runnerArgs: [], localNode };
  return undefined;
}

// cmd.exe's metacharacters, after https://qntm.org/cmd and cross-spawn
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * Quote one argument for a program started through cmd.exe: first for the
 * C runtime's argv parsing (backslashes before a quote doubled, the quote
 * escaped, the whole wrapped in quotes), then every cmd.exe metacharacter —
 * the quotes included — escaped with a caret, so cmd.exe sees no quoted
 * region and reads nothing as an operator.
 *
 * `twice` escapes for a batch file that re-parses its arguments by
 * forwarding `%*`: its own line is read by cmd.exe a second time.
 */
export function quoteCmdArg(arg: string, twice = false): string {
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  quoted = `"${quoted}"`.replace(CMD_META, "^$1");
  return twice ? quoted.replace(CMD_META, "^$1") : quoted;
}

/** Escape the batch file's own path for cmd.exe. */
export function quoteCmdCommand(command: string): string {
  return command.replace(CMD_META, "^$1");
}

/**
 * The cmd.exe invocation that runs a batch file with these arguments. A
 * newline cannot be carried through cmd.exe at all (it ends the command),
 * so an argument holding one is refused rather than cut short.
 */
export function cmdLaunch(file: string, args: string[], options: { comspec?: string; forwardsArgs?: boolean } = {}): LaunchPlan {
  const bad = args.find((a) => /[\r\n]/.test(a));
  if (bad !== undefined) {
    throw new Error(
      `${pathFor("win32").basename(file)} is a batch file, and cmd.exe cannot pass it an argument with a line break; ` +
        "send the prompt over stdin (drop the {prompt} placeholder) or point yagami at the CLI's .exe",
    );
  }
  const line = [quoteCmdCommand(pathFor("win32").normalize(file)), ...args.map((a) => quoteCmdArg(a, options.forwardsArgs ?? true))].join(" ");
  return { command: options.comspec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true, via: "cmd" };
}

/**
 * How to start `executable` with `args` on this host (or the one `ctx`
 * describes). Never touches the disk off Windows.
 */
export function planLaunch(executable: string, args: string[], ctx: HostContext = {}): LaunchPlan {
  const host = hostOf(ctx);
  if (host.platform !== "win32") return { command: executable, args, via: "direct" };
  const ext = pathFor("win32").extname(executable).toLowerCase();
  if (/^\.(c|m)?js$/.test(ext)) {
    // a JavaScript CLI named by path: Windows has no shebangs, so node runs it
    const node = findExecutable("node", host);
    if (node) return { command: node, args: [executable, ...args], via: "shim" };
  }
  if (ext !== ".cmd" && ext !== ".bat") return { command: executable, args, via: "direct" };
  const content = host.readFile(executable);
  const shim = content !== undefined ? parseCmdShim(content, executable) : undefined;
  if (shim && host.isFile(shim.target)) {
    if (shim.runner === "direct") return { command: shim.target, args, via: "shim" };
    const node = host.isFile(shim.localNode) ? shim.localNode : findExecutable("node", host);
    if (node) return { command: node, args: [...shim.runnerArgs, shim.target, ...args], via: "shim" };
  }
  return cmdLaunch(executable, args, {
    comspec: envGet(host.env, "ComSpec", "win32") ?? "cmd.exe",
    forwardsArgs: content === undefined || /%\*|%~?[1-9]/.test(content),
  });
}

/** Options every launch gets on top of the caller's. */
function launchOptions<T extends object>(plan: LaunchPlan, options: T): T {
  return {
    ...options,
    windowsHide: true,
    ...(plan.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  };
}

/** child_process.spawn for a resolved CLI, on any OS (same overloads as spawn). */
export const spawnCli = ((executable: string, args: readonly string[] = [], options: SpawnOptions = {}): ChildProcess => {
  const plan = planLaunch(executable, [...args]);
  return spawn(plan.command, plan.args, launchOptions(plan, options));
}) as typeof spawn;

/** child_process.spawnSync for a resolved CLI, on any OS. */
export function spawnCliSync(executable: string, args: string[], options: SpawnSyncOptions & { encoding: BufferEncoding }): SpawnSyncReturns<string> {
  const plan = planLaunch(executable, args);
  return spawnSync(plan.command, plan.args, launchOptions(plan, options)) as SpawnSyncReturns<string>;
}

/** child_process.execFile for a resolved CLI, on any OS. */
export function execFileCli(
  executable: string,
  args: string[],
  options: ExecFileOptions & { encoding?: BufferEncoding },
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): ChildProcess {
  const plan = planLaunch(executable, args);
  return execFile(plan.command, plan.args, { encoding: "utf8", ...launchOptions(plan, options) }, (err, stdout, stderr) =>
    callback(err, String(stdout ?? ""), String(stderr ?? "")),
  );
}

/**
 * What to hand the Agent SDK for a Claude Code found on this host. The SDK
 * spawns `pathToClaudeCodeExecutable` directly (no shell) unless it ends in
 * `.js`, which it runs with a JavaScript runtime. So an npm `claude.cmd` is
 * unwrapped to the `claude.exe` (or `cli.js`) it points at, and a script is
 * run with `node`: left to itself the SDK picks `bun` whenever the host runs
 * on Bun — a bun-compiled app included, where no `bun` may be installed.
 */
export function claudeSdkExecutable(
  claudePath: string,
  ctx: HostContext = {},
): { pathToClaudeCodeExecutable: string; executable?: "node"; executableArgs?: string[] } {
  const plan = planLaunch(claudePath, [], ctx);
  if (plan.via === "shim") {
    if (plan.args.length === 0) return { pathToClaudeCodeExecutable: plan.command };
    const script = plan.args[plan.args.length - 1]!;
    const runnerArgs = plan.args.slice(0, -1);
    return { pathToClaudeCodeExecutable: script, executable: "node", ...(runnerArgs.length ? { executableArgs: runnerArgs } : {}) };
  }
  if (/\.(c|m)?js$/i.test(claudePath)) return { pathToClaudeCodeExecutable: claudePath, executable: "node" };
  return { pathToClaudeCodeExecutable: claudePath };
}
