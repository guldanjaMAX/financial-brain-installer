import { readBankBalanceChecks } from './bank-balance-tie-out.js';
import { ownerLedgerDay } from './ledger-question.js';
import { freshnessReport, recentSourceItemDates } from './store-d1.js';
import { sourceTiming } from './owner-source-status.js';
import { ownerConfidence } from './confidence.js';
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

async function freshnessReading(env, now) {
  // Use the existing owner wording. Diagnostic reasons, provider messages and
  // the time of a failed attempt are not evidence of a successful update.
  const report = await freshnessReport(env, { now, includeStorageCounts: false }).catch(() => null);
  const sources = report?.sources || [];
  const newest = sources.length ? await recentSourceItemDates(env).catch(() => new Map()) : new Map();
  const lines = sources.map(source => {
    const checked = verifiedMoneySyncInstant(source.last_check_at, now) !== null ? source.last_check_at : null;
    const scan = verifiedMoneySyncInstant(source.last_complete_sweep_at, now) !== null ? source.last_complete_sweep_at : null;
    const ts = checked || scan;
    const name = source.name.replace(/[-_]+/g, ' ');
    const named = source.kind === 'custom_api' || sources.some(other => other !== source && other.kind === source.kind);
    const title = named && /^[\p{L}][\p{L} .]{0,79}$/u.test(name) ? name + ' — ' : '';
    const sentence = source.owner_status.sentence;
    const dates = sourceTiming({ last_check_at: checked, newest_item_at: newest.get(source.name) }, now);
    return { title: title + sentence, ts, line: title + sentence + ' ' + dates.replace(/\.$/, '') +
      (!checked && scan ? '. Last complete scan ' + scan.slice(0, 10) : '') };
  });
  const banks = await bankChecks(env, now);
  return statusReading('status', [...lines, ...banks], 'Saved source updates and bank checks.',
    (lines.length ? '' : 'Source update dates are unavailable. ') +
    (banks.length ? '' : 'No bank checks were available. ') +
    'An update alone cannot confirm that every record was saved or read.',
    'Compare these dates with the latest records in each source.');
}

export async function ownerStatusAnswer(env, question, now = Date.now()) {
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
  if (/^what (?:data|information) is (?:missing or out of date|out of date or missing) in (?:my |our )?brain\??$/i.test(question)) {
    return freshnessReading(env, now);
  }
  return null;
}
