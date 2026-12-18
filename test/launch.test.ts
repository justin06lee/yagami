import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { commonBinDirs, envGet, findExecutable, isPathLike, windowsExtensions, type HostContext } from "../src/core/executable.js";
import { claudeSdkExecutable, parseCmdShim, planLaunch, quoteCmdArg, spawnCli } from "../src/core/launch.js";

/** A fake Windows host: these files exist, nothing else does. */
function windows(files: Record<string, string>, env: NodeJS.ProcessEnv = {}): HostContext {
  const lower = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    platform: "win32",
    home: "C:\\Users\\me",
    env: { Path: "C:\\Windows\\system32;C:\\tools", PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS", ...env },
    isFile: (p) => lower.has(p.toLowerCase()),
    readFile: (p) => lower.get(p.toLowerCase()),
  };
}

const NODE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
  "",
].join("\r\n");

const EXE_SHIM = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
  "",
].join("\r\n");

const NPM = "C:\\Users\\me\\AppData\\Roaming\\npm";

describe("findExecutable on Windows", () => {
  it("prefers the .exe, then the .cmd shim, and never the extensionless sh script", () => {
    const host = windows({ "C:\\tools\\claude": "#!/bin/sh", "C:\\tools\\claude.cmd": EXE_SHIM, "C:\\tools\\claude.exe": "" });
    expect(findExecutable("claude", host)).toBe("C:\\tools\\claude.exe");
    const shimOnly = windows({ "C:\\tools\\codex": "#!/bin/sh", "C:\\tools\\codex.cmd": NODE_SHIM });
    expect(findExecutable("codex", shimOnly)).toBe("C:\\tools\\codex.cmd");
    expect(findExecutable("gemini", windows({ "C:\\tools\\gemini": "#!/bin/sh" }))).toBeUndefined();
  });

  it("reads Path whatever its case and finds the usual install dirs off PATH", () => {
    const host = windows(
      { [`${NPM}\\codex.cmd`]: NODE_SHIM, "C:\\Users\\me\\.local\\bin\\claude.exe": "" },
      { APPDATA: "C:\\Users\\me\\AppData\\Roaming" },
    );
    expect(findExecutable("codex", host)).toBe(`${NPM}\\codex.cmd`);
    expect(findExecutable("claude", host)).toBe("C:\\Users\\me\\.local\\bin\\claude.exe");
    expect(envGet({ Path: "x" }, "PATH", "win32")).toBe("x");
    expect(envGet({ Path: "x" }, "PATH", "linux")).toBeUndefined();
  });

  it("lists the Windows installer dirs, from APPDATA and LOCALAPPDATA when set", () => {
    const dirs = commonBinDirs({ platform: "win32", home: "C:\\Users\\me", env: { APPDATA: "D:\\Roam", LOCALAPPDATA: "D:\\Local" } });
    expect(dirs).toContain("C:\\Users\\me\\.local\\bin");
    expect(dirs).toContain("D:\\Roam\\npm");
    expect(dirs).toContain("D:\\Local\\Microsoft\\WinGet\\Links");
    expect(dirs).toContain("C:\\Users\\me\\.bun\\bin");
    expect(dirs).toContain("C:\\Users\\me\\scoop\\shims");
    expect(dirs.some((d) => d.startsWith("/"))).toBe(false);
  });

  it("treats backslash and drive paths as paths, adding the extension when left off", () => {
    expect(isPathLike("C:claude.exe", "win32")).toBe(true);
    expect(isPathLike("tools\\claude", "win32")).toBe(true);
    expect(isPathLike("tools\\claude", "darwin")).toBe(false);
    const host = windows({ "D:\\bin\\claude.exe": "", "D:\\pkg\\cli.js": "" });
    expect(findExecutable("D:\\bin\\claude", host)).toBe("D:\\bin\\claude.exe");
    expect(findExecutable("claude", { ...host, explicit: "D:\\bin\\claude.exe" })).toBe("D:\\bin\\claude.exe");
    expect(findExecutable("claude", { ...host, explicit: "D:\\pkg\\cli.js" })).toBe("D:\\pkg\\cli.js");
    expect(findExecutable("claude", { ...host, explicit: "~\\nowhere\\claude" })).toBeUndefined();
  });

  it("keeps .exe/.cmd/.bat first and drops script-host types from PATHEXT", () => {
    expect(windowsExtensions({ PATHEXT: ".JS;.COM;.EXE;.BAT;.CMD;.VBS" })).toEqual([".exe", ".cmd", ".bat", ".com"]);
  });
});

