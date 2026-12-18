import { describe, expect, it } from "vitest";
import { YagamiEngine } from "../src/core/engine.js";
import { SessionCache } from "../src/core/sessionCache.js";
import {
  parseAntigravityUsage,
  parseCodexRateLimits,
  parseGrokUsage,
  parseKimiUsage,
  parseMuseUsage,
  parseOpenCodeLimits,
  parseVibeAccount,
  toUsageLimits,
  windowForMinutes,
} from "../src/core/usage.js";
import { FakeProvider } from "./helpers/fakeProvider.js";

describe("toUsageLimits", () => {
  it("maps 5-hour, weekly and the first other window into the gauge shape, percent and ms", () => {
    const out = toUsageLimits(
      {
        plan: "max",
        windows: [
          { window: "five_hour", utilization: 0.12, resetsAt: 1_800_000_000 },
          { window: "seven_day", utilization: 0.31, resetsAt: 1_800_100_000 },
          { window: "model_scoped:Fable", label: "Fable", utilization: 0.41, resetsAt: 1_800_100_000 },
          { window: "seven_day_opus", label: "Opus", utilization: 0.05 },
          { window: "seven_day_sonnet", label: "Sonnet" },
        ],
      },
      42,
    );
    expect(out).toEqual({
      plan: "max",
      at: 42,
      fiveHour: 12,
      weekly: 31,
      scoped: { label: "Fable", percent: 41 },
      resets: { fiveHour: 1_800_000_000_000, weekly: 1_800_100_000_000, scoped: 1_800_100_000_000 },
      windows: [
        { id: "five_hour", label: "5-hour", usedPercent: 12, resetsAt: 1_800_000_000_000 },
        { id: "seven_day", label: "Weekly", usedPercent: 31, resetsAt: 1_800_100_000_000 },
        { id: "model_scoped:Fable", label: "Fable", usedPercent: 41, resetsAt: 1_800_100_000_000 },
        { id: "seven_day_opus", label: "Opus", usedPercent: 5 },
      ],
    });
  });

  it("is null when nothing is reported, and plan-only when only the plan is", () => {
    expect(toUsageLimits(undefined)).toBeNull();
    expect(toUsageLimits({ windows: [{ window: "seven_day" }] })).toBeNull();
    expect(toUsageLimits({ plan: "Free", windows: [] }, 7)).toEqual({ plan: "Free", windows: [], at: 7 });
  });

  it("builds pools from grouped windows and headlines the first pool", () => {
    const out = toUsageLimits(parseAntigravityUsage(AGY));
    expect(out?.groups).toEqual([
      { id: "gemini", name: "Gemini", models: ["Gemini 4 Hydrogen", "Gemini 3.8 Flash"], fiveHour: 4.6, weekly: 2.7, resets: { fiveHour: Date.parse("2026-12-18T09:34:00Z"), weekly: Date.parse("2026-12-25T00:46:00Z") } },
      { id: "claude-gpt", name: "Claude & GPT", weekly: 100, resets: { weekly: Date.parse("2026-12-24T00:54:00Z") } },
    ]);
    expect(out).toMatchObject({ fiveHour: 4.6, weekly: 2.7 });
  });
});

const AGY = `Loading…\n${JSON.stringify({
  status: "ok",
  command: {
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.973, reset_time: "2026-12-25T00:46:00Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.954, reset_time: "2026-12-18T09:34:00Z" },
          ],
        },
        {
          name: "Claude and GPT Models",
          buckets: [{ id: "claude-gpt-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-24T00:54:00Z" }],
        },
      ],
    },
  },
})}`;

