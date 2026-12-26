const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;

// These stored identities must still agree at every read. A provider reassignment
// or replacement account cannot inherit an old approval through its slug.
export const accountLinkIdentity = a => [a.id, a.account_slug, a.entity_slug, a.mask,
  a.account_kind, a.institution, a.currency, a.balance_role, a.feed_mode, a.external_ref, a.source_feed];

// What a saved tie must still agree on. A live account's kind is guessed again on every sync (an overpaid card stops
// looking like a card), and the bank name and kind of a file account are typed again on every load. None of these
// says that it is another account, so none of them may end the owner's approval.
const lasting = ([manual, live]) => JSON.stringify([manual.filter((_, i) => ![4, 5, 7].includes(i)), live.filter((_, i) => ![4, 7].includes(i))]);
export function sameAccountLink(stored, manual, live) {
  try { return lasting(JSON.parse(stored)) === lasting([accountLinkIdentity(manual), accountLinkIdentity(live)]); } catch { return false; }
}

const ACCOUNTS = `SELECT json_group_array(json_object(
  'id',a.id,'account_slug',a.account_slug,'entity_slug',a.entity_slug,'mask',a.mask,
  'account_kind',a.account_kind,'institution',a.institution,'currency',a.currency,
  'balance_role',a.balance_role,'feed_mode',a.feed_mode,'external_ref',a.external_ref,
  'source_feed',a.source_feed,'label',a.label,'basis_state',a.basis_state,
  'owned',EXISTS(SELECT 1 FROM fin_entities e WHERE e.tenant_id=a.tenant_id
    AND e.entity_slug=a.entity_slug AND e.superseded_by_id IS NULL
    AND e.relationship='owned' AND e.basis_state='confirmed')))
  FROM (SELECT * FROM fin_accounts WHERE tenant_id=?1 AND account_slug IN (?2,?3)
    AND superseded_by_id IS NULL ORDER BY account_slug) a`;
// The active endpoints plus the most recent exact pair suffice for conflict and
// replay checks. Historic approvals are retained but never scanned wholesale.
const LINKS = `SELECT json_group_array(json_object('id',id,'manual_account_slug',manual_account_slug,
  'live_account_slug',live_account_slug,'identity_json',identity_json,
  'link_plan_hash',link_plan_hash,'unlink_plan_hash',unlink_plan_hash,'unlinked_at',unlinked_at))
  FROM (SELECT * FROM fin_account_links WHERE tenant_id=?1 AND unlinked_at IS NULL AND manual_account_slug IN (?2,?3)
    UNION SELECT * FROM fin_account_links WHERE tenant_id=?1 AND unlinked_at IS NULL AND live_account_slug IN (?2,?3)
    UNION SELECT * FROM fin_account_links WHERE id=(SELECT id FROM fin_account_links
      WHERE tenant_id=?1 AND manual_account_slug=?2 AND live_account_slug=?3 ORDER BY id DESC LIMIT 1)
    ORDER BY id)`;
const SNAPSHOT = `SELECT (${ACCOUNTS}) AS accounts,(${LINKS}) AS links`;
// A payment that the bank feed brings later is counted beside the copy in the older file, unless both use the same
// words. While the feed loads its history that can be any older day, and after that the days of its next read.
const STILL_BRINGS = `SELECT CASE WHEN b.state IN ('queued','running') THEN 'history'
    WHEN EXISTS (SELECT 1 FROM fin_transactions t WHERE t.tenant_id=a.tenant_id AND t.account_slug=?2 AND t.removed_at IS NULL
      AND t.superseded_by_id IS NULL AND t.posted_on>=date(i.last_synced_at,'-1 day')) THEN date(i.last_synced_at,'-1 day') END AS days
  FROM fin_accounts a JOIN bank_feed_items i ON i.tenant_id=a.tenant_id AND a.source_feed='bank-feed:'||i.item_ref AND i.removed_at IS NULL
  LEFT JOIN bank_feed_backfill b ON b.tenant_id=i.tenant_id AND b.item_ref=i.item_ref
  WHERE a.tenant_id=?1 AND a.account_slug=?3 AND a.superseded_by_id IS NULL`;
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(value)))).map(n => n.toString(16).padStart(2, '0')).join('');

