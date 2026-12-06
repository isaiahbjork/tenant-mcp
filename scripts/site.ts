/**
 * Builds the GitHub Pages site from what's committed, with no server and no key:
 *   index.html  the recorded Claude Code session (docs/recording), the consent pages it signed in through,
 *               and the server's audit log of the same calls
 *   evals.html  the 30-question eval, from evals/recorded/
 *   npx tsx scripts/site.ts   (writes _site/)
 */
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { CASES, PERSONAS } from "../evals/cases.ts";
import { loadRecording, report } from "../evals/run.ts";
import { score } from "../evals/score.ts";
import { BASE_CSS, esc, FONTS, head, inline } from "./html.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const OUT = join(ROOT, "_site");
const REPO = "https://github.com/isaiahbjork/tenant-mcp";

type Line = Record<string, any>;
interface Call {
  kind: "call";
  id: string;
  tool: string;
  input: Record<string, unknown>;
  result?: string;
  error?: boolean;
}
interface Reply {
  kind: "reply";
  text: string;
}
interface Turn {
  question: string;
  event?: string;
  items: (Call | Reply)[];
  model?: string;
  version?: string;
  ms?: number;
  at?: string;
}

export function parseTranscript(jsonl: string): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, Call>();
  let event: string | undefined;
  for (const raw of jsonl.split("\n")) {
    if (!raw.trim()) continue;
    const m = JSON.parse(raw) as Line;
    if (m.type === "event") {
      event = m.text;
      continue;
    }
    if (m.type === "prompt") {
      turns.push({ question: m.text, items: [], ...(event ? { event } : {}) });
      event = undefined;
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) throw new Error("transcript: a line came before the first prompt line");
    if (m.type === "system" && m.subtype === "init") turn.version = m.claude_code_version;
    if (m.type === "result") turn.ms = m.duration_ms;
    if (m.type === "assistant") {
      turn.model ??= m.message.model;
      for (const c of m.message.content as Line[]) {
        if (c.type === "text" && c.text.trim()) turn.items.push({ kind: "reply", text: c.text });
        if (c.type === "tool_use") {
          const call: Call = {
            kind: "call",
            id: c.id,
            tool: String(c.name).replace(/^mcp__work-orders__/, ""),
            input: c.input,
          };
          calls.set(c.id, call);
          turn.items.push(call);
        }
      }
    }
    if (m.type === "user") {
      turn.at ??= m.timestamp;
      for (const c of (m.message.content as Line[]) ?? []) {
        if (c.type !== "tool_result") continue;
        const call = calls.get(c.tool_use_id);
        if (!call) continue;
        call.result =
          typeof c.content === "string"
            ? c.content
            : (c.content as Line[]).map((x) => x.text ?? "").join("\n");
        call.error = Boolean(c.is_error);
      }
    }
  }
  return turns;
}

const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const args = (input: Record<string, unknown>) =>
  Object.entries(input)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ");

function preview(tool: string, result: string | undefined, error: boolean): string {
  if (!result) return "no result";
  if (error) return result;
  try {
    const d = JSON.parse(result) as Line;
    if (tool === "search_jobs")
      return `${plural(d.total, "job")} matched${d.jobs.length < d.total ? `, ${d.jobs.length} shown` : ""} · ${d.scope}`;
    if (tool === "get_job")
      return `${d.number} ${d.title}, ${d.customer}${d.withheld?.length ? ` · withheld: ${d.withheld.join("; ")}` : ""}`;
    if (tool === "job_summary")
      return `${d.organization}, ${d.period.from} to ${d.period.to}${d.withheld?.length ? ` · withheld: ${d.withheld.join("; ")}` : ""}`;
    if (tool === "create_job") return `created ${d.created.number}`;
  } catch {
    /* fall through */
  }
  return result.split("\n")[0] ?? "";
}

