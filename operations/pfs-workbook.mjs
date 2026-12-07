import { readFileSync } from 'node:fs';
import * as XLSX from '@e965/xlsx';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { runSavedReport } from '../worker/src/lib/saved-reports.js';
import { ownerOutputText } from '../worker/src/lib/owner-evidence.js';

export const PFS_LAYOUT = JSON.parse(readFileSync(new URL('../templates/reports/pfs-layout.json', import.meta.url), 'utf8'));
const fields = PFS_LAYOUT.fields;
const missing = reason => ({ amount_minor: null, status: 'not yet provided', missing: [reason], sources: [], lineage: [] });
const clean = value => ownerOutputText(String(value ?? ''));
const escape = value => clean(value).replace(/[&<>|\\`\[\]*_]/g, c => `&#${c.charCodeAt(0)};`).replace(/[\r\n]+/g, ' ');
const money = minor => {
  const n = BigInt(minor), digits = String(n < 0n ? -n : n).padStart(3, '0');
  return `${n < 0n ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};
const excelMinor = n => n <= 999999999999999n && n >= -999999999999999n && BigInt(Math.round(Number(money(n)) * 100)) === n;
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const sourceKey = s => s.kind === 'money' ? JSON.stringify(['money', s.entity, s.account_slug, s.measure, s.through]) :
  JSON.stringify(['document', s.id, s.revision, s.quote, s.as_of]);
const span = (page, column, start, end, step = 1) => Array.from({ length: Math.floor((end - start) / step) + 1 }, (_, i) => `PAGE ${page}!${column}${start + step * i}`);
const groups = {
  'PAGE 2!V11': ['H', 'J', 'T', 'V'].flatMap(c => span(2, c, 7, 10)),
  'PAGE 2!I22': span(2, 'I', 15, 21), 'PAGE 2!L22': span(2, 'L', 15, 21), 'PAGE 2!N22': span(2, 'N', 15, 21),
  'PAGE 2!V41': span(2, 'V', 26, 40), 'PAGE 2!T53': span(2, 'T', 45, 52),
  'PAGE 2!J65': span(2, 'J', 58, 64), 'PAGE 2!L65': span(2, 'L', 58, 64),
  'PAGE 3!O23': span(3, 'O', 7, 21, 2), 'PAGE 3!P23': span(3, 'P', 7, 21, 2),
  'PAGE 3!O40': span(3, 'O', 27, 39), 'PAGE 3!P40': span(3, 'P', 27, 39),
  'PAGE 3!P50': span(3, 'P', 45, 49), 'PAGE 3!I61': span(3, 'I', 54, 60),
};
const links = {
  'PAGE 1!G46': 'PAGE 2!V11', 'PAGE 1!G47': 'PAGE 2!L22', 'PAGE 1!G49': 'PAGE 2!V41',
  'PAGE 1!G50': 'PAGE 2!T53', 'PAGE 1!G54': 'PAGE 2!J65', 'PAGE 1!G55': 'PAGE 3!O23',
  'PAGE 1!G56': 'PAGE 3!Q40', 'PAGE 1!G57': 'PAGE 3!P50', 'PAGE 1!O46': 'PAGE 3!I61',
  'PAGE 1!O47': 'PAGE 2!N22', 'PAGE 1!O53': 'PAGE 2!L65', 'PAGE 1!O54': 'PAGE 3!P23', 'PAGE 1!O55': 'PAGE 3!R40',
};
const withheld = new Set(['PAGE 1!G62', 'PAGE 1!O58', 'PAGE 1!O60', 'PAGE 1!O62']);
// The bundled community XLSX writer does not serialize font/alignment objects.
// Add a small generic OOXML style table after serialization, without copying
// any source-workbook metadata, formulas or identity-bearing XML.
function styleWorkbook(buffer) {
  const zip = unzipSync(buffer);
  zip['xl/styles.xml'] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="9"/><name val="Arial"/></font><font><b/><sz val="10"/><name val="Arial"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE4EAF2"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
  for (let i = 0; i < PFS_LAYOUT.pages.length + 1; i++) {
    const path = `xl/worksheets/sheet${i + 1}.xml`, page = PFS_LAYOUT.pages[i];
    let xml = strFromU8(zip[path]);
    xml = xml.replace(/<c\b([^>]*?)>/g, (_, attrs) => {
      const a = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1], label = page?.labels[a];
      const header = /^(?:Schedule|ASSETS|LIABILITIES|SOURCE OF|CONTINGENT|REPRESENTATIONS)/i.test(label || '');
      const wrapped = page ? page.label_wrap[a] === true : true;
      const style = /\bt="(?:s|str|inlineStr)"/.test(attrs) ? (wrapped ? (header ? 4 : 3) : (header ? 2 : 0)) : 1;
      return `<c${attrs.replace(/\s+s="\d+"/g, '')} s="${style}">`;
    });
    if (page) xml = xml.replace(/(?=<(?:ignoredErrors|drawing|legacyDrawing)\b|<\/worksheet>)/,
      `<pageMargins left="0.25" right="0.25" top="0.3" bottom="0.3" header="0.15" footer="0.15"/><pageSetup paperSize="${page.page_setup.paperSize}" orientation="${page.page_setup.orientation}" fitToWidth="1" fitToHeight="1"/>`);
    zip[path] = strToU8(xml);
  }
  return Buffer.from(zipSync(zip, { level: 6, mtime: new Date('1980-01-02T12:00:00Z') }));
}
function permitsMoney(key, source) {
  const [page, cell] = key.split('!'), { c, r: index } = XLSX.utils.decode_cell(cell), r = index + 1;
  if (page === 'PAGE 4' || (page === 'PAGE 2' && c === 17) ||
      (page === 'PAGE 3' && r >= 54 && c !== 8)) return false;
  const liability = page === 'PAGE 1' ? c === 14 : page === 'PAGE 2' ? (c === 13 && r <= 21) || (c === 11 && r >= 58) : c === 15 || (c === 8 && r >= 54);
  return source.balance_role === (liability ? 'liability' : 'asset');
}

// Local exports are presentation of tool evidence, never an authority upgrade.
// No model-generated amount or copied workbook formula enters a live calculation.
export function renderPfsEvidence(input = {}) {
  const historic = input.mode === 'historical_balance_replay';
  const asOf = validDay(input.as_of) ? input.as_of : null;
  const entities = Array.isArray(input.entity_filter) ? input.entity_filter : [];
  const cells = Object.fromEntries(Object.keys(fields).map(key => [key, missing(`need dated evidence for ${fields[key].section}, ${key}`)]));
  const selected = new Set();
  for (const report of input.reports || []) for (const line of report.lines || []) {
    const key = input.mapping?.[line.id];
    if (!fields[key]) continue;
    // Duplicate mappings must not let a later line overwrite an earlier read.
    if (selected.has(key)) { cells[key] = missing('need one unambiguous evidence mapping'); continue; }
    selected.add(key);
    const sources = Array.isArray(line.sources) ? line.sources : [];
    const isMoney = sources.length === 1 && sources[0].kind === 'money' && sources[0].measure === 'balance' &&
      sources[0].from === asOf && sources[0].through === asOf && entities.includes(sources[0].entity);
    const isQuote = sources.length === 1 && sources[0].kind === 'document' && sources[0].as_of === asOf &&
      typeof sources[0].revision === 'string' && /^[a-f0-9]{64}$/.test(sources[0].revision) && typeof sources[0].quote === 'string';
    if (!asOf || report.as_of !== asOf || line.currency !== 'USD' ||
      typeof line.amount_minor !== 'string' || !/^-?\d+$/.test(line.amount_minor) || !(isMoney || isQuote) ||
      fields[key].kind === 'income') {
      cells[key] = missing(fields[key].kind === 'income' ? 'income is not yet provided; this is a balance-only report' :
        'need one readable dated balance or original document quotation in the exact scope');
      // Preserve the actual reader/admission decision. A generic blank marker
      // alone would hide which bank, scan, currency or mapping still needs proof.
      cells[key].missing.push(...(Array.isArray(line.missing) ? line.missing : []).map(clean));
      continue;
    }
    const n = BigInt(line.amount_minor);
    // Excel stores binary doubles. Reject amounts that cannot round-trip to cents.
    if (!excelMinor(n)) {
      cells[key] = missing('need an amount that the workbook can preserve to the cent'); continue;
    }
    cells[key] = { amount_minor: String(n), status: historic ? 'historical statement quotation' : isQuote ? 'dated document quotation' : 'dated balance',
      missing: [...(line.missing || []).map(clean)], sources, lineage: sources.map(sourceKey) };
  }
  if (!historic) {
    for (const [key, candidates] of Object.entries(groups)) {
      const active = candidates.filter(c => selected.has(c));
      const inputs = active.map(c => cells[c]), lineage = inputs.flatMap(c => c.lineage);
      if (!inputs.length || inputs.some(c => c.amount_minor === null)) cells[key] = missing('need every named balance; missing banks or unread scans are not zero');
      else if (new Set(lineage).size !== lineage.length) cells[key] = missing('need non-overlapping source inputs; this subtotal would count evidence twice');
      else {
        const sum = inputs.reduce((n, c) => n + BigInt(c.amount_minor), 0n);
        if (!excelMinor(sum)) { cells[key] = missing('need a subtotal that Excel can preserve to the cent'); continue; }
        // These are only the supplied balances, never a complete schedule claim.
        cells[key] = { amount_minor: String(sum), status: 'subtotal of provided lines only', lineage,
          sources: inputs.flatMap(c => c.sources), missing: [...new Set([...inputs.flatMap(c => c.missing),
            'Additional accounts, assets, obligations and ownership basis are not yet provided. This subtotal covers the provided lines only.'])] };
      }
    }
    for (const [to, from] of Object.entries(links)) cells[to] = structuredClone(cells[from]);
    for (const key of withheld) cells[key] = missing('need complete dated bank, asset, liability and ownership evidence before a full total or net-worth claim');
    // Whole-property values and debt do not establish attributable equity.
    for (const key of ['PAGE 3!Q40', 'PAGE 3!R40', 'PAGE 1!G56', 'PAGE 1!O55']) {
      cells[key] = missing('need separately confirmed ownership and debt shares for each property; never apply the first property share to every row');
    }
  }
  const opening = historic ? 'Historical balance-sheet quotation replay. This reproduces the archived statement, including its quoted totals. Blank source cells remain unknown. It is not a current financial position or a completeness claim.' :
    'Balances only. Income, spending, full assets, full liabilities and net worth are not yet provided. Subtotals cover the provided lines only.';
  const notes = [
    `Coverage: As of ${asOf || 'not yet provided'}; USD. Entities: ${entities.map(clean).join(', ') || 'not yet provided'}. Only the supplied, mapped tool evidence for the requested scopes is shown. Scope, completeness and the captured tool results still need original-statement comparison. Unread, missing, stale or conflicting evidence remains not yet provided. ${historic ? 'Historical figures must never be carried forward.' : 'Banks and complete ownership evidence still need statement reconciliation.'}`,
    'Missing or counted twice: Missing dollar impact is unknown. Empty cells are not zero. Never count both LLC equity and its underlying assets. A loan payment is not principal; cash value is not life insurance face amount.',
    'Estimates: No inferred or guessed values. Document amounts are quotations, not independently verified balances. Provided subtotals inherit every evidence gap.',
    'How to check: Compare each cell, observation date, currency, ownership and source against the original statement. Provide the missing banks and readable scans, then rerun with fresh evidence. Do not claim a complete PFS or net worth from this balance-only export.',
  ];
  const md = ['# Personal Financial Statement', `As of ${asOf || 'not yet provided'}`, '', opening];
  const workbook = XLSX.utils.book_new();
  const evidence = [['Cell', 'Section', 'Status', 'As of', 'Source / missing evidence']];
  for (const page of PFS_LAYOUT.pages) {
    const sheet = { '!ref': page.range, '!cols': page.columns, '!rows': page.rows, '!merges': page.merges.map(XLSX.utils.decode_range) };
    const put = (a, value) => { sheet[a] = { t: 's', v: clean(value) }; };
    for (const [a, label] of Object.entries(page.labels)) put(a, label);
    put(page.name === 'PAGE 1' ? 'G5' : 'I3', asOf || 'not yet provided');
    if (page.name === 'PAGE 1') put('A3', `${historic ? 'Historical balance quotations only.' : 'Balances only.'} Blank amounts: not yet provided. See Evidence.`);
    // Form certifications and signatures remain unexecuted; the user completes
    // lender-required identity/contact fields privately after reviewing evidence.
    md.push('', `## ${page.name}`, '', '| Cell | Line / field | Amount (USD) | Evidence / missing |', '| --- | --- | --- | --- |');
    const markdownRows = Object.entries(page.labels).map(([a, label]) => ({ a, text: `| ${escape(a)} | ${escape(label)} | | |` }));
    for (const [key, cell] of Object.entries(cells).filter(([key]) => key.startsWith(page.name + '!'))) {
      const a = key.split('!')[1];
      const refs = cell.sources.map(s => s.kind === 'money' ? `${s.account_slug} ending ${s.ending || 'not yet provided'}; entity ${s.entity}; ${s.from} through ${s.through}; observation ${s.observation_id}` :
        `${s.title || s.id} [${s.id}]; ${s.as_of}; revision ${s.revision}; ${s.quote}`).map(clean).join('; ');
      const detail = clean([cell.status, refs, ...cell.missing].filter(Boolean).join('; '));
      if (cell.amount_minor !== null) sheet[a] = { t: 'n', v: Number(money(cell.amount_minor)), z: '#,##0.00;(#,##0.00);0.00', c: [{ a: 'Evidence', t: detail }] };
      else sheet[a] = { t: 'z', c: [{ a: 'Evidence', t: detail }] };
      evidence.push([key, fields[key].section, cell.status, asOf || 'not yet provided', detail]);
      markdownRows.push({ a, text: `| ${escape(a)} | ${escape(fields[key].section + ': ' + fields[key].label)} | ${cell.amount_minor === null ? '' : money(cell.amount_minor)} | ${escape(detail)} |` });
    }
    markdownRows.sort((a, b) => { const x = XLSX.utils.decode_cell(a.a), y = XLSX.utils.decode_cell(b.a); return x.r - y.r || x.c - y.c; });
    md.push(...markdownRows.map(row => row.text));
    XLSX.utils.book_append_sheet(workbook, sheet, page.name);
  }
  md.push('', ...notes);
  const evidenceSheet = XLSX.utils.aoa_to_sheet([['Personal Financial Statement', '', '', '', asOf || 'not yet provided'], [opening], ...notes.map(n => [n]), [], ...evidence]);
  evidenceSheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 3 } }, ...Array.from({ length: 5 }, (_, i) => ({ s: { r: i + 1, c: 0 }, e: { r: i + 1, c: 4 } }))];
  evidenceSheet['!rows'] = [{ hpt: 22 }, ...Array.from({ length: 5 }, () => ({ hpt: 36 })), { hpt: 15 }, ...evidence.map(row => ({ hpt: Math.min(256, Math.max(30, Math.ceil(String(row[4]).length / 100) * 12 + 4)) }))];
  evidenceSheet['!cols'] = [{ wch: 18 }, { wch: 32 }, { wch: 28 }, { wch: 14 }, { wch: 100 }];
  XLSX.utils.book_append_sheet(workbook, evidenceSheet, 'Evidence');
  return { cells, markdown: md.join('\n') + '\n', xlsx: styleWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', compression: true })),
    internal_confidence: { percent: 0, missing: ['Local presentation does not establish full coverage or authenticate an assistant-captured tool transcript.'], policy: 'Assistant only; may lower, never raise.' } };
}

