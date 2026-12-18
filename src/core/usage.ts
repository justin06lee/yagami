/**
 * Plan windows: how much of each signed-in harness's subscription is used,
 * read from the harness itself without a model call. Every reader asks the
 * CLI through its own interface (a usage subcommand, an ACP extension
 * method, its app-server or local server) — with one exception, Kimi Code,
 * whose quota is only on its HTTP API: its stored token is read, never
 * refreshed or written, and only while it is still valid.
 *
 * Providers report a `PlanUsage` (a list of windows, utilization 0–1,
 * resets in epoch seconds). `toUsageLimits` turns that into the shape usage
 * gauges draw: percentages 0–100 and resets in epoch milliseconds.
 */
import { execFileCli, spawnCli } from "./launch.js";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { debug } from "./log.js";
import type { PlanLimit, PlanUsage } from "./provider.js";
import { killTree } from "./providers/process.js";

/** One pool of models with windows of its own (Antigravity's Gemini vs Claude & GPT). */
export interface UsageGroup {
  id: string;
  /** Short display name for the pool ("Gemini", "Claude & GPT"). */
  name: string;
  models?: string[];
  /** Percent of the 5-hour window used, 0–100. */
  fiveHour?: number;
  /** Percent of the weekly window used, 0–100. */
  weekly?: number;
  /** Reset times, epoch milliseconds. */
  resets?: { fiveHour?: number; weekly?: number };
}

/** One window as reported, for a host that draws every one. */
export interface UsageWindow {
  /** Stable id: "five_hour", "seven_day", "monthly", "seven_day_opus", … */
  id: string;
  /** Display name: "5-hour", "Weekly", "Monthly", "Opus", … */
  label: string;
  /** Percent used, 0–100 (may pass 100 where the plan bills overage). */
  usedPercent: number;
  /** Epoch milliseconds. */
  resetsAt?: number;
  /** The pool it belongs to, when the harness has pools. */
  group?: string;
}

/**
 * A harness's plan windows in the shape usage gauges draw. `fiveHour` and
 * `weekly` are the two main windows; `scoped` is the first other window
 * (a per-model weekly pool, a monthly allowance); `groups` are per-pool
 * readings; `windows` lists every window the harness reported.
 */
export interface UsageLimits {
  fiveHour?: number;
  weekly?: number;
  scoped?: { label: string; percent: number };
  groups?: UsageGroup[];
  /** Epoch milliseconds. */
  resets?: { fiveHour?: number; weekly?: number; scoped?: number };
  windows: UsageWindow[];
  /** Plan name as the harness reports it ("max", "Plus", "free", …). */
  plan?: string;
  /** When this was read, epoch milliseconds. */
  at: number;
}

const LABELS: Record<string, string> = { five_hour: "5-hour", seven_day: "Weekly", monthly: "Monthly" };
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * A PlanUsage as gauges draw it. A harness that names its plan but has no
 * window (Kimi Code Free, OpenCode without a Console sign-in) gives
 * `{ plan, windows: [], at }`; null only when it reports nothing at all.
 */