/**
 * Couple every effective-account inventory mutation to its derived document
 * debt. The generation fences a writer that already read the old inventory;
 * the source row makes the incomplete replacement visible and retryable.
 */
export function bankActivityInvalidationPlan({ at }) {
  return [
    [
      `UPDATE bank_activity_refresh_state
          SET generation=generation+1,requested_at=?
        WHERE id=(SELECT CASE
          WHEN EXISTS (SELECT 1 FROM bank_activity_refresh_state WHERE id=1) THEN 1
          ELSE json_extract('bank activity refresh state unavailable','$') END)`,
      [at],
    ],
    [
      `UPDATE sources
          SET status='indexing',last_complete_sweep_at=NULL,sync_cursor=NULL,
              stale_reason='bank activity refresh pending'
        WHERE name='bank_activity' AND kind='bank_activity'`,
      [],
    ],
  ];
}

export function bankActivityInvalidationStatements(env, options) {
  return bankActivityInvalidationPlan(options)
    .map(([sql, binds]) => env.DB.prepare(sql).bind(...binds));
}

// One bank account shows the same payments in its file and in its live link. So the preview says how many of the
// different amounts in the file, on the days both cover, are in the live link too (within five days).
async function amountsInBoth(env, binds) {
  const { results } = await env.DB.prepare(`SELECT account_slug,posted_on AS day,amount_minor || '|' || direction AS kind FROM fin_transactions
    WHERE tenant_id=?1 AND account_slug IN (?2,?3) AND removed_at IS NULL AND superseded_by_id IS NULL AND pending=0
      AND amount_minor>0 AND posted_on IS NOT NULL ORDER BY posted_on`).bind(...binds).all();
  const file = results.filter(r => r.account_slug === binds[1]), live = results.filter(r => r.account_slug === binds[2]);
  if (!file.length || !live.length) return null;
  const from = [file[0].day, live[0].day].sort()[1], through = [file.at(-1).day, live.at(-1).day].sort()[0];
  const days = new Map(), amounts = new Map();
  for (const r of live) days.set(r.kind, [...(days.get(r.kind) || []), Date.parse(r.day)]);
  for (const r of file) if (r.day >= from && r.day <= through)
    amounts.set(r.kind, amounts.get(r.kind) || (days.get(r.kind) || []).some(d => Math.abs(d - Date.parse(r.day)) <= 5 * 86400000));
  return { from, through, in_file: amounts.size, in_both: [...amounts.values()].filter(Boolean).length };
}

// A file with only older payments shares no day with the live link, so no payment can be compared. Its last balance and
// the live rows after it must still lead to the balance that the bank gives.
// Keep the latest file balance, including zero. Filtering it out would silently
// compare an earlier day instead.
async function balancesJoin(env, binds) {
  const { results: [row] } = await env.DB.prepare(`SELECT f.current_minor AS file_balance,f.current_minor+COALESCE((SELECT sum(CASE t.direction WHEN 'inflow' THEN t.amount_minor ELSE -t.amount_minor END)
      FROM fin_transactions t WHERE t.tenant_id=?1 AND t.account_slug=?3 AND t.pending=0 AND t.removed_at IS NULL AND t.superseded_by_id IS NULL
        AND t.posted_on>f.as_of_date AND t.posted_on<=v.as_of_date),0)=v.current_minor AS joined
    FROM fin_balance_snapshots f JOIN fin_balance_snapshots v ON v.tenant_id=?1 AND v.account_slug=?3 AND v.current_minor IS NOT NULL AND v.as_of_date>=f.as_of_date
    WHERE f.tenant_id=?1 AND f.account_slug=?2 AND f.current_minor IS NOT NULL
    ORDER BY f.as_of_date DESC,f.id DESC,v.as_of_date DESC,v.id DESC LIMIT 1`).bind(...binds).all();
  return row;
}
const bankWords = a => (String(a.institution || '').toLowerCase().match(/\p{L}{3,}/gu) || []).filter(w => !/^(?:the|and|banks?|credit|union|national|first|federal|savings)$/.test(w));

