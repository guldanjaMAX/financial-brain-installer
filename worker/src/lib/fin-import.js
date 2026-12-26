/**
 * fin-import — the ONE write boundary into the structured financial ledger.
 *
 * WHY THERE IS EXACTLY ONE
 *
 * Two sources feed this ledger: a file the owner downloaded from their bank
 * (OFX, QFX, CSV) and a hosted read-only feed. The two disagree about almost
 * everything at the edges, and most sharply about SIGN: one of them writes a
 * negative number when money leaves an account and the other writes a positive
 * one. If each source wrote its own rows, the convention would live in two
 * places, and the day they drifted apart every figure the product shows would
 * be wrong while every citation still resolved.
 *
 * So both sources normalise BEFORE they get here, into one envelope carrying an
 * unsigned `amountMinor` and an explicit `direction`, and this module is the
 * only thing that turns that envelope into rows. The signed source figure and
 * the NAME of the convention it came from travel with it into
 * `raw_amount_minor` / `raw_sign_convention`, so a disagreement is diagnosable
 * rather than merely wrong.
 *
 * THREE PROPERTIES THIS MODULE GUARANTEES
 *
 * 1. NOTHING LANDS WITHOUT PROVENANCE. Every row names the document or the feed
 *    it came from, and where inside it. The schema already refuses an
 *    `extracted` row with no document and a `feed` row with no feed; this module
 *    never tries.
 * 2. WHAT COULD NOT BE READ LANDS AS UNREAD. A line whose amount or date the
 *    parser could not resolve becomes a row with `basis_state = 'unparsed'`, a
 *    reason, and NO figure. It is not dropped, because a dropped line makes the
 *    month look smaller rather than incomplete.
 * 3. THE SAME FILE TWICE IS THE SAME LEDGER. Every identifier written here is
 *    derived from content, not from time or from insert order, so re-importing
 *    a file — or importing next month's export that overlaps last month's —
 *    updates rows in place instead of doubling them.
 *
 * No credential is read, written, or joined here. Access references live in
 * connector-owned tables and never enter the ledger.
 */

import { bankActivityInvalidationPlan } from "./fin-account-links.js";

/**
 * What counts as money you HOLD.
 *
 * A card, a loan or a line of credit is money OWED, and the ledger schema
 * refuses by CHECK to record one as an asset. A checking or savings account is
 * money held. Everything else is `neither`, which is the honest value for an
 * account whose kind a source did not state: an unknown account must not be
 * counted as cash on the strength of a default. Both readers — the downloaded
 * file and the hosted feed — call this one function, because a second copy of
 * this rule is how a client's debts end up inflating their net position.
 */
export function balanceRoleFor(accountKind) {
  if (["card", "loan", "line_of_credit"].includes(accountKind)) return "liability";
  if (["checking", "savings"].includes(accountKind)) return "asset";
  return "neither";
}

/** Ledger rows written by this module always carry the tenant they belong to. */
export const DEFAULT_TENANT = "primary";
const ENTITY_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** D1 caps a batch; anything larger is split so a big first import still lands. */
const MAX_BATCH = 90;

function nowIso(now) {
  return now || new Date().toISOString();
}

/**
 * Run statements as one batch where the binding supports it, sequentially
 * otherwise. The test harness and the Worker take the same path through here.
 */
async function runAll(env, statements) {
  if (!statements.length) return;
  for (let i = 0; i < statements.length; i += MAX_BATCH) {
    const slice = statements.slice(i, i + MAX_BATCH);
    const prepared = slice.map(([sql, binds]) => env.DB.prepare(sql).bind(...binds));
    if (typeof env.DB.batch === "function") await env.DB.batch(prepared);
    else for (const statement of prepared) await statement.run();
  }
}

/**
 * The origin of everything in one import, validated once.
 *
 * `extracted` means a document was read and MUST name it. `feed` means a
 * connector reported it and MUST name the feed, which doubles as the scope key
 * so one equality match removes everything that connector ever wrote — the same
 * property `sources.name` gives the corpus.
 */
export function normaliseOrigin(origin = {}) {
  if (origin.provenance === "feed") {
    if (!origin.sourceFeed) throw new Error("a feed import must name the feed it came from");
    return { provenance: "feed", sourceDocUid: null, sourceFeed: String(origin.sourceFeed) };
  }
  if (!origin.sourceDocUid) throw new Error("a document import must name the document it was read from");
  return { provenance: "extracted", sourceDocUid: String(origin.sourceDocUid), sourceFeed: null };
}

/**
 * A transaction's stable identity.
 *
 * When the source gives one (an OFX FITID, a feed's own row id) it is used
 * directly, scoped to the account, because that is what the source guarantees
 * unique. When it does not — a CSV has no ids — the identity is the row's own
 * content plus its ordinal among identical rows in the same file, so two
 * genuinely identical transactions on the same day both survive while the same
 * file imported twice does not double.
 */
export function transactionUid(accountKey, txn, ordinal) {
  if (txn.externalId) return `${accountKey}:id:${txn.externalId}`.slice(0, 190);
  return `${accountKey}:line-v2:${fnv(transactionShape(txn))}:${ordinal}`;
}

