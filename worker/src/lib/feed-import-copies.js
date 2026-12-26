import { amountList } from './feed-replaces-import.js';
import { feedScope } from './money-feed-assignment.js';
import { moneyAccount } from './money-format.js';

// Old file rows that are surely a payment the bank link has too. They are left
// out before the owner answers the overlap question; the owner's Yes keeps its
// own rules. Every condition below must hold:
//  - the owner approved both accounts as one;
//  - same direction, currency and exact amount, one to one, at most three days
//    apart (four or five only for a lone pair: no other such row near them);
//  - the two dates differ as they usually do between these two lists. A lone
//    pair may differ more while both lists have other payments around both days;
//  - the file visibly repeats the link on the days both cover: on two or more
//    of them, for two of every three file rows while the link was active, and
//    for more than a third of the bank postings. Equal rows in a file that only
//    adds what the link does not have are other payments, so they stay counted.
const SHIFT_DAYS = 3, LONE_SHIFT_DAYS = 5;
// Where the file ends and the bank link begins, both lists can hold the payments
// of the few shared days, and so few days cannot show that the file repeats the
// link. There a lone pair on the very same day is one payment when the name in one
// list stands whole in a text of the other: "Maria Lopez" in "ZELLE PAYMENT TO
// MARIA LOPEZ CONF# 7QX2". Only words of the bank and numbers may stand around it.
// "REFUND DESK" behind the name, "LOT 8" for "LOT 9", other initials, two different
// confirmation numbers, another day or a second equal payment is no proof: both stay
// counted, shown as a possible double.
const SEAM_DAYS = 3;
// These say how money moved or what a company is, not who was paid.
const NO_NAME = ' ach debit credit online banking pos purchase checkcard card visa mastercard withdrawal deposit teller conf confirmation ref reference trace' +
  ' ppd ccd web id no des indn payment payments pmt transfer recurring autopay mobile check from to on at the and for of co inc llc ltd corp com www sq tst zelle venmo paypal ';
const wordsSql = text => {
  let sql = `lower(${text})`;
  for (const mark of '*#.,:/&-') sql = `replace(${sql},'${mark}',' ')`;
  for (const code of [9, 10, 13]) sql = `replace(${sql},char(${code}),' ')`;
  return `replace(${sql},'''','')`;
};
// One pass over all words of both rows says for each word where it stands: in the
// payee or the text of the file row (fp, ft) and of the bank row (bp, bt). A row's
// name (fn, bn) is its payee, or its text when it has none. "whole" asks that a name
// stands in one text of the other row, and that no foreign word stands in there.
// Every use of this step costs SQLite cursors, and one snapshot may open only so
// many, so both rows are read once, for the pairs of a seam only.
const sameNameSql = (file, bank) => {
  const whole = (name, own, texts) => `max(${name} AND NOT number AND length(word)>2) AND (${texts.map(text =>
    `min(${text} OR NOT ${name}) AND min(${own} OR number OR NOT ${text})`).join(' OR ')})`;
  const spaced = text => `' '||${wordsSql(`coalesce(${text},'')`)}||' '`;
  // An account suffix or date shared by both descriptions cannot cancel
  // conflicting references. Extra numbers on only one side are still fine.
  return `(SELECT NOT (max(number AND f AND NOT b) AND max(number AND b AND NOT f))
      AND (${whole('fn', 'f', ['bp', 'bt'])} OR ${whole('bn', 'b', ['fp', 'ft'])})
    FROM (SELECT *,fp OR ft AS f,bp OR bt AS b,CASE WHEN fnone THEN ft ELSE fp END AS fn,CASE WHEN bnone THEN bt ELSE bp END AS bn
      FROM (SELECT value AS word,value GLOB '*[0-9]*' AS number,trim(fps)='' AS fnone,trim(bps)='' AS bnone,
          instr(fps,' '||value||' ')>0 AS fp,instr(fts,' '||value||' ')>0 AS ft,instr(bps,' '||value||' ')>0 AS bp,instr(bts,' '||value||' ')>0 AS bt
        FROM (SELECT ${spaced('x.payee')} AS fps,${spaced('x.description')} AS fts,${spaced('y.payee')} AS bps,${spaced('y.description')} AS bts
            FROM main.fin_transactions x CROSS JOIN main.fin_transactions y WHERE x.id=${file} AND y.id=${bank}),
          json_each('['||replace(json_quote(fps||fts||bps||bts),' ','","')||']')
        WHERE value<>'' AND instr('${NO_NAME}',' '||value||' ')=0)))`;
};
const payment = 'link_id,direction,currency,amount_minor';
const equals = `equals AS (PARTITION BY ${payment} ORDER BY day,bank,id)`;
const days = `days AS (PARTITION BY ${payment} ORDER BY day)`;
const second = sign => `nth_value(inside,2) OVER (PARTITION BY link_id ORDER BY ${sign}inside DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`;

