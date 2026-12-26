// Money results carry whole cents. Read as dollars, such a number is a hundred
// times too big, and a chat that adds up a list by itself gets it wrong. So
// each reply also says its listed amounts as dollars, with what they add up
// to. The rows and their cents stay exactly as they are.
import { moneyMinorDigits, moneyText } from './money-format.js';
import { movementWarning } from './money-query-exclusions.js';
import { MONEY_TABLE_COLUMNS } from './money-query-columns.js';

const CENTS = /(?:^|_)(?:minor|cents)$/;
// Bank movements can be added up. Balances, targets and averages cannot.
const MOVEMENTS = new Set([...MONEY_TABLE_COLUMNS.txn, ...MONEY_TABLE_COLUMNS.coverage].filter(name => name === 'amount' || CENTS.test(name)));
// Neither can a value that a subquery puts on every row again.
const NOT_ADDED = ['min', 'max', 'avg', 'over', 'lag', 'lead', 'first_value', 'last_value', 'select'];
// These are sizes. Only the direction says whether money came in or went out.
const NO_SIGN = ['amount', 'amount_minor', 'uncertain_minor', 'cross_side_minor', 'duplicate_minor'];
// The database takes no deeper query either.
const DEEPEST = 100;

const TOKEN = /\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z_\u0080-\uffff][\w$\u0080-\uffff]*|[\s\S]/gi;
const squeeze = text => text.replace(/\s+/g, '').toLowerCase();
const word = (token, ...words) => token?.kind === 'word' && words.includes(token.v);
const mark = (token, ...marks) => token?.kind === 'mark' && marks.includes(token.v);

