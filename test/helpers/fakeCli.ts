import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A stand-in CLI for tests, runnable on every OS: a Node script that is
 * executable on macOS/Linux, and on Windows the same script behind a `.cmd`
 * launcher (which yagami starts through cmd.exe, as it would any batch file
 * that is not an npm shim). `source` is the script body; `process.argv`
 * from index 2 holds the arguments. Returns the path to hand to a provider.
 */
export function fakeCli(name: string, source: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `yagami-${name}-`));
  if (process.platform === "win32") {
    const script = path.join(dir, `${name}.js`);
    fs.writeFileSync(script, source);
    const launcher = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(launcher, `@"${process.execPath}" "%~dp0${name}.js" %*\r\n`);
    return launcher;
  }
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
  return file;
}
