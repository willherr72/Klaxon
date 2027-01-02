import type { AgentScope } from "./agentScopes";
import { serverRoutes } from "./oauthServerConfig";

// Self-contained sign-in and consent pages. No external assets, scripts or
// inline event handlers; the one stylesheet is allowed by a per-response nonce.

export const scopeDescriptions: Record<AgentScope, string> = {
  "tasks:read": "See your tasks, steps, links, projects and workstreams",
  "tasks:write": "Create, edit, complete, reschedule, archive and restore tasks, and edit project workstreams",
  "planning:read": "See a day's planning context: calendar events, time blocks, reminders and planning preferences",
  "planning:preview": "Propose day plans for you to review",
  "planning:apply": "Apply its day plans when your autonomy policy allows",
  "reminders:write": "Read, create, change, snooze and complete reminders",
  "captures:read": "See your inbox captures and your day notes",
  "captures:write": "Add and process inbox captures, and write its own sections in your day notes",
  "activity:read": "See the workspace activity history",
  "captains:reply": "Requires Read planning. See shared Captain questions and choose an offered answer that can resume work in T3. Klaxon cannot verify that you requested the choice.",
  "activity:undo": "Undo task changes made by agents",
  "deadlines:write": "Change any deadline it can reach directly, with no approval in Klaxon. Klaxon cannot tell whether you asked for " +
    "a change: Dot is instructed to use it only for changes you ask for and to send its own suggestions to you for approval",
};

/** Permissions the owner must choose: off unless ticked. */
const optInScopes: readonly string[] = ["deadlines:write", "captains:reply"];

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/gu, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

const styles = `
:root{color-scheme:light dark;--bg:#f6f7fb;--card:#fff;--text:#1d1f27;--muted:#5d6070;--line:#d9dce5;--accent:#3d5afe;--danger:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#14151b;--card:#1e2029;--text:#eceef4;--muted:#a3a7b7;--line:#353846;--accent:#8c9eff;--danger:#f2b8b5}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:30rem;margin:0 auto;padding:2rem 1rem}section{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1.25rem}
h1{font-size:1.35rem;margin:0 0 .75rem}p{margin:.5rem 0}.muted{color:var(--muted);font-size:.9rem}code{overflow-wrap:anywhere}
dl{margin:.75rem 0;display:grid;grid-template-columns:auto 1fr;gap:.25rem .75rem}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
fieldset{border:1px solid var(--line);border-radius:.5rem;margin:1rem 0;padding:.75rem}legend{font-weight:600;padding:0 .25rem}
label{display:block;margin:.5rem 0}.choice{display:flex;gap:.5rem;align-items:flex-start}.choice input{margin-top:.3rem}
input[type=text],input[type=password]{display:block;width:100%;min-height:44px;margin-top:.25rem;padding:.5rem;font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:.4rem}
.actions{display:flex;flex-wrap:wrap;gap:.75rem;margin-top:1rem}button{min-height:44px;padding:.5rem 1.1rem;font:inherit;border-radius:.4rem;border:1px solid var(--line);background:var(--card);color:var(--text);cursor:pointer}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}@media (prefers-color-scheme:dark){button.primary{color:#000}}
.alert{color:var(--danger);font-weight:600}:focus-visible{outline:3px solid var(--accent);outline-offset:2px}`;

export type PageContext = { nonce: string; formTarget?: string };

function page(title: string, body: string, context: PageContext, head = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `${head}<title>${escapeHtml(title)}</title><style nonce="${context.nonce}">${styles}</style></head>` +
    `<body><main><section>${body}</section></main></body></html>`;
}

export type ClientView = { clientName: string; registeredAt: number; redirectUri: string; scopes: string[] };
type FormView = ClientView & { handle: string; request: string };

export function registeredAgo(registeredAt: number, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - registeredAt) / 60_000);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  return `${Math.floor(hours / 24)} days ago`;
}

function clientDetails(view: ClientView) {
  const host = new URL(view.redirectUri).host;
  return `<p><strong>${escapeHtml(view.clientName)}</strong> wants to connect to your Klaxon planner.</p>` +
    `<dl><dt>Returns to</dt><dd><code>${escapeHtml(host)}</code></dd>` +
    `<dt>Registered</dt><dd>${registeredAgo(view.registeredAt)}</dd></dl>` +
    `<p class="muted">The app chose its own name. Continue only if you opened a connection window in Klaxon Settings, ` +
    `started this connection yourself just now, and recognize the return address. If it was registered before you started, choose Cancel.</p>`;
}

