import { MONEY_TABLE_COLUMNS } from './money-query-columns.js';
import { bankPayeeText, moneyMinorText, moneyText } from './money-format.js';
import { historyHoles, requiredMoneyCoverage } from './money-history.js';
import { shiftDay } from './money-query-budget.js';

// This is a disclosure only. Use the frozen decisions that made the amount,
// never reclassify a receipt, a liability credit, a refund or a reversal.
export function unmatchedTransferDeposits(snapshot, decisions, period, accountSlugs, filters = {}) {
  const kinds = new Map(decisions.map(d => [d.id,d]));
  const candidates = snapshot.rows.filter(row => {
    const d = kinds.get(row.id);
    return row.direction === 'inflow' && row.amount_minor > 0 && d?.money_kind === 'own_transfer' &&
      !d.income_adjust_minor && !d.sweep_covered_minor && !/reversal|processor/.test(d.estimate_reason || '') &&
      !['card','loan','line_of_credit'].includes(row.account_kind) &&
      /\b(?:transfers?|xfer|xfr|trf|tfr)\b/i.test([row.category,row.description].join(' ').replaceAll('_',' '));
  });
  if (!candidates.length) return [];

  // mq_pairs_all already requires different account identities, same tenant,
  // currency and cents and at most three days apart. Reserve proved pairs
  // before assigning the remaining withdrawals, including across a month end.
  const left = new Set(candidates.map(r => r.id)), used = new Set();
  const pairs = snapshot.pairs.slice().sort((a,b) => b.proved - a.proved ||
    a.in_date.localeCompare(b.in_date) || a.in_id - b.in_id ||
    a.out_date.localeCompare(b.out_date) || a.out_id - b.out_id);
  for (const pair of pairs) {
    if (used.has(pair.out_id) || (!pair.proved && !left.has(pair.in_id))) continue;
    used.add(pair.out_id);
    left.delete(pair.in_id);
  }
  // A named account limits the disclosure, never the counterparty search.
  return candidates.filter(r => left.has(r.id) && (!accountSlugs || accountSlugs.includes(r.account_slug)) &&
    (!period || r.posted_on >= period.from && r.posted_on <= period.to) &&
    ['tenant_id','side','entity','currency','account','account_slug','account_identity'].every(k => !filters[k] || filters[k] === r[k]))
    .sort((a,b) => a.posted_on.localeCompare(b.posted_on) || a.id-b.id);
}

export function transferDepositLines(unmatched, snapshot, period, requested, incomplete) {
  if (!unmatched.length) return [];
  const { accounts, coverage, rows } = snapshot;
  const missing = requested?.some(slug => !accounts.some(a => a.account_slug === slug));
  const required = requiredMoneyCoverage(coverage,period,rows);
  const ranges = new Map();
  for (const c of required) {
    const account = accounts.find(a => a.account_slug === c.account_slug && a.tenant_id === c.tenant_id);
    if (c.closed_on && period && c.closed_on < period.from || c.opened_on && period && c.opened_on > period.to) continue;
    const range = ranges.get(c.tenant_id) || { from:'', to:'9999-12-31' };
    if (!c.coverage_verified || !c.covered_from || !c.covered_to || c.unreadable_rows || c.unconfirmed_rows ||
        c.identity_basis === 'stale_link' || !account || account.status === 'never_connected' ||
        account.feed_mode === 'live' && !c.last_sync ||
        period && (c.covered_from > period.from || c.covered_to < period.to) ||
        historyHoles(snapshot.historyRows || rows,c,period).length) range.short = true;
    if (c.covered_from > range.from) range.from = c.covered_from;
    if (c.covered_to < range.to) range.to = c.covered_to;
    ranges.set(c.tenant_id,range);
  }
  const groups = new Map();
  for (const row of unmatched) {
    const { tenant_id, account_slug, side, currency, posted_on } = row;
    const range = ranges.get(tenant_id);
    const unknown = incomplete || snapshot.partial || missing || !range || range.short ||
      range.from > shiftDay(posted_on,-3) || range.to < shiftDay(posted_on,3);
    const label = unknown ? 'could not check' : 'possible income, not counted';
    const payer = row.payee || null;
    const key = JSON.stringify([tenant_id, account_slug, currency, payer, label]);
    const group = groups.get(key) || { tenant_id, account_slug, side, currency, label,
      ...(payer && { payer:bankPayeeText(payer) }), count:0, dates:[], minor:0n };
    group.count++;
    group.dates.push(posted_on);
    group.minor += BigInt(row.amount_minor);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ minor, ...line }) => ({ ...line,
    amount_minor: Number.isSafeInteger(Number(minor)) ? Number(minor) : String(minor),
    amount: (line.currency === 'USD' ? '$' : line.currency + ' ') + moneyMinorText(minor,line.currency) }));
}

