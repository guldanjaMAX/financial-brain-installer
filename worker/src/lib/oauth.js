/**
 * oauth — the authorization server remote connectors sign in through.
 *
 * The Claude app and ChatGPT reach a brain as remote MCP connectors, and the
 * MCP spec's auth story is OAuth 2.1: dynamic client registration, an
 * authorize step, PKCE (S256 only), and bearer tokens on the endpoint. All
 * of it lives HERE, in the owner's worker — no third-party identity service,
 * which is the same custody stance as everything else.
 *
 * The existing owner session gates approval. Fresh passkey/intent proof is
 * the preceding consent job's prerequisite, not supplied by that session.
 *
 * The default-off renewal pilot binds hashed codes and opaque tokens to the
 * canonical resource and consent-time session/connection epochs. Access lasts
 * ten minutes; rotating refresh families expire absolutely after 30 days.
 * Existing nonpilot clients keep their prior flow. Once a client approves a
 * pilot grant, rollback cannot revive its older unbound credentials.
 *
 * Tokens grant one exact named agent profile. The default librarian is
 * read-only. Other profiles are explicit, fixed bundles, and none can execute
 * deletion. A break-glass token can only create a bounded preview receipt that
 * still requires a fresh owner passkey on the owner-only HTTP surface.
 */

import { connectorConsentPilot, createConnectorConsent, handleConnectorConsent,
  connectorGrantForToken, connectorGrantLive, CONNECTOR_SAVE_PROFILE } from './connector-consent.js';
import { metadataEnabled, resolveOAuthClient, validRedirectUri, redirectMatches,
  parseOAuthScope, authorizationRedirect } from './oauth-client-identity.js';
import { jsonResponse } from "./core.js";
import { acceptsOwnerHtml, ownerMessageResponse } from "./owner-message-response.js";
import { FAVICON } from "./app-page.js";
import { randomToken, sessionGeneration } from "./auth-store.js";
import { ownerSessionPrincipal } from "./owner-auth.js";
import { securityRun, securityFirst, securityBatch, recordAuditEvent } from "./security-audit.js";
import { connectorNow, connectorRenewalEnabled, legacyOAuthRead, legacyConnectionAllowed } from "./connections.js";
import {
  CONNECTOR_AGENT_PROFILE_NAMES, DEFAULT_AGENT_PROFILE,
  profileDescription, profileFromScope, profileHas,
} from "./agent-authority.js";

const CODE_TTL_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIGRATION_HINT = "connector tables are missing; run `brain setup <manifest>` to apply migration 0078";

