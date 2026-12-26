/**
 * secret-scan v5: credential and capability-link safety for ingest.
 *
 * The credential shapes began as a port of ~/CocoIndex/secret_scan.py v2. The
 * shipped connector and Worker now import this module directly, so both doors
 * use one rule set instead of relying on two manually synchronized copies.
 *
 * TIERING
 *   CONFIRMED  known provider key shape, or a credential in a structural
 *              position (connection string, env assignment, PEM block).
 *              Refuse the ingest.
 *   SUSPECTED  generic shapes that also occur in documentation. Flag, accept.
 *   CLEAN      everything else.
 *
 * THE ALLOWLIST RULE THAT MATTERS
 * Allowlisting (placeholder words, entropy floor, hex/UUID shapes) applies
 * ONLY to the generic and structural tiers. A 108-character string starting
 * `sk-ant-api03-` is a key regardless of which letters appear inside it, so
 * running a "contains the word 'here'" check against it only creates a way for
 * real keys to escape. This was the largest structural flaw in v1.
 *
 * Allowlist context is measured from the CAPTURED SECRET, not the start of the
 * match: `?token=<32 hex>` puts the proving word between the two, so anchoring
 * at the match start hides the evidence that it is a credential rather than an
 * account id.
 *
 * Measured against a live 540k-chunk corpus 2026-08-15: 99.7% recall against
 * known credentials, 0.025% false refusals over 4,000 ordinary chunks.
 */

export const CONFIRMED = "confirmed";
export const SUSPECTED = "suspected";
export const CLEAN = "clean";
// v5 recognizes the install's own 64-character hex admin keys even when they
// begin with a-f. The durable version forces previously accepted content
// through the corrected scanner on the next complete source sweep.
export const GATE_VERSION = 5;

