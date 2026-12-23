import { readBankBalanceChecks } from './bank-balance-tie-out.js';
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
      (ts ? 'Last successful update ' + ts.slice(0, 10) : 'Last update unknown') };
  });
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
  return comparison.checks.map(check => {
    // A balance observation and a successful update can have different dates.
    const link = links.find(row => row.slug === check.account_slug);
    const ts = verifiedMoneySyncInstant(check.as_of, now) === null ? null : check.as_of;
    const date = ts ? ts.slice(0, 10) : 'unknown';
    const sync = link?.ts ? link.ts.slice(0, 10) : 'unknown';
    const detail = check.state === 'stale' && !check.unresolved_gap
      ? check.label + ': The bank comparison is out of date. Last balance date ' + date + '. Last successful link update ' + sync
      : check.text.replace(/\.$/, '');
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
    const lines = await bankChecks(env, now);
    return statusReading('ledger', lines,
      'Latest saved bank checks' + (day ? ' for review of ' + day.slice(0, 7) + '-01 through ' + day : '') + '.',
      (lines.length ? '' : 'No bank comparison is available. ') +
      'A balance check alone cannot tell which transactions or dates are missing or repeated.',
      'Compare the posted entries with each bank statement for this month.');
  }
  return statusReport(env, question, now, options);
}