function tokensOf(sql) {
  const tokens = [];
  for (const { 0: raw, index } of sql.matchAll(TOKEN)) {
    if (/^(?:\s|--|\/\*)/.test(raw)) continue;
    const quoted = /^['"`[]/.test(raw);
    tokens.push({ v: (quoted ? raw.slice(1, -1) : raw).toLowerCase(), start: index, end: index + raw.length,
      kind: raw[0] === "'" ? 'text' : quoted ? 'name' : /^[a-z_\u0080-\uffff]/i.test(raw) ? 'word' : /^\.?\d/.test(raw) ? 'number' : 'mark' });
  }
  return tokens;
}
const named = token => token?.kind === 'word' || token?.kind === 'name';
function closing(tokens, open) {
  let depth = 0;
  for (let at = open; at < tokens.length; at++) {
    if (mark(tokens[at], '(')) depth++;
    if (mark(tokens[at], ')') && !--depth) return at;
  }
  return tokens.length;
}
function split(tokens) {
  const items = [[]];
  for (let at = 0; at < tokens.length; at++) {
    if (mark(tokens[at], ',')) { items.push([]); continue; }
    const end = mark(tokens[at], '(') ? closing(tokens, at) : at;
    items.at(-1).push(...tokens.slice(at, end + 1));
    at = end;
  }
  return items;
}

// Follows every named column of a query back to the ledger columns behind it.
// Whatever is not fully understood is not called an amount: a missing dollar
// text is safe, a wrong one is not.
function readSql(sql) {
  const tokens = tokensOf(sql), behind = new Map(), reads = new Set();
  let several = false, joined = false, unsure = false, steps = 0;
  const define = (name, parts) => behind.set(name, [...(behind.get(name) || []), ...parts]);
  const plain = tokens => tokens.length > 0 && tokens.every((token, index) => index % 2 ? mark(token, '.') : named(token)) && named(tokens.at(-1));

  // One SELECT in, its columns out. Each has one expression for every part of a UNION.
  function statement(tokens) {
    const lists = [], tables = []; let list = null, given = null, sources = false;
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at];
      if (word(token, 'select')) { list = []; lists.push(list); tables.push([]); continue; }
      if (word(token, 'from', 'where', 'group', 'having', 'window', 'order', 'limit', 'union', 'intersect', 'except')) { list = null; sources = token.v === 'from'; continue; }
      if (word(token, 'join') || sources && mark(token, ',')) joined = true;
      if (sources && named(token) && Object.hasOwn(MONEY_TABLE_COLUMNS, token.v)) tables.at(-1)?.push(token.v);
      if (mark(token, '(')) {
        const end = closing(tokens, at), inner = tokens.slice(at + 1, end), columns = statement(inner);
        // WITH a(x, y) AS (SELECT …) names the columns in front of the query.
        if (given) { given.forEach((name, index) => define(name, columns[index]?.parts ?? [[]])); given = null; }
        else if (!list && word(tokens[end + 1], 'as')) given = split(inner).map(([name]) => name?.v);
        list?.push(...tokens.slice(at, end + 1));
        at = end;
      } else list?.push(token);
    }
    if (!lists.length) return [];
    const branches = lists.map(list => split(word(list[0], 'distinct', 'all') ? list.slice(1) : list).map(column));
    for (const [index, columns] of branches.entries()) for (const table of tables[index]) for (const { name, tokens } of columns)
      for (const read of name === '*' ? MONEY_TABLE_COLUMNS[table] : tokens.filter(named).map(token => token.v)) if (read !== name || plain(tokens)) reads.add(read);
    if (branches.length > 1) {
      several = true;
      if (branches.some(branch => branch.length !== branches[0].length || branch.some(({ name }) => name === '*'))) unsure = true;
    }
    const columns = branches[0].map(({ name }, index) => ({ name, parts: branches.map(branch => branch[index]?.tokens ?? []) }));
    for (const { name, parts } of columns) define(name, parts);
    return columns;
  }
  function column(tokens) {
    const last = tokens.at(-1), before = tokens.at(-2);
    if (!last) return { name: '', tokens };
    if (mark(last, '*') && (!before || mark(before, '.'))) return { name: '*', tokens };
    if (word(before, 'as')) return { name: last.v, tokens: tokens.slice(0, -2) };
    if (plain(tokens)) return { name: last.v, tokens };
    if (named(last) && before && (before.kind !== 'mark' || mark(before, ')')) && !word(last, 'end', 'null', 'isnull', 'notnull')) return { name: last.v, tokens: tokens.slice(0, -1) };
    return { name: squeeze(sql.slice(tokens[0].start, last.end)), tokens };
  }

  const both = (one, other) => one === 'nothing' ? other : other === 'nothing' || one === other ? one : null;
  const together = (parts, trace) => parts.map(part => amount(part, trace)).reduce(both, 'nothing');
  // 'cents', 'dollars', 'nothing' for 0 and NULL, '#100.0' for a number, or null when it is not surely an amount.
  function amount(tokens, trace) {
    let at = 0;
    if (++steps > 5000) return null;
    const group = () => { const end = closing(tokens, at), inner = tokens.slice(at + 1, end); at = end + 1; return inner; };
    // Follow the sign down to each unsigned movement. An outer ABS removes
    // the sign of a net, unlike ABS on a single branch inside the CASE.
    const signed = read => {
      const prior = trace;
      if (mark(tokens[at++], '-') && !trace.absolute) trace = { ...trace, sign: -trace.sign };
      const unit = read();
      const multiplier = trace !== prior && /^#1(?:\.0*)?$/.test(unit);
      trace = prior;
      return multiplier ? '#-1' : unit;
    };
    const sum = () => { let unit = product(); while (mark(tokens[at], '+', '-')) unit = both(unit, signed(product)); return unit; };
    const product = () => {
      const prior = trace;
      trace = { ...trace, signs: new Set() };
      let unit = part(), sign = 1;
      while (mark(tokens[at], '*', '/')) {
        const divided = tokens[at++].v === '/', by = part(), one = /^#1(?:\.0*)?$/;
        if (!divided && (unit === '#-1' || by === '#-1')) {
          sign = -sign;
          unit = unit === '#-1' ? by : unit;
          continue;
        }
        // Dividing by 100 without a point drops the cents, so only 100.0 gives dollars.
        unit = divided ? unit === 'cents' && /^#100\.0*$/.test(by) ? 'dollars' : null : one.test(by) ? unit : one.test(unit) ? by : null;
      }
      for (const side of trace.signs) prior.signs.add(side * sign);
      trace = prior;
      return unit;
    };
    const cases = () => {
      const start = at, results = [];
      let from = null, nested = 0, condition, subject, side = 0, otherwise = 0, count = 0;
      for (; at < tokens.length; at++) {
        if (mark(tokens[at], '(')) at = closing(tokens, at);
        else if (word(tokens[at], 'case')) nested++;
        else if (nested) nested -= word(tokens[at], 'end') ? 1 : 0;
        else if (word(tokens[at], 'when', 'then', 'else', 'end')) {
          if (from !== null) results.push(amount(tokens.slice(from, at), side ? { ...trace, side } : trace));
          if (word(tokens[at], 'when')) {
            subject ??= tokens.slice(start, at);
            condition = at + 1;
            count++;
          } else if (word(tokens[at], 'then')) {
            const test = tokens.slice(condition, at);
            const predicate = subject?.length ? [...subject, { kind: 'mark', v: '=' }, ...test] : test;
            side = required(predicate);
            otherwise = count === 1 ? -sideOf(predicate) : 0;
          } else if (word(tokens[at], 'else')) side = otherwise;
          else { at++; return results.reduce(both, 'nothing'); }
          from = word(tokens[at], 'then', 'else') ? at + 1 : null;
        }
      }
      return null;
    };
    const called = name => {
      const items = split(group()).map(item => word(item[0], 'distinct') ? item.slice(1) : item), [first, second] = items;
      trace.functions.add(name);
      let inner = name === 'abs' ? { ...trace, absolute: true } : trace;
      while (word(tokens[at], 'filter', 'over')) {
        if (word(tokens[at++], 'over')) trace.functions.add('over');
        if (!mark(tokens[at], '(')) { at++; continue; }
        const clause = group(), side = word(clause[0], 'where') && required(clause.slice(1));
        if (side) inner = { ...inner, side };
      }
      if (['sum', 'total', 'avg', 'abs', 'nullif', 'lag', 'lead', 'first_value', 'last_value'].includes(name)) return amount(first, inner);
      if (['min', 'max', 'coalesce', 'ifnull'].includes(name)) return together(items, trace);
      if (name === 'iif') {
        const side = sideOf(first);
        return side && items.length === 3 ? both(amount(second, { ...trace, side }), amount(items[2], { ...trace, side: -side })) : together(items.slice(1), trace);
      }
      if (name === 'round') {
        const unit = amount(first, trace);
        return unit === 'dollars' && !(second?.length === 1 && Number(second[0].v) >= 2) ? null : unit;
      }
      if (name === 'cast' && word(first.at(-2), 'as')) {
        const unit = amount(first.slice(0, -2), trace);
        return word(first.at(-1), 'real', 'numeric', 'float', 'double') || unit === 'cents' && word(first.at(-1), 'integer', 'int', 'bigint') ? unit : null;
      }
      return null;
    };
    const part = () => {
      const token = tokens[at];
      if (mark(token, '(')) {
        const inner = group();
        if (!word(inner[0], 'select', 'with')) return amount(inner, trace);
        trace.functions.add('select');
        return together(statement(inner)[0]?.parts ?? [[]], trace);
      }
      if (mark(token, '-', '+')) return signed(part);
      at++;
      if (token?.kind === 'number') return Number(token.v) === 0 ? 'nothing' : '#' + token.v;
      if (word(token, 'null')) return 'nothing';
      if (word(token, 'case')) return cases();
      if (!named(token)) return null;
      if (mark(tokens[at], '(')) return called(token.v);
      while (mark(tokens[at], '.')) at += 2;
      return follow(tokens[at - 1]?.v, trace);
    };
    const unit = sum();
    return at >= tokens.length ? unit : null;
  }
  function follow(name, trace) {
    const parts = (behind.get(name) || []).filter(tokens => !(plain(tokens) && tokens.at(-1).v === name));
    const ledger = name === 'amount' ? 'dollars' : CENTS.test(name) ? 'cents' : null;
    if (trace.open.size > DEEPEST) return null;
    if (parts.length && !trace.open.has(name)) {
      trace.open.add(name);
      const unit = together(parts, trace);
      trace.open.delete(name);
      // The query gives the name of a ledger column to something else and reads that column too.
      return ledger && reads.has(name) && unit !== ledger ? null : unit;
    }
    if (!ledger) return parts.length ? 'nothing' : null;
    trace.columns.add(name);
    if (NO_SIGN.includes(name)) trace.signs.add(trace.side * trace.sign);
    return ledger;
  }

  const everything = name => {
    const names = new Set([name]), found = [];
    for (const one of names) for (const token of (behind.get(one) || []).flat()) { found.push(token); if (named(token)) names.add(token.v); }
    return found;
  };

  // True when every row of a statement is on one side: a condition that each row must meet says so, here or in the one list it reads.
  const oneSided = new Map();
  const direction = name => {
    const parts = behind.get(name) || [];
    return (name === 'direction' || parts.length > 0) && parts.every(p => plain(p) && p.at(-1).v === 'direction') &&
      (behind.get('direction') || []).every(p => plain(p) && p.at(-1).v === 'direction');
  };
  function oneSide(tokens) {
    let clause = null, cases = 0;
    const source = [], where = [], groups = [], having = [];
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at], end = mark(token, '(') ? closing(tokens, at) : at;
      if (word(token, 'case')) cases++; else if (cases && word(token, 'end')) cases--;
      if (!clause && end > at && word(tokens[at - 1], 'as')) {
        const columns = mark(tokens[at - 2], ')') ? tokens.findLastIndex((t, i) => i < at - 2 && mark(t, '(')) : at - 1;
        oneSided.set(tokens[columns - 1]?.v, oneSide(tokens.slice(at + 1, end)));
      }
      if (!cases && word(token, 'select', 'from', 'where', 'group', 'having', 'window', 'order', 'limit', 'union', 'intersect', 'except')) clause = token.v;
      else if (clause === 'from') source.push(...tokens.slice(at, end + 1));
      else if (clause === 'group') groups.push(...tokens.slice(at, end + 1));
      else if (clause === 'having') having.push(...tokens.slice(at, end + 1));
      else if (clause === 'where') where.push(...tokens.slice(at, end + 1));
      at = end;
    }
    if (having.length && split(groups.slice(1)).some(g => plain(g) && direction(g.at(-1).v)) && required(having)) return true;
    return required(where) || (mark(source[0], '(') ? oneSide(source.slice(1, closing(source, 0))) : Boolean(oneSided.get(source[0]?.v)));
  }
  // Every OR arm needs the same mandatory side. A scalar subquery
  // can restrict its own rows, never the WHERE that contains it.
  function required(tokens) {
    if (!tokens.length || word(tokens[0], 'select', 'with')) return 0;
    let start = 0, cases = 0, side = 0, common;
    for (let at = 0; at <= tokens.length; at++) {
      const t = tokens[at];
      if (mark(t, '(')) { at = closing(tokens, at); continue; }
      if (word(t, 'case')) cases++; else if (cases && word(t, 'end')) cases--;
      if (t && (cases || !word(t, 'or', 'and'))) continue;
      const term = tokens.slice(start, at);
      side ||= mark(term[0], '(') && closing(term, 0) === term.length - 1 ? required(term.slice(1,-1)) : sideOf(term);
      if (!word(t, 'and')) {
        if (!side || common && common !== side) return 0;
        common = side;
        side = 0;
      }
      start = at + 1;
    }
    return common || 0;
  }
  // Only an exact test can prove the ELSE branch too. +1 means in, -1 out.
  function sideOf(term) {
    if (word(term[0], 'not')) return -sideOf(term.slice(1));
    if (mark(term[0], '(') && closing(term, 0) === term.length - 1) return sideOf(term.slice(1, -1));
    const nocase = word(term.at(-2), 'collate') && word(term.at(-1), 'nocase');
    if (nocase) term = term.slice(0, -2);
    if (term[0]?.kind === 'text' && mark(term[1], '=')) term = [...term.slice(2), term[1], term[0]];
    const wrapped = word(term[0], 'lower', 'upper', 'cast') || mark(term[0], '(');
    const open = mark(term[0], '(') ? 0 : 1, end = wrapped ? closing(term, open) : mark(term[1], '.') ? 2 : 0;
    let column = wrapped ? term.slice(open + 1, end) : term.slice(0, end + 1);
    if (word(term[0], 'cast') && word(column.at(-2), 'as') && word(column.at(-1), 'text')) column = column.slice(0, -2);
    if (!plain(column) || !direction(column.at(-1).v)) return 0;
    const rest = term.slice(end + 1);
    const value = rest.find(t => t.kind === 'text');
    if (!value || !['inflow', 'outflow'].includes(value.v)) return 0;
    const raw = sql.slice(value.start + 1, value.end - 1);
    if (!nocase && raw !== (word(term[0], 'upper') ? value.v.toUpperCase() : value.v)) return 0;
    const op = rest.map(t => t === value ? '?' : t.kind === 'word' || t.kind === 'mark' ? t.v : '#').join('');
    const side = value.v === 'inflow' ? 1 : -1;
    return ['=?', '==?', 'is?', 'in(?)'].includes(op) ? side : ['<>?', '!=?', 'isnot?', 'notin(?)'].includes(op) ? -side : 0;
  }

  let depth = 0;
  if (mark(tokens.at(-1), ';')) tokens.pop();
  if (tokens.every(token => (depth += mark(token, '(') - mark(token, ')')) <= DEEPEST)) statement(tokens);
  else unsure = true;
  const whole = !unsure && oneSide(tokens);
  return {
    several, joined, direction,
    directed: signs => whole || signs.size === 1 && !signs.has(0),
    column(key) {
      const name = squeeze(key), trace = { columns: new Set(), functions: new Set(), open: new Set(), signs: new Set(), side: 0, sign: 1 };
      const unit = unsure ? null : follow(name, trace);
      if (unit === 'cents' || unit === 'dollars') return { unit, ...trace };
      // The guide's names say cents. A count or a number already divided by 100 is none.
      const doubtful = everything(name).some(token => word(token, 'count') || token.kind === 'number' && /^(?:100|0?\.01)/.test(token.v));
      return CENTS.test(name) && !doubtful ? { unit: 'cents', functions: new Set(['over']), columns: new Set() } : null;
    },
  };
}

