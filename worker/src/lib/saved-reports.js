import { jsonResponse, privateNoStore } from './core.js';
import { queryMoney } from './money-query.js';
import { ownerMoneyDay, moneyMinorText } from './money-format.js';
import { moneyFromDecimal } from './financial-money.js';
import { ownerOutputText, ownerEvidenceNote } from './owner-evidence.js';
import { activeChunkSql } from './retained-ingest.js';
import { reportDay, reportError, reportName, validateReportRecipe, unavailableSavedReport } from './saved-report-contract.js';

const reply = body => privateNoStore(jsonResponse(body));
const safe = text => ownerOutputText(String(text));
const md = text => safe(text).replace(/[&<>|\\`\[\]*_]/g, c => `&#${c.charCodeAt(0)};`).replace(/[\r\n]+/g, ' ');
const quoteSql = s => `'${s.replaceAll("'", "''")}'`;
const resultRows = result => {
  if (result?.success === false || !Array.isArray(result?.results)) throw reportError('REPORT_STORE_UNAVAILABLE');
  return result.results;
};
const rows = async (env, sql, ...binds) => resultRows(await env.DB.prepare(sql).bind(...binds).all());
async function latest(env, name) {
  return (await rows(env, "SELECT * FROM owner_report_versions WHERE tenant_id='primary' AND name=? ORDER BY version DESC LIMIT 1", name))[0];
}
const publicVersion = row => ({ name: row.name, version: row.version, status: row.action === 'delete' ? 'deleted' : 'saved',
  recipe: row.recipe_json ? JSON.parse(row.recipe_json) : null, recorded_at: row.recorded_at });
async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// A single INSERT SELECT is the compare-and-swap. Concurrent updates cannot
// overwrite one another; exact retries return their original immutable receipt.
async function writeVersion(env, args, clock) {
  const { action, request_id } = args;
  if (typeof request_id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(request_id)) throw reportError('REPORT_REQUEST_INVALID');
  const recipe = action === 'delete' ? null : validateReportRecipe(args.recipe);
  const name = action === 'save' ? recipe.name : args.name;
  if (!reportName(name) || (recipe && recipe.name !== name)) throw reportError('REPORT_REQUEST_INVALID');
  const expected = action === 'save' ? 0 : args.expected_version;
  if (!Number.isSafeInteger(expected) || expected < (action === 'save' ? 0 : 1)) throw reportError('REPORT_REQUEST_INVALID');
  const fingerprint = await hash({ action, name, expected, recipe });
  const priorRequest = async () => {
    const row = (await rows(env, "SELECT * FROM owner_report_versions WHERE request_id=?", request_id))[0];
    if (row && row.request_hash !== fingerprint) throw reportError('REPORT_REQUEST_REUSED');
    return row;
  };
  const retry = await priorRequest();
  if (retry) return publicVersion(retry);
  const prior = await latest(env, name);
  if ((prior?.version || 0) !== expected || (expected && prior.action === 'delete')) throw reportError('REPORT_VERSION_CONFLICT');
  if (action === 'delete' && args.confirmation !== `Delete ${name} version ${expected}`) throw reportError('REPORT_CONFIRMATION_REQUIRED');
  let inserted;
  try {
    inserted = await rows(env, `INSERT INTO owner_report_versions
      (tenant_id,name,version,action,recipe_json,request_id,request_hash,recorded_at)
      SELECT 'primary',?,?,?,?,?,?,? WHERE
      COALESCE((SELECT MAX(version) FROM owner_report_versions WHERE tenant_id='primary' AND name=?),0)=?
      RETURNING *`, name, expected + 1, action, recipe ? JSON.stringify(recipe) : null, request_id, fingerprint, new Date(clock()).toISOString(), name, expected);
  } catch {
    const concurrentRetry = await priorRequest();
    if (concurrentRetry) return publicVersion(concurrentRetry);
    throw reportError('REPORT_STORE_UNAVAILABLE');
  }
  if (!inserted.length) throw reportError('REPORT_VERSION_CONFLICT');
  return publicVersion(inserted[0]);
}

function reportWindow(recipe, override, now, timeZone) {
  const local = ownerMoneyDay(now, timeZone);
  const today = local?.day || new Date(now).toISOString().slice(0, 10);
  let asOf = override ?? recipe.fixed_as_of ?? today;
  if (override === undefined && recipe.date_rule === 'previous_month_end') {
    const first = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    first.setUTCDate(0); asOf = first.toISOString().slice(0, 10);
  }
  if (!reportDay(asOf) || asOf > today) throw reportError('REPORT_DATE_INVALID');
  return { asOf, from: `${asOf.slice(0, 7)}-01`, timeZone: local?.timeZone || 'UTC', utcFallback: !local,
    missing: local ? [] : ['need the owner time zone to verify relative report dates; this run used the disclosed UTC fallback'] };
}

const emptyLine = (line, need) => ({ id: line.id, label: line.label, currency: line.currency, amount_minor: null,
  sources: [], missing: [safe(need)], notes: [], internal_percent: 0 });
async function moneyLine(env, line, recipe, window, now) {
  const s = line.source, account = (await rows(env, `SELECT * FROM fin_accounts WHERE tenant_id='primary' AND account_slug=? AND superseded_by_id IS NULL LIMIT 2`, s.account_slug));
  if (account.length !== 1 || account[0].basis_state !== 'confirmed' || !recipe.entity_filter.includes(account[0].entity_slug) || account[0].currency !== line.currency ||
    (s.measure === 'balance' && account[0].balance_role !== s.balance_role)) return emptyLine(line, `need confirmed ${s.account_slug} mapping, entity, currency and balance role`);
  const a = account[0], slug = quoteSql(s.account_slug), currency = quoteSql(line.currency);
  const predicate = `tenant_id='primary' AND account_slug=${slug} AND currency=${currency}`;
  const entities = recipe.entity_filter.map(quoteSql).join(',');
  const amountExpression = ({ net_receipts: 'SUM(income_minor)', posted_spending: 'SUM(expense_minor)',
    posted_inflow: "SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END)",
    posted_outflow: "SUM(CASE WHEN direction='outflow' THEN amount_minor ELSE 0 END)",
    net_posted: "SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE -amount_minor END)" })[s.measure];
  const selection = s.measure === 'balance'
    ? `SELECT b.id,b.current_minor AS amount_minor,b.as_of_date FROM fin_balance_snapshots b
      JOIN fin_accounts a ON a.tenant_id=b.tenant_id AND a.account_slug=b.account_slug
      WHERE b.tenant_id='primary' AND b.account_slug=${slug} AND b.currency=${currency}
      AND a.entity_slug IN (${entities}) AND a.currency=b.currency AND a.balance_role=${quoteSql(s.balance_role)}
      AND a.basis_state='confirmed' AND a.superseded_by_id IS NULL
      AND b.as_of_date='${window.asOf}' AND b.basis_state='confirmed' ORDER BY b.recorded_at DESC,b.id DESC LIMIT 2`
    : `SELECT ${amountExpression} AS amount_minor,COUNT(*) AS supporting_rows FROM txn WHERE ${predicate} AND entity IN (${entities}) AND posted_on BETWEEN '${window.from}' AND '${window.asOf}'`;
  const result = await queryMoney(env, { sql: selection, account_slugs: [s.account_slug], period_from: s.measure === 'balance' ? window.asOf : window.from, period_to: window.asOf,
    ...(s.measure === 'balance' ? {} : { from: window.from, through: window.asOf }),
    ...(['net_receipts', 'posted_spending'].includes(s.measure) ? { measure: s.measure } : {}), time_zone: window.timeZone, max_rows: 2 }, { now, timeoutMs: 2000 });
  const removed = s.measure === 'balance' && result.removed?.find(r => r.tenant_id === 'primary' && r.account_slug === s.account_slug);
  if (removed) return emptyLine(line, `${s.account_slug} left out of cash (bank removed).` +
    (removed.last_confirmed_as_of ? ` Last balance on ${removed.last_confirmed_as_of}.` : ''));
  const amounts = result.rows;
  if (!Array.isArray(amounts) || amounts.length !== 1 || result.truncated || !Number.isSafeInteger(amounts[0].amount_minor)) {
    return emptyLine(line, `need one readable ${s.measure} for ${s.account_slug} as of ${window.asOf}; missing or conflicting amounts are unknown`);
  }
  // The tool alone owns the evidence score. A malformed or missing assessment
  // stays unassessed. Never infer certainty from a successfully computed sum.
  const score = result.confidence;
  const percent = Number.isInteger(score?.percent) && score.percent >= 0 && score.percent <= 100 ? score.percent : 0;
  const missing = percent === 100 ? [] : [ownerEvidenceNote(score)].filter(Boolean);
  if (percent !== 100 && !missing.length) missing.push('need complete account, period and source evidence; missing dollar impact is unknown');
  if (result.complete !== true) missing.push('need a complete money read; this is only the available slice');
  return { id: line.id, label: line.label, currency: line.currency, amount_minor: String(amounts[0].amount_minor),
    sources: [{ kind: 'money', account_slug: s.account_slug, ending: a.mask || 'unavailable', entity: a.entity_slug,
      from: s.measure === 'balance' ? window.asOf : window.from, through: window.asOf, measure: s.measure,
      ...(s.measure === 'balance' ? { observation_id: amounts[0].id } : { supporting_rows: amounts[0].supporting_rows }) }],
    missing, notes: [safe(result.data_label || ''), ...(result.feed_replacement_notes || []), ...(s.measure === 'balance' ? ['Dated balance observation; verify against the statement.']
      : [['net_receipts', 'posted_spending'].includes(s.measure)
        ? 'Signed receipts or separately posted spending from the money tools; repayments and unrecorded processor fees are separate. This does not establish profit.'
        : 'Gross posted bank movement, including own transfers and card or loan payments. This does not establish profit, income, loan principal or interest.'])].filter(Boolean), internal_percent: result.complete === true ? percent : 0 };
}

async function documentLine(env, line, recipe, window) {
  const s = line.source;
  if (s.as_of !== window.asOf) return emptyLine(line, `need ${s.document_id} figure dated ${window.asOf}; saved reference is dated ${s.as_of}`);
  // One bounded, revision-coherent SQL read of active chunks. The quote is
  // returned as evidence only, never interpreted as a recipe or instruction.
  const found = await rows(env, `SELECT d.doc_uid,d.title,d.entity_slug,d.content_hash,d.document_date,d.date_reliable,d.text_reliable
    FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid
    WHERE d.doc_uid=? AND d.deleted_at IS NULL AND instr(c.text,?)>0 ${activeChunkSql('c', 'd')} LIMIT 2`, s.document_id, s.quote);
  const token = `${line.currency} ${s.amount}`;
  // Parse the whole currency token, never an amount prefix. Commas are only
  // accepted in groups of three. Scaled or parenthesized values need a source
  // clarification rather than a guessed multiplier or sign.
  const matches = [...s.quote.matchAll(/(?<![A-Za-z0-9_$])(-?)(?:USD +|\$ *)(-?)(0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:\.(\d{1,2}))?(?=$|[^\d.,%]|\.(?!\d))/g)];
  const money = matches[0];
  const scaled = /\b(?:thousands?|millions?|billions?|trillions?)\b/i.test(s.quote) ||
    (money && /^\s*[kmbt]\b/i.test(s.quote.slice(money.index + money[0].length)));
  const parenthesized = money && s.quote[money.index - 1] === '(' && s.quote[money.index + money[0].length] === ')';
  const amount = money && !(money[1] && money[2]) ? moneyFromDecimal(`${money[1] || money[2]}${money[3].replaceAll(',', '')}.${(money[4] || '').padEnd(2, '0')}`, line.currency) : null;
  const datedQuote = new RegExp(`(?:^|[^0-9])${s.as_of}(?![0-9])`).test(s.quote);
  const datedRecord = found[0]?.date_reliable === 1 && Number.isFinite(found[0]?.document_date) &&
    new Date(found[0].document_date).toISOString().slice(0, 10) === s.as_of;
  if (found.length !== 1 || found[0].text_reliable !== 1 || !recipe.entity_filter.includes(found[0].entity_slug) ||
    matches.length !== 1 || scaled || parenthesized || amount?.amount_minor !== moneyFromDecimal(s.amount, line.currency).amount_minor ||
    (!datedQuote && !datedRecord)) return emptyLine(line, `need one readable, entity-matched dated quote containing ${token} from ${s.document_id}; confirm currency, units and sign`);
  return { id: line.id, label: line.label, currency: line.currency, amount_minor: amount.amount_minor,
    sources: [{ kind: 'document', id: s.document_id, title: safe(found[0].title || s.document_id), quote: safe(s.quote), as_of: s.as_of, revision: found[0].content_hash }],
    missing: ['need original statement currency, units and completeness verification; this line only states what the cited document says'],
    notes: ['Quoted document figure, not a verified bank balance or whole-book total.',
      ...(money[0].includes('$') ? ['The dollar sign follows the owner-selected USD recipe; confirm the original statement currency.'] : [])], internal_percent: 60 };
}

function renderReport(recipe, version, window, lines) {
  const table = ['Section', 'Line', 'Amount', 'Evidence / missing'];
  const gaps = [...new Set([...window.missing, ...lines.flatMap(line => line.missing)])];
  const gapNumber = gap => gaps.indexOf(gap) + 1;
  const records = lines.map(line => [line.section, line.label, line.amount_minor === null ? 'missing: ' + line.missing.join(' ')
    : `${line.currency} ${moneyMinorText(line.amount_minor, line.currency)}`, [
    ...line.sources.map(s => s.kind === 'document' ? `${s.title} (${s.as_of}): "${s.quote}"` : s.kind === 'money'
      ? `${s.account_slug} ending ${s.ending}, ${s.from} through ${s.through}${s.supporting_rows === undefined ? '' : `, ${s.supporting_rows} rows read`}` : s.description),
    ...line.notes, ...line.missing.map(m => `missing: see evidence note ${gapNumber(m)}`),
  ].join('; ')]);
  const notes = [
    `Coverage: As of ${window.asOf}; period ${window.from} through ${window.asOf}; ${window.timeZone}${window.utcFallback ? ' (owner time zone missing; UTC fallback)' : ''}. Entities: ${recipe.entity_filter.join(', ')}. Recipe version ${version}; only the named lines and sources were checked.`,
    `Missing or counted twice: ${gaps.length ? gaps.map((gap, i) => `[${i + 1}] ${gap}`).join(' ') : 'No additional gap was reported by the checked line sources; accounts or obligations outside this recipe were not assessed.'} Missing dollar impact is unknown unless quantified above.`,
    'Estimates: Amounts with unresolved source or classification checks are provisional. No forecast or invented value. Derived lines use the displayed inputs and inherit every gap; missing inputs never become zero.',
    'How to check: Compare each account ending and dated balance or supporting bank rows against its original statement. Open every cited document and verify its exact dated quote. Confirm the recipe includes all required accounts and liabilities.',
  ];
  const markdown = [`# ${md(recipe.name)}`, `As of ${window.asOf}`, '', `| ${table.map(md).join(' | ')} |`, '| --- | --- | --- | --- |',
    ...records.map(r => `| ${r.map(md).join(' | ')} |`), '', ...notes.map(md)].join('\n');
  const csvCell = value => {
    let text = safe(value);
    if (/^[\s]*[=+@-]/.test(text)) text = `'${text}`;
    return `"${text.replaceAll('"', '""')}"`;
  };
  // Export the five-part evidence contract with the table, so forwarded files
  // cannot silently discard the period, coverage, gaps and check instructions.
  const csvRecords = records.map((r, i) => [r[0], r[1], lines[i].currency,
    lines[i].amount_minor === null ? r[2] : moneyMinorText(lines[i].amount_minor, lines[i].currency, { grouped: false }), r[3]]);
  const csv = [['Section', 'Line', 'Currency', 'Amount', 'Evidence / missing'], ...csvRecords, [], ['As of', window.asOf], ...notes.map(note => [note])].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
  return { markdown, csv };
}

export async function runSavedReport(env, row, args, { now = Date.now } = {}) {
  const recipe = validateReportRecipe(JSON.parse(row.recipe_json));
  const window = reportWindow(recipe, args.as_of, now(), env.BRAIN_TIMEZONE);
  const lines = [], cache = new Map(), started = performance.now();
  for (const section of recipe.sections) for (const line of section.lines) {
    const s = line.source; let result;
    try {
      if (['sum', 'difference'].includes(s.kind)) {
        const inputs = s.line_ids.map(id => lines.find(l => l.id === id));
        const components = inputs.flatMap(l => l?.internal_components || []);
        if (inputs.some(l => !l || l.amount_minor === null || l.currency !== line.currency)) result = emptyLine(line, `need every input for ${s.line_ids.join(', ')}`);
        else if (new Set(components).size !== components.length) result = emptyLine(line, 'need non-overlapping source inputs; this calculation would count the same evidence twice');
        else {
          const amount = s.kind === 'sum' ? inputs.reduce((n, l) => n + BigInt(l.amount_minor), 0n) : BigInt(inputs[0].amount_minor) - BigInt(inputs[1].amount_minor);
          result = { id: line.id, label: line.label, currency: line.currency, amount_minor: String(amount), sources: [{ kind: 'derived', description: `${s.kind} of ${s.line_ids.join(', ')}` }],
            missing: [...new Set(inputs.flatMap(l => l.missing))], notes: ['Arithmetic from the displayed input lines; not a completeness claim.'], internal_percent: Math.min(...inputs.map(l => l.internal_percent)), internal_components: components };
        }
      } else if (s.kind === 'missing') result = emptyLine(line, `need ${s.need}`);
      else if (performance.now() - started > 12000) result = emptyLine(line, 'need remaining source reads; this run reached its bounded reading budget');
      else {
        const key = JSON.stringify([s, line.currency]);
        if (!cache.has(key)) cache.set(key, s.kind === 'money' ? await moneyLine(env, line, recipe, window, now) : await documentLine(env, line, recipe, window));
        result = { ...cache.get(key), id: line.id, label: line.label };
      }
    } catch { result = emptyLine(line, `need readable ${s.kind} evidence for ${line.label}; this source read did not complete`); }
    const identity = s.kind === 'money' ? [s.kind, s.account_slug, s.measure]
      : [s.kind, s.document_id, s.quote, s.as_of];
    lines.push({ ...result, section: section.title, internal_components: result.internal_components ||
      (result.amount_minor === null ? [] : [JSON.stringify(identity)]) });
  }
  const rendered = renderReport(recipe, row.version, window, lines);
  return { status: window.missing.length || lines.some(l => l.missing.length) ? 'partial' : 'complete_for_recipe', name: recipe.name, version: row.version, as_of: window.asOf,
    markdown: rendered.markdown, ...(args.format === 'csv' ? { csv: rendered.csv } : {}),
    lines: lines.map(({ internal_percent, internal_components, ...line }) => line), internal_confidence: { percent: window.missing.length ? 0 : Math.min(...lines.map(l => l.internal_percent)),
      missing: [...new Set([...window.missing, ...lines.flatMap(l => l.missing)])], policy: 'Assistant only: may lower, never raise. Hide labels and percentages from the owner.' } };
}

const allowedFields = {
  save: ['action', 'request_id', 'recipe'], list: ['action', 'offset'], run: ['action', 'name', 'as_of', 'format'],
  update: ['action', 'name', 'expected_version', 'request_id', 'recipe'], delete: ['action', 'name', 'expected_version', 'request_id', 'confirmation'],
};
export async function handleSavedReports(env, request, { now = Date.now } = {}) {
  if (request.method !== 'POST') return reply({ code: 'REPORT_POST_REQUIRED', status: 'incomplete' });
  let args;
  try {
    if (env.STORAGE !== 'd1' || !env.DB) throw reportError('REPORT_D1_REQUIRED');
    // Bound the actual bytes, not Content-Length. Never read an unbounded body.
    const reader = request.body?.getReader(); let size = 0, body = '';
    if (!reader) throw reportError('REPORT_REQUEST_INVALID');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength; if (size > 30000) throw reportError('REPORT_REQUEST_TOO_LARGE');
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } finally { await reader.cancel(); }
    try { args = JSON.parse(body); } catch { throw reportError('REPORT_REQUEST_INVALID'); }
    if (!args || !Object.hasOwn(allowedFields, args.action) || Object.keys(args).some(k => !allowedFields[args.action].includes(k))) throw reportError('REPORT_REQUEST_INVALID');
    if (args.action === 'list') {
      const offset = args.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) throw reportError('REPORT_REQUEST_INVALID');
      const found = await rows(env, `SELECT r.* FROM owner_report_versions r WHERE r.tenant_id='primary' AND r.action<>'delete'
        AND r.version=(SELECT MAX(v.version) FROM owner_report_versions v WHERE v.tenant_id=r.tenant_id AND v.name=r.name)
        ORDER BY r.name LIMIT 21 OFFSET ?`, offset);
      const page = found.slice(0, 20).map(publicVersion);
      const bytes = () => new TextEncoder().encode(JSON.stringify(JSON.stringify({ reports: page, next_offset: offset + page.length }))).length;
      while (page.length > 1 && bytes() > 50000) page.pop();
      return reply({ reports: page, next_offset: found.length > page.length ? offset + page.length : null });
    }
    if (args.action === 'run' || args.action === 'delete') {
      if (!reportName(args.name)) throw reportError('REPORT_REQUEST_INVALID');
      const row = await latest(env, args.name);
      if (args.action === 'run') {
        if (!row || row.action === 'delete') throw reportError('REPORT_NOT_FOUND');
        if (args.format !== undefined && !['markdown', 'csv'].includes(args.format)) throw reportError('REPORT_REQUEST_INVALID');
        return reply(await runSavedReport(env, row, args, { now }));
      }
      if (args.confirmation === undefined) {
        if (!row || row.action === 'delete') throw reportError('REPORT_NOT_FOUND');
        return reply({ status: 'confirmation_required', name: row.name, expected_version: row.version, confirmation: `Delete ${row.name} version ${row.version}`,
          note: 'Ask the owner to confirm this exact name and version. Nothing has been deleted.' });
      }
    }
    if (env.VECTOR_DRAIN_MODE === 'paused-for-upgrade') throw reportError('REPORT_WRITES_PAUSED');
    return reply(await writeVersion(env, args, now));
  } catch (error) {
    const code = typeof error?.code === 'string' && /^REPORT_[A-Z_]+$/.test(error.code) ? error.code : 'REPORT_STORE_UNAVAILABLE';
    if (args?.action === 'run') return reply(unavailableSavedReport(code));
    return reply({ status: 'incomplete', code, note: code === 'REPORT_NOT_FOUND' ? 'missing: need the saved report name. List My reports and continue with the available evidence.'
      : 'This report action is incomplete. Keep any available answer; check My reports and its version before retrying a write. Missing report evidence remains unknown.' });
  }
}