// A deposits total holds every credit on every account. Money the owner moved
// and card or loan payments that arrived are in it: name them as parts.
const DEPOSIT_PARTS = { received:"not matched to a payment out of the owner's other accounts within three days",own_transfer:"moved in from the owner's own accounts",
  maybe_transfer:"that may be the owner's own money moved between accounts (payments out of the same size left another account within three days)",
  loan_proceeds:'borrowed money',card_payment:'card payments arriving on a card',loan_payment:'loan payments arriving on a loan',refund:'refunds',other:'other credits' };
// A possible match only prices the doubt. It never changes either contribution.
function possibleMatches(sources, targets, rank) {
  // The other half of an unproved move is still an ordinary payment. Until it
  // is settled, the credit is never stated as money from outside. A credit with
  // no other half on record says only that: the other account may not be connected.
  // One payment out explains at most one credit: a repeated price is not a move.
  // Match as many as can be true at once, or a move already used by another
  // credit would leave the owner's own money named as money from outside.
  if(!sources.length || !targets.length)return new Set();
  const dayKey=(r,shift=0)=>JSON.stringify([r.tenant_id,r.currency,r.amount_minor,Date.parse(r.posted_on)/86400000+shift]);
  const left=new Map();
  for(const r of sources) {
    const accounts=left.get(dayKey(r))||new Map(),place=accounts.get(r.account_identity)||{open:0,held:new Map()};
    place.open++;accounts.set(r.account_identity,place);left.set(dayKey(r),accounts);
  }
  const creditKey=r=>JSON.stringify([dayKey(r),r.account_identity]),full=new Set();
  const hold=(place,row,n)=>{const held=place.held.get(creditKey(row))||{row,count:0};held.count+=n;place.held.set(creditKey(row),held);};
  const explain=r=>{
    if(full.has(creditKey(r)))return false;
    const seen=new Set(),queue=[{row:r}];
    for(const step of queue)for(const shift of [0,-1,1,-2,2,-3,3])for(const [account,place] of left.get(dayKey(step.row,shift))||[]) {
      if(account===step.row.account_identity || seen.has(place))continue;
      seen.add(place);
      if(!place.open) {for(const held of place.held.values())if(held.count)queue.push({row:held.row,from:place,back:step});continue;}
      place.open--;
      for(let s=step,to=place;s;to=s.from,s=s.back) {hold(to,s.row,1);if(s.from)hold(s.from,s.row,-1);}
      return true;
    }
    full.add(creditKey(r));return false;
  };
  return new Set(targets.sort((a,b)=>rank(a)-rank(b)).filter(explain).map(r=>r.id));
}

const waiting=d=>d?.money_kind==='ordinary' || d?.money_kind==='own_transfer' && d.estimate_reason==='unmatched_leg_candidate';
const cashCredit=r=>r.direction==='inflow' && !['card','loan','line_of_credit'].includes(r.account_kind);
const namedMove=d=>/^possible_own_transfer/.test(d.estimate_reason||'');
function possibleCredits(rows,byId,credits) {
  // A credit the bank itself words as a move comes first, a named sale last.
  const rank=r=>{const d=byId.get(r.id);return namedMove(d) ? 0 : d.classification==='income' ? 2 : 1;};
  return possibleMatches(rows.filter(r=>r.direction==='outflow' && waiting(byId.get(r.id))),credits,rank);
}

