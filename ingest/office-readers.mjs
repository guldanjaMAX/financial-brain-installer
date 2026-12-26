/** Shared folder and Gmail Office readers. No host APIs or formula execution. */
import { strFromU8 } from 'fflate';
import * as XLSX from '@e965/xlsx';
import { extractZipEntries, validateZipArchive } from './archive.mjs';
import { leadingReportCompany, renderTableResult } from './extract.mjs';
import { stripMarkup } from './quality.mjs';
function unzipText(buf, pick, limits) {
  const { entries } = extractZipEntries(buf, {
    label: "Office archive",
    select: (name) => pick(name),
    ...(limits?{limits}:{}),
  });
  const out = [];
  for (const name of [...entries.keys()].sort()) out.push(strFromU8(entries.get(name)));
  return out;
}

/** OOXML is XML; the text lives in runs. Paragraph ends become newlines. */
export function ooxmlToText(xml) {
  return stripMarkup(
    String(xml)
      .replace(/<\/w:p>/g, "\n")
      .replace(/<\/a:p>/g, "\n")
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br\/>/g, "\n")
  );
}

export function readWord(buf,{archiveLimits,attachmentLocations=false}={}) {
  // Headers, footers, footnotes and endnotes are included deliberately: a
  // contract's effective date and its parties are very often in a header.
  const parts = unzipText(buf, (n) =>
    /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(n),archiveLimits);
  if (!parts.length) return { text: null, error: "no document body found inside the .docx" };
  const uncertain=attachmentLocations&&parts.some(xml=>/<(?:[A-Za-z_][\w.-]*:)?(?:tbl|fldChar|fldSimple|instrText|drawing|object|txbxContent|ins|del|delText|moveFrom|moveTo|vanish|webHidden)(?=[\s/>])/.test(xml));
  return { text: parts.map(ooxmlToText).join("\n\n").replace(/\n{3,}/g, "\n\n").trim(),
    ...(uncertain?{incomplete:true,note:'Word tables, saved fields, tracked revisions or hidden/embedded layout were flattened; their layout, accepted text and saved values need review.'}:{}) };
}
function printedWorkbookCompany(sheet) {
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  const headerRange = { s: range.s, e: { ...range.e, r: Math.min(range.e.r, range.s.r + 63) } };
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: true, range: headerRange });
  const header = leadingReportCompany(rows);
  if (!header) return null;
  const cell = sheet[XLSX.utils.encode_cell({ r: range.s.r + header.row, c: range.s.c + header.column })];
  return cell?.t === "s" && cell.f === undefined && cell.F === undefined ? header.name : null;
}

function readSpreadsheet(buf, { zipped = false, cellFormula = false, cellStyles = false, inspectFormulaMarkers = false, archiveLimits } = {}) {
  // The spreadsheet reader owns workbook semantics, but its ZIP expansion is
  // not a safety boundary. Stream and account for the complete OOXML package
  // first so a workbook cannot allocate beyond the common archive limits.
  let formulaMarkers=0;
  if(zipped&&inspectFormulaMarkers) {
    // Some damaged array/shared formulas retain a cached number while the
    // semantic reader drops their empty formula text. The original XML still
    // proves that saved calculation values need review; never promote them.
    const sheets=unzipText(buf,name=>/^xl\/worksheets\/[^/]+\.xml$/.test(name),archiveLimits);
    for(const xml of sheets)formulaMarkers+=(xml.match(/<(?:[A-Za-z_][\w.-]*:)?f(?=[\s/>])/g)??[]).length;
  } else if (zipped) validateZipArchive(buf, { label: "Spreadsheet archive",...(archiveLimits?{limits:archiveLimits}:{}) });
  const book=XLSX.read(buf, { type: 'array', cellDates: true, cellFormula, cellStyles, cellHTML: false });
  if(inspectFormulaMarkers)book.brainAttachmentFormulaMarkers=formulaMarkers;
  return book;
}

export function readReportSheet(buf) {
  const wb = readSpreadsheet(buf, { zipped: true, cellFormula: true, cellStyles: true });
  const [sheet] = wb.SheetNames;
  const ws = wb.Sheets[sheet];
  if (wb.SheetNames.length !== 1 || !ws?.['!ref'] || wb.Workbook?.Sheets?.[0]?.Hidden || ws['!merges']?.length ||
      ws['!rows']?.some(row => row?.hidden) || ws['!cols']?.some(column => column?.hidden) ||
      Object.values(ws).some(cell => cell && (cell.f !== undefined || cell.F !== undefined || cell.t === 'e'))) {
    throw new Error('the workbook must contain one visible sheet with verified values');
  }
  const { s, e } = XLSX.utils.decode_range(ws['!ref']);
  if (s.r !== 0 || s.c !== 0 || e.r >= 5000 || e.c > 2) throw new Error('unsupported report sheet range');
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '', blankrows: true });
  return { sheet, rows };
}