function hidden(view: FormView) {
  return `<input type="hidden" name="handle" value="${escapeHtml(view.handle)}">` +
    `<input type="hidden" name="request" value="${escapeHtml(view.request)}">`;
}

function scopeList(scopes: string[]) {
  return `<ul>${scopes.map(scope => `<li>${escapeHtml(scopeDescriptions[scope as AgentScope] ?? scope)}</li>`).join("")}</ul>`;
}

export function signInPage(view: FormView & { error?: "credentials" | "throttled" }, context: PageContext) {
  const message = view.error === "credentials" ? "That username and password did not match. Try again."
    : view.error === "throttled" ? "Too many sign-in attempts. Wait a few minutes, then try again." : "";
  return page("Sign in to Klaxon", `<h1>Sign in to Klaxon</h1>` + clientDetails(view) +
    `<p>It is asking to:</p>` + scopeList(view.scopes) +
    (message ? `<p class="alert" role="alert">${message}</p>` : "") +
    `<form method="post" action="${serverRoutes.authorize}">` + hidden(view) +
    `<label for="username">Klaxon username</label><input id="username" name="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="200" required autofocus>` +
    `<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" maxlength="200" required>` +
    `<div class="actions"><button class="primary" type="submit" name="action" value="signin">Sign in</button>` +
    `<button type="submit" name="action" value="deny" formnovalidate>Cancel</button></div></form>`, context);
}

export function consentPage(view: FormView & { workspaces: { publicId: string; name: string }[] }, context: PageContext) {
  const workspaces = view.workspaces.map((workspace, index) =>
    `<label class="choice"><input type="radio" name="workspace" value="${escapeHtml(workspace.publicId)}"${index === 0 ? " checked" : ""} required>` +
    `<span>${escapeHtml(workspace.name)}</span></label>`).join("");
  const scopes = view.scopes.map(scope =>
    `<label class="choice"><input type="checkbox" name="scope" value="${escapeHtml(scope)}"${optInScopes.includes(scope) ? "" : " checked"}>` +
    `<span>${escapeHtml(scopeDescriptions[scope as AgentScope] ?? scope)} <code class="muted">${escapeHtml(scope)}</code></span></label>`).join("");
  const body = view.workspaces.length
    ? `<fieldset><legend>Workspace</legend>${workspaces}</fieldset>` +
      `<fieldset><legend>Allow it to</legend>${scopes}<p class="muted">Clear any permission you do not want to grant. At least one is required.</p></fieldset>` +
      `<p class="muted">Access lasts up to six months. Revoke it any time in Klaxon Settings under Agent credentials. ` +
      `Allowing access closes your connection window.</p>` +
      `<div class="actions"><button class="primary" type="submit" name="action" value="approve">Allow access</button>` +
      `<button type="submit" name="action" value="deny" formnovalidate>Deny</button></div>`
    : `<p class="alert" role="alert">You do not own a workspace this app can connect to.</p>` +
      `<div class="actions"><button type="submit" name="action" value="deny">Return to the app</button></div>`;
  return page("Allow access to Klaxon", `<h1>Allow access to Klaxon</h1>` + clientDetails(view) +
    `<form method="post" action="${serverRoutes.authorize}">` + hidden(view) +
    body + `</form>`, context);
}

export function errorPage(title: string, message: string, context: PageContext) {
  return page(title, `<h1>${escapeHtml(title)}</h1><p role="alert">${escapeHtml(message)}</p>` +
    `<p class="muted">Close this window and start the connection again from the app.</p>`, context);
}

/**
 * Hands the answer back through a page instead of a redirect. Google's relay redirects onward to another Google
 * origin, and Chrome checks every hop of a form post's redirects against `form-action`, so a 303 from the consent form
 * would be blocked there. A refresh is not a form submission.
 */
export function returnPage(target: string, context: PageContext) {
  const href = escapeHtml(target);
  return page("Returning to the app", `<h1>Returning to the app…</h1><p><a href="${href}">Continue</a> if nothing happens.</p>`,
    context, `<meta http-equiv="refresh" content="0;url=${href}">`);
}