// Only the counted side belongs to the question. Look for the other side in
// the full frozen book, including linked feeds and the days outside the period.
function countedMoves(snapshot, decisions, selected, income, spending) {
  const byId = new Map(decisions.map(d => [d.id, d]));
  const unresolved = new Set(snapshot.pairs.filter(p => !p.proved).flatMap(p => [p.in_id, p.out_id]));
  const counted = snapshot.rows.filter(r => r.amount_minor > 0 && byId.get(r.id)?.money_kind === 'ordinary' && selected(r));
  const risks = new Map();
  if (income) {
    const credits = counted.filter(cashCredit);
    const matched = possibleCredits(snapshot.rows, byId, credits.filter(r => unresolved.has(r.id)));
    for (const r of credits) if (matched.has(r.id) || namedMove(byId.get(r.id))) risks.set(r.id, 'income');
  }
  if (spending) {
    const debits = counted.filter(r => r.direction === 'outflow');
    const card = d => d.uncertain_kind === 'card_payment' || /^possible_card_payment/.test(d.estimate_reason || '');
    const rank = r => {
      const d = byId.get(r.id);
      return namedMove(d) || card(d) ? 0 : d.classification === 'spending' ? 2 : 1;
    };
    // The card may have recorded its half as a payment even when the bank
    // has not proved the debit. A proved bill cannot cover a second debit.
    const paid = new Set(snapshot.pairs.filter(p => p.proved).map(p => p.in_id));
    const bills = snapshot.rows.filter(r => r.direction === 'inflow' && r.account_kind === 'card' &&
      byId.get(r.id)?.money_kind === 'card_payment' && !paid.has(r.id));
    const possibleBills = possibleMatches(bills, debits.filter(r => unresolved.has(r.id) &&
      ['checking', 'savings'].includes(r.account_kind)), rank);
    const possibleMoves = possibleMatches(snapshot.rows.filter(r => cashCredit(r) && waiting(byId.get(r.id))),
      debits.filter(r => unresolved.has(r.id) && !possibleBills.has(r.id)), rank);
    for (const r of debits) {
      const d = byId.get(r.id);
      if (card(d) || possibleBills.has(r.id)) risks.set(r.id, 'card');
      else if (namedMove(d) || possibleMoves.has(r.id)) risks.set(r.id, 'transfer');
    }
  }
  return risks;
}

export function movementWarning({ income = 0, transfer = 0, card = 0, currency }) {
  const parts = [], received = moneyText(income, currency), spent = moneyText(transfer + card, currency);
  if (income && received) parts.push(`Income may be ${received} too high because you may have moved this money between your accounts.`);
  if (spent && (transfer || card)) {
    const why = transfer && card
      ? `${moneyText(transfer, currency)} may be money you moved and ${moneyText(card, currency)} may pay for things already counted on your card`
      : card ? 'the total may count both a card bill and what you bought' : 'you may have moved this money between your accounts';
    parts.push(`Spending may be ${spent} too high because ${why}.`);
  }
  return parts.join(' ') || null;
}

const summaryKey = r => JSON.stringify([r.tenant_id, r.side, r.currency]);
export function summaryWarnings(snapshot, decisions, summary, totals) {
  const { period, query: { account_slugs }, measure } = summary;
  const selected = r => r.posted_on >= period.from && r.posted_on <= period.to && (!account_slugs || account_slugs.includes(r.account_slug));
  const risks = countedMoves(snapshot, decisions, selected, measure === 'received', measure === 'spent');
  if (!risks.size) return;
  const groups = groupMoves(snapshot, risks, summaryKey);
  return { risks, lines: warningLines(totals.map(row => [groups.get(summaryKey(row))].filter(Boolean))) };
}

function warningLines(rows) {
  const notes = rows.map(groups => groups.map(movementWarning).filter(Boolean).join(' ') || null);
  if (!notes.some(Boolean)) return;
  // A chat can also show a total of all listed rows. Give it exact cents,
  // never numbers recovered from a sentence.
  return { possible_overstatement: notes, ...(rows.length > 1 && { possible_moves_minor: rows }) };
}

function groupMoves(snapshot, risks, keyOf) {
  const groups = new Map();
  for (const r of snapshot.rows) {
    const kind = risks.get(r.id);
    if (!kind) continue;
    const key = keyOf(r), group = groups.get(key) || { currency: r.currency };
    group[kind] = (group[kind] || 0) + r.amount_minor;
    groups.set(key, group);
  }
  return groups;
}