export function sheetsToText(buf, name, { zipped = false, readReportCompany = false, attachmentLocations = false, preserveNumericValues = false, archiveLimits, onTable } = {}) {
  const wb = readSpreadsheet(buf, { zipped, cellFormula: readReportCompany || preserveNumericValues, cellStyles: preserveNumericValues,inspectFormulaMarkers:preserveNumericValues,archiveLimits });
  const out = [];
  const companies = new Set();
  const locations = [];
  let offset = 0;
  let truncated = 0;
  let formulas = 0, uncached = 0, displayLoss = 0, layoutAmbiguity = 0, errors = 0;
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    for (const [address, cell] of Object.entries(ws)) {
      if (preserveNumericValues && !address.startsWith('!') && cell && (cell.f !== undefined || cell.F !== undefined)) {
        formulas++;
        if (cell.v == null || cell.t === 'e') uncached++;
      }
    }
    if (preserveNumericValues) {
      // A financial workbook may display 1234.56 as "$1,235". Rendering only
      // that formatted string destroys source cents while looking reliable.
      // Keep lossless displays (including currency/percent semantics), but
      // replace lossy displays with the exact underlying numeric value and
      // mark the reading incomplete. Never execute or recalculate formulas.
      if (ws['!merges']?.length || ws['!rows']?.some(row => row?.hidden) ||
          ws['!cols']?.some(column => column?.hidden) ||
          wb.Workbook?.Sheets?.find(sheet => sheet.name === sheetName)?.Hidden) layoutAmbiguity++;
      for (const [address, cell] of Object.entries(ws)) {
        if (address.startsWith('!')) continue;
        if (cell?.t === 'e') {
          errors++;
          ws[address] = { t: 's', v: '[unreadable spreadsheet error; value unknown]' };
        } else if (cell?.t === 'n') {
          const display = String(XLSX.utils.format_cell(cell));
          let numeric = display.trim().replace(/,/g, '').replace(/\s/g, '')
            .replace(/^(?:[$£€¥₹]|USD|EUR|GBP|CAD|AUD|JPY)/i, '')
            .replace(/(?:[$£€¥₹]|USD|EUR|GBP|CAD|AUD|JPY)$/i, '');
          const percent = numeric.endsWith('%');
          if (percent) numeric = numeric.slice(0, -1);
          if (/^\(.*\)$/.test(numeric)) numeric = `-${numeric.slice(1, -1)}`;
          const value = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(numeric)
            ? Number(numeric) / (percent ? 100 : 1) : NaN;
          if (!Number.isFinite(cell.v) || value !== cell.v) {
            displayLoss++;
            const currency = display.match(/[$£€¥₹]|\b(?:USD|EUR|GBP|CAD|AUD|JPY)\b/i)?.[0];
            ws[address] = { t: 's', v: Number.isFinite(cell.v)
              ? `${cell.v} [exact underlying number${percent ? '; percentage source ratio' : ''}${currency ? `; currency marker ${currency}` : ''}; rounded or masked display omitted]`
              : '[non-finite spreadsheet number; value unknown]' };
          }
        }
      }
    }
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "", blankrows: false });
    if (!rows.length) continue;
    if (readReportCompany) companies.add(printedWorkbookCompany(ws));
    const rendered = renderTableResult(rows, { onTable,
      label: `Sheet: ${sheetName}${name ? ` (${name})` : ""}`,
    });
    if (rendered.text) {
      locations.push({ start: offset, end: offset + rendered.text.length,
        label: `Sheet: ${sheetName.replace(/[\x00-\x1f\x7f]/g, ' ')}` });
      offset += rendered.text.length + 2;
      out.push(rendered.text);
    }
    truncated += rendered.omittedRows;
  }
  formulas=Math.max(formulas,wb.brainAttachmentFormulaMarkers??0);
  if (!out.length) return { text: null, error: "the workbook has no readable rows" };
  return {
    text: out.join("\n\n"),
    ...(attachmentLocations ? { locations } : {}),
    note: [truncated ? `${truncated} row(s) beyond the per-sheet limit were not indexed` : null,
      formulas ? `${formulas} formula cell(s) use saved values without recalculation; ${uncached} have no usable saved value and are missing` : null,
      displayLoss ? `${displayLoss} numeric display(s) round or mask source values; exact underlying numbers are retained and display semantics need review` : null,
      layoutAmbiguity ? 'Merged or hidden spreadsheet cells are included; their financial layout needs review' : null,
      errors ? `${errors} spreadsheet error cell(s) have unknown values` : null]
      .filter(Boolean).join('; ') || undefined,
    ...(truncated || formulas || displayLoss || layoutAmbiguity || errors ? { incomplete: true } : {}),
    ...(companies.size === 1 && !companies.has(null) ? { reportCompany: companies.values().next().value } : {}),
  };
}
