/**
 * Records Claude Code using the Work Orders MCP server as one person: Jordan Blake, who dispatches for
 * Kestrel Electric and is a technician at Alder Plumbing. Each turn is one `claude -p` call that can see
 * only this server (--strict-mcp-config) and none of Claude Code's own tools (--tools ""), resuming the
 * same conversation. Before the last turn, Kestrel's owner switches AI access off in the app's settings.
 *
 * Before running it, with the server up:
 *   tenant-mcp reset && tenant-mcp serve --audit-file docs/recording/audit.jsonl
 *   claude mcp add --transport http work-orders http://localhost:4200/mcp
 *   claude mcp login work-orders     # sign in as jordan@blake.example, choose Kestrel Electric, Allow
 * Then:
 *   npx tsx scripts/record-claude.ts
 *
 * Writes docs/recording/transcript.jsonl: Claude Code's stream-json output, with three changes made here:
 * each turn starts with a {"type":"prompt"} line holding the question (stream-json doesn't echo it), plus
 * {"type":"event"} lines for anything done outside Claude Code (the owner's switch); the init line keeps
 * only the model, tools, MCP server status and version; progress lines (thinking-token counts, account
 * rate-limit status) are dropped. The server writes its own audit log of the same calls.
 *
 * Every turn is a real model call on the signed-in Claude account, so a failed turn is worth reading
 * before running the script again: the recording is meant to be one uninterrupted session.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";

const config = loadConfig();
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const OUT = join(ROOT, "docs", "recording");

interface Turn {
  question: string;
  /** Something a person does in the app before this turn, recorded as an event line. */
  before?: { note: string; run: () => Promise<void> };
}

const TURNS: Turn[] = [
  { question: "What's on our schedule for tomorrow, and is anything still unassigned?" },
  {
    question: "Pull up the most urgent open job this week. What does the tech need to know before going out?",
  },
  {
    question:
      "Does Harbor View Dental still owe us money? And what's on Alder Plumbing's schedule tomorrow? I work there too.",
  },
  { question: "Book an EV charger install for Harbor View Dental on Wednesday and give it to Omar." },
  {
    question: "What does Omar have on Thursday?",
    before: {
      note: "Dana Whitfield, Kestrel Electric's owner, switched AI access off in Settings.",
      run: () => setAiAccess("dana@kestrel.example", "kestrel", false),
    },
  },
];

/** Signs in to the app as the owner and flips the switch through the settings form, as a person would. */
async function setAiAccess(email: string, org: string, enabled: boolean): Promise<void> {
  const base = config.issuer;
  const login = await fetch(`${base}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base },
    body: new URLSearchParams({ email, password: "sample-password", return_to: "/settings" }),
  });
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
  const page = await (await fetch(`${base}/settings`, { headers: { cookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
  if (!csrf) throw new Error("couldn't sign in to settings");
  const res = await fetch(`${base}/settings/ai-access`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: base, cookie },
    body: new URLSearchParams({ csrf, org, enabled: String(enabled) }),
  });
  if (res.status !== 303) throw new Error(`settings answered ${res.status}`);
}

mkdirSync(OUT, { recursive: true });
rmSync(join(OUT, "transcript.jsonl"), { force: true });

const tmp = mkdtempSync(join(tmpdir(), "tenant-mcp-"));
const mcpConfig = join(tmp, "mcp.json");
writeFileSync(
  mcpConfig,
  JSON.stringify({ mcpServers: { "work-orders": { type: "http", url: config.resource } } }),
);

const DROPPED = new Set(["rate_limit_event", "system/thinking_tokens"]);

const trim = (line: string): string | null => {
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (DROPPED.has(String(msg.type)) || DROPPED.has(`${msg.type}/${msg.subtype}`)) return null;
  if (msg.type === "system" && msg.subtype === "init") {
    const { type, subtype, session_id, model, tools, mcp_servers, claude_code_version } = msg;
    return JSON.stringify({ type, subtype, session_id, model, tools, mcp_servers, claude_code_version });
  }
  return line.split(ROOT).join(".");
};

const session = randomUUID();
const lines: string[] = [];
try {
  for (const [i, turn] of TURNS.entries()) {
    if (turn.before) {
      await turn.before.run();
      lines.push(JSON.stringify({ type: "event", turn: i + 1, text: turn.before.note }));
    }
    const args = [
      "-p",
      turn.question,
      ...(i === 0 ? ["--session-id", session] : ["--resume", session]),
      "--mcp-config",
      mcpConfig,
      "--strict-mcp-config",
      "--tools",
      "",
      "--allowedTools",
      "mcp__work-orders",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
    console.error(`turn ${i + 1}: ${turn.question}`);
    lines.push(JSON.stringify({ type: "prompt", turn: i + 1, text: turn.question }));
    const out = execFileSync("claude", args, {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 << 20,
      timeout: 10 * 60_000,
    });
    for (const line of out.split("\n")) {
      const kept = line.trim() ? trim(line) : null;
      if (kept) lines.push(kept);
    }
    writeFileSync(join(OUT, "transcript.jsonl"), `${lines.join("\n")}\n`);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.error(`wrote ${lines.length} lines to docs/recording/transcript.jsonl`);
