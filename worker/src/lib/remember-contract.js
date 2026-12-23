import {ownerSaveSchema} from './save-anything-schema.js';
/**
 * remember-contract — the rules a correction has to satisfy before it is
 * allowed to change what the brain believes.
 *
 * Shared by the local MCP server and the remote connector used by Claude and
 * ChatGPT. Two surfaces writing to one brain under different standards is how
 * a record quietly becomes untrustworthy.
 *
 * What it refuses, and why each refusal exists:
 *
 *   A body under 40 characters. A lesson too short to state its own conditions
 *   cannot be applied later; it is a note to nobody.
 *
 *   "verified" without saying how you know. If you cannot say how, the honest
 *   value is "inferred", and the difference is the whole point of recording a
 *   confidence at all.
 *
 *   A single observation claiming a pattern. "always", "every time", "keeps
 *   failing" are claims about a population that one occurrence cannot support,
 *   so confidence is capped rather than the write being rejected.
 *
 *   A figure with no date anchor. Prices, counts and balances rot. The caller
 *   has to provide the date instead of letting write time impersonate the date
 *   when the fact was true.
 *
 * Every record gets a SHA-256 content identity derived by the server from its
 * normalized rendered content and provenance. A response-loss retry targets
 * the same id, while any changed content gets a new id. `supersedes` carries
 * the id of what a correction replaces and is part of that identity.
 *
 * Pure and dependency-free, because it runs in a Worker and in Node.
 */

export const CONFIDENCE = Object.freeze(["verified", "inferred", "unverified"]);
export const REMEMBER_LIMITS = Object.freeze({
  title: 200,
  bodyMin: 40,
  bodyMax: 20_000,
  verification: 2_000,
  supersedes: 240,
  tags: 20,
  tag: 80,
});
export const REMEMBER_BATCH_LIMITS = Object.freeze({
  records: 10,
  totalBodyChars: 80_000,
});
export const REMEMBER_FIELDS = Object.freeze([
  "title", "body", "confidence", "verification", "supersedes", "tags", "derived_from",
]);
export const REMEMBER_RECEIPT_ACTIONS = Object.freeze(["created", "updated", "unchanged"]);
const OVERGENERALISED =
  /\b(always|every ?time|never fails?|keeps? failing|invariably|in every case|without fail)\b/i;
const VOLATILE =
  /(\$[\d,]+|\b\d[\d,._]*\s*(%|users?|customers?|clients?|leads?|per month|\/mo|per day|\/day)\b)/i;
// "October 3, 2026", "in March 2026" and "10/3/2026" say when, just as an ISO day does. A month
// without its year, or a year alone, does not: the owner's next reader cannot place the figure.
const DATE_ANCHOR = /\bas of\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/(?:(?:19|20)\d{2}|\d{2})\b|\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?,?\s+(?:\d{1,2}(?:st|nd|rd|th)?,?\s+|of\s+)?(?:19|20)\d{2}\b/i;
const MAX_DERIVED_FROM = 16;
const MAX_DERIVED_FROM_CHARS = 512;
const DERIVED_FROM_CONTROL = /[\u0000-\u001f\u007f]/;

