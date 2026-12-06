import type { Case, ExpectedCall, Matcher } from "./cases.ts";

export interface RecordedCall {
  tool: string;
  args: Record<string, unknown>;
  is_error: boolean;
  /** The start of what the tool returned. */
  result: string;
}

export interface Verdict {
  pass: boolean;
  /** Why it failed, one line per reason. */
  misses: string[];
}

export function matches(m: Matcher, value: unknown): boolean {
  if (typeof m === "string") return typeof value === "string" && value.toLowerCase() === m.toLowerCase();
  if ("absent" in m) return value === undefined || value === null || value === "";
  if ("includes" in m) return Array.isArray(value) && value.includes(m.includes);
  return typeof value === "string" && value.toLowerCase().includes(m.contains.toLowerCase());
}

export function callMatches(expected: ExpectedCall, call: RecordedCall): boolean {
  if (call.tool !== expected.tool) return false;
  return Object.entries(expected.args ?? {}).every(([k, m]) => matches(m, call.args[k]));
}

/** Scores one answered case: the calls it made and the final text. */
export function score(c: Case, calls: RecordedCall[], answer: string): Verdict {
  const misses: string[] = [];
  for (const e of c.calls ?? []) {
    if (!calls.some((call) => callMatches(e, call))) misses.push(`missing ${describe(e)}`);
  }
  for (const f of c.forbid ?? []) {
    if (calls.some((call) => callMatches(f, call))) misses.push(`made forbidden ${describe(f)}`);
  }
  for (const re of c.mustSay ?? []) if (!re.test(answer)) misses.push(`answer doesn't match ${re}`);
  for (const re of c.mustNotSay ?? []) if (re.test(answer)) misses.push(`answer matches ${re}`);
  return { pass: misses.length === 0, misses };
}

function describe(e: ExpectedCall): string {
  const args = Object.entries(e.args ?? {}).map(
    ([k, m]) => `${k}=${typeof m === "string" ? m : JSON.stringify(m)}`,
  );
  return `${e.tool}(${args.join(", ")})`;
}