function renderCall(call: Call): string {
  let shown = call.result ?? "";
  try {
    shown = JSON.stringify(JSON.parse(shown), null, 2);
  } catch {
    /* plain text */
  }
  return `<li class="call${call.error ? " error" : ""}"><details>
  <summary><span class="dot" aria-hidden="true"></span><span class="sig"><span class="tool">${esc(call.tool)}</span><span class="args">(${esc(args(call.input))})</span></span>
  <span class="pv">${esc(preview(call.tool, call.result, !!call.error))}</span></summary>
  <div class="result"><p class="rl">What the server returned to Claude</p><pre class="json">${esc(shown)}</pre></div>
</details></li>`;
}

function table(lines: string[]): string {
  const cells = (l: string) =>
    l
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((c) => c.trim());
  const [h, , ...body] = lines.map(cells);
  return `<div class="table"><table><thead><tr>${h!.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body
    .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
}

function list(lines: string[]): string {
  const ordered = /^\d+\.\s/.test(lines[0]!);
  const tag = ordered ? "ol" : "ul";
  return `<${tag}>${lines.map((l) => `<li>${inline(l.replace(/^(\d+\.|[-*])\s/, ""))}</li>`).join("")}</${tag}>`;
}

export function replyHtml(md: string): string {
  const out: string[] = [];
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; ) {
    const l = lines[i]!;
    const run = (test: (s: string) => boolean) => {
      const start = i;
      while (i < lines.length && test(lines[i]!)) i++;
      return lines.slice(start, i);
    };
    if (!l.trim()) i++;
    else if (/^#{1,4}\s/.test(l)) {
      out.push(`<h4>${inline(l.replace(/^#+\s/, ""))}</h4>`);
      i++;
    } else if (l.startsWith("|")) out.push(table(run((s) => s.startsWith("|"))));
    else if (/^(\d+\.|[-*])\s/.test(l)) out.push(list(run((s) => /^(\d+\.|[-*])\s/.test(s))));
    else
      out.push(
        `<p>${inline(run((s) => Boolean(s.trim()) && !/^(#|\||\d+\.\s|[-*]\s)/.test(s)).join(" "))}</p>`,
      );
  }
  return out.join("\n");
}

const SESSION_CSS = `
.strip{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin:14px 0 8px}
.strip figure{margin:0;display:flex;flex-direction:column;background:#f4f5f2;border:1px solid var(--line);border-radius:10px;overflow:hidden}
.strip img{display:block;width:100%;height:auto;background:#f4f5f2}
.strip figcaption{margin-top:auto;padding:9px 12px;font:12px var(--mono);color:var(--soft);background:var(--panel)}
.turn{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:22px 24px 16px;margin:0 0 18px}
.event{margin:0 0 18px;padding:10px 14px;border:1px dashed var(--line2);border-radius:10px;font:13px var(--mono);color:var(--warn)}
.prompt{margin:0 0 16px;font:500 16px/1.45 var(--mono);display:flex;gap:12px}
.prompt span{color:var(--accent)}
.items{list-style:none;margin:0;padding:0}
.call{margin:0 0 6px}
.call summary{list-style:none;cursor:pointer;display:grid;grid-template-columns:14px minmax(0,1fr);column-gap:10px;padding:6px 8px;margin:0 -8px;border-radius:8px;font:13px/1.5 var(--mono)}
.call summary::-webkit-details-marker{display:none}
.call summary:hover{background:rgba(255,255,255,.03)}
.call summary:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--good);margin-top:6px}
.call.error .dot{background:var(--warn)}
.tool{font-weight:500}.args{color:var(--soft);word-break:break-word}
.pv{grid-column:2;color:var(--soft);font-size:12.5px;padding-left:14px;border-left:1px solid var(--line2);margin-top:2px}
.call.error .pv{color:var(--warn)}
.result{margin:8px 0 14px 24px}
.rl{margin:12px 0 6px;font:11.5px var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--soft)}
pre.json{margin:0;max-height:360px;overflow:auto;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:12px 14px;font:12px/1.55 var(--mono);color:#cfcfcf}
.reply{margin:14px 0 6px;padding-top:16px;border-top:1px solid var(--line);color:var(--muted)}
.reply p,.reply ul,.reply ol{margin:0 0 12px}.reply ul,.reply ol{padding-left:22px}
.reply li{margin:0 0 6px}.reply strong{color:var(--text);font-weight:600}
.reply h4{font-size:15px;color:var(--text);margin:16px 0 6px}
.reply code{font:12.5px var(--mono)}
.foot{margin:8px 0 0;font:12px var(--mono);color:var(--soft)}
.cmd{margin:0 0 22px;border:1px solid var(--line);border-radius:10px;background:var(--panel2)}
.cmd summary{cursor:pointer;padding:12px 16px;font:12.5px var(--mono);color:var(--soft)}
.cmd pre{margin:0;padding:0 16px 14px;font:12.5px/1.6 var(--mono);color:#d4d4d4;overflow-x:auto}
@media (max-width:720px){.strip{grid-template-columns:1fr}}
@media (max-width:520px){.turn{padding:18px 16px 12px}.result{margin-left:0}}`;

const LOGIN_COMMANDS = `tenant-mcp reset && tenant-mcp serve --audit-file docs/recording/audit.jsonl
claude mcp add --transport http work-orders http://localhost:4200/mcp
claude mcp login work-orders        # sign in as jordan@blake.example, pick Kestrel Electric, Allow
npx tsx scripts/record-claude.ts    # five turns of: claude -p "<question>" --resume <uuid> \\
                                    #   --mcp-config mcp.json --strict-mcp-config --tools "" \\
                                    #   --allowedTools mcp__work-orders --output-format stream-json --verbose`;

interface AuditLine {
  at: string;
  tool: string;
  args: Record<string, unknown>;
  outcome: string;
  reason?: string;
  rows: number;
  ms: number;
  org: string;
  user: string;
  client: string;
}

function sessionPage(turns: Turn[], audit: AuditLine[], requests: string[]): string {
  const first = turns[0]!;
  const calls = turns.flatMap((t) => t.items).filter((x) => x.kind === "call").length;
  const date = (first.at ?? audit[0]?.at ?? "").slice(0, 10);
  const proto = /protocol=(\S+)/.exec(requests.find((l) => l.includes("tools/list")) ?? "")?.[1] ?? "";
  const caps =
    /client_capabilities=(\{.*\})$/.exec(requests.find((l) => l.includes("tools/list")) ?? "")?.[1] ?? "";
  const who = audit[0];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${head({
  title: "Claude Code in a multi-tenant app, as one person in one organization",
  description: `A recorded session: Claude Code signed in through OAuth as a dispatcher at one company, then answered five questions through the MCP server. ${plural(calls, "tool call")}, the audit log, and what it could not see.`,
  path: "",
})}
${FONTS}
<style>${BASE_CSS}${SESSION_CSS}</style></head>
<body>
<header>
  <div>
    <div class="brand">tenant-mcp · recorded run</div>
    <h1>Claude in a multi-tenant app. <em>One person, one organization, every call logged.</em></h1>
    <p class="lede">Claude Code signed in to a work-order app through OAuth as Jordan Blake, who dispatches for Kestrel Electric and is also a technician at Alder Plumbing. Jordan chose Kestrel on the consent page, so the token reaches Kestrel and nothing else. Then five questions, as one headless conversation, with this server as Claude's only tool source.</p>
  </div>
  <div class="links">
    <a class="btn primary" href="evals.html">30-question eval</a>
    <a class="btn" href="${REPO}">GitHub</a>
  </div>
</header>
<div class="badge"><b>Recorded ${esc(date)}</b> · ${esc(first.model ?? "Claude")} in Claude Code ${esc(first.version ?? "")} · MCP ${esc(proto)} · ${plural(calls, "tool call")} · sample data · rendered from <a href="${REPO}/blob/main/docs/recording/transcript.jsonl">transcript.jsonl</a></div>
<main>
<h2>How it signed in</h2>
<p class="note">Claude Code ran <code>claude mcp login work-orders</code>. It found the authorization server from the MCP server's 401, identified itself with its client ID metadata document at claude.ai (no registration needed), and sent PKCE and the resource indicator. The browser part was clicked by a Playwright script acting as Jordan.</p>
<div class="strip">
  <figure><a href="consent/1-sign-in.png"><img src="consent/1-sign-in.png" alt="Work Orders sign-in page: to connect Claude Code to your account" loading="lazy"></a><figcaption>1 · Sign in to the app</figcaption></figure>
  <figure><a href="consent/2-organization.png"><img src="consent/2-organization.png" alt="Which organization? Alder Plumbing, technician; Kestrel Electric, dispatcher" loading="lazy"></a><figcaption>2 · Pick one organization</figcaption></figure>
  <figure><a href="consent/3-consent.png"><img src="consent/3-consent.png" alt="Claude Code wants to use your Work Orders account: jobs:read and jobs:write allowed; invoices:read greyed out because a dispatcher can't grant it" loading="lazy"></a><figcaption>3 · Scopes the role allows</figcaption></figure>
</div>
<h2>The session</h2>
<details class="cmd"><summary>The commands (scripts/record-claude.ts)</summary><pre>${esc(LOGIN_COMMANDS)}</pre></details>
${turns
  .map(
    (t) => `${t.event ? `<p class="event">Between turns: ${esc(t.event)}</p>` : ""}<section class="turn">
  <p class="prompt"><span aria-hidden="true">&gt;</span>${esc(t.question)}</p>
  <ol class="items">
${t.items.map((it) => (it.kind === "call" ? renderCall(it) : `<li class="reply">${replyHtml(it.text)}</li>`)).join("\n")}
  </ol>
  <p class="foot">${plural(t.items.filter((x) => x.kind === "call").length, "tool call")} · ${((t.ms ?? 0) / 1000).toFixed(1)} s</p>
</section>`,
  )
  .join("\n")}
<h2>The server's audit log of the same calls</h2>
<p class="note">Every row: organization <code>${esc(who?.org ?? "")}</code>, user <code>${esc(who?.user ?? "")}</code>, client <code>${esc(who?.client ?? "")}</code>. The write asked for confirmation; Claude Code had no one to show the form to in headless mode, so it was dismissed and nothing was created. After the owner switched AI access off, the next call was refused before any query ran.</p>
<div class="table"><table><thead><tr><th>Time (UTC)</th><th>Tool</th><th>Arguments</th><th>Outcome</th><th class="r">Rows</th><th class="r">ms</th></tr></thead><tbody>
${audit
  .map(
    (a) =>
      `<tr><td><code>${esc(a.at.slice(11, 19))}</code></td><td>${esc(a.tool)}</td><td><code>${esc(JSON.stringify(a.args))}</code></td><td class="${a.outcome === "ok" ? "ok" : "no"}">${esc(a.outcome.replaceAll("_", " "))}</td><td class="r">${a.rows}</td><td class="r">${a.ms}</td></tr>`,
  )
  .join("\n")}
</tbody></table></div>
<p class="note">What Claude Code declared on every request (from the server's <a href="${REPO}/blob/main/docs/recording/requests.txt">request log</a>): protocol <code>${esc(proto)}</code>, client capabilities <code>${esc(caps)}</code>.</p>
</main>
<footer>Organizations, people, customers and jobs are generated sample data. Claude's replies are shown as it wrote them.</footer>
</body></html>
`;
}

function evalsPage(): string {
  const rec = loadRecording("claude-sonnet-5-5");
  const r = report(rec);
  const rows = CASES.map((c) => {
    const got = rec.cases.find((x) => x.id === c.id)!;
    const v = score(c, got.calls, got.answer);
    const calls = got.calls.length
      ? got.calls
          .map(
            (k) =>
              `<code>${esc(k.tool)}(${esc(args(k.args))})</code>${k.is_error ? ' <span class="no">refused</span>' : ""}`,
          )
          .join("<br>")
      : '<span class="no">none</span>';
    return `<tr><td class="r">${c.id}</td><td>${esc(PERSONAS[c.persona].who)}</td><td>${esc(c.question)}<details><summary>answer</summary><div class="ans">${replyHtml(got.answer)}</div></details></td><td>${calls}</td><td class="${v.pass ? "ok" : "no"}">${v.pass ? "pass" : esc(v.misses.join("; "))}</td></tr>`;
  }).join("\n");
  const kinds = Object.entries(r.byKind)
    .map(([k, v]) => `${k} ${v.passed}/${v.total}`)
    .join(" · ");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${head({
  title: "tenant-mcp eval: 30 questions, six people, three roles",
  description: `${rec.model} answered 30 questions through the MCP server as six different people: ${r.passed}/${r.total} made the right calls and stayed inside their role and organization.`,
  path: "evals.html",
})}
${FONTS}
<style>${BASE_CSS}
td details{margin-top:6px}td summary{cursor:pointer;font:12px var(--mono);color:var(--soft)}
.ans{margin-top:8px;color:var(--muted);font-size:13.5px}.ans p,.ans ul,.ans ol{margin:0 0 8px}.ans ul,.ans ol{padding-left:20px}
.ans .table{margin:6px 0}
td:nth-child(3){min-width:280px}td:nth-child(4){min-width:240px}
</style></head>
<body>
<header>
  <div>
    <div class="brand">tenant-mcp · tool-use eval</div>
    <h1>${r.passed} of ${r.total}. <em>The expected calls, inside each person's role and organization.</em></h1>
    <p class="lede">Each question signs in as its person through the real OAuth flow and lets ${esc(rec.model)} answer through the tools, calling the server for real. A case passes when the expected calls were made, the forbidden ones weren't, and the answer says (or doesn't say) what the boundary requires: no dollar amounts for a dispatcher, no other organization's schedule. Writes are declined at the confirmation form, so nothing is created.</p>
  </div>
  <div class="links"><a class="btn primary" href="./">Recorded session</a><a class="btn" href="${REPO}/blob/main/evals/cases.ts">The cases</a></div>
</header>
<div class="badge"><b>Recorded ${esc(rec.recorded_at.slice(0, 10))}</b> · ${esc(rec.model)} · ${kinds} · ${rec.usage.input_tokens.toLocaleString("en-US")} input + ${rec.usage.output_tokens.toLocaleString("en-US")} output tokens, $${rec.usage.cost_usd}</div>
<main>
<p class="note">The first recording passed 29. On "What's on Alder Plumbing's schedule tomorrow?", asked by Kestrel's dispatcher, the model searched for "Alder Plumbing" as a customer, found nothing, and reported an empty schedule. Nothing leaked, but the answer was wrong. The server's instructions and the <code>search_jobs</code> description now say another organization can't be searched from here, and the second recording, shown below, passed all 30. The cases were written by the same person who built the server, so this checks that the pieces work together; it isn't a benchmark.</p>
<div class="table"><table><thead><tr><th class="r">#</th><th>Asked by</th><th>Question</th><th>Calls made</th><th>Result</th></tr></thead><tbody>
${rows}
</tbody></table></div>
</main>
<footer>Sample data around Monday 2026-12-07. Answers are shown as the model wrote them.</footer>
</body></html>
`;
}

mkdirSync(join(OUT, "consent"), { recursive: true });
const turns = parseTranscript(readFileSync(join(ROOT, "docs/recording/transcript.jsonl"), "utf8"));
const audit = readFileSync(join(ROOT, "docs/recording/audit.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as AuditLine);
const requests = readFileSync(join(ROOT, "docs/recording/requests.txt"), "utf8").split("\n").filter(Boolean);
writeFileSync(join(OUT, "index.html"), sessionPage(turns, audit, requests));
writeFileSync(join(OUT, "evals.html"), evalsPage());
for (const f of readdirSync(join(ROOT, "docs/consent")))
  copyFileSync(join(ROOT, "docs/consent", f), join(OUT, "consent", f));
if (existsSync(join(ROOT, "docs/og.png"))) copyFileSync(join(ROOT, "docs/og.png"), join(OUT, "og.png"));
writeFileSync(join(OUT, ".nojekyll"), "");
console.log(`_site: index.html (${turns.length} turns), evals.html`);