// Append a private list of ids to the actual SQLite groups. That keeps WHERE,
// HAVING, rank and page limits intact. Only accept plain txn lists and sums,
// the guide's account and business joins, and its wrapper for ranked groups.
// Never infer membership by comparing amounts, payee labels or aliases.
export function movementProjection({ sql, tokens, references }) {
  if (!references.has('txn') || tokens[0]?.v !== 'select' || tokens.some(t => t.v === 'mq_move_ids')) return;
  const word = (t, v) => t?.kind === 'word' && t.v === v;
  const text = list => list.map(t => t.kind === 'string' || t.kind === 'identifier' && !/^\w+$/.test(t.v) ? '?' : t.v).join(' ');
  const ranked = text(tokens.slice(0, 5)) === 'select * from ( select';
  const start = ranked ? 4 : 0;
  const words = tokens.slice(start).filter(t => t.kind === 'word').map(t => t.v);
  if (tokens[start + 1]?.v === 'distinct' || words.filter(w => w === 'select').length !== 1 ||
      words.some(w => ['union', 'except', 'intersect'].includes(w))) return;
  if (ranked && !/\) where place < = \d+ order by [\w ,]+$/.test(text(tokens))) return;
  const from = tokens.findIndex((t, i) => i > start && word(t, 'from'));
  if (from < 0) return;
  const end = tokens.findIndex((t,i) => i > from && t.kind === 'word' && ['where','group','having','order','limit'].includes(t.v));
  const source = text(tokens.slice(from + 1, end < 0 ? undefined : end));
  const accounts = source === 'coverage c left join txn t on t . tenant_id = c . tenant_id and t . account_slug = c . account_slug and t . posted_on between ? and ?';
  const business = source === 'txn t left join fin_entities e on e . tenant_id = t . tenant_id and e . entity_slug = t . entity and e . superseded_by_id is null';
  if (!accounts && !business && !/^txn(?: (?:as )?\w+)?$/.test(source)) return;

  const sums = new Set(), columns = new Set(), conditional = [];
  const starWidth = MONEY_TABLE_COLUMNS.txn.length + (accounts ? MONEY_TABLE_COLUMNS.coverage.length : business ? MONEY_TABLE_COLUMNS.fin_entities.length : 0);
  let depth = 0, first = start + 1, plain = true, width = 0;
  for (let i = first; i <= from; i++) {
    const token = tokens[i];
    if (token.kind === 'punctuation' && token.v === '(') depth++;
    if (token.kind === 'punctuation' && token.v === ')') depth--;
    if (i !== from && (depth || token.kind !== 'punctuation' || token.v !== ',')) continue;
    const field = tokens.slice(first, i);
    first = i + 1;
    if (word(field.at(-2), 'as')) field.splice(-2);
    else if (field.at(-2)?.v === ')' && ['word','identifier'].includes(field.at(-1)?.kind)) field.pop();
    const expression = text(field);
    width += field.at(-1)?.v === '*' ? starWidth : 1;
    if (width >= 100) return;
    const match = /^((?:coalesce|ifnull) \( )?sum \( (?:\w+ \. )?(income_minor|expense_minor)(?: \+ (?:\w+ \. )?(?:interest_expense_minor|sales_adjust_minor)(?: - (?:\w+ \. )?refund_minor)?)? \)( , 0 \))?(?: \/ 100\.0+)?$/.exec(expression);
    if (match && Boolean(match[1]) === Boolean(match[3])) sums.add(match[2]);
    // Reuse only a single literal comparison or date range. Never replay
    // functions, window expressions or a second, different measure's filter.
    const filtered = /^sum \( (income_minor|expense_minor) \) filter \( where .+ \)$/.exec(expression);
    const when = /^sum \( case when .+ then (income_minor|expense_minor) else 0 end \)$/.exec(expression);
    if (filtered || when) {
      const condition = filtered ? field.slice(7, -1) : field.slice(4, -6);
      if (/^\w+ (?:= \?|between \? and \?)$/.test(text(condition)) && condition.at(-1)?.kind === 'string')
        conditional.push({ column: (filtered || when)[1], where: condition.map(t => t.raw).join(' ') });
    }
    if (/^(?:\w+ \. )?(?:\w+|\*)$/.test(expression)) columns.add(field.at(-1).v);
    else plain = false;
  }
  let condition = '';
  if (!sums.size && conditional.length === 1) {
    sums.add(conditional[0].column);
    condition = ' AND (' + conditional[0].where + ')';
  }
  if (!sums.size && (!plain || accounts || business || ranked || words.includes('group'))) return;
  const fields = sums.size ? sums : columns;
  const income = fields.has('income_minor') || fields.has('*'), spending = fields.has('expense_minor') || fields.has('*');
  if (!income && !spending) return;
  const split = tokens[from].start - tokens[0].start;
  const prefix = accounts || business ? 't.' : '';
  const ids = sums.size ? 'group_concat(' + prefix + 'id) FILTER (WHERE (' + prefix + 'estimated OR ' + prefix + 'possible_transfer)' + condition + ')' : 'id';
  return { income, spending, sql: sql.slice(0, split) + ',' + ids + ' AS mq_move_ids ' + sql.slice(split) };
}

