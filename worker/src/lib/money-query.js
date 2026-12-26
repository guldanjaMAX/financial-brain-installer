import { readWithPostingChecks } from './ledger-reader.js';
import {withOwnerCorrections} from './save-anything.js';
import { readBankBalanceChecks, moneyBankBalanceChecks, bankComparisonReason, bankComparisonUnresolved } from './bank-balance-tie-out.js';
import { queryMeasureRisks, queryContextRisks, moneyRiskMateriality, questionMoneyEvidence, requestedMoneyRanking, inferredPostedMeasure } from './money-query-risk.js';
import { certifyMoneyQuery } from './money-query-certificate.js';
import { headlineCertificate, checkHeadlineSupport } from './money-headline-support.js';
import { moneyTypeCertificate } from './money-type-certificate.js';
import { moneyQueryScopedAccounts } from './money-query-account-scope.js';
import { moneyDepositParts, unmatchedTransferDeposits, transferDepositLines, moneyMovementExclusions, moneyQuestionAccounts, ownEntityMoveGaps, summaryWarnings, movementProjection, groupedWarnings, monthlyMoves } from './money-query-exclusions.js';
import { PENDING_LEAD_DAYS } from './money-pending.js';
import { moneyMinorText, bankPayeeText, moneyPresentation } from './money-format.js';
import { ownerMoneyDay as ownerLedgerDay } from './money-format.js';
import { moneyDayArguments } from './local-date-time.js';
import { moneyBalances } from './money-balances.js';
import { moneyBankFreshness } from './bank-feed-health.js';
import { historyCoverageStartSql } from './money-history.js';
import { bankAnswer, bankAnswerSql, bankLinkAnswers } from './bank-link-answers.js';
import { readRepeatEvidence } from './money-query-overlap.js';
import { moneyQueryQuality } from './money-query-quality.js';
import { PROCESSOR_SWEEP_LOOKBACK_DAYS } from './clean-money-transfers.js';
import { MONEY_TABLES, MONEY_TABLE_COLUMNS, unavailableMoneyQuery, unreadMoneyDays, localDateFor, boundMoneyQueryReply, MONEY_QUERY_OFFSET_MAX, moneyQueryPage, presetPage, MONEY_MCP_PAGE_HEADER, MONEY_QUERY_PAGE_ROWS, MONEY_QUERY_DEFAULT_ROWS } from './money-query-contract.js';
import { feedReplacementNotes } from './feed-replaces-import.js';
import { cleanMoneyCtes, CLEAN_MONEY_VIEWS, cleanMoneySnapshotSql, stagedMoneySnapshot, EMPTY_MONEY_MEMBERSHIP_CTE, classifiedMoneyCtes, moneyMembershipDecisions, MoneySnapshotLimitError } from './clean-money.js';
import { missingPlaidTransferEvidence, readWithOptionalPlaidTransferEvidence } from './transfer-group-label.js';
import { taxPaymentRows, taxPaymentPage, taxPaymentTotals } from './money-tax-payments.js';
import { moneySummaryReply, prepareMoneySummary, unavailableMoneySummary } from './money-query-summary.js';
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';
import { findPayment } from './find-payment.js';
export { CLEAN_MONEY_CTES, CLEAN_MONEY_VIEWS } from './clean-money.js';
import { moneyConfidenceSnapshotSql, moneyConfidenceScope, confidenceAmountsSql,
  scoreMoneyConfidence, unknownMoneyConfidence, confidenceText, paymentEvidenceConfidence, limitMoneyConfidence,
  verifiedMoneySyncInstant, moneyDiscoveryGaps } from './money-confidence.js';
import { simpleFinMinorUnitSnapshotSql, SIMPLEFIN_MINOR_UNIT_UNAVAILABLE, describeSimpleFinMinorUnitGaps, simpleFinMinorUnitEvidenceSql } from './simplefin-minor-unit-evidence.js';
import { moneySqlConfidence, moneySqlUsesClock } from './money-confidence.js';
import { moneyQueryBankHistory, moneyQueryConfidence, moneyQueryEvidence, readsRepaymentMeasure, repaymentUncertainty } from './money-query-confidence.js';
import { loanProceedsConfidence } from './money-loan-proceeds-confidence.js';
import { portableMoneyMedian } from './money-query-median.js';
import { importedCopyNotes } from './feed-import-copies.js';
import { transactionInput, needsTenantProof, tenantProofSql, pairingWorkProbe, moneyQuerySelection, moneyQueryWindow, moneyDateRange, isoDay, shiftDay, POSTING_DATE_FLOOR, POSTING_DATE_CEILING } from './money-query-budget.js';
import { loopWork, sourceAliases, callerCteNames, loopBounds, loopName, formatWorkMultiplier } from './money-query-plan.js';
import { customApiVisibilitySql, readWithCustomApiVisibility } from './custom-api-visibility.js';
import { readBalanceRecomputeSnapshot, balanceRecomputeCtes } from './money-balance-recompute.js';
import { positionCtes } from './bank-balance-scope.js';
import { removedAccount, balanceQuestionDay } from './bank-balance-scope.js';
import { moneyAccountsCte, readMoneyBalanceEvidence, balanceResultScope, positionInputs } from './money-balance-evidence.js';
import { DISCOVERED_LEDGER_REFERENCE_SQL, DISCOVERED_PROVIDER_CONFLICT_SQL, MONEY_FEED_ASSIGNMENTS_SQL,
  moneyDataLabel, moneyItemEnvironmentSql, moneyLedgerScopeSql, moneyPlaidEnvironment } from './money-feed-assignment.js';
export { loopWork } from './money-query-plan.js';
export { MONEY_TABLES, MONEY_GUIDE, MONEY_EXAMPLE_SQL } from './money-query-contract.js';

const allowed = new Set(MONEY_TABLES);
const virtual = new Set(CLEAN_MONEY_VIEWS);
const documentViews = new Set(['document_index','document_sources']);
const MAX_RESULT_CHARS = 1_000_000;

const functions = new Set(('concat concat_ws octet_length unhex sign soundex likely unlikely likelihood sqlite_version sqlite_source_id sqlite_compileoption_get sqlite_compileoption_used ceil ceiling floor trunc mod pow power sqrt exp ln log log10 log2 acos acosh asin asinh atan atan2 atanh cos cosh sin sinh tan tanh degrees radians pi json_error_position json_pretty jsonb jsonb_array jsonb_object jsonb_extract jsonb_insert jsonb_replace jsonb_set jsonb_remove jsonb_patch jsonb_group_array jsonb_group_object abs avg count sum total min max round coalesce ifnull nullif iif length substr substring instr lower upper trim ltrim rtrim typeof cast date time datetime julianday strftime unixepoch timediff current_date current_time current_timestamp printf format group_concat string_agg json json_array json_object json_extract json_valid json_type json_array_length json_group_array json_group_object row_number rank dense_rank lag lead first_value last_value nth_value ntile percent_rank cume_dist random hex quote unicode char').split(' '));
const internalError = Symbol('money-query-error');
const reasons = {
  not_one_statement:'Send exactly one SELECT, VALUES or nonrecursive WITH statement.',
  unbalanced_parentheses:'Balance every opening and closing parenthesis.',
  write_or_schema:'Writes and schema statements are not available.',
  virtual_table_not_allowed:'Only json_each() and json_tree() table readers are available.',
  recursive:'Recursive CTEs are not supported; use window functions.',
  reserved_name:'Names starting with mq_ are reserved, and a CTE cannot be named txn, coverage, transfer_pairs, fin_transactions, document_index or document_sources when it also reads that view.',
  window_incomplete:'Pass both from and through for a period.',
  window_date:'Use real calendar dates in YYYY-MM-DD form for from and through.',
  window_order:'from must be on or before through.',
  window_raw_mix:'For raw fin_transactions lifecycle reads, omit from/through (and to); keep period_from/period_to and explicit posted_on bounds in SQL. Do not mix raw rows with txn in that request. Until the lookup completes, the lifecycle amount is unknown, never $0 or none.',
  too_long:'SQL must be at most 20,000 characters.',
  too_many_tokens:'SQL must contain at most 4,000 tokens; split the query.',
  unsupported_character:'Bind parameters and unsupported SQL characters are not accepted; use literal values.',
  unterminated:'Close every quoted value, quoted identifier and block comment.',
  max_rows:'max_rows must be a positive integer; at most 1,000 rows are returned.',
  offset:'Use the returned page.next_offset with the same SQL and a unique outer ORDER BY. Offset is available for SQL reads without a support certificate.',
  coverage_preset:'Use preset year_coverage with an optional calendar year and time zone, without other query arguments.',
  preset:'Use preset "tax_payments" with optional year, max_rows or time_zone, or send a SQL query.',
  year:'Pass year as a calendar year integer from 1900 through 2999.',
  value_too_big:'A value in this query grew past the 2,000,000-byte database limit. Return rows instead of aggregating many rows into one cell, or select fewer columns.',
  too_many_selects:'The database joins at most 5 SELECTs with UNION, EXCEPT or INTERSECT. Use one SELECT with GROUP BY, or join groups of five: SELECT * FROM (five SELECTs) UNION ALL SELECT * FROM (the next five).',
  too_deep:'The database nests at most 100 conditions, and each AND, OR or + in one row nests one deeper. Put brackets around groups of 25: (a OR b OR c) OR (d OR e OR f).',
  too_many_columns:'A query here returns at most 98 columns. Return one row per month, account or payee instead of one column for each.',
  pattern_too_long:"The database reads LIKE and GLOB patterns of at most 50 bytes. For a longer text use instr(lower(column),'the text in lower case') > 0.",
};
// D1 refuses SQL that Node's SQLite runs. Name the limit and a form that works,
// so the next query answers instead of guessing.
const databaseLimits = [
  [/too many terms in compound SELECT/i,'too_many_selects'],
  [/Expression tree is too large/i,'too_deep'],
  [/too many columns/i,'too_many_columns'],
  [/LIKE or GLOB pattern too complex/i,'pattern_too_long'],
  [/string or blob too big|SQLITE_TOOBIG/i,'value_too_big'],
];
const databaseLimit = failure => databaseLimits.find(([text]) => text.test(String(failure?.message ?? '')))?.[1];
const error = (code = 'MONEY_QUERY_INVALID', reason = null, detail = null, limit = null) => {
  const sentence = reason === 'table_not_readable' ? `${detail??'That table'} is not readable. Readable tables and views are listed in brain_money_guide.` :
    reason === 'function_not_allowed' ? `${detail}() is not available. For a median, use window functions.` :
    reason === 'unsupported_character' && ['?',':','@','$'].includes(detail) ? `Unsupported character: ${detail}. Use literal values instead of bind parameters.` :
    reason === 'sql_error' ? detail ? `SQLite said: ${detail}.` : 'The SQL did not compile.' : reasons[reason];
  return Object.assign(new Error({
  MONEY_QUERY_WINDOW: 'from and to must both be YYYY-MM-DD dates with from on or before to.',
  MONEY_QUERY_INVALID: 'Use one read-only SELECT over the money or document-metadata tables in brain_money_guide.',
  MONEY_QUERY_TIMEOUT: 'This read took longer than expected. A shorter date range or one account can help fill in the amount.',
  MONEY_QUERY_BUSY: 'This same read is still in progress. You can check one account or a shorter period now.',
  MONEY_QUERY_TOO_HEAVY: reason==='pairing' ? `Too many possible transfer pairs fall in this period (about ${detail} candidates; the limit is ${limit}). Narrow from/through, or read fin_transactions without them using account_slug='...' AND posted_on BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD', with removed_at IS NULL AND superseded_by_id IS NULL AND pending=0. State that own transfers, card payments and duplicate feeds have not been removed.` : `This query would compare too many rows with each other (about ${detail} row visits; the limit is ${limit}). Join on id, account_identity, or an exact amount and date; aggregate with GROUP BY; use window functions such as SUM() OVER (ORDER BY posted_on) or LAG() instead of a self-join or correlated subquery; or narrow from/through.`,
  MONEY_QUERY_SCAN_LIMIT: detail==='raw' ? "This raw transaction input exceeds the scan budget. Read fin_transactions with id BETWEEN literal bounds, or account_slug='...' AND posted_on BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD', without from/through. Keep the selected input below the budget; a returned-row LIMIT does not reduce the input." : 'This Brain has more transaction rows than one query can read at once. Pass from and through (YYYY-MM-DD) to brain_money_query to read txn, coverage and transfer_pairs for a period. Split a long period into shorter ones and add the results. A returned-row LIMIT does not reduce the input.',
  MONEY_QUERY_HISTORY_LIMIT: "This Brain's transaction history is larger than the clean views can read (more than 200,000 stored rows), so txn, coverage and transfer_pairs are not available here. Read one account at a time from fin_transactions with account_slug='...' AND posted_on BETWEEN 'YYYY-MM-DD' AND 'YYYY-MM-DD', keep rows where removed_at IS NULL AND superseded_by_id IS NULL AND pending=0, and state that own transfers, card payments and duplicate feeds have not been removed.",
  MONEY_QUERY_UNAVAILABLE: reason === 'transient_read_failed'
    ? 'The database stayed temporarily unavailable after one bounded retry. Answer from available evidence and state which money rows are still missing.'
    : 'The money query could not complete. Check the guide and retry a narrower query.',
}[code] + (code === 'MONEY_QUERY_INVALID' && sentence ? ' Reason: ' + sentence : '')), { code, reason, detail, [internalError]: true });
};

// Only witnessed D1 interruptions can earn one replay of a rejected read.
// Keep the marker and reason on the same line; quotas and SQL errors are final.
function transientMoneyRead(failure) {
  return [failure?.message, failure?.cause?.message].some(message => typeof message === 'string' &&
    /^D1_ERROR:[^\S\r\n]*(?:network[^\S\r\n]+connection[^\S\r\n]+lost\b|D1[^\S\r\n]+DB[^\S\r\n]+is[^\S\r\n]+overloaded\b|(?:D1[^\S\r\n]+DB[^\S\r\n]+)?exceeded[^\S\r\n]+(?:its[^\S\r\n]+)?CPU[^\S\r\n]+time[^\S\r\n]+limit\b|D1 DB storage operation exceeded timeout which caused object to be reset\b)/i.test(message));
}

function sqlError(failure) {
  const limit = databaseLimit(failure);
  if (limit) return error('MONEY_QUERY_INVALID',limit);
  const detail = /(?:no such (?:column|table|function): [\w.$]{1,64}|ambiguous column name: [\w.$]{1,64}|near "[^"\n]{0,40}": syntax error|circular reference: [\w$]{1,64})(?![\w.$])/.exec(String(failure?.message ?? ''))?.[0] ?? null;
  return error('MONEY_QUERY_INVALID','sql_error',detail);
}

export function parseMoneyWindow(body) {
  const {from = null, through = null} = body ?? {};
  if (from === null && through === null) return null;
  if (from === null || through === null) throw error('MONEY_QUERY_INVALID','window_incomplete');
  const valid = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    Number.isFinite(Date.parse(v + 'T00:00:00Z')) && new Date(v + 'T00:00:00Z').toISOString().slice(0,10) === v;
  if (![from,through].every(valid)) throw error('MONEY_QUERY_INVALID','window_date');
  if (from > through) throw error('MONEY_QUERY_INVALID','window_order');
  const add = shiftDay;
  // Three days finds partners; another three finds their competing partners.
  // A three-day slice would falsely prove the Jan 30 / Feb 1 pair when a
  // competing Jan 27 receipt exists. Membership reads no other row evidence.
  return {from,through,scanFrom:add(from,-6),scanThrough:add(through,6)};
}

