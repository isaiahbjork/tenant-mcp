import { SCOPE_TEXT, type Role, type Scope } from "../app/policy.ts";

/** The sign-in and consent pages. Server-rendered, no JavaScript, every value escaped. */

export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function hidden(fields: Record<string, string>): string {
  return Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
}

const STYLE = `
:root{--bg:#f4f5f2;--card:#fff;--ink:#1d2321;--muted:#5d6763;--line:#dfe3df;--accent:#1f6f54;--accent-ink:#fff;--warn:#8a4b0f;--warn-bg:#fdf3e7}
@media (prefers-color-scheme:dark){:root{--bg:#121614;--card:#1b201e;--ink:#e8ece9;--muted:#9aa39f;--line:#2c3330;--accent:#3fa37e;--accent-ink:#0d1210;--warn:#f0b36b;--warn-bg:#2a2116}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:440px;margin:48px auto;padding:0 16px}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;letter-spacing:-.01em;margin-bottom:18px}
.brand svg{flex:none}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;line-height:1.3;margin:0 0 6px;letter-spacing:-.01em}
p{margin:0 0 14px}
a{color:var(--accent)}
.muted{color:var(--muted)}
.small{font-size:13px}
label.field{display:block;font-weight:600;font-size:13px;margin:14px 0 6px}
input[type=email],input[type=password]{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);font:inherit}
.btns{display:flex;gap:10px;margin-top:20px}
button{flex:1;padding:10px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);font:inherit;font-weight:600;cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.who{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);margin:16px 0}
.scopes{list-style:none;padding:0;margin:8px 0 0}
.scopes li{display:flex;gap:10px;padding:9px 0;border-bottom:1px solid var(--line)}
.scopes li:last-child{border-bottom:0}
.scopes input{margin-top:4px}
.scopes code{font-size:12px;color:var(--muted)}
.scopes .off{color:var(--muted)}
.fence{background:var(--bg);border-radius:8px;padding:10px 12px;margin:16px 0 0;font-size:13px}
.warn{background:var(--warn-bg);color:var(--warn);border-radius:8px;padding:10px 12px;font-size:13px;margin:0 0 14px}
.orgs{list-style:none;padding:0;margin:12px 0 0}
.orgs li{border:1px solid var(--line);border-radius:8px;margin-bottom:8px}
.orgs label{display:flex;gap:10px;padding:12px;cursor:pointer}
.orgs .disabled label{cursor:not-allowed;color:var(--muted)}
.hint{margin-top:18px;font-size:13px;color:var(--muted)}
.hint code{font-size:12px}
footer{margin-top:14px;font-size:12px;color:var(--muted);word-break:break-all}
`;

const LOGO = `<svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><rect width="26" height="26" rx="6" fill="var(--accent)"/><path d="M8 7.5h10M8 12.5h10M8 17.5h6" stroke="var(--accent-ink)" stroke-width="2" stroke-linecap="round"/></svg>`;

export function layout(title: string, body: string, footer = "", wide = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Work Orders</title><meta name="referrer" content="same-origin"><style>${STYLE}${wide ? WIDE : ""}</style></head>
<body><main${wide ? ' class="wide"' : ""}><div class="brand">${LOGO}<span>Work Orders</span></div>${wide ? body : `<div class="card">${body}</div>`}${footer ? `<footer>${footer}</footer>` : ""}</main></body></html>`;
}

const WIDE = `
main.wide{max-width:860px}
main.wide .card{margin-bottom:16px}
h2{font-size:16px;margin:0 0 4px}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.pill{display:inline-block;font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;background:var(--bg)}
.pill.on{color:var(--accent)}
.pill.off{color:var(--warn);background:var(--warn-bg)}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:10px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:12px}
td code{font-size:12px}
.scroll{overflow-x:auto}
form.inline{display:inline}
form.inline button{flex:none;padding:5px 10px;font-size:13px}
.outcome-ok{color:var(--accent)}
.outcome-no{color:var(--warn)}
`;

export function loginPage(opts: {
  returnTo: string;
  clientName: string | undefined;
  error?: string | undefined;
  email?: string | undefined;
  hints: Array<{ email: string; name: string; orgs: string }> | undefined;
}): string {
  const hints = opts.hints?.length
    ? `<div class="hint">Sample accounts, password <code>sample-password</code>:<br>${opts.hints
        .map((h) => `<code>${esc(h.email)}</code> ${esc(h.name)}, ${esc(h.orgs)}`)
        .join("<br>")}</div>`
    : "";
  return layout(
    "Sign in",
    `<h1>Sign in</h1>