export function groupedWarnings(snapshot, decisions, projection, idLists) {
  const group = new Map();
  for (const [index, ids] of idLists.entries()) if (ids) for (const id of String(ids).split(',')) group.set(Number(id), index);
  if (!group.size) return;
  const risks = countedMoves(snapshot, decisions, r => group.has(r.id), projection.income, projection.spending);
  const amounts = groupMoves(snapshot, risks, r => JSON.stringify([group.get(r.id), r.currency]));
  const rows = idLists.map(() => []);
  for (const [key, values] of amounts) rows[JSON.parse(key)[0]].push(values);
  return risks.size ? { risks, lines: warningLines(rows) } : null;
}

export function monthlyMoves(snapshot, decisions, period) {
  const risks = countedMoves(snapshot, decisions, r => r.posted_on >= period.from && r.posted_on <= period.to, true, true);
  return groupMoves(snapshot, risks, r => JSON.stringify([r.posted_on.slice(0, 7), r.currency]));
}

export function moneyDepositParts({snapshot,decisions,period,accountSlugs,totals,unmatched=[]}) {
  const byId=new Map(decisions.map(d=>[d.id,d])),key=summaryKey,groups=new Map();
  const wanted=r=>cashCredit(r) && r.amount_minor>0 && !(accountSlugs && !accountSlugs.includes(r.account_slug)) &&
    r.posted_on>=period.from && r.posted_on<=period.to && byId.get(r.id)?.money_kind==='ordinary';
  const moved=possibleCredits(snapshot.rows,byId,snapshot.rows.filter(wanted));
  for(const r of snapshot.rows) {
    if(r.direction!=='inflow' || !(r.amount_minor>0) || accountSlugs && !accountSlugs.includes(r.account_slug) ||
        r.posted_on<period.from || r.posted_on>period.to)continue;
    const kind=byId.get(r.id)?.money_kind,parts=groups.get(key(r))||new Map();
    const part=kind==='ordinary' && !['card','loan','line_of_credit'].includes(r.account_kind) ? (moved.has(r.id) ? 'maybe_transfer' : 'received') : DEPOSIT_PARTS[kind] ? kind : 'other';
    parts.set(part,(parts.get(part)||0)+r.amount_minor);groups.set(key(r),parts);
  }
  return totals.map(row=>{
    const parts=groups.get(key(row))||new Map(),said=Object.keys(DEPOSIT_PARTS).filter(part=>parts.has(part));
    // Parts that do not add up to the total explain nothing.
    if([...parts.values()].reduce((sum,minor)=>sum+minor,0)!==row.cents)return null;
    const unclear = unmatched.some(r=>key(r)===key(row));
    return `${row.side??'unassigned'}: ${moneyText(row.cents,row.currency)} = `+said.map(part=>`${moneyText(parts.get(part),row.currency)} ${unclear && part==='own_transfer' ? 'marked as transfers' : DEPOSIT_PARTS[part]}`).join(' + ');
  }).filter(Boolean);
}

// Each movement once, in dollars: whole cents were read out as dollars, and both sides were named.
const MOVED = { own_transfer:'moved between own accounts',loan_proceeds:'of borrowed money',card_payment:'in card payments' };
function movedInDollars(groups,rows,unmatched) {
  const said=[];
  for(const currency of new Set(groups.map(g=>g.currency)))for(const kind of Object.keys(MOVED)) {
    const description=kind==='own_transfer' && unmatched.some(r=>r.currency===currency) ? 'marked as transfers' : MOVED[kind];
    const sides=groups.filter(g=>g.currency===currency && g.money_kind===kind);
    if(!sides.length)continue;
    // Never hide a different one-sided movement under the larger gross side.
    // Count repeated amounts separately, using all rows before display limits.
    if(sides.length===2) {
      const counts=new Map();
      for(const row of rows)if(row.currency===currency && row.money_kind===kind) {
        const amount=row.amount_minor;
        counts.set(amount,(counts.get(amount)||0)+(row.direction==='inflow'?1:-1));
      }
      const excess=[...counts.values()];
      if(excess.some(n=>n>0) && excess.some(n=>n<0)) {
        const labels=sides.map(g=>moneyText(Number(g.amount),currency));
        if(labels.every(Boolean))said.push(sides.map((g,i)=>labels[i]+(g.direction==='inflow'?' in':' out')).join(', ')+' '+description);
        continue;
      }
    }
    const text=moneyText(Math.max(...sides.map(g=>Number(g.amount))),currency);
    if(text)said.push(`${text} ${description}`);
  }
  return said.length ? `Not in income or spending: ${said.join('; ')}.` : null;
}