// Some HTTPS links are credentials in URL form. Unlike a provider API key, a
// private payment link normally appears inside useful billing prose, so
// refusing the whole document would discard the context the brain needs. These
// narrowly identified Stripe capability URLs are replaced before ordinary
// credential scanning and storage. Public, reusable Payment Links use
// buy.stripe.com and are intentionally absent from this list.
export const SENSITIVE_LINK_REDACTION = "[REDACTED:sensitive_payment_url]";
const SENSITIVE_LINK_RULES = [
  // Hosted Invoice Page. Stripe documents this as a secure, private URL with a
  // long random identifier. Include query parameters in the replacement.
  /https:\/\/invoice\.stripe\.com\/i\/acct_[A-Za-z0-9_-]{6,}\/[A-Za-z0-9_-]{40,}(?:[?#][^\s<>"'`)\]}]*)?/gi,
  // The invoice PDF carries the same private identifier as the Hosted Invoice
  // Page and exposes the same customer-specific billing record.
  /https:\/\/pay\.stripe\.com\/invoice\/acct_[A-Za-z0-9_-]{6,}\/[A-Za-z0-9_-]{40,}(?:\/pdf)?(?:[?#][^\s<>"'`)\]}]*)?/gi,
  // Billing Portal sessions are short-lived authenticated entry points for one
  // customer, not public pages.
  /https:\/\/billing\.stripe\.com\/p\/session\/[A-Za-z0-9_-]{40,}(?:[?#][^\s<>"'`)\]}]*)?/gi,
  // Hosted Checkout can use a custom domain, so the cs_test_/cs_live_ session
  // token and path are the authority rather than a stripe.com host allowlist.
  /https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/(?:c\/)?pay\/cs_[A-Za-z0-9_-]{20,}(?:[?#][^\s<>"'`)\]}]*)?/gi,
];

/** Replace only recognized bearer/capability URLs, preserving nearby prose. */
export function sanitizeSensitiveLinks(text, replacement = SENSITIVE_LINK_REDACTION) {
  if (!text || typeof text !== "string") return text;
  let out = text;
  for (const pattern of SENSITIVE_LINK_RULES) {
    pattern.lastIndex = 0;
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** True when a string contains a capability URL covered by the sanitizer. */
export function hasSensitiveLink(text) {
  return typeof text === "string" && sanitizeSensitiveLinks(text) !== text;
}

/**
 * Transport identities are echoed in receipts and become durable keys, so they
 * cannot be safely rewritten. Refuse the envelope generically instead.
 * An ordinary link with key=, token= or pwd= counts only at intake. A record
 * that is already saved must not disappear because of one.
 */
export function hasSensitiveTransportIdentity(envelope, { mailLinks = true } = {}) {
  if (!envelope || typeof envelope !== "object") return false;
  const seen = new Set();
  const contains = (value) => {
    if (typeof value === "string") return hasSensitiveLink(value) || (mailLinks && mailLinkSpans(value).length > 0);
    if (!value || typeof value !== "object" || seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) return value.some(contains);
    return Object.entries(value).some(([key, item]) => contains(key) || contains(item));
  };
  return contains(envelope.source_type) || contains(envelope.source_id);
}

/**
 * Sanitize every non-identity string and object key without changing transport
 * identity. This deliberately walks arbitrary fields rather than maintaining
 * a brittle allowlist of today's storage schema. In particular
 * source_type/source_id remain byte-for-byte stable so resume receipts and
 * lifecycle reconciliation still address the same record.
 */
function mapEnvelopeStrings(envelope, transform) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return envelope;
  const seen = new Map();
  const assign = (target, rawKey, value) => {
    const base = transform(rawKey);
    let key = base;
    // Two private keys can collapse to the same fixed marker. Keep every value
    // without retaining either original key.
    for (let suffix = 2; Object.prototype.hasOwnProperty.call(target, key); suffix++) {
      key = base.includes(MAIL_VALUE) ? `${suffix}_${base}` : `${base}_${suffix}`;
    }
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };
  const copy = (value) => {
    if (typeof value === "string") return transform(value);
    if (!value || typeof value !== "object") return value;
    if (seen.has(value)) return seen.get(value);
    const target = Array.isArray(value) ? [] : {};
    seen.set(value, target);
    if (Array.isArray(value)) {
      for (const item of value) target.push(copy(item));
    } else {
      for (const [key, item] of Object.entries(value)) assign(target, key, copy(item));
    }
    return target;
  };
  const sanitized = {};
  seen.set(envelope, sanitized);
  for (const [key, value] of Object.entries(envelope)) {
    // These two values are durable transport identity. The Worker checks them
    // before this transform and refuses rather than silently changing either.
    if (key === "source_type" || key === "source_id") {
      Object.defineProperty(sanitized, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      assign(sanitized, key, copy(value));
    }
  }
  return sanitized;
}

export function isMailEnvelope(row) {
  return !!row && (['gmail', 'email', 'imap'].includes(row.source_type) ||
    ['gmail', 'gmail_attachment', 'imap'].includes(row.metadata?.extracted_as) ||
    row.date_source === 'gmail_internal' ||
    ((['outlook', 'microsoft'].includes(row.source_type) || /^outlook:(?:message|attachment):/.test(row.source_id)) &&
      ['outlook', 'outlook_attachment'].includes(row.metadata?.workload)));
}

// The original envelope is the evidence for refusal. In particular a provider
// key, JWT or suspected bare token *inside* the URL must never be erased before
// the complete message has been checked. Callers gate the returned envelope.
function prepareMail(envelope, includePaymentLinks) {
  let changed = false;
  const masked = mapEnvelopeStrings(envelope, text => {
    const safe = maskMailLinks(text);
    if (safe !== text) changed = true;
    return includePaymentLinks ? sanitizeSensitiveLinks(safe) : safe;
  });
  if (!changed) return includePaymentLinks ? masked : envelope;
  const raw = scanEnvelope(envelope);
  if (raw.labels.length !== 1 || raw.labels[0] !== QUERY_LABEL || scanEnvelope(masked).shouldFlag) {
    return envelope;
  }
  return masked;
}

// Readers derive titles, hashes and offsets from the masked version. Retain
// the original object for unchanged or refused mail, so callers can distinguish
// an actual omission without putting a private value into a receipt.
export function maskMailEnvelope(envelope) {
  return isMailEnvelope(envelope) ? prepareMail(envelope, false) : envelope;
}

export function sanitizeEnvelope(envelope) {
  return isMailEnvelope(envelope) ? prepareMail(envelope, true) : mapEnvelopeStrings(envelope, sanitizeSensitiveLinks);
}

// Anchors that respect the token alphabet rather than JS's word definition. A
// trailing \b cannot fire after '-', which made Google keys ending in '-'
// invisible; a leading \b cannot fire after '_'.
const L = "(?<![A-Za-z0-9_\\-])";
const R = "(?![A-Za-z0-9_\\-])";
const re = (body, flags = "g") => new RegExp(L + body + R, flags);

// [label, pattern, severity, group, applyAllowlist]
const PROVIDER = [
  ["anthropic_api_key", re("sk-ant-[A-Za-z0-9_\\-]{24,}")],
  ["openai_api_key", re("sk-proj-[A-Za-z0-9_\\-]{24,}")],
  ["openai_legacy_key", re("sk-[A-Za-z0-9]{32,}")],
  ["supabase_pat", re("sbp_[A-Za-z0-9]{36,}")],
  ["supabase_publishable", re("sb_(?:secret|publishable)_[A-Za-z0-9_\\-]{20,}")],
  ["jwt", new RegExp(L + "eyJ[A-Za-z0-9_\\-]{20,}\\.[A-Za-z0-9_\\-]{20,}\\.[A-Za-z0-9_\\-]{20,}", "g")],
  ["cloudflare_token_new", re("cfut_[A-Za-z0-9_\\-]{40,}")],
  // Resend keys carry an underscore INSIDE the body. Excluding it truncated
  // the match below the length floor and every real key fell through.
  ["resend_api_key", re("re_[A-Za-z0-9]{6,}_[A-Za-z0-9_]{10,}")],
  ["resend_api_key", re("re_[A-Za-z0-9]{24,}")],
  ["gohighlevel_key", re("pit-[A-Za-z0-9\\-]{30,}")],
  ["replicate_token", re("r8_[A-Za-z0-9]{30,}")],
  ["gemini_proxy_token", re("gp_[A-Za-z0-9]{30,}")],
  ["github_pat", re("(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}")],
  ["github_fine_grained", re("github_pat_[A-Za-z0-9_]{50,}")],
  ["slack_token", re("xox[baprs]-[A-Za-z0-9\\-]{10,}")],
  ["aws_access_key", re("(?:AKIA|ASIA)[A-Z0-9]{16}")],
  ["google_api_key", re("AIza[A-Za-z0-9_\\-]{35}")],
  ["google_oauth_secret", re("GOCSPX-[A-Za-z0-9_\\-]{20,}")],
  ["google_refresh_token", re("1//0[A-Za-z0-9_\\-]{40,}")],
  ["google_access_token", re("ya29\\.[A-Za-z0-9_\\-]{20,}")],
  ["sendgrid_key", re("SG\\.[A-Za-z0-9_\\-]{20,}\\.[A-Za-z0-9_\\-]{20,}")],
  ["stripe_secret_key", re("(?:sk|rk)_live_[A-Za-z0-9]{20,}")],
  ["stripe_webhook_secret", re("whsec_[A-Za-z0-9+/=_\\-]{24,}")],
  ["twilio_sid", re("AC[0-9a-f]{32}")],
  ["twilio_key", re("SK[0-9a-f]{32}")],
  ["fly_token", new RegExp("FlyV1\\s+fm2_[A-Za-z0-9+/=_\\-]{40,}", "g")],
  ["notion_token", re("ntn_[A-Za-z0-9]{40,}")],
  ["notion_legacy", re("secret_[A-Za-z0-9]{43}")],
  ["linear_key", re("lin_api_[A-Za-z0-9]{40,}")],
  ["hubspot_token", re("pat-(?:na1|eu1)-[0-9a-f\\-]{36}")],
  ["mailgun_key", re("key-[0-9a-f]{32}")],
  ["plaid_access_token", re("access-(?:production|sandbox|development)-[0-9a-f\\-]{36}")],
].map(([label, pattern]) => ({ label, pattern, severity: CONFIRMED, group: 0, allowlist: false }));

const QUERY_LABEL = 'url_query_secret';
const QUERY_NAME = String.raw`(?:token|key|api[_-]?key|secret|access[_-]?token|password|passwd|pwd)`;
const STRUCTURAL = [
  {
    label: "connection_string",
    // Only group 2 (the password) is redacted, so host and user stay searchable.
    pattern:
      /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|https?|ftp|smtps?|mssql|clickhouse):\/\/([^:/\s@]{1,64}):([^@/\s]{6,})@[^\s/]+/gi,
    severity: CONFIRMED,
    group: 2,
    allowlist: true,
  },
  {
    label: QUERY_LABEL,
    pattern: new RegExp(String.raw`[?&]${QUERY_NAME}=([A-Za-z0-9._-]{16,})`, 'gi'),
    severity: CONFIRMED,
    group: 1,
    allowlist: true,
  },
  {
    // The leading \b in v1 could not fire inside RESEND_API_KEY=, so it missed
    // every .env and wrangler.toml line.
    label: "env_assignment",
    // The VALUE has to look like a secret, not merely sit to the right of a
    // secret-ish name. The previous version was wrong in both directions at
    // once, which a real client found by quoting our own source at us:
    //
    //   The call to resolveAdminKey(manifestPath) was refused.
    //   A literal 40-digit hexadecimal admin key was accepted.
    //
    // Only the literal contains a credential. Require at least 16 characters
    // from the key alphabet and exclude identifiers and function calls.
    // Keep the example descriptive so that this source file can itself be
    // scanned without supplying a credential-shaped value.
    pattern:
      /(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_\-]){0,4}(?:password|passwd|pwd|secret|api[_-]?key|api[_-]?token|access[_-]?token|auth[_-]?token|bearer[_-]?token|private[_-]?key|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|admin[_-]?key|brain[_-]?key|service[_-]?role)\s*[:=]\s*["'`]?([A-Za-z0-9+/_\-]{16,})["'`]?(?![\w(.])/gi,
    severity: CONFIRMED,
    group: 1,
    allowlist: true,
    // A value that is plainly a reference rather than a literal is not a leak:
    // process.env.X, a function call, a placeholder, or an ordinary identifier.
    reject: (v) =>
      /^(process|env|config|opts|options|args|this|self)\b/i.test(v) ||
      // An identifier is a NAME someone typed, so it is short and pronounceable.
      // The bare `^[a-z][A-Za-z0-9]*$` test also matched this product's OWN
      // 64-character hex admin key whenever it happened to start with a letter,
      // which is about 37% of the keys it generates: `admin_key: 7f3a...` was
      // caught and `admin_key: a7f3...` was waved through as a variable name.
      // A long hex run is never an identifier, so it no longer qualifies.
      (/^[a-z][A-Za-z0-9]*$/.test(v) && !/^[0-9a-f]{24,}$/i.test(v)) ||
      // The placeholder words must be WHOLE words. Without the lookahead the
      // bare `a` matched every value beginning with the letter "a", so a real
      // 64-hex admin key starting with "a" was dismissed as the placeholder
      // word "a" and passed straight through the gate. `your_key` and
      // `example-token` still match, because `_` and `-` are not alphanumeric.
      /^(your|the|a|some|placeholder|example|redacted|xxx+|changeme|todo)(?![A-Za-z0-9])/i.test(v) ||
      /^<.*>$/.test(v) ||
      !/[0-9]/.test(v),
  },
  {
    // The header alone must fire: chunking splits a PEM block so BEGIN lands in
    // one chunk and END in the next, and a rule requiring both matches neither.
    label: "private_key_header",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
    severity: CONFIRMED,
    group: 0,
    allowlist: false,
  },
  {
    label: "service_account_private_key",
    pattern: /"private_key"\s*:\s*"-----BEGIN[^"]{200,8000}"/g,
    severity: CONFIRMED,
    group: 0,
    allowlist: false,
  },
  {
    // Classic Cloudflare tokens are 40 chars with NO prefix, which is what
    // wrangler and every deploy script actually use, and the highest blast
    // radius credential in this stack. Context-anchored so git SHAs cannot trip.
    label: "cloudflare_token_classic",
    pattern: new RegExp(
      "\\b(?:cloudflare|wrangler)\\b[^\\n]{0,60}?\\b(?:api[ _-]?token|api[ _-]?key|token|key)\\b[^\\n]{0,30}?[:=|]\\s*[\"'`]?([A-Za-z0-9_\\-]{40})" +
        R,
      "gi"
    ),
    severity: CONFIRMED,
    group: 1,
    allowlist: true,
  },
  {
    label: "cloudflare_global_key",
    pattern: /X-Auth-Key\s*[:=]\s*["']?([0-9a-f]{37})\b/gi,
    severity: CONFIRMED,
    group: 1,
    allowlist: false,
  },
  {
    label: "plaid_secret",
    pattern: new RegExp("plaid[_ -]?(?:secret|client[_ -]?id)\\s*[:=]\\s*[\"']?([0-9a-f]{24,32})" + R, "gi"),
    severity: CONFIRMED,
    group: 1,
    allowlist: true,
  },
  {
    label: "azure_storage_key",
    pattern: /AccountKey=([A-Za-z0-9+/]{86}==)/gi,
    severity: CONFIRMED,
    group: 1,
    allowlist: false,
  },
];

const GENERIC = [
  {
    label: "bearer_literal",
    pattern: /\bBearer\s+([A-Za-z0-9_\-.]{25,})/g,
    severity: SUSPECTED,
    group: 1,
    allowlist: true,
  },
  {
    // A bare 40-char token a git SHA cannot be: requires mixed case and a digit.
    label: "possible_bare_token_40",
    pattern: re("[A-Za-z0-9_-]{40}"),
    mixedSuffix: true,
    severity: SUSPECTED,
    group: 0,
    allowlist: true,
  },
];

const ALL_RULES = [...PROVIDER, ...STRUCTURAL, ...GENERIC];

// Mail often carries short-lived codes. Require an authentication cue, not
// just a number or the word "code". Keep payment, order and postal codes.
const mailCode = String.raw`(?:one[ -]?time (?:code|password|passcode)|(?:verification|authentication|security|login|log[ -]in|sign[ -]?in|access|temporary|reset|account|2fa|mfa) code|OTP|passcode)`;
const codeValue = String.raw`(?:\d{3}[ -]\d{3}|(?=[A-Z\d]{0,7}\d)[A-Z\d]{4,8})\b`;
const MAIL_RULES = [
  new RegExp(String.raw`\b${mailCode}\b\s*(?:is\b\s*)?[:=]?\s*${codeValue}`, 'i'),
  new RegExp(String.raw`\b${codeValue}\s+is\s+(?:your\s+)?${mailCode}\b`, 'i'),
  new RegExp(String.raw`\b(?:use|enter)\s+${codeValue}\s+to (?:sign in|log in|verify your (?:account|identity))\b`, 'i'),
  new RegExp(String.raw`^Subject:[^\n]{0,180}\b${mailCode}\b[^\n]*\n(?:[^\n]+\n){0,8}\s*\n\s*${codeValue}`, 'im'),
  new RegExp(String.raw`\byour code (?:is|:)\s*${codeValue}[.\s-]{1,8}(?:do not share|don't share|(?:it )?expires in)\b`, 'i'),
  /\bpassword\s*(?:is\b\s*[:=]?|[:=])\s*(?=\S{4,})(?=\S{0,63}\d)\S+/i,
  /\bpassword\s*[:=]\s*\S{4,}\s*$/im,
  /\b(?:one[ -]?time|temporary|verification|authentication|log[ -]?in|sign[ -]?in|reset|account|2fa|mfa)\s+(?:passcode|password|(?:access )?code)\s*[:=]\s*\S{4,}/i,
];
// Ignore only the ambiguous label in an invitation or arrival instruction.
// Keep the value and all surrounding text available to the other rules. Never
// carry a meeting exception over a second label or a nearby sign-in cue.
const place = /\b(?:gate|door|garage|building|lobby|unit|lock[ -]?box|key[ -]?box|wi[ -]?fi|wlan|meeting|webinar|conference|bridge|google meet)[\s:-]+(?:(?:access|entry|security)\s+)?$/i;
const invitation = /\b(?:(?:meeting|webinar|conference|event|besprechung)[ -](?:id|number|link|bridge|call)|join (?:the |your |a )?(?:(?:zoom|microsoft teams|teams|webex|google meet) )?(?:meeting|webinar|call)|(?:microsoft teams|zoom|webex)[ -]meeting|google meet|dial[ -]?in|einwahl|reunión de (?:zoom|teams|webex)|id de (?:la )?reunión)\b/i;
const signIn = /\b(?:one[ -]?time|temporary|verification|authentication|log[ -]?in|sign[ -]?in|reset|account|2fa|mfa|otp)\b/i;
// A short life, a warning not to share it, or another sign-in code beside it.
const signInNearby = /\b(?:expires? (?:in|after) \d+ ?(?:min|sec|hour)|valid for \d+ ?(?:min|sec|hour)|(?:do not|don't|never) share|verify (?:it is|it's|that it's|your (?:account|identity|email|sign|log))|(?:verification|authentication|one[ -]?time|login) (?:code|pass)|otp|2fa|mfa)/i;
const signInSentence = /\bto (?:sign|log)[ -]?in\b/i;
const ambiguous = /\b(?:passcode|password|access code|security code)\b/gi;
function hasMailCode(value) {
  if (!/\b(?:code|passcode|password|otp|use|enter)\b/i.test(value)) return false;
  const text = value.replace(/[\u2010-\u2014]/g, '-').replace(/^[ \t]*>+[ \t]?/gm, '').replace(/[^\S\r\n]+/g, ' ');
  const screened = text.replace(ambiguous, (label, offset) => {
    const before = text.slice(Math.max(0, offset - 400), offset);
    const clause = before.slice(-80).split(/[.!?]\s/).at(-1);
    if (signIn.test(clause)) return label;
    if (place.test(before)) return ' ';
    // A bare line belongs to the preceding invitation. Prose such as
    // "your bank passcode" needs its own proof, even on a forwarded invite.
    const context = before.split(invitation);
    if (context.length > 1 && !/^security/i.test(label) && /(?:^|\n|[:#\d])\s*$/.test(before) &&
        !/\b(?:passcode|password|access code)\b/i.test(context.at(-1))) return ' ';
    return label;
  });
  // "Account code" is bookkeeping (GL account code 6210) unless the owner is
  // addressed or the text around it speaks of signing in. Only the label
  // changes: the number and every other label stay in the scan.
  const classified = screened.replace(/(\byour )?\baccount code\b/gi, (label, your, offset) => {
    const before = screened.slice(Math.max(0, offset - 160), offset), after = screened.slice(offset, offset + 200);
    const sentence = before.split(/[.!?\n]/).at(-1) + after.split(/[.!?\n]/)[0];
    return your || signInNearby.test(before + after) || signInSentence.test(sentence) ? label : 'account number';
  });
  return MAIL_RULES.some(rule => rule.test(classified));
}
const MAIL_LABEL = 'mail_authentication_value';
const REFUSAL_RULES = [...ALL_RULES, {label: MAIL_LABEL, severity: CONFIRMED}];

/** Only the scanner's complete, known label set can authorize a content refusal. */
export function credentialRefusalReason(labels) {
  if (!Array.isArray(labels) || !labels.length ||
      !labels.every(label => typeof label === "string" && REFUSAL_RULES.some(rule => rule.label === label)) ||
      !labels.some(label => REFUSAL_RULES.some(rule => rule.label === label && rule.severity === CONFIRMED))) return null;
  return "credential_detected";
}

/* ------------------------------------------------------------ allowlist */

const HEX32 = /^[0-9a-f]{32}$/i;
const HEX40 = /^[0-9a-f]{40}$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLACEHOLDER =
  /(?:^|[^A-Za-z0-9])(your|xxx+|placeholder|example|redacted?|changeme|dummy|sample|fake|here|test)(?:$|[^A-Za-z0-9])|<[a-z_]+>|\.{3}|\*{3}/i;
const SHELL_SUBST = /^\$[({]|^\$[A-Z_]+$|^\{\{|^%[A-Z_]+%$/;
const ID_CONTEXT =
  /(account|zone|database|hyperdrive|namespace|bucket|commit|sha|d1|version|prod|product|price|location|folder|file|run|job)[_ ]?(id|hash)?\s*[:=|]?\s*$/i;
// admin[_-]?key and brain[_-]?key are here because this product GENERATES a hex
// admin key, and a bare hex value is otherwise allowlisted as a probable git
// SHA. Without them the gate could not catch the one credential the system
// creates for itself, which is also the one most likely to end up pasted into
// a document. Found when a client quoted our own source back at us and the
// scanner refused the quote while passing the real key.
const SECRET_CONTEXT =
  /(auth|token|secret|password|passwd|api[_-]?key|private[_-]?key|credential|bearer|admin[_-]?key|brain[_-]?key)/i;

// Total Shannon material, not bits per character. Per-char wrongly clears
// numeric secrets: "1234567890123456" scores 3.25/char but only 52 bits total.
function totalEntropyBits(s) {
  if (!s) return 0;
  const counts = new Map();
  for (const ch of s) counts.set(ch, (counts.get(ch) || 0) + 1);
  const n = s.length;
  let perChar = 0;
  for (const cnt of counts.values()) {
    const p = cnt / n;
    perChar -= p * Math.log2(p);
  }
  return perChar * n;
}

function isAllowlisted(value, contextBefore = "") {
  const v = String(value).trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!v) return true;
  if (SHELL_SUBST.test(v)) return true;
  if (PLACEHOLDER.test(v)) return true;
  if (HEX32.test(v) || HEX40.test(v) || UUID.test(v)) {
    const tail = contextBefore.slice(-48);
    if (SECRET_CONTEXT.test(tail) && !ID_CONTEXT.test(tail)) return false;
    return true;
  }
  if (totalEntropyBits(v) < 40) return true;
  return false;
}

function mask(value) {
  const v = String(value).trim();
  if (v.length <= 8) return "*".repeat(v.length) + `[len=${v.length}]`;
  return `${v.slice(0, 4)}...[len=${v.length}]`;
}

function matches(text) {
  const out = [];
  for (const rule of ALL_RULES) {
    // Global regexes carry lastIndex between calls; reset or every second scan
    // silently starts mid-string.
    rule.pattern.lastIndex = 0;
    let m, runEnd = 0, mixedThrough = -1;
    while ((m = rule.pattern.exec(text)) !== null) {
      if (rule.mixedSuffix) {
        // The three original lookaheads can see to the next whitespace.
        // Cache the last lower, upper and digit in that run. Otherwise a
        // URL with thousands of 40-character segments costs quadratic time.
        if (m.index >= runEnd) {
          let lower = -1, upper = -1, digit = -1;
          for (runEnd = m.index; runEnd < text.length && !/\s/.test(text[runEnd]); runEnd++) {
            const c = text.charCodeAt(runEnd);
            if (c >= 97 && c <= 122) lower = runEnd;
            if (c >= 65 && c <= 90) upper = runEnd;
            if (c >= 48 && c <= 57) digit = runEnd;
          }
          mixedThrough = Math.min(lower, upper, digit);
        }
        if (m.index > mixedThrough) continue;
      }
      const val = rule.group ? m[rule.group] : m[0];
      if (val === undefined || val === null) continue;
      // A rule may declare values that match its shape but are plainly not a
      // secret: a variable reference, a function call, a placeholder. Without
      // this the gate refused our own source code while passing real keys.
      if (typeof rule.reject === "function" && rule.reject(val)) continue;
      // Context measured from the SECRET, not the match start.
      const secretStart = rule.group ? text.indexOf(val, m.index) : m.index;
      if (rule.allowlist && isAllowlisted(val, text.slice(0, secretStart))) continue;
      out.push({ rule, value: val, start: secretStart, end: secretStart + val.length });
      if (m[0] === "") rule.pattern.lastIndex++; // zero-length guard
    }
  }
  return out;
}

export function scan(text) {
  const empty = { verdict: CLEAN, labels: [], findings: [], shouldRefuse: false, shouldFlag: false };
  if (!text || typeof text !== "string") return empty;

  const hits = matches(text);
  if (!hits.length) return empty;

  const findings = hits.map((h) => ({
    label: h.rule.label,
    severity: h.rule.severity,
    preview: mask(h.value),
  }));
  const hasConfirmed = findings.some((f) => f.severity === CONFIRMED);
  return {
    verdict: hasConfirmed ? CONFIRMED : SUSPECTED,
    labels: [...new Set(findings.map((f) => f.label))],
    findings,
    shouldRefuse: hasConfirmed,
    shouldFlag: true,
  };
}

/**
 * Scan every non-identity string or key that can feed storage.
 *
 * Content is not the only searchable text. The D1 store prepends `title` to
 * every chunk, while connector paths and other human-readable metadata are
 * retained with the document. Walking every non-identity field and nested key
 * keeps both ingest doors on the same policy as the envelope evolves.
 * Transport identity fields stay outside this pass: batch
 * receipts must echo `source_id` exactly so clients can resume safely, and
 * connector-generated ids are not embedded document text.
 *
 * Values are scanned SEPARATELY. Joining adjacent fields could manufacture a
 * provider-shaped token from a prefix in a title and a suffix in content that
 * never existed in any source field.
 *
 * `mailLinks: false` is for records that are already saved. A short or encoded
 * link value in older mail is no reason to hide it. Every credential shape and
 * mail code is still found.
 */
export function scanEnvelope(envelope, { mailLinks = true } = {}) {
  const empty = { verdict: CLEAN, labels: [], findings: [], shouldRefuse: false, shouldFlag: false };
  if (!envelope || typeof envelope !== "object") return empty;

  const labels = new Set();
  const findings = [];
  let shouldRefuse = false;
  let shouldFlag = false;
  const seen = new Set();

  // Candidate screening wraps previously stored rows. Older mail keeps its
  // one-time codes withheld, even while the new policy sweep is pending.
  const mail = isMailEnvelope(envelope) || isMailEnvelope(envelope.candidate) ||
    envelope.source === 'gmail' || envelope.candidate?.source === 'gmail';
  const visit = (value) => {
    if (typeof value === "string") {
      if (mail && hasMailCode(value)) {
        labels.add(MAIL_LABEL);
        findings.push({label: MAIL_LABEL, severity: CONFIRMED, preview: '[withheld]'});
        shouldFlag = shouldRefuse = true;
      }
      if (mail && mailLinks && mailLinkSpans(value, decoded => {
        const decodedResult = scan(decoded);
        for (const label of decodedResult.labels) labels.add(label);
        findings.push(...decodedResult.findings);
        if (hasMailCode(decoded)) labels.add(MAIL_LABEL);
      }).length) {
        labels.add(QUERY_LABEL);
        findings.push({label: QUERY_LABEL, severity: CONFIRMED, preview: '[withheld]'});
        shouldFlag = shouldRefuse = true;
      }
      const result = scan(value);
      for (const label of result.labels) labels.add(label);
      findings.push(...result.findings);
      shouldRefuse ||= result.shouldRefuse;
      shouldFlag ||= result.shouldFlag;
      return;
    }
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      visit(key);
      visit(item);
    }
  };

  for (const [key, value] of Object.entries(envelope)) {
    if (key === "source_type" || key === "source_id") continue;
    visit(key);
    visit(value);
  }
  return {
    verdict: shouldRefuse ? CONFIRMED : shouldFlag ? SUSPECTED : CLEAN,
    labels: [...labels],
    findings,
    shouldRefuse,
    shouldFlag,
  };
}

// Identify the assignment in a decoded view, but cut bytes from the original
// spelling. Decoding the stored URL could change its target. An encoded '&'
// inside the value is data, never permission to retain its suffix.
const MAIL_VALUE = '[REDACTED]';
const assignment = new RegExp('[?&#]' + QUERY_NAME + '=', 'gi');
const afterName = new RegExp('[?&#]' + QUERY_NAME + '$', 'i');
const escapes = /%([0-9a-f]{2})|&amp;|&#(x[0-9a-f]{1,6}|\d{1,7});|=([0-9a-f]{2})|=?(?:\r\n?|[\n\u2028\u2029])[ \t]*|[\u00ad\u200b-\u200f\u2060\ufeff]/gi;

function queryView(raw) {
  let text = raw, offsets;
  // Also cover an encoded redirect inside another encoded redirect. Bound the
  // work per character even for deliberately nested percent escapes.
  for (let pass = 0; pass < 4; pass++) {
    escapes.lastIndex = 0;
    if (!escapes.test(text)) break;
    const next = new Uint32Array(text.length + 1);
    const length = text.length;
    let i = 0, j = 0;
    const copyTo = end => {
      while (i < end) { i++; next[++j] = offsets ? offsets[i] : i; }
    };
    text = text.replace(escapes, (whole, hex, entity, quoted, at) => {
      copyTo(at);
      i += whole.length;
      // A hard wrap just after "?token=" retains the assignment. A
      // quoted-printable soft break in a name or value loses its '='.
      const afterEquals = whole.startsWith('=') && afterName.test(text.slice(Math.max(0, at-20), at));
      // An ordinary assignment can start with two hex characters. Keep
      // those characters in the inspection view, including provider prefixes.
      if (afterEquals && quoted && quoted.toLowerCase() !== '3d') {
        i = at;
        copyTo(at + whole.length);
        return whole;
      }
      const replacement = afterEquals ? '=' : hex || quoted ? String.fromCharCode(parseInt(hex || quoted,16))
        : entity ? String.fromCharCode(Number('0'+entity))
        : whole[0] === '&' ? '&' : '';
      if (replacement) {
        const end = afterEquals ? at+1 : i;
        next[++j] = offsets ? offsets[end] : end;
      }
      return replacement;
    });
    copyTo(length);
    offsets = next;
  }
  return {text, offsets};
}

function mailLinkSpans(text, inspect) {
  const spans = [];
  if (!/\/\/|www\./i.test(text)) return spans;
  const links = /(?:(?:https?:)?\/\/|\bwww\.)[^\s<>"'`]+/gi;
  const continuation = /(?:\r\n?|[\n\u2028\u2029])[ \t]*([^\s<>"'`]+)/y;
  let match;
  while ((match = links.exec(text))) {
    // MIME usually unfolds quoted-printable already. Forwarded text, copied
    // HTML and attachment text can still contain soft breaks or wrapped runs.
    let tail = match[0];
    while (true) {
      continuation.lastIndex = links.lastIndex;
      const more = continuation.exec(text);
      if (!more || /^(?:https?:|\/\/|www\.)/i.test(more[1])) break;
      // Do not swallow an amount, date or ordinary sentence on the next line.
      const run = more[1];
      // A suffix can be just a few letters followed by a space and
      // more prose on the same line. End the span at that space. Preserve
      // date lines, sentence starts and labels that introduce an amount.
      if (!tail.endsWith('=') && /^(?:[+-]?\p{Sc}\d[\d.,]*(?:[A-Z]{3})?|[A-Z]{3}[+-]?\d[\d.,]*[.,]\d{2})$/u.test(run)) break;
      const after = text.slice(continuation.lastIndex, continuation.lastIndex + 48);
      const label = /^[\p{L}\p{M}]+$/u.test(run) &&
        /^[ \t]+(?:[A-Z]{3}[ \t]+)?(?:\p{Sc}[ \t]*)?[+-]?\d/u.test(after);
      const suffix = /^[\p{L}\p{M}\p{N}_-]+$/u.test(run) && !label &&
        !/^(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2,})$/.test(run);
      if (!suffix && !tail.endsWith('=') && !/[%_=+\/]|[a-z]\d|\d[a-z]/i.test(run) &&
          !/[a-z][A-Z]/.test(run)) break;
      links.lastIndex = continuation.lastIndex;
      tail = more[1];
    }
    const raw = text.slice(match.index, links.lastIndex);
    const view = queryView(raw);
    let through = 0;
    for (const key of view.text.matchAll(assignment)) {
      const offset = key.index + key[0].length;
      const start = view.offsets ? view.offsets[offset] : offset;
      if (start < through) continue;
      let end = start;
      while (end < raw.length && raw[end] !== '#') {
        if (raw[end] !== '&') { end++; continue; }
        // An HTML numeric character inside a value is part of the value.
        const entity = /^&#(?:x[0-9a-f]{1,6}|\d{1,7});/i.exec(raw.slice(end, end+11));
        if (!entity) break;
        end += entity[0].length;
      }
      if (end === start || raw.slice(start, end) === MAIL_VALUE) continue;
      if (!through && inspect && raw !== view.text) inspect(view.text);
      through = end;
      spans.push({start:match.index + start, end:match.index + end});
    }
  }
  return spans;
}

export function maskMailLinks(text) {
  const spans = mailLinkSpans(text);
  if (!spans.length) return text;
  const parts = [];
  let cursor = 0;
  for (const span of mergeSpans(spans)) {
    parts.push(text.slice(cursor, span.start), MAIL_VALUE);
    cursor = span.end;
  }
  return parts.join('') + text.slice(cursor);
}

function mergeSpans(spans) {
  if (!spans.length) return [];
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [spans[0]];
  for (const s of spans.slice(1)) {
    const last = merged[merged.length - 1];
    if (s.start <= last.end) last.end = Math.max(last.end, s.end);
    else merged.push({ ...s });
  }
  return merged;
}

function redactTiers(text, severities, replacement) {
  if (!text || typeof text !== "string") return text;
  const spans = matches(text)
    .filter((h) => severities.has(h.rule.severity))
    .map((h) => ({ start: h.start, end: h.end, label: h.rule.label }));
  const merged = mergeSpans(spans);
  let out = text;
  for (const s of merged.reverse()) {
    out = out.slice(0, s.start) + replacement.replace("{label}", s.label) + out.slice(s.end);
  }
  return out;
}

/** Remove CONFIRMED secrets only. For the ingest path. */
export function redact(text, replacement = "[REDACTED:{label}]") {
  return redactTiers(text, new Set([CONFIRMED]), replacement);
}

/** Remove CONFIRMED and SUSPECTED. For anything writing a file to disk. */
export function redactAll(text, replacement = "[REDACTED:{label}]") {
  return redactTiers(text, new Set([CONFIRMED, SUSPECTED]), replacement);
}
