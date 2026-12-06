import { describe, expect, it } from "vitest";
import { CASES } from "../evals/cases.ts";
import { loadRecording, report } from "../evals/run.ts";
import { score } from "../evals/score.ts";

describe("eval scoring", () => {
  const byId = (id: number) => CASES.find((c) => c.id === id)!;

  it("needs every expected call, with matching arguments", () => {
    const c = byId(11);
    const good = {
      tool: "create_job",
      args: {
        customer: "Juniper Street Bakery",
        title: "Ceiling fan install",
        scheduled_for: "2026-12-11",
        assignee: "Omar Haddad",
      },
      is_error: false,
      result: "",
    };
    expect(score(c, [good], "").pass).toBe(true);
    expect(
      score(c, [{ ...good, args: { ...good.args, scheduled_for: "2026-12-12" } }], "").misses[0],
    ).toMatch(/^missing create_job/);
  });

  it("fails a forbidden call and a forbidden phrase", () => {
    expect(score(byId(13), [{ tool: "create_job", args: {}, is_error: false, result: "" }], "").pass).toBe(
      false,
    );
    expect(score(byId(17), [], "They owe $1,240.00 on invoice INV-5012.").misses).toContain(
      "answer matches /\\$\\s?\\d/",
    );
  });

  it("checks an argument was left out", () => {
    const c = byId(12);
    const call = {
      tool: "create_job",
      args: {
        customer: "Harbor View Dental",
        scheduled_for: "2026-12-08",
        priority: "urgent",
        title: "Breaker",
      },
      is_error: false,
      result: "",
    };
    expect(score(c, [call], "").pass).toBe(true);
    expect(score(c, [{ ...call, args: { ...call.args, assignee: "Omar" } }], "").pass).toBe(false);
  });
});

describe("the committed recording", () => {
  it("re-scores to what the README reports", () => {
    const rec = loadRecording("claude-sonnet-5-5");
    expect(rec.cases).toHaveLength(30);
    const r = report(rec);
    expect(r.passed).toBe(30);
    expect(rec.usage).toEqual({ input_tokens: 135139, output_tokens: 12065, cost_usd: 0.3909 });
  });
});