// The other half of such a movement can be unproved. It is still counted, so
// the line above must not read as if that money had been left out too.
function stillCounted(open) {
  const said=[...open].map(([key,minor])=>{const [direction,currency]=JSON.parse(key),text=moneyText(minor,currency);
    return text && `${text} in ${direction==='inflow'?'income':'spending'}`;}).filter(Boolean);
  return said.length ? ` Still counted, but may be the owner's own move or card payment: ${said.join('; ')}.` : '';
}

// Separate gross movement legs from operating income/spending. Both account
// legs remain auditable; never add them together as one economic payment.
export function moneyMovementExclusions({snapshot,decisions,period,accountSlugs,risks,filtered,unmatched=[]}, limit=20) {
  const byId=new Map(decisions.map(d=>[d.id,d])),groups=new Map(),rows=[],open=new Map();
  const unclear = new Set(unmatched.map(r=>r.id));
  for(const r of snapshot.rows) {
    const d=byId.get(r.id);
    if(accountSlugs && !accountSlugs.includes(r.account_slug) ||
        period && (r.posted_on<period.from || r.posted_on>period.to))continue;
    // A filtered sum must not inherit other payees' doubts from the
    // account-wide exclusion list. Summary notes retain the other side.
    if(risks?.has(r.id) || !filtered && d?.money_kind==='ordinary' && /^possible_(?:own_transfer|card_payment)/.test(d.estimate_reason||'')) {
      const side=JSON.stringify([r.direction,r.currency]);open.set(side,(open.get(side)||0)+r.amount_minor);
    }
    if(!['own_transfer','loan_proceeds','card_payment'].includes(d?.money_kind))continue;
    const why=unclear.has(r.id) ? 'The bank marked this deposit as a transfer. It was left out.'
      : d.money_kind==='card_payment' ? 'Card repayment excluded from income and spending; card purchases count as spending.'
      : d.money_kind==='loan_proceeds' || /\b(?:intercompany|inter[ -]entity) loan\b/i.test(r.description||'')
        ? 'Loan funding between owned accounts or entities excluded from income and spending.'
        : 'Movement between owned accounts or entities excluded from income and spending.';
    rows.push({txn_uid:r.txn_uid,posted_on:r.posted_on,account_slug:r.account_slug,account:r.account,
      direction:r.direction,currency:r.currency,amount:moneyText(r.amount_minor,r.currency),amount_minor:r.amount_minor,money_kind:d.money_kind,why,
      ...(d.estimated?{estimated:true,missing:d.estimate_reason}:{})});
    const key=JSON.stringify([d.money_kind,r.currency,r.direction]),g=groups.get(key)||
      {money_kind:d.money_kind,currency:r.currency,direction:r.direction,rows:0,amount:0n};
    g.rows++;g.amount+=BigInt(r.amount_minor);groups.set(key,g);
  }
  if(!rows.length)return undefined;
  rows.sort((a,b)=>a.posted_on.localeCompare(b.posted_on)||a.txn_uid.localeCompare(b.txn_uid));
  const moved=movedInDollars([...groups.values()],rows,unmatched),in_dollars=moved && moved+stillCounted(open);
  return {...(in_dollars && {in_dollars}),row_count:rows.length,truncated:rows.length>limit,
    note:'Transfers, loans and card repayments are separate from income and spending. Amounts are gross posting legs by direction; the two sides of a transfer or repayment are not additive.'+
      (rows.length>limit?' The supporting list is partial. Read ordered txn rows for these money_kind values in the same accounts and dates to see the rest.':''),
    amounts:[...groups.values()].map(({amount,...g})=>({...g,amount:moneyText(Number(amount),g.currency),amount_minor:Number.isSafeInteger(Number(amount))?Number(amount):amount.toString()})),
    rows:rows.slice(0,limit)};
}