const LABELS = ['month', 'week', 'quarter', 'year', 'posted_on', 'paid_on', 'date', 'day', 'payee', 'payer', 'vendor', 'party', 'category', 'money_kind',
  'direction', 'side', 'entity', 'account', 'description', 'account_label', 'account_slug'];
const NOT_A_LABEL = /^(?:currency|tenant_id|id|.*_id|.*_uid|.*_ref|.*_state|.*_basis)$/;
const shown = key => key.replace(/_?(?:minor|cents)$/i, '') || 'amount';

function readColumns(rows, sql) {
  const keys = Object.keys(rows[0] ?? {}), query = readSql(sql), amounts = [];
  for (const key of keys) {
    const found = query.column(key), values = rows.map(row => row[key]).filter(value => value !== null && value !== undefined);
    if (!found || values.some(value => typeof value !== 'number')) continue;
    // Cents are whole. Only an average or a division makes part of a cent.
    if (found.unit === 'cents' && !found.functions.has('avg') && values.some(value => !Number.isInteger(value))) continue;
    const name = shown(key), twin = amounts.findIndex(amount => amount.name === name && amount.unit !== found.unit);
    // amount and amount_minor say the same money. The cents are the exact ones.
    if (twin >= 0) { if (found.unit === 'cents') amounts[twin] = { ...found, key, name }; continue; }
    amounts.push({ ...found, key, name: amounts.some(amount => amount.name === name) || name !== key && keys.includes(name) && !query.column(name) ? key : name });
  }
  const taken = new Set(amounts.flatMap(({ key, name }) => [key, name]));
  const differs = key => rows.length < 2 || rows.some(row => row[key] !== rows[0][key]);
  const text = key => rows.some(row => typeof row[key] === 'string' || LABELS.includes(key) && Number.isInteger(row[key]));
  const usable = keys.filter(key => !taken.has(key) && !NOT_A_LABEL.test(key) && text(key) && differs(key));
  const rank = key => (LABELS.indexOf(key) + 1 || LABELS.length + 1);
  const labels = [...usable].sort((a, b) => rank(a) - rank(b)).slice(0, 3);
  return { amounts, query, labels: usable.filter(key => labels.includes(key)) };
}