describe("findExecutable on macOS/Linux", () => {
  it("joins the bare name and never adds extensions", () => {
    const files = new Set(["/usr/bin/claude.exe", "/opt/x/codex"]);
    const host: HostContext = { platform: "linux", home: "/home/me", env: { PATH: "/usr/bin:/opt/x" }, isFile: (p) => files.has(p) };
    expect(findExecutable("claude", host)).toBeUndefined();
    expect(findExecutable("codex", host)).toBe("/opt/x/codex");
  });
});

describe("parseCmdShim", () => {
  it("unwraps a node shim to its script", () => {
    expect(parseCmdShim(NODE_SHIM, `${NPM}\\codex.cmd`)).toEqual({
      runner: "node",
      target: `${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`,
      runnerArgs: [],
      localNode: `${NPM}\\node.exe`,
    });
  });

  it("unwraps a native-binary shim to its .exe", () => {
    expect(parseCmdShim(EXE_SHIM, `${NPM}\\claude.cmd`)).toMatchObject({
      runner: "direct",
      target: `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`,
    });
  });

  it("keeps the node options a shebang passes", () => {
    const shim = NODE_SHIM.replace('"%_prog%"  "%dp0%', '"%_prog%" --no-warnings=ExperimentalWarning "%dp0%');
    expect(parseCmdShim(shim, `${NPM}\\codex.cmd`)?.runnerArgs).toEqual(["--no-warnings=ExperimentalWarning"]);
  });

  it("reads npm's older %~dp0 form", () => {
    const old = '@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\node_modules\\gemini\\cli.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\node_modules\\gemini\\cli.js" %*\r\n)';
    expect(parseCmdShim(old, "C:\\npm\\gemini.cmd")).toMatchObject({ runner: "node", target: "C:\\npm\\node_modules\\gemini\\cli.js" });
  });

  it("leaves any other batch file alone", () => {
    expect(parseCmdShim("@echo off\r\npython -m kimi %*\r\n", "C:\\x\\kimi.cmd")).toBeUndefined();
    expect(parseCmdShim("@echo off\r\necho hi\r\n", "C:\\x\\a.bat")).toBeUndefined();
  });
});

describe("planLaunch", () => {
  it("spawns everything directly off Windows", () => {
    expect(planLaunch("/usr/local/bin/codex.cmd", ["exec"], { platform: "darwin" })).toEqual({ command: "/usr/local/bin/codex.cmd", args: ["exec"], via: "direct" });
  });

  it("spawns a Windows .exe directly", () => {
    expect(planLaunch("C:\\tools\\claude.exe", ["--version"], windows({}))).toMatchObject({ command: "C:\\tools\\claude.exe", via: "direct" });
  });

  it("runs an npm node shim as node + script, preferring the node.exe beside it", () => {
    const script = `${NPM}\\node_modules\\@openai\\codex\\bin\\codex.js`;
    const onPath = windows({ [`${NPM}\\codex.cmd`]: NODE_SHIM, [script]: "", "C:\\tools\\node.exe": "" });
    expect(planLaunch(`${NPM}\\codex.cmd`, ["app-server"], onPath)).toEqual({ command: "C:\\tools\\node.exe", args: [script, "app-server"], via: "shim" });
    const local = windows({ [`${NPM}\\codex.cmd`]: NODE_SHIM, [script]: "", [`${NPM}\\node.exe`]: "", "C:\\tools\\node.exe": "" });
    expect(planLaunch(`${NPM}\\codex.cmd`, [], local).command).toBe(`${NPM}\\node.exe`);
  });

  it("runs a native-binary shim as its .exe", () => {
    const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    const host = windows({ [`${NPM}\\claude.cmd`]: EXE_SHIM, [exe]: "" });
    expect(planLaunch(`${NPM}\\claude.cmd`, ["--version"], host)).toEqual({ command: exe, args: ["--version"], via: "shim" });
  });

  it("falls back to cmd.exe for other batch files, and for a shim whose target is gone", () => {
    const host = windows({ "C:\\x\\kimi.cmd": "@echo off\r\npython -m kimi %*\r\n" }, { ComSpec: "C:\\Windows\\system32\\cmd.exe" });
    const plan = planLaunch("C:\\x\\kimi.cmd", ["acp", "a b"], host);
    expect(plan).toEqual({
      command: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\x\\kimi.cmd ^^^"acp^^^" ^^^"a^^^ b^^^""'],
      windowsVerbatimArguments: true,
      via: "cmd",
    });
    const orphan = windows({ [`${NPM}\\codex.cmd`]: NODE_SHIM, "C:\\tools\\node.exe": "" });
    expect(planLaunch(`${NPM}\\codex.cmd`, [], orphan).via).toBe("cmd");
  });

  it("runs a JavaScript CLI named by path with node", () => {
    const host = windows({ "C:\\tools\\node.exe": "" });
    expect(planLaunch("D:\\fake\\app-server.cjs", ["app-server"], host)).toEqual({
      command: "C:\\tools\\node.exe",
      args: ["D:\\fake\\app-server.cjs", "app-server"],
      via: "shim",
    });
  });

  it("refuses a line break it cannot pass through cmd.exe", () => {
    const host = windows({ "C:\\x\\a.bat": "@echo off\r\nfoo %*\r\n" });
    expect(() => planLaunch("C:\\x\\a.bat", ["line one\nline two"], host)).toThrow(/line break/);
  });
});