describe("harness parsers", () => {
  it("Grok: a weekly plan window; other account kinds carry none", () => {
    expect(parseGrokUsage({ kind: "planUsage", plan: "Plus", period: "weekly", usedPercent: 7, resetsAtMs: 1798147318993, onDemand: { mode: "unlimited" } })).toEqual({
      plan: "Plus",
      windows: [{ window: "seven_day", utilization: 0.07, resetsAt: 1798147318 }],
    });
    expect(parseGrokUsage({ kind: "planUsage", period: "monthly", usedPercent: 50, resetsAtMs: 1798147318993 })?.windows[0]?.window).toBe("monthly");
    expect(parseGrokUsage({ kind: "apiKey" })).toBeUndefined();
  });

  it("Codex: each window by its duration, extra buckets as pools", () => {
    const usage = parseCodexRateLimits({
      rateLimitsByLimitId: {
        codex: { limitId: "codex", planType: "plus", primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: 1800500000 } },
        codex_other: { limitId: "codex_other", limitName: "GPT-6", primary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1800600000 }, secondary: null },
      },
    });
    expect(usage).toEqual({
      plan: "plus",
      windows: [
        { window: "five_hour", utilization: 0.03, resetsAt: 1800000000 },
        { window: "seven_day", utilization: 0.2, resetsAt: 1800500000 },
        { window: "seven_day", utilization: 0.5, resetsAt: 1800600000, group: { id: "codex_other", name: "GPT-6" } },
      ],
    });
    // the free plan's 30-day window
    expect(parseCodexRateLimits({ rateLimits: { planType: "free", primary: { usedPercent: 3, windowDurationMins: 43200, resetsAt: 1800073913 } } })?.windows[0]).toMatchObject({ window: "monthly", label: "Monthly" });
  });

  it("Kimi: 5-hour, 7-day and monthly quotas; an empty answer is no plan", () => {
    expect(parseKimiUsage({ usages: { limit_5h: { used_ratio: 0.25, reset_time: "2026-12-18T10:00:00Z" }, limit_7d: { used_ratio: "0.5" }, limit_month_code: { used_ratio: 0.1 } } })?.windows).toEqual([
      { window: "five_hour", utilization: 0.25, resetsAt: Date.parse("2026-12-18T10:00:00Z") / 1000 },
      { window: "seven_day", utilization: 0.5 },
      { window: "monthly_code", label: "Monthly (code)", utilization: 0.1 },
    ]);
    expect(parseKimiUsage({})).toBeUndefined();
  });

  it("Muse: the current window and the weekly block", () => {
    const raw = JSON.stringify({ window: { usedPercent: 40, windowDurationMins: 300, resetsAtMs: 1800000000000 }, weekly: { usedPercent: 12, resetsAtMs: 1800500000000 }, tier: "pro" });
    expect(parseMuseUsage(raw)).toEqual({
      plan: "pro",
      windows: [
        { window: "five_hour", utilization: 0.4, resetsAt: 1800000000 },
        { window: "seven_day", utilization: 0.12, resetsAt: 1800500000 },
      ],
    });
    expect(parseMuseUsage("muse usage: not logged in")).toBeUndefined();
  });

  it("Vibe: the monthly Vibe Code allowance", () => {
    expect(parseVibeAccount({ status: "ready", plan: { kind: "mistral_code", name: "pro", title: "Pro" }, budget: { usage_percentage: 64.5, reset_at: "2027-01-01T00:00:00Z" } })).toEqual({
      plan: "Pro",
      windows: [{ window: "monthly", label: "Monthly", utilization: 0.645, resetsAt: Date.parse("2027-01-01T00:00:00Z") / 1000 }],
    });
    expect(parseVibeAccount({ status: "ready", budget: null })).toBeUndefined();
  });

  it("OpenCode: Go's windows and Console budgets; data null is no plan", () => {
    const usage = parseOpenCodeLimits({
      data: {
        go: {
          rolling: { percent: 30, limited: false, resetsAt: "2026-12-18T12:00:00Z" },
          weekly: { percent: 100, limited: true, resetsAt: "2026-12-21T00:00:00Z" },
          monthly: { percent: 10, limited: false, resetsAt: "2027-01-01T00:00:00Z" },
        },
        budgets: [{ id: "rule_1", limit: 20, spent: 5, resetsAt: "2027-01-01T00:00:00Z" }],
      },
    });
    expect(usage?.windows.map((w) => [w.window, w.utilization, w.status])).toEqual([
      ["five_hour", 0.3, undefined],
      ["seven_day", 1, "rejected"],
      ["monthly", 0.1, undefined],
      ["budget_rule_1", 0.25, undefined],
    ]);
    expect(parseOpenCodeLimits({ location: {}, data: null })).toEqual({ plan: "free Zen models (no OpenCode Console sign-in)", windows: [] });
    expect(parseOpenCodeLimits({})).toBeUndefined();
  });

  it("names windows by duration", () => {
    expect(windowForMinutes(300).window).toBe("five_hour");
    expect(windowForMinutes(10080).window).toBe("seven_day");
    expect(windowForMinutes(43200)).toEqual({ window: "monthly", label: "Monthly" });
    expect(windowForMinutes(1440)).toEqual({ window: "1_day", label: "1-day" });
  });
});

describe("engine.usageLimits", () => {
  it("converts a provider's PlanUsage, reuses a fresh reading and keeps quiet ones out of the all-harness map", async () => {
    const claude = new FakeProvider("claude");
    claude.plan = { plan: "max", windows: [{ window: "seven_day", utilization: 0.5, resetsAt: 1800000000 }] };
    const quiet = new FakeProvider("codex");
    const engine = new YagamiEngine({ providers: [claude, quiet], defaultProvider: "claude", sessionCache: new SessionCache() });
    const first = await engine.usageLimits("claude");
    expect(first).toMatchObject({ plan: "max", weekly: 50, resets: { weekly: 1800000000000 } });
    claude.plan = { windows: [{ window: "seven_day", utilization: 0.9 }] };
    expect((await engine.usageLimits("claude"))?.weekly).toBe(50);
    expect((await engine.usageLimits("claude", { maxAgeMs: 0 }))?.weekly).toBe(90);
    expect(Object.keys(await engine.usageLimitsAll({ maxAgeMs: 0 }))).toEqual(["claude"]);
  });
});