<p class="muted">${opts.clientName ? `to connect <strong>${esc(opts.clientName)}</strong> to your account` : "to your account"}</p>
${opts.error ? `<div class="warn">${esc(opts.error)}</div>` : ""}
<form method="post" action="/login">${hidden({ return_to: opts.returnTo })}
<label class="field" for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required value="${esc(opts.email)}">
<label class="field" for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="btns"><button class="primary" type="submit">Sign in</button></div></form>${hints}`,
  );
}

export interface OrgChoice {
  id: string;
  name: string;
  role: Role;
  enabled: boolean;
}

export function chooseOrgPage(opts: {
  params: Record<string, string>;
  clientName: string;
  userName: string;
  orgs: OrgChoice[];
}): string {
  const items = opts.orgs
    .map(
      (o) => `<li class="${o.enabled ? "" : "disabled"}"><label>
<input type="radio" name="org" value="${esc(o.id)}" ${o.enabled ? "" : "disabled"} required>
<span><strong>${esc(o.name)}</strong><br><span class="small muted">${esc(o.role)}${o.enabled ? "" : " · AI access switched off by the owner"}</span></span></label></li>`,
    )
    .join("");
  return layout(
    "Choose an organization",
    `<h1>Which organization?</h1>
<p class="muted">${esc(opts.userName)}, you belong to ${opts.orgs.length}. <strong>${esc(opts.clientName)}</strong> gets access to one; connect again for another.</p>
<form method="get" action="/authorize">${hidden(opts.params)}<ul class="orgs">${items}</ul>
<div class="btns"><button class="primary" type="submit">Continue</button></div></form>`,
  );
}

export function consentPage(opts: {
  params: Record<string, string>;
  csrf: string;
  client: {
    name: string;
    verifiedHost: string | undefined;
    source: "preregistered" | "metadata_document" | "dcr";
  };
  user: { name: string; email: string };
  org: { name: string; role: Role };
  otherOrgs: number;
  requested: Scope[];
  allowed: readonly Scope[];
  redirectUri: string;
  accessMinutes: number;
  refreshDays: number;
}): string {
  const scopes = opts.requested
    .map((s) => {
      const ok = opts.allowed.includes(s);
      return `<li${ok ? "" : ' class="off"'}><input type="checkbox" name="scope_${esc(s)}" id="s-${esc(s)}" ${ok ? "checked" : "disabled"}>
<label for="s-${esc(s)}">${esc(SCOPE_TEXT[s])}<br><code>${esc(s)}</code>${ok ? "" : ` <span class="small">· a ${esc(opts.org.role)} can't grant this</span>`}</label></li>`;
    })
    .join("");
  // Where the client's name comes from: its own published document, this app's operators, or the client
  // itself (DCR), which nobody vouches for.
  const vouched =
    opts.client.source === "metadata_document"
      ? `<p class="small muted">Client details published at <strong>${esc(opts.client.verifiedHost)}</strong>.</p>`
      : opts.client.source === "preregistered"
        ? `<p class="small muted">A client registered by Work Orders' administrators.</p>`
        : `<div class="warn">This app registered itself. Its name isn't verified, so connect it only if you started this.</div>`;
  const change = opts.otherOrgs
    ? ` · <a href="/authorize?${new URLSearchParams(opts.params)}&amp;choose=1">change</a>`
    : "";
  return layout(
    "Allow access",
    `<h1>${esc(opts.client.name)} wants to use your Work Orders account</h1>${vouched}
<div class="who"><span><strong>${esc(opts.org.name)}</strong>${change}<br><span class="small muted">${esc(opts.user.name)} · ${esc(opts.org.role)}</span></span></div>
<p><strong>It will be able to:</strong></p>
<form method="post" action="/authorize">${hidden({ ...opts.params, csrf: opts.csrf })}
<ul class="scopes">${scopes}</ul>
<div class="fence">Only <strong>${esc(opts.org.name)}</strong>${opts.otherOrgs ? `, not your other organization${opts.otherOrgs > 1 ? "s" : ""}` : ""}. Tokens last ${opts.accessMinutes} minutes and renew for up to ${opts.refreshDays} days; your organization's owner can switch AI access off at any time.</div>
<div class="btns"><button type="submit" name="decision" value="deny">Cancel</button><button class="primary" type="submit" name="decision" value="allow">Allow</button></div></form>`,
    `Returns you to ${esc(opts.redirectUri)}`,
  );
}

export function errorPage(title: string, message: string): string {
  return layout(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>`);
}