const minor = ({ key, unit }, row, currency) => typeof row[key] !== 'number' ? null
  : Math.round(unit === 'dollars' ? row[key] * 10 ** moneyMinorDigits(currency) : row[key]);
const DIRECTIONS = new Map([['inflow', 'money in'], ['outflow', 'money out']]);
// A payee is text from a bank file: one short line, always behind the amount.
const label = value => value === null || value === undefined ? '' : (DIRECTIONS.get(value) ?? String(value).replace(/\s+/g, ' ').trim()).replace(/^(.{39}).{2,}$/u, '$1…');
function totalWarning(moves, currency) {
  if (!moves.length) return null;
  const sum = kind => moves.reduce((n, move) => n + (move[kind] || 0), 0);
  return movementWarning({ currency, income: sum('income'), transfer: sum('transfer'), card: sum('card') });
}
const piped = parts => parts.filter(Boolean).join(' | ');
const grouped = (rows, ...names) => {
  const groups = new Map();
  for (const row of rows) {
    const key = JSON.stringify(names.map(name => row[name]));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return [...groups.values()];
};

/** Returns a function that puts in_dollars on a reply, for the rows this reply lists. */
export function inDollars(input, sql) {
  const text = sql ?? input.certificate?.query?.sql ?? (input.preset === 'tax_payments' ? "SELECT amount_minor FROM txn WHERE direction='outflow'" : '');
  if (!input.rows?.length || ['balances', 'year_coverage'].includes(input.preset)) return reply => reply;
  const { amounts, query, labels } = readColumns(input.rows, text);
  if (!amounts.length) return reply => reply;
  // An isolated comparison does not establish the unit of a whole
  // aggregate. Accept only a direct, mandatory filter on one table.
  const only = new Set();
  const tokens = tokensOf(text);
  const rawBank = tokens.some((token, i) => named(token) && token.v === 'fin_transactions' && word(tokens[i - 1], 'from', 'join'));
  const where = tokens.findIndex(t => word(t, 'where'));
  const [column, equals, unit, end] = tokens.slice(where + 1);
  if (where > 0 && word(column, 'currency') && mark(equals, '=') &&
      unit?.kind === 'text' && /^[a-z]{3}$/.test(unit.v) &&
      (!end || word(end, 'and', 'group', 'order', 'limit') || mark(end, ';')) &&
      tokens.filter(t => word(t, 'select')).length === 1 &&
      !tokens.some(t => word(t, 'or', 'join', 'union', 'except', 'intersect', 'with')) &&
      word(tokens[where - 2], 'from')) only.add(unit.v.toUpperCase());
  if (!only.size) for (const { currency } of input.evidence?.accounts ?? []) only.add(currency);
  const currencyOf = row => 'currency' in row ? row.currency : only.size === 1 ? [...only][0] : null;
  const written = (list, value, currency) => list.map(amount => [amount.name, moneyText(value(amount), currency)]).filter(([, said]) => said !== null)
    .map(([name, said]) => amounts.length > 1 ? `${name} ${said}` : said).join(', ');
  const known = new WeakMap();
  const line = row => {
    if (!known.has(row)) known.set(row, piped([written(amounts, amount => minor(amount, row, currencyOf(row)), currencyOf(row)) ||
      (amounts.some(({ key }) => typeof row[key] === 'number') ? 'currency not known' : 'no amount'), ...labels.map(key => label(row[key]))]));
    return known.get(row);
  };
  const added = amounts.filter(({ columns, functions }) => columns.size && [...columns].every(name => MOVEMENTS.has(name)) && !NOT_ADDED.some(name => functions.has(name)));
  const sizes = added.some(({ columns }) => NO_SIGN.some(name => columns.has(name)));
  const sideKey = Object.keys(input.rows[0]).find(key => query.direction(key.toLowerCase()) && input.rows.every(row => DIRECTIONS.has(row[key])));
  const split = sizes && Boolean(sideKey);
  const several = new Set(input.rows.map(row => row.tenant_id)).size > 1;
  const risks = new WeakMap();
  const total = (rows, side) => {
    const [first] = rows, currency = currencyOf(first);
    const sum = amount => rows.map(row => minor(amount, row, currency)).reduce((so_far, value) => value === null ? so_far : so_far + value, null);
    const said = rows.length > 1 && written(added, sum, currency);
    const note = said && totalWarning(rows.flatMap(row => risks.get(row) || []).filter(move => move.currency === currency), currency);
    return said ? [[piped([said, several && label(first.tenant_id), split && label(first[sideKey]), side && label(first.side ?? 'unassigned'), `${rows.length} rows`]), note].filter(Boolean).join('. ')] : [];
  };
  // One line for each kind of money, then one for each side when business and personal are both in it.
  const totals = rows => grouped(rows, 'tenant_id', 'currency', sideKey ?? 'direction').flatMap(kind => {
    const sides = grouped(kind, 'side');
    return [...total(kind), ...(sides.length > 1 ? sides.flatMap(side => total(side, true)) : [])];
  });
  return reply => {
    if (!reply.rows?.length) return reply;
    const part = reply.truncated || reply.page?.offset > 0 || Boolean(reply.page?.more);
    const list = reply.rows.length > 1 && added.length > 0, unsure = !split && added.some(({ signs, columns }) => NO_SIGN.some(name => columns.has(name)) && !query.directed(signs));
    if (reply.possible_moves_minor) reply.rows.forEach((row, i) => risks.set(row, reply.possible_moves_minor[i]));
    const sums = list && !part && !unsure && !query.several && !query.joined ? totals(reply.rows) : [];
    // A raw read has no transfer pairing. Only describe credits on this page.
    const transfer = rawBank && reply.rows.some(row => row.direction === 'inflow' &&
      row.amount_minor > 0 && /^TRANSFER_IN(?:_|$)/i.test(row.category));
    // A cut list and a single bank row lack the direction too: a rent the owner paid was read as a deposit.
    const untold = unsure && (list || added.every(({ functions }) => !functions.size)) ? ' Money in and money out are not told apart here. Add direction to the query.' : '';
    const note = 'One line for each row, the amount first, already in dollars.' + (input.rows.some(row => !currencyOf(row)) ? ' The currency is not known for all of them. Add currency to the query.' + untold
      : list && part ? ' This is not the whole list, so nothing is added up. For a total, use SUM in SQL.' + untold
        : list && query.joined ? ' A joined list can say a row twice, so nothing is added up. For a total, use SUM in SQL.' + untold
          : list && unsure ? ' Money in and money out are not told apart here, so nothing is added up. Add direction to the query.'
            : sums.length ? ' totals adds up only these rows.' : untold) +
      (transfer ? ' A transfer label alone does not show who sent the deposit or whether it was income.' : '');
    return { in_dollars: { rows: reply.rows.map((row, i) =>
      [line(row), reply.possible_overstatement?.[i]].filter(Boolean).join('. ')), ...(sums.length && { totals: sums }),
      ...Object.fromEntries(['excluded', 'adjacent_january_candidates'].filter(name => reply[name]?.length).map(name => [name, reply[name].map(line)])),
      ...(reply.groups?.length && { groups: reply.groups.map(({ payee, count, currency, subtotal_minor }) => piped([moneyText(Number(subtotal_minor), currency), label(payee), `${count} rows`])) }),
      ...(reply.example && { example: moneyText(reply.example.cents, reply.example.currency) }), note }, ...reply };
  };
}

/** The month totals of the overview as dollars, and what the listed months add up to. */
export function monthsInDollars(months) {
  const rows = months.flatMap(({ month, from, through, totals }) => totals.filter(total => total.row_count > 0)
    .map(total => ({ month: from ? `${month} (${from} through ${through})` : month, ...total })));
  if (!rows.length) return null;
  const written = list => [['money in', 'money_in'], ['money out', 'money_out'], ['income', 'income'], ['spending', 'expense']]
    .map(([name, field]) => [name, list.map(row => row[field + '_minor'])]).filter(([, values]) => values.every(Number.isSafeInteger))
    .map(([name, values]) => `${name} ${moneyText(values.reduce((sum, value) => sum + value, 0), list[0].currency)}`).join(', ');
  const currencies = list => grouped(list, 'currency').map(group => {
    const note = totalWarning(group.map(row => row.possible_moves).filter(Boolean), group[0].currency);
    return [written(group), note].filter(Boolean).join('. ');
  }).join('; '), listed = grouped(rows, 'month');
  return { months: Object.fromEntries(listed.map(list => [list[0].month, currencies(list)])),
    ...(listed.length > 1 && { total: { [`${listed[0][0].month} through ${listed.at(-1)[0].month}`]: currencies(rows) } }),
    note: 'Already in dollars. The fields named *_minor are whole cents: 123456 is $1,234.56. A month without any rows is not listed.' };
}
