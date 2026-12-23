import { moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { bankActivityInvalidationStatements } from './fin-account-links.js';
import { moneyAccount, moneyMinorText } from './money-format.js';

// The same fields as sameAccountLink: without the kind on both sides and without the bank name typed for a file.
const identity = (a, ...bank) => `json_array(${['id','account_slug','entity_slug','mask',...bank,
  'currency','feed_mode','external_ref','source_feed'].map(k=>a+'.'+k).join(',')})`;

// SQLite keeps the first occurrence of each column name in a subquery. Before
// migration 105 the trailing NULLs supply the old, undecided read semantics.
export const decisionLinkTable = `(SELECT *,NULL AS feed_replaces_import_from,
  NULL AS feed_replaces_import_through FROM fin_account_links)`;

// In the clean snapshot both endpoints already carry the current entity.
 // Reuse that proof. Rejoining it at every link can exhaust SQLite cursors.
export const moneyLinksSql = (withEntity = false) => `SELECT l.id,l.tenant_id,l.manual_account_slug,l.live_account_slug,
    v.mask,v.label,l.feed_replaces_import_from,l.feed_replaces_import_through,
    json_array(v.tenant_id,'account',v.account_slug) AS account_identity
  FROM ${decisionLinkTable} l JOIN mq_base_accounts m ON m.tenant_id=l.tenant_id AND m.account_slug=l.manual_account_slug
  JOIN mq_base_accounts v ON v.tenant_id=l.tenant_id AND v.account_slug=l.live_account_slug
  ${withEntity ? '' : 'JOIN fin_entities e ON e.tenant_id=m.tenant_id AND e.entity_slug=m.entity_slug AND e.superseded_by_id IS NULL'}
  WHERE l.unlinked_at IS NULL AND m.feed_mode='manual' AND v.feed_mode='live'
    AND m.superseded_by_id IS NULL AND v.superseded_by_id IS NULL
    AND m.basis_state='confirmed' AND v.basis_state='confirmed'
    AND ${withEntity ? "m.relationship='owned' AND m.entity_basis='confirmed'" : "e.relationship='owned' AND e.basis_state='confirmed'"}
    AND m.currency=v.currency AND m.entity_slug=v.entity_slug
    AND json_remove(l.identity_json,'$[0][7]','$[0][5]','$[0][4]','$[1][7]','$[1][4]')=
      json_array(${identity('m')},${identity('v','institution')})`;

export const currentMoneyLinksSql = moneyLinksSql();

// Money in counts here too: a deposit or refund that both the file and the feed show is one payment.
const fileEntry = t => `${t}.provenance<>'feed' AND ${t}.source_provider IS NULL AND ${t}.amount_minor>0`;

// links is a current, owner-approved account pair. The first and last feed
// postings must be computed before any question window or amount selection.
function feedHistoryCtes(links, environment) {
  return `mq_feed_history AS MATERIALIZED (
    SELECT p.id,l.id AS link_id,l.tenant_id,l.live_account_slug AS account_slug,
      p.posted_on,p.direction,p.currency,p.amount_minor,p.account_slug=l.live_account_slug AS live,
      l.feed_replaces_import_from AS since,l.feed_replaces_import_through AS until_day,
      (${fileEntry('p')}) AS legacy
    FROM ${links} l CROSS JOIN main.fin_transactions p INDEXED BY idx_fin_transactions_account
      ON p.tenant_id=l.tenant_id AND p.account_slug IN (l.live_account_slug,
        CASE WHEN l.feed_replaces_import_from IS NOT NULL THEN l.manual_account_slug END)
    WHERE p.pending=0 AND p.removed_at IS NULL AND p.superseded_by_id IS NULL
      AND ((p.account_slug=l.live_account_slug AND (p.provenance='feed' OR p.source_provider IN ('simplefin','plaid')))
        OR p.account_slug=l.manual_account_slug)
      AND p.amount_minor IS NOT NULL AND p.direction IS NOT NULL AND p.currency IS NOT NULL
      AND date(p.posted_on,'+0 days')=p.posted_on AND ${moneyLedgerScopeSql('fin_transactions','p',environment)}
  ), mq_feed_span AS MATERIALIZED (
    SELECT tenant_id,account_slug,date(min(posted_on),'-5 days') AS first_day,max(posted_on) AS last_day
    FROM mq_feed_history WHERE live GROUP BY tenant_id,account_slug
  )`;
}

export function feedImportCtes(links, imports, environment) {
  // Allocate against the whole approved history. A six-day query margin
  // cannot see a chain of equal postings straddling a question boundary.
  return `${feedHistoryCtes(links,environment)}, mq_feed_interval AS (
    SELECT *,posted_on BETWEEN since AND until_day AND posted_on BETWEEN
      date(min(posted_on) FILTER (WHERE live) OVER link,'-5 days') AND max(posted_on) FILTER (WHERE live) OVER link AS in_span
    FROM mq_feed_history WHERE since IS NOT NULL WINDOW link AS (PARTITION BY link_id)
  ), mq_feed_debits AS (
    -- A file row outside this choice can still use the original three-day
    -- mirror rule. Reserve any live posting it could have claimed.
    SELECT *,max(NOT live AND NOT (legacy AND in_span)) OVER (
      PARTITION BY link_id,direction,currency,amount_minor ORDER BY julianday(posted_on)
      RANGE BETWEEN 3 PRECEDING AND 3 FOLLOWING) AS reserved
    FROM mq_feed_interval WHERE amount_minor>0
  ), mq_feed_ordered AS MATERIALIZED (
    -- Equal amounts that both sources date on one day are the same payments, so they pair first. Only the rest may
    -- pair with a near day. Without this a daily fare from before the feed began takes the place of a later one.
    SELECT *,row_number() OVER postings AS position,lead(id) OVER postings AS next_id
    FROM (SELECT id,link_id,direction,currency,amount_minor,live,julianday(posted_on) AS day,
        row_number() OVER (PARTITION BY link_id,direction,currency,amount_minor,posted_on,live ORDER BY id)<=min(
          count(*) FILTER (WHERE live) OVER one_day,count(*) FILTER (WHERE NOT live) OVER one_day) AS same_day
      FROM mq_feed_debits WHERE in_span AND ((NOT live AND legacy) OR (live AND NOT reserved))
      WINDOW one_day AS (PARTITION BY link_id,direction,currency,amount_minor,posted_on))
    WINDOW postings AS (PARTITION BY link_id,direction,currency,amount_minor,live,same_day ORDER BY day,id)
  ), mq_feed_walk(old_id,bank_id,matched_id,peer_id) AS (
    -- Same-day pairs are final. Emit them in this seed, with no heads to
    -- advance. Only the first unmatched file and bank rows start a walk.
    -- A separate join to the ranked history expands its whole SQLite plan.
    SELECT max(CASE WHEN NOT same_day AND NOT live THEN id END),max(CASE WHEN NOT same_day AND live THEN id END),
      max(CASE WHEN same_day AND NOT live THEN id END),max(CASE WHEN same_day AND live THEN id END)
    FROM mq_feed_ordered WHERE position=1 OR same_day
    GROUP BY link_id,direction,currency,amount_minor,same_day,position HAVING count(*)=2
    UNION ALL
    -- Consume both heads on a match. Otherwise only the earlier head
    -- expires, since it cannot match any later row on the opposite side.
    SELECT CASE WHEN i.day<=b.day+5 THEN i.next_id ELSE i.id END,
      CASE WHEN b.day<=i.day+5 THEN b.next_id ELSE b.id END,
      CASE WHEN abs(i.day-b.day)<=5 THEN i.id END,
      CASE WHEN abs(i.day-b.day)<=5 THEN b.id END
    FROM mq_feed_walk w JOIN mq_feed_ordered i ON i.id=w.old_id JOIN mq_feed_ordered b ON b.id=w.bank_id
  ), mq_feed_imports AS MATERIALIZED (
    SELECT t.id,l.tenant_id,l.manual_account_slug,l.live_account_slug,l.mask,l.label,t.direction,t.currency,t.posted_on,t.amount_minor,
      coalesce(l.feed_replaces_import_from,s.first_day) AS first_day,
      coalesce(l.feed_replaces_import_through,s.last_day) AS last_day,
      l.feed_replaces_import_from IS NOT NULL AS decided,
      w.peer_id IS NOT NULL AS twin
    FROM ${links} l JOIN mq_feed_span s ON s.tenant_id=l.tenant_id AND s.account_slug=l.live_account_slug
    JOIN ${imports} t ON t.tenant_id=l.tenant_id AND t.account_slug=l.manual_account_slug
    LEFT JOIN mq_feed_walk w ON w.matched_id=t.id
    WHERE ${fileEntry('t')} AND t.currency IS NOT NULL AND date(t.posted_on,'+0 days')=t.posted_on
      AND t.posted_on BETWEEN s.first_day AND s.last_day
      AND (l.feed_replaces_import_from IS NULL OR t.posted_on BETWEEN l.feed_replaces_import_from AND l.feed_replaces_import_through)
  )`;
}

// Accumulate in integer minor units by posting currency. A bank account's
// default currency need not be the one carried on a particular debit.
export function amountList(amounts) {
  return [...amounts].sort(([a],[b])=>a.localeCompare(b)).map(([currency,minor]) =>
    (currency==='USD' ? '$' : currency+' ') + moneyMinorText(minor,currency)).join(', ');
}

export function feedReplacementNotes(groups, period, accounts, currency = null) {
  const links = new Map();
  const key = (tenant,slug) => JSON.stringify([tenant,slug]);
  const selected = accounts && new Set(accounts.map(a => key(a.tenant_id,a.account_slug)));
  for (const row of groups || []) {
    if (period && (row.posted_on < period.from || row.posted_on > period.to)) continue;
    if (currency && row.currency !== currency) continue;
    if (selected && ![row.manual_account_slug,row.live_account_slug].some(slug => selected.has(key(row.tenant_id,slug)))) continue;
    const id = key(row.tenant_id,row.live_account_slug);
    const link = links.get(id) ?? { ...row, replaced:0, replacedAmounts:new Map(), kept:0, keptAmounts:new Map(), keptDates:new Set() };
    if (row.decided) {
      const amounts = row.twin ? link.replacedAmounts : link.keptAmounts;
      amounts.set(row.currency,(amounts.get(row.currency) ?? 0n) + BigInt(row.minor));
      if (row.twin) link.replaced += row.n;
      else { link.kept += row.n; link.keptDates.add(row.posted_on); }
    }
    links.set(id,link);
  }
  return [...links.values()].map(link => {
    const account = moneyAccount({mask:link.mask,label:link.label},{label:true});
    const dates = `from ${link.first_day} through ${link.last_day}`;
    if (!link.decided) return `Your old file for ${account} overlaps your live bank feed ${dates}. Use only the bank feed for those dates? Yes / No`;
    const lines = [`Using the live bank feed for ${account} ${dates}.`];
    if (link.replaced) lines.push(`For the dates asked, ${link.replaced} old file ${link.replaced===1?'entry':'entries'} (${amountList(link.replacedAmounts)}) ${link.replaced===1?'was':'were'} excluded.`);
    else lines.push('This choice excluded zero old file entries for the dates asked.');
    if (link.kept) {
      const days = [...link.keptDates].sort();
      const when = days.length>3 ? `from ${days[0]} through ${days.at(-1)}` : `on ${days.join(', ')}`;
      lines.push(`${link.kept} ${link.kept===1?'entry':'entries'} (${amountList(link.keptAmounts)}) ${link.kept===1?'appears':'appear'} only in the file ${when} and ${link.kept===1?'is':'are'} still counted.`);
    }
    return [...lines,'Say “undo” to reverse this choice.'].join(' ');
  });
}

export async function decideFeedReplacement(env, {selector, undo, now=new Date().toISOString()}) {
  if (typeof selector!=='string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(selector) || typeof undo!=='boolean')
    throw Error('Invalid account choice.');
  const environment=moneyPlaidEnvironment(env), tenant=env.BANK_FEED_TENANT || 'primary';
  const target=`WITH mq_base_accounts AS (SELECT * FROM fin_accounts a WHERE a.tenant_id=?1
      AND a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts','a',environment)}),
    mq_links AS MATERIALIZED (SELECT * FROM (${currentMoneyLinksSql}) WHERE ?2 IN (mask,manual_account_slug,live_account_slug)),
    ${feedHistoryCtes('mq_links',environment)}
    SELECT json_object('id',l.id,'first',s.first_day,'last',s.last_day,'from',l.feed_replaces_import_from,
      'through',l.feed_replaces_import_through,'at',d.feed_replaces_decided_at,'by',d.feed_replaces_decided_by,
      'overlap',EXISTS(SELECT 1 FROM fin_transactions t WHERE t.tenant_id=l.tenant_id AND t.account_slug=l.manual_account_slug
        AND t.posted_on BETWEEN s.first_day AND s.last_day AND date(t.posted_on,'+0 days')=t.posted_on
        AND t.currency IS NOT NULL AND ${fileEntry('t')} AND t.pending=0 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
        AND ${moneyLedgerScopeSql('fin_transactions','t',environment)})) AS state
    FROM mq_links l JOIN fin_account_links d ON d.id=l.id LEFT JOIN mq_feed_span s
      ON s.tenant_id=l.tenant_id AND s.account_slug=l.live_account_slug LIMIT 2`;
  const rows=(await env.DB.prepare(target).bind(tenant,selector).all()).results;
  if (rows?.length!==1) throw Error('Select one current account link.');
  const state=JSON.parse(rows[0].state);
  if (!undo && !state.from && !state.overlap) throw Error('No overlapping payments were found.');
  const changed=undo ? state.from!==null : state.from===null;
  const since=undo ? null : state.from ?? state.first, through=undo ? null : state.through ?? state.last;
  const at=undo ? null : state.at ?? now, by=undo ? null : 'owner';
  if (changed) {
    const batch=await env.DB.batch([
      env.DB.prepare(`SELECT CASE WHEN count(*)=1 AND min(state)=?3 THEN 1 ELSE json_extract('account choice changed','$') END FROM (${target})`).bind(tenant,selector,rows[0].state),
      env.DB.prepare(`UPDATE fin_account_links SET feed_replaces_import_from=?1,feed_replaces_import_through=?2,
        feed_replaces_decided_at=?3,feed_replaces_decided_by=?4 WHERE id=?5 AND tenant_id=?6 AND unlinked_at IS NULL`).bind(since,through,at,by,state.id,tenant),
      ...bankActivityInvalidationStatements(env,{at:now}),
      env.DB.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM fin_account_links WHERE id=?1 AND tenant_id=?2 AND unlinked_at IS NULL
        AND feed_replaces_import_from IS ?3 AND feed_replaces_import_through IS ?4 AND feed_replaces_decided_at IS ?5 AND feed_replaces_decided_by IS ?6)
        THEN 1 ELSE json_extract('account choice readback failed','$') END AS verified`).bind(state.id,tenant,since,through,at,by),
    ]);
    if (batch.at(-1)?.results?.[0]?.verified!==1) throw Error('Account choice readback unavailable.');
  }
  return {action:'feed-replaces',account:selector,from:since,through,decided_at:at,decided_by:by};
}
