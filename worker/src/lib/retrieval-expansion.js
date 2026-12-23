import { reliableDocumentTime } from './query-intent.js';

const HISTORY = /\b(?:history|historical|previous|prior|earlier|before|backups?|versions?|compare|changes?|changed)\b|\b(?:as of|during|in)\s+(?:19|20)\d{2}\b/i;
const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const MONTH = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi;
const NAMED_TIME = /\byesterday\b|\b\d{4}-\d{2}\b|\blast\s+(?:week|month|quarter|year)\b/i;
const FILE = /\.(?:md|txt|pdf|docx?|xlsx?|csv|pptx?)$/i;
// So many files of one series may lead. The next ones share the page, or two
// years of statements would hide the one mail that also answers the question.
const SERIES_LEAD = 4;
export function titleFamily(row) {
  const title = String(row?.title || '');
  if (!FILE.test(title) || /^(?:gmail|imap|email|calendar|zoom|imessage)$/i.test(row?.source_kind || '')) return null;
  // A .md note is one running state: its newest copy stands for the others. A
  // business file is not. The date or number in "Invoice 2026-11-01.pdf",
  // "eStmt_2026-10-31.pdf" or "invoice (1).pdf" names another bill, and many
  // vendors send "invoice.pdf". Hiding one of those answers with the wrong bill.
  const note = /\.md$/i.test(title);
  const copied = /^copy of\s+|\(\d+\)(?=\.[^.]+$)/i.test(title);
  const backup = /\(backup\b|\bBACKUP\s+\d{4}/i.test(title) || (note && copied);
  const plain = title.replace(/^copy of\s+/i, '')
    .replace(/\s*\(backup[^)]*\)/gi, '')
    .replace(/\s+BACKUP\s+\d{4}-\d{2}-\d{2}(?:-\d{4,6})?/gi, '')
    .replace(/\s*\(\d+\)(?=\.[^.]+$)/g, '');
  const normalized = plain
    .replace(/\s*[-_( ]*\d{4}-\d{2}-\d{2}\)?(?=\.[^.]+$)/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized.replace(FILE, '').trim()) return null;
  // Never merge one client's similarly titled file with another's, or merge
  // across source/folder boundaries. This is ranking only, never deletion.
  return { key: JSON.stringify([row.source, row.entity_slug, row.client, row.top_folder, normalized]), backup, note, copied,
    day: plain.match(/\d{4}-\d{2}-\d{2}(?=\)?\.[^.]+$)/)?.[0] || '', text: row.content_hash || row.text || row.doc_uid };
}

export function collapseTitleFamilies(rows, query) {
  if (HISTORY.test(String(query || ''))) return rows;
  const months = new Set((String(query || '').match(MONTH) || []).map(name =>
    String(MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1).padStart(2, '0')));
  const namedTime = months.size > 0 || NAMED_TIME.test(String(query || ''));
  const asked = family => months.has(family.day.slice(5, 7));
  const groups = new Map();
  for (const row of rows) {
    const family = titleFamily(row);
    if (!family) continue;
    const prior = groups.get(family.key);
    const time = reliableDocumentTime(row) ?? -Infinity;
    // The month in the question leads its series, otherwise the newest does. Two
    // vendors' "invoice.pdf" keep their rank; an untouched copy yields to its original.
    const better = prior && (family.note || family.day
      ? (asked(family) === asked(prior) ? time > prior.time : asked(family))
      : prior.copied && !family.copied && prior.text === family.text);
    if (!prior || (prior.backup && !family.backup) || (prior.backup === family.backup && better)) {
      groups.set(family.key, { ...family, row, time });
    }
  }
  // The same text under the same name and day is a copy, not another bill.
  const copyKey = family => [family.key, family.day, family.text].join('\n');
  const seen = new Set(), places = new Map(), canonical = [], waiting = [], backups = [];
  const place = (row, series) => {
    const taken = places.get(series) || 0;
    if (series && taken >= SERIES_LEAD) { waiting.push(row); return; }
    places.set(series, taken + 1);
    canonical.push(row, ...waiting.splice(0, 1));
  };
  for (const row of rows) {
    const family = titleFamily(row);
    if (!family) { place(row); continue; }
    const best = groups.get(family.key);
    if (!seen.has(family.key)) {
      seen.add(family.key).add(copyKey(best));
      if (best.backup) backups.push(best.row); else place(best.row, family.key + asked(best));
    }
    if ((family.note && !namedTime) || family.backup || seen.has(copyKey(family))) continue;
    seen.add(copyKey(family));
    place(row, family.key + asked(family));
  }
  return [...canonical, ...waiting, ...backups];
}

const DOMAINS = [
  // Candidate recall only. Existing scoped SQL and the money verifier still
  // decide whether a sales record answers this exact revenue question.
  { pattern: /\brevenue breakdown\b/i, terms: ['sales', 'gross', 'turnover'] },
  { pattern: /\bbloodwork\b/i, terms: ['labs', 'lab results', 'blood test', 'panel'] },
  { pattern: /\bp\s*&\s*l\b/i, terms: ['profit and loss', 'revenue', 'income', 'expenses'] },
  { pattern: /\bsales opportunities\b/i, terms: ['prospects', 'pipeline', 'proposal', 'install', 'deal'] },
];
export function domainExpansion(query) {
  return DOMAINS.filter(entry => entry.pattern.test(String(query))).flatMap(entry => entry.terms);
}

const NON_NAMES = new Set(('What When Where Which Who Whose Why How Show List Tell Find Give Please Current Latest All Owner Workspace Project History Bloodwork Sales Opportunities').toLowerCase().split(' '));
export function queryNames(query) {
  return [...new Set(String(query || '').match(/\b[A-Z][a-z]{3,}\b/g) || [])]
    .filter(word => !NON_NAMES.has(word.toLowerCase())).slice(0, 2);
}
export function oneEditApart(left, right) {
  const a = left.toLowerCase(), b = right.toLowerCase();
  if (a === b || Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length >= b.length) i++;
    if (b.length >= a.length) j++;
  }
  return edits + (i < a.length || j < b.length ? 1 : 0) === 1;
}
function metadataNames(row) {
  let meta = row?.authority_meta || row?.meta || {};
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
  const values = [row?.title, row?.client, meta.sender, meta.from, meta.attendees, meta.participants];
  return [...new Set(values.flatMap(value => (typeof value === 'string' ? value : JSON.stringify(value ?? ''))
    .match(/\b[A-Z][a-z]{3,}\b/g) || []))];
}
export function metadataNameVariant(name, rows) {
  const candidates = [...new Set(rows.flatMap(metadataNames))];
  if (candidates.some(candidate => candidate.toLowerCase() === name.toLowerCase())) return null;
  const variants = candidates.filter(candidate => oneEditApart(name, candidate));
  // Ambiguity is not identity. Do not silently choose one of several people.
  const distinct = [...new Map(variants.map(value => [value.toLowerCase(), value])).values()];
  return distinct.length === 1 ? { requested: name, matched: distinct[0], method: 'metadata_edit_distance_1' } : null;
}
export function containsName(row, name) {
  const words = `${row?.title || ''} ${row?.text || row?.snippet || ''} ${metadataNames(row).join(' ')}`.toLowerCase().match(/[a-z]+/g) || [];
  return words.includes(name.toLowerCase());
}