// Tokenization establishes statement/parenthesis boundaries and reserved names.
// SQLite resolves CTE visibility and read targets; wording is never authority.
function tokensOf(sql) {
  const tokens = []; let i = 0;
  while (i < sql.length) {
    const tail = sql.slice(i);
    let m;
    if ((m = /^\s+/.exec(tail))) { i += m[0].length; continue; }
    if (tail.startsWith('--')) { const end = tail.indexOf('\n'); i += end < 0 ? tail.length : end; continue; }
    if (tail.startsWith('/*')) { const end = tail.indexOf('*/', 2); if (end < 0) throw error('MONEY_QUERY_INVALID','unterminated'); i += end + 2; continue; }
    const tokenStart = i;
    const quote = tail[0];
    if (["'", '"', '`', '['].includes(quote)) {
      const close = quote === '[' ? ']' : quote; let value = ''; let ended = false; i++;
      while (i < sql.length) {
        if (sql[i] === close) {
          if (quote !== '[' && sql[i + 1] === close) { value += close; i += 2; continue; }
          i++; ended = true; break;
        }
        value += sql[i++];
      }
      if (!ended) throw error('MONEY_QUERY_INVALID','unterminated');
      tokens.push({ v: value.toLowerCase(), kind: quote === "'" ? 'string' : 'identifier' });
    } else if ((m = /^[a-z_-￿][a-z_0-9$-￿]*/i.exec(tail))) {
      tokens.push({ v: m[0].toLowerCase(), kind: 'word' }); i += m[0].length;
    } else if ((m = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i.exec(tail))) {
      tokens.push({ v: m[0], kind: 'number' }); i += m[0].length;
    } else {
      if (!/[(),.;*+\-/%=<>!|&~]/.test(quote)) throw error('MONEY_QUERY_INVALID','unsupported_character',quote);
      tokens.push({ v: quote, kind: 'punctuation' }); i++;
    }
    tokens.at(-1).start = tokenStart; tokens.at(-1).end = i; tokens.at(-1).raw = sql.slice(tokenStart, i);
    if (tokens.length > 4000) throw error('MONEY_QUERY_INVALID','too_many_tokens');
  }
  return tokens;
}

// EXPLAIN compiles but never runs submitted SQL. A SELECT wrapper excludes
// writes, PRAGMAs and control statements even when hidden behind WITH.
export async function validateMoneySql(sql, read) {
  if (typeof sql !== 'string' || !sql.trim()) throw error();
  if(sql.length>20000)throw error('MONEY_QUERY_INVALID','too_long');
  const tokens = tokensOf(sql);
  if (tokens.at(-1)?.v === ';' && tokens.at(-1)?.kind === 'punctuation') tokens.pop();
  if (!tokens.length || tokens.some(t => t.kind === 'punctuation' && t.v === ';')) throw error('MONEY_QUERY_INVALID','not_one_statement');
  let depth = 0;
  for (const t of tokens) {
    if (['word','identifier'].includes(t.kind) && t.v.startsWith('mq_')) throw error('MONEY_QUERY_INVALID','reserved_name');
    // The history guard uses an invalid JSON path as a private sentinel. A
    // caller literal cannot impersonate that diagnostic in the error handler.
    if (t.kind === 'string' && t.v.includes('mq_history_limit')) throw error('MONEY_QUERY_INVALID','reserved_name');
    if (t.kind !== 'punctuation') continue;
    if (t.v === '(') depth++;
    if (t.v === ')' && --depth < 0) throw error('MONEY_QUERY_INVALID','unbalanced_parentheses');
  }
  if (depth !== 0) throw error('MONEY_QUERY_INVALID','unbalanced_parentheses');
  // SQLite resolves main.table past a same-named CTE. Normalize qualified
  // ledger names before compiling so every executable read uses the projection.
  const qualifiers = tokens.filter((token, i) => token.v === 'main' && token.kind !== 'punctuation' &&
    tokens[i+1]?.kind === 'punctuation' && tokens[i+1].v === '.' &&
    MONEY_TABLES.includes(tokens[i+2]?.v) && moneyLedgerScopeSql(tokens[i+2].v, 'a'));
  if (qualifiers.length) {
    const shadowed = callerCteNames(tokens);
    for (const qualifier of qualifiers.reverse()) {
      const table = tokens[tokens.indexOf(qualifier)+2];
      if (shadowed.has(table.v)) throw error('MONEY_QUERY_INVALID','reserved_name');
      sql = sql.slice(0, qualifier.start) + sql.slice(table.start);
    }
    return validateMoneySql(sql, read);
  }
  const medianSql = portableMoneyMedian(sql, tokens);
  if (medianSql) return validateMoneySql(medianSql, read);
  if (!['select','with','values'].includes(tokens[0].v)) {
    // Compile only inside a SELECT wrapper: even an otherwise valid write
    // cannot execute here. Keep SQLite's validation boundary observable.
    try { await read('EXPLAIN SELECT * FROM (\n' + sql + '\n)'); }
    catch (failure) { if (failure?.[internalError]) throw failure; }
    throw error('MONEY_QUERY_INVALID','write_or_schema');
  }
  const query = sql.slice(tokens[0].start, tokens.at(-1).end);
  const prefixEnd = tokens[0].v === 'with' ? (tokens[1]?.kind === 'word' && tokens[1]?.v === 'recursive' ? tokens[1].end : tokens[0].end) - tokens[0].start : null;
  const catalogue = await read("SELECT name,type,tbl_name,rootpage FROM sqlite_schema WHERE type IN ('table','view','index') LIMIT 4097");
  if (catalogue.length > 4096 || catalogue.some(r => typeof r.name !== 'string' || !Number.isSafeInteger(r.rootpage))) throw error('MONEY_QUERY_UNAVAILABLE');
  const roots = new Map(catalogue.filter(r => r.rootpage > 0).map(r => [r.rootpage, r.tbl_name.toLowerCase()]));
  let plan, expanded = query, usedShapes = false;
  // Both JSON module identities come from the same compiled VM as the
  // submitted query. Pointer text is request-local, never cached across D1 calls.
  let marker = 'mq_json_probe';
  while (sql.includes(marker)) marker += '_';
  const probes = ['json_each', 'json_tree'].map((name, i) => ({name, value: JSON.stringify([marker + i])}));
  const wrap = q => 'SELECT *, ' + probes.map(p => '(SELECT count(*) FROM ' + p.name + "('" + p.value + "'))").join(',') + ' FROM (\n' + q + '\n)';
  const explain = q => read('EXPLAIN ' + wrap(q));
  try { plan = await explain(query); }
  catch (e) {
    if (e?.[internalError]) throw e;
    // Clean views are request-local definitions. Try them only after SQLite
    // cannot resolve the plain statement, so harmless CTE shadows still work.
    // Empty public shapes isolate caller access from the trusted classifier's
    // private review evidence. They are compilation inputs, never answer data.
    const shapes = [...virtual,...documentViews];
    // A constant-row shape makes SQLite choose full scans for every join, even
    // when the real frozen view supports an automatic id index. An empty JSON
    // reader preserves that planning choice without adding data or authority.
    const ctes = shapes.map(name => name + ' AS MATERIALIZED (SELECT ' + MONEY_TABLE_COLUMNS[name].map(f => 'NULL AS ' + f).join(',') + " FROM json_each('[]') AS mq_shape WHERE 0)").join(',');
    expanded = 'WITH ' + ctes + ' SELECT * FROM (\n' + query + '\n)';
    usedShapes = true;
    try { plan = await explain(expanded); }
    catch (failure) { if (failure?.[internalError]) throw failure; throw sqlError(failure); }
  }
  if (!plan.length || plan.some(r => typeof r.opcode !== 'string')) throw error('MONEY_QUERY_UNAVAILABLE');
  const references = new Set();
  for (const row of plan) {
    if (row.opcode === 'OpenRead' || row.opcode === 'ReopenIdx') {
      const table = roots.get(row.p2);
      if (row.p3 !== 0 || !allowed.has(table)) throw error('MONEY_QUERY_INVALID','table_not_readable',table ?? null);
      references.add(table);
    }
    if (['OpenWrite','CreateBtree','Destroy','Clear','ParseSchema','SetCookie','VUpdate','Vacuum','JournalMode','Checkpoint'].includes(row.opcode)) throw error('MONEY_QUERY_INVALID','write_or_schema');
    if (row.opcode === 'Transaction' && row.p2 !== 0) throw error('MONEY_QUERY_INVALID','write_or_schema');
    if (['Function','PureFunc','AggStep','AggStep1','AggValue','AggFinal'].includes(row.opcode)) {
      const name = String(row.p4).split('(')[0].toLowerCase();
      if (!functions.has(name) && !['like','glob','replace','json_quote','json_patch','json_remove','json_set','json_insert','json_replace','->','->>'].includes(name)) throw error('MONEY_QUERY_INVALID','function_not_allowed',name);
    }
  }
  const qp = await read('EXPLAIN QUERY PLAN ' + expanded);
  if (!qp.length || qp.some(r => !Number.isSafeInteger(r.id) || !Number.isSafeInteger(r.parent) || typeof r.detail !== 'string')) throw error('MONEY_QUERY_UNAVAILABLE');
  if (qp.some(r => /^RECURSIVE STEP(?:$| )/i.test(r.detail))) throw error('MONEY_QUERY_INVALID','recursive');
  const jsonModules = new Set();
  for (const probe of probes) {
    const argument = plan.findIndex(r => r.opcode === 'String8' && r.p4 === probe.value);
    const open = plan.slice(0, argument).findLast(r => r.opcode === 'VOpen');
    if (argument < 0 || !open || typeof open.p4 !== 'string') throw error('MONEY_QUERY_UNAVAILABLE');
    jsonModules.add(open.p4);
  }
  if (plan.some(r => r.opcode === 'VOpen' && !jsonModules.has(r.p4))) throw error('MONEY_QUERY_INVALID','virtual_table_not_allowed');
  for (const row of usedShapes ? qp : []) {
    const name = /^MATERIALIZE (\S+)$/.exec(row.detail)?.[1]?.toLowerCase();
    if (virtual.has(name) || documentViews.has(name)) references.add(name);
  }
  const callerCtes = callerCteNames(tokens);
  return { replacementTables:catalogue.some(r=>r.name==='plaid_item_replacements') && catalogue.some(r=>r.name==='bank_account_coverage_intervals'),
    occurrenceTables:catalogue.some(r=>r.name==='plaid_occurrence_heads'), sql: query, references, prefixEnd, tokens, loopPlan:qp, aliases:sourceAliases(tokens,callerCtes), callerCtes };
}

// Two independently ranked subqueries can carry the same old observation
// to different endpoints. Give each SELECT its own membership before ranking.
function comparisonSql(sql, asOf, currency) {
  const tokens = tokensOf(sql);
  if (tokens.filter(t => t.kind !== 'string' && t.v === 'fin_balance_snapshots').length < 2) return sql;
  const stack = [], edits = [], targets = new Set();
  for (let i=0; i<tokens.length; i++) {
    const {v,kind} = tokens[i];
    if (kind === 'string') continue;
    if (v === '(') stack.push(i+1);
    if (v === ')') {
      const start = stack.pop();
      if (!targets.has(start)) continue;
      const part = tokens.slice(start,i);
      if (!part.some(t => ['row_number','rank','max','limit'].includes(t.v))) continue;
      const day = balanceQuestionDay(part);
      if (day === undefined) continue;
      const past = day && day < asOf.date ? day : null;
      const inputs = positionCtes({accounts:'mq_balance_accounts',balances:'mq_balance_observations',
        statements:'mq_balance_statements',day:past,through:past || asOf.date,zone:asOf.time_zone});
      const offset = tokens[start].start;
      edits.push([offset, `WITH fin_balance_snapshots AS (WITH ${inputs}
        SELECT * FROM mq_position${currency ? ` WHERE currency='${currency}'` : ''}) `]);
    }
    if (v === 'fin_balance_snapshots' && ['from','join'].includes(tokens[i-1]?.v) && tokens[stack.at(-1)]?.v==='select')
      targets.add(stack.at(-1));
  }
  for (const [at,prefix] of edits.sort((a,b)=>b[0]-a[0])) sql = sql.slice(0,at)+prefix+sql.slice(at);
  return sql;
}

const busyDatabases = new WeakMap();
const runningQueries = new WeakMap();
const MONEY_DEADLINE_MS = 20_000;