/** Identity and ordinal grouping must use exactly the same normalization. */
export function transactionShape(txn) {
  return JSON.stringify([
    txn.postedOn || null,
    txn.amountMinor ?? null,
    txn.direction || null,
    String(txn.description || "").normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase(),
  ]);
}

// Legacy IDs used the CSV row number. Until their guarded re-key is reviewed,
// letting a v2 ID land beside them would silently double an overlapping export.
export const LEGACY_EXPORT_IDENTITY_WHERE = `provenance='extracted' AND external_id IS NULL
  AND superseded_by_id IS NULL
  AND substr(txn_uid,1,length(account_slug)+6)=account_slug || ':line:'`;

export async function bankExportIdentityNeedsReview(env, envelope, tenantId = DEFAULT_TENANT) {
  for (const account of envelope.accounts) {
    if (!account.transactions.some(txn => !txn.externalId)) continue;
    const row = await env.DB.prepare(`SELECT id FROM fin_transactions
      WHERE tenant_id=? AND account_slug=? AND ${LEGACY_EXPORT_IDENTITY_WHERE} LIMIT 1`)
      .bind(tenantId, account.accountKey).first();
    if (row) return true;
  }
  return false;
}

// A provider ID and an ID-less content ordinal cannot establish that two
// overlapping exports describe the same events. Refuse instead of merging
// by amount/date/payee, which would erase legitimate repeated purchases.
function exportOverlapQuery(account, tenantId) {
  const days = [account.periodStart, account.periodEnd, ...account.transactions.map(txn => txn.postedOn)].filter(Boolean).sort();
  const kinds = [...new Set(account.transactions.map(txn => txn.externalId ? 1 : 0))];
  return {
    sql: `SELECT id FROM fin_transactions WHERE tenant_id=? AND account_slug=?
      AND provenance='extracted' AND superseded_by_id IS NULL
      AND ((external_id IS NULL AND ?=1) OR (external_id IS NOT NULL AND ?=1))
      AND (? IS NULL OR posted_on IS NULL OR posted_on BETWEEN ? AND ?) LIMIT 1`,
    binds: [tenantId, account.accountKey, Number(kinds.includes(1)), Number(kinds.includes(0)),
      days[0] || null, days[0] || null, days.at(-1) || null],
  };
}

export async function bankExportOverlapNeedsReview(env, envelope, tenantId = DEFAULT_TENANT) {
  for (const account of envelope.accounts) {
    if (!account.transactions.length) continue;
    const { sql, binds } = exportOverlapQuery(account, tenantId);
    if (await env.DB.prepare(sql).bind(...binds).first()) return true;
  }
  return false;
}

export const BANK_EXPORT_OVERLAP_REVIEW_REASON = "Overlapping exports use different transaction identities. Keep both original exports and review their posting dates and bank transaction references to distinguish duplicate records from separate purchases. Reuse the original export format for this interval; ambiguous reconciliation requires a separately reviewed and approved repair. Identity rekey does not reconcile OFX with CSV. Do not delete or merge rows automatically.";
const overlapRefusal = () => ({ imported: false, refused: true, code: "bank_export_overlap_review_required",
  reason: `Nothing from this import was written. ${BANK_EXPORT_OVERLAP_REVIEW_REASON}` });

/** Identity for a statement period read out of one specific document. */
export function statementUid(accountKey, account, origin) {
  const scope = origin.sourceDocUid || origin.sourceFeed || "unknown";
  return `${accountKey}:${account.periodStart || "open"}:${account.periodEnd || "open"}:${fnv(scope)}`;
}

