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

async function connectedBanks(env, now) {
  const environment = moneyPlaidEnvironment(env);
  const label = moneyDataLabel(environment).data_label;
  const { results } = await env.DB.prepare(
    `SELECT a.mask, COALESCE(NULLIF(a.institution,''),b.institution_label) AS bank,b.last_synced_at
     FROM fin_accounts a JOIN bank_feed_items b ON ${assignedMoneyFeedSql(environment)}
     WHERE a.superseded_by_id IS NULL AND ${moneyLedgerScopeSql('fin_accounts', 'a', environment)}
     ORDER BY a.tenant_id,a.account_slug`).all();
  const lines = results.map(row => {
    const bank = /^[\p{L}\d][\p{L}\d &.,'()-]{0,99}$/u.test(row.bank || '') && !/\d(?:[ -]*\d){4}/.test(row.bank)
      ? row.bank : null;
    const title = (bank || 'Account') + (/^\d{4}$/.test(row.mask) ? ' ending ' + row.mask : ' (last four unavailable)');
    const ts = verifiedMoneySyncInstant(row.last_synced_at, now) === null ? null : row.last_synced_at;
    return { title, ts, line: (label ? label + ' — ' : '') + title + ' is connected. ' + (bank ? '' : 'Institution not recorded. ') +
      (ts ? 'Last successful update ' + ts.slice(0, 10) : 'Last update unknown') };
  });
  return statusReading('ledger', lines, 'Open accounts linked to a connected bank in the saved records.',
    (lines.length ? '' : 'No confirmed bank connections were found. ') +
    'Links still awaiting assignment or reconnection may be missing. A saved link does not confirm a current update.',
    'Compare the accounts and update dates with Banks.');
}

export async function ownerStatusAnswer(env, question, now = Date.now()) {
  if (/^(?:which|what) (?:(?:of )?my )?bank accounts are connected\??$/i.test(question)) {
    return connectedBanks(env, now);
  }
  return null;
}