// Ignore only JSON property order. SQL, parameters and identifiers stay exact.
const questionKey = body => JSON.stringify(body, (_, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);

function databaseCooldown(db, body) {
  // D1 cannot cancel all(). Avoid repeating a witnessed pending read in this
  // isolate while letting unrelated requests and narrower retries proceed.
  const key = questionKey(body);
  return {
    get: () => busyDatabases.get(db)?.get(key)?.until ?? 0,
    set(until, pending) {
      const local = busyDatabases.get(db) ?? new Map();
      busyDatabases.set(db, local);
      for (const [request, lease] of local) if (lease.until <= until - 40000) local.delete(request);
      const lease = { until };
      local.set(key, lease);
      const settle = () => { if (local.get(key) === lease) local.delete(key); };
      return pending.then(settle, settle);
    },
  };
}

function snapshotOf(rows) {
  const snapshot = { feed_imports: [], rows: [], accounts: [], entities: [], pairs: [], coverage: [], pending: [], missing: [], excluded: [], quality: [], conflicts: [], confidence_accounts: [], confidence_pending: [], confidence_unassigned: [], unreadable: [], settled: [], simplefin_minor_units: [], duplicate_rows: [] };
  for (const row of rows) snapshot[row.snapshot_kind].push({...JSON.parse(row.value),...(row.value2?JSON.parse(row.value2):{})});
  return snapshot;
}

// Large summaries read all inputs twice. Compare the exact staged inputs
// in bounded chunks so we need not retain another book. Feed replacements
// also consult live peers during derivation and must always run both joins.
async function summaryInputs(records) {
  if (records.some(r => r.snapshot_kind === 'mq_feed_imports')) return null;
  const hashes = [], encoder = new TextEncoder();
  for (let i = 0; i < records.length; i += 128) {
    const bytes = encoder.encode(JSON.stringify(records.slice(i, i + 128)));
    hashes.push([...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]);
  }
  return JSON.stringify(hashes);
}

function sameFinancialSnapshot(left, right) {
  // Compare complete records, order independently, never log or persist them.
  // A second read may certify old amounts only when all their evidence agrees.
  const canonical = rows => JSON.stringify(rows.map(row => JSON.stringify(row)).sort());
  return ['rows', 'accounts', 'entities', 'pairs', 'coverage', 'pending', 'quality', 'excluded', 'conflicts', 'unreadable', 'settled', 'simplefin_minor_units','feed_imports'].every(kind => canonical(left[kind] ?? []) === canonical(right[kind] ?? []));
}

const YEAR_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

// Coverage starts with current fin_accounts, the same ledger inventory used by
// the Financial Map. Count its kept posted rows before money classification.
const yearCoverageSql = (environment, instant) => `WITH fin_transactions AS MATERIALIZED (
  -- Match across New Year before counting. A competing match can sit
  -- another three days beyond the first match.
  SELECT t.* FROM main.fin_transactions t
  WHERE posted_on BETWEEN date(?,'-6 days') AND coalesce(date(?,'+6 days'),'9999-12-31')
    AND ${moneyLedgerScopeSql('fin_transactions', 't', environment)}
), ${cleanMoneyCtes(null, false, environment, instant)}, year_months AS (
  SELECT tenant_id,account_slug,substr(posted_on,6,2) AS month,count(*) AS n,
    min(posted_on) AS first_row,max(posted_on) AS last_row
  FROM mq_kept WHERE posted_on BETWEEN ? AND ? GROUP BY tenant_id,account_slug,month
), year_counts AS (
  SELECT tenant_id,account_slug,json_group_object(month,n) AS counts,min(first_row) AS first_row,max(last_row) AS last_row
  FROM year_months GROUP BY tenant_id,account_slug
), year_accounts AS (
  -- Keep coverage's account and history proof. Joining its other posting
  -- totals as well as year_counts expands the same duplicate checks twice
  -- and exceeds SQLite's nesting limit on the linked-account ledger.
  SELECT a.tenant_id,a.account_slug,a.account_identity,a.identity_basis,a.label AS account_label,
    a.mask AS account,a.currency,a.last_sync,COALESCE(c.mq_verified,0) AS coverage_verified,
    ${historyCoverageStartSql('a','h.first_posted','c.mq_verified')} AS covered_from,c.covered_to
  FROM mq_accounts a
  LEFT JOIN mq_history h ON h.tenant_id=a.tenant_id AND h.account_slug=a.account_slug
  LEFT JOIN mq_coverage_proof c ON c.tenant_id=a.tenant_id AND c.account_slug=a.account_slug
), feed_accounts AS MATERIALIZED (
  SELECT p.*,b.institution_label,s.account_label,s.currency,h.last_successful_sync_at,
    (b.status='connected' AND b.removed_at IS NULL) AS connected
  FROM (${MONEY_FEED_ASSIGNMENTS_SQL}) p
  JOIN bank_feed_items b ON b.tenant_id=p.tenant_id AND b.item_ref=p.item_ref AND ${moneyItemEnvironmentSql('b', environment)}
  LEFT JOIN bank_feed_health h ON h.tenant_id=p.tenant_id AND h.item_ref=p.item_ref
  LEFT JOIN simplefin_account_assignments s ON p.is_plaid=0 AND s.tenant_id=p.tenant_id AND s.account_ref=p.account_ref
  WHERE NOT (${DISCOVERED_PROVIDER_CONFLICT_SQL})
)
SELECT CASE WHEN c.identity_basis='owner_link' THEN c.account_identity END AS linked_identity,a.feed_mode,
  c.tenant_id AS tenant_id,c.account_slug AS account_slug,NULL AS account_ref,c.account_label AS label,c.account AS last4,c.currency,
  m.first_row,m.last_row,c.identity_basis,c.coverage_verified,c.covered_from,c.covered_to,m.counts,
  (SELECT max(p.connected) FROM feed_accounts p WHERE a.feed_mode='live' AND p.tenant_id=a.tenant_id
    AND ${DISCOVERED_LEDGER_REFERENCE_SQL}) AS connected,
  c.last_sync,${bankAnswerSql} AS bank_answer
FROM year_accounts c
JOIN main.fin_accounts a ON a.tenant_id=c.tenant_id AND a.account_slug=c.account_slug AND a.superseded_by_id IS NULL
LEFT JOIN year_counts m ON m.tenant_id=c.tenant_id AND m.account_slug=c.account_slug
UNION ALL
SELECT NULL,NULL,p.tenant_id,NULL,p.account_ref,COALESCE(NULLIF(p.account_label,''),NULLIF(p.institution_label,'')),NULL,p.currency,
  NULL,NULL,NULL,0,NULL,NULL,NULL,p.connected,p.last_successful_sync_at,NULL
FROM feed_accounts p WHERE p.connected AND NOT EXISTS (
  SELECT 1 FROM main.fin_accounts a WHERE a.tenant_id=p.tenant_id AND a.superseded_by_id IS NULL
    AND ${DISCOVERED_LEDGER_REFERENCE_SQL}
)
ORDER BY tenant_id,account_slug,account_ref LIMIT 1001`;

// The owner approved both halves as one account: add their months up under the live half.
function linkedAsOne(data, today) {
  const halves = new Map(), rows = [];
  for (const { linked_identity, feed_mode, counts, ...account } of data) {
    const row = { ...account, counts: JSON.parse(counts ?? '{}') }, other = linked_identity && halves.get(linked_identity);
    if (!other) { rows.push(row); if (linked_identity) halves.set(linked_identity, row); continue; }
    const months = { ...other.counts }, days = [other, row];
    for (const [month, n] of Object.entries(row.counts)) months[month] = (months[month] ?? 0) + n;
    // A link has at most two halves. Preserve either proof and never span a hole.
    const ranges = days.filter(r => r.coverage_verified === 1 && r.covered_from <= today)
      .map(r => ({ covered_from: r.covered_from, covered_to: r.covered_to > today ? today : r.covered_to }))
      .sort((a, b) => a.covered_from.localeCompare(b.covered_from));
    Object.assign(other, feed_mode === 'live' ? row : {}, { counts: months, last4: other.last4 ?? row.last4,
      first_row: days.map(r => r.first_row).filter(Boolean).sort()[0] ?? null, last_row: days.map(r => r.last_row).filter(Boolean).sort().at(-1) ?? null });
    const [first, second] = ranges;
    if (!first) continue;
    if (second && shiftDay(first.covered_to, 1) < second.covered_from) other.verified_ranges = ranges;
    else Object.assign(other, { coverage_verified: 1, covered_from: first.covered_from,
      covered_to: second && second.covered_to > first.covered_to ? second.covered_to : first.covered_to });
  }
  return rows;
}

async function readYearCoverage(body, read, as_of, started, environment) {
  if (body.preset !== 'year_coverage' || Object.keys(body).some(key => !['preset', 'year', 'time_zone', 'offset'].includes(key)) ||
      (body.year !== undefined && (!Number.isInteger(body.year) || body.year < 1 || body.year > 9999)))
    throw error('MONEY_QUERY_INVALID', 'coverage_preset');
  const today = as_of.local_date;
  const year = body.year ?? Number(today.slice(0, 4));
  const yearText = String(year).padStart(4, '0');
  const from = `${yearText}-01-01`, to = `${yearText}-12-31`;
  const through = today < to ? today : to;
  const data = await read(yearCoverageSql(environment, started), [from, through, from, through]);
  if (data.length > 1000) throw error('MONEY_QUERY_UNAVAILABLE', 'coverage_inventory_limit');
  const rows = linkedAsOne(data, today).map(({ counts: byMonth, bank_answer, ...account }) => {
    const months = YEAR_MONTHS.map((month, i) => ({ month, row_count: byMonth[String(i + 1).padStart(2, '0')] ?? 0 }));
    const holes = months.filter(month => month.row_count === 0).map(month => month.month);
    const coverageVerified = account.coverage_verified === 1 && account.covered_from <= today;
    return { ...account, label: account.label || account.account_slug || account.account_ref,
      connected: account.connected === 1,
      expected_from: account.account_slug === null ? 'connected_feed' : 'financial_map', expected_without_rows: holes.length === 12,
      last_sync: bankAnswer(bank_answer)?.answered_at ?? (verifiedMoneySyncInstant(account.last_sync, started) === null ? null : account.last_sync),
      coverage_verified: coverageVerified, covered_from: coverageVerified ? account.covered_from : null,
      covered_to: coverageVerified ? [account.covered_to, today].sort()[0] : null, months, holes };
  });
  const confidence = unknownMoneyConfidence('Posted row counts describe observed activity.',
    'Compare each account’s confirmed coverage dates and check missing months against statements.');
  const elapsed = through < from ? 0 : Number(through.slice(5, 7));
  return { ...moneyDataLabel(environment), preset: body.preset, year, from, to, observed_through: through < from ? null : through,
    elapsed_months: elapsed, future_months: YEAR_MONTHS.slice(elapsed), as_of,
    complete: true, truncated: false, ...presetPage(rows, body.offset), confidence, confidence_text: confidenceText(confidence) };
}

export async function helpBankYearCoverage(env) {
  try {
    const result = await queryMoney(env, { preset: 'year_coverage' }, {
      timeoutMs: 3000, cooldown: { get: () => 0, set: () => {} },
    });
    return { elapsed_months: result.elapsed_months,
      months_with_rows: result.rows.map(row => YEAR_MONTHS.length - row.holes.length).sort((a, b) => a - b) };
  } catch { return null; }
}

// For a series the effective day belongs to the row (or the month being
// closed). Convert transition instants in the owner's zone, including DST.
// Only numeric seconds and generated dates go into the shared SQL calendar.
async function seriesBalances(read, tokens, asOf, period) {
  const events = await read(`SELECT DISTINCT unixepoch(coalesce(q.requested_at,i.removed_at)) AS stamp
    FROM main.bank_feed_items i LEFT JOIN main.plaid_revocation_outbox q USING(tenant_id,item_ref)
    UNION SELECT unixepoch(connected_at) FROM main.bank_feed_items`);
  const calendar = Object.fromEntries(events.filter(e => Number.isSafeInteger(e.stamp))
    .map(({stamp}) => [stamp,localDateFor({timeZone:asOf.time_zone,now:stamp*1000}).date]));
  const month = tokens.some((t,i) => t.v==='as_of_date' && tokens[i+1]?.v===',' &&
    tokens[i+2]?.v==='1' && tokens[i+3]?.v===',' && tokens[i+4]?.v==='7') ||
    tokens.some(t => t.kind==='string' && t.v==='%y-%m');
  const last = period?.to < asOf.date ? period.to : asOf.date;
  const day = month ? `min(date(x.as_of_date,'start of month','+1 month','-1 day'),'${last}')` : 'x.as_of_date';
  return `(WITH cuts AS MATERIALIZED (
    SELECT i.tenant_id,'bank-feed:'||i.item_ref AS source_feed,i.status,opened.value AS started,
      CASE WHEN g.source_feed IS NOT NULL THEN coalesce(closed.value,'${asOf.date}') END AS gone
    FROM main.bank_feed_items i LEFT JOIN main.plaid_revocation_outbox q USING (tenant_id,item_ref)
    LEFT JOIN mq_gone g ON g.tenant_id=i.tenant_id AND g.source_feed='bank-feed:'||i.item_ref
    LEFT JOIN json_each('${JSON.stringify(calendar)}') opened ON opened.key=cast(unixepoch(i.connected_at) AS text)
    LEFT JOIN json_each('${JSON.stringify(calendar)}') closed ON closed.key=cast(unixepoch(coalesce(q.requested_at,i.removed_at)) AS text)),
  first_read AS MATERIALIZED (
    SELECT tenant_id,account_slug,source_feed,min(as_of_date) AS first_day FROM mq_balance_observations
    WHERE provenance='feed' AND basis_state='confirmed' AND current_minor IS NOT NULL GROUP BY 1,2,3)
  SELECT ${MONEY_TABLE_COLUMNS.fin_balance_snapshots.map(c=>'b.'+c).join(',')}
    FROM (SELECT x.*,${day} AS cutoff FROM mq_balance_observations x) b
    LEFT JOIN mq_deposits a USING (tenant_id,account_slug)
    LEFT JOIN cuts old ON old.tenant_id=b.tenant_id AND old.source_feed=b.source_feed
    LEFT JOIN cuts link ON link.tenant_id=a.tenant_id AND link.source_feed=a.source_feed
    LEFT JOIN first_read f ON f.tenant_id=a.tenant_id AND f.account_slug=a.account_slug AND f.source_feed=a.source_feed
    WHERE b.cutoff<'${asOf.date}' AND (b.provenance<>'feed' OR old.gone IS NULL OR old.gone>b.cutoff
      OR link.source_feed IS NULL OR (link.started<=b.cutoff AND (link.gone IS NULL OR link.gone>b.cutoff)
        AND (link.status<>'connected' OR f.first_day IS NULL OR f.first_day>b.cutoff)))
  UNION ALL SELECT x.* FROM mq_position x WHERE ${day}>='${asOf.date}' OR x.id<0)`;
}

// Format only after matching, ordering, grouping and proof. SQL aliases
// can carry the original payee or description under a different heading.
function displayBankText(rows, snapshot) {
  let originals;
  return rows.map(row => {
    let copy;
    for (const [key, value] of Object.entries(row)) {
      if (typeof value !== 'string' || value.length < 9) continue;
      const shown = bankPayeeText(value);
      if (shown === value) continue;
      if (!/^(payee|description|memo|payer_group|payee_group)$/i.test(key)) {
        if (!snapshot) continue;
        originals ??= new Set(snapshot.rows.flatMap(r => [r.payee, r.description]));
        if (!originals.has(value)) continue;
      }
      copy ??= { ...row };
      copy[key] = shown;
    }
    return copy ?? row;
  });
}

// A clean-view query can read earlier history for matching without
// counting it. Only the SQL's own closed posting interval can distinguish
// that lookback from two conflicting requests for an answer period.
function earlierHistoryWindow(body) {
  if (body?.preset !== undefined || typeof body?.sql !== 'string' || body.sql.length > 20000 ||
      body.to !== undefined || !isoDay(body.from) || !isoDay(body.through) ||
      !isoDay(body.period_from) || body.through !== body.period_to || body.from >= body.period_from) return false;
  try {
    const scope = moneyConfidenceScope({ tokens: tokensOf(body.sql) });
    return scope?.from === body.period_from && scope.to === body.period_to;
  } catch { return false; }
}

// These lists read one calendar year. Days inside one year name that year, and
// the reply says when it holds more than was asked for.
const YEAR_LISTS = new Set(['year_coverage', 'tax_payments']);
async function yearListForDays(env, { period_from, period_to, ...body }, options) {
  // A start day alone runs through today, and an end day alone opens with its year.
  const today = localDateFor({ timeZone: body.time_zone || env.BRAIN_TIMEZONE, now: (options.now ?? Date.now)() }).date;
  const from = period_from ?? String(period_to).slice(0, 4) + '-01-01', to = period_to ?? (from > today ? from : today), year = Number(String(from).slice(0, 4));
  const unread = (reason, detail) => unreadMoneyDays(unavailableMoneyQuery('MONEY_QUERY_INVALID'), reason, detail);
  if (!isoDay(from) || !isoDay(to) || from > to) return unread('date_unclear');
  if (to.slice(0, 4) !== from.slice(0, 4)) return unread('one_year', Number(to.slice(0, 4)) === year + 1 && [year, year + 1]);
  if (body.year !== undefined && body.year !== year) return unread('date_conflict');
  const reply = await queryMoney(env, { ...body, year }, options);
  if (!Array.isArray(reply.rows) || from.endsWith('-01-01') && to.endsWith('-12-31')) return reply;
  const { period } = moneyPresentation({ now: reply.as_of.local_date + 'T12:00:00Z', timeZone: 'UTC' });
  return { ...reply, asked_period: { from, to }, note: [`This covers all of ${year}. You asked for ${period(from, to)}, so look only at those days.`,
    body.preset === 'tax_payments' && 'The totals are for the whole year.', reply.note].filter(Boolean).join(' ') };
}

export async function queryMoney(env, body, options = {}) {
  body = moneyDayArguments(body, body?.time_zone || env.BRAIN_TIMEZONE);
  const range = moneyDateRange(body ?? {}) ?? (earlierHistoryWindow(body) ? body : null);
  if (!range) return unreadMoneyDays(body.preset === 'summary' ? unavailableMoneySummary(body, null, 'MONEY_QUERY_INVALID')
    : unavailableMoneyQuery('MONEY_QUERY_INVALID'), 'date_conflict');
  if (YEAR_LISTS.has(body?.preset) && (range.period_from !== undefined || range.period_to !== undefined)) return yearListForDays(env, range, options);
  // Preserve the clean SQL window (including its matching margin and date
  // repairs). Only a split pair needs to be assembled before validation.
  if (body?.preset === undefined && (body?.period_from !== undefined || body?.period_to !== undefined)) {
    const fullWindow = body.from !== undefined && (body.through !== undefined || body.to !== undefined);
    body = fullWindow ? { ...body, ...range } : range;
  }
  // Only identical owner requests share an in-flight result. Internal
  // replays, scoped overviews and custom limits must run with their own guards.
  if (!env.DB || Object.keys(options).some(key => !['defaultPageRows', 'waitUntil'].includes(key)))
    return queryMoneyWithoutCorrections(env, body, options);
  const running = runningQueries.get(env.DB) ?? new Map();
  runningQueries.set(env.DB, running);
  const key = questionKey(body);
  const prior = running.get(key);
  if (prior) {
    if (prior.env !== env || prior.page !== options.defaultPageRows) throw error('MONEY_QUERY_BUSY');
    return structuredClone(await prior.result);
  }
  const result = queryMoneyWithoutCorrections(env, body, options);
  running.set(key, {env, page:options.defaultPageRows, result});
  try { return await result; }
  finally { running.delete(key); }
}
async function queryMoneyWithoutCorrections(env, body, options) {
  if (body?.preset === 'balances') return moneyBalances(env, body, options, readMoneyQuery);
  if (body?.preset === 'find_payment') {
    const now = (options?.now ?? Date.now)(), day = localDateFor({ timeZone: body.time_zone || env.BRAIN_TIMEZONE, now });
    return findPayment(body, { today: day.date, now, timeZone: day.time_zone, scoped: Boolean(env[CONNECTOR_READ_SCOPE]),
      read: (query, snapshotReading) => readMoneyQuery(env, query, { ...options, snapshotReading }) });
  }
  if (body?.preset !== 'summary') return readMoneyQuery(env, body, options);
  const started = (options?.now ?? Date.now)();
  const asOf = localDateFor({ timeZone: body.time_zone || env.BRAIN_TIMEZONE, now: started });
  const summary = prepareMoneySummary(body, asOf);
  if (!summary) return unavailableMoneySummary(body, null, 'MONEY_QUERY_INVALID');
  try { return await readMoneyQuery(env, summary.query, { ...options, started }, summary); }
  catch (failure) { return unavailableMoneySummary(body, summary, failure?.code); }
}

async function readMoneyQuery(env, body, { timeoutMs = MONEY_DEADLINE_MS, supportTimeoutMs = 2000, maxScanRows = 10000, maxLoopWork = 20_000_000, now = Date.now, execute, executeBatch, confidenceScope, overflowWindow, maxSnapshotRows = 100000, maxBinds = 90, cooldown = confidenceScope ? null : databaseCooldown(env.DB ?? env, body), pendingQuestion, onHeadlineProof, snapshotReading, defaultPageRows = MONEY_QUERY_DEFAULT_ROWS, waitUntil, started = now() } = {}, summary) {

  const environment = moneyPlaidEnvironment(env);
  const dataLabel = moneyDataLabel(environment);
  const ledgerScope = (table, alias) => moneyLedgerScopeSql(table, alias, environment);
  const as_of = { utc_date: new Date(started).toISOString().slice(0,10) };
  if (started < await cooldown?.get()) throw error('MONEY_QUERY_BUSY');
  const pageOffset = body?.offset ?? 0;
  if (body?.offset !== undefined && (!Number.isSafeInteger(body.offset) || pageOffset < 0 || pageOffset > MONEY_QUERY_OFFSET_MAX ||
      ![undefined, 'year_coverage'].includes(body.preset) || body.supports !== undefined)) throw error('MONEY_QUERY_INVALID', 'offset');
  const asOf=localDateFor({timeZone:body?.time_zone || env.BRAIN_TIMEZONE,now:started});
  let taxYear, taxJanuary;
  if (body?.preset !== undefined && body.preset !== 'year_coverage') {
    if (body.preset !== 'tax_payments' || Object.keys(body).some(key => !['preset','year','max_rows','time_zone'].includes(key)))
      throw error('MONEY_QUERY_INVALID','preset');
    taxYear = body.year === undefined ? Number(asOf.date.slice(0,4)) : body.year;
    if (!Number.isInteger(taxYear) || taxYear < 1900 || taxYear > 2999) throw error('MONEY_QUERY_INVALID','year');
    const from = `${taxYear}-01-01`, through = `${taxYear}-12-31`;
    const januaryThrough = `${taxYear + 1}-01-31`;
    if (januaryThrough <= POSTING_DATE_CEILING) taxJanuary = { from: `${taxYear + 1}-01-01`, to: januaryThrough };
    body = { ...body, from, through, sql: `SELECT id FROM txn WHERE posted_on BETWEEN '${from}' AND '${through}'` };
  } else if (body?.year !== undefined && body?.preset === undefined) throw error('MONEY_QUERY_INVALID','preset');
  const usesTo = Object.hasOwn(body || {},'to');
  let window=null, incompleteLegacyWindow=null;
  if(!usesTo) {
    try {window=parseMoneyWindow(body);}
    catch(e) {
      // A lone from may be repaired by an independently closed SQL period.
      // Keep the legacy typed refusal when that proof is unavailable.
      if(e.reason!=='window_incomplete' || body?.from===undefined)throw e;
      incompleteLegacyWindow=e;
    }
  }
  let windowAdjustments=[];
  let inferredWindow=null, requestedWindow=null, selection=null, scored=null, partial=false;
  let limit=maxScanRows, input;
  if(!Number.isSafeInteger(maxSnapshotRows)||maxSnapshotRows<1||maxSnapshotRows>100000||!Number.isSafeInteger(maxBinds)||maxBinds<1||maxBinds>95)throw error();
  const n = body?.max_rows ?? (body?.preset === undefined ? defaultPageRows : MONEY_QUERY_DEFAULT_ROWS);
  if (!Number.isSafeInteger(n) || n < 1) throw error('MONEY_QUERY_INVALID','max_rows');
  if (!Number.isSafeInteger(maxScanRows) || maxScanRows < 1 || maxScanRows > 100000 || !Number.isSafeInteger(maxLoopWork) || maxLoopWork < 1 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw error();
  const cap = Math.min(1000, n);
  let period=null, readPeriod=null, sqlPeriod=null;
  if(body?.period_from!==undefined || body?.period_to!==undefined) {
    if(!isoDay(body.period_from)||!isoDay(body.period_to)||body.period_from>body.period_to)throw error();
    period={from:body.period_from,to:body.period_to};
  }
  const accountSlugs=body?.account_slugs;
  if(accountSlugs!==undefined && (!Array.isArray(accountSlugs)||!accountSlugs.length||accountSlugs.length>50||accountSlugs.some(s=>typeof s!=='string'||!s.trim()||s.length>200)))throw error();
  Object.assign(as_of,{time_zone:asOf.time_zone,local_date:asOf.date,local_today:asOf.date,basis:asOf.configured?'owner_time_zone':'server_utc'});
  const controller = new AbortController();
  let timer, rejectDeadline, activeRead;
  const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
  const expire = () => {
    if (activeRead && cooldown) {
      const marker = Promise.resolve(cooldown.set(now()+40000, activeRead)).catch(()=>{});
      // Let D1's completion clear the marker after the timeout receipt leaves.
      waitUntil?.(marker);
    }
    const reason = error('MONEY_QUERY_TIMEOUT'); controller.abort(reason); rejectDeadline(reason);
  };
  const remaining = () => Math.max(0, Math.min(timeoutMs, MONEY_DEADLINE_MS) - (now() - started));
  timer = setTimeout(expire, remaining());
  const tooDeep = failure => /\bVIEWs and\/or subqueries nested too deep\b/i.test(failure?.message ?? failure);
  let transientRetried = false;
  const read = async (sql, binds = []) => {
    for (;;) {
      controller.signal.throwIfAborted();
      if (!remaining()) throw error('MONEY_QUERY_TIMEOUT');
      try {
        // D1 all() cannot cancel in flight. Retry only a rejected operation,
        // never a still-running read, under this query's original deadline.
        activeRead = readWithPostingChecks(sql, sql => Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          // D1 batch is one transaction: confidence and its comparison snapshot
          // must stay atomic, without concatenating both into >100 KB of SQL.
          if (Array.isArray(sql)) {
            if (executeBatch) return executeBatch(sql, { signal: controller.signal, binds });
            if (!execute && env.DB.batch) return env.DB.batch(sql.map(query => {
              const statement = env.DB.prepare(query);
              return binds.length ? statement.bind(...binds) : statement;
            }));
          }
          const query = Array.isArray(sql) ? sql.join(' UNION ALL ') : sql;
          if (execute) return execute(query, { signal: controller.signal, binds });
          const statement = env.DB.prepare(query);
          return (binds.length ? statement.bind(...binds) : statement).all();
        })).finally(() => { activeRead = undefined; });
        const result = await Promise.race([activeRead, deadline]);
        controller.signal.throwIfAborted();
        const parts = Array.isArray(sql) && Array.isArray(result) ? result : [result];
        const failed = parts.find(part => part?.success === false);
        if (failed) {
          const failure = new Error(typeof failed.error === 'string' ? failed.error : '');
          if (tooDeep(failure) || transientMoneyRead(failure) || missingPlaidTransferEvidence(failure)) throw failure;
          throw error('MONEY_QUERY_UNAVAILABLE', 'read_failed');
        }
        if (parts.length !== (Array.isArray(sql) && (executeBatch || !execute && env.DB.batch) ? sql.length : 1) ||
            parts.some(part => !Array.isArray(part?.results))) throw error('MONEY_QUERY_UNAVAILABLE', 'read_result_invalid');
        return parts.flatMap(part => part.results);
      } catch (failure) {
        controller.signal.throwIfAborted();
        if (!transientMoneyRead(failure)) throw failure;
        if (transientRetried) throw error('MONEY_QUERY_UNAVAILABLE', 'transient_read_failed');
        transientRetried = true;
        let retryTimer;
        try { await Promise.race([new Promise(resolve => { retryTimer = setTimeout(resolve, 100); }), deadline]); }
        finally { clearTimeout(retryTimer); }
      }
    }
  };
  const countOf = (rows, field = 'n') => {
    const count = rows[0]?.[field];
    if (rows.length !== 1 || !Number.isSafeInteger(count) || count < 0) throw error('MONEY_QUERY_UNAVAILABLE');
    return count;
  };
  const readCount = async sql => countOf(await read(sql));
  try {
    if (body?.preset === 'year_coverage') return await withOwnerCorrections(env,
      await readYearCoverage(body, read, as_of, started, environment), {read});
    const checked = await validateMoneySql(body?.sql, read);
    let depth = 0;
    const orderedPage = checked.tokens.some((token, index) => {
      if (token.kind === 'punctuation' && token.v === '(') depth++;
      if (token.kind === 'punctuation' && token.v === ')') depth--;
      const next = checked.tokens[index + 1];
      return depth === 0 && token.kind === 'word' && token.v === 'order' && next?.kind === 'word' && next.v === 'by';
    });
    if (pageOffset && !orderedPage) throw error('MONEY_QUERY_INVALID', 'offset');
    // Only a caller's pending question earns the pending-collection ceiling;
    // a fixed status read (the overview) passes pendingQuestion:false.
    const pendingRequested = pendingQuestion ?? checked.tokens.some(t=>/^pending_/.test(t.v));
    const usesClean = [...checked.references].some(name => virtual.has(name));
    const readsRaw=checked.references.has('fin_transactions');
    const sqlScope=moneyConfidenceScope(checked);
    // Sentinels describe lifecycle bounds, never an owner's posting period.
    const sqlDates=checked.tokens.filter(t=>t.kind==='string' && isoDay(t.v) && t.v>=POSTING_DATE_FLOOR && t.v<=POSTING_DATE_CEILING).map(t=>t.v).sort();
    sqlPeriod=sqlScope ? {from:sqlScope.from,to:sqlScope.to} : sqlDates.length ? {from:sqlDates[0],to:sqlDates.at(-1)} : null;
    // Raw SQL uses its own posted_on bounds. Treat a date pair only as
    // the declared period there. A mixed clean/raw window stays invalid.
    if (readsRaw && !usesClean && (window || usesTo)) {
      const { period_from: from, period_to: to } = moneyDateRange(body);
      if (!isoDay(from) || !isoDay(to) || from > to) throw error('MONEY_QUERY_WINDOW');
      period = { from, to };
      window = null;
    }
    // A declared period supplies a default, never permission to erase SQL's
    // comparison months. Keep the owner's declaration separate from the read.
    readPeriod=period && {from:[period.from,...sqlDates].sort()[0],to:[period.to,...sqlDates].sort().at(-1)};
    if(window && checked.references.has('fin_transactions')) throw error('MONEY_QUERY_INVALID','window_raw_mix');
    if(!usesClean) window = null;
    const calendar={timeZone:asOf.time_zone};
    selection=moneyQuerySelection(checked,calendar);
    // The closed SQL selection (with corrected calendar bounds) is SQL's own period too.
    if(readPeriod && selection?.from)readPeriod={from:[readPeriod.from,selection.from].sort()[0],to:[readPeriod.to,selection.to].sort().at(-1)};
    // Evidence follows the rewritten dates even when the original SQL shape
    // cannot certify the result. A repair does not make that shape certifiable.
    if (selection?.rewrites && selection.from) {
      sqlPeriod = {from:selection.from,to:selection.to};
      if (sqlScope) Object.assign(sqlScope, sqlPeriod);
    }
    for(const rewrite of [...(selection?.rewrites||[])].sort((a,b)=>b.start-a.start)) {
      const offset=checked.tokens[0].start;
      checked.sql=checked.sql.slice(0,rewrite.start-offset)+rewrite.text+checked.sql.slice(rewrite.end-offset);
    }
    // SQL supplies recoverable closed bounds only after its ordinary read guards.
    if(incompleteLegacyWindow) {
      if(!usesClean || !selection?.from)throw incompleteLegacyWindow;
      const recovered=moneyQueryWindow(body,selection,calendar);
      window=parseMoneyWindow({from:recovered.from,through:recovered.to});
      windowAdjustments=recovered.adjustments || [];
    }
    if(usesTo && !(readsRaw && !usesClean)) {
      try {
        const w=moneyQueryWindow(body,usesClean?selection:null,calendar);
        windowAdjustments=w?.adjustments || [];
        if(readsRaw)throw error('MONEY_QUERY_INVALID','window_raw_mix');
        if(usesClean)window=parseMoneyWindow({from:w.from,through:w.to});
      } catch(e) { if(e?.[internalError])throw e; throw error('MONEY_QUERY_WINDOW'); }
    }
    if(usesClean) {
      inferredWindow=moneyQueryWindow({},selection,calendar);
      requestedWindow=window && {from:window.from,to:window.through};
      if(window) {
        const dates=[...sqlDates,...(readPeriod?[readPeriod.from,readPeriod.to]:[])];
        if(selection?.from)dates.push(selection.from,selection.to);
        window=parseMoneyWindow({from:[window.from,...dates].sort()[0],through:[window.through,...dates].sort().at(-1)});
      }
    }
    // Pair and deduplicate the January search against the same snapshot as the posting year.
    if (taxJanuary) window.scanThrough = shiftDay(taxJanuary.to, 6);
    scored=sqlScope ? {table:'txn',from:sqlScope.from,to:sqlScope.to,...sqlScope.filters} :
      selection?.from ? selection : window ? {...(selection||{table:'txn'}),from:window.from,to:window.through,source:'request_window'} : selection;
    const documentCtes = present => [...checked.references].filter(name=>documentViews.has(name)).map(name=>name==='document_index' ?
      `document_index AS MATERIALIZED (SELECT d.doc_uid,d.source,d.title,d.uri,d.document_date,d.date_source,d.date_reliable,d.client,d.category,d.ingested_at FROM main.documents d WHERE d.deleted_at IS NULL${customApiVisibilitySql('d',present)})` :
      'document_sources AS MATERIALIZED (SELECT name,kind,status,created_at,last_ingest_at,document_count,last_complete_sweep_at,stale_reason FROM main.sources)').join(',');
    const readsBalances = checked.references.has('fin_balance_snapshots');
    // A raw inventory of saved observations is history, and so is a table by
    // day or month. The guide and saved reports supply their one cutoff.
    // Undated totals and latest balances are current, also beside coverage or
    // payments: the guide joins Coverage for accounts with an approved link.
    const balanceDay = readsBalances ? balanceQuestionDay(checked.tokens, period?.to ?? null,
      value => isoDay(value) && value>=POSTING_DATE_FLOOR && value<=POSTING_DATE_CEILING) : undefined;
    const position = balanceDay !== undefined
      ? { day: balanceDay && balanceDay < asOf.date ? balanceDay : null,
          through: balanceDay && balanceDay < asOf.date ? balanceDay : asOf.date, zone: asOf.time_zone } : null;
    // Close each day or month using the links in force then.
    // A list of the stored observations remains a raw history read.
    const compares = checked.tokens.filter(t => t.kind !== 'string' && t.v === 'fin_balance_snapshots').length > 1 &&
      checked.tokens.some(t => t.kind !== 'string' && ['row_number','rank','max','limit'].includes(t.v));
    const series = readsBalances && !position && (compares || checked.tokens.some(t => t.kind !== 'string' &&
      ['sum','total','avg'].includes(t.v))) && checked.tokens.some(t => t.kind !== 'string' &&
      ['current_minor','available_minor','provider_position_minor'].includes(t.v));
    const membershipDay = series ? { day: null, through: asOf.date, zone: asOf.time_zone } : position;
    const seriesSource = series ? await seriesBalances(read, checked.tokens, asOf, period) : null;
    let removed = [];
    let amountMinorUnitGaps = [], minorUnitCheckUnavailable = false, summaryExample = null;
    // A JSON array alone is not a receipt: null or incomplete entries must
    // reach the same retry boundary as a failed optional projection.
    const minorUnitEvidence = rows => {
      if (!Array.isArray(rows) || rows.length > 21 || rows.some(row =>
        !row || !['transactions','balance observations'].includes(row.kind) ||
        typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency) ||
        typeof row.account !== 'string' || !row.account.trim() ||
        !isoDay(row.first_day) || !isoDay(row.last_day) || row.first_day > row.last_day ||
        !Number.isSafeInteger(row.row_count) || row.row_count < 1))
        throw Error('SimpleFIN minor-unit receipt unavailable');
      return rows;
    };
    let ctes = '';
    let snapshot, decisions, baseSnapshotSql, snapshotPlan, preflight, summaryProof;
    const binds = [];
    let budgetGuard = '';
    const knownCounts = {};
    const workGuards = [];
    const historyProbe = `SELECT count(*) AS n FROM (SELECT 1 FROM main.fin_transactions t
      WHERE ${ledgerScope('fin_transactions', 't')} LIMIT 200001)`;
    if (usesClean || checked.references.has('fin_transactions')) {
      let tenantProof = false;
      if(!usesClean && needsTenantProof(checked)) tenantProof=(await read(tenantProofSql(environment)))[0]?.ok===1;
      limit=usesClean?Math.min(maxScanRows,maxSnapshotRows):maxScanRows;
      input=transactionInput(checked,limit,window,tenantProof,{clean:usesClean && !readsRaw,environment});
      // The full snapshot fits by itself, but not joined to confidence SQL
      // in the non-batch adapter. Keep that path and larger SQL shapes staged.
      const separateEvidence = !(confidenceScope || sqlScope) || executeBatch || (!execute && env.DB.batch);
      if (usesClean && !readsRaw && !window && !taxYear && environment === 'production' && separateEvidence) {
        // Share one bounded scan. On overflow, choose the new input before pairing.
        const pairs = pairingWorkProbe('fin_transactions AS (SELECT * FROM mq_bounded)');
        const rows = await read(`WITH mq_bounded AS MATERIALIZED (${input.base} LIMIT ${limit + 1})
          SELECT count(*) AS n, CASE WHEN count(*)<=${limit} THEN (${pairs}) END AS pairs FROM mq_bounded`);
        const n = countOf(rows);
        preflight = { input, n, pairs: n <= limit ? countOf(rows, 'pairs') : null };
      }
      let count=preflight?.n ?? await readCount(input.probe);
      if(count>limit && usesClean && !readsRaw && !window) {
        // A trusted overview window can recover a scan overflow. Bind retries
        // still use only the window inferred from the original query.
        const fallback = inferredWindow ?? overflowWindow;
        if (fallback && isoDay(fallback.from) && isoDay(fallback.to) && fallback.from <= fallback.to) {
          window=parseMoneyWindow({from:fallback.from,through:fallback.to});
          if (overflowWindow) {
            // A first-day bank payout can be funded by sales before the pairing margin.
            const processorFrom = shiftDay(window.from, -PROCESSOR_SWEEP_LOOKBACK_DAYS);
            if (processorFrom < window.scanFrom) window.scanFrom = processorFrom;
          }
          input=transactionInput(checked,limit,window,tenantProof,{clean:true,environment}); count=await readCount(input.probe);
        }
      }
      if(count>limit && usesClean && !readsRaw && limit<maxSnapshotRows) {
        limit=maxSnapshotRows;input=transactionInput(checked,limit,window,tenantProof,{clean:true,environment});count=await readCount(input.probe);
      }
      if(count>limit) {
        if(readsRaw || !usesClean)throw error('MONEY_QUERY_SCAN_LIMIT',null,'raw');
        partial=true;input=transactionInput(checked,limit,window,tenantProof,{clean:true,partial:true,environment});
      }
      knownCounts.fin_transactions=Math.min(count,limit);
      if(readsRaw)workGuards.push(`SELECT CASE WHEN n>${count} THEN json_extract('!', '$') ELSE 1 END AS ok FROM (${input.probe})`);
      ctes=usesClean?input.ctes:'';
      budgetGuard=partial?'SELECT 1 AS ok':`SELECT CASE WHEN n>${limit} THEN json_extract('!', '$') ELSE 1 END AS ok FROM (${input.probe})`;
      if(tenantProof)budgetGuard=`SELECT CASE WHEN (${tenantProofSql(environment)}) AND ok THEN 1 ELSE json_extract('!', '$') END AS ok FROM (${budgetGuard})`;
      if(window)budgetGuard=`SELECT CASE WHEN n>200000 THEN json_extract('{}', 'mq_history_limit') ELSE ok END AS ok FROM (${historyProbe}) CROSS JOIN (${budgetGuard})`;
    }
    if (usesClean) {
      for(;;) {
        // Any change of window or limit builds a new input and needs a fresh probe.
        const inline = preflight?.input === input && preflight.pairs !== null;
        const pairProbe = pairingWorkProbe(input.ctes);
        const pairCount = inline ? preflight.pairs : await readCount(pairProbe);
        const pairLimit=Math.min(maxLoopWork,20000);
        if(pairCount>pairLimit)throw error('MONEY_QUERY_TOO_HEAVY','pairing',pairCount,pairLimit);
        const pairGuard=`SELECT CASE WHEN n>${pairLimit} THEN json_extract('!', '$') ELSE 1 END AS ok FROM (${pairProbe})`;
        const omitted=partial?` UNION ALL SELECT 'missing',json_object('currency',currency,'direction',direction,'n',count(*),'minor',SUM(amount_minor),'first',MIN(posted_on),'last',MAX(posted_on)),NULL
          FROM (${input.base}) WHERE pending=0 ${window?`AND posted_on BETWEEN '${(readPeriod||scored||{from:window.from}).from}' AND '${(readPeriod||scored||{to:window.through}).to}'`:''} AND id NOT IN (SELECT id FROM (${input.base} ORDER BY id LIMIT ${limit})) GROUP BY currency,direction`:'';
        const minorUnitSnapshot = simpleFinMinorUnitSnapshotSql(environment);
        const records = await readWithOptionalPlaidTransferEvidence(async plaidEvidence => {
          // Preserve the existing overview and custom-query evidence order.
          // Summaries use the staged plan for both independent observations.
          const direct = inline && !summary;
          snapshotPlan = direct ? {
            ctes: cleanMoneyCtes(window, false, environment, started),
            sql: cleanMoneySnapshotSql(environment, plaidEvidence),
            finish: rows => rows,
          } : stagedMoneySnapshot(window, environment, started, plaidEvidence, taxYear, maxBinds, inline);
          // mq_read_guard already checks the same scan limit in this statement.
          // Avoid expanding a second copy of the scan per input reference.
          const source = !partial ? `fin_transactions AS MATERIALIZED (${input.base} LIMIT ${limit + 1})` : input.ctes;
          const statement = () => `WITH ${source},${EMPTY_MONEY_MEMBERSHIP_CTE},${snapshotPlan.ctes},mq_read_guard AS MATERIALIZED (${budgetGuard}),mq_pair_guard AS MATERIALIZED (${pairGuard})
SELECT mq_snapshot.* FROM mq_read_guard CROSS JOIN mq_pair_guard CROSS JOIN (${snapshotPlan.sql}${omitted} UNION ALL ${minorUnitSnapshot}) AS mq_snapshot WHERE mq_read_guard.ok AND mq_pair_guard.ok`;
          baseSnapshotSql = statement();
          try { return await read(baseSnapshotSql); }
          catch (failure) {
            // SQLite may expand every use of a materialized view before it
            // runs even one row. Reuse the summary plan, with the same two
            // guards, deadline and independent evidence read. Never replay
            // an arbitrary failure or the owner's own SELECT here.
            if (!direct || !tooDeep(failure)) throw failure;
            snapshotPlan = stagedMoneySnapshot(window, environment, started, plaidEvidence, taxYear, maxBinds, inline);
            baseSnapshotSql = statement();
            return read(baseSnapshotSql);
          }
        });
        try {
          snapshot=snapshotOf(await snapshotPlan.finish(records, read));
          summaryProof = summary && snapshot.rows.length > 10000 ? await summaryInputs(records).catch(() => null) : null;
          snapshot.partial=partial;snapshot.readFrom=window?.scanFrom ?? null;
          // Without this evidence a payment is only named as a possible repeat, as before.
          snapshot.seriesRows=window && !snapshotReading ? await readRepeatEvidence(snapshot.rows,window,ledgerScope('fin_transactions','t'),read).catch(()=>[]) : [];
          decisions=moneyMembershipDecisions(snapshot);
          binds.length=0;
          if (!taxYear && !snapshotReading) ctes=classifiedMoneyCtes(snapshot,binds,window,decisions,{maxBinds,period:readPeriod,accountSlugs,coveragePeriod:scored?.from?scored:null,asOf:asOf.date});
        } catch(e) {
          if(!e.snapshotTooLarge)throw e;
          if(!window && inferredWindow)window=parseMoneyWindow({from:inferredWindow.from,through:inferredWindow.to});
          else {if(limit===1)throw e;partial=true;limit=Math.max(1,Math.min(limit-1,Math.floor(limit*maxBinds/e.snapshotTooLarge*0.8)));}
          input=transactionInput(checked,limit,window,false,{clean:true,partial,environment});
          budgetGuard=partial?'SELECT 1 AS ok':`SELECT CASE WHEN n>${limit} THEN json_extract('!', '$') ELSE 1 END AS ok FROM (${input.probe})`;
          if(window)budgetGuard=`SELECT CASE WHEN n>200000 THEN json_extract('{}', 'mq_history_limit') ELSE ok END AS ok FROM (${historyProbe}) CROSS JOIN (${budgetGuard})`;
          continue;
        }
        // A payment search reads the same frozen rows and decisions as the tax list.
        if (snapshotReading) {
          // For the words about each account only. Without it the older words stay.
          const answers = await bankLinkAnswers(read, String(env.BANK_FEED_TENANT || 'primary')).catch(() => null);
          const reply = snapshotReading({ snapshot, decisions, partial, as_of, answers });
          return reply && await withOwnerCorrections(env, reply, {read});
        }
        if (taxYear) {
          const period = { from: window.from, to: window.through };
          const posted = taxPaymentRows(snapshot, decisions, period);
          const found = taxJanuary ? posted.concat(taxPaymentRows(snapshot, decisions, taxJanuary, taxYear)) : posted;
          const rows = found.slice(0, cap);
          const truncated = found.length > rows.length;
          const evidence = moneyQueryEvidence({ snapshot, decisions, period, asOf });
          const confidence = partial
            ? unknownMoneyConfidence('The tax-payment list uses an incomplete transaction snapshot.', 'Additional dated bank rows and their tax payment records.')
            : limitMoneyConfidence(moneyQueryConfidence({ snapshot, decisions, period, asOf, evidence, truncated }), 'Some tax payments may remain unidentified in the bank records.',
                'Tax payment receipts showing the type and applied tax period.', 89);
          const feedNotes=[...importedCopyNotes(snapshot,period,null),...feedReplacementNotes(snapshot.feed_imports,period,null)];
          const reply = boundMoneyQueryReply(taxPaymentPage({
            ...(feedNotes.length && {feed_replacement_notes:feedNotes}),
            ...dataLabel, preset: 'tax_payments', year: taxYear, posting_year_totals: taxPaymentTotals(posted), rows, complete: !partial && !truncated, truncated,
            truncated_reason: truncated ? 'row_limit' : null,
            as_of, window: { from: period.from, through: period.to }, evidence, confidence, confidence_text: confidenceText(confidence), ms: now() - started,
            note: `${partial ? 'The transaction snapshot is incomplete. ' : ''}${truncated ? 'This list is partial. Increase max_rows for a larger list, up to 1,000 rows. ' : ''}Subtotals cover the listed posting-year rows only. The yearly totals include every tax payment found in the records checked, even if the list is cut short. ${taxJanuary ? 'The following January was searched for tax-payment candidates with memos naming the selected year. Receipts are needed to establish the applied tax period. ' : ''}Transaction tagging is unavailable in this version.`,
          }));
          for (const key of ['rows', 'groups', 'excluded', 'adjacent_january_candidates'])
            if (Array.isArray(reply[key])) reply[key] = displayBankText(reply[key]);
          return reply;
        }
        knownCounts.txn=snapshot.rows.length;knownCounts.coverage=snapshot.coverage.length;knownCounts.transfer_pairs=snapshot.pairs.length;
        break;
      }
    }
    const boundOf = await loopBounds(checked,knownCounts,async name => {
      const scope = ledgerScope(name, 'a');
      const probeSql = present => `SELECT count(*) AS n FROM (SELECT 1 FROM ${name==='document_index' ?
        `main.documents d WHERE d.deleted_at IS NULL${customApiVisibilitySql('d',present)}` : name==='document_sources' ? 'main.sources' : `main."${name}" a${scope ? ' WHERE '+scope : ''}`} LIMIT 100001)`;
      const probe = async present => read(probeSql(present));
      const rows=checked.references.has('document_index')?await readWithCustomApiVisibility(env,probe,{probe:false}):await probe(false);
      if(rows.length!==1||!Number.isSafeInteger(rows[0]?.n))throw error('MONEY_QUERY_UNAVAILABLE');
      workGuards.push(present => `SELECT CASE WHEN n>${rows[0].n} THEN json_extract('!', '$') ELSE 1 END AS ok FROM (${probeSql(present)})`);
      return rows[0].n>=100001?Number.MAX_SAFE_INTEGER:rows[0].n;
    });
    let work=loopWork(checked.loopPlan,boundOf);
    // EXCLUDE is also a valid result alias. Only a frame clause ending in
    // PRECEDING, FOLLOWING or CURRENT ROW adds the frame-rescan cost.
    if(checked.tokens.some((t,i)=>t.kind==='word'&&t.v==='exclude'&&
      ['preceding','following','row'].includes(checked.tokens[i-1]?.v)))
      work*=Math.max(1,...checked.loopPlan.map(r=>/^(SCAN|SEARCH) /.test(r.detail)?boundOf(loopName(r.detail)):1));
    work*=formatWorkMultiplier(checked.tokens);
    if(work>maxLoopWork)throw error('MONEY_QUERY_TOO_HEAVY',null,Math.round(work),maxLoopWork);
    let accountReviewsUnavailable=false,balanceRecomputeUnavailable=false,balanceRead;
    let balanceReadCtes='';
    if(checked.references.has('fin_balance_snapshots') || checked.references.has('fin_statements')) {
      const beforeBinds=binds.length;
      try {
        let receiptReadFailed=false;
        const readWithReceipt = async sql => {
          let records;
          try { records=await read(sql); }
          catch (failure) {receiptReadFailed=true;throw failure;}
          try {
            const receipt=records.find(row=>row.kind==='simplefin_minor_units');
            minorUnitEvidence(JSON.parse(receipt?.value));
            return records;
          } catch {
            // The arithmetic rows already belong to one successful frozen
            // read. Drop only the unusable diagnostic: another ledger read
            // could fail or race, losing a proved correction to a stale cell.
            minorUnitCheckUnavailable=true;
            return records.filter(row=>row.kind!=='simplefin_minor_units');
          }
        };
        try {
          balanceRead=await readBalanceRecomputeSnapshot(readsBalances ? readWithReceipt : read, readsBalances ? simpleFinMinorUnitEvidenceSql(true, environment) : '', environment);
        } catch (failure) {
          // Core snapshot bounds and arithmetic validation are not receipt
          // failures. Do not double their bounded ledger visits on a retry.
          if(!receiptReadFailed)throw failure;
          // Only a failed SQL read needs another bounded arithmetic read
          // without the optional receipt; successful rows are retained above.
          minorUnitCheckUnavailable=true;
          balanceRead=await readBalanceRecomputeSnapshot(read, '', environment);
        }
        balanceReadCtes=balanceRecomputeCtes(balanceRead,binds);
        if(binds.length>maxBinds)throw Error('Balance snapshot bind bound exceeded');
      } catch {
        binds.length=beforeBinds;balanceRead=undefined;balanceReadCtes='';balanceRecomputeUnavailable=true;
      }
    }
    let projection = usesClean && !summary && !confidenceScope && snapshot && (decisions.some(d => d.estimated) || snapshot.pairs.some(p => !p.proved))
      ? movementProjection(checked) : null;
    let movementIds;
    const run = async (present, accountFilter = '', currency = null, checkMinorUnits = true, retried = false) => {
    let executionGuard=budgetGuard;
    if(workGuards.length) {
      const guards=[budgetGuard,...workGuards.map(g=>typeof g==='function'?g(present):g)].filter(Boolean);
      executionGuard=`SELECT ${guards.map((_,i)=>`g${i}.ok`).join(' AND ')} AS ok FROM ${guards.map((s,i)=>`(${s}) AS g${i}`).join(' CROSS JOIN ')}`;
    }
    const scopedTable = name => `SELECT a.* FROM main.${name} a WHERE ${ledgerScope(name, 'a')}`;
    const membership = membershipDay ? positionInputs(membershipDay, environment, balanceRead, accountReviewsUnavailable) : '';
    const balanceSource = !readsBalances ? '' : series ? seriesSource
      : position ? 'mq_position' : balanceRead ? 'mq_balance_observations' : `(${scopedTable('fin_balance_snapshots')})`;
    const balanceCurrencyCte = !readsBalances ? '' : `fin_balance_snapshots AS MATERIALIZED (
      SELECT * FROM ${balanceSource}${currency?` WHERE currency='${currency}'`:''})`;
    // Payments and coverage may join the same inventory. Restrict their
    // sibling balance observations only, so both legs still have an account.
    const accountsCte = position && !usesClean && !readsRaw && checked.references.has('fin_accounts') ? `fin_accounts AS MATERIALIZED (
      SELECT a.* FROM (SELECT s.* FROM mq_balance_accounts s WHERE NOT EXISTS (
        SELECT 1 FROM mq_removed r WHERE r.tenant_id=s.tenant_id AND r.account_slug=s.account_slug
          AND s.superseded_by_id IS NULL)) a ${accountFilter})`
      : checked.references.has('fin_accounts') && !accountReviewsUnavailable ? (balanceRead?
      `fin_accounts AS MATERIALIZED (SELECT a.* FROM mq_balance_accounts a ${accountFilter})`:moneyAccountsCte(accountFilter, environment)) : '';
    // The sole retry can reduce temporary projection allocation without
    // revisiting the ledger: these private JSON CTEs still use the identical
    // frozen records and binds, with all caller execution guards unchanged.
    const frozenBalanceCtes = retried ? balanceReadCtes.replaceAll(' AS MATERIALIZED (',' AS NOT MATERIALIZED (') : balanceReadCtes;
    const statementsCte = balanceRead && checked.references.has('fin_statements')
      ? 'fin_statements AS MATERIALIZED (SELECT * FROM mq_balance_statements)' : '';
    const projections = [...checked.references].filter(name => ledgerScope(name, 'a') &&
      !((readsRaw && name === 'fin_transactions') || (accountsCte && name === 'fin_accounts') ||
        (balanceCurrencyCte && name === 'fin_balance_snapshots') || (statementsCte && name === 'fin_statements')))
      .map(name => `${name} AS MATERIALIZED (${scopedTable(name)})`);
    const allCtes = [ctes, readsRaw ? input.ctes : '', documentCtes(present), frozenBalanceCtes, membership, accountsCte,
      balanceCurrencyCte, statementsCte, ...projections].filter(Boolean).join(',');
    // The example comes from the amount statement's frozen txn CTE. The
    // certified aggregate and its replay contain only the headline columns.
    const summaryColumn = summary ? `, CASE WHEN row_number() OVER ()=1 THEN (
      SELECT json_object('id',id,'posted_on',posted_on,'account_slug',account_slug,
        'tenant_id',tenant_id,'currency',currency,'amount_minor',amount_minor,
        'direction',direction,'cents',${summary.column},'estimated',estimated,'estimate_reason',estimate_reason)
      FROM txn WHERE ${summary.predicate} ORDER BY estimated,posted_on,id LIMIT 1) END AS mq_example` : '';
    const caller = series && !checked.callerCtes.has('fin_balance_snapshots') ? comparisonSql(checked.sql,asOf,currency) : projection?.sql ?? checked.sql;
    const sql = !allCtes ? caller : `WITH ${allCtes} SELECT *${summaryColumn} FROM (\n${caller}\n)`;
    // CROSS JOIN fixes the guard before the caller input. An outer WHERE alone
    // can evaluate only after SQLite has already aggregated an oversized input.
    // LIMIT -1 is an optimizer fence: the guard join must preserve caller ORDER BY.
    const guarded = !executionGuard ? sql : `WITH mq_budget AS MATERIALIZED (${executionGuard})
SELECT mq_result.* FROM mq_budget CROSS JOIN (SELECT * FROM (\n${sql}\n) LIMIT -1) AS mq_result WHERE mq_budget.ok`;
    const amountSql = summary ? guarded : `SELECT * FROM (\n${guarded}\n) LIMIT ${cap + 1}${pageOffset ? ` OFFSET ${pageOffset}` : ''}`;
    const rawBalances = readsBalances && !balanceRead;
    const includeEvidence = checkMinorUnits && (readsRaw || rawBalances);
    let evidenceColumn = 'mq_private_minor_units';
    while (checked.sql.toLowerCase().includes(evidenceColumn)) evidenceColumn += '_';
    try {
      // Bind evidence to the amount read. Only the first row carries the
      // private receipt, so large paginated results do not repeat it.
      const result = await read(includeEvidence ?
        `SELECT * FROM (
          SELECT mq_amount.*, CASE WHEN row_number() OVER ()=1 THEN
          (${simpleFinMinorUnitEvidenceSql(rawBalances, environment)}) END AS ${evidenceColumn}
          FROM (\n${amountSql}\n) AS mq_amount
        )` : amountSql, binds);
      let evidence = [];
      if (includeEvidence && result.length) {
        try { evidence = minorUnitEvidence(JSON.parse(result[0][evidenceColumn])); }
        catch {
          // These guarded amount rows are already frozen and readable. A bad
          // optional receipt cannot justify another read that may fail or race.
          minorUnitCheckUnavailable=true;
        }
      }
      amountMinorUnitGaps = [...describeSimpleFinMinorUnitGaps([
        ...(readsBalances ? balanceRead?.minorUnits || [] : []), ...evidence,
      ]), ...(minorUnitCheckUnavailable || !checkMinorUnits ? [SIMPLEFIN_MINOR_UNIT_UNAVAILABLE] : [])];
      if (includeEvidence) for (const row of result) delete row[evidenceColumn];
      if (projection) {
        movementIds = result.map(row => row.mq_move_ids);
        for (const row of result) delete row.mq_move_ids;
      }
      if (summary && result.length) {
        summaryExample = JSON.parse(result[0].mq_example);
        if (summaryExample && !summaryExample.estimated && !summaryExample.estimate_reason) {
          delete summaryExample.estimated;
          delete summaryExample.estimate_reason;
        }
        for (const row of result) delete row.mq_example;
      }
      return result;
    }
    catch (failure) {
      // All final-read fallbacks share one retry, including older-schema
      // compatibility. Persistent failures cannot chain independent retries.
      if(retried)throw failure;
      // A private group list can push a previously readable row over the
      // database limit. Retry the original guarded amount once, with the
      // same inputs and deadline, without guessing which postings it used.
      if (projection && /string or blob too big|SQLITE_TOOBIG|too many columns|expression tree is too large|statement too long/i.test(String(failure?.message))) {
        projection = null;
        return run(present,accountFilter,currency,checkMinorUnits,true);
      }
      // Older storage can lack optional account reviews independently of the
      // minor-unit receipt. Keep that existing compatibility retry available.
      if (!accountReviewsUnavailable && checked.references.has('fin_accounts') &&
          /no such table: (?:main\.)?fin_account_kind_reviews\b/i.test(String(failure?.message))) {
        accountReviewsUnavailable=true;
        // Spend the single retry on the amount, without an optional receipt
        // that could otherwise demand a third read on older storage.
        if(includeEvidence)minorUnitCheckUnavailable=true;
        return run(present,accountFilter,currency,includeEvidence?false:checkMinorUnits,true);
      }
      // The same amount SQL, binds, frozen balances and all execution guards
      // survive this retry. A real guard failure fails again without evidence;
      // it is never interpreted as permission to run an unguarded amount.
      if(includeEvidence) {
        minorUnitCheckUnavailable=true;
        // A receipt error can mask an older optional schema. Resolve that
        // dependency before spending the single guarded amount retry, without
        // scanning the ledger or discarding owner reviews that still exist.
        if(accountsCte && !balanceRead && !accountReviewsUnavailable) {
          try {
            const tables=await read("SELECT 1 AS present FROM main.sqlite_master WHERE type='table' AND name='fin_account_kind_reviews' LIMIT 1");
            if(!tables.length)accountReviewsUnavailable=true;
          } catch { /* Unproved absence cannot bypass existing owner reviews. */ }
        }
        return run(present,accountFilter,currency,false,true);
      }
      // Failure of the guarded amount-only retry is final. Dropping the
      // corrected snapshot here could retry a guard failure against stale cells.
      if(!checkMinorUnits)throw failure;
      // A completed snapshot already proved its corrections. A later SQL
      // projection failure may add an evidence gap, never replace those facts
      // with a stored closing cell the same snapshot disproved. Retry only the
      // final projection, retaining the frozen records, binds and guards.
      if(balanceRead) {
        minorUnitCheckUnavailable=true;
        return run(present,accountFilter,currency,false,true);
      }
      throw failure;
    }
    };
    const rows = checked.references.has('document_index') ? await readWithCustomApiVisibility(env,run,{probe:false}) : await run(false);
    const minorUnitGaps = amountMinorUnitGaps;
    const kept=summary ? rows : [];let chars=0;
    for(const row of summary ? [] : rows.slice(0,cap)) {
      const size=JSON.stringify(row).length;
      if(chars+size>MAX_RESULT_CHARS)break;
      kept.push(row);chars+=size;
    }
    const sizeLimited=kept.length<Math.min(rows.length,cap);
    const truncated_reason=sizeLimited?'size':!summary && rows.length>cap?'rows':null;
    const note=sizeLimited?(kept.length===0?'One row is larger than the 1,000,000-character result limit. Select fewer columns, or return rows instead of aggregating many rows into one cell; page with ORDER BY and max_rows.':'The result reached the 1,000,000-character limit. Select fewer columns or page with ORDER BY and max_rows.')
      : truncated_reason==='rows'?`Showing ${kept.length} ${kept.length === 1 ? 'row' : 'rows'}. More rows match. Increase max_rows for a larger list. Use a scoped aggregate for totals.`:null;
    const truncated=truncated_reason!==null;
    const assessmentPeriod=readPeriod || (window?{from:window.from,to:window.through}:sqlPeriod);
    const assessedScope=confidenceScope || sqlScope;
    // The pairing read has a wider margin than the asked posting period.
    // Keep those source rows for matching, without charging an earlier hold
    // against this question's coverage or pending-dollar confidence.
    const periodEvidenceSnapshot=snapshot && usesClean && assessmentPeriod ? {...snapshot,
      pending:(snapshot.pending||[]).filter(r=>!isoDay(r.posted_on) || r.posted_on>=assessmentPeriod.from && r.posted_on<=assessmentPeriod.to)}:snapshot;
    const measure=inferredPostedMeasure(checked.tokens,assessedScope,body.measure);
    const questionEvidence=questionMoneyEvidence(periodEvidenceSnapshot,decisions,assessedScope,measure,checked.tokens);
    let assessmentSnapshot=questionEvidence.snapshot;
    let assessmentDecisions=questionEvidence.decisions;
    const explicitPosted=assessmentSnapshot!==periodEvidenceSnapshot;
    const completeRanking=explicitPosted && requestedMoneyRanking(checked.tokens,measure,body.rank_limit);
    const questionMeasure=explicitPosted || !['net_receipts','posted_spending'].includes(measure)?measure:null;
    const explicitAccounts=snapshot ? moneyQueryScopedAccounts(checked,snapshot.coverage,accountSlugs) : null;
    const askedSlugs=explicitAccounts?.map(c=>c.account_slug) ?? accountSlugs;
    const evidenceSlugs=assessedScope && snapshot ? snapshot.coverage.filter(c=>
      (!askedSlugs || askedSlugs.includes(c.account_slug)) &&
      ['account_slug','account_identity','account','tenant_id','side','currency','entity'].every(k=>!assessedScope.filters?.[k] || c[k]===assessedScope.filters[k])).map(c=>c.account_slug) : askedSlugs;
    const assessedRows=(assessmentSnapshot?.rows || []).filter(r=>
      (!assessmentPeriod || r.posted_on>=assessmentPeriod.from && r.posted_on<=assessmentPeriod.to) &&
      (!evidenceSlugs || evidenceSlugs.includes(r.account_slug)) &&
      ['account_slug','account_identity','account','tenant_id','side','currency','entity'].every(k=>!assessedScope?.filters?.[k] || r[k]===assessedScope.filters[k]));
    // A possible own move changes the split between income and spending
    // even when its share of the total is small. Keep the lower ceiling.
    const byMonth = confidenceScope && snapshot ? monthlyMoves(snapshot, decisions, confidenceScope) : null;
    const movementNotes = projection ? groupedWarnings(snapshot, decisions, projection, movementIds.slice(0, kept.length))
      : snapshot && summary && summary.measure !== 'deposits' ? summaryWarnings(snapshot, decisions, summary, kept) : null;
    const immaterialRisk=!movementNotes && !byMonth?.size && moneyRiskMateriality({tokens:checked.tokens,result:rows,rows:assessedRows,decisions:assessmentDecisions,contextRows:snapshot?.rows,seriesRows:snapshot?.seriesRows});
    let cleanCheckTooLarge=false,balances,evidence;
    let guideAssessment, unmatched = [], unmapped = false;
    try {
      // Optional assessment follows a successful amount read. Missing global
      // identity/coverage evidence cannot erase an otherwise readable raw slice.
      if(!snapshot && checked.references.has('fin_transactions')) {
        const assessmentInput=transactionInput({references:new Set(['txn']),tokens:[]},maxScanRows,null,false,{clean:true,environment});
        cleanCheckTooLarge=await readCount(assessmentInput.probe)>maxScanRows;
        if(!cleanCheckTooLarge) {
          const pairs=await readCount(pairingWorkProbe(assessmentInput.ctes));
          if(pairs>Math.min(maxLoopWork,20000))cleanCheckTooLarge=true;
          else {
            snapshot=snapshotOf(await readWithOptionalPlaidTransferEvidence(plaidEvidence =>
              read(`WITH ${assessmentInput.ctes},${EMPTY_MONEY_MEMBERSHIP_CTE},${cleanMoneyCtes(null, false, environment, started)} ${cleanMoneySnapshotSql(environment, plaidEvidence)}`)));
            decisions=moneyMembershipDecisions(snapshot);
          }
        }
      }
      assessmentSnapshot ||= snapshot;
      if(!usesClean)assessmentDecisions=decisions;
      const balanceAsOf=position?.through || (period && period.to<asOf.date?period.to:asOf.date);
      let balanceScope;
      if(checked.references.has('fin_balance_snapshots') || checked.references.has('fin_statements')) {
        balances=await readMoneyBalanceEvidence(read,balanceAsOf,balanceRead,environment,position);
        if (position) {
          removed = balances.filter(a => a.removed_slug && (!accountSlugs || accountSlugs.includes(a.account_slug))).map(removedAccount);
          balances = balances.filter(a => !a.removed_slug);
        }
        if(balanceRecomputeUnavailable) balances=balances.map(a=>({...a,balance_recompute_unavailable:true}));
        balanceScope=await balanceResultScope({balances,asOf:balanceAsOf,rows,tokens:checked.tokens,accountsRead:checked.references.has('fin_accounts'),
          run:(filter,currency)=>run(false,filter,currency)});
      }
      evidence=moneyQueryEvidence({snapshot:assessmentSnapshot,decisions:assessmentDecisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,asOf});
      if (usesClean && snapshot && !confidenceScope && measure !== 'posted_spending' && summary?.measure !== 'spent') {
        unmatched = unmatchedTransferDeposits(snapshot, decisions, assessmentPeriod, evidenceSlugs, assessedScope?.filters);
      }
      if(snapshot && summary?.measure==='deposits')evidence.deposit_parts=moneyDepositParts({snapshot,decisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,totals:rows,unmatched});
      else if(usesClean && snapshot) {
        const movements=moneyMovementExclusions({snapshot,decisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,
          unmatched,risks:movementNotes?.risks,filtered:Boolean(projection)});
        if(movements)evidence.excluded_movements=movements;
      }
      guideAssessment=moneyQueryConfidence({ pendingRequested:pendingRequested,snapshot:assessmentSnapshot,decisions:assessmentDecisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,immaterialRisk,evidence,balances,balanceScope,asOf,balanceAsOf,cleanCheckTooLarge,references:[...checked.references],raw:checked.references.has('fin_transactions'),truncated});
    } catch {
      evidence=moneyQueryEvidence({asOf,period:assessmentPeriod});
      guideAssessment=unknownMoneyConfidence('The amount was read, but its period/account evidence assessment could not be completed.','Complete bounded account, date, balance and classification evidence.');
    }
    // Preserve these completed, scoped bank reads before the optional repeated
    // confidence snapshot can exhaust the shared deadline. Never start another
    // database read after that deadline or retry its still-running operation.
    // A literal raw selection can scope freshness without certifying its amounts.
    const freshnessScope = confidenceScope || (period && usesClean ? {...period,filters:sqlScope?.filters} :
      sqlScope || (checked.references.has('fin_transactions') ? moneyConfidenceScope(checked, 'fin_transactions') : null));
    // Resolve account aliases without applying the posting evidence filters.
    const freshnessAccountSlugs = snapshot && (freshnessScope?.filters?.account_identity || freshnessScope?.filters?.account)
      ? snapshot.coverage.filter(c=>(!accountSlugs || accountSlugs.includes(c.account_slug)) &&
        ['account_identity','account'].every(k=>!freshnessScope.filters[k] || c[k]===freshnessScope.filters[k])).map(c=>c.account_slug)
      : askedSlugs;
    const ownerDay = value => ownerLedgerDay(value,env.BRAIN_TIMEZONE)?.day;
    const periodEnd = [period?.to,window?.through,freshnessScope?.to,selection?.rewrites ? sqlPeriod?.to : null].filter(isoDay).sort().at(-1) ||
      (isoDay(body?.period_end)?body.period_end:null) || ownerDay(started) || null;
    let freshnessGaps, freshnessFailed = false, bankAnswers = new Map();
    try { ({ gaps:freshnessGaps, answers:bankAnswers } = await moneyBankFreshness(env, { read, periodEnd, now:started, scope:{...freshnessScope,accountSlugs:freshnessAccountSlugs}, ownerDay })); }
    catch {
      freshnessFailed = true;
      freshnessGaps = [{reason:'Bank connection freshness could not be verified.',missing:'A successful connection health read and bank activity through the asked period.'}];
    }
    const bankTieOut = await readBankBalanceChecks(env, { read,now:started,
      accountSlugs:freshnessAccountSlugs,filters:freshnessScope?.filters });
    let confidence, paymentsChecked = false, qualityAccounts = [];
    try {
      // The override is a trusted internal overview window, never a tool-body
      // option. Unsupported caller SQL still returns its result with low scope
      // confidence. Evidence failure after a successful query cannot erase it.
      const scope = confidenceScope || sqlScope;
      const staticEvidence = !confidenceScope && body.payment_evidence === undefined &&
        (!snapshot || snapshot.accounts.filter(a=>!askedSlugs || askedSlugs.includes(a.account_slug)).every(a => a.feed_mode === 'manual'));
      const assessStatic = () => {
        if(balances)return {...guideAssessment,level:guideAssessment.band};
        const assessed = moneyQueryConfidence({ pendingRequested:pendingRequested, snapshot:assessmentSnapshot, decisions:assessmentDecisions, period:assessmentPeriod, accountSlugs:evidenceSlugs, immaterialRisk, evidence, raw: checked.references.has('fin_transactions'), truncated });
        return { ...assessed, level: assessed.band };
      };
      if (snapshot && scope) {
        if (!confidenceScope && scope.currenciesSeparated && !rows.every(row => typeof row.currency === 'string' && /^[A-Z]{3}$/.test(row.currency))) scope.currenciesSeparated = false;
        const records = await read([baseSnapshotSql, moneyConfidenceSnapshotSql(checked.replacementTables,checked.occurrenceTables,environment,started)]);
        // The batch's connection and pending evidence is always fresh. Only
        // reuse the classification when every source row is identical.
        const fresh = r => r.snapshot_kind.startsWith('confidence_');
        const identical = summaryProof && summaryProof === await summaryInputs(records.filter(r => !fresh(r))).catch(() => null);
        const evidence = identical ? { ...snapshotOf(records.filter(fresh)), coverage: snapshot.coverage }
          : snapshotOf(await snapshotPlan.finish(records, read));
        // Unmapped discoveries can matter to an entity/whole-book question,
        // but cannot enlarge an explicit set of asked account identities.
        const discovery = accountSlugs || ['account_slug','account_identity','account'].some(k=>scope.filters?.[k])
          ? [] : evidence.confidence_unassigned;
        evidence.partial=partial;evidence.readFrom=window?.scanFrom ?? null;
        if (!identical) moneyMembershipDecisions(evidence);
        if (!identical && !sameFinancialSnapshot(snapshot, evidence)) confidence = unknownMoneyConfidence(
          'The financial snapshot changed between the amount and confidence reads; the original coherent amount is retained.',
          'Repeat one complete bounded read of the requested accounts and dates to obtain matching financial and confidence evidence; changed dollar impact is unknown.');
        else {
          // Checking the other side needs the whole inventory even when
          // only the receiving account is named in the question.
          unmapped = evidence.confidence_unassigned.length > 0;
          // Match inventory filters to the very same frozen public identities.
          // Private connection facts keep their fixed, credential-free shape.
          qualityAccounts = evidence.confidence_accounts.map(a=>({
            ...a,
            last_sync: verifiedMoneySyncInstant(a.last_sync, started) === null ? null : a.last_sync,
            bank_answered_at: bankAnswers.get(a.account_slug)?.answered_at ?? null,
            ...Object.fromEntries(['account','account_identity','entity','side'].map(k=>
              [k,evidence.coverage.find(c=>c.tenant_id===a.tenant_id && c.account_slug===a.account_slug)?.[k]])),
          }));
          const evidenceBinds = [...binds];
          const amountSql=confidenceAmountsSql(ctes, scope, evidenceBinds);
          if(evidenceBinds.length>maxBinds)throw new Error('confidence parameter budget');
          // Manual summaries use assessStatic below and never filter on a
          // processor. Avoid projecting the full JSON book again for a score
          // that is discarded. Keep the independent coverage/discovery batch.
          const manualSummary = summary && staticEvidence && snapshot.rows.length > 10000;
          let amounts = manualSummary ? [] : await read(amountSql, evidenceBinds);
          if(explicitPosted && !manualSummary) {
            const byId=new Map(assessmentDecisions.map(d=>[d.id,d]));
            amounts=assessedRows.map(r=>({...r,kind:byId.get(r.id)?.estimated || byId.get(r.id)?.kind_unproved?'unproved membership':'proved',from_date:r.posted_on,to_date:r.posted_on}));
          }
          confidence = scoreMoneyConfidence({ accounts: qualityAccounts.filter(a=>!evidenceSlugs || evidenceSlugs.includes(a.account_slug)), coverage: evidence.coverage.filter(a=>!evidenceSlugs || evidenceSlugs.includes(a.account_slug)),
            pending: (explicitPosted?[]:evidence.confidence_pending).filter(a=>(!evidenceSlugs || evidenceSlugs.includes(a.account_slug)) &&
              (!assessmentPeriod || !isoDay(a.posted_on) || a.posted_on>=assessmentPeriod.from && a.posted_on<=assessmentPeriod.to)), unassigned: discovery,
            amounts, scope:completeRanking?{...scope,bounded:false}:scope, historyRows:snapshot.rows, immaterialRisk, pendingRequested:pendingRequested, instant: started, timeZone: env.BRAIN_TIMEZONE, truncated });
          if (staticEvidence) confidence = assessStatic();
          for (const amount of amounts.filter(a=>a.kind==='unproved processor attribution')) {
            const account=qualityAccounts.find(a=>a.tenant_id===amount.tenant_id && a.account_slug===amount.account_slug);
            confidence=limitMoneyConfidence(confidence,
              `Account ending ${account?.last4 || '(unknown)'}: ${amount.currency} ${moneyMinorText(amount.amount_minor, amount.currency, { grouped: false })} ${amount.direction} from ${amount.from_date} through ${amount.to_date} names the requested processor but has unproved processor attribution and may be omitted by that filter.`,
              'Reconcile the named processor payout report, bank description and refund/transfer membership before certifying this processor total.',89);
          }
          if (staticEvidence) for (const { reason, missing } of moneyDiscoveryGaps(discovery, scope).gaps) {
            confidence=limitMoneyConfidence(confidence, reason, missing);
          }
          confidence = paymentEvidenceConfidence(confidence, body.payment_evidence, evidence.confidence_accounts, snapshot.rows);
          paymentsChecked = true;
        }
      } else {
        confidence = staticEvidence ? assessStatic() : scoreMoneyConfidence({ scope: null, truncated });
        if (snapshot && !staticEvidence) {
          // An unproved SQL scope cannot gain confidence, but its frozen
          // account and uncertain-dollar facts still explain what is missing.
          const observed = moneyQueryConfidence({ pendingRequested:pendingRequested, snapshot:assessmentSnapshot, decisions:assessmentDecisions, period:assessmentPeriod, accountSlugs:evidenceSlugs, evidence, truncated });
          const percent = Math.min(confidence.percent, observed.percent);
          confidence = { level: percent >= 90 ? 'High' : percent >= 70 ? 'Medium' : 'Low', percent,
            reasons: [...confidence.reasons, ...observed.reasons], missing: [...confidence.missing, ...observed.missing] };
        }
      }
    } catch { confidence = unknownMoneyConfidence('The amount was read, but its confidence evidence could not be completed.',
      'Read account connections, confirmed date coverage, successful sync timestamps and all supporting amounts. Keep the returned amount scoped to the rows actually read.'); }
    if (body.payment_evidence !== undefined && !paymentsChecked) confidence = limitMoneyConfidence(confidence,
      'The document payment could not be compared with a complete connected-account transaction snapshot.',
      'Keep the cited document amount separate and repeat a literal-date-bounded txn query with payment_evidence to identify the paying account or card.', 0);
    if (!confidenceScope && usesClean) confidence=moneySqlConfidence(confidence,
      {checked,scope:sqlScope,snapshot:assessmentSnapshot,decisions:assessmentDecisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,immaterialRisk});
    if (!confidenceScope && moneySqlUsesClock(checked)) confidence=limitMoneyConfidence(confidence,
      `The SQL reads the database clock, which does not prove the owner's date ${asOf.date} (${asOf.time_zone}). The returned figure follows that SQL clock.`,
      `Use literal dates from the owner's calendar (${asOf.date}, ${asOf.time_zone}) and repeat the query.`,40);
    if (accountReviewsUnavailable) confidence=limitMoneyConfidence(confidence,
      'The owner account-kind review store was unavailable; the figure uses the readable source account kinds.',
      'Restore the owner review store and repeat the Balances or Accounts recipe to apply the confirmed account kinds.',0);
    if (period && sqlPeriod && (period.from!==sqlPeriod.from || period.to!==sqlPeriod.to)) confidence=limitMoneyConfidence(confidence,
      `The declared period ${period.from} through ${period.to} differs from SQL dates ${sqlPeriod.from} through ${sqlPeriod.to}; the figure follows SQL and the read covers ${readPeriod.from} through ${readPeriod.to}.`,
      'Match the declared period with all SQL dates, including comparison periods, and verify coverage for those dates.',89);
    if (requestedWindow && (requestedWindow.from!==window.from || requestedWindow.to!==window.through)) confidence=limitMoneyConfidence(confidence,
      `The requested window ${requestedWindow.from} through ${requestedWindow.to} differs from the SQL read ${window.from} through ${window.through}; the figure follows SQL.`,
      'Match the requested window with every SQL comparison period and verify the complete read range.',89);
    if (!confidenceScope && !completeRanking && checked.tokens.some(token => token.kind === 'word' && token.v === 'limit')) {
      confidence = limitMoneyConfidence(confidence,
        'The SQL contains a bounded row selection; a complete answer scope has not been proved.',
        'Use a complete aggregate or all ordered pages for the requested accounts and dates.', 69);
    }
    if(!confidenceScope && (period || accountSlugs || checked.references.has('fin_balance_snapshots') || checked.references.has('fin_transactions'))) {
      const percent=Math.min(confidence.percent,guideAssessment.percent);
      confidence={...confidence,percent,level:percent>=90?'High':percent>=70?'Medium':'Low',
        reasons:[...new Set([...confidence.reasons,...guideAssessment.reasons])],missing:[...new Set([...confidence.missing,...guideAssessment.missing])]};
    }
    if(partial)confidence=unknownMoneyConfidence('The returned figure uses a bounded partial snapshot; some current source rows were omitted.','Read the omitted accounts, dates and directional amounts shown in the input_incomplete gap.');
    const repaymentGaps=!confidenceScope && snapshot && decisions && readsRepaymentMeasure(checked.tokens)
      ? repaymentUncertainty({snapshot,decisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,selection,
        readsPaid:checked.tokens.some(t=>t.v==='paid_minor' || t.v==='*')}) : [];
    for(const gap of repaymentGaps)confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
    // Apply to every measure and internal overview scope, independently of the
    // SQL projection. Retain the successful figure and frozen row membership.
    const loanDisclosures=usesClean?loanProceedsConfidence({snapshot:explicitPosted && assessedScope?.rowFilters?.category ? assessmentSnapshot:snapshot,decisions,period:assessmentPeriod,accountSlugs:evidenceSlugs,selection:assessedScope?.filters}):[];
    const loanGaps=loanDisclosures.filter(g=>!g.proved);
    for(const gap of loanGaps)confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
    confidence.reasons.push(...loanDisclosures.filter(g=>g.proved).map(g=>g.why));
    if(usesClean && snapshot && assessedRows.length) {
      try {
        const covered=snapshot.coverage.filter(c=>!evidenceSlugs || evidenceSlugs.includes(c.account_slug));
        for(const gap of await queryContextRisks({read:(sql,values=[])=>{
          if(values.length>maxBinds)throw new Error('Context parameter budget');
          return read(sql,values);
        },rows:assessedRows,coverage:covered,period:assessmentPeriod,tokens:checked.tokens}))
          confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
      } catch {
        confidence=limitMoneyConfidence(confidence,'The amount was read, but recorded reconciliation, processor financing and fiscal-period checks could not be completed.',
          'Read the selected account reconciliation records, recorded processor obligations and owner fiscal-period preference.',89);
      }
    }
    for(const gap of queryMeasureRisks({tokens:checked.tokens,rows:assessedRows,decisions:assessmentDecisions,scope:assessedScope,measure:questionMeasure,accounts:snapshot?.accounts,readFrom:snapshot?.readFrom,contextRows:(snapshot?.rows||[]).filter(r=>(!assessmentPeriod || r.posted_on>=assessmentPeriod.from && r.posted_on<=assessmentPeriod.to) &&
      (!(accountSlugs || ['account_slug','account_identity','account'].some(k=>assessedScope?.filters?.[k])) || evidenceSlugs?.includes(r.account_slug)))}))
      confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
    if(usesClean && snapshot && !confidenceScope && decisions.some(d=>d.between_entities)) {
      const asked=await moneyQuestionAccounts({checked,snapshot,read,columns:MONEY_TABLE_COLUMNS.txn,scopedTable:name=>`SELECT a.* FROM main.${name} a WHERE ${ledgerScope(name,'a') || '1=1'}`});
      const slugs=asked.accountSlugs?.filter(slug=>!evidenceSlugs || evidenceSlugs.includes(slug)) ?? evidenceSlugs;
      for(const gap of ownEntityMoveGaps({snapshot,decisions,period:assessmentPeriod,accountSlugs:slugs,byEntity:asked.split}))
        confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
    }
    const queryCertificate=certifyMoneyQuery(checked);
    const shapeGaps=queryCertificate.certified?[]:[queryCertificate];
    for(const gap of shapeGaps)confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
    if (checked.tokens.some(token => token.v === 'payer_group') && assessmentDecisions?.some(row => row.transfer_group))
      confidence = limitMoneyConfidence(confidence, 'Bank transfer group labels omit terminal confirmation numbers. The remaining memo describes a pattern.',
        'Check the original postings for payer identity and whether the transfers repeat.', 89);
    if (pageOffset) confidence = limitMoneyConfidence(confidence, 'This page starts after earlier rows.',
      'Read all pages or use a separate aggregate for the full population. Restart after any change to the records.', 69);
    if(usesClean)try {
      for(const gap of moneyTypeCertificate({tokens:checked.tokens,rows:assessedRows,
        decisions:assessmentDecisions,snapshot:assessmentSnapshot,scope:assessedScope,period:assessmentPeriod,certificate:queryCertificate}))
        confidence=limitMoneyConfidence(confidence,gap.why,gap.missing,89);
    } catch {
      confidence=limitMoneyConfidence(confidence,'The figure was read, but every contributing party type certificate could not be completed; the unchecked dollar impact is unknown.',
        'Resolve each contributing party, verify its SQL grouping, and read and reconcile its complete history before using High confidence.',89);
    }
    if(usesClean && !asOf.configured && assessmentPeriod &&
      Date.parse(asOf.date)-Date.parse(assessmentPeriod.to)>=0 && Date.parse(asOf.date)-Date.parse(assessmentPeriod.to)<=86400000)
      confidence=limitMoneyConfidence(confidence,'The owner time zone is unconfigured at this recent period boundary; the UTC calendar may select a different relative period or hide the remaining part of the owner day.',
        'The owner IANA time zone and confirmation of the asked dates and completed observation through the end of that owner day.',89);
    for (const gap of freshnessGaps) confidence = limitMoneyConfidence(confidence, gap.reason, gap.missing, freshnessFailed ? 0 : 69);
    const possibleIncome = transferDepositLines(unmatched, snapshot, assessmentPeriod, accountSlugs,
      Boolean(env[CONNECTOR_READ_SCOPE]) || freshnessFailed || bankTieOut.unavailable ||
      unmapped || bankTieOut.inventory_incomplete);
    if (possibleIncome.length && summary?.measure !== 'deposits') {
      const unknown = possibleIncome.some(line => line.label === 'could not check');
      confidence = limitMoneyConfidence(confidence,
        unknown ? 'I could not check all your accounts for a matching payment.' : 'Some deposits marked as transfers were left out.',
        unknown ? 'Some accounts or days are missing.' : 'Check what these deposits were for.', 89);
    }
    const unresolvedTieOut = bankTieOut.checks.filter(bankComparisonUnresolved);
    if (unresolvedTieOut.length)
      confidence = limitMoneyConfidence(confidence,bankComparisonReason(bankTieOut.checks),
        'Compare balances and posted activity at the bank.',69);
    if (bankTieOut.unavailable) confidence = limitMoneyConfidence(confidence,bankTieOut.coverage_text,
      'Read the daily bank balance check before treating these figures as verified against the bank.',69);
    const historicalMinorUnits = (snapshot?.simplefin_minor_units || [])
      .filter(row => !sqlScope?.filters.currency || row.currency === sqlScope.filters.currency);
    // An unavailable receipt is not proof of bad conversion. Keep the existing
    // arithmetic score below High; actually unconfirmed amounts retain 69%.
    for (const gap of [...minorUnitGaps,...describeSimpleFinMinorUnitGaps(historicalMinorUnits)])
      confidence=limitMoneyConfidence(confidence,gap.reason,gap.missing,gap===SIMPLEFIN_MINOR_UNIT_UNAVAILABLE?89:69);
    if (!confidenceScope) confidence = { ...confidence, period_end:periodEnd, may_only_lower:true,
      line:confidenceText(confidence).split('\n')[0] };
    if (!confidenceScope || snapshot && decisions) {
      // Overview and direct queries disclose the same private type evidence.
      const qualitySelection=confidenceScope ? {...(confidenceScope.filters||{}),from:confidenceScope.from,to:confidenceScope.to}
        : period?{...(scored||{}),from:period.from,to:period.to,...(accountSlugs?.length===1?{account_slug:accountSlugs[0]}:{})}:scored;
      const quality = balances ? {score:guideAssessment.percent,basis:'dated_balance_observations',caveats:[],gaps:guideAssessment.reasons.map((why,i)=>({code:'balance_evidence',why,missing:guideAssessment.missing[i] || guideAssessment.missing.join(' ')}))} : moneyQueryQuality(assessmentSnapshot, assessmentDecisions, { truncated, selection:qualitySelection, accountSlugs:evidenceSlugs, readsRawTransactions:checked.references.has('fin_transactions') && !usesClean, accountEvidence:qualityAccounts, measure:questionMeasure,asOf:asOf.date,pendingRequested:pendingRequested,immaterialRisk });
      // Selection quality is another ceiling, never permission to raise the
      // connection, freshness or optional-evidence assessment.
      const percent = Math.min(confidence.percent, quality.score);
      const level = percent >= 90 ? 'High' : percent >= 70 ? 'Medium' : 'Low';
      confidence = { ...confidence, percent, level, band:level, score:percent, label:level,
        evidence_percent:guideAssessment.percent, display:`Confidence: ${level} (${percent}%)`, line:`Confidence: ${level} (${percent}%)`, basis:quality.basis, selection_score:quality.score, caveats:quality.caveats,
        selection_gaps:[...quality.gaps,...shapeGaps],
        reasons:percent===100?[]:[...new Set([...confidence.reasons,...quality.gaps.map(g=>g.why)])],
        missing:percent===100?[]:[...new Set([...confidence.missing,...quality.gaps.map(g=>g.missing)])],
        gaps:percent === 100 ? [] : [...quality.gaps,...shapeGaps,...repaymentGaps,...loanGaps,...(confidence.reasons.length ? [{code:'evidence_score',why:confidence.reasons.join(' '),missing:confidence.missing.join(' ')}] : [])] };
    }
    if(explicitPosted) {
      confidence.caveats ||= [];
      if(completeRanking)confidence.caveats.push({code:'requested_top_groups',why:`This is the requested top ${body.rank_limit??Number(checked.tokens.at(-1).v)} groups by posted spending, not the sum of all groups.`});
      confidence.caveats.push({code:'posted_measure',why:measure==='net_receipts'
        ? 'This is posted net cash received, before purchase refunds, with processor payouts at their bank settlement amount; it is not gross sales or individual customer sales.'
        : 'This is separately posted spending before refunds, excluding transfers and repayments; processor withholding and unseparated repayment interest are not included.'});
      const holds=(snapshot.pending||[]).filter(r=>(!assessmentPeriod || !r.posted_on || r.posted_on>=assessmentPeriod.from && r.posted_on<=assessmentPeriod.to) && (!evidenceSlugs || evidenceSlugs.includes(r.account_slug)));
      if(holds.length)confidence.caveats.push({code:'pending_excluded_posted_measure',why:'Pending holds are not posted cash received or spent. They remain excluded from this explicitly posted measure.',rows:holds});
    }
    if(usesClean && snapshot && assessmentPeriod) {
      const outsideAccounts=new Map(snapshot.coverage.filter(c=>(!evidenceSlugs || evidenceSlugs.includes(c.account_slug)) &&
        ['account_slug','account_identity','account','tenant_id','side','currency','entity'].every(k=>!assessedScope?.filters?.[k] || c[k]===assessedScope.filters[k]))
        .map(c=>[JSON.stringify([c.tenant_id,c.account_slug]),c]));
      const outside=(snapshot.pending||[]).filter(r=>outsideAccounts.has(JSON.stringify([r.tenant_id,r.account_slug])) && isoDay(r.posted_on) &&
        r.posted_on<assessmentPeriod.from && r.posted_on>=shiftDay(assessmentPeriod.from,-PENDING_LEAD_DAYS));
      if(outside.length) {
        const amounts=[...new Set(outside.map(r=>r.currency))].map(currency=>{
          const sum=direction=>{const n=outside.filter(r=>r.currency===currency && r.direction===direction && Number.isSafeInteger(r.amount_minor) && r.amount_minor>=0).reduce((n,r)=>n+BigInt(r.amount_minor),0n);return Number.isSafeInteger(Number(n))?Number(n):n.toString();};
          return {currency,inflow_minor:sum('inflow'),outflow_minor:sum('outflow'),unknown_amount_rows:outside.filter(r=>r.currency===currency && (!Number.isSafeInteger(r.amount_minor) || r.amount_minor<0)).length};
        });
        confidence.caveats ||= [];
        confidence.caveats.push({code:'pending_outside_period',affects_confidence:false,
          why:'Earlier pending holds in the matching margin are outside the asked posting period. Their separate dollars are disclosed without lowering this answer.',amounts,
          rows:outside.map(r=>({account:outsideAccounts.get(JSON.stringify([r.tenant_id,r.account_slug]))?.account,
            posted_on:r.posted_on,currency:r.currency,direction:r.direction,amount_minor:r.amount_minor}))});
      }
    }
    if(requestedWindow && (requestedWindow.from!==window.from || requestedWindow.to!==window.through)) {
      confidence.caveats ||= [];
      confidence.caveats.push({code:'request_window_differs',why:`The SQL contains dates outside the requested window; the figure follows SQL and the read covers ${window.from} through ${window.through}.`});
    }
    const adjustments=[...(selection?.adjustments||[]),...windowAdjustments];
    confidence.caveats ||= [];
    if(adjustments.length)confidence.caveats.push({code:'period_adjusted',why:'The closed SQL period supplied corrected calendar bounds.',adjustments});
    if(!asOf.configured)confidence.caveats.push({code:'local_date_basis',why:'The owner time zone was absent or invalid; local_today uses UTC. Supply an IANA time zone before interpreting relative periods.'});
    if(period && sqlPeriod && (period.from!==sqlPeriod.from || period.to!==sqlPeriod.to)) {
      confidence.caveats ||= [];
      confidence.caveats.push({code:'declared_period_differs',why:`Declared ${period.from} through ${period.to}; SQL ${sqlPeriod.from} through ${sqlPeriod.to}. The figure follows SQL; read ${readPeriod.from} through ${readPeriod.to}.`});
    }
    const noteAccounts = (explicitAccounts ?? snapshot?.coverage ?? []).filter(c =>
      (!askedSlugs || askedSlugs.includes(c.account_slug)) &&
      ['tenant_id','entity','side','account','account_identity'].every(k => !assessedScope?.filters?.[k] || c[k] === assessedScope.filters[k]));
    const replacementNotes = [...importedCopyNotes(snapshot,assessmentPeriod,noteAccounts,assessedScope?.filters?.currency),
      ...feedReplacementNotes(snapshot?.feed_imports,assessmentPeriod,noteAccounts,assessedScope?.filters?.currency)];
    for (const why of replacementNotes) confidence.caveats.push({code:'feed_replaces_import',why});
    // The debt records hold no card balances. A total from them says so.
    const debt = checked.references.has('fin_obligations') && !/\bkind\s*=\s*'note_receivable'/i.test(checked.sql) &&
      /\b(?:balance|principal)_minor\b|\bSELECT\s+(?:\w+\.)?\*/i.test(checked.sql);
    const debtNote = `This leaves out ${checked.references.has('fin_balance_snapshots') ? '' : 'card balances and '}any debt that is not linked or recorded.`;
    const result = { ...dataLabel, ...(possibleIncome.length && { possible_income: possibleIncome }), ...(debt && {debt_note:debtNote}), ...(replacementNotes.length && {feed_replacement_notes:replacementNotes}), bank_tie_out:moneyBankBalanceChecks(bankTieOut), complete:!partial, evidence, rows: kept, row_count: kept.length, truncated, truncated_reason, note, as_of, ms: now() - started,
      confidence: confidenceScope ? confidence : { ...confidence, band: confidence.level }, confidence_text: confidenceText(confidence), window:window?(usesTo || !requestedWindow ? {from:window.from,to:window.through,margin_days:6} : {from:window.from,through:window.through}):null };
    if (movementNotes) Object.assign(result, movementNotes.lines);
    if (byMonth?.size) result.monthly_moves = byMonth;
    if (removed.length) result.removed = removed;
    if (!confidenceScope && (!summary || summary.includeCoverage)) {
      const bankHistory = moneyQueryBankHistory({ evidence, snapshot:assessmentSnapshot, from:freshnessScope?.from || assessmentPeriod?.from,
        to:periodEnd, ownerDay, answers:bankAnswers, freshness:freshnessGaps.flatMap(gap => gap.histories || []) });
      if (bankHistory.length) result.bank_history_gaps = bankHistory;
    }
    if (!confidenceScope) result.page = moneyQueryPage(pageOffset, orderedPage && body.supports === undefined, kept.length, truncated);
    if(!pageOffset && !confidenceScope && usesClean && queryCertificate.certified && !partial && !truncated && sqlScope && (!summary || kept.length<=cap)) {
      try {
        result.certificate=await headlineCertificate(body,result,snapshot,decisions);
        onHeadlineProof?.({scope:sqlScope,grammar:queryCertificate,
          readRows:async ids=>{
            if(!ids.length)return {rows:[],selected:[]};
            const predicate=`id IN (${ids.join(',')})`;
            const rows=await read(`WITH ${ctes} SELECT * FROM txn WHERE ${predicate} LIMIT 1001`,binds);
            const selected=await read(`WITH ${ctes} SELECT id FROM (${queryCertificate.populationSql}) WHERE ${predicate} LIMIT 1001`,binds);
            return {rows,selected:selected.map(r=>r.id)};
          },
          countRows:async()=>Number((await read(`WITH ${ctes} SELECT COUNT(*) AS n FROM (${queryCertificate.populationSql})`,binds))[0].n)});
      } catch { /* A certificate failure cannot erase a successfully read amount. */ }
    }
    if(body.supports!==undefined && !confidenceScope && !controller.signal.aborted && remaining()) {
      // Optional proof has at most two seconds within the original deadline.
      // A stalled proof must never erase rows already read.
      const proofTimeout = Math.min(remaining(), 2000,
        Number.isFinite(supportTimeoutMs) && supportTimeoutMs > 0 ? supportTimeoutMs : 2000);
      Object.assign(result,await checkHeadlineSupport({body,result,checked,snapshot,timeoutMs:proofTimeout,
        replay:(query,onHeadlineProof,signal)=>queryMoney(env,query,{now,maxScanRows,maxSnapshotRows,maxBinds,
          maxLoopWork:Math.min(maxLoopWork,2_000_000),timeoutMs:proofTimeout,
          cooldown:{get:async()=>0,set:async()=>{}},
          execute:async(sql,{binds})=>{
            signal.throwIfAborted();
            const response=await (execute?execute(sql,{binds,signal}):(()=>{
              const statement=env.DB.prepare(sql);return (binds.length?statement.bind(...binds):statement).all();
            })());
            signal.throwIfAborted();return response;
          },
          executeBatch: executeBatch || !execute && env.DB.batch ? async(queries,{binds})=>{
            signal.throwIfAborted();
            const response=await (executeBatch?executeBatch(queries,{binds,signal}):env.DB.batch(queries.map(sql=>{
              const statement=env.DB.prepare(sql);return binds.length?statement.bind(...binds):statement;
            })));
            signal.throwIfAborted();return response;
          } : undefined,onHeadlineProof})}));
    }
    result.ms=now()-started;
    // Correction evidence shares the bounded reader. An expired query must
    // disclose its missing correction check without starting another D1 read.
    if (body.supports !== undefined && !confidenceScope && !controller.signal.aborted) {
      clearTimeout(timer);
      timer = setTimeout(expire, Math.min(remaining(), 2000));
    }
    if (!summary && (usesClean || readsRaw)) result.rows = displayBankText(kept, snapshot);
    const reply = summary ? moneySummaryReply(summary, result, summaryExample) : boundMoneyQueryReply(result);
    // A saved note about these months travels beside the total it may change.
    const asked = scored?.from ? scored : readPeriod || sqlPeriod;
    return await withOwnerCorrections(env, reply, {read, notes:!confidenceScope && (usesClean || readsRaw) ? {from:asked?.from,to:asked?.to} : null});
  } catch (e) {
    if (e?.[internalError] && (e.reason === 'function_not_allowed' && e.detail === 'median' ||
      e.reason === 'sql_error' && e.detail === 'no such function: median')) {
      const result = unavailableMoneyQuery('MONEY_QUERY_UNAVAILABLE');
      result.confidence = unknownMoneyConfidence(
        'This median shape was not computed; the portable scalar reader supports one numeric money column from txn or fin_transactions, with an optional WHERE filter. Its dollar impact is unknown.',
        'Use SELECT median(amount_minor) AS median_minor FROM txn WHERE currency=\'USD\', adding the requested account and dates, or rank each group with ROW_NUMBER() and COUNT() and average its middle one or two values.');
      return { ...result, ...dataLabel, confidence_text: confidenceText(result.confidence), as_of };
    }
    if(e instanceof MoneySnapshotLimitError)throw error('MONEY_QUERY_SCAN_LIMIT');
    if (e?.[internalError]) throw e;
    if(/(?:bad JSON path:|JSON path error near) 'mq_history_limit'/.test(String(e?.message??'')))throw error('MONEY_QUERY_HISTORY_LIMIT');
    const limit=databaseLimit(e);
    if(limit)throw error('MONEY_QUERY_INVALID',limit);
    throw error('MONEY_QUERY_UNAVAILABLE', 'read_failed');
  } finally { clearTimeout(timer); }
}