/** Small stable digest, for identity only. Mirrors ingest/bank-export.mjs. */
function fnv(text) {
  let hi = 0x811c9dc5, lo = 0x9dc5811c;
  const bytes = new TextEncoder().encode(String(text));
  for (const byte of bytes) {
    hi = Math.imul(hi ^ byte, 0x01000193) >>> 0;
    lo = Math.imul(lo + byte + 0x9e3779b9, 0x85ebca6b) >>> 0;
  }
  return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/**
 * A locator a person can act on: which file, and where inside it.
 * Never a credential, never an absolute path from the operator's machine.
 */
function locatorFor(envelope, part) {
  const label = envelope.sourceLabel ? String(envelope.sourceLabel).split(/[\\/]/).pop() : "bank export";
  // The transaction date at the end is evidence for the next import.
  return `${label.slice(0, Math.max(0, 299 - part.length))}#${part}`.slice(0, 300);
}

/**
 * Import one normalised bank-export envelope into the ledger.
 *
 * Returns a receipt naming what landed and what could not be read. It never
 * throws for a bad row: a row the parser could not read is a row, not an error.
 */
export function prepareBankExportImport(envelope, {
  tenantId = DEFAULT_TENANT,
  entitySlug = null,
  entityLabel = null,
  now = null,
  origin = null,
  uidForTransaction = transactionUid,
} = {}) {
  if (typeof entitySlug !== "string" || !ENTITY_SLUG.test(entitySlug)) {
    return {
      receipt: {
        imported: false,
        refused: true,
        reason: "an explicit valid entity_slug is required; no primary entity was assumed",
      },
      statements: [],
      transactionUids: [],
    };
  }
  if (!envelope?.ok) {
    return {
      receipt: { imported: false, refused: true, reason: envelope?.refusal || "the export could not be read" },
      statements: [],
      transactionUids: [],
    };
  }
  const stamp = nowIso(now);
  const source = normaliseOrigin(origin || {
    provenance: "extracted",
    sourceDocUid: envelope.sourceDocUid,
  });
  const statements = [];
  const receipt = {
    imported: true,
    refused: false,
    tenant_id: tenantId,
    entity_slug: entitySlug,
    sign_convention: envelope.signConvention,
    established_by: envelope.establishedBy || null,
    accounts: 0,
    statements: 0,
    transactions: 0,
    unread_lines: 0,
    balance_snapshots: 0,
  };
  const transactionUids = [];

  if (source.provenance === "extracted") {
    for (const account of envelope.accounts) {
      if (!account.transactions.some(txn => !txn.externalId)) continue;
      statements.push([
        `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM fin_transactions
          WHERE tenant_id=? AND account_slug=? AND ${LEGACY_EXPORT_IDENTITY_WHERE})
          THEN 1 ELSE json_extract('bank export identity review required','$') END AS identity_guard`,
        [tenantId, account.accountKey],
      ]);
    }
  }
  statements.push(entityStatement(tenantId, entitySlug, entityLabel, source, stamp));

  for (const account of envelope.accounts) {
    const accountKey = account.accountKey;
    const overlap = source.provenance === "extracted" ? exportOverlapQuery(account, tenantId) : null;
    receipt.accounts++;
    statements.push(accountStatement(tenantId, entitySlug, account, source, envelope, stamp));

    // A statement is a DOCUMENT covering a period. A feed reports activity and
    // issues no statement, so a feed import writes none: inventing one per sync
    // page would fill the close checklist with statements nobody ever received.
    if (source.provenance !== "feed" && account.periodStart && account.periodEnd) {
      statements.push(statementRow(tenantId, account, source, envelope, stamp));
      receipt.statements++;
    }
    if (account.ledgerBalanceMinor !== null && account.ledgerBalanceMinor !== undefined && account.balanceAsOf) {
      statements.push(balanceSnapshot(tenantId, account, source, envelope, stamp));
      receipt.balance_snapshots++;
    }
    if (account.periodEnd) {
      statements.push(coverageStatement(tenantId, account, source, envelope, stamp));
    }

    // Ordinals are per identical-content group, so two real transactions that
    // look the same on the same day both survive and the same file twice does
    // not double.
    const seen = new Map();
    const statementRef = source.provenance !== "feed" && account.periodStart && account.periodEnd
      ? statementUid(accountKey, account, source)
      : null;
    for (const txn of account.transactions) {
      const shapeKey = txn.externalId ? `id:${txn.externalId}` : transactionShape(txn);
      const ordinal = (seen.get(shapeKey) || 0);
      seen.set(shapeKey, ordinal + 1);
      const uid = uidForTransaction(accountKey, txn, ordinal);
      if (uid === null) { receipt.already_in_ledger = (receipt.already_in_ledger || 0) + 1; continue; }
      transactionUids.push(uid);
      if (txn.unparsedReason) receipt.unread_lines++;
      else receipt.transactions++;
      statements.push(transactionRow(tenantId, accountKey, uid, txn, statementRef, source, envelope, stamp, overlap));
    }
  }
  if (receipt.already_in_ledger) {
    const n = receipt.already_in_ledger;
    receipt.overlap_note = `${n} ${n === 1 ? "line" : "lines"} may repeat payments from an earlier file. Each pair of lines was counted once. Check the matches against your bank statement.`;
  }
  return { receipt, statements, transactionUids };
}

// A two-date CSV used the purchase day in 0.4.80. Match that original
// identity (including description) once, even if posting took weeks. Since
// the switch, the locator records the purchase day separately. Never use
// an earlier payment's posting day as proof of another purchase.
function matchPurchaseDays(key, mine, stored, known, assigned, matched) {
  const dated = mine.filter(r => r.txn.transactionOn && !r.txn.externalId);
  if (!dated.length) return;
  const byShape = new Map(), occupied = new Set(stored.map(r => r.uid));
  const group = uid => uid.slice(0, uid.lastIndexOf(':'));
  for (const row of stored) {
    const purchase = /^, transaction date (\d{4}-\d{2}-\d{2})$/.exec(row.detail)?.[1];
    const shape = group(row.uid) + '|' + (purchase || '');
    if (!byShape.has(shape)) byShape.set(shape, []);
    byShape.get(shape).push(row.uid);
  }
  const next = new Map();
  for (const { txn, uid } of dated) {
    const shape = group(uid);
    const exact = byShape.get(shape + '|' + txn.transactionOn)?.pop();
    if (exact) { assigned.set(txn, exact); continue; }
    const prior = transactionUid(key, { ...txn, postedOn: txn.transactionOn }, 0);
    const legacy = byShape.get(group(prior) + '|')?.pop();
    if (legacy) {
      matched.add(legacy);
      if (txn.postedOn === txn.transactionOn) assigned.set(txn, legacy);
      else known.add(txn);
      continue;
    }
    // Different purchase days can share a posting day, shop and amount.
    // Allocate an unused ordinal if an earlier download already used ours.
    let ordinal = next.get(shape) || 0;
    while (occupied.has(shape + ':' + ordinal)) ordinal++;
    const available = shape + ':' + ordinal;
    next.set(shape, ordinal + 1);
    occupied.add(available);
    assigned.set(txn, available);
  }
}

// A bank may pad a check number or spell the label differently. A store
// number, card suffix or date alone is not a check number.
function checkNumber(description) {
  // A "check card" purchase is no check.
  const label = /^\s*(?:paid\s+)?(?:check|cheque|chk)(?=\b|\d)(?![\s-]*(?:card|crd|cd)\b)/i.exec(description ?? "");
  if (!label) return;
  // A check without a readable number can still be an uncertain match. So can one with more
  // than seven digits: that is the bank's own trace number, and it may change.
  return /^(?:\s+paid)?(?:\s+(?:no\.?|number|num))?[\s:#-]*0*([1-9]\d{0,6})\b(?![/.\-]\d)/i
    .exec(description.slice(label[0].length))?.[1] ?? "";
}

/**
 * A second download of one account can name the same payment in other words, on its purchase day, or under a new bank
 * number. That is not a second payment. So a row the ledger does not know takes the place of one stored row of the
 * same amount and direction that this file does not name: the same day first, then in order within five days. Pairs
 * are one to one and never inside one file. Different explicit check numbers always mean separate payments.
 * One of the two days must lie in the time the other file covers, so the next month is all new.
 */
export async function rowsAlreadyStored(env, envelope, options = {}) {
  const known = new Set(), assigned = new Map(), rows = [];
  prepareBankExportImport(envelope, { ...options, uidForTransaction: (key, txn, ordinal) => {
    const uid = transactionUid(key, txn, ordinal);
    if (!txn.unparsedReason && txn.postedOn && txn.amountMinor) rows.push({ key, txn, uid, day: txn.postedOn, kind: `${txn.amountMinor}|${txn.direction}` });
    return uid;
  } });
  for (const key of new Set(rows.map(r => r.key))) {
    const mine = rows.filter(r => r.key === key), days = mine.map(r => r.day).sort(), first = days[0], last = days.at(-1);
    const read = async sql => (await env.DB.prepare(sql).bind(options.tenantId || DEFAULT_TENANT, key).all()).results;
    const stored = await read(`SELECT txn_uid AS uid,posted_on AS day,external_id,payee,description,substr(source_locator,-29) AS detail,amount_minor || '|' || direction AS kind FROM fin_transactions
      WHERE tenant_id=? AND account_slug=? AND provenance='extracted' AND removed_at IS NULL AND superseded_by_id IS NULL
        AND amount_minor>0 AND posted_on IS NOT NULL ORDER BY posted_on,id`);
    const earlier = await read(`SELECT period_start,period_end FROM fin_statements
      WHERE tenant_id=? AND account_slug=? AND provenance='extracted' AND superseded_by_id IS NULL`);
    const inFile = day => day >= first && day <= last, inEarlier = day => earlier.some(p => day >= p.period_start && day <= p.period_end);
    // The same account shows the same amounts on the same days. A file without most of them is another account's.
    const amounts = new Set(stored.filter(r => inFile(r.day)).map(r => r.kind)), here = new Set(mine.map(r => r.kind));
    const seen = [...amounts].filter(kind => here.has(kind)).length;
    if (amounts.size >= 5 && seen < amounts.size / 2) return { known, refusal: { imported: false, refused: true, code: "bank_export_other_account",
      reason: `Nothing from this import was written. "${key}" already holds ${amounts.size} different amounts from ${first} to ${last}, and only ${seen} of them are in this file. It looks like the file of another account. Load it under that account's own name.` } };
    const named = new Set(), held = new Set(stored.map(r => r.uid)), free = new Map(), fresh = new Map();
    matchPurchaseDays(key, mine, stored, known, assigned, named);
    for (const r of mine) if (!known.has(r.txn)) named.add(assigned.get(r.txn) ?? r.uid);
    // Numbered bank rows may be renumbered, but distinct payees are evidence of separate payments.
    const byPayee = mine.every(r => r.txn.externalId && r.txn.payee) && stored.every(r => r.external_id && r.payee);
    const byPurchase = mine.every(r => !r.txn.externalId && r.txn.transactionOn);
    // Keep purchases from consuming a different check of the same amount.
    const checks = list => {
      const kinds = new Set();
      for (const r of list) {
        r.check = checkNumber((r.txn ?? r).description);
        if (r.check !== undefined) kinds.add(r.kind);
      }
      return kinds;
    };
    const before = checks(stored), after = checks(mine);
    const add = (map, r) => {
      let key = r.kind;
      if (byPayee) key += '|' + (r.txn?.payee ?? r.payee).trim().toLowerCase();
      // Preserve a distinct purchase day even when two payments post together.
      if (byPurchase) key += '|' + (r.txn?.transactionOn ?? /, transaction date (\d{4}-\d{2}-\d{2})$/.exec(r.detail)?.[1]);
      if (!byPayee && r.check !== undefined && before.has(r.kind) && after.has(r.kind)) key += '|check';
      if (map.has(key)) map.get(key).push(r); else map.set(key, [r]);
    };
    for (const r of stored) if (!named.has(r.uid)) add(free, r);
    for (const r of mine) if (!known.has(r.txn) && !held.has(assigned.get(r.txn) ?? r.uid) &&
      (byPurchase || !assigned.has(r.txn))) add(fresh, r);
    const pair = (news, olds) => {
      const match = (r, s) => { known.add(r.txn); named.add(s.uid); };
      const left = news.filter(r => {
        const at = olds.findIndex(s => s.day === r.day);
        if (at >= 0) match(r, olds.splice(at, 1)[0]);
        return at < 0;
      }).sort((a, b) => (a.day > b.day) - (a.day < b.day));
      for (let i = 0, j = 0; i < left.length && j < olds.length;) {
        const apart = (Date.parse(left[i].day) - Date.parse(olds[j].day)) / 86400000;
        if (Math.abs(apart) <= 5 && (inFile(olds[j].day) || inEarlier(left[i].day))) match(left[i++], olds[j++]);
        else if (apart < 0) i++;
        else j++;
      }
    };
    for (const [kind, news] of fresh) {
      const olds = free.get(kind) || [];
      if (!news.some(r => r.check) || !olds.some(r => r.check)) { pair(news, olds); continue; }
      // Pair like numbers first, before an uncertain line can take a known
      // check's place. Afterwards only a missing number permits a fallback.
      const prior = Map.groupBy(olds, r => r.check);
      for (const [number, group] of Map.groupBy(news, r => r.check)) pair(group, prior.get(number) || []);
      const left = news.filter(r => !known.has(r.txn)), open = olds.filter(r => !named.has(r.uid));
      pair(left.filter(r => r.check), open.filter(r => !r.check));
      pair(left.filter(r => !r.check), open.filter(r => r.check));
    }
  }
  const uidForTransaction = (key, txn, ordinal) => known.has(txn) ? null : assigned.get(txn) ?? transactionUid(key, txn, ordinal);
  return { known, refusal: null, uidForTransaction };
}

/**
 * Execute the plan through the established ledger boundary.
 *
 * Owner-session imports use `prepareBankExportImport` directly so their
 * single-use preview claim, all ledger rows, one activity event, and the
 * response-loss receipt can share one D1 transaction. The operator and hosted
 * feed paths continue through this function and keep their existing bounded
 * multi-batch behavior.
 */
export async function importBankExport(env, envelope, options = {}) {
  const stored = options.origin?.provenance === "feed" ? null : await rowsAlreadyStored(env, envelope, options);
  const plan = prepareBankExportImport(envelope, stored
    ? { ...options, uidForTransaction: stored.uidForTransaction }
    : options);
  if (!plan.receipt.imported) return plan.receipt;
  if (stored?.refusal) return stored.refusal;
  if (options.origin?.provenance !== "feed" &&
      await bankExportIdentityNeedsReview(env, envelope, options.tenantId)) {
    return { imported: false, refused: true, code: "bank_export_identity_review_required",
      reason: "Existing bank-export rows need identity recovery. Run brain ledger rekey <manifest> --account <account> --preview, then review each page before --apply --approve <hash>. Imports remain blocked until recovery completes." };
  }
  if (options.origin?.provenance !== "feed" &&
      await bankExportOverlapNeedsReview(env, envelope, options.tenantId)) return overlapRefusal();
  if (options.origin?.provenance !== "feed") {
    const refusal = await fileAccountRefusal(env, envelope, options);
    if (refusal) return refusal;
  }
  // Every extracted-import caller shares this authority. Keep projection debt
  // in the first batch that can change account or transaction inventory so a
  // failed fence cannot leave a ready document describing the old inventory.
  // Feed imports retain their provider-owned promotion and writer boundary.
  const statements = options.origin?.provenance === "feed"
    ? plan.statements
    : [...bankActivityInvalidationPlan({ at: nowIso(options.now) }), ...plan.statements];
  await runAll(env, statements);
  return plan.receipt;
}

/**
 * A file lands under the company and the account name a person types. A slip there would be taken without a word and
 * show up later as doubled months or as a tie that cannot be made, so the slips that can be seen are refused here.
 */
async function fileAccountRefusal(env, envelope, { tenantId = DEFAULT_TENANT, entitySlug, entityLabel = null } = {}) {
  const refused = (code, reason) => ({ imported: false, refused: true, code, reason: `Nothing from this import was written. ${reason}` });
  const read = async (sql, ...binds) => (await env.DB.prepare(sql).bind(tenantId, ...binds).all()).results;
  const companies = (await read("SELECT entity_slug FROM fin_entities WHERE tenant_id=? AND superseded_by_id IS NULL ORDER BY entity_slug")).map(e => e.entity_slug);
  if (companies.length && !companies.includes(entitySlug) && !entityLabel) {
    return refused("company_unknown", `There is no company "${entitySlug}" here, only: ${companies.join(", ")}. Use one of these. For a new company add --entity-label "<its name>".`);
  }
  const accounts = await read("SELECT account_slug,entity_slug,feed_mode FROM fin_accounts WHERE tenant_id=? AND superseded_by_id IS NULL");
  for (const account of envelope.accounts) {
    const name = account.accountKey, held = accounts.find(a => a.account_slug === name);
    if (held?.feed_mode === "live") return refused("account_is_live", `"${name}" is the live bank link itself. Load the file under a name of its own, then tie the two with brain ledger link-accounts.`);
    if (held?.entity_slug && held.entity_slug !== entitySlug) {
      return refused("account_has_other_company", `"${name}" is kept under the company "${held.entity_slug}", not "${entitySlug}". Use --entity ${held.entity_slug}, or take it out first with brain ledger remove-import.`);
    }
    // A name that is not here yet: are these payments here already, under the name of another file account?
    const rows = account.transactions.filter(t => t.postedOn && t.amountMinor && !t.unparsedReason), days = rows.map(t => t.postedOn).sort();
    if (held || new Set(rows.map(t => t.amountMinor)).size < 5) continue;
    const mine = new Set(rows.map(t => `${t.postedOn}|${t.amountMinor}|${t.direction}`)), shared = new Map();
    for (const r of await read(`SELECT DISTINCT account_slug,posted_on || '|' || amount_minor || '|' || direction AS payment FROM fin_transactions
      WHERE tenant_id=? AND provenance='extracted' AND removed_at IS NULL AND superseded_by_id IS NULL AND amount_minor>0 AND posted_on BETWEEN ? AND ?`,
    days[0], days.at(-1))) if (mine.has(r.payment)) shared.set(r.account_slug, (shared.get(r.account_slug) || 0) + 1);
    const twin = [...shared].find(([, n]) => n >= mine.size * 0.8);
    if (twin) return refused("file_already_loaded", `${twin[1]} of its ${mine.size} payments are already here under the name "${twin[0]}". One bank account keeps one name: load this file as ${twin[0]}.`);
  }
  return null;
}

/* ------------------------------------------------------------ row builders */

function entityStatement(tenantId, entitySlug, entityLabel, source, stamp) {
  // The scope is the owner's choice of where these records belong, not a figure
  // read out of the file, so it is recorded as owner_stated. Inserted only when
  // absent: an import must never rewrite a scope the owner already named.
  return [
    `INSERT INTO fin_entities
       (tenant_id, entity_slug, legal_name, display_label, kind, provenance, basis_state, recorded_at)
     SELECT ?, ?, ?, ?, 'business', 'owner_stated', 'confirmed', ?
     WHERE NOT EXISTS (
       SELECT 1 FROM fin_entities WHERE tenant_id = ? AND entity_slug = ? AND superseded_by_id IS NULL
     )`,
    [tenantId, entitySlug, entityLabel || entitySlug, entityLabel, stamp, tenantId, entitySlug],
  ];
}

function accountStatement(tenantId, entitySlug, account, source, envelope, stamp) {
  return [
    `INSERT INTO fin_accounts
       (tenant_id, account_slug, entity_slug, institution, label, account_kind, balance_role, mask,
        currency, feed_mode, status, external_ref, provenance, source_doc_uid, source_locator,
        source_feed, basis_state, recorded_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,'open',?,?,?,?,?,'confirmed',?)
     ON CONFLICT (tenant_id, account_slug) WHERE superseded_by_id IS NULL DO UPDATE SET
       institution = COALESCE(excluded.institution, fin_accounts.institution),
       label = COALESCE(excluded.label, fin_accounts.label),
       account_kind = excluded.account_kind,
       balance_role = excluded.balance_role,
       -- A replacement provider reference must not inherit an older review.
       external_ref = COALESCE(excluded.external_ref, fin_accounts.external_ref),
       mask = COALESCE(excluded.mask, fin_accounts.mask),
       currency = excluded.currency,
       source_doc_uid = excluded.source_doc_uid,
       source_locator = excluded.source_locator,
       source_feed = excluded.source_feed,
       recorded_at = excluded.recorded_at`,
    [
      tenantId, account.accountKey, entitySlug, account.institution || null,
      account.label || (account.mask ? `account ending ${account.mask}` : null),
      account.accountKind, account.balanceRole, account.mask || null,
      account.currency || "USD",
      source.provenance === "feed" ? "live" : "manual",
      account.externalRef || null,
      source.provenance, source.sourceDocUid, locatorFor(envelope, "account"),
      source.sourceFeed, stamp,
    ],
  ];
}

function statementRow(tenantId, account, source, envelope, stamp) {
  const uid = statementUid(account.accountKey, account, source);
  // parse_state is `parsed` only because a closing balance was actually read.
  // Received is not read and read is not reconciled; the schema keeps those
  // three apart and this is the one place they could be conflated.
  const parsed = account.ledgerBalanceMinor !== null && account.ledgerBalanceMinor !== undefined;
  return [
    `INSERT INTO fin_statements
       (tenant_id, statement_uid, account_slug, period_start, period_end, opening_balance_minor,
        closing_balance_minor, currency, line_count_stated, parse_state, received_at, parsed_at,
        provenance, source_doc_uid, source_locator, source_feed, basis_state, recorded_at)
     VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,'confirmed',?)
     ON CONFLICT (tenant_id, statement_uid) WHERE superseded_by_id IS NULL DO UPDATE SET
       closing_balance_minor = excluded.closing_balance_minor,
       line_count_stated = excluded.line_count_stated,
       parse_state = excluded.parse_state,
       parsed_at = excluded.parsed_at,
       recorded_at = excluded.recorded_at`,
    [
      tenantId, uid, account.accountKey, account.periodStart, account.periodEnd,
      parsed ? account.ledgerBalanceMinor : null,
      account.currency || "USD",
      account.transactions.length,
      parsed ? "parsed" : "received",
      stamp, parsed ? stamp : null,
      source.provenance, source.sourceDocUid, locatorFor(envelope, "statement"),
      source.sourceFeed, stamp,
    ],
  ];
}

function balanceSnapshot(tenantId, account, source, envelope, stamp) {
  const fileLiability = source.provenance === 'extracted' && balanceRoleFor(account.accountKind) === 'liability';
  const provedSign = ['position','owed_positive'].includes(account.balanceSignBasis);
  const inferredPosition = fileLiability && provedSign ?
    (account.balanceSignBasis === 'position' ? account.ledgerBalanceMinor : -account.ledgerBalanceMinor) : null;
  const position = fileLiability ? inferredPosition : account.providerPositionMinor;
  const hasPosition = fileLiability || Object.hasOwn(account, "providerPositionMinor");
  const unproved = account.balanceOrderUnproved ? 'Running-balance order on the latest posting date is unproved.' :
    fileLiability && !provedSign ? 'Liability balance sign is unproved: does the statement show signed position or positive amount owed?' : null;
  const cell=account.balanceSource;
  let locator=locatorFor(envelope, "balance");
  // Older clients can still send readable figures, but cannot inherit proof
  // from a parser they did not run. Persist the exact cell only when it agrees
  // with this envelope's amount and date; legacy #balance stays distinguishable.
  if (source.provenance==='extracted' && cell?.minor===account.ledgerBalanceMinor && cell?.date===account.balanceAsOf) {
    if (cell.format==='ofx') locator+='/LEDGERBAL/BALAMT';
    if (cell.format==='csv' && Number.isSafeInteger(cell.row) && cell.row>=2 &&
        Number.isSafeInteger(cell.column) && cell.column>=1 &&
        account.transactions.map(t=>t.postedOn).filter(Boolean).sort().at(-1)===cell.date)
      locator+=`/csv/row-${cell.row}/column-${cell.column}`;
  }
  if (hasPosition && position !== null && !Number.isSafeInteger(position))
    throw new Error("provider balance position must use exact minor units");
  return [
    `INSERT INTO fin_balance_snapshots
       (tenant_id, account_slug, as_of_date, current_minor, available_minor, currency,
        provenance, source_doc_uid, source_locator, source_feed, basis_state, recorded_at, unparsed_reason${hasPosition ? ', provider_position_minor' : ''})
     VALUES (?,?,?,?,?,?,?,?,?,?,?, ?,?${hasPosition ? ',?' : ''})
     ON CONFLICT (tenant_id, account_slug, as_of_date, provenance) DO UPDATE SET
       current_minor = excluded.current_minor,
       available_minor = excluded.available_minor,
       source_doc_uid = excluded.source_doc_uid,
       source_locator = excluded.source_locator,
       recorded_at = excluded.recorded_at, basis_state = excluded.basis_state,
       unparsed_reason = excluded.unparsed_reason${hasPosition ? ', provider_position_minor = excluded.provider_position_minor' : ''}`,
    [
      tenantId, account.accountKey, account.balanceAsOf,
      fileLiability && provedSign ? -position : account.ledgerBalanceMinor,
      account.availableBalanceMinor ?? null,
      account.currency || "USD",
      source.provenance, source.sourceDocUid, locator,
      source.sourceFeed, unproved ? 'proposed' : 'confirmed', stamp, unproved,
      ...(hasPosition ? [position] : []),
    ],
  ];
}

/**
 * One sentence saying what the direction of these amounts actually rests on.
 *
 * `verified` was checked against balances the source itself stated, `stated`
 * means the file named the direction of every row outright, and `trusted` means
 * a format specification said so and nothing checked it. A source that offers
 * no basis at all gets no sentence rather than a reassuring one.
 */
function directionSentence(account) {
  if (account.directionBasis === "verified") {
    return "The direction of every amount was verified against the source's own balances.";
  }
  if (account.directionBasis === "stated") {
    return "The direction of every amount is stated by the source itself, row by row.";
  }
  if (account.directionBasis === "trusted") {
    return "The direction of every amount was taken on trust from the format's own specification and was NOT verified against a balance.";
  }
  return null;
}

function coverageStatement(tenantId, account, source, envelope, stamp) {
  // `partial` and a through-date, never `complete`: one export proves the days
  // it covers and says nothing about the days on either side of it.
  // Enlarging the observed envelope invalidates a prior complete claim. A
  // contained export retains its independent basis verbatim. The old importer
  // overwrote that basis even for complete rows, so those legacy claims also
  // require review rather than acquiring authority from another partial file.
  const unread = account.transactions.filter((t) => t.unparsedReason).length;
  const note = [
    `Read from a bank export covering ${account.periodStart || "an unstated start"} to ${account.periodEnd}.`,
    unread ? `${unread} line(s) in it could not be read and are recorded as unread.` : null,
    // WHETHER THE DIRECTIONS WERE CHECKED, SAID IN THE LEDGER ITSELF.
    //
    // A receipt printed in a terminal is read once by one person. This sentence
    // is read by whoever asks the brain about the account, months later, which
    // is the only audience that matters. An unverified reading presented
    // identically to a verified one is the dishonesty this product exists to
    // avoid, and one plain sentence in the column the schema already reserves
    // for plain sentences is the whole cost of avoiding it.
    directionSentence(account),
  ].filter(Boolean).join(" ");
  return [
    `INSERT INTO fin_account_coverage
       (tenant_id, account_slug, coverage_status, covered_from, covered_to, basis_note, computed_at,
        provenance, source_doc_uid, source_locator, source_feed, basis_state, recorded_at)
     VALUES (?,?,'partial',?,?,?,?,?,?,?,?,'confirmed',?)
     ON CONFLICT (tenant_id, account_slug) WHERE superseded_by_id IS NULL DO UPDATE SET
       coverage_status = CASE WHEN fin_account_coverage.coverage_status='complete'
         AND (fin_account_coverage.covered_from IS NULL OR fin_account_coverage.covered_to IS NULL
           OR excluded.covered_from IS NULL OR excluded.covered_from < fin_account_coverage.covered_from
           OR excluded.covered_to > fin_account_coverage.covered_to
           OR fin_account_coverage.basis_note LIKE 'Read from a bank export covering %')
         THEN 'partial' ELSE fin_account_coverage.coverage_status END,
       covered_from = MIN(COALESCE(fin_account_coverage.covered_from, excluded.covered_from), excluded.covered_from),
       covered_to = MAX(COALESCE(fin_account_coverage.covered_to, excluded.covered_to), excluded.covered_to),
       basis_note = CASE WHEN fin_account_coverage.coverage_status='complete'
         AND fin_account_coverage.covered_from IS NOT NULL AND fin_account_coverage.covered_to IS NOT NULL
         AND excluded.covered_from >= fin_account_coverage.covered_from
         AND excluded.covered_to <= fin_account_coverage.covered_to
         AND COALESCE(fin_account_coverage.basis_note,'') NOT LIKE 'Read from a bank export covering %'
         THEN fin_account_coverage.basis_note ELSE excluded.basis_note END,
       computed_at = excluded.computed_at,
       recorded_at = excluded.recorded_at`,
    [
      tenantId, account.accountKey, account.periodStart || null, account.periodEnd, note, stamp,
      source.provenance === "feed" ? "feed" : "derived",
      source.provenance === "feed" ? null : source.sourceDocUid,
      locatorFor(envelope, "coverage"),
      source.sourceFeed, stamp,
    ],
  ];
}

function transactionRow(tenantId, accountKey, uid, txn, statementRef, source, envelope, stamp, overlap) {
  const unread = Boolean(txn.unparsedReason);
  const purchase = txn.transactionOn ?? txn.transactionDateRaw;
  const locator = txn.locator || "line";
  const detail = (envelope.format === "csv" || (!envelope.format && txn.transactionOn)) && typeof purchase === "string" &&
    /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})$/.test(purchase)
    ? `${locator}, transaction date ${purchase}` : locator;
  // Guard each transaction write inside its D1 batch, not only the preview
  // or first chunk. A racing import must not land another identity alongside
  // this event after the preflight read. json_extract intentionally aborts.
  const guardedUid = overlap ? `CASE WHEN NOT EXISTS (${overlap.sql}) THEN ? ELSE json_extract('bank export overlap review required','$') END` : '?';
  return [
    `INSERT INTO fin_transactions
       (tenant_id, txn_uid, account_slug, posted_on, amount_minor, direction, raw_amount_minor,
        raw_sign_convention, currency, description, payee, pending, statement_uid, external_id,
        provenance, source_doc_uid, source_locator, source_feed, basis_state, unparsed_reason, recorded_at,
        category_basis_state)
     VALUES (?,${guardedUid},?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT (tenant_id, txn_uid) WHERE superseded_by_id IS NULL DO UPDATE SET
       posted_on = excluded.posted_on,
       amount_minor = excluded.amount_minor,
       direction = excluded.direction,
       raw_amount_minor = excluded.raw_amount_minor,
       raw_sign_convention = excluded.raw_sign_convention,
       description = excluded.description,
       payee = excluded.payee,
       pending = excluded.pending,
       statement_uid = COALESCE(excluded.statement_uid, fin_transactions.statement_uid),
       basis_state = excluded.basis_state,
       unparsed_reason = excluded.unparsed_reason,
       category_basis_state = CASE WHEN fin_transactions.category_basis_state='confirmed' THEN 'confirmed'
         WHEN excluded.provenance='feed' THEN 'proposed'
         ELSE fin_transactions.category_basis_state END,
       source_doc_uid = excluded.source_doc_uid,
       source_locator = excluded.source_locator,
       recorded_at = excluded.recorded_at`,
    [
      tenantId, ...(overlap?.binds || []), uid, accountKey,
      txn.postedOn || null,
      unread ? null : txn.amountMinor,
      unread ? null : txn.direction,
      unread ? null : txn.rawAmountMinor,
      unread ? null : envelope.signConvention,
      txn.currency || envelope.currency || accountCurrency(envelope, accountKey),
      txn.description || null,
      txn.payee || null,
      txn.pending ? 1 : 0,
      statementRef,
      txn.externalId || null,
      source.provenance, source.sourceDocUid, locatorFor(envelope, detail),
      source.sourceFeed,
      unread ? "unparsed" : "confirmed",
      unread ? txn.unparsedReason : null,
      stamp,
      source.provenance === "feed" ? "proposed" : null,
    ],
  ];
}

function accountCurrency(envelope, accountKey) {
  return envelope.accounts.find((a) => a.accountKey === accountKey)?.currency || "USD";
}