// Read the whole history of each pair. A question's dates must never decide
// which of several equal payments has a copy. SQLite expands every reference
// to a table expression, so each one is read exactly once here. D1 also adds up
// the expression depth of nested steps (at most 100), so the steps with window
// functions read plain columns only. Both accounts of a link are inside the
// ledger scope already; a row can still name another feed of its own.
//
// "late" and "early" are the fewest days between a row and any row of the other
// list, with the bank's date after and before the file's. A row with both is
// "covered": it lies inside the days of the other list. "shift" is the number of
// days from the file's date to the bank's in a lone pair; "earliest" and
// "latest" are the usual ones, each seen in two covered pairs, and the same day
// is always usual. A row is "expected" to have a partner when the other list has
// any row at all where that partner would be: not past its end, not in a hole.
//
// A run holds equal payments, each at most three days after the one before. It
// is short when, for some stretch of it, the file asks for more bank postings
// than are within reach: one of its rows is not a copy, and then only rows on
// the very same day are sure. A file row near an equal posting asks for it too,
// since equal words can still make it the copy. "needed" is the first posting
// still free for a file row once every row before it has its own. "fit" is 2 for
// a sure row and 1 for a row that is sure unless its run is short.
export function importedCopyCtes(links, environment) {
  return `mq_copy_rows AS (
    SELECT p.id,l.id AS link_id,p.direction,p.currency,p.amount_minor,julianday(p.posted_on) AS day,
      p.account_slug=l.live_account_slug AS bank,
      p.account_slug<>l.live_account_slug AND p.provenance<>'feed' AND p.source_provider IS NULL AS imported
    FROM ${links} l CROSS JOIN main.fin_transactions p INDEXED BY idx_fin_transactions_account
      ON p.tenant_id=l.tenant_id AND p.account_slug IN (l.live_account_slug,l.manual_account_slug)
    WHERE p.pending=0 AND p.removed_at IS NULL AND p.superseded_by_id IS NULL AND p.amount_minor>0
      AND (p.account_slug=l.manual_account_slug OR p.provenance='feed' OR p.source_provider IN ('simplefin','plaid'))
      AND p.direction IS NOT NULL AND p.currency IS NOT NULL
      AND date(p.posted_on,'+0 days')=p.posted_on AND ${feedScope('p',environment)}
  ), mq_copy_days AS (
    SELECT *,CASE WHEN bank THEN day-max(CASE WHEN imported THEN day END) OVER past ELSE min(CASE WHEN bank THEN day END) OVER ahead-day END AS late,
      CASE WHEN bank THEN min(CASE WHEN imported THEN day END) OVER ahead-day ELSE day-max(CASE WHEN bank THEN day END) OVER past END AS early,
      day-lag(day,1,0) OVER equals AS gap,
      CASE WHEN NOT imported THEN NULL
        WHEN lead(day,1,9e9) OVER equals<=day+${LONE_SHIFT_DAYS} THEN CASE WHEN (lead(bank) OVER equals AND lag(day,1,0) OVER equals<day-${LONE_SHIFT_DAYS})
          AND lead(day,2,9e9) OVER equals>lead(day) OVER equals+${LONE_SHIFT_DAYS} THEN lead(day) OVER equals-day END
        WHEN lag(day,1,0) OVER equals>=day-${LONE_SHIFT_DAYS} AND lag(bank) OVER equals
          AND lag(day,2,0) OVER equals<lag(day) OVER equals-${LONE_SHIFT_DAYS} THEN lag(day) OVER equals-day END AS shift,
      count(*) FILTER (WHERE NOT bank) OVER (days RANGE BETWEEN CURRENT ROW AND CURRENT ROW) AS files_today,
      count(*) FILTER (WHERE bank) OVER (days RANGE BETWEEN ${SHIFT_DAYS} PRECEDING AND ${SHIFT_DAYS} FOLLOWING) AS near
    FROM mq_copy_rows WINDOW ${equals},${days},past AS (PARTITION BY link_id ORDER BY day),ahead AS (PARTITION BY link_id ORDER BY day DESC)
  ), mq_copy_pairs AS (
    SELECT *,late+early IS NOT NULL AS covered,CASE WHEN late+early>=0 THEN shift END AS inside FROM mq_copy_days
  ), mq_copy_usual AS (
    SELECT *,min(0,${second('-')}) AS earliest,
      max(0,${second('')}) AS latest,
      sum(gap>${SHIFT_DAYS}) OVER equals AS run,
      CASE WHEN lead(day,files_today) OVER equals=day THEN lead(id,files_today) OVER equals END AS same_day_id
    FROM mq_copy_pairs WINDOW ${equals}
  ), mq_copy_expected AS (
    SELECT *,late<=coalesce(latest,${SHIFT_DAYS}) OR early<=coalesce(-earliest,${SHIFT_DAYS}) AS expected FROM mq_copy_usual
  ), mq_copy_flags AS (
    SELECT *,NOT bank AND (near OR expected) AS asks,bank AND expected AS posts,covered AND expected AS firm FROM mq_copy_expected
  ), mq_copy_runs AS (
    SELECT *,CASE WHEN shift<0 THEN lag(firm) OVER equals ELSE lead(firm) OVER equals END AS partner_firm,
      count(*) FILTER (WHERE asks) OVER equals AS place,
      count(*) FILTER (WHERE posts) OVER (days RANGE BETWEEN UNBOUNDED PRECEDING AND ${SHIFT_DAYS + 1} PRECEDING) AS gone,
      count(*) FILTER (WHERE posts) OVER (days RANGE BETWEEN UNBOUNDED PRECEDING AND ${SHIFT_DAYS} FOLLOWING) AS reached
    FROM mq_copy_flags WINDOW ${equals},${days}
  ), mq_copy_needs AS (
    SELECT *,shift BETWEEN earliest AND latest AS usual,
      place+1+max(CASE WHEN asks THEN gone-place END) OVER (PARTITION BY ${payment},run ORDER BY day,bank,id) AS needed
    FROM mq_copy_runs
  ), mq_copy_checked AS (
    SELECT *,CASE WHEN NOT imported THEN 0 WHEN shift IS NOT NULL THEN 2*(usual OR firm AND partner_firm)
        WHEN covered THEN CASE WHEN same_day_id THEN 2 ELSE expected END END AS fit,
      covered AND coalesce(usual,shift IS NULL) AS proves,
      coalesce(max(asks AND needed>reached) OVER (PARTITION BY ${payment},run),0) AS short
    FROM mq_copy_needs
  ), mq_import_copies AS MATERIALIZED (
    SELECT id,same_day_id AS bank_id,short AND shift IS NULL AS short FROM (
      SELECT *,count(*) FILTER (WHERE fit>short AND proves) OVER link AS found,
        min(day) FILTER (WHERE fit>short AND proves) OVER link<max(day) FILTER (WHERE fit>short AND proves) OVER link AS some_days,
        count(*) FILTER (WHERE imported AND covered AND (fit>short OR max(late,early)<=${LONE_SHIFT_DAYS})) OVER link AS asked,
        count(*) FILTER (WHERE bank AND covered) OVER link AS posted,
        imported AND shift=0 AND max(day) FILTER (WHERE imported) OVER link-min(day) FILTER (WHERE bank) OVER link<=${SEAM_DAYS} AS seam
      FROM mq_copy_checked WINDOW link AS (PARTITION BY link_id)) mq_copy_ends
    WHERE fit>short AND some_days AND 3*found>=2*asked AND 3*(found-1)>=posted
      OR CASE WHEN seam THEN ${sameNameSql('mq_copy_ends.id', 'same_day_id')} END
  )`;
}