export async function handleMoneyQuery(env, request, { waitUntil } = {}) {
  const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
  if (request.method !== 'POST') return new Response(JSON.stringify({ ...unavailableMoneyQuery('MONEY_QUERY_INVALID'), error: 'Use a private JSON POST body.' }), { status: 405, headers });
  let body;
  try { body = await request.json(); } catch { return new Response(JSON.stringify({ ...unavailableMoneyQuery('MONEY_QUERY_INVALID'), error: 'A JSON body is required.' }), { status: 400, headers }); }
  const defaultPageRows = request.headers.get(MONEY_MCP_PAGE_HEADER) === '1' ? MONEY_QUERY_PAGE_ROWS : undefined;
  try { return new Response(JSON.stringify(await queryMoney(env, body, { defaultPageRows, waitUntil })), { headers }); }
  catch (e) {
    const partial = unavailableMoneyQuery(e.code);
    return new Response(JSON.stringify({ ...partial, error:e.message, reason:e.reason }),
      { status: ['MONEY_QUERY_INVALID','MONEY_QUERY_WINDOW','MONEY_QUERY_TOO_HEAVY','MONEY_QUERY_SCAN_LIMIT','MONEY_QUERY_HISTORY_LIMIT'].includes(e.code) ? 400 : 200, headers });
  }
}
