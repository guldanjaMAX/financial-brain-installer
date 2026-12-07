// Shared corpus membership rules for local and bounded Worker Gmail readers.
/**
 * The default query.
 *
 * Gmail's own category classifier is the cheapest reliable signal for bulk mail,
 * and it is better than a List-Unsubscribe check because plenty of legitimate
 * business senders set that header too. Chats and drafts are excluded because
 * neither is correspondence in the sense that matters.
 */
export const DEFAULT_QUERY =
  "-in:chats -in:drafts -in:spam -in:trash " +
  "-category:promotions -category:social -category:forums";

export const DEFAULT_EXCLUDED_LABEL_IDS = new Set([
  "CHAT", "DRAFT", "SPAM", "TRASH",
  "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS",
]);

/** Parse the optional manifest floor without accepting normalized lookalikes. */
export function normalizeGmailSince(value) {
  if (value == null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError("corpora.gmail.since must be a date in YYYY-MM-DD form");
  }
  const timestamp = Date.parse(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) {
    throw new TypeError("corpora.gmail.since must be a real date in YYYY-MM-DD form");
  }
  return value;
}

/** The authoritative full-list query for the declared Gmail corpus. */
export function gmailQuery({ since = null } = {}) {
  const floor = normalizeGmailSince(since);
  return floor ? `${DEFAULT_QUERY} after:${floor.replaceAll("-", "/")}` : DEFAULT_QUERY;
}

/**
 * History.list cannot apply Gmail's search query. Recheck the labels returned
 * by messages.get so the incremental lane enforces the exact same policy as a
 * full list. Missing label or configured-floor date evidence is a coverage
 * gap, never permission to ingest. The runner may cross it only after saving
 * its exact identity and reason as a durable recovery obligation.
 */
export function gmailLabelDecision(labelIds, { since = null, internalDate = null } = {}) {
  const floor = normalizeGmailSince(since);
  const excluded = Array.isArray(labelIds)
    ? labelIds.find((label) => DEFAULT_EXCLUDED_LABEL_IDS.has(String(label).toUpperCase()))
    : null;
  if (excluded) {
    return {
      allowed: false,
      policy: true,
      cursor_blocking: false,
      reason: `Gmail policy excludes messages carrying ${String(excluded).toLowerCase()}`,
    };
  }
  if (floor) {
    const rawTimestamp = typeof internalDate === "string" && /^\d+$/.test(internalDate)
      ? Number(internalDate)
      : NaN;
    if (Number.isSafeInteger(rawTimestamp) && rawTimestamp < Date.parse(`${floor}T00:00:00.000Z`)) {
      return {
        allowed: false,
        policy: true,
        cursor_blocking: false,
        reason: `Gmail policy excludes messages older than ${floor}`,
      };
    }
    if (!Number.isSafeInteger(rawTimestamp)) {
      return {
        allowed: false,
        policy: false,
        cursor_blocking: true,
        reason: "Gmail returned no valid message date, so the configured date floor could not be checked",
      };
    }
  }
  if (!Array.isArray(labelIds)) {
    return {
      allowed: false,
      policy: false,
      cursor_blocking: true,
      reason: "Gmail returned no label classification, so this message was not indexed",
    };
  }
  return { allowed: true, policy: false, cursor_blocking: false, reason: null };
}
