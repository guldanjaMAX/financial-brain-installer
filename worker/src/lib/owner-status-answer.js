import { readBankBalanceChecks } from './bank-balance-tie-out.js';
import { readEffectiveAccounts } from './ledger-reader.js';
import { ownerLedgerDay } from './ledger-question.js';
import { ownerConfidence } from './confidence.js';
import { ownerStatusQuestion } from './owner-status-question.js';
import { readOwnerStatusReport } from './owner-status-report.js';
import { assignedMoneyFeedSql, moneyDataLabel, moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
import { verifiedMoneySyncInstant } from './money-confidence.js';

// Saved status records establish observations, never completeness or live access.
function statusReading(kind, lines, coverage, missing, check) {
  const citations = lines.map(({ title, ts }, index) => ({
    n: index + 1, source: kind, source_kind: kind, ref: kind + ':status:' + (index + 1),
    title, ts, date_reliable: Boolean(ts), text_source: 'native', text_reliable: true,
  }));
  const answer = lines.map(({ line }, i) => line + ' [' + (i + 1) + '].').join('\n');
  return { mode: 'think', answer: (answer || missing) +
      '\n\nCoverage: ' + coverage + '\nMissing or counted twice: ' + missing +
      '\nEstimates: None.\nHow to check: ' + check,
    citations, results: citations.map(({ref, title, source, ts}, i) => ({
      chunk_uid: ref, title, source, ts, snippet: lines[i].line,
    })), gaps: [{ type: 'status_coverage_unverified', detail: missing, missing }],
    evidence_gate: { evidence: citations.map(c => c.n), supported: Boolean(lines.length), complete: false, partial: true, reason: missing },
    confidence: ownerConfidence({ percent: 0, basis: [coverage], missing: [missing] }),
    answer_contract: { version: 1, kind } };
}

// The day on the owner's own clock. In an American evening UTC is already a day ahead.
const bankDay = (env, ts) => ownerLedgerDay(ts, env.BRAIN_TIMEZONE)?.day ?? ts.slice(0, 10);

async function bankLinks(env, now) {
  const environment = moneyPlaidEnvironment(env);
  const label = moneyDataLabel(environment).data_label;
  const { results } = await env.DB.prepare(
    `SELECT a.account_slug,a.mask, COALESCE(NULLIF(a.institution,''),b.institution_label) AS bank,b.last_synced_at
     FROM fin_accounts a JOIN bank_feed_items b ON ${assignedMoneyFeedSql(environment)}
     WHERE a.tenant_id=? AND a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
     ORDER BY a.account_slug`).bind(String(env.BANK_FEED_TENANT || 'primary')).all();
  return results.map(row => {
    const bank = /^[\p{L}\d][\p{L}\d &.,'()-]{0,99}$/u.test(row.bank || '') && !/\d(?:[ -]*\d){4}/.test(row.bank)
      ? row.bank : null;
    const title = (bank || 'Account') + (/^\d{4}$/.test(row.mask) ? ' ending ' + row.mask : ' (last four unavailable)');
    const ts = verifiedMoneySyncInstant(row.last_synced_at, now) === null ? null : row.last_synced_at;
    return { slug: row.account_slug, title, ts, line: (label ? label + ' — ' : '') + title + ' is connected. ' + (bank ? '' : 'Institution not recorded. ') +
      (ts ? 'Last successful update ' + bankDay(env, ts) : 'Last update unknown') };
  });
}

// The bank checks cover connected accounts only. An account loaded from files
// has no bank to compare with, so without a line of its own the answer reads as
// if every account had been looked at while a month or more of one is missing.
async function fileAccounts(env, now) {
  const environment = moneyPlaidEnvironment(env);
  const label = moneyDataLabel(environment).data_label;
  const today = ownerLedgerDay(now, env.BRAIN_TIMEZONE)?.day;
  if (!today) return [];
  const accounts = (await readEffectiveAccounts(env)).filter(account => account.status === 'open' &&
    account.members.every(member => member.feed_mode === 'manual'));
  const lines = [];
  for (const account of accounts) {
    const slugs = account.members.map(member => member.account_slug);
    const { results } = await env.DB.prepare(
      `SELECT substr(t.posted_on,1,7) AS month,max(t.posted_on) AS last FROM fin_transactions t
       WHERE t.tenant_id=? AND t.superseded_by_id IS NULL AND t.removed_at IS NULL
         AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}
         AND t.pending=0 AND date(t.posted_on,'+0 days')=t.posted_on AND t.account_slug IN (${slugs.map(() => '?').join(',')})
       GROUP BY 1 ORDER BY 1`).bind(String(env.BANK_FEED_TENANT || 'primary'), ...slugs).all();
    if (!results?.length) continue;
    // A statement can end after its last entry. Its own last day is the better limit.
    const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value || '') && value <= today;
    const through = [results.at(-1).last, ...account.members.map(member => member.covered_to)].filter(day).sort().at(-1);
    if (!through) continue;
    const held = new Set(results.map(row => row.month)), empty = [];
    // Advance by calendar month, including years below 100 without the
    // Date.UTC two-digit year pivot. Invalid posting dates were filtered in SQL.
    for (let month = results[0].month; month < results.at(-1).month;) {
      const [year, number] = month.split('-').map(Number);
      month = number === 12 ? String(year + 1).padStart(4, '0') + '-01' : month.slice(0, 5) + String(number + 1).padStart(2, '0');
      if (!held.has(month)) empty.push(month);
    }
    const named = /^[\p{L}\d][\p{L}\d &.,'()-]{0,99}$/u.test(account.label || '') && !/\d(?:[ -]*\d){4}/.test(account.label);
    const ending = /^\d{4}$/.test(account.mask || '') ? ` ending ${account.mask}` : '';
    const title = (named ? account.label.replace(/^account\b/, 'Account') : 'Account') +
      (ending && !(named && account.label.includes(account.mask)) ? ending : '');
    const shown = empty.slice(-12);
    if (through === today && !shown.length) continue;
    lines.push({ title, ts: null, line: `${label ? label + ' — ' : ''}${title} is loaded from files, not from a bank connection.` +
      (through < today ? ` Its records stop at ${through}; later days are not loaded` : ' Its records run through today') +
      (shown.length ? `. No entries are saved for ${shown.join(', ')}${empty.length > shown.length ? ` and ${empty.length - shown.length} earlier months` : ''}` : '') });
  }
  return lines;
}

async function connectedBanks(env, now) {
  const lines = await bankLinks(env, now);
  return statusReading('ledger', lines, 'Open accounts linked to a connected bank in the saved records.',
    (lines.length ? '' : 'No confirmed bank connections were found. ') +
    'Links still awaiting assignment or reconnection may be missing. A saved link does not confirm a current update.',
    'Compare the accounts and update dates with Banks.');
}

async function bankChecks(env, now) {
  const comparison = await readBankBalanceChecks(env, { now, owner: true });
  const links = await bankLinks(env, now).catch(() => []);
  const label = moneyDataLabel(moneyPlaidEnvironment(env)).data_label;
  const last = comparison.checks.findLast(check => check.difference || check.unresolved_gap);
  return comparison.checks.map(check => {
    // A balance observation and a successful update can have different dates.
    const link = links.find(row => row.slug === check.account_slug);
    const ts = verifiedMoneySyncInstant(check.as_of, now) === null ? null : check.as_of;
    const date = ts ? bankDay(env, ts) : 'unknown';
    const sync = link?.ts ? bankDay(env, link.ts) : 'unknown';
    const detail = check.state === 'stale' && !check.unresolved_gap
      ? check.label + ': The bank comparison is out of date. Last balance date ' + date + '. Last successful link update ' + sync
      : (check === last && comparison.others_note ? check.text + ' ' + comparison.others_note : check.text).replace(/\.$/, '');
    return { title: check.label + ' bank comparison', ts, line: (label ? label + ' — ' : '') + detail };
  });
}

/** Anything missing, stuck or behind, per source, in the owner's local time. */
async function statusReport(env, question, now, options) {
  const asked = ownerStatusQuestion(question);
  const report = asked && await readOwnerStatusReport(env, { ...options, now, asked });
  if (!report) return null;
  const missing = report.complete ? 'A good load cannot prove that a source sent every record.'
    : 'Some sources are not fully loaded, not connected or could not be checked.';
  return { mode: 'think', answer: report.text, citations: report.citations ?? [], results: [],
    gaps: [{ type: 'status_coverage_unverified', detail: missing, missing }],
    evidence_gate: { evidence: report.citations?.map(row => row.n) ?? [], supported: true, complete: false, partial: !report.complete, reason: missing },
    confidence: ownerConfidence({ percent: 0, basis: ['Saved source loads and bank checks.'], missing: [missing] }),
    answer_contract: { version: 1, kind: 'status' } };
}

export async function ownerStatusAnswer(env, question, now = Date.now(), options = {}) {
  if (/^(?:which|what) (?:(?:of )?my )?bank accounts are connected\??$/i.test(question)) {
    return connectedBanks(env, now);
  }
  if (/^are (?:there )?any bank transactions or dates missing this month\??$/i.test(question)) {
    const day = ownerLedgerDay(now, env.BRAIN_TIMEZONE)?.day;
    const banks = await bankChecks(env, now).catch(() => []);
    const files = await fileAccounts(env, now).catch(() => null);
    const lines = [...(files || []), ...banks];
    return statusReading('ledger', lines,
      'Latest saved bank checks' + (day ? ' for review of ' + day.slice(0, 7) + '-01 through ' + day : '') + '.',
      (banks.length ? '' : 'No bank comparison is available. ') +
      (files ? '' : 'Accounts loaded from files could not be checked. ') +
      'A balance check alone cannot tell which transactions or dates are missing or repeated.',
      'Compare the posted entries with each bank statement for this month.');
  }
  // The saved check of each linked account, with its day and any difference.
  if (/^do(?:es)? (?:all )?(?:of )?my (?:bank )?(?:account )?balances? (?:all )?match(?: (?:my|the) banks?)?\??$/i.test(question.trim())) {
    const banks = await bankChecks(env, now).catch(() => []);
    return statusReading('ledger', banks, 'The latest saved bank check of each linked account.',
      (banks.length ? '' : 'No bank comparison is available. ') +
      'Accounts loaded from files have no bank balance to compare with. Balances that match do not prove that every entry was recorded.',
      'Compare the balance and date of each account with your bank.');
  }
  return statusReport(env, question, now, options);
}