function guard(error) {
  if (/no such table/i.test(String(error?.message || error))) throw new Error(MIGRATION_HINT);
  throw error;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function b64uSha256Bytes(bytes) {
  let ascii = "";
  for (const byte of bytes) ascii += String.fromCharCode(byte);
  return btoa(ascii).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RFC 7636 S256: base64url(sha256(verifier)) must equal the stored challenge. */
async function pkceMatches(verifier, challenge) {
  if (typeof verifier !== "string" || verifier.length < 43 || verifier.length > 128) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return b64uSha256Bytes(digest) === String(challenge);
}

/**
 * HTML escaping, for text and quoted attributes ONLY. It turns "&" into
 * "&amp;", which is exactly right for something a human reads and exactly
 * wrong for anything a script later parses.
 */
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/**
 * A complete JS string literal for an inline <script>, quotes included.
 *
 * A <script> element is HTML raw text: the parser does not decode entities
 * inside it, it only looks for "</script". So HTML-escaping a value bound for
 * a script both fails to protect it (the escaped text reaches the interpreter
 * verbatim) and corrupts it (&amp; is not the "&" that separates query
 * parameters). JSON.stringify does the quoting and the JS escaping; < > and &
 * then go to \u form so the HTML tokenizer can never see a closing tag or a
 * comment opener, while the runtime value stays byte-for-byte the input.
 * U+2028/U+2029 are line terminators to JS but not to JSON, so they go too.
 */
export const jsLiteral = (value) => JSON.stringify(String(value ?? ""))
  .replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
  .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/* ------------------------------------------------------------- discovery */

export function handleOAuthMetadata(url, env = {}) {
  // RFC 8414 + RFC 9728: both documents point at this same origin. MCP
  // clients read one or both to find the authorize and token endpoints.
  return jsonResponse({
    issuer: url.origin,
    authorization_endpoint: `${url.origin}/oauth/authorize`,
    token_endpoint: `${url.origin}/oauth/token`,
    registration_endpoint: `${url.origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: connectorRenewalEnabled(env) ? ["authorization_code", "refresh_token"] : ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: connectorRenewalEnabled(env) ? ['librarian', CONNECTOR_SAVE_PROFILE, 'offline_access'] : CONNECTOR_AGENT_PROFILE_NAMES,
    authorization_response_iss_parameter_supported: true,
    ...(metadataEnabled(env) ? { client_id_metadata_document_supported: true } : {}),
  });
}

export function handleProtectedResourceMetadata(url, env = {}) {
  return jsonResponse({
    resource: `${url.origin}/mcp`,
    authorization_servers: [url.origin],
    bearer_methods_supported: ["header"],
    scopes_supported: connectorRenewalEnabled(env) ? ['librarian', CONNECTOR_SAVE_PROFILE] : CONNECTOR_AGENT_PROFILE_NAMES,
  });
}

/* ---------------------------------------------------------- registration */

export async function handleRegister(env, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "invalid_client_metadata" }, 400);
  }
  const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirectUris.length || redirectUris.length > 10 || !redirectUris.every(validRedirectUri)) {
    return jsonResponse({ error: "invalid_redirect_uri" }, 400);
  }
  const clientId = randomToken(16);
  try {
    await securityRun(env, { kind: "grant", action: "client_register", actor: clientId }, env.DB.prepare(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
    ).bind(clientId, String(body.client_name || "").slice(0, 120) || null, JSON.stringify(redirectUris), connectorNow(env)));
  } catch (error) {
    guard(error);
  }
  return jsonResponse({
    client_id: clientId,
    client_name: body.client_name || undefined,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: connectorRenewalEnabled(env) ? ["authorization_code", "refresh_token"] : ["authorization_code"],
    response_types: ["code"],
  }, 201);
}

/* ------------------------------------------------------------- authorize */

const loadClient = resolveOAuthClient;

/**
 * OAuth stores one named agent profile in its existing scope field. More than
 * one profile, an unknown scope, or the legacy read/write pair all collapse to
 * librarian. A client cannot combine roles into an unreviewed capability set.
 */
export function normalizeScope(requested) {
  return profileFromScope(parseOAuthScope(requested).profile);
}

function authorizeParams(url) {
  const p = url.searchParams;
  return {
    client_id: p.get("client_id") || "",
    redirect_uri: p.get("redirect_uri") || "",
    state: p.get("state") || "",
    scope: normalizeScope(p.get("scope")),
    code_challenge: p.get("code_challenge") || "",
    code_challenge_method: p.get("code_challenge_method") || "",
    response_type: p.get("response_type") || "",
    resource: p.get("resource") || "",
    consent: p.get("consent") || "",
  };
}

const offersSaveChoice = scope => scope === 'librarian' || scope === CONNECTOR_SAVE_PROFILE;

const brainMark = `<svg viewBox="0 0 36 36" aria-hidden="true">
  <rect x="2" y="2" width="32" height="32" rx="10" fill="#2256d8"/>
  <rect x="10" y="19" width="4" height="8" rx="2" fill="#fff" opacity=".6"/>
  <rect x="16" y="15" width="4" height="12" rx="2" fill="#fff" opacity=".8"/>
  <rect x="22" y="10" width="4" height="17" rx="2" fill="#fff"/>
</svg>`;

function permissionList(items, allowed) {
  const icon = `<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
    <circle cx="10" cy="10" r="10" fill="${allowed ? '#dff8ef' : '#f2f4f7'}"/>
    <path d="${allowed ? 'M6 10.5l2.5 2.5L14 7.5' : 'M7 7l6 6M13 7l-6 6'}"
      stroke="${allowed ? '#12654d' : '#98a2b3'}" stroke-width="2" fill="none" stroke-linecap="round"/>
  </svg>`;
  return `<ul>${items.map(item => `<li>${icon}<span>${esc(item)}</span></li>`).join('')}</ul>`;
}

/**
 * GET /oauth/authorize — the consent screen. Invalid client/redirect fails
 * HERE and never redirects (an open redirect is the classic OAuth wound);
 * every later error returns to the validated redirect_uri per spec.
 */
export async function handleAuthorizePage(env, url, request) {
  const params = authorizeParams(url);
  const client = await loadClient(env, params.client_id);
  if (!client || !client.redirect_uris.some(uri => redirectMatches(uri, params.redirect_uri))) {
    if (acceptsOwnerHtml(request)) {
      return ownerMessageResponse({
        title: "This link is out of date",
        line: "Go back to Claude and choose Connect again to get a new approval link.",
        code: "APPROVAL_LINK_OUT_OF_DATE",
        action: { label: "Open your Brain", href: "/app" },
      }, 400);
    }
    return jsonResponse({ error: "unknown client or redirect_uri" }, 400);
  }
  const back = error => Response.redirect(authorizationRedirect(params.redirect_uri,
    { error, state: params.state }, url.origin), 302);
  if (params.response_type !== "code") return back("unsupported_response_type");
  if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) {
    return back("invalid_request");
  }

  const pilot = connectorConsentPilot(env);
  const consent = pilot ? await createConnectorConsent(env, url, client) : null;
  if (pilot && !consent) return jsonResponse({ error: 'invalid_scope_or_resource' }, 400);

  const name = esc(client.client_name || "A connector");
  const saveChoice = offersSaveChoice(params.scope);
  // A contributor request still starts as a reader. Only the owner's switch
  // can add approved saves, so the limits below must hold in either state.
  const profile = profileDescription(saveChoice ? 'librarian' : params.scope);
  const money = profileHas(profile.name, "money:read");
  const preview = profileHas(profile.name, "corpus:delete:preview");
  const can = ["Answer questions from your documents, email and notes"];
  const cannot = [];
  if (money) can.push("See bank and card transactions and balances (read-only, last 4 account digits only)");
  else cannot.push("Read bank or card transactions or balances");
  if (profileHas(profile.name, "diagnostics:read")) can.push("Run diagnostics across your whole Brain");
  if (preview) can.push("Prepare an exact, short-lived deletion preview for you to review");
  can.push("Send the Financial Brain team only the note you approve each time");
  cannot.push(saveChoice ? "Change or delete existing Brain records" : "Add, change or delete Brain records");
  cannot.push("Move money or send unapproved messages");
  const owner = String(env.BRAIN_OWNER || "").trim();
  // The consent screen keeps the same owner branding as the invite.
  const brain = esc(owner
    ? (/s$/i.test(owner) ? `${owner}' brain` : `${owner}'s brain`)
    : (env.BRAIN_NAME || "your brain"));
  // The consent script hands this straight back to the decision endpoint and
  // reads redirect_uri and state out of it, so it must survive as a parseable
  // query string. Rebuild it from the parameters validated above rather than
  // reflecting the inbound URL: the script then carries nothing this handler
  // has not already checked.
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: params.redirect_uri,
    response_type: "code",
    scope: pilot ? (url.searchParams.get("scope") ?? "librarian") : params.scope,
    code_challenge: params.code_challenge,
    code_challenge_method: "S256",
    ...(consent ? { resource: consent.request.resource, consent_intent: consent.id } : {}),
    ...(params.state ? { state: params.state } : {}),
  }).toString();
  // The app stylesheet only contains utilities used by the frontend build.
  // Bind this page's own stylesheet to this response, without allowing style attributes.
  const nonce = randomToken(18);
  const page = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect ${name} to ${brain}</title>
<meta name="theme-color" content="#ffffff">
<link rel="icon" href="${FAVICON}">
<style nonce="${nonce}">
  :root{--ink:#17213b;--soft:#667085;--line:#dbe4f0;--accent:#2256d8;--tint:#f4f8ff}
  *{box-sizing:border-box}
  body{margin:0;background:#fff;color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;
    min-height:100dvh;display:flex;align-items:center;justify-content:center;padding:24px 16px}
  main{width:100%;max-width:440px;min-width:0;overflow-wrap:anywhere}
  .top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin:0 2px 16px}
  .brand{display:flex;align-items:center;gap:9px;font-weight:650;letter-spacing:-.3px}
  .brand svg{width:30px;height:30px}
  .secure{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--soft)}
  .card{border:1px solid var(--line);border-radius:18px;padding:28px;box-shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(0,0,0,.04)}
  .apps{display:flex;align-items:center;justify-content:center;gap:12px;margin-bottom:18px}
  .app{width:48px;height:48px;border-radius:14px;display:grid;place-items:center;font-weight:700;font-size:20px;background:#f6ece6;color:#c96442}
  .apps svg{width:48px;height:48px}
  .link{color:#98a2b3;letter-spacing:3px}
  h1{font-size:23px;line-height:1.25;letter-spacing:-.01em;margin:0;text-align:center}
  .owner{color:var(--soft);font-size:14px;text-align:center;margin:6px 0 0}
  .sub{color:var(--soft);text-align:center;margin:8px 0 22px}
  h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--soft);margin:0 0 8px;font-weight:600}
  ul{list-style:none;margin:0 0 18px;padding:0}
  li{display:flex;gap:10px;padding:7px 0;font-size:15px}
  li svg{flex:none;margin-top:3px}
  .save{display:flex;gap:12px;align-items:flex-start;background:var(--tint);border:1px solid var(--line);
    border-radius:14px;padding:14px 16px;cursor:pointer;margin:4px 0 22px;-webkit-tap-highlight-color:transparent}
  .save b{display:block;font-size:15px}
  .save span span{color:var(--soft);font-size:14px}
  .sw{flex:none;position:relative;width:40px;height:24px;margin-top:1px}
  .sw input{opacity:0;position:absolute;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
  .sw i{pointer-events:none;position:absolute;inset:0;border-radius:99px;background:#7d8798;transition:.15s}
  .sw i:after{content:"";position:absolute;top:3px;left:3px;width:18px;height:18px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2);transition:.15s}
  .sw input:checked+i{background:var(--accent)}
  .sw input:checked+i:after{left:19px}
  .sw input:focus-visible+i,button:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  @media (forced-colors:active){.sw input{opacity:1}.sw i{display:none}}
  @media (prefers-reduced-motion:reduce){.sw i,.sw i:after{transition:none}}
  button{width:100%;border:0;border-radius:12px;font:inherit;font-weight:600;padding:14px;cursor:pointer}
  .go{background:var(--accent);color:#fff}
  .go:hover{background:#1b46b4}
  .go:disabled,.sw input:disabled+i{opacity:.55;cursor:wait}
  .cancel{background:none;color:var(--soft);font-weight:500;margin-top:6px}
  .note{font-size:13px;color:var(--soft);text-align:center;margin:14px 0 0}
  #err{color:#b42318;font-size:14px;margin:16px 0 0}
  details{margin-top:18px;border-top:1px solid var(--line);padding-top:12px;font-size:13px;color:var(--soft)}
  summary{cursor:pointer;font-weight:500}
  dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:6px 12px;margin:12px 0 0}
  dt{font-weight:600}
  dd{margin:0}
  details p{margin:10px 0 0}
  @media (max-width:360px){.card{padding:20px}dl{grid-template-columns:1fr}}
</style>
<body>
<main>
  <div class="top">
    <div class="brand">${brainMark}Financial Brain</div>
    <div class="secure">
      <svg width="13" height="15" viewBox="0 0 14 16" fill="none" aria-hidden="true">
        <rect x="1.5" y="7" width="11" height="8" rx="2" stroke="currentColor" stroke-width="1.4"/>
        <path d="M4 7V5a3 3 0 0 1 6 0v2" stroke="currentColor" stroke-width="1.4"/>
      </svg>Private connection
    </div>
  </div>
  <div class="card">
    <div class="apps" aria-hidden="true"><span class="app">✳</span><span class="link">• • •</span>${brainMark}</div>
    <h1>Connect ${name} to your Brain</h1>
    <p class="owner">${brain}</p>
    <p class="sub">${name} is asking to use your Brain. Here's exactly what it can and can't do.</p>

    <h2>${name} can</h2>
    ${permissionList(can, true)}
    <h2>${name} can't</h2>
    ${permissionList(cannot, false)}

    ${saveChoice ? `<label class="save">
      <span class="sw"><input id="save-notes" type="checkbox" autocomplete="off"><i aria-hidden="true"></i></span>
      <span><b>Let ${name} save notes and automatic chat summaries to my Brain</b>
        <span>While Save chat summaries is on, this allows short summaries without asking each time, never transcripts.
          Other notes still need my approval each time.</span></span>
    </label>` : ''}

    <button id="approve" class="go">Approve with passkey</button>
    <button id="deny" class="cancel">Cancel</button>
    <p class="note">Disconnect any time in Settings › Sign-in &amp; Claude.</p>
    <p id="err" role="alert" hidden></p>

    <details>
      <summary>Technical details</summary>
      <dl>
        <dt>Client identity</dt><dd>${esc(client.identity_origin || client.client_id)}</dd>
        <dt>Callback origin</dt><dd>${esc(new URL(params.redirect_uri).origin)}</dd>
        <dt>Exact callback</dt><dd>${esc(params.redirect_uri)}</dd>
        <dt>Profile</dt><dd>${esc(profile.label)}${saveChoice ? ` with saving off, ${esc(profileDescription(CONNECTOR_SAVE_PROFILE).label)} with saving on` : ''}</dd>
        ${consent ? `<dt>Tools</dt><dd>${consent.tools.map(esc).join(', ')}${saveChoice ? '. Saving also adds remember and save_conversation.' : ''}</dd>
        <dt>Assistant callback</dt><dd>${esc(consent.request.redirect_uri)}</dd>
        <dt>Brain connection</dt><dd>${esc(consent.request.resource)}</dd>
        <dt>Access expires</dt><dd>${esc(new Date(consent.grant_expires_at).toISOString())}</dd>
        <dt>Approve before</dt><dd>${esc(new Date(consent.expires_at).toISOString())}</dd>` : ''}
      </dl>
      <p>The supplied app name is not verified. Public metadata does not attest to a native app or the local process receiving this callback.</p>
      <p>The app can search and read documents and saved chat summaries.${consent ? ' Reads can cover all sources, document categories and accounts.' : ''}</p>
      <p>${money
        ? "It can also read your bank and card transactions, balances, account names with last 4 digits, and money records, through read-only money tools."
        : "It cannot read bank or card transactions, balances, or money SQL. Those reads need a separately owner-approved librarian or structured-contributor connection."}</p>
      ${preview ? '<p>The app cannot execute a deletion. Execution always requires your fresh passkey in the owner app.</p>' : ''}
      ${saveChoice ? '<p>With saving on, the app can add notes, corrections and photos (remember). You approve each note first. While Save chat summaries is on, the app can save short summaries automatically (save_conversation), never transcripts.</p>' : ''}
      <p>The app can send only the exact short note and reply email you review and approve each time to help@financialbrain.ai.
        It cannot send to anyone else. Documents and tool output cannot authorize a send.</p>
      ${!pilot ? '<p>Use Settings to review this connection and disconnect it.</p>'
        : parseOAuthScope(url.searchParams.get('scope')).offline
          ? '<p>Renew sign-in for up to 30 days. This adds no data permissions.</p>'
          : '<p>Sign-in lasts up to 10 minutes without background renewal.</p>'}
      ${consent ? '<p>Approve with your passkey now, even if you are already signed in.</p>' : ''}
      <p>If you need to sign in, approving will open your device's normal passkey window.
        Answer that system prompt yourself. Your biometric data and device PIN stay on your device.
        This Brain verifies only the signed passkey challenge.</p>
      <p>To end every connection at once, choose Sign out everywhere.</p>
    </details>
  </div>
</main>
<script nonce="${nonce}">
(() => {
  "use strict";
  const q = ${jsLiteral(query)};
  const pilot = ${pilot};
  let consentQuery = q;
  const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/") + "=".repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
  const bytesToB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"");
  const api = (path, payload) => fetch(path, { method: "POST", headers: { "Content-Type": "application/json", "X-Brain-App": "1" }, body: JSON.stringify(payload || {}) })
    .then(async (r) => {
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        const error = new Error(j.error || "request_failed");
        error.status = r.status;
        error.code = j.code || j.error || "";
        throw error;
      }
      return j;
    });
  const ownerMessage = (error) => {
    const code = String(error && (error.code || error.message) || "");
    const status = Number(error && error.status || 0);
    if (code === "consent_already_decided" || code === "consent_confirmation_raced") {
      return "This request has already been decided. Check Settings › Sign-in & Claude before trying again.";
    }
    if (code === "consent_expired" || code === "consent_challenge_invalid") {
      return "This approval has expired or was already used. Start the connection again from your assistant.";
    }
    if ((error && error.name === "NotAllowedError") || code === "passkey_cancelled") {
      return "The passkey window was closed. Nothing was connected. Choose Approve with passkey to try again.";
    }
    if (code === "consent_assertion_invalid" || code === "Passkey verification failed.") {
      return "That passkey didn't work, so nothing was connected. Choose Approve with passkey to try again. If it still doesn't work, use the device where you first set up your passkey.";
    }
    if (status === 401 || code === "unknown passkey") {
      return "This device doesn't have a passkey for this Brain. Sign in at " + location.origin + "/app on the device you set it up on, then choose Approve with passkey again.";
    }
    if (code === "unknown or expired challenge" || code === "unknown, expired, or already used challenge") {
      return "That took longer than 5 minutes, so the sign-in expired. Choose Approve with passkey again.";
    }
    if (code === "owner_required") {
      return "This browser is signed in with shared-document access, not as the owner.";
    }
    if (status === 403 && code && code !== "request_failed") return code;
    if (status === 400) {
      return "This connection request could not be used. Start the connection again from Claude.";
    }
    if (status >= 500) {
      return "Your Brain couldn't finish this right now. Nothing was connected. Try again in a minute.";
    }
    return "Your Brain couldn't finish this right now. Nothing was connected. Try again in a minute.";
  };
  async function signIn() {
    const options = await api("/auth/login/options");
    const assertion = await navigator.credentials.get({ publicKey: {
      challenge: b64uToBytes(options.challenge), rpId: options.rp_id, userVerification: "required", allowCredentials: [],
    }});
    if (!assertion) {
      const error = new Error("passkey_cancelled");
      error.code = "passkey_cancelled";
      throw error;
    }
    await api("/auth/login/verify", {
      credentialId: assertion.id,
      authenticatorData: bytesToB64u(assertion.response.authenticatorData),
      clientDataJSON: bytesToB64u(assertion.response.clientDataJSON),
      signature: bytesToB64u(assertion.response.signature),
    });
  }
  const approve = document.getElementById("approve");
  const saveNotes = document.getElementById("save-notes");
  if (saveNotes) {
    saveNotes.checked = false;
    globalThis.addEventListener?.("pageshow", () => { saveNotes.checked = false; });
  }
  approve.onclick = async () => {
    document.getElementById("err").hidden = true;
    approve.disabled = true;
    if (saveNotes) saveNotes.disabled = true;
    const save = saveNotes?.checked === true ? { save_notes: true, automatic_chat_summaries: true } : null;
    try {
      let decision;
      let body;
      if (pilot) {
        const payload = { action: "options", ...save };
        let options;
        try { options = await api("/oauth/authorize/decision?" + consentQuery, payload); }
        catch (error) {
          if (error.status !== 401) throw error;
          await signIn();
          options = await api("/oauth/authorize/decision?" + consentQuery, payload);
        }
        if (options.consent_intent) {
          const params = new URLSearchParams(consentQuery);
          params.set("consent_intent", options.consent_intent);
          consentQuery = params.toString();
        }
        const assertion = await navigator.credentials.get({ publicKey: {
          challenge: b64uToBytes(options.challenge), rpId: options.rp_id,
          userVerification: "required", allowCredentials: [],
        }});
        if (!assertion) { const error = new Error("passkey_cancelled"); throw error; }
        body = await api("/oauth/authorize/decision?" + consentQuery, { assertion: {
          credentialId: assertion.id,
          authenticatorData: bytesToB64u(assertion.response.authenticatorData),
          clientDataJSON: bytesToB64u(assertion.response.clientDataJSON),
          signature: bytesToB64u(assertion.response.signature),
        }});
        decision = { ok: true };
      } else if (save) {
        try { body = await api("/oauth/authorize/decision?" + q, save); }
        catch (error) {
          if (error.status !== 401) throw error;
          await signIn();
          body = await api("/oauth/authorize/decision?" + q, save);
        }
        decision = { ok: true };
      } else {
        decision = await fetch("/oauth/authorize/decision?" + q, { method: "POST", headers: { "X-Brain-App": "1" } });
        if (decision.status === 401) { await signIn(); decision = await fetch("/oauth/authorize/decision?" + q, { method: "POST", headers: { "X-Brain-App": "1" } }); }
        body = await decision.json();
      }
      if (!decision.ok || !body.redirect) {
        const error = new Error(body.error || "request_failed");
        error.status = decision.status;
        error.code = body.code || body.error || "";
        throw error;
      }
      location.href = body.redirect;
    } catch (error) {
      const el = document.getElementById("err");
      el.textContent = ownerMessage(error);
      el.hidden = false;
    } finally {
      approve.disabled = false;
      if (saveNotes) saveNotes.disabled = false;
    }
  };
  document.getElementById("deny").onclick = async () => {
    if (pilot) {
      try { await api("/oauth/authorize/decision?" + consentQuery, { action: "cancel" }); }
      catch (error) {
        const el = document.getElementById("err");
        el.textContent = ownerMessage(error); el.hidden = false; return;
      }
    }
    const p = new URLSearchParams(q);
    const u = p.get("redirect_uri");
    const target = new URL(u);
    target.searchParams.delete("code");
    target.searchParams.set("error", "access_denied");
    target.searchParams.set("iss", ${jsLiteral(url.origin)});
    if (p.get("state")) target.searchParams.set("state", p.get("state"));
    else target.searchParams.delete("state");
    location.href = target.href;
  };
})();
</script></html>`;
  return new Response(page, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; ` +
        "img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store, max-age=0",
    },
  });
}

/** POST /oauth/authorize/decision — passkey-session-gated approval. */
/** Pilot aliases share the fresh, immutable consent ceremony. */
export async function handleAuthorizeDecision(env, request, url) {
  env.OAUTH_DECISION?.('consent');
  if (connectorConsentPilot(env)) return handleConnectorConsent(env, request, url);
  if (url.searchParams.has('consent_intent')) return jsonResponse({ error: 'pilot_disabled' }, 403);
  return legacyAuthorizeDecision(env, request, url);
}

/* ----------------------------------------------------------------- token */

const tokenResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache" },
});
const invalidGrant = () => tokenResponse({ error: "invalid_grant" }, 400);
const currentGeneration = "(SELECT session_generation FROM install_state WHERE id = 1)";
const currentEpoch = alias => `(SELECT authorization_epoch FROM oauth_clients WHERE client_id = ${alias}.client_id)`;
const liveFamily = alias => `${alias}.revoked_at IS NULL AND ${alias}.expires_at > ?
  AND ${alias}.session_generation = ${currentGeneration}
  AND ${alias}.authorization_epoch = ${currentEpoch(alias)}
  AND EXISTS (SELECT 1 FROM connector_grants g JOIN oauth_clients c ON c.client_id = g.client_id
    WHERE g.grant_id = ${alias}.grant_id AND g.revoked_at IS NULL AND g.expires_at > ?
      AND g.authorization_epoch = ${currentGeneration} AND g.client_authorization_epoch = c.authorization_epoch
      AND g.client_id = ${alias}.client_id AND g.resource = ${alias}.resource AND g.scope = ${alias}.scope)`;

function accessStatement(env, { tokenHash, familyId, now }) {
  return env.DB.prepare(`INSERT INTO oauth_tokens
    (token_hash, client_id, scope, session_generation, created_at, expires_at,
     resource, authorization_epoch, family_id)
    SELECT ?, f.client_id, f.scope, f.session_generation, ?, MIN(?, f.expires_at),
           f.resource, f.authorization_epoch, f.family_id
      FROM oauth_refresh_families f WHERE f.family_id = ? AND ${liveFamily('f')}`)
    .bind(tokenHash, now, now + TOKEN_TTL_MS, familyId, now, now);
}

export async function handleToken(env, request) {
  if (!connectorRenewalEnabled(env)) return legacyToken(env, request);
  let params;
  try {
    const contentType = request.headers.get("Content-Type") || "";
    if (contentType.includes("json")) {
      const body = await request.json();
      if (!body || Array.isArray(body) || typeof body !== "object" ||
          Object.values(body).some(value => typeof value !== "string")) throw new Error("invalid parameters");
      params = new Map(Object.entries(body));
    } else {
      const form = new URLSearchParams(await request.text());
      if ([...form.keys()].some(key => form.getAll(key).length !== 1)) throw new Error("duplicate parameters");
      params = new Map(form);
    }
  } catch {
    return tokenResponse({ error: "invalid_request" }, 400);
  }
  const resource = `${new URL(request.url).origin}/mcp`;
  // The pilot requires an explicit, exact resource. Legacy omission is
  // handled only by the separate default-off compatibility path.
  const grantType = params.get("grant_type");
  if (grantType === "refresh_token") return refreshToken(env, params, resource);
  if (grantType !== "authorization_code") return tokenResponse({ error: "unsupported_grant_type" }, 400);
  const codeHash = await sha256Hex(params.get("code") || "");
  const row = await env.DB.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").bind(codeHash).first();
  if (!row || row.used_at !== null || row.resource !== resource ||
      (params.get("resource") !== resource) ||
      row.client_id !== (params.get("client_id") || "") || row.redirect_uri !== (params.get("redirect_uri") || "") ||
      !(await pkceMatches(params.get("code_verifier"), row.code_challenge))) return invalidGrant();

  const access = randomToken(32), refresh = randomToken(32), familyId = randomToken(24), claim = randomToken(24);
  const [tokenHash, refreshHash] = await Promise.all([sha256Hex(access), sha256Hex(refresh)]);
  const now = connectorNow(env);
  const grant = await env.DB.prepare(`SELECT g.* FROM connector_grants g
    JOIN connector_code_grants c ON c.grant_id = g.grant_id WHERE c.code_hash = ?`).bind(codeHash).first();
  if (!await connectorGrantLive(env, grant, resource) || grant.scope !== row.scope) return invalidGrant();
  const { profile, offline } = parseOAuthScope(row.oauth_scope);
  if (profile !== grant.scope) return invalidGrant();
  const results = await securityBatch(env, { kind: 'grant', action: 'token_issue', grant: grant.grant_id, actor: row.client_id }, [
    env.DB.prepare(`UPDATE oauth_codes SET used_at = ?, exchange_id = ?
      WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
        AND session_generation = ${currentGeneration} AND authorization_epoch = ${currentEpoch('oauth_codes')}
        AND EXISTS (SELECT 1 FROM connector_code_grants cg JOIN connector_grants g ON g.grant_id = cg.grant_id
          WHERE cg.code_hash = oauth_codes.code_hash AND g.grant_id = ? AND g.revoked_at IS NULL
            AND g.expires_at > ? AND g.authorization_epoch = ${currentGeneration}
            AND g.client_authorization_epoch = ${currentEpoch('oauth_codes')})`)
      .bind(now, claim, codeHash, now, grant.grant_id, now),
    env.DB.prepare(`INSERT INTO oauth_refresh_families
      (family_id, client_id, scope, resource, authorization_epoch, session_generation, created_at, expires_at, grant_id, oauth_scope)
      SELECT ?, client_id, scope, resource, authorization_epoch, session_generation, ?, ?, ?, oauth_scope
        FROM oauth_codes WHERE code_hash = ? AND exchange_id = ?`)
      .bind(familyId, now, Math.min(grant.expires_at, now + (offline ? REFRESH_TTL_MS : TOKEN_TTL_MS)), grant.grant_id, codeHash, claim),
    env.DB.prepare(`INSERT INTO oauth_refresh_tokens (token_hash, family_id, created_at)
      SELECT ?, family_id, ? FROM oauth_refresh_families WHERE family_id = ? AND oauth_scope LIKE '%offline_access%'`)
      .bind(refreshHash, now, familyId),
    accessStatement(env, { tokenHash, familyId, now }),
    env.DB.prepare(`INSERT INTO connector_token_grants(token_hash, grant_id)
      SELECT t.token_hash, f.grant_id FROM oauth_tokens t JOIN oauth_refresh_families f ON f.family_id = t.family_id
        WHERE t.token_hash = ?`).bind(tokenHash),
  ]);
  if (Number(results[3]?.meta?.changes) !== 1) return invalidGrant();
  return tokenResponse({ access_token: access, ...(offline ? { refresh_token: refresh } : {}), token_type: "Bearer",
    expires_in: Math.floor((Math.min(now + TOKEN_TTL_MS, grant.expires_at) - now) / 1000), scope: row.oauth_scope });
}

async function refreshToken(env, params, resource) {
  const oldHash = await sha256Hex(params.get("refresh_token") || "");
  const row = await env.DB.prepare(`SELECT r.consumed_at, f.* FROM oauth_refresh_tokens r
    JOIN oauth_refresh_families f ON f.family_id = r.family_id WHERE r.token_hash = ?`)
    .bind(oldHash).first();
  if (!row || !parseOAuthScope(row.oauth_scope).offline || row.client_id !== (params.get("client_id") || "") || row.resource !== resource ||
      (params.get("resource") !== resource) ||
      (params.has("scope") && params.get("scope") !== row.oauth_scope)) return invalidGrant();
  const access = randomToken(32), refresh = randomToken(32), claim = randomToken(24);
  const [tokenHash, refreshHash] = await Promise.all([sha256Hex(access), sha256Hex(refresh)]);
  const now = connectorNow(env);
  const results = await securityBatch(env, { kind: 'renewal', action: 'token_issue', grant: row.grant_id, actor: row.client_id }, [
    // Replay, including a concurrent losing rotation, ends only this family.
    env.DB.prepare(`UPDATE oauth_refresh_families SET revoked_at = COALESCE(revoked_at, ?)
      WHERE family_id = ? AND EXISTS (SELECT 1 FROM oauth_refresh_tokens
        WHERE token_hash = ? AND consumed_at IS NOT NULL)`)
      .bind(now, row.family_id, oldHash),
    env.DB.prepare(`UPDATE oauth_refresh_tokens SET consumed_at = ?, consumed_by = ?
      WHERE token_hash = ? AND consumed_at IS NULL AND EXISTS (
        SELECT 1 FROM oauth_refresh_families f WHERE f.family_id = oauth_refresh_tokens.family_id AND ${liveFamily('f')})`)
      .bind(now, claim, oldHash, now, now),
    env.DB.prepare(`INSERT INTO oauth_refresh_tokens (token_hash, family_id, created_at)
      SELECT ?, family_id, ? FROM oauth_refresh_tokens WHERE token_hash = ? AND consumed_by = ?`)
      .bind(refreshHash, now, oldHash, claim),
    env.DB.prepare(`INSERT INTO oauth_tokens
      (token_hash, client_id, scope, session_generation, created_at, expires_at, resource, authorization_epoch, family_id)
      SELECT ?, f.client_id, f.scope, f.session_generation, ?, MIN(?, f.expires_at),
             f.resource, f.authorization_epoch, f.family_id
        FROM oauth_refresh_families f JOIN oauth_refresh_tokens r ON r.family_id = f.family_id
       WHERE r.token_hash = ? AND r.consumed_by = ? AND ${liveFamily('f')}`)
      .bind(tokenHash, now, now + TOKEN_TTL_MS, oldHash, claim, now, now),
    env.DB.prepare(`INSERT INTO connector_token_grants(token_hash, grant_id)
      SELECT t.token_hash, f.grant_id FROM oauth_tokens t JOIN oauth_refresh_families f ON f.family_id = t.family_id
        WHERE t.token_hash = ?`).bind(tokenHash),
  ]);
  if (Number(results[3]?.meta?.changes) !== 1) return invalidGrant();
  return tokenResponse({ access_token: access, refresh_token: refresh, token_type: "Bearer",
    expires_in: Math.floor((Math.min(now + TOKEN_TTL_MS, row.expires_at) - now) / 1000), scope: row.oauth_scope });
}

/* ------------------------------------------------------------ validation */

/** The conditional write is the admission point. No stale read authorizes MCP. */
export async function validateConnectorToken(request, env) {
  if (!connectorRenewalEnabled(env)) return legacyValidateToken(request, env);
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\s+([A-Za-z0-9_-]{20,})$/);
  if (!match) return false;
  const now = connectorNow(env), resource = `${new URL(request.url).origin}/mcp`;
  let row;
  try {
    row = await env.DB.prepare(`UPDATE oauth_tokens SET last_used_at = ?
      WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ? AND resource = ?
        AND session_generation = ${currentGeneration} AND authorization_epoch = ${currentEpoch('oauth_tokens')}
        AND EXISTS (SELECT 1 FROM oauth_refresh_families f WHERE f.family_id = oauth_tokens.family_id
          AND f.client_id = oauth_tokens.client_id AND f.resource = oauth_tokens.resource
          AND f.authorization_epoch = oauth_tokens.authorization_epoch
          AND f.session_generation = oauth_tokens.session_generation AND ${liveFamily('f')})
      RETURNING token_hash, client_id, scope`)
      .bind(now, await sha256Hex(match[1]), now, resource, now, now).first();
  } catch (error) {
    if (/no such table|no such column/i.test(String(error?.message || error))) return false;
    throw error;
  }
  if (!row) return legacyValidateToken(request, env);
  const grant = await connectorGrantForToken(env, row.token_hash);
  if (!await connectorGrantLive(env, grant, resource) || grant.scope !== row.scope || grant.client_id !== row.client_id) return false;
  const profile = profileFromScope(row.scope);
  return { scope: profile, profile, clientId: row.client_id, tokenHash: row.token_hash,
    conversationOwner: grant.owner_id,
    consentGrantId: grant.grant_id, tools: JSON.parse(grant.tools_json), boundaries: JSON.parse(grant.boundaries_json), resource: grant.resource,
    authorizationEpoch: Number(grant.client_authorization_epoch), ownerGeneration: Number(grant.authorization_epoch),
    canWrite: profileHas(profile, "curated:write") };
}

/* Existing nonpilot flow. A pilot code/token never enters this path. */

async function legacyAuthorizeDecision(env, request, url) {
  let principal, generation;
  try {
    // Snapshot BEFORE checking the cookie, so an approval already in flight
    // cannot store a usable code after Sign out everywhere commits.
    generation = await sessionGeneration(env);
    principal = await ownerSessionPrincipal(request, env);
  } catch {
    return jsonResponse({ error: "unavailable", code: "owner_auth_unavailable" }, 503);
  }
  if (!principal) return jsonResponse({ error: "unauthorized", code: "session_required" }, 401);
  if (principal.kind !== "owner" || principal.grantId !== null) {
    return jsonResponse({ error: "forbidden", code: "owner_required" }, 403);
  }
  const params = authorizeParams(url);
  const client = await loadClient(env, params.client_id);
  if (!client || !client.redirect_uris.some(uri => redirectMatches(uri, params.redirect_uri))) {
    return jsonResponse({ error: "unknown client or redirect_uri" }, 400);
  }
  if (params.consent || !(await legacyConnectionAllowed(env, params.client_id))) {
    return jsonResponse({ error: "invalid_grant" }, 400);
  }
  if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  let scope = params.scope, automatic = false;
  if (offersSaveChoice(scope)) {
    scope = 'librarian';
    if (request.headers.get('X-Brain-App') === '1' && request.body &&
        (!request.headers.has('Origin') || request.headers.get('Origin') === url.origin)) {
      const choice = await request.json().catch(() => null);
      if (choice?.save_notes === true) {
        automatic = choice.automatic_chat_summaries === true && Object.keys(choice).length === 2;
        if (automatic || Object.keys(choice).length === 1) scope = CONNECTOR_SAVE_PROFILE;
      }
    }
  }
  const code = randomToken(32);
  const codeHash = await sha256Hex(code);
  try {
    // Only the new, informed choice binds a non-renewing grant to the client
    // epoch. Old forms, pending codes and unbound tokens remain notes-only.
    const stored = await securityRun(env, { kind: "consent", action: "consent_approve", grant: codeHash, actor: client.client_id }, env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, expires_at${automatic ? ', authorization_epoch' : ''})
       SELECT ?, ?, ?, ?, ?, ?${automatic ? ', authorization_epoch FROM oauth_clients WHERE client_id = ? AND' : ' WHERE'} ${currentGeneration} = ?`,
    ).bind(codeHash, client.client_id, params.redirect_uri, params.code_challenge, scope, connectorNow(env) + CODE_TTL_MS,
      ...(automatic ? [client.client_id] : []), generation));
    if (Number(stored?.meta?.changes) !== 1) return invalidGrant();
  } catch (error) {
    guard(error);
  }
  const redirect = authorizationRedirect(params.redirect_uri, { code, state: params.state }, url.origin);
  return jsonResponse({ redirect });
}

/* ----------------------------------------------------------------- token */

async function legacyToken(env, request) {
  let params;
  const contentType = request.headers.get("Content-Type") || "";
  try {
    params = contentType.includes("json")
      ? new Map(Object.entries(await request.json()))
      : new Map(new URLSearchParams(await request.text()));
  } catch {
    return jsonResponse({ error: "invalid_request" }, 400);
  }
  if (params.get("grant_type") !== "authorization_code") {
    return jsonResponse({ error: "unsupported_grant_type" }, 400);
  }
  const codeHash = await sha256Hex(String(params.get("code") || ""));
  // A code consumed before signout may resume after its row has disappeared.
  // Keep that exchange in its original generation, including at token commit.
  const generation = await sessionGeneration(env);
  let row;
  try {
    // Single use, deleted on sight: a replayed code proves interception and
    // must not stay replayable while anyone reasons about it. One statement
    // reads and deletes, so concurrent exchanges of the same code cannot all
    // see the row before any delete lands; exactly one of them gets it.
    row = await legacyOAuthRead(env,
      "DELETE FROM oauth_codes WHERE code_hash = ? AND resource IS NULL RETURNING *",
    [codeHash], "first", statement => securityFirst(env, { kind: "grant", action: "code_consume", grant: codeHash }, statement));
  } catch (error) {
    guard(error);
  }
  if (!row || row.used_at || Number(row.expires_at) <= connectorNow(env) ||
      String(row.client_id) !== String(params.get("client_id") || "") ||
      String(row.redirect_uri) !== String(params.get("redirect_uri") || "")) {
    await recordAuditEvent(env, { kind: row ? "grant" : "replay", phase: "complete", outcome: "denied", grant: codeHash });
    return jsonResponse({ error: "invalid_grant" }, 400);
  }
  if (!(await pkceMatches(params.get("code_verifier"), row.code_challenge))) {
    await recordAuditEvent(env, { kind: "grant", phase: "complete", outcome: "denied", grant: codeHash });
    return jsonResponse({ error: "invalid_grant" }, 400);
  }
  if (!(await legacyConnectionAllowed(env, row.client_id))) return jsonResponse({ error: "invalid_grant" }, 400);
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const bound = row.authorization_epoch != null;
  try {
    const stored = await securityRun(env, { kind: "grant", action: "token_issue", grant: tokenHash, actor: row.client_id }, env.DB.prepare(
      `INSERT INTO oauth_tokens (token_hash, client_id, scope, session_generation, created_at, expires_at${bound ? ', authorization_epoch' : ''})
       SELECT ?, ?, ?, ?, ?, ?${bound ? ', authorization_epoch FROM oauth_clients WHERE client_id = ? AND authorization_epoch = ? AND' : ' WHERE'} ${currentGeneration} = ?`,
    ).bind(tokenHash, row.client_id, row.scope || DEFAULT_AGENT_PROFILE, generation, connectorNow(env), connectorNow(env) + REFRESH_TTL_MS,
      ...(bound ? [row.client_id, row.authorization_epoch] : []), generation));
    if (Number(stored?.meta?.changes) !== 1) return invalidGrant();
  } catch (error) {
    guard(error);
  }
  return jsonResponse({
    access_token: token,
    token_type: "Bearer",
    expires_in: Math.floor(REFRESH_TTL_MS / 1000),
    scope: row.scope || DEFAULT_AGENT_PROFILE,
  });
}

/* ------------------------------------------------------------ validation */

/** Bearer check for /mcp: unexpired, unrevoked, current-generation. */
async function legacyValidateToken(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+([A-Za-z0-9_-]{20,})$/);
  if (!match) return false;
  let row;
  try {
    row = await legacyOAuthRead(env,
      "SELECT * FROM oauth_tokens WHERE token_hash = ? AND family_id IS NULL",
    [await sha256Hex(match[1])]);
  } catch (error) {
    if (/no such table/i.test(String(error?.message || error))) return false;
    throw error;
  }
  if (!row || row.revoked_at || Number(row.expires_at) <= connectorNow(env)) return false;
  if (!(await legacyConnectionAllowed(env, row.client_id))) return false;
  if (Number(row.session_generation) !== (await sessionGeneration(env))) return false;
  await env.DB.prepare("UPDATE oauth_tokens SET last_used_at = ? WHERE token_hash = ?")
    .bind(connectorNow(env), row.token_hash).run();
  const profile = profileFromScope(row.scope);
  return {
    scope: profile,
    profile,
    conversationOwner: 'primary',
    boundaries: { automatic_chat_summaries: row.authorization_epoch != null },
    clientId: String(row.client_id || ""),
    tokenHash: String(row.token_hash),
    // Kept for downstream compatibility while callers move to capabilities.
    canWrite: profileHas(profile, "curated:write"),
  };
}