export function toUsageLimits(usage: PlanUsage | undefined, at: number = Date.now()): UsageLimits | null {
  if (!usage) return null;
  const windows: UsageWindow[] = [];
  const out: UsageLimits = { windows, at, ...(usage.plan ? { plan: usage.plan } : {}) };
  const resets: NonNullable<UsageLimits["resets"]> = {};
  const groups = new Map<string, UsageGroup>();
  for (const w of usage.windows) {
    if (typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) continue;
    const percent = round1(w.utilization * 100);
    const resetsAt = typeof w.resetsAt === "number" ? w.resetsAt * 1000 : undefined;
    const label = w.label ?? LABELS[w.window] ?? w.window;
    windows.push({ id: w.window, label, usedPercent: percent, ...(resetsAt !== undefined ? { resetsAt } : {}), ...(w.group ? { group: w.group.name } : {}) });
    if (w.group) {
      let g = groups.get(w.group.id);
      if (!g) {
        g = { id: w.group.id, name: w.group.name, ...(w.group.models?.length ? { models: w.group.models } : {}) };
        groups.set(w.group.id, g);
      }
      if (w.window === "five_hour" && g.fiveHour === undefined) {
        g.fiveHour = percent;
        if (resetsAt !== undefined) g.resets = { ...g.resets, fiveHour: resetsAt };
      } else if (w.window === "seven_day" && g.weekly === undefined) {
        g.weekly = percent;
        if (resetsAt !== undefined) g.resets = { ...g.resets, weekly: resetsAt };
      }
      continue;
    }
    if (w.window === "five_hour" && out.fiveHour === undefined) {
      out.fiveHour = percent;
      if (resetsAt !== undefined) resets.fiveHour = resetsAt;
    } else if (w.window === "seven_day" && out.weekly === undefined) {
      out.weekly = percent;
      if (resetsAt !== undefined) resets.weekly = resetsAt;
    } else if (!out.scoped && w.window !== "five_hour" && w.window !== "seven_day") {
      out.scoped = { label, percent };
      if (resetsAt !== undefined) resets.scoped = resetsAt;
    }
  }
  if (groups.size > 0) {
    out.groups = [...groups.values()];
    // pools only (Antigravity): the first pool is the headline, as ruri drew it
    const first = out.groups[0]!;
    if (out.fiveHour === undefined && first.fiveHour !== undefined) {
      out.fiveHour = first.fiveHour;
      if (first.resets?.fiveHour !== undefined) resets.fiveHour = first.resets.fiveHour;
    }
    if (out.weekly === undefined && first.weekly !== undefined) {
      out.weekly = first.weekly;
      if (first.resets?.weekly !== undefined) resets.weekly = first.resets.weekly;
    }
  }
  if (Object.keys(resets).length > 0) out.resets = resets;
  return windows.length > 0 || out.plan ? out : null;
}

/* ── shared helpers ───────────────────────────────────────────────── */

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** An ISO stamp, epoch ms or epoch seconds as epoch seconds. */
export function epochSeconds(v: unknown): number | undefined {
  if (typeof v === "string") {
    const ms = Date.parse(v);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  const n = num(v);
  if (n === undefined || n <= 0) return undefined;
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

/** A window id for a duration in minutes: 300 → five_hour, 10080 → seven_day. */
export function windowForMinutes(mins: number | undefined): { window: string; label?: string } {
  if (mins === undefined) return { window: "five_hour" };
  if (mins <= 360) return { window: "five_hour" };
  if (mins >= 10_000 && mins <= 10_200) return { window: "seven_day" };
  if (mins % 1440 === 0) {
    const days = mins / 1440;
    return days >= 28 && days <= 31 ? { window: "monthly", label: "Monthly" } : { window: `${days}_day`, label: `${days}-day` };
  }
  return { window: `${Math.round(mins / 60)}_hour`, label: `${Math.round(mins / 60)}-hour` };
}

/** Run a CLI and hand back stdout; null when it fails or times out. */
export function runCli(cli: string, args: string[], timeoutMs = 15_000, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  return new Promise((resolve) => {
    execFileCli(cli, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env }, (err, stdout) => {
      if (err) {
        debug("usage", `${path.basename(cli)} ${args.join(" ")} failed`, err);
        resolve(null);
        return;
      }
      resolve(String(stdout));
    });
  });
}

function parseJson(raw: string | null): unknown {
  if (!raw) return undefined;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end < start) return undefined;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (err) {
    debug("usage", "unparseable usage output", err);
    return undefined;
  }
}

/* ── Google Antigravity: `agy usage --json` ───────────────────────── */

function shortAgyGroupName(name: string): string {
  const trimmed = name.trim();
  if (/^gemini\s+models$/i.test(trimmed)) return "Gemini";
  if (/^claude\s+and\s+gpt\s+models$/i.test(trimmed)) return "Claude & GPT";
  return trimmed.replace(/\s+models$/i, "");
}

