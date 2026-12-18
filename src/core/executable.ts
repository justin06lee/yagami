import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProviderNotInstalledError } from "./errors.js";

/**
 * The host a lookup runs against. Every field defaults to this process's
 * own; tests pass another platform's to check Windows rules on macOS/Linux.
 */
export interface HostContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  isFile?: (p: string) => boolean;
  readFile?: (p: string) => string | undefined;
}

function isFileOnDisk(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function readFileOnDisk(p: string): string | undefined {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/** A context with every default filled in. */
export function hostOf(ctx: HostContext = {}): Required<HostContext> {
  return {
    platform: ctx.platform ?? process.platform,
    env: ctx.env ?? process.env,
    home: ctx.home ?? os.homedir(),
    isFile: ctx.isFile ?? isFileOnDisk,
    readFile: ctx.readFile ?? readFileOnDisk,
  };
}

/** The path module for a platform: Windows rules on win32, POSIX elsewhere. */
export function pathFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * Read an environment variable. Windows names are case-insensitive (`Path`,
 * `PATH`), and a copied env object loses the case-folding process.env has.
 */
export function envGet(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return env[name];
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper) return value;
  return undefined;
}

export function expandHome(p: string, ctx: HostContext = {}): string {
  const host = hostOf(ctx);
  if (p === "~") return host.home;
  if (p.startsWith("~/") || (host.platform === "win32" && p.startsWith("~\\"))) return pathFor(host.platform).join(host.home, p.slice(2));
  return p;
}

/**
 * Whether a command names a file rather than a bare program name: it has a
 * separator, or on Windows a drive (`C:claude.exe`).
 */
export function isPathLike(name: string, platform: NodeJS.Platform = process.platform): boolean {
  if (name.includes("/")) return true;
  if (platform !== "win32") return false;
  return name.includes("\\") || /^[A-Za-z]:/.test(name);
}

/**
 * The extensions Windows runs a bare name with, in the order yagami tries
 * them: a real `.exe` first, then the `.cmd`/`.bat` shims npm and other
 * installers write, then whatever else PATHEXT adds. Script-host types
 * (`.js`, `.vbs`, …) are left out: PATHEXT lists them, but launching one
 * opens Windows Script Host, not the CLI.
 */
export function windowsExtensions(env: NodeJS.ProcessEnv = process.env): string[] {
  const order = [".exe", ".cmd", ".bat", ".com"];
  const pathext = (envGet(env, "PATHEXT", "win32") ?? "").split(";").map((e) => e.trim().toLowerCase()).filter(Boolean);
  for (const ext of pathext) if (!order.includes(ext) && /^\.(exe|cmd|bat|com)$/.test(ext)) order.push(ext);
  return order;
}

/**
 * The files a name could be. On Windows a bare `claude` is `claude.exe`,
 * `claude.cmd`, … and never the extensionless file next to them (npm writes
 * a POSIX shell script there, which Windows cannot run).
 */
function candidates(file: string, host: Required<HostContext>): string[] {
  if (host.platform !== "win32") return [file];
  const exts = windowsExtensions(host.env);
  const ext = path.win32.extname(file).toLowerCase();
  if (ext && exts.includes(ext)) return [file];
  // a name with some other extension (`cli.js`, `vibe.acp`) may be the file itself
  return [...(ext ? [file] : []), ...exts.map((e) => file + e)];
}

/** Directories CLIs commonly install into when they aren't on PATH. */
export function commonBinDirs(ctx: HostContext = {}): string[] {
  const host = hostOf(ctx);
  const home = host.home;
  if (host.platform === "win32") {
    const p = path.win32;
    const appData = envGet(host.env, "APPDATA", "win32") ?? p.join(home, "AppData", "Roaming");
    const localAppData = envGet(host.env, "LOCALAPPDATA", "win32") ?? p.join(home, "AppData", "Local");
    const programData = envGet(host.env, "ProgramData", "win32") ?? "C:\\ProgramData";
    return [
      p.join(home, ".local", "bin"), // Claude Code's native installer, uv tools
      p.join(appData, "npm"), // npm -g shims
      p.join(localAppData, "Microsoft", "WinGet", "Links"),
      p.join(home, ".bun", "bin"),
      p.join(home, "scoop", "shims"),
      p.join(localAppData, "pnpm"),
      p.join(localAppData, "Volta", "bin"),
      p.join(home, ".cargo", "bin"),
      p.join(programData, "chocolatey", "bin"),
      p.join(home, ".opencode", "bin"), // opencode's own installer
    ];
  }
  const p = path.posix;
  return [
    p.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    p.join(home, ".npm-global", "bin"),
    p.join(home, "bin"),
    p.join(home, ".bun", "bin"),
    p.join(home, ".cargo", "bin"),
  ];
}

export interface FindExecutableOptions extends HostContext {
  /** Explicit path from config/CLI flags; wins when set, errors when wrong. */
  explicit?: string;
  /** Extra absolute candidates to try after PATH. */
  extraPaths?: string[];
}

/**
 * Locate a CLI binary: explicit path first, then PATH, then the usual
 * install directories. Returns undefined when nothing is found.
 */
export function findExecutable(name: string, options: FindExecutableOptions = {}): string | undefined {
  const host = hostOf(options);
  const p = pathFor(host.platform);
  const firstFile = (file: string): string | undefined => candidates(file, host).find((c) => host.isFile(c));
  if (options.explicit) return firstFile(expandHome(options.explicit, host));
  if (isPathLike(name, host.platform)) return firstFile(expandHome(name, host));
  const pathDirs = (envGet(host.env, "PATH", host.platform) ?? "").split(p.delimiter);
  for (const dir of [...pathDirs, ...commonBinDirs(host)]) {
    if (!dir) continue;
    const found = firstFile(p.join(dir.replace(/^"(.*)"$/, "$1"), name));
    if (found) return found;
  }
  for (const candidate of options.extraPaths ?? []) {
    const found = firstFile(expandHome(candidate, host));
    if (found) return found;
  }
  return undefined;
}

/** Like findExecutable, but throws a typed, actionable error when missing. */
export function resolveExecutable(
  providerId: string,
  name: string,
  installHint: string,
  options: FindExecutableOptions = {},
): string {
  const found = findExecutable(name, options);
  if (found) return found;
  const detail = options.explicit ? `configured path ${options.explicit} does not exist` : `\`${name}\` not on PATH`;
  throw new ProviderNotInstalledError(providerId, installHint, detail);
}

/**
 * Locate the user's installed (and signed-in) Claude Code CLI. The resolved
 * path is handed to the Agent SDK via `pathToClaudeCodeExecutable`, so the
 * spawned engine is the same binary — and the same login — the user gets in
 * their terminal.
 */
export function resolveClaudeExecutable(explicit?: string): string {
  const configured = explicit ?? process.env["YAGAMI_CLAUDE_PATH"];
  return resolveExecutable(
    "claude",
    "claude",
    "Install Claude Code and sign in (run `claude`, then /login), or point yagami at it with YAGAMI_CLAUDE_PATH or providers.claude.path.",
    {
      ...(configured ? { explicit: configured } : {}),
      extraPaths: [path.join(os.homedir(), ".claude", "local", "claude")],
    },
  );
}