// Which accounts a question covers, and whether it splits its figures by company or account. Its filters on account facts
// (company, name, digits, a join or list from fin_accounts) run once over a small list of the accounts, never over the postings.
// accountSlugs is null for any shape that is not one plain SELECT from txn: the caller then uses the scope it already has.
const ACCOUNT_FACTS = ['tenant_id','account_slug','account_identity','account','account_label','account_kind','entity','side','currency'];
const COMPANY_WORDS = ['entity','entity_slug','legal_name'], HOLDER_WORDS = [...COMPANY_WORDS,'display_label','account_slug','account_identity','account','account_label','label','mask'];
const CLAUSES = ['where','group','order','limit','having','window'];
export async function moneyQuestionAccounts({checked:{tokens,sql,references},snapshot,read,columns,scopedTable}) {
  const is=(t,words)=>Boolean(t) && !['string','punctuation'].includes(t.kind) && words.includes(t.v),mark=(t,v)=>t.kind==='punctuation' && t.v===v;
  const text=part=>part.length ? sql.slice(part[0].start-tokens[0].start,part.at(-1).end-tokens[0].start) : '';
  let depth=0;
  const top=tokens.map(t=>{if(mark(t,')'))depth--;const outer=depth===0;if(mark(t,'('))depth++;return outer;});
  const next=(start,words)=>{const i=tokens.findIndex((t,n)=>n>=start && top[n] && is(t,words));return i<0 ? tokens.length : i;};
  const unknown={accountSlugs:null,split:tokens.some(t=>is(t,COMPANY_WORDS))},from=next(0,['from']);
  if(!is(tokens[0],['select']) || !is(tokens[from+1],['txn']) || next(0,['union','except','intersect'])<tokens.length)return unknown;
  const where=next(from,CLAUSES),end=is(tokens[where],['where']) ? next(where+1,CLAUSES) : where,group=next(end,['group']);
  // A name inside COUNT, MIN, MAX or GROUP_CONCAT does not split a figure.
  const calls=[],list=tokens.slice(1,from).filter((t,n,all)=>{
    if(mark(t,'('))calls.push(is(all[n-1],['count','min','max','group_concat']));else if(mark(t,')'))calls.pop();
    return !calls.includes(true);
  });
  // Nor does a result name: "payer AS label" is no account. What the name stands for is in the list already.
  const names=new Set(list.filter((t,n)=>is(list[n-1],['as'])).map(t=>t.v)),holds=(t,n,all)=>is(t,HOLDER_WORDS) && !is(all[n-1],['as']);
  const split=(group<tokens.length || list.some(t=>is(t,['case','filter','iif','partition']))) &&
    (list.some(holds) || tokens.slice(group).some(t=>is(t,HOLDER_WORDS) && !names.has(t.v)));
  const unclear={accountSlugs:null,split:unknown.split || split},named=is(tokens[from+2],['as']) ? from+3 : from+2;
  const alias=named<where && !['string','punctuation'].includes(tokens[named].kind) && !is(tokens[named],['join','left','right','full','inner','cross','natural']) ? tokens[named].raw : 'txn';
  const parts=[[]];let between=false;
  for(let n=where+1;n<end;n++) {
    if(top[n] && is(tokens[n],['or']))return unclear;
    if(top[n] && is(tokens[n],['between']))between=true;
    else if(top[n] && is(tokens[n],['and']) && !between){parts.push([]);continue;}
    else if(top[n] && is(tokens[n],['and']))between=false;
    parts.at(-1).push(tokens[n]);
  }
  const posting=columns.filter(k=>!ACCOUNT_FACTS.includes(k)),kept=[];
  for(const part of parts.filter(p=>p.length)) {
    const inner=part.findIndex(t=>is(t,['select'])),outer=inner<0 ? part : part.slice(0,inner);
    // A part about dates, amounts or words of a posting says nothing about the accounts. A mixed part cannot be split.
    if(!outer.some(t=>is(t,posting)))kept.push(`(${text(part)})`);
    else if(outer.some(t=>is(t,[...HOLDER_WORDS,'side','account_kind'])))return unclear;
  }
  const kinds=new Map(snapshot.accounts.map(a=>[JSON.stringify([a.tenant_id,a.account_slug]),a.account_kind]));
  const accounts=snapshot.coverage.map(c=>({...Object.fromEntries(ACCOUNT_FACTS.map(k=>[k,c[k] ?? null])),account_kind:kinds.get(JSON.stringify([c.tenant_id,c.account_slug])) ?? null}));
  // Only the two short lists may stand beside it. A join with postings or documents would be read in full again.
  const lists=[...references].filter(name=>name!=='txn');
  if(lists.some(name=>!['fin_accounts','fin_entities'].includes(name)))return unclear;
  const tables=lists.map(name=>`,${name} AS (${scopedTable(name)})`).join('');
  try {
    const rows=await read(`WITH txn AS (SELECT ${columns.map(k=>`${ACCOUNT_FACTS.includes(k) ? `json_extract(value,'$.${k}')` : 'NULL'} AS ${k}`).join(',')} FROM json_each(?1))${tables}
SELECT DISTINCT ${alias}.account_slug AS account_slug ${text(tokens.slice(from,where))}${kept.length ? ` WHERE ${kept.join(' AND ')}` : ''}`,[JSON.stringify(accounts)]);
    return rows.length ? {accountSlugs:rows.map(r=>r.account_slug),split} : unclear;
  } catch { return unclear; }
}