/** `agy usage --json` → one pool per group, each with its 5-hour and weekly buckets. */
export function parseAntigravityUsage(raw: string | null): PlanUsage | undefined {
  const data = parseJson(raw) as { command?: { data?: { groups?: unknown } } } | undefined;
  const rawGroups = data?.command?.data?.groups;
  if (!Array.isArray(rawGroups)) return undefined;
  const windows: PlanLimit[] = [];
  for (const g of rawGroups) {
    if (!isObject(g) || !Array.isArray(g["buckets"])) continue;
    const buckets = g["buckets"].filter(isObject);
    const firstId = buckets.map((b) => b["id"]).find((id): id is string => typeof id === "string" && id.length > 0);
    const name = shortAgyGroupName(typeof g["name"] === "string" && g["name"] ? g["name"] : firstId ?? "Antigravity");
    const id = firstId ? firstId.replace(/-(?:5h|weekly)$/i, "") : name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const description = typeof g["description"] === "string" ? g["description"] : "";
    const models = /models within this group:\s*(.+)$/i.exec(description)?.[1]?.split(",").map((s) => s.trim()).filter(Boolean);
    for (const b of buckets) {
      const remaining = num(b["remaining_fraction"]);
      if (remaining === undefined) continue;
      const window = b["window"] === "5h" ? "five_hour" : b["window"] === "weekly" ? "seven_day" : undefined;
      if (!window) continue;
      const resetsAt = epochSeconds(b["reset_time"]);
      windows.push({
        window,
        utilization: 1 - Math.max(0, Math.min(1, remaining)),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        group: { id, name, ...(models?.length ? { models } : {}) },
      });
    }
  }
  return windows.length > 0 ? { windows } : undefined;
}

/* ── Grok Build: the `_x.ai/account/usage` ACP extension ──────────── */

/** `_x.ai/account/usage` → its weekly (or monthly) plan window. Other kinds (team, API key) carry none. */
export function parseGrokUsage(result: unknown): PlanUsage | undefined {
  if (!isObject(result) || result["kind"] !== "planUsage") return undefined;
  const used = num(result["usedPercent"]);
  if (used === undefined) return undefined;
  const monthly = result["period"] === "monthly";
  const resetsAt = epochSeconds(result["resetsAtMs"]);
  return {
    ...(typeof result["plan"] === "string" ? { plan: result["plan"] } : {}),
    windows: [{ window: monthly ? "monthly" : "seven_day", utilization: used / 100, ...(resetsAt !== undefined ? { resetsAt } : {}) }],
  };
}

/* ── Mistral Vibe: the `_account/read` ACP extension ──────────────── */

/** Vibe's account view → its monthly Vibe Code allowance. */
export function parseVibeAccount(result: unknown): PlanUsage | undefined {
  if (!isObject(result)) return undefined;
  const plan = isObject(result["plan"]) ? (result["plan"]["title"] ?? result["plan"]["name"]) : undefined;
  const budget = isObject(result["budget"]) ? result["budget"] : undefined;
  const used = num(budget?.["usage_percentage"] ?? budget?.["usagePercentage"]);
  if (used === undefined) return undefined;
  const resetsAt = epochSeconds(budget?.["reset_at"] ?? budget?.["resetAt"]);
  return {
    ...(typeof plan === "string" ? { plan } : {}),
    windows: [{ window: "monthly", label: "Monthly", utilization: used / 100, ...(resetsAt !== undefined ? { resetsAt } : {}) }],
  };
}

/* ── Muse Code: `muse usage --json` ───────────────────────────────── */

/** `muse usage --json` → its current (5-hour-class) and weekly windows. */
export function parseMuseUsage(raw: string | null): PlanUsage | undefined {
  let data = parseJson(raw);
  if (isObject(data) && !("window" in data) && isObject(data["usage"])) data = data["usage"];
  if (!isObject(data)) return undefined;
  const windows: PlanLimit[] = [];
  const current = isObject(data["window"]) ? data["window"] : undefined;
  const used = num(current?.["usedPercent"]);
  if (current && used !== undefined) {
    const at = epochSeconds(current["resetsAtMs"]);
    windows.push({ ...windowForMinutes(num(current["windowDurationMins"])), utilization: used / 100, ...(at !== undefined ? { resetsAt: at } : {}) });
  }
  const weekly = isObject(data["weekly"]) ? data["weekly"] : undefined;
  const weeklyUsed = num(weekly?.["usedPercent"]);
  if (weekly && weeklyUsed !== undefined) {
    const at = epochSeconds(weekly["resetsAtMs"]);
    windows.push({ window: "seven_day", utilization: weeklyUsed / 100, ...(at !== undefined ? { resetsAt: at } : {}) });
  }
  if (windows.length === 0) return undefined;
  return { ...(typeof data["tier"] === "string" ? { plan: data["tier"] } : {}), windows };
}