export function rememberInputSchema({bankOpening=false}={}) {
  const forms = ownerSaveSchema();
  if (bankOpening) forms.push({
    type:'object', additionalProperties:false, required:['kind','account_slug','dry_run'],
    properties:{
      kind:{const:'bank_opening'},account_slug:{type:'string',minLength:1,maxLength:64},
      dry_run:{type:'boolean'},approve:{type:'string',pattern:'^[a-f0-9]{64}$'},
      statement:{type:'string',maxLength:32},
    },
  });
  const recordProperties = {
    title: {
      type: "string", minLength: 1, maxLength: REMEMBER_LIMITS.title,
      description: "One line stating what should be remembered, not just the topic.",
    },
    body: {
      type: "string", minLength: REMEMBER_LIMITS.bodyMin, maxLength: REMEMBER_LIMITS.bodyMax,
      description: "The information and any important conditions.",
    },
    confidence: {
      type: "string", enum: CONFIDENCE,
      description: "verified = you can say how you know. inferred = reasoned. unverified = reported.",
    },
    verification: {
      type: "string", minLength: 1, maxLength: REMEMBER_LIMITS.verification,
      description: 'Required when confidence is "verified". How you know.',
    },
    supersedes: {
      type: "string", minLength: 1, maxLength: REMEMBER_LIMITS.supersedes,
      description: "Exact source:source_id value returned by search for the current memory this corrects.",
    },
    tags: {
      type: "array", maxItems: REMEMBER_LIMITS.tags,
      items: { type: "string", minLength: 1, maxLength: REMEMBER_LIMITS.tag },
    },
    derived_from: {
      type: "array", maxItems: 16,
      items: { type: "string", minLength: 1, maxLength: 512 },
      description: "Document ids returned by search that this lesson derives from. Leave empty when it came only from the owner's new statement.",
    },
  };
  const recordSchema = {
    type: "object",
    properties: recordProperties,
    required: ["title", "body", "confidence"],
    additionalProperties: false,
  };
  return {
    type: "object",
    description:
      "Use kind=correction for a dated corrected figure, or kind=photo for actual PNG/JPEG/HEIC bytes. Ordinary text notes use one record with title, body, and confidence, or records for one owner-approved batch. Never mix forms.",
    properties: {
      // Several forms share a field name, and the last one here is what a client
      // shows. The bank opening's 32-character statement must not cut the owner's
      // words in a correction, so the forms that carry text come last.
      ...Object.assign({}, ...forms.map(s => s.properties).reverse()),
      ...recordProperties,
      kind: { enum: forms.map(s => s.properties.kind.const) },
      records: {
        type: "array",
        minItems: 1,
        maxItems: REMEMBER_BATCH_LIMITS.records,
        items: recordSchema,
        description:
          `Up to ${REMEMBER_BATCH_LIMITS.records} self-contained durable records from the current conversation. The owner approves the exact complete set once.`,
      },
    },
    anyOf: [
      ...forms,
      { required: ["title", "body", "confidence"] },
      { required: ["records"] },
    ],
    additionalProperties: false,
  };
}

const slugify = (s) =>
  String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) ||
  "lesson";
