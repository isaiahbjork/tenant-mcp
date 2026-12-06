/** What the Pages builders share: escaping, a little inline Markdown, link-card tags and the base styles. */

export const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export const inline = (s: string) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/(^|\s)_(.+?)_(\s|$)/g, "$1<em>$2</em>$3");

export const SITE_URL = "https://isaiahbjork.github.io/tenant-mcp/";

/** Title, description and the link-card tags (Open Graph, Twitter) for one page. `path` is relative to the site root. */
export function head(o: { title: string; description: string; path: string }): string {
  return [
    `<title>${esc(o.title)}</title>`,
    `<meta name="description" content="${esc(o.description)}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="tenant-mcp">',
    `<meta property="og:title" content="${esc(o.title)}">`,
    `<meta property="og:description" content="${esc(o.description)}">`,
    `<meta property="og:url" content="${SITE_URL}${o.path}">`,
    `<meta property="og:image" content="${SITE_URL}og.png">`,
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="Claude Code signed in to a multi-tenant app through OAuth, answering as one person in one organization. Signed Isaiah Bjorklund.">',
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${esc(o.title)}">`,
    `<meta name="twitter:description" content="${esc(o.description)}">`,
    `<meta name="twitter:image" content="${SITE_URL}og.png">`,
  ].join("\n");
}

export const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap" rel="stylesheet">`;

export const BASE_CSS = `:root{--bg:#111;--panel:#151515;--panel2:#0d0d0d;--line:#232323;--line2:#2e2e2e;--text:#ededed;--muted:rgba(237,237,237,.62);--soft:rgba(237,237,237,.42);
--accent:#ec5c13;--good:#22c55e;--bad:#f87171;--warn:#f0b36b;--sans:'Geist',ui-sans-serif,system-ui,sans-serif;--mono:'Geist Mono',ui-monospace,Menlo,monospace}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 var(--sans);-webkit-font-smoothing:antialiased;font-feature-settings:"tnum" 1}
a{color:inherit}
header{max-width:1000px;margin:0 auto;padding:40px 24px 28px;display:flex;flex-wrap:wrap;gap:20px 40px;align-items:flex-end;justify-content:space-between}
.brand{font:500 12px var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--soft)}
h1{font-weight:600;font-size:clamp(28px,4vw,42px);line-height:1.06;letter-spacing:-.035em;margin:10px 0 12px;max-width:720px}
h1 em{font-style:normal;color:var(--accent)}
h2{font-size:20px;letter-spacing:-.02em;margin:40px 0 6px}
.lede{color:var(--muted);max-width:660px;margin:0}
.lede code,.note code{font:13px var(--mono)}
.links{display:flex;gap:10px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;gap:8px;height:38px;padding:0 14px;border-radius:8px;border:1px solid var(--line2);background:var(--panel);text-decoration:none;font-weight:500;font-size:14px}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff6f0}
.btn:hover{border-color:#444}.btn.primary:hover{background:#f07832}
.badge{max-width:1000px;margin:0 auto;padding:0 24px 18px;color:var(--soft);font:12.5px var(--mono)}
.badge b{color:var(--accent);font-weight:500}
.note{color:var(--muted);margin:0 0 14px;max-width:760px}
.table{overflow-x:auto;margin:0 0 18px;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:13.5px}
th{font:500 11.5px var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--soft);text-align:left;padding:10px 12px;border-bottom:1px solid var(--line);white-space:nowrap;background:var(--panel2)}
td{padding:9px 12px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
td code{font:12.5px var(--mono);color:var(--muted)}
.r{text-align:right}td.r{font-family:var(--mono);font-size:13px}
.ok{color:var(--good)}.no{color:var(--warn)}
main{max-width:1000px;margin:0 auto;padding:0 24px 56px}
footer{max-width:1000px;margin:0 auto;padding:0 24px 48px;color:var(--soft);font-size:13px}
@media (max-width:520px){header,.badge,footer,main{padding-left:16px;padding-right:16px}}`;