// Read-only bridge for an authenticated D1 report environment. Reuses the
// closed source contract and real money reader without storing a larger recipe.
export async function runPfsTemplate(env, request = {}, options = {}) {
  const entries = Object.entries(request.bindings || {}).filter(([key]) => fields[key]);
  const reports = [], mapping = {};
  for (let offset = 0; offset < entries.length; offset += 24) {
    const lines = entries.slice(offset, offset + 24).map(([key, source], i) => {
      const id = `pfs-${offset + i}`; mapping[id] = key;
      return { id, label: key, currency: 'USD', source: source?.kind === 'money' && (source.measure !== 'balance' || !permitsMoney(key, source))
        ? { kind: 'missing', need: 'dated balance observations with the correct asset or liability role; transaction measures and payments do not establish balances' } : source };
    });
    const recipe = { name: 'Personal Financial Statement', owner_wording: 'Show dated balances and missing evidence in the PFS form.',
      date_rule: 'fixed', fixed_as_of: request.as_of, entity_filter: request.entity_filter, output_shape: 'table', sections: [{ title: 'Dated PFS evidence', lines }] };
    try { reports.push(await runSavedReport(env, { version: 1, recipe_json: JSON.stringify(recipe) }, { as_of: request.as_of }, options)); }
    catch { reports.push({ as_of: request.as_of, lines: lines.map(line => ({ id: line.id, amount_minor: null, currency: 'USD', sources: [] })) }); }
  }
  return renderPfsEvidence({ ...request, reports, mapping });
}