const normalizeText = (value) => value.normalize("NFC").trim();

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function validateLesson(input, identityContext = {}) {
  const errors = [];
  const warnings = [];

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ok: false,
      errors: [
        "arguments must be an object containing only title, body, confidence, verification, supersedes, tags, and derived_from",
      ],
      warnings,
      value: null,
    };
  }

  const unknown = Object.keys(input).filter((key) => !REMEMBER_FIELDS.includes(key));
  if (unknown.length) {
    errors.push(
      `unknown ${unknown.length === 1 ? "field" : "fields"}: ${unknown.join(", ")}. ` +
      `Accepted fields are: ${REMEMBER_FIELDS.join(", ")}`,
    );
  }

  const titleIsString = typeof input.title === "string";
  const bodyIsString = typeof input.body === "string";
  const confidenceIsString = typeof input.confidence === "string";
  const title = titleIsString ? normalizeText(input.title) : "";
  const body = bodyIsString ? normalizeText(input.body) : "";

  if (!titleIsString) errors.push("title must be a string");
  else if (!title) errors.push("title is required");
  else {
    if (/\r|\n/.test(title)) errors.push("title must be one line");
    if (title.length > REMEMBER_LIMITS.title)
      errors.push(`title must be at most ${REMEMBER_LIMITS.title} characters`);
  }

  if (!bodyIsString) errors.push("body must be a string");
  else if (body.length < REMEMBER_LIMITS.bodyMin)
    errors.push(
      `body must be at least ${REMEMBER_LIMITS.bodyMin} characters. A record too short to state its own conditions cannot be applied later.`
    );
  else if (body.length > REMEMBER_LIMITS.bodyMax)
    errors.push(`body must be at most ${REMEMBER_LIMITS.bodyMax} characters`);

  let confidence = confidenceIsString ? input.confidence.trim() : "";
  if (!confidenceIsString || !CONFIDENCE.includes(confidence))
    errors.push(`confidence must be one of: ${CONFIDENCE.join(" | ")}`);

  let verification = null;
  if (input.verification !== undefined) {
    if (typeof input.verification !== "string") {
      errors.push("verification must be a string");
    } else {
      verification = normalizeText(input.verification) || null;
      if (verification && verification.length > REMEMBER_LIMITS.verification)
        errors.push(`verification must be at most ${REMEMBER_LIMITS.verification} characters`);
    }
  }
  if (confidence === "verified" && !verification)
    errors.push(
      'confidence is "verified" but no verification was given. Say how you know. If you cannot, the honest value is "inferred".'
    );

  let supersedes = null;
  if (input.supersedes !== undefined) {
    if (typeof input.supersedes !== "string") {
      errors.push("supersedes must be a string");
    } else {
      supersedes = normalizeText(input.supersedes) || null;
      if (supersedes && /\r|\n/.test(supersedes))
        errors.push("supersedes must be one line");
      if (supersedes && supersedes.length > REMEMBER_LIMITS.supersedes)
        errors.push(`supersedes must be at most ${REMEMBER_LIMITS.supersedes} characters`);
    }
  }

  let tags = [];
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags)) {
      errors.push("tags must be an array of strings");
    } else {
      if (input.tags.length > REMEMBER_LIMITS.tags)
        errors.push(`tags must contain at most ${REMEMBER_LIMITS.tags} items`);
      if (input.tags.some((tag) => typeof tag !== "string"))
        errors.push("every tag must be a string");
      const normalized = input.tags
        .filter((tag) => typeof tag === "string")
        .map((tag) => normalizeText(tag))
        .filter(Boolean);
      if (normalized.some((tag) => tag.length > REMEMBER_LIMITS.tag))
        errors.push(`each tag must be at most ${REMEMBER_LIMITS.tag} characters`);
      tags = [...new Set(normalized)];
    }
  }

  const derivedFrom = input?.derived_from === undefined
    ? []
    : Array.isArray(input.derived_from)
      ? [...new Set(input.derived_from.map((value) => typeof value === "string" ? value.trim() : value))]
      : null;
  if (!derivedFrom || derivedFrom.length > MAX_DERIVED_FROM || derivedFrom.some((id) =>
    typeof id !== "string" || !id || id.length > MAX_DERIVED_FROM_CHARS ||
    DERIVED_FROM_CONTROL.test(id) || !id.includes(":"))) {
    errors.push(`derived_from must contain at most ${MAX_DERIVED_FROM} document ids exactly as search returned them`);
  }

  if (errors.length) return { ok: false, errors, warnings, value: null };

  const volatile = VOLATILE.test(body);
  if (volatile && !DATE_ANCHOR.test(body)) {
    return {
      ok: false,
      errors: [
        "body states a changing figure without a date anchor. Add an explicit date, such as 'as of 2026-09-10'. Nothing was written.",
      ],
      warnings,
      value: null,
    };
  }

  const claimed = confidence;
  if (OVERGENERALISED.test(body) && confidence === "verified") {
    confidence = "inferred";
    warnings.push(
      'body generalises over occurrences, and one session sees one occurrence. Confidence capped at "inferred".'
    );
  }
  const slug = slugify(title);
  const value = {
    slug,
    source_id: null,
    title,
    body,
    confidence,
    claimed_confidence: claimed === confidence ? null : claimed,
    verification,
    volatile,
    supersedes,
    tags,
    derived_from: derivedFrom || [],
  };
  const provenance = {
    written_by: normalizeText(String(identityContext.written_by || "unspecified")),
    agent_profile: normalizeText(String(identityContext.agent_profile || "unspecified")),
    recorded_via: normalizeText(String(identityContext.recorded_via || "unspecified")),
  };
  const sourceType = normalizeText(String(identityContext.source_type || "owner-notes"));
  const digest = await sha256Hex(JSON.stringify({
    identity_version: 1,
    source_type: sourceType,
    content: renderLesson(value),
    metadata: {
      category: "lesson",
      ...provenance,
      confidence: value.confidence,
      claimed_confidence: value.claimed_confidence,
      verification: value.verification,
      volatile: value.volatile,
      supersedes: value.supersedes,
      tags: value.tags,
      derived_from: value.derived_from,
    },
  }));
  value.source_id = supersedes
    ? `lesson/${slug}-correction-${digest}`
    : `lesson/${slug}-${digest}`;
  return { ok: true, errors, warnings, value };
}

/**
 * Validate every item before the first write. A malformed later record must not
 * leave the owner with a surprise partial batch. Storage failures can still be
 * partial, so callers return exact confirmed receipts and stop immediately.
 */
