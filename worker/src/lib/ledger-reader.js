import { decisionLinkTable, feedImportCtes } from './feed-replaces-import.js';
import { importedCopyCtes, importedRowsLeftOutCte } from './feed-import-copies.js';
import { simpleFinHistoryCoverageSql, proposedSimpleFinRepeat } from './simplefin-ledger.js';
import { moneyAccount } from './money-format.js';
import { positionInputs } from './money-balance-evidence.js';
import { DEFAULT_TENANT } from "./fin-d1.js";
import { ledgerDay, shiftLedgerDay } from "./ledger-question.js";
import { sameAccountLink } from "./fin-account-links.js";
import { accountKindReviewSql, applyAccountKindReview } from "./fin-account-kinds.js";
import { SIMPLEFIN_POSTED_HISTORY_REVISION } from "./bank-feed-profiles.js";
import { assignedMoneyFeedSyncSql, moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { readWithOptionalPlaidTransferEvidence } from './transfer-group-label.js';

// Only case and whitespace are interchangeable in posting identity. Keep
// merchant words and reference digits intact, and never match missing text.
const postingTextSql = column => {
  let sql = `lower(COALESCE(${column},''))`;
  for (const code of [9, 10, 13]) sql = `replace(${sql},char(${code}),' ')`;
  for (let n = 0; n < 3; n++) sql = `replace(${sql},'  ',' ')`;
  return `trim(${sql})`;
};
// Only an attached comparison can disclose an uncertain hold to the owner.
// Without it, an equal amount and day alone cannot identify a duplicate.
export const reviewableBankPosting = `t.source_provider='simplefin' AND
    (t.tenant_id,t.account_slug,t.source_feed,t.currency) IN (
      SELECT b.tenant_id,b.account_slug,'bank-feed:'||b.item_ref,b.currency
      FROM main.bank_balance_checks b JOIN main.bank_feed_items i
        ON i.tenant_id=b.tenant_id AND i.item_ref=b.item_ref AND i.removed_at IS NULL
      WHERE b.provider='simplefin' AND b.identity_json IS NOT NULL)`;

// Before migration 93 there is no attached comparison. Retry the complete
// read (including both sides of a batch) with no reviewable bank postings.
// The independent balance-check read must still report the missing evidence.
export async function readWithPostingChecks(sql, run) {
  const missing = message => /no such table:\s*(?:main\.)?bank_balance_checks\b/i.test(message || '');
  const projection = `(${reviewableBankPosting}) AS reviewable`;
  const statements = Array.isArray(sql) ? sql : [sql];
  if (!statements.some(query => query.includes(projection))) return run(sql);
  try {
    const result = await run(sql);
    const failed = (Array.isArray(result) ? result : [result]).filter(part => part?.success === false);
    if (!failed.length || !failed.every(part => missing(part.error))) return result;
  } catch (error) {
    if (!missing(error?.message) && !missing(error?.cause?.message)) throw error;
  }
  const legacy = statements.map(query => query.replace(projection, '(0) AS reviewable'));
  return run(Array.isArray(sql) ? legacy : legacy[0]);
}

// The signed same-day group on an approved link may have different
// references in the file. Keep the larger group (live on ties). Compute
// counts on the existing reader input, without expanding another copy of
// the whole money query or overriding an explicit owner spending decision.
export const linkedFileCounts = `count(*) FILTER (WHERE t.feed_mode='manual') OVER same_day AS file_count,
      count(*) FILTER (WHERE t.feed_mode='live' AND t.reviewable) OVER same_day AS bank_count,
      max(coalesce(f.decided,0) OR coalesce(p.named,0)) OVER same_day AS group_decided`;
export const linkedFileWindow = `WINDOW same_day AS
    (PARTITION BY t.tenant_id,t.account_identity,t.posted_on,t.direction,t.currency,t.amount_minor)`;
export const linkedFileHold = `t.identity_basis='owner_link' AND t.amount_minor>0
    AND (t.feed_mode='manual' OR t.reviewable)
    AND NOT t.group_decided AND t.bank_count>0 AND t.file_count>0 AND (t.feed_mode='live')=(t.file_count>t.bank_count)`;

// A larger file group already set the smaller bank group aside for
// review. Never also deduct inferred copies from the retained file.
export const linkedCopy = `t.source_duplicate AND
    (t.group_decided OR t.bank_count=0 OR t.file_count<=t.bank_count)`;

// A bank's own download often wraps the text that the live feed shows in its own
// bookkeeping: "ACH DEBIT <text> 1234567", "<text> CONF# 1234567". The text must
// appear whole and unchanged. Anything around it that is not one of these words
// or a plain number is a difference, and no match.
const BOOKKEEPING_WORDS = ['ach', 'debit', 'credit', 'online', 'banking', 'pos', 'purchase', 'checkcard', 'withdrawal', 'deposit',
  'teller', 'conf', 'confirmation', 'ref', 'reference', 'trace', 'ppd', 'ccd', 'web', 'id', 'no'];
const withoutBookkeepingSql = text => {
  // Two spaces between words let neighbouring words be removed one by one.
  let sql = `(' '||replace(replace(${text},'#',''),' ','  ')||' ')`;
  for (const word of BOOKKEEPING_WORDS) sql = `replace(${sql},' ${word} ','')`;
  for (let digit = 0; digit < 10; digit++) sql = `replace(${sql},'${digit}','')`;
  return `trim(${sql})`;
};
const bankWrapsTextSql = (file, feed) => {
  const at = `instr(' '||${file}||' ',' '||${feed}||' ')`;
  return `(${at}>0 AND ${withoutBookkeepingSql(feed)} GLOB '*[a-z]*'
        AND ${withoutBookkeepingSql(`(substr(${file},1,${at}-1)||' '||substr(${file},${at}+length(${feed})))`)}='')`;
};
// Both the SQL tool and the owner ledger reader use the same posting proof.
// Grouped row ids retain integer affinity for SQLite's endpoint indexes.
export function linkedPostingMatchCtes(source) {
  return `mq_posting_identity AS MATERIALIZED (
  SELECT CAST(min(id) AS INTEGER) AS id,count(*) AS posting_count,
    max(reviewable) AS bank_review,tenant_id,account_identity,account_slug,feed_mode,posted_on,amount_minor,direction,currency,
    ${postingTextSql('description')} AS description_key,${postingTextSql('payee')} AS payee_key
  FROM ${source} WHERE identity_basis='owner_link' AND amount_minor>0
    AND direction IS NOT NULL AND currency IS NOT NULL AND date(posted_on,'+0 days')=posted_on
  GROUP BY tenant_id,account_identity,account_slug,feed_mode,posted_on,amount_minor,direction,currency,description_key,payee_key
), mq_source_matches AS MATERIALIZED (
  -- A link proves account identity, not that every statement posting reached
  -- the feed. Require a one-to-one posting match within three calendar days.
  SELECT t.id,p.id AS peer_id,p.account_slug,
    sum(p.posting_count) OVER (PARTITION BY t.id,p.account_slug) AS row_matches,
    sum(t.posting_count) OVER (PARTITION BY p.id,t.account_slug) AS peer_matches
  FROM mq_posting_identity t JOIN mq_posting_identity p
    ON p.tenant_id=t.tenant_id AND p.account_identity=t.account_identity AND p.account_slug<>t.account_slug
    AND t.feed_mode<>'live' AND p.feed_mode='live'
    -- A reviewable bank group settles same-day multiplicity below.
    -- Other links still use the exact one-to-one name when available.
    AND (p.bank_review IS NOT 1 OR p.posted_on<>t.posted_on)
    AND p.amount_minor=t.amount_minor AND p.direction=t.direction AND p.currency=t.currency
    AND p.posted_on BETWEEN date(t.posted_on,'-3 days') AND date(t.posted_on,'+3 days')
    AND CASE WHEN t.payee_key<>'' AND p.payee_key<>'' THEN t.payee_key=p.payee_key
      ELSE t.description_key<>'' AND p.description_key<>'' AND (t.description_key=p.description_key
        OR ${bankWrapsTextSql('t.description_key', 'p.description_key')}) END
)`;
}

const MAX_ACCOUNTS = 200;
const MAX_ROWS = 5000;
const validWindow = a => [a.covered_from, a.covered_to].every(day =>
  /^\d{4}-\d{2}-\d{2}$/.test(day || "") && Number.isFinite(Date.parse(day)) && ledgerDay(day) === day
) && a.covered_from <= a.covered_to;

async function rows(env, sql, binds) {
  const result = await env.DB.prepare(sql).bind(...binds).all();
  if (!Array.isArray(result?.results)) throw new Error("ledger read unavailable");
  return result.results;
}

// Labels identify transfer counterparts; provider references only validate the
// owner's saved link. Neither reference nor credential is exposed in citations.
const accountsSql = environment => `SELECT a.id,a.account_slug,a.entity_slug,e.kind AS entity_kind,e.display_label AS entity_label,a.mask,a.account_kind,a.institution,a.label,a.external_ref,a.source_feed,
      a.status,a.currency,a.feed_mode,a.balance_role,a.basis_state,c.coverage_status,c.covered_from,c.covered_to,
      CASE WHEN a.feed_mode='manual' AND a.basis_state='confirmed' AND c.basis_state='confirmed'
        AND c.coverage_status='partial' THEN (
        SELECT json_group_array(json_array(s.period_start,s.period_end))
        FROM fin_statements s
        WHERE s.tenant_id=a.tenant_id AND s.account_slug=a.account_slug
          AND s.superseded_by_id IS NULL AND s.basis_state='confirmed'
          AND s.provenance='extracted' AND s.source_feed IS NULL AND s.currency=a.currency
          AND s.line_count_stated>0 AND s.line_count_stated=(
            SELECT COUNT(*) FROM fin_transactions f
            WHERE f.tenant_id=s.tenant_id AND f.statement_uid=s.statement_uid
              AND f.account_slug=s.account_slug AND f.source_doc_uid=s.source_doc_uid
              AND f.provenance='extracted' AND f.source_feed IS NULL AND f.currency=s.currency
              AND f.raw_sign_convention='ofx_trnamt_negative_is_outflow'
              AND f.posted_on BETWEEN s.period_start AND s.period_end
              AND f.pending=0 AND f.basis_state='confirmed' AND f.unparsed_reason IS NULL
              AND f.superseded_by_id IS NULL AND f.removed_at IS NULL)
      ) END AS statement_periods,
      c.basis_state AS coverage_basis,${assignedMoneyFeedSyncSql(environment)} AS last_synced_at,i.status AS institution_status,
      b.state AS backfill_state,
      CASE WHEN NOT ${simpleFinHistoryCoverageSql()} THEN 1 ELSE 0 END AS gross_history_review_required,
      CASE WHEN (c.coverage_status='complete' AND c.basis_note LIKE 'Read from a bank export covering %')
        OR EXISTS (SELECT 1 FROM simplefin_account_assignments x
          WHERE x.tenant_id=a.tenant_id AND x.account_ref=a.external_ref
            AND a.source_feed=('bank-feed:'||x.item_ref) AND (
              NOT EXISTS (SELECT 1 FROM simplefin_sync_windows w WHERE w.tenant_id=x.tenant_id AND w.item_ref=x.item_ref)
              OR EXISTS (SELECT 1 FROM simplefin_sync_windows w WHERE w.tenant_id=x.tenant_id AND w.item_ref=x.item_ref
                AND (w.state<>'promoted' OR w.revision<>w.staging_revision OR w.errlist_json<>'[]'
                  OR substr(w.revision,1,${SIMPLEFIN_POSTED_HISTORY_REVISION.length})<>'${SIMPLEFIN_POSTED_HISTORY_REVISION}'))))
        THEN 1 ELSE 0 END AS coverage_review_required,
      CASE WHEN a.feed_mode='live' AND c.coverage_status='complete' AND c.covered_from IS NULL
        AND c.basis_state='confirmed' AND c.provenance='feed' AND c.source_feed=a.source_feed
        AND i.status='connected' AND i.removed_at IS NULL
        AND b.state='complete' AND b.provider_history_state='HISTORICAL_UPDATE_COMPLETE'
        AND b.unread_lines=0 AND b.requested_days BETWEEN 1 AND 730
        AND b.queued_at<=b.finished_at AND b.finished_at=i.last_synced_at
        AND substr(b.finished_at,1,10)=c.covered_to
        AND date(substr(b.queued_at,1,10),'+0 days')=substr(b.queued_at,1,10)
        AND NOT EXISTS (SELECT 1 FROM plaid_sync_windows w WHERE w.tenant_id=a.tenant_id AND w.item_ref=i.item_ref)
        AND NOT EXISTS (SELECT 1 FROM fin_transactions t WHERE t.tenant_id=a.tenant_id
          AND t.account_slug=a.account_slug AND t.superseded_by_id IS NULL AND t.removed_at IS NULL
          AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)})
        AND EXISTS (SELECT 1 FROM fin_balance_snapshots z WHERE z.tenant_id=a.tenant_id AND z.account_slug=a.account_slug
          AND ${moneyLedgerScopeSql('fin_balance_snapshots', 'z', environment)})
        AND NOT EXISTS (SELECT 1 FROM fin_balance_snapshots z WHERE z.tenant_id=a.tenant_id AND z.account_slug=a.account_slug
          AND ${moneyLedgerScopeSql('fin_balance_snapshots', 'z', environment)}
          AND (z.current_minor IS NULL OR z.current_minor<>0 OR COALESCE(z.available_minor,0)<>0
            OR z.basis_state<>'confirmed' OR z.currency<>'USD'))
        THEN date(substr(b.queued_at,1,10),printf('-%d days',b.requested_days-1)) END AS empty_provider_from,
      a.opened_on,a.closed_on,
      l.manual_account_slug AS link_manual,l.live_account_slug AS link_live,l.identity_json AS link_identity,
      ${accountKindReviewSql('a')} AS account_kind_review_json
    FROM fin_accounts a
    JOIN fin_entities e ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
      AND e.superseded_by_id IS NULL AND e.relationship='owned' AND e.basis_state='confirmed'
    LEFT JOIN fin_account_coverage c ON c.tenant_id=a.tenant_id AND c.account_slug=a.account_slug
      AND c.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_account_coverage', 'c', environment)}
    LEFT JOIN bank_feed_items i ON i.tenant_id=a.tenant_id AND a.source_feed=('bank-feed:'||i.item_ref)
    LEFT JOIN bank_feed_backfill b ON b.tenant_id=i.tenant_id AND b.item_ref=i.item_ref
    LEFT JOIN fin_account_links l ON l.tenant_id=a.tenant_id AND l.unlinked_at IS NULL
      AND (l.manual_account_slug=a.account_slug OR l.live_account_slug=a.account_slug)
      AND ${moneyLedgerScopeSql('fin_account_links', 'l', environment)}
    WHERE a.tenant_id=? AND a.superseded_by_id IS NULL
      AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
    ORDER BY a.entity_slug,a.account_slug LIMIT ?`;

export async function readEffectiveAccounts(env, { tenantId = env.BANK_FEED_TENANT || DEFAULT_TENANT } = {}) {
  return groupAccounts(await rows(env, accountsSql(moneyPlaidEnvironment(env)), [tenantId, MAX_ACCOUNTS + 1]));
}

// Disclosure-only owner inventory. Do not join these rows into accountsSql:
// that query and its atomic readback are the confirmed contributor boundary.
// Missing membership cannot establish a role; an explicitly unowned entity
// cannot enter even this inventory. No observations or source content is read.
export async function readUncertainScopeAccounts(env, { tenantId = env.BANK_FEED_TENANT || DEFAULT_TENANT } = {}) {
  const accounts = await rows(env, `SELECT a.account_slug,a.mask,a.label
    FROM fin_accounts a
    LEFT JOIN fin_entities e ON e.tenant_id=a.tenant_id AND e.entity_slug=a.entity_slug
      AND e.superseded_by_id IS NULL
    WHERE a.tenant_id=? AND a.superseded_by_id IS NULL
      AND ${moneyLedgerScopeSql('fin_accounts', 'a', moneyPlaidEnvironment(env))}
      AND (e.entity_slug IS NULL OR (e.relationship='owned' AND e.basis_state<>'confirmed'))
    ORDER BY a.entity_slug,a.account_slug LIMIT ?`, [tenantId, MAX_ACCOUNTS + 1]);
  if (accounts.length > MAX_ACCOUNTS) throw new Error('ledger disclosure account limit');
  return accounts;
}

// Some feeds send no account number field; the digits stand only at the end of the
// account name. Read them for the answer alone. The stored number stays empty: it is
// part of the identity the owner approved for a link, and every link and collision
// check has already used the stored value when this runs.
const withNamedDigits = account => {
  if (account.mask || account.feed_mode !== 'live') return account;
  const digits = /(?:\(|\.{2,}|…|[xX*•#]|- ?|\bending in )(\d{4})\)?\s*$/.exec(String(account.label ?? ''))?.[1];
  return digits ? { ...account, mask: digits } : account;
};

function groupAccounts(accounts) {
  if (accounts.length > MAX_ACCOUNTS) throw new Error("ledger account limit");
  // A missing independent gross-history comparison lowers completeness, not
  // an otherwise current owner-approved source link or its saved precedence.
  // Retain the original source/read guards separately from that new limit.
  accounts = accounts.map(a => ({ ...a, source_coverage_review_required: a.coverage_review_required,
    coverage_review_required: a.coverage_review_required || a.gross_history_review_required ? 1 : 0 }));
  const groups = new Map();
  const institution = a => String(a.institution || "").normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const identity = a => JSON.stringify([a.entity_slug, a.mask, a.account_kind]);
  const bySlug = new Map(accounts.map(a => [a.account_slug, a]));
  const approved = new Map(), unresolved = new Map();
  const pairKey = pair => JSON.stringify([pair.manual.account_slug, pair.live.account_slug]);
  const addUnresolved = pair => {
    // One account can collide with several records. Retain every edge until
    // the question's window is checked; a later historical pair cannot erase
    // an overlapping pair. The inventory limit bounds this candidate graph.
    for (const member of [pair.manual, pair.live]) {
      if (!unresolved.has(member.account_slug)) unresolved.set(member.account_slug, new Map());
      unresolved.get(member.account_slug).set(pairKey(pair), pair);
    }
  };
  for (const a of accounts) {
    if (!a.link_manual) continue;
    const manual = bySlug.get(a.link_manual), live = bySlug.get(a.link_live);
    if (manual && live && manual.feed_mode === 'manual' && live.feed_mode === 'live' &&
        manual.basis_state === 'confirmed' && live.basis_state === 'confirmed' &&
        sameAccountLink(a.link_identity, manual, live)) {
      approved.set(manual.account_slug, live.account_slug);
    } else addUnresolved({ manual: manual || { account_slug: a.link_manual }, live: live || { account_slug: a.link_live } });
  }
  // Coincident institution/entity/mask/kind are candidates, never authority.
  // Missing institution is also uncertain. Only an approved pair may suppress
  // overlapping rows, even when external references happen to look alike.
  for (const manual of accounts.filter(a => a.feed_mode === 'manual')) {
    for (const live of accounts.filter(a => a.feed_mode === 'live')) {
      if (approved.get(manual.account_slug) === live.account_slug) continue;
      if (/^\d{1,4}$/.test(manual.mask || '') && identity(manual) === identity(live) &&
          (!institution(manual) || !institution(live) || institution(manual) === institution(live))) {
        addUnresolved({ manual, live });
      }
    }
  }
  // Both approved links and unresolved collisions use provider observations.
  // A classification review cannot settle an independent identity question or
  // admit two copies of an expense by changing just one candidate's kind.
  accounts = accounts.map(applyAccountKindReview).map(withNamedDigits);
  for (const account of accounts) {
    const key = approved.get(account.account_slug) || account.account_slug;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(account);
  }
  return [...groups.values()].map(members => {
    const live = members.filter(a => a.feed_mode === "live");
    const manual = members.filter(a => a.feed_mode === "manual");
    const primary = live[0] || members[0];
    const links = new Map(members.flatMap(a => [...(unresolved.get(a.account_slug) || [])]));
    const linkRequired = links.size ? [...links.values()] : null;
    const ambiguous = members.length > 1 && !(members.length === 2 && live.length === 1 && manual.length === 1 &&
      members.every(a => a.currency === primary.currency));
    return { ...primary, members, live: live[0] || null, ambiguous, linkRequired };
  });
}

export function accountLinkRequiredInWindow(account, intent) {
  return accountLinkPairsInWindow(account, intent).length > 0;
}

export function accountLinkPairsInWindow(account, intent) {
  if (!intent.kind) return [];
  return (account.linkRequired || []).filter(pair => {
    if (!intent.from || !intent.to) return true;
    // A known non-overlapping interval proves this collision is irrelevant.
    // Missing coverage cannot prove that, so it keeps the identity gate closed.
    const known = [pair.manual, pair.live].filter(a => a && validWindow(a));
    const start = [intent.from, ...known.map(a => a.covered_from)].sort().at(-1);
    const end = [intent.to, ...known.map(a => a.covered_to)].sort()[0];
    return start <= end;
  });
}

function selectedSnapshotAccounts(accounts, { mask, accountKind, effectiveAccountSlugs = null }) {
  let allowed = null;
  if (effectiveAccountSlugs !== null) {
    if (!Array.isArray(effectiveAccountSlugs) || !effectiveAccountSlugs.length ||
        effectiveAccountSlugs.some(slug => typeof slug !== "string" || !slug.length) ||
        new Set(effectiveAccountSlugs).size !== effectiveAccountSlugs.length) {
      throw new Error("ledger account allow-list invalid");
    }
    allowed = new Set(effectiveAccountSlugs);
  }
  const selected = accounts.filter(account => (!allowed || allowed.has(account.account_slug)) &&
    (!mask || account.mask === mask) && (!accountKind || account.account_kind === accountKind));
  if (allowed && selected.length !== allowed.size) throw new Error("ledger account allow-list changed");
  return selected;
}

async function snapshotRows(env, accounts, sql, binds, { tenantId, mask, accountKind,
  effectiveAccountSlugs = null }) {
  // D1 batches run transactionally. Re-read the account mapping beside the
  // rows in that same snapshot, so a sync/assignment after account selection
  // cannot combine old coverage exclusions with new transactions or balances.
  const [inventory, facts] = await readWithPostingChecks(sql, query => env.DB.batch([
    env.DB.prepare(accountsSql(moneyPlaidEnvironment(env))).bind(tenantId, MAX_ACCOUNTS + 1),
    env.DB.prepare(query).bind(...binds),
  ]));
  if (!Array.isArray(inventory?.results) || !Array.isArray(facts?.results)) throw new Error("ledger snapshot unavailable");
  const currentInventory = groupAccounts(inventory.results);
  const current = selectedSnapshotAccounts(currentInventory, { mask, accountKind, effectiveAccountSlugs });
  // An explicit effective-account list is derived from the whole authorized
  // inventory. Validate that inventory in this same snapshot, while the facts
  // query and its row bound remain limited to the exact selected mappings.
  const expected = effectiveAccountSlugs === null ? current : currentInventory;
  if (JSON.stringify(expected) !== JSON.stringify(accounts)) throw new Error("ledger mapping changed");
  return facts.results;
}

const unknownTwinCoverage = account => account.members.length > 1 && account.live &&
  (!validWindow(account.live) || account.live.source_coverage_review_required ||
    (account.live.coverage_status !== "complete" &&
      !(account.live.coverage_status === "partial" && account.live.gross_history_review_required === 1)) ||
    account.live.coverage_basis !== "confirmed");

// Only OFX/QFX declares its own interval. CSV bounds are observed dates.
// Keep individual statements separate, even when the stored envelope spans a gap.
export function coveredWindows(member) {
  if (member.coverage_basis !== "confirmed" || !validWindow(member)) return [];
  if (member.coverage_status === "complete") return [[member.covered_from, member.covered_to]];
  if (!member.statement_periods || member.feed_mode !== "manual") return [];
  return JSON.parse(member.statement_periods).filter(([covered_from, covered_to]) =>
    validWindow({ covered_from, covered_to }) && covered_from >= member.covered_from && covered_to <= member.covered_to);
}

export function effectivePeriodCovered(account, from, to) {
  // The legacy upsert preserved "complete" while replacing the basis with a
  // partial-export note and widening MIN/MAX bounds. That fingerprint cannot
  // certify any gap, including before the next import. No stored row is fixed
  // or deleted here; a fresh independent coverage review must replace it.
  if (account.members.some(member => member.coverage_review_required)) return false;
  // Legacy empty feeds may lack a start even after historical promotion.
  // This deliberately requires zero activity for the entire stored history,
  // a confirmed zero balance and the matching completed provider receipt.
  // Emptiness alone is never coverage, and an unknown twin is never suppressed.
  if (account.members.length === 1 && account.empty_provider_from &&
      validWindow({ covered_from: account.empty_provider_from, covered_to: account.covered_to })) {
    return account.empty_provider_from <= from && account.covered_to >= to;
  }
  // Admission and row precedence must refuse the same unbounded live overlap.
  if (unknownTwinCoverage(account)) return false;
  // A complete manual statement cannot fill a hole inside a partial live
  // window: those manual rows are excluded there by the same precedence rule.
  const intervals = [];
  for (const member of account.members) {
    let pieces = coveredWindows(member);
    const live = account.live;
    if (member.feed_mode === "manual" && live && validWindow(live)) {
      pieces = pieces.flatMap(([start, end]) => {
        if (end < live.covered_from || start > live.covered_to) return [[start, end]];
        return [start < live.covered_from ? [start, shiftLedgerDay(live.covered_from, -1)] : null,
          end > live.covered_to ? [shiftLedgerDay(live.covered_to, 1), end] : null].filter(Boolean);
      });
    }
    intervals.push(...pieces);
  }
  intervals.sort(([a], [b]) => a.localeCompare(b));
  let cursor = from;
  for (const [start, end] of intervals) {
    if (end < cursor) continue;
    if (start > cursor) return false;
    if (end >= to) return true;
    cursor = shiftLedgerDay(end, 1);
  }
  return false;
}

export async function readEffectiveTransactions(env, accounts, { from, to, amountMinor = null,
  tenantId = env.BANK_FEED_TENANT || DEFAULT_TENANT, mask = null, accountKind = null,
  effectiveAccountSlugs = null, pendingOnly = false, plaidOnly = false } = {}) {
  const environment = moneyPlaidEnvironment(env);
  const selected = selectedSnapshotAccounts(accounts, { mask, accountKind, effectiveAccountSlugs });
  if (selected.some(unknownTwinCoverage)) throw new Error("ledger twin coverage unknown");
  // Pending rows are bank observations, not completed activity. Only completed
  // activity needs a proven lifecycle interval; this includes direct closed-account reads.
  if (!pendingOnly && selected.some(account => account.members.some(member => member.status === 'closed' &&
      (!member.closed_on || ledgerDay(member.closed_on) !== member.closed_on)))) throw new Error("ledger closing date unknown");
  const mapping = selected.flatMap(account => account.members.map(member => ({
    slug: member.account_slug, effective: account.account_slug,
    status: member.status, opened_on: member.opened_on, closed_on: member.closed_on,
    feed_mode: member.feed_mode,
    ...(plaidOnly ? { source_feed: member.source_feed } : {}),
    linked: account.members.length === 2 && !!account.live && !account.ambiguous,
    last_synced_at: member.feed_mode === "live" ? member.last_synced_at : null,
  })));
  const matchPostings = !pendingOnly && mapping.some(member => member.linked);
  // Include six days of matching context: a peer three days away can itself
  // match another statement payment three days farther. Do not filter that
  // uniqueness evidence by amountMinor or the caller's output window.
  const postingMatches = matchPostings ? `WITH mq_linked_posted AS MATERIALIZED (
    SELECT t.*,(${reviewableBankPosting}) AS reviewable,json_extract(m.value,'$.effective') AS account_identity,
      json_extract(m.value,'$.feed_mode') AS feed_mode,'owner_link' AS identity_basis
    FROM json_each(?1) m CROSS JOIN fin_transactions t INDEXED BY idx_fin_transactions_account
      ON t.account_slug=json_extract(m.value,'$.slug')
    WHERE json_extract(m.value,'$.linked')=1 AND t.tenant_id=?2 AND NOT (${proposedSimpleFinRepeat})
      AND t.superseded_by_id IS NULL AND t.removed_at IS NULL AND t.pending=0
      AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}
      AND t.posted_on BETWEEN date(?3,'-6 days') AND date(?4,'+6 days')
  ), ${linkedPostingMatchCtes('mq_linked_posted')}, mq_approved_links AS MATERIALIZED (
    SELECT l.*,NULL AS label,NULL AS mask FROM json_each(?1) m JOIN ${decisionLinkTable} l
      ON l.tenant_id=?2 AND l.manual_account_slug=json_extract(m.value,'$.slug')
      AND l.live_account_slug=json_extract(m.value,'$.effective')
    WHERE json_extract(m.value,'$.linked')=1 AND l.unlinked_at IS NULL
  ), ${feedImportCtes('mq_approved_links','mq_linked_posted',environment)}, ${importedCopyCtes('mq_approved_links',environment)}, ${importedRowsLeftOutCte}, mq_file_holds AS MATERIALIZED (
    SELECT t.id FROM (
      SELECT t.*, ${linkedFileCounts},
        (f.decided IS NOT 1 AND p.file_copy=1) AS source_duplicate
      FROM mq_linked_posted t LEFT JOIN mq_feed_imports f ON f.id=t.id
      LEFT JOIN mq_left_out p ON p.id=t.id
      ${linkedFileWindow}
    ) t WHERE (${linkedFileHold}) OR (${linkedCopy})
  ) ` : '';
  const select = plaidEvidence => `SELECT t.id,t.account_slug AS source_account_slug,
      json_extract(m.value,'$.effective') AS effective_account_slug,
      json_extract(m.value,'$.last_synced_at') AS last_synced_at,
      t.posted_on,t.amount_minor,t.direction,t.currency,t.description,t.payee,t.category,t.category_basis_state,t.basis_state,
      t.source_provider,${plaidEvidence ? 'p.plaid_details_json' : 'NULL AS plaid_details_json'},
      CASE WHEN t.provenance='extracted' THEN EXISTS (
        SELECT 1 FROM fin_transactions other WHERE other.tenant_id=t.tenant_id AND other.account_slug=t.account_slug
          AND other.provenance='extracted' AND other.superseded_by_id IS NULL AND other.removed_at IS NULL
          AND ${moneyLedgerScopeSql('fin_transactions', 'other', environment)}
          AND other.pending=0 AND other.posted_on=t.posted_on AND other.amount_minor=t.amount_minor
          AND other.direction=t.direction AND other.currency=t.currency
          AND (other.external_id IS NULL)<>(t.external_id IS NULL)
      ) ELSE 0 END AS export_overlap_review
    FROM json_each(?1) m CROSS JOIN fin_transactions t INDEXED BY idx_fin_transactions_account ON t.account_slug=json_extract(m.value,'$.slug')
    ${plaidEvidence ? 'LEFT JOIN fin_plaid_transaction_evidence p ON p.transaction_id=t.id' : ''}
    WHERE t.tenant_id=?2 AND t.superseded_by_id IS NULL AND t.removed_at IS NULL AND t.pending=${pendingOnly ? 1 : 0}
${pendingOnly || plaidOnly ? '' : `      AND NOT (${proposedSimpleFinRepeat})
`}      AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}${plaidOnly ? `
      AND t.source_provider='plaid' AND t.source_feed=json_extract(m.value,'$.source_feed')` : ''}
${matchPostings ? `      AND NOT EXISTS (SELECT 1 FROM mq_file_holds h WHERE h.id=t.id)
      AND NOT EXISTS (SELECT 1 FROM mq_feed_imports f WHERE f.id=t.id AND f.decided AND f.twin)` : ''}
${pendingOnly ? "" : `      AND (json_extract(m.value,'$.opened_on') IS NULL OR t.posted_on IS NULL OR t.posted_on>=json_extract(m.value,'$.opened_on'))
      AND (json_extract(m.value,'$.closed_on') IS NULL OR t.posted_on IS NULL OR t.posted_on<=json_extract(m.value,'$.closed_on'))
      AND (COALESCE(json_extract(m.value,'$.status'),'open')<>'closed' OR json_extract(m.value,'$.closed_on') IS NOT NULL)`}
${pendingOnly ? `      AND NOT EXISTS (
        SELECT 1 FROM fin_transactions posted
        WHERE posted.tenant_id=t.tenant_id AND posted.account_slug=t.account_slug
          AND posted.pending=0 AND posted.superseded_by_id IS NULL AND posted.removed_at IS NULL
          AND ${moneyLedgerScopeSql('fin_transactions', 'posted', environment)}
          AND posted.pending_transaction_id=t.external_id
      )
` : ""}      AND (?5 IS NULL OR (t.amount_minor = ?5 AND t.direction='inflow') OR t.basis_state<>'confirmed' OR t.posted_on IS NULL)
    `;
  // Separate the undated refusal arm so both arms use the account/date index.
  // CROSS JOIN fixes the small mapping as the outer loop; SQLite otherwise
  // chooses a tenant-wide scan for json_each despite the account/date index.
  const result = await readWithOptionalPlaidTransferEvidence(plaidEvidence => snapshotRows(env, accounts, `${postingMatches}SELECT * FROM (
    ${select(plaidEvidence)} AND t.posted_on BETWEEN ?3 AND ?4
    UNION ALL ${select(plaidEvidence)} AND t.posted_on IS NULL
    ) LIMIT ?6`,
  [JSON.stringify(mapping), tenantId, from, to, amountMinor, MAX_ROWS + 1], {
    tenantId, mask, accountKind, effectiveAccountSlugs,
  }));
  if (result.length > MAX_ROWS) throw new Error("ledger row limit");
  // Sorting in SQL before LIMIT scans the entire covered range. Sort only
  // after the bound is proven, so a large ledger stops at the overflow row.
  return result.sort((a, b) => String(a.posted_on || "").localeCompare(String(b.posted_on || "")) || a.id - b.id);
}

// Only owner position answers opt into the current membership rule. Direct
// observation reads, including dated evidence checks, keep the saved rows.
export async function readBalancePosition(env, inventory, accounts, intent, scoped) {
  const excluded = new Map();
  const observed = await readEffectiveBalances(env, inventory, {
    ...intent,
    ...(scoped ? { mask: null, accountKind: null, effectiveAccountSlugs: accounts.map(a => a.account_slug) } : {}),
    includeAvailable: Boolean(intent.balanceMeasures || intent.pendingRequested),
    onRemoved: row => excluded.set(row.effective_account_slug, row.as_of_date),
  });
  const remaining = accounts.filter(a => !excluded.has(a.account_slug));
  const removed = accounts.filter(a => excluded.has(a.account_slug)).map(a => ({
    account_slug: a.account_slug, label: moneyAccount(a, { label: true }),
    reason: 'bank_removed', last_confirmed_as_of: excluded.get(a.account_slug),
  }));
  return { observed, remaining, removed };
}

export async function readEffectiveBalances(env, accounts, {
  tenantId = env.BANK_FEED_TENANT || DEFAULT_TENANT, mask = null, accountKind = null,
  effectiveAccountSlugs = null, observationTo = null, includeAvailable = false, onRemoved = null,
} = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(observationTo || "") ||
      !Number.isFinite(Date.parse(observationTo)) || ledgerDay(observationTo) !== observationTo)
    throw new Error("ledger observation cutoff unavailable");
  const selected = selectedSnapshotAccounts(accounts, { mask, accountKind, effectiveAccountSlugs });
  const mapping = selected.flatMap(account => account.members.map(member => ({
    slug: member.account_slug, effective: account.account_slug, live: member.feed_mode === "live" ? 1 : 0,
    role: account.balance_role,
    last_synced_at: member.feed_mode === "live" ? member.last_synced_at : null,
  })));
  // Exclude invalid and future observations before ranking, so an eligible
  // prior snapshot can still answer. The cutoff comes from the owner calendar.
  // Reviews change interpretation, not provider evidence. Always derive the
  // effective sign from the durable position, never negate a normalized figure.
  // Older SimpleFIN snapshots cannot prove that position until a fresh pull.
  // Raw dated observations remain readable. For a current answer, rank
  // independent balances first, including either side of an approved link.
  // The removed-only receipt shares the inventory fence and contains no cents.
  const current = onRemoved && selected.some(a => a.members.some(m => m.source_feed?.startsWith('bank-feed:') || !m.source_feed && m.external_ref));
  const scoped = current ? ', ' + positionInputs({day: null, through: observationTo}, moneyPlaidEnvironment(env), false) +
    ',fin_balance_snapshots AS (SELECT * FROM mq_position)' : '';
  const facts = await snapshotRows(env, accounts, `WITH observations AS (
    SELECT b.id,b.account_slug AS source_account_slug,b.as_of_date,b.recorded_at AS balance_recorded_at,
      CASE WHEN b.provider_position_minor IS NOT NULL THEN
        CASE WHEN json_extract(m.value,'$.role')='liability' THEN -b.provider_position_minor ELSE b.provider_position_minor END
        WHEN EXISTS(SELECT 1 FROM simplefin_account_assignments s
          WHERE s.tenant_id=b.tenant_id AND ('simplefin-'||substr(s.account_ref,5))=b.account_slug
            AND b.source_feed=('bank-feed:'||s.item_ref)) THEN NULL
        ELSE b.current_minor END AS current_minor,
      ${includeAvailable ? 'b.available_minor,' : ''}b.currency,b.basis_state,
      json_extract(m.value,'$.effective') AS effective_account_slug,
      json_extract(m.value,'$.last_synced_at') AS last_synced_at,
      ROW_NUMBER() OVER (PARTITION BY json_extract(m.value,'$.effective')
        ORDER BY b.as_of_date DESC,b.recorded_at DESC,json_extract(m.value,'$.live') DESC,b.id DESC) AS rank
    FROM json_each(?) m JOIN fin_balance_snapshots b ON b.account_slug=json_extract(m.value,'$.slug')
    WHERE b.tenant_id=? AND b.as_of_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
      AND ${moneyLedgerScopeSql('fin_balance_snapshots', 'b', moneyPlaidEnvironment(env))}
      AND date(b.as_of_date,'+0 days')=b.as_of_date AND b.as_of_date<=?)${scoped}
    SELECT * FROM observations WHERE rank=1${current ? `
    UNION ALL SELECT NULL,r.account_slug,r.last_confirmed_as_of,NULL,NULL,
      ${includeAvailable ? 'NULL,' : ''}NULL,'bank_removed',json_extract(m.value,'$.effective'),NULL,NULL
      FROM json_each(?1) m JOIN mq_removed r ON r.account_slug=json_extract(m.value,'$.slug')
      WHERE r.tenant_id=?2 AND NOT EXISTS (SELECT 1 FROM observations o
        WHERE o.effective_account_slug=json_extract(m.value,'$.effective'))` : ''}`, [JSON.stringify(mapping), tenantId, observationTo], {
      tenantId, mask, accountKind, effectiveAccountSlugs,
    });
  if (!current) return facts;
  for (const row of facts) if (row.basis_state === 'bank_removed') onRemoved(row);
  return facts.filter(row => row.basis_state !== 'bank_removed');
}