describe("quoteCmdArg", () => {
  it("quotes for the C runtime, then caret-escapes every cmd.exe metacharacter", () => {
    expect(quoteCmdArg("plain")).toBe('^"plain^"');
    expect(quoteCmdArg("a b&c|d")).toBe('^"a^ b^&c^|d^"');
    expect(quoteCmdArg('say "hi"')).toBe('^"say^ \\^"hi\\^"^"');
    expect(quoteCmdArg("C:\\dir\\")).toBe('^"C:\\dir\\\\^"');
    expect(quoteCmdArg("100%")).toBe('^"100^%^"');
    expect(quoteCmdArg("")).toBe('^"^"');
  });

  it("escapes twice for a batch file that forwards %*", () => {
    expect(quoteCmdArg("a&b", true)).toBe('^^^"a^^^&b^^^"');
  });
});

describe("claudeSdkExecutable", () => {
  it("hands the SDK the native binary an npm claude.cmd points at", () => {
    const exe = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
    expect(claudeSdkExecutable(`${NPM}\\claude.cmd`, windows({ [`${NPM}\\claude.cmd`]: EXE_SHIM, [exe]: "" }))).toEqual({ pathToClaudeCodeExecutable: exe });
  });

  it("runs a script entry with node, not the host's own runtime", () => {
    const script = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\cli.js`;
    const shim = NODE_SHIM.replace("@openai\\codex\\bin\\codex.js", "@anthropic-ai\\claude-code\\cli.js");
    expect(claudeSdkExecutable(`${NPM}\\claude.cmd`, windows({ [`${NPM}\\claude.cmd`]: shim, [script]: "", "C:\\tools\\node.exe": "" }))).toEqual({
      pathToClaudeCodeExecutable: script,
      executable: "node",
    });
    expect(claudeSdkExecutable("/opt/claude/cli.js", { platform: "linux" })).toEqual({ pathToClaudeCodeExecutable: "/opt/claude/cli.js", executable: "node" });
    expect(claudeSdkExecutable("/usr/local/bin/claude", { platform: "darwin" })).toEqual({ pathToClaudeCodeExecutable: "/usr/local/bin/claude" });
  });
});

// The real thing: cmd.exe, a batch file and Node's argv, on a Windows machine.
describe.runIf(process.platform === "win32")("launching on real Windows", () => {
  const run = (file: string, args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      const child = spawnCli(file, args, { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d: Buffer) => (out += d.toString()));
      child.stderr.on("data", (d: Buffer) => (err += d.toString()));
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err}`))));
    });

  const tricky = ["plain", "two words", 'say "hi"', "a&b|c<d>e", "100%", "%PATH%", "^caret^", "bang!", "trailing\\", "C:\\Program Files\\x", "", "(paren) [br] {b} ;,="];

  it("passes every argument intact through a .cmd that forwards %*", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yagami launch "));
    const script = path.join(dir, "argv.js");
    fs.writeFileSync(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const bat = path.join(dir, "echo args.cmd");
    fs.writeFileSync(bat, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    expect(planLaunch(bat, []).via).toBe("cmd");
    expect(JSON.parse(await run(bat, tricky))).toEqual(tricky);
  });

  it("unwraps an npm shim to node + script and passes arguments untouched", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yagami shim "));
    fs.mkdirSync(path.join(dir, "node_modules", "fake", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules", "fake", "bin", "fake.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const shim = path.join(dir, "fake.cmd");
    fs.writeFileSync(shim, NODE_SHIM.replace("@openai\\codex\\bin\\codex.js", "fake\\bin\\fake.js"));
    expect(findExecutable("fake", { env: { ...process.env, PATH: dir } })).toBe(shim);
    expect(planLaunch(shim, []).via).toBe("shim");
    const withNewline = [...tricky, "line one\nline two"];
    expect(JSON.parse(await run(shim, withNewline))).toEqual(withNewline);
  });
});