// Only whole institution names are aliases. A word like "capital" must not match every Capital bank.
// Two banks that merged are not aliases: an owner can hold an account at each, and a wrong tie hides a payment.
const bankAliases = [
  ['bofa', 'bank of america'], ['citi', 'citibank'], ['capone', 'capital one'],
  ['becu', 'boeing employees credit union'], ['penfed', 'pentagon federal credit union'], ['wells fargo', 'wellsfargo'],
  ['三菱ufj銀行', '三菱ufj'],
];
function differentBanks(manual, live) {
  const file = bankWords(manual), bank = bankWords(live);
  if (!file.length || !bank.length || file.some(word => bank.includes(word))) return false;
  const names = [manual, live].map(a => String(a.institution).toLowerCase());
  return !bankAliases.some(pair => names.every(name => pair.includes(name)));
}

export async function maintainAccountLink(env, { tenantId = env.BANK_FEED_TENANT || 'primary',
  manualSlug, liveSlug, unlink = false, dryRun = true, approve = null, now = new Date(Date.now()).toISOString() } = {}) {
  if (![tenantId, manualSlug, liveSlug].every(s => typeof s === 'string' && SLUG.test(s)) ||
      manualSlug === liveSlug || typeof unlink !== 'boolean' || typeof dryRun !== 'boolean') throw new Error('Invalid account link scope.');
  if (!dryRun && !HASH.test(approve || '')) throw new Error('Exact owner approval is required; preview the account link first.');
  const binds = [tenantId, manualSlug, liveSlug];
  const snapshot = await env.DB.prepare(SNAPSHOT).bind(...binds).first();
  if (typeof snapshot?.accounts !== 'string' || typeof snapshot?.links !== 'string') throw new Error('Account link inventory unavailable.');
  const accounts = JSON.parse(snapshot.accounts), links = JSON.parse(snapshot.links);
  const manual = accounts.find(a => a.account_slug === manualSlug), live = accounts.find(a => a.account_slug === liveSlug);
  const last = links.filter(l => l.manual_account_slug === manualSlug && l.live_account_slug === liveSlug).at(-1);
  const active = last && last.unlinked_at === null ? last : null;
  const identity = manual && live ? JSON.stringify([accountLinkIdentity(manual), accountLinkIdentity(live)]) : null;
  const holds = Boolean(active && manual && live && sameAccountLink(active.identity_json, manual, live));
  const eligible = accounts.length === 2 && manual?.feed_mode === 'manual' && live?.feed_mode === 'live' &&
    accounts.every(a => a.owned === 1 && a.basis_state === 'confirmed') &&
    ['entity_slug', 'currency'].every(k => manual[k] === live[k]) &&
    (holds || manual.account_kind === live.account_kind || accounts.some(a => a.account_kind === 'other'));
  const conflict = links.some(l => l.unlinked_at === null && l.id !== active?.id);
  // Unlink must remain possible after an account changes or is retired. A new
  // link requires eligible current accounts and no competing active approval.
  const same = unlink || holds || !eligible || conflict ? null : await amountsInBoth(env, binds);
  const otherPayments = Boolean(same && same.in_file >= 5 && same.in_both < same.in_file / 2);
  const comparison = unlink || holds || !eligible || conflict || same?.in_file >= 5 || manual.balance_role !== 'asset' ? null : await balancesJoin(env, binds);
  // A live account that started at zero explains its own balance. Without
  // shared days, that sum says nothing about the file that ended at zero.
  const zeroOnly = comparison?.file_balance === 0 && comparison.joined === 1 && !same?.in_file;
  const joined = !comparison || zeroOnly ? null : comparison.joined === 1;
  const otherBank = (joined === false || zeroOnly) && differentBanks(manual, live);
  const blocked = !unlink && (!eligible || conflict || otherPayments || otherBank || Boolean(active && !holds));
  const blockedReason = !blocked ? null
    : !manual || !live ? `There is no account named "${manual ? liveSlug : manualSlug}".`
    : manual.feed_mode !== 'manual' || live.feed_mode !== 'live' ? 'The first account must come from a file and the second from a live bank link.'
    : manual.entity_slug !== live.entity_slug ? `The file account belongs to the company "${manual.entity_slug}" and the live one to "${live.entity_slug}".`
    : active && !holds ? 'The live link has become another account since these two were tied. Take the old tie away first with --unlink.'
    : conflict ? 'One of the two is already tied to another account.'
    : otherPayments ? `From ${same.from} to ${same.through} only ${same.in_both} of the ${same.in_file} different amounts in the file are in the live account too. This looks like another account.`
    : otherBank && zeroOnly ? 'The banks differ. The file ends at zero and the accounts share no days. Check the bank and the last four digits on the file.'
    : otherBank ? `The file is from ${manual.institution} and the live account is at ${live.institution}, and the last balance in the file does not lead to the live account's balance. This looks like another account. If they are one account, load the file again with --institution "${live.institution}".`
    : manual.account_kind !== live.account_kind ? `The file account is kept as ${manual.account_kind} and the live one as ${live.account_kind}. If they are one account, load the file again with --account-kind ${live.account_kind}.`
    : null;
  const desired = unlink ? !active : !!active && !blocked;
  const planHash = await digest(JSON.stringify(['account-link-v1', ...binds, unlink, snapshot.accounts, snapshot.links]));
  const receipt = { dry_run: dryRun, action: unlink ? 'unlink' : 'link', manual_account_slug: manualSlug,
    live_account_slug: liveSlug, accounts: accounts.map(a => ({ account_slug: a.account_slug,
      institution: a.institution, mask: a.mask, kind: a.account_kind, label: a.label, feed_mode: a.feed_mode })),
    blocked, ...(blockedReason ? { blocked_reason: blockedReason } : {}), ...(same ? { amounts_in_both: same } : {}), ...(joined === null ? {} : { balances_join: joined }),
    complete: desired, mutation_count: 0, plan_hash: planHash };
  if (dryRun) {
    const brings = blocked || desired || unlink ? null : (await env.DB.prepare(STILL_BRINGS).bind(...binds).first())?.days;
    return brings ? { ...receipt, feed_still_brings: brings } : receipt;
  }
  // A lost receipt can replay only the exact persisted approval in its still
  // current state. An old link hash cannot undo a later unlink or relink.
  const replay = desired && last && approve === (unlink ? last.unlink_plan_hash : last.link_plan_hash);
  if (!replay && approve !== planHash) throw new Error('Account link approval is stale; preview again.');
  if (blocked) throw new Error(`Account link is blocked. ${blockedReason || 'Review ownership and any existing link; unlink an outdated approval first.'}`);
  const guard = env.DB.prepare(`SELECT CASE WHEN (${ACCOUNTS})=?4 AND (${LINKS})=?5 THEN 1
    ELSE json_extract('account link snapshot changed','$') END AS verified`).bind(...binds, snapshot.accounts, snapshot.links);
  const statements = [guard];
  if (!desired) {
    statements.push(unlink
      ? env.DB.prepare(`UPDATE fin_account_links SET unlinked_at=?4,unlink_plan_hash=?5
          WHERE tenant_id=?1 AND manual_account_slug=?2 AND live_account_slug=?3 AND unlinked_at IS NULL`).bind(...binds, now, planHash)
      : env.DB.prepare(`INSERT INTO fin_account_links
          (tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
          VALUES (?1,?2,?3,?4,?5,?6)`).bind(...binds, identity, planHash, now),
      ...bankActivityInvalidationStatements(env, { at: now }));
  }
  const expectedHash = unlink ? (desired ? last?.unlink_plan_hash : planHash) : (desired ? active.link_plan_hash : planHash);
  const proof = unlink
    ? `NOT EXISTS(SELECT 1 FROM fin_account_links WHERE tenant_id=?1 AND manual_account_slug=?2 AND live_account_slug=?3 AND unlinked_at IS NULL)
       AND (?4 IS NULL OR EXISTS(SELECT 1 FROM fin_account_links WHERE tenant_id=?1 AND manual_account_slug=?2 AND live_account_slug=?3 AND unlink_plan_hash=?4))`
    : `EXISTS(SELECT 1 FROM fin_account_links WHERE tenant_id=?1 AND manual_account_slug=?2 AND live_account_slug=?3
       AND unlinked_at IS NULL AND link_plan_hash=?4 AND identity_json=?5)`;
  statements.push(env.DB.prepare(`SELECT CASE WHEN ${proof} THEN 1 ELSE json_extract('account link readback failed','$') END AS verified`)
    .bind(...binds, expectedHash ?? null, ...(unlink ? [] : [holds ? active.identity_json : identity])));
  const result = await env.DB.batch(statements);
  if (result.at(-1)?.results?.[0]?.verified !== 1) throw new Error('Account link readback unavailable.');
  return { ...receipt, complete: true, mutation_count: desired ? 0 : 1 };
}