/* ── Codex: the app-server's `account/rateLimits/read` ────────────── */

/** `account/rateLimits/read` → each limit bucket's windows; buckets past the main one are pools. */
export function parseCodexRateLimits(result: unknown): PlanUsage | undefined {
  if (!isObject(result)) return undefined;
  const byId = isObject(result["rateLimitsByLimitId"]) ? result["rateLimitsByLimitId"] : undefined;
  const buckets = byId ? Object.values(byId).filter(isObject) : isObject(result["rateLimits"]) ? [result["rateLimits"]] : [];
  const windows: PlanLimit[] = [];
  let plan: string | undefined;
  for (const bucket of buckets) {
    const id = typeof bucket["limitId"] === "string" ? bucket["limitId"] : "codex";
    if (!plan && typeof bucket["planType"] === "string") plan = bucket["planType"];
    const group = id === "codex" ? undefined : { id, name: typeof bucket["limitName"] === "string" ? bucket["limitName"] : id };
    for (const key of ["primary", "secondary"]) {
      const w = bucket[key];
      if (!isObject(w)) continue;
      const used = num(w["usedPercent"]);
      if (used === undefined) continue;
      const at = epochSeconds(w["resetsAt"]);
      windows.push({ ...windowForMinutes(num(w["windowDurationMins"])), utilization: used / 100, ...(at !== undefined ? { resetsAt: at } : {}), ...(group ? { group } : {}) });
    }
  }
  return windows.length > 0 ? { ...(plan ? { plan } : {}), windows } : undefined;
}

/* ── Kimi Code: its quota API, on the CLI's stored token ──────────── */

/** Kimi's `/usages` answer → 5-hour, 7-day and monthly quotas. An empty answer is no plan. */
export function parseKimiUsage(payload: unknown): PlanUsage | undefined {
  if (!isObject(payload) || !isObject(payload["usages"])) return undefined;
  const usages = payload["usages"];
  const map: Array<[string, string, string | undefined]> = [
    ["limit_5h", "five_hour", undefined],
    ["limit_7d", "seven_day", undefined],
    ["limit_month_total", "monthly", "Monthly"],
    ["limit_month_code", "monthly_code", "Monthly (code)"],
  ];
  const windows: PlanLimit[] = [];
  for (const [key, window, label] of map) {
    const entry = usages[key];
    if (!isObject(entry)) continue;
    const ratio = num(entry["used_ratio"]);
    if (ratio === undefined) continue;
    const at = epochSeconds(entry["reset_time"]);
    windows.push({ window, ...(label ? { label } : {}), utilization: ratio, ...(at !== undefined ? { resetsAt: at } : {}) });
  }
  return windows.length > 0 ? { windows } : undefined;
}

/** Read Kimi's quota with its stored sign-in. The token is used only while valid — never refreshed, never written. */
export async function readKimiUsage(home: string = process.env["KIMI_CODE_HOME"] || path.join(os.homedir(), ".kimi-code")): Promise<PlanUsage | undefined> {
  let base = process.env["KIMI_CODE_BASE_URL"];
  if (!base) {
    try {
      const toml = fs.readFileSync(path.join(home, "config.toml"), "utf8");
      base = /base_url\s*=\s*"([^"]*\/coding\/v1)"/.exec(toml)?.[1];
    } catch (err) {
      debug("usage", "no Kimi config", err);
    }
  }
  base = (base ?? "https://api.kimi.com/coding/v1").replace(/\/+$/, "");
  const dir = path.join(home, "credentials");
  let token: string | undefined;
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f));
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    for (const file of files) {
      const cred = JSON.parse(fs.readFileSync(file, "utf8")) as { access_token?: unknown; expires_at?: unknown };
      const expires = num(cred.expires_at);
      if (typeof cred.access_token === "string" && (expires === undefined || expires * 1000 > Date.now() + 30_000)) {
        token = cred.access_token;
        break;
      }
    }
  } catch (err) {
    debug("usage", "no readable Kimi sign-in", err);
  }
  if (!token) return undefined;
  try {
    const res = await fetch(`${base}/usages`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return undefined;
    const usage = parseKimiUsage(await res.json());
    // no quotas (a Free account): name the plan from the account itself
    const plan = await kimiPlan(base, token);
    if (usage) return plan ? { plan, ...usage } : usage;
    return plan ? { plan, windows: [] } : undefined;
  } catch (err) {
    debug("usage", "Kimi quota read failed", err);
    return undefined;
  }
}

