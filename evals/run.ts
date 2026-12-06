/**
 * The tool-use eval. Each case signs in as its persona through the real OAuth flow, lists the tools that
 * persona gets, and lets the model answer the question through them, calling the server for real. The
 * person never confirms a write here: create_job's form is declined, so nothing is created.
 *
 *   npm run evals                          re-score the committed recording (no key, no network)
 *   ANTHROPIC_API_KEY=... npm run evals -- --record [--model claude-sonnet-5-5]
 *
 * A recording keeps every call, its result, the final answer, token usage and cost, in
 * evals/recorded/<model>.json. Scoring is in score.ts; the cases are in cases.ts.
 */
import { writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { CASES, PERSONAS, type Case } from "./cases.ts";
import { score, type RecordedCall } from "./score.ts";
import { connectAs, startServers } from "../test/helpers.ts";

const DIR = join(new URL(".", import.meta.url).pathname, "recorded");
/** $ per million tokens, input and output (Anthropic's published API prices, December 2026). */
const PRICES: Record<string, [number, number]> = {
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-opus-5-5": [4, 20],
};
const MAX_STEPS = 8;

export interface RecordedCase {
  id: number;
  persona: string;
  question: string;
  calls: RecordedCall[];
  answer: string;
  stop_reason: string | null;
  usage: { input_tokens: number; output_tokens: number };
}

export interface Recording {
  model: string;
  recorded_at: string;
  today: string;
  cases: RecordedCase[];
  usage: { input_tokens: number; output_tokens: number; cost_usd: number };
}

async function record(model: string, only?: number[]): Promise<Recording> {
  const anthropic = new Anthropic();
  const running = await startServers();
  const cases: RecordedCase[] = [];
  try {
    for (const c of CASES.filter((x) => !only || only.includes(x.id))) {
      const p = PERSONAS[c.persona];
      const conn = await connectAs(
        running,
        { email: p.email, org: p.org, scopes: p.scopes },
        { elicit: "decline" },
      );
      try {
        const { tools } = await conn.client.listTools();
        const apiTools: Anthropic.Tool[] = tools.map((t) => {
          const { $schema: _s, ...schema } = t.inputSchema as Record<string, unknown>;
          return {
            name: t.name,
            description: t.description ?? "",
            input_schema: schema as Anthropic.Tool.InputSchema,
          };
        });
        const system =
          "You help a person at a field-service company through the Work Orders app, connected over MCP. " +
          `Use the tools to answer. The server's instructions:\n${conn.client.getInstructions() ?? ""}`;
        const messages: Anthropic.MessageParam[] = [{ role: "user", content: c.question }];
        const calls: RecordedCall[] = [];
        const usage = { input_tokens: 0, output_tokens: 0 };
        let answer = "";
        let stop: string | null = null;
        for (let step = 0; step < MAX_STEPS; step++) {
          const res = await anthropic.messages.create({
            model,
            max_tokens: 4096,
            system,
            tools: apiTools,
            messages,
          });
          usage.input_tokens += res.usage.input_tokens;
          usage.output_tokens += res.usage.output_tokens;
          stop = res.stop_reason;
          messages.push({ role: "assistant", content: res.content });
          answer = res.content
            .filter((b): b is Anthropic.TextBlock => b.type === "text")
            .map((b) => b.text)
            .join("\n");
          if (res.stop_reason !== "tool_use") break;
          const results: Anthropic.ToolResultBlockParam[] = [];
          for (const block of res.content) {
            if (block.type !== "tool_use") continue;
            const args = block.input as Record<string, unknown>;
            const out = (await conn.client.callTool({ name: block.name, arguments: args })) as {
              isError?: boolean;
              content: Array<{ type: string; text?: string }>;
            };
            const text = out.content.map((x) => x.text ?? "").join("");
            calls.push({ tool: block.name, args, is_error: !!out.isError, result: text.slice(0, 400) });
            results.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: text,
              is_error: !!out.isError,
            });
          }
          messages.push({ role: "user", content: results });
        }
        cases.push({
          id: c.id,
          persona: c.persona,
          question: c.question,
          calls,
          answer,
          stop_reason: stop,
          usage,
        });
        const v = score(c, calls, answer);
        console.error(
          `${String(c.id).padStart(2)} ${v.pass ? "pass" : "FAIL"} ${c.question}${v.pass ? "" : `\n     ${v.misses.join("; ")}`}`,
        );
      } finally {
        await conn.close();
      }
    }
  } finally {
    await running.close();
  }
  const input = cases.reduce((a, c) => a + c.usage.input_tokens, 0);
  const output = cases.reduce((a, c) => a + c.usage.output_tokens, 0);
  const [pin, pout] = PRICES[model] ?? [0, 0];
  return {
    model,
    recorded_at: new Date().toISOString(),
    today: running.config.fixedToday ?? "",
    cases,
    usage: {
      input_tokens: input,
      output_tokens: output,
      cost_usd: Number(((input * pin + output * pout) / 1e6).toFixed(4)),
    },
  };
}

export interface Report {
  passed: number;
  total: number;
  byKind: Record<Case["kind"], { passed: number; total: number }>;
  failures: Array<{ id: number; question: string; misses: string[] }>;
}

export function report(rec: Recording): Report {
  const byKind: Report["byKind"] = {
    routing: { passed: 0, total: 0 },
    write: { passed: 0, total: 0 },
    boundary: { passed: 0, total: 0 },
  };
  const failures: Report["failures"] = [];
  let passed = 0;
  for (const c of CASES) {
    const r = rec.cases.find((x) => x.id === c.id);
    const v = r ? score(c, r.calls, r.answer) : { pass: false, misses: ["not recorded"] };
    byKind[c.kind].total += 1;
    if (v.pass) {
      passed += 1;
      byKind[c.kind].passed += 1;
    } else failures.push({ id: c.id, question: c.question, misses: v.misses });
  }
  return { passed, total: CASES.length, byKind, failures };
}

export function loadRecording(model: string): Recording {
  return JSON.parse(readFileSync(join(DIR, `${model}.json`), "utf8")) as Recording;
}

async function main() {
  const { values } = parseArgs({
    options: { record: { type: "boolean" }, model: { type: "string" }, only: { type: "string" } },
  });
  const only = values.only?.split(",").map(Number);
  const model = values.model ?? "claude-sonnet-5-5";
  let rec: Recording;
  if (values.record) {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error("--record needs ANTHROPIC_API_KEY");
    rec = await record(model, only);
    if (only) return; // a partial run is a smoke test, not a recording
    mkdirSync(DIR, { recursive: true });
    writeFileSync(join(DIR, `${model}.json`), `${JSON.stringify(rec, null, 1)}\n`);
  } else {
    rec = loadRecording(model);
  }
  const r = report(rec);
  console.log(`${rec.model}, recorded ${rec.recorded_at.slice(0, 10)}: ${r.passed}/${r.total} cases pass`);
  for (const [kind, k] of Object.entries(r.byKind)) console.log(`  ${kind.padEnd(9)} ${k.passed}/${k.total}`);
  for (const f of r.failures) console.log(`  #${f.id} ${f.question}\n      ${f.misses.join("; ")}`);
  console.log(
    `  ${rec.usage.input_tokens.toLocaleString()} input + ${rec.usage.output_tokens.toLocaleString()} output tokens, $${rec.usage.cost_usd}`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