// Both money readers leave these rows out, except where the owner's Yes
// governs. Equal words prove a copy first. In a short run, a bank posting they
// already explain cannot explain a second file row.
export const importedRowsLeftOutCte = `mq_left_out AS MATERIALIZED (
  SELECT CAST(e.value AS INTEGER) AS id,max(e.key=0) AS file_copy,max(named) AS named FROM (
    SELECT id AS file_id,bank_id,named,short,max(CASE WHEN named THEN id END) OVER (PARTITION BY bank_id) AS named_id FROM (
      SELECT id,peer_id AS bank_id,1 AS named,0 AS short FROM mq_source_matches WHERE row_matches=1 AND peer_matches=1
      UNION ALL SELECT id,bank_id,0,short FROM mq_import_copies))
  -- Reserve both ends of a named pair. A bank row matched across days
  -- cannot also set aside a different payment on its own posting day.
  CROSS JOIN json_each(json_array(file_id,CASE WHEN named THEN bank_id END)) e
  WHERE e.value IS NOT NULL AND (named OR NOT short OR named_id IS NULL OR named_id=file_id)
  GROUP BY e.value
)`;

// One plain line per account: how many older copies were left out and what
// they add up to. The money reader already grouped the rows it left out.
export function importedCopyNotes(snapshot, period, accounts, currency = null) {
  const key = (tenant, slug) => JSON.stringify([tenant, slug]);
  const selected = accounts && new Set(accounts.map(a => key(a.tenant_id, a.account_slug)));
  const members = new Map(), banks = new Map(), links = new Map();
  for (const a of snapshot?.accounts || []) {
    members.set(key(a.tenant_id, a.account_slug), a);
    if (a.feed_mode === 'live') banks.set(a.account_identity, a);
  }
  for (const row of snapshot?.excluded || []) {
    if (row.reason !== 'duplicate_feed') continue;
    if (period && (row.posted_on < period.from || row.posted_on > period.to)) continue;
    if (currency && row.currency !== currency) continue;
    const file = members.get(key(row.tenant_id, row.account_slug));
    const bank = banks.get(file?.account_identity) || file || row;
    if (selected && ![row.account_slug, bank.account_slug].some(slug => selected.has(key(row.tenant_id, slug)))) continue;
    const id = key(row.tenant_id, bank.account_slug);
    const link = links.get(id) ?? { bank, rows: 0, outflow: new Map(), inflow: new Map() };
    link.rows += row.row_count;
    const amounts = link[row.direction];
    amounts.set(row.currency, (amounts.get(row.currency) ?? 0n) + BigInt(row.amount_minor));
    links.set(id, link);
  }
  return [...links.values()].map(({ bank, rows, outflow, inflow }) => {
    const account = moneyAccount({ mask: bank.mask, label: bank.label }, { label: true });
    const amounts = [[outflow, 'going out'], [inflow, 'coming in']].filter(([list]) => list.size)
      .map(([list, way]) => `${amountList(list)} ${way}`).join(' and ');
    return rows === 1
      ? `1 older copy left out for these dates (${amounts}). Your old file for ${account} and your bank link both have this payment, so it counts once.`
      : `${rows} older copies left out for these dates (${amounts}). Your old file for ${account} and your bank link both have these payments, so each one counts once.`;
  });
}