/** The account's level from Kimi's `/me` ("Free", …). */
async function kimiPlan(base: string, token: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${base}/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return undefined;
    const me = (await res.json()) as { user_level_name?: unknown; userLevelName?: unknown };
    const name = me.user_level_name ?? me.userLevelName;
    return typeof name === "string" && name ? name : undefined;
  } catch (err) {
    debug("usage", "Kimi account read failed", err);
    return undefined;
  }
}

/* ── OpenCode: its own local server's usage route ─────────────────── */

/** `/api/experimental/usage/limits` → OpenCode Go's windows and Console budgets. `data: null` is no plan. */
export function parseOpenCodeLimits(body: unknown): PlanUsage | undefined {
  const data = isObject(body) ? body["data"] : undefined;
  // the route answered, with no Console sign-in behind it: OpenCode's free Zen models
  if (isObject(body) && "data" in body && data === null) return { plan: "free Zen models (no OpenCode Console sign-in)", windows: [] };
  if (!isObject(data)) return undefined;
  const windows: PlanLimit[] = [];
  const go = isObject(data["go"]) ? data["go"] : undefined;
  for (const [key, window] of [["rolling", "five_hour"], ["weekly", "seven_day"], ["monthly", "monthly"]] as const) {
    const w = go?.[key];
    if (!isObject(w)) continue;
    const percent = num(w["percent"]);
    if (percent === undefined) continue;
    const at = epochSeconds(w["resetsAt"]);
    windows.push({ window, utilization: percent / 100, ...(at !== undefined ? { resetsAt: at } : {}), ...(w["limited"] === true ? { status: "rejected" as const } : {}) });
  }
  for (const b of Array.isArray(data["budgets"]) ? data["budgets"].filter(isObject) : []) {
    const limit = num(b["limit"]);
    const spent = num(b["spent"]);
    if (!limit || spent === undefined) continue;
    const at = epochSeconds(b["resetsAt"]);
    windows.push({ window: `budget_${String(b["id"] ?? windows.length)}`, label: `Budget $${limit}`, utilization: spent / limit, ...(at !== undefined ? { resetsAt: at } : {}) });
  }
  return { plan: go ? "OpenCode Go" : "OpenCode Console", windows };
}

/** Start `opencode serve` on a free loopback port, ask its usage route, and stop it. */
export function readOpenCodeLimits(cli: string, timeoutMs = 20_000): Promise<PlanUsage | undefined> {
  return new Promise((resolve) => {
    const password = randomBytes(24).toString("base64url");
    const child = spawnCli(cli, ["serve", "--port", "0", "--hostname", "127.0.0.1"], {
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let done = false;
    const finish = (value: PlanUsage | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killTree(child);
      resolve(value);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    timer.unref?.();
    child.on("error", (err) => {
      debug("usage", "opencode serve failed to start", err);
      finish(undefined);
    });
    child.on("exit", () => finish(undefined));
    readline.createInterface({ input: child.stdout! }).on("line", (line) => {
      const url = /listening on (https?:\/\/\S+)/.exec(line)?.[1];
      if (!url) return;
      fetch(`${url.replace(/\/+$/, "")}/api/experimental/usage/limits`, {
        headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` },
        signal: AbortSignal.timeout(Math.max(1_000, timeoutMs - 2_000)),
      })
        .then(async (res) => finish(res.ok ? parseOpenCodeLimits(await res.json()) : undefined))
        .catch((err: unknown) => {
          debug("usage", "opencode usage route failed", err);
          finish(undefined);
        });
    });
  });
}