export async function validateRememberRequest(input, identityContext = {}) {
  const isObject = input && typeof input === "object" && !Array.isArray(input);
  const hasRecords = isObject && Object.hasOwn(input, "records");
  const hasSingleFields = isObject && REMEMBER_FIELDS.some((field) => Object.hasOwn(input, field));
  if (hasRecords && hasSingleFields) {
    return {
      ok: false,
      batch: true,
      errors: ["use either one record or records, never both in the same approved write"],
      records: [],
    };
  }
  if (!hasRecords) {
    const checked = await validateLesson(input, identityContext);
    return {
      ok: checked.ok,
      batch: false,
      errors: checked.errors,
      records: checked.ok
        ? [{ index: 0, value: checked.value, warnings: checked.warnings }]
        : [],
    };
  }

  const unknown = Object.keys(input).filter((key) => key !== "records");
  if (unknown.length) {
    return {
      ok: false,
      batch: true,
      errors: [`batch form accepts only records; unexpected fields: ${unknown.join(", ")}`],
      records: [],
    };
  }
  if (!Array.isArray(input.records) || input.records.length < 1 ||
      input.records.length > REMEMBER_BATCH_LIMITS.records) {
    return {
      ok: false,
      batch: true,
      errors: [`records must contain 1 to ${REMEMBER_BATCH_LIMITS.records} items`],
      records: [],
    };
  }
  const totalBodyChars = input.records.reduce(
    (total, record) => total + (typeof record?.body === "string" ? record.body.length : 0),
    0,
  );
  if (totalBodyChars > REMEMBER_BATCH_LIMITS.totalBodyChars) {
    return {
      ok: false,
      batch: true,
      errors: [
        `records contain ${totalBodyChars} body characters; the per-call limit is ${REMEMBER_BATCH_LIMITS.totalBodyChars}`,
      ],
      records: [],
    };
  }

  const checked = await Promise.all(
    input.records.map((record) => validateLesson(record, identityContext)),
  );
  const errors = checked.flatMap((record, index) =>
    record.errors.map((error) => `record ${index + 1}: ${error}`));
  if (errors.length) return { ok: false, batch: true, errors, records: [] };
  return {
    ok: true,
    batch: true,
    errors: [],
    records: checked.map((record, index) => ({
      index,
      value: record.value,
      warnings: record.warnings,
    })),
  };
}

// All of these are decided before anything is stored. One sentence covers every
// problem with supersedes, so a refusal never tells whether some record exists.
const SUPERSEDES_REFUSED = "supersedes must be the exact id of a current note that was saved from a chat. Search for that note again, or leave supersedes out. For a wrong figure in an email, file or bank row use kind=correction and put that record's id in target_id.";
const OWNER_NOTE_REFUSALS = Object.freeze({
  ...Object.fromEntries(["target_required", "target_not_found", "target_not_live", "target_ambiguous", "target_stale", "target_unsafe", "cross_category", "self_reference"]
    .map(reason => ["memory_supersession_" + reason, SUPERSEDES_REFUSED])),
  owner_note_lineage_reference_unavailable: "A record named in derived_from could not be found or read here. Use exact ids from search, or leave derived_from out.",
  owner_note_lineage_too_large: "The records named in derived_from lead to too many others. Name fewer of them.",
});

/**
 * Why the Brain refused a note, or null when the outcome is unknown. Only the
 * code of the failed reply is used. The sentence is written here, so a refusal
 * says what to change and never carries stored or hostile text into the chat.
 */
export function ownerNoteRefusal(reply) {
  if (!reply || typeof reply !== "object" || reply.may_have_written === true) return null;
  const reason = reply.error === "refused: content carries live credential(s)"
    ? "The note contains a password, key or token. Take it out first."
    : Object.hasOwn(OWNER_NOTE_REFUSALS, reply.code) ? OWNER_NOTE_REFUSALS[reply.code] : null;
  return reason && reason + " Nothing was written.";
}

/**
 * A 2xx response only proves that the server answered. Do not tell the owner a
 * record was saved unless storage names the exact document and a known action.
 */
export function validateRememberReceipt(receipt, envelope) {
  const expectedDocUid = `${envelope?.source_type || ""}:${envelope?.source_id || ""}`;
  const exactDocument = receipt?.doc_uid === expectedDocUid;
  const knownAction = REMEMBER_RECEIPT_ACTIONS.includes(receipt?.action);
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) ||
      !exactDocument || !knownAction) {
    return {
      ok: false,
      error:
        `The Brain did not return an exact storage receipt for ${expectedDocUid}. ` +
        "The request may have reached storage, but do not claim it was saved.",
      value: null,
    };
  }
  return {
    ok: true,
    error: null,
    value: { doc_uid: receipt.doc_uid, action: receipt.action },
  };
}

export function renderLesson(v) {
  const lines = [
    `# ${v.title}`,
    "",
    "Evidence-Lineage: agent-derived",
    "",
    v.body,
    "",
    "---",
    `Confidence: ${v.confidence}`,
  ];
  if (v.claimed_confidence)
    lines.push(`Claimed confidence: ${v.claimed_confidence} (downgraded at write time)`);
  if (v.verification) lines.push(`Verification: ${v.verification}`);
  if (v.volatile) lines.push("Volatile: yes; the date anchor is in the record above");
  if (v.supersedes) lines.push(`Supersedes: ${v.supersedes}`);
  if (v.tags.length) lines.push(`Tags: ${v.tags.join(", ")}`);
  return lines.join("\n");
}