/** True for a sentence of ownEntityMoveGaps. A reply that is cut for its size keeps these sentences. */
export const namesOwnEntityMove = why => /\b(?:a move|Smaller moves) between the owner's own (?:companies|accounts)\b/.test(why);

// A question about one entity, or a list by entity: say which money came from or went to another entity of the owner.
// The owner's whole picture needs no word about it: both halves are in it. Each move is said once.
export function ownEntityMoveGaps({snapshot,decisions,period,accountSlugs,byEntity}) {
  const byId=new Map(decisions.map(d=>[d.id,d])),groups=new Map();
  const entities=new Map((snapshot.entities||[]).map(e=>[JSON.stringify([e.tenant_id,e.entity_slug]),e]));
  const entity=(r,slug)=>entities.get(JSON.stringify([r.tenant_id,slug])),name=(r,slug)=>entity(r,slug)?.display_label?.trim() || entity(r,slug)?.legal_name || slug;
  const rows=snapshot.rows.filter(r=>(!accountSlugs || accountSlugs.includes(r.account_slug)) && (!period || r.posted_on>=period.from && r.posted_on<=period.to));
  const shown=new Set(rows.map(r=>r.id));
  for(const r of rows) {
    const d=byId.get(r.id),other=d?.between_entities;
    if(!other || !byEntity && (!accountSlugs || accountSlugs.includes(other.account_slug)) || r.direction==='inflow' && shown.has(other.id))continue;
    const key=JSON.stringify([r.tenant_id,r.entity,other.entity,r.direction,r.currency,Boolean(d.estimated)]),g=groups.get(key)||{r,other,likely:d.estimated,minor:0,days:[]};
    g.minor+=r.amount_minor;g.days.push(r.posted_on);groups.set(key,g);
  }
  const all=[...groups.values()].sort((a,b)=>b.minor-a.minor),rest=all.slice(8);
  return [...all.slice(0,8).map(({r,other,likely,minor,days})=>{
    const companies=[r.entity,other.entity].every(slug=>['business','property','investment'].includes(entity(r,slug)?.kind)),day=days.sort();
    return {code:'own_entity_move',
      why:`${name(r,r.entity)}: ${moneyText(minor,r.currency)} ${r.direction==='inflow'?'came in from':'went out to'} ${name(r,other.entity)} `+
        `${day[0]===day.at(-1)?`on ${day[0]}`:`from ${day[0]} through ${day.at(-1)}`}. It ${likely?'looks like':'is'} a move between the owner's own ${companies?'companies':'accounts'}, so it is not counted as income or spending.`,
      missing:companies ? 'Ask the owner what the money was for. If one company paid the other for rent, work or goods, it is income for the one and spending for the other.'
        : 'Ask the owner what the money was for before you call it income or spending.'};
  }),...(rest.length ? [{code:'own_entity_move',
    why:`Smaller moves between the owner's own companies or accounts are also not counted as income or spending (${rest.length} more such lines).`,
    missing:"Read the txn rows with movement_classification='own_transfer_between_entities' for these dates to see every one of them."}] : [])];
}
